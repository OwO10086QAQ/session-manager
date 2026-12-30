import { startup, listSessions, archiveSession, unarchiveSession, deleteSession, renameSession } from '@anthropic-ai/claude-agent-sdk'
import { execFile, execFileSync } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { Ledger, defaultLedgerPath } from '../../core/src/ledger.js'
import { readPresence, removePresence } from '../../core/src/mailbox.js'
import { activeSessionOwners, activeSessionIndex } from './session-activity.js'
import { buildBackgroundCreateArgs, parseBackgrounded, backgroundAgentRow, isBackgroundBusy } from './background-cli.js'
import { registerDesktopSession, updateDesktopSession, tombstoneDesktopSessions } from './claude-desktop.js'

// A long-lived, small Node helper. Claude mods cannot import Node or the SDK;
// they talk JSON-lines over a user-only Unix socket to this process. It keeps
// only SDK-owned live sessions in memory. Ledger/transcript stay on disk.
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DIR = path.dirname(defaultLedgerPath(process.env))
// Windows needs a named pipe (AF_UNIX on a file path returns EACCES).
const SOCK = process.platform === 'win32'
  ? '\\\\.\\pipe\\dsh-sm-claude-admin-' + createHash('sha1').update(DIR.toLowerCase()).digest('hex').slice(0, 12)
  : path.join(DIR, 'claude-admin.sock')
const BG_STATE_FILE = path.join(DIR, 'claude-background-sessions.json')
const bgKnown = new Set()
const MODES = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'])
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const ACTIVE = new Set(['queued', 'anchored', 'accepted'])
const held = new Map()
let listCache = null

class AdminError extends Error {
  constructor(code, message) { super(message); this.code = code }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const keyOf = sid => sid.startsWith('claude:') ? sid : 'claude:' + sid
const rawOf = sid => sid.startsWith('claude:') ? sid.slice(7) : sid
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim()

async function infos(force) {
  const now = Date.now()
  if (!force && listCache && now - listCache.at < 3000) return listCache.rows
  const rows = await listSessions({ limit: 1000 })
  listCache = { at: now, rows }
  return rows
}

async function findInfo(sid) {
  const rows = await infos(false)
  let hit = rows.find(row => row.sessionId === sid)
  if (hit) return hit
  // Session could have appeared since the last cached scan.
  const fresh = await infos(true)
  return fresh.find(row => row.sessionId === sid)
}

function titleOf(info) {
  return oneLine(info?.customTitle || info?.summary || info?.firstPrompt || '').slice(0, 120)
}

async function livePresence() {
  try { return await readPresence('claude') } catch { return [] }
}

// A normal terminal Claude process does not publish our plugin presence. Claude
// Code keeps a per-process sessions/<pid>.json activity index; only an entry
// whose PID is still alive is an owner. Stale files (e.g. after SIGKILL) stay
// harmless and do not block resume.
async function externalOwners(sid) {
  return await activeSessionOwners(sid)
}

// A Claude Code plugin is copied into ~/.claude/plugins/cache without its
// workspace's hoisted node_modules. The bundled SDK can no longer discover its
// optional native CLI package from there, so hand it the user's Claude CLI.
function claudeExecutable() {
  if (process.env.CLAUDE_CODE_PATH) return process.env.CLAUDE_CODE_PATH
  try {
    const found = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
    if (found) return found
  } catch {}
  return undefined
}

function ownerInfo(owners) {
  return owners.map(o => ({ pid: o.pid, entrypoint: o.entrypoint || null, kind: o.kind || null, status: o.status || null }))
}

function ownerReason(owners) {
  const who = owners.map(o => 'PID ' + o.pid + (o.entrypoint ? ' (' + o.entrypoint + ')' : '')).join('、')
  return '该 Claude 会话仍被外部 Claude 进程占用（' + who + '）；请先退出那个终端会话，再恢复。'
}


function runClaude(args, timeout = 30000, cwd) {
  return new Promise((resolve, reject) => {
    execFile('claude', args, { encoding: 'utf8', timeout, cwd: cwd || undefined, maxBuffer: 2 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        if (error) { error.stdout = String(stdout || ''); error.stderr = String(stderr || ''); reject(error); return }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
      })
  })
}
async function backgroundAgents() {
  const { stdout } = await runClaude(['agents', '--json'], 15000)
  const rows = JSON.parse(stdout)
  if (!Array.isArray(rows)) throw new Error('claude agents --json 未返回数组')
  return rows
}
async function backgroundRowFor(ident = {}) {
  try { return backgroundAgentRow(await backgroundAgents(), ident) } catch { return null }
}
async function waitBackgroundRow(ident, timeout = 15000) {
  const end = Date.now() + timeout
  do {
    const row = await backgroundRowFor(ident)
    if (row?.sessionId) return row
    await sleep(200)
  } while (Date.now() < end)
  return null
}
async function waitPresenceFor(sid, timeout = 20000) {
  const end = Date.now() + timeout
  do {
    const rows = await livePresence()
    if (rows.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) return true
    await sleep(200)
  } while (Date.now() < end)
  return false
}
async function refreshBackgroundHeld() {
  if (bgKnown.size === 0 && ![...held.values()].some(st => st.via === 'bg')) return
  let rows
  try { rows = await backgroundAgents() } catch { return }
  const bySid = new Map(rows.filter(r => r?.kind === 'background' && r?.sessionId).map(r => [r.sessionId, r]))
  // After an admin-daemon restart, recover only the background sessions this
  // plugin created (bgKnown). Do not adopt unrelated user background sessions.
  for (const row of bySid.values()) {
    if (!bgKnown.has(row.sessionId) || held.has(row.sessionId)) continue
    held.set(row.sessionId, { sessionId: row.sessionId, cwd: row.cwd || '', title: row.name || '', busy: isBackgroundBusy(row), archived: false, initSeen: true, q: null, actual: null, error: null, via: 'bg', shortId: row.id, stopped: false })
  }
  for (const st of held.values()) {
    if (st.via !== 'bg') continue
    const row = bySid.get(st.sessionId)
    if (!row) continue
    st.shortId = row.id || st.shortId
    st.busy = isBackgroundBusy(row)
    st.stopped = false
  }
}
async function rememberBackground(sid) {
  if (bgKnown.has(sid)) return
  bgKnown.add(sid)
  try { await fs.writeFile(BG_STATE_FILE, JSON.stringify([...bgKnown]), { mode: 0o600 }) } catch {}
}
async function cleanupBackground(sid, shortId, cwd) {
  if (shortId) { try { await runClaude(['stop', shortId], 20000, cwd) } catch {} ; try { await runClaude(['rm', shortId], 15000, cwd) } catch {} }
  try { await deleteSession(sid, cwd ? { dir: cwd } : undefined) } catch {}
  try { await removePresence('claude', keyOf(sid)) } catch {}
}

function describeHeld(st) {
  return {
    rawId: st.sessionId,
    id: keyOf(st.sessionId),
    title: st.title || '',
    cwd: st.cwd || '',
    runtime: 'claude',
    workspace: st.cwd ? path.basename(st.cwd) : '',
    workspacePath: st.cwd || '',
    live: !(st.via === 'bg' && st.stopped),
    running: Boolean(st.busy),
    archived: Boolean(st.archived),
    managed_by_plugin: true,
  }
}

async function renameTitle(a) {
  const sid = rawOf(String(a.sessionId || ''))
  const title = String(a.title ?? '').trim().slice(0, 200)
  if (!title) throw new AdminError('INVALID_TITLE', '标题不能为空。')
  try { await renameSession(sid, title) } catch (error) { throw new AdminError('RENAME_FAILED', '更新 Claude 会话标题失败：' + String(error?.message || error).slice(0, 300)) }
  const st = held.get(sid)
  if (st) st.title = title
  try { await updateDesktopSession(sid, { title }) } catch {}
  listCache = null
  return { status: 'completed', to: keyOf(sid), title }
}

async function list() {
  await refreshBackgroundHeld()
  const rows = await infos(false)
  const pres = await livePresence()
  const live = new Set(pres.map(p => rawOf(String(p.rawId || p.id || ''))).filter(Boolean))
  for (const [sid, st] of held) if (!(st.via === 'bg' && st.stopped)) live.add(sid)
  let activeBySid = new Map()
  try {
    activeBySid = new Map()
    for (const owner of await activeSessionIndex()) {
      if (!owner.sessionId) continue
      const list = activeBySid.get(owner.sessionId) || []
      list.push(owner); activeBySid.set(owner.sessionId, list)
    }
  } catch {} // occupancy hint only; resume/archive fail closed on permission errors
  const out = []
  const seen = new Set()
  for (const info of rows) {
    const sid = String(info.sessionId || '')
    if (!sid) continue
    seen.add(sid)
    const st = held.get(sid)
    const cwd = info.cwd || st?.cwd || ''
    const owners = held.has(sid) ? [] : (activeBySid.get(sid) || [])
    const aliases = [...new Set([info.customTitle, info.summary, info.firstPrompt].map(v => oneLine(v).slice(0, 120)).filter(Boolean))]
    out.push({
      rawId: sid, id: keyOf(sid), title: (st && st.initSeen ? st.title : '') || titleOf(info),
      cwd, runtime: 'claude', workspace: cwd ? path.basename(cwd) : '', workspacePath: cwd,
      live: live.has(sid), running: Boolean(st?.busy), archived: Boolean(info.archived), lastModified: info.lastModified,
      managed_by_plugin: Boolean(st),
      ...(owners.length ? { occupied_by: ownerInfo(owners) } : {}),
      ...(aliases.length > 1 ? { title_aliases: aliases } : {}),
    })
  }
  for (const st of held.values()) {
    if (!seen.has(st.sessionId)) out.push(describeHeld(st))
  }
  out.sort((a, b) => Number(b.live) - Number(a.live))
  return { status: 'completed', sessions: out }
}

// The user has already authorised the manager to open this project; accepting
// Claude Code's folder trust is part of creating a brand-new workspace. Write
// only that one project's trust bit (what `claude` writes after its first-run
// trust prompt), never a global permission mode or approval bypass.
async function acceptClaudeWorkspaceTrust(cwd) {
  const file = path.join(os.homedir(), '.claude.json')
  let raw = '{}'
  try { raw = await fs.readFile(file, 'utf8') } catch (error) {
    if (error?.code !== 'ENOENT') throw new AdminError('TRUST_FAILED', '无法读取 Claude 配置 ' + file + '：' + String(error?.message || error).slice(0, 200))
  }
  let data
  try { data = raw.trim() ? JSON.parse(raw) : {} } catch (error) { throw new AdminError('TRUST_FAILED', 'Claude 配置不是合法 JSON，未修改：' + file) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AdminError('TRUST_FAILED', 'Claude 配置格式异常，未修改：' + file)
  if (!data.projects || typeof data.projects !== 'object' || Array.isArray(data.projects)) data.projects = {}
  const prior = data.projects[cwd] && typeof data.projects[cwd] === 'object' ? data.projects[cwd] : {}
  if (prior.hasTrustDialogAccepted === true) return false
  data.projects[cwd] = { ...prior, hasTrustDialogAccepted: true }
  let mode = 0o600
  try { mode = (await fs.stat(file)).mode & 0o777 } catch {}
  const tmp = file + '.session-manager-' + process.pid + '.tmp'
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', { mode })
    await fs.rename(tmp, file)
  } catch (error) {
    try { await fs.unlink(tmp) } catch {}
    throw new AdminError('TRUST_FAILED', '无法写入 Claude 工作区信任：' + String(error?.message || error).slice(0, 200))
  }
  return true
}

async function create(a) {
  if (!a.cwd || typeof a.cwd !== 'string' || !path.isAbsolute(a.cwd)) throw new AdminError('INVALID_CWD', 'create 的 cwd 必须是绝对路径。')
  let stCwd
  try { stCwd = await fs.stat(a.cwd) } catch {}
  if (!stCwd) {
    try { await fs.mkdir(a.cwd, { recursive: true }) } catch (error) { throw new AdminError('INVALID_CWD', '无法创建目录 ' + a.cwd + '：' + String(error?.message || error).slice(0, 200)) }
  } else if (!stCwd.isDirectory()) throw new AdminError('INVALID_CWD', '路径不是目录：' + a.cwd)
  if (a.sessionId) throw new AdminError('INVALID_SESSION_ID', 'Claude 后台主会话由 Claude Code 生成 UUID；create 不再允许指定 sessionId。')
  if (a.permissionMode && !MODES.has(a.permissionMode)) throw new AdminError('INVALID_PERMISSION', 'Claude permissionMode 不支持：' + a.permissionMode + '。可选：' + [...MODES].join(', '))
  if (a.effort && !EFFORTS.has(a.effort)) throw new AdminError('INVALID_EFFORT', 'Claude effort 不支持：' + a.effort + '。可选：' + [...EFFORTS].join(', '))
  const requested = {}
  for (const k of ['title', 'model', 'effort', 'permissionMode']) if (a[k] !== undefined) requested[k] = a[k]
  const trustedCwd = await fs.realpath(a.cwd).catch(() => a.cwd)
  await acceptClaudeWorkspaceTrust(trustedCwd)
  const title = a.title ? String(a.title).trim().slice(0, 120) : ''
  // A manager-created main session must be user-visible in the normal Claude
  // /resume picker. Official `claude --bg` writes entrypoint=cli; the Agent
  // SDK path writes sdk-cli and is hidden there. The first (short) prompt is
  // only a boot prompt: the manager's actual create.message still goes
  // through the normal request ledger and mailbox below.
  let started
  try {
    started = await runClaude(buildBackgroundCreateArgs({ root: ROOT, title, model: a.model ? String(a.model) : undefined, effort: a.effort, permissionMode: a.permissionMode }), 90000, trustedCwd)
  } catch (error) {
    const detail = String(error?.stderr || error?.message || error)
    if (/workspace(?: is)? not trusted/i.test(detail)) throw new AdminError('WORKSPACE_NOT_TRUSTED', 'Claude Code 尚未信任这个工作区；请先在该目录运行一次 claude 并接受 Workspace trust，再试。未创建会话。')
    throw new AdminError('BACKGROUND_CREATE_FAILED', 'Claude 后台主会话创建失败：' + detail.slice(0, 600))
  }
  const shortId = parseBackgrounded(started.stdout)
  if (!shortId) throw new AdminError('BACKGROUND_CREATE_FAILED', 'claude --bg 没有返回后台会话 short id。')
  const row = await waitBackgroundRow({ shortId }, 15000)
  if (!row?.sessionId) {
    try { await runClaude(['stop', shortId], 20000) } catch {}
    try { await runClaude(['rm', shortId], 15000) } catch {}
    throw new AdminError('BACKGROUND_CREATE_FAILED', 'claude --bg 已返回 short id，但 claude agents --json 找不到对应会话。')
  }
  const sid = String(row.sessionId)
  const st = { sessionId: sid, cwd: trustedCwd, title, busy: isBackgroundBusy(row), archived: false, initSeen: true, q: null, actual: null, error: null, via: 'bg', shortId, stopped: false }
  held.set(sid, st)
  const present = await waitPresenceFor(sid, 20000)
  if (!present) {
    await cleanupBackground(sid, shortId, trustedCwd)
    held.delete(sid)
    throw new AdminError('PLUGIN_NOT_LOADED', 'Claude 后台主会话已启动，但同伴插件没有发布 presence；未把该会话报告为可管理。')
  }
  await rememberBackground(sid)
  listCache = null
  await refreshBackgroundHeld()
  const actual = { runtime: 'claude', cwd: trustedCwd, title: title || null, permission: a.permissionMode || null, observed: false, entrypoint: 'cli' }
  if (a.model) actual.model = String(a.model)
  if (a.effort) actual.reasoning_effort = a.effort
  let desktop = null
  try { desktop = await registerDesktopSession({ sessionId: sid, cwd: trustedCwd, title, permissionMode: a.permissionMode, model: a.model ? String(a.model) : undefined }) }
  catch (error) { desktop = { registered: false, error: String(error?.message || error).slice(0, 200) } }
  return {
    status: 'completed', session: describeHeld(st), requested, actual,
    init: null, desktop,
  }
}

async function pump(st, q) {
  try {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        st.initSeen = true
        st.actual = {
          runtime: 'claude', cwd: m.cwd || st.cwd, title: st.title || null,
          model: m.model ?? null, reasoning_effort: m.effort ?? null,
          permission: m.permissionMode ?? null, claude_code_version: m.claude_code_version ?? null,
          plugins: Array.isArray(m.plugins) ? m.plugins : undefined, observed: true,
        }
        if (m.model === undefined) delete st.actual.model
        if (m.effort === undefined) delete st.actual.reasoning_effort
        if (m.plugins === undefined) delete st.actual.plugins
      } else if (m.type === 'system' && m.subtype === 'session_title_changed') {
        if (m.title) st.title = String(m.title)
      } else if (m.type === 'assistant' || m.type === 'stream_event') {
        st.busy = true
      } else if (m.type === 'result') {
        st.busy = false
        st.lastResult = m
      }
    }
  } catch (e) {
    st.error = String(e?.message || e)
    st.busy = false
  } finally {
    st.exited = true
    st.busy = false
  }
}

async function stop(a) {
  const sid = rawOf(String(a.sessionId || ''))
  await refreshBackgroundHeld()
  const st = held.get(sid)
  if (st?.via === 'bg') {
    let row = null
    try { row = backgroundAgentRow(await backgroundAgents(), { sessionId: sid, shortId: st.shortId }) } catch (error) { return { status: 'failed', to: keyOf(sid), stopped: false, reason: '无法读取 Claude 后台会话状态：' + String(error?.message || error).slice(0, 200) } }
    if (!row) { st.stopped = true; st.busy = false; return { status: 'completed', to: keyOf(sid), stopped: false, reason: '目标当前没有运行中的后台主会话。' } }
    try { await runClaude(['stop', row.id || st.shortId], 20000) } catch (error) { throw new AdminError('INTERRUPT_FAILED', '停止 Claude 后台主会话失败：' + String(error?.stderr || error?.message || error).slice(0, 500)) }
    st.shortId = row.id || st.shortId; st.stopped = true; st.busy = false;
    try { await removePresence('claude', keyOf(sid)) } catch {}
    listCache = null
    return { status: 'completed', to: keyOf(sid), stopped: true, settled: true, note: '已停止 Claude 后台主会话；会话记录与 UUID 保留，可用 resume 恢复。' }
  }
  if (!st) {
    if (bgKnown.has(sid)) {
      let row = null
      try { row = backgroundAgentRow(await backgroundAgents(), { sessionId: sid }) } catch {}
      if (row) {
        try { await runClaude(['stop', row.id], 20000) } catch (error) { throw new AdminError('INTERRUPT_FAILED', '停止 Claude 后台主会话失败：' + String(error?.stderr || error?.message || error).slice(0, 500)) }
        try { await removePresence('claude', keyOf(sid)) } catch {}
        listCache = null
        return { status: 'completed', to: keyOf(sid), stopped: true, settled: true, note: '已停止 Claude 后台主会话；会话记录与 UUID 保留，可用 resume 恢复。' }
      }
    }
    return { status: 'unsupported', to: keyOf(sid), stopped: false, reason: '该 Claude 会话不是本插件持有；不能打断用户在终端里的会话。' }
  }
  if (!st.busy) return { status: 'completed', to: keyOf(sid), stopped: false, reason: '目标当前没有运行中的轮次。' }
  try { await st.q.interrupt() } catch (e) { throw new AdminError('INTERRUPT_FAILED', '停止 Claude 当前轮失败：' + String(e?.message || e)) }
  for (let i = 0; i < 60 && st.busy; i++) await sleep(100)
  return { status: 'completed', to: keyOf(sid), stopped: true, settled: !st.busy }
}

async function release(a) {
  const sid = rawOf(String(a.sessionId || ''))
  await refreshBackgroundHeld()
  const st = held.get(sid)
  if (st?.via === 'bg') {
    await refreshBackgroundHeld()
    if (st.busy) return { status: 'needs_user', to: keyOf(sid), released: false, reason: '目标正在运行一轮；请先 session_manage action=stop，停稳后再 release。' }
    const activeRequests = (await new Ledger().listRequests()).filter(r => r.to === keyOf(sid) && ACTIVE.has(r.status))
    if (activeRequests.length) return { status: 'needs_user', to: keyOf(sid), released: false, pending_requests: activeRequests.length, reason: '目标还有未完成的跨会话请求；请先等它们结束或 stop，再 release。' }
    let row = null
    try { row = backgroundAgentRow(await backgroundAgents(), { sessionId: sid, shortId: st.shortId }) } catch (error) { return { status: 'failed', to: keyOf(sid), released: false, reason: '无法读取 Claude 后台会话状态：' + String(error?.message || error).slice(0, 200) } }
    if (row) {
      try { await runClaude(['stop', row.id || st.shortId], 20000) } catch (error) { throw new AdminError('RELEASE_FAILED', '交还 Claude 主会话失败：' + String(error?.stderr || error?.message || error).slice(0, 500)) }
    }
    held.delete(sid)
    try { await removePresence('claude', keyOf(sid)) } catch {}
    listCache = null
    return { status: 'completed', to: keyOf(sid), released: true, note: '已停止本插件创建的 Claude 后台主会话并交还会话；transcript、UUID 与授权保留。现在可在终端用 claude --resume ' + sid + ' 接手。' }
  }
  if (!st) {
    let owners = []
    try { owners = await externalOwners(sid) } catch {}
    return { status: 'completed', to: keyOf(sid), released: false,
      reason: '本插件当前没有持有这个 Claude 会话，没有做改动。' + (owners.length ? ' 它目前由外部 Claude 进程占用（' + owners.map(o => 'PID ' + o.pid).join('、') + '）。' : '') }
  }
  if (st.busy) return { status: 'needs_user', to: keyOf(sid), released: false, reason: '目标正在运行一轮；请先 session_manage action=stop，停稳后再 release。' }
  const activeRequests = (await new Ledger().listRequests()).filter(r => r.to === keyOf(sid) && ACTIVE.has(r.status))
  if (activeRequests.length) return { status: 'needs_user', to: keyOf(sid), released: false, pending_requests: activeRequests.length, reason: '目标还有未完成的跨会话请求；请先等它们结束或 stop，再 release。' }
  try { st.q.close() } catch (e) { throw new AdminError('RELEASE_FAILED', '交还 Claude 会话失败：' + String(e?.message || e)) }
  const deadline = Date.now() + 5000
  while (!st.exited && Date.now() < deadline) await sleep(50)
  if (!st.exited) return { status: 'failed', to: keyOf(sid), released: false, reason: '已请求关闭 SDK 进程，但 5 秒内没有确认退出；仍保留为持有，未声称可交还。可稍后重试 release。' }
  held.delete(sid)
  try { await removePresence('claude', keyOf(sid)) } catch {}
  listCache = null
  return { status: 'completed', to: keyOf(sid), released: true, note: '已关闭本插件持有的 Claude SDK 进程并交还会话；会话记录、UUID 与授权保留。现在可在终端用 claude --resume ' + sid + ' 接手。' }
}

async function resume(a) {
  const sid = rawOf(String(a.sessionId || ''))
  await refreshBackgroundHeld()
  const existing = held.get(sid)
  if (existing && !(existing.via === 'bg' && existing.stopped)) return { status: 'failed', to: keyOf(sid), reason: '该 Claude 会话已在本插件中活着，不能重复恢复。' }
  const info = await findInfo(sid)
  if (!info) return { status: 'unreachable', to: keyOf(sid), reason: 'Claude 找不到这个会话：' + sid }
  if (info.archived) return { status: 'needs_user', to: keyOf(sid), reason: '目标已归档；请先 unarchive 再 resume。' }
  const pres = await livePresence()
  if (pres.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) return { status: 'needs_user', to: keyOf(sid), reason: '该 Claude 会话还有别的活进程（presence 仍有效），不能并发恢复。' }
  let owners
  try { owners = await externalOwners(sid) } catch (e) { return { status: 'needs_user', to: keyOf(sid), reason: '无法读取 Claude 活动索引，不能确认是否有外部终端占用；未恢复：' + String(e?.message || e) } }
  if (owners.length) return { status: 'needs_user', to: keyOf(sid), reason: ownerReason(owners), occupied_by: ownerInfo(owners) }
  if (bgKnown.has(sid)) {
    // These sessions were created via the official background-main path. Resume
    // must use the same path without extra flags: it reuses the saved plugin
    // options and the same UUID. Re-passing flags would make Claude start a copy.
    let row = null
    try { row = backgroundAgentRow(await backgroundAgents(), { sessionId: sid }) } catch (error) { return { status: 'failed', to: keyOf(sid), reason: '无法读取 Claude 后台会话状态：' + String(error?.message || error).slice(0, 200) } }
    if (row) return { status: 'needs_user', to: keyOf(sid), reason: '该会话已有活的后台主会话（short id ' + row.id + '），不能重复恢复。' }
    try { await runClaude(['--bg', '--resume', sid], 90000, info.cwd || undefined) } catch (error) { return { status: 'failed', to: keyOf(sid), reason: '恢复 Claude 后台主会话失败：' + String(error?.stderr || error?.message || error).slice(0, 500) } }
    const row2 = await waitBackgroundRow({ sessionId: sid }, 15000)
    if (!row2) return { status: 'failed', to: keyOf(sid), reason: '已请求恢复 Claude 后台主会话，但没有在 claude agents 中看到它。' }
    const st = existing && existing.via === 'bg' ? existing : { sessionId: sid, cwd: info.cwd || '', title: titleOf(info), archived: false, initSeen: true, actual: null, error: null, via: 'bg' }
    Object.assign(st, { sessionId: sid, cwd: st.cwd || info.cwd || '', title: st.title || titleOf(info), busy: isBackgroundBusy(row2), archived: false, initSeen: true, via: 'bg', shortId: row2.id || st.shortId, stopped: false })
    held.set(sid, st)
    const present = await waitPresenceFor(sid, 20000)
    if (!present) return { status: 'failed', to: keyOf(sid), reason: '已请求恢复 Claude 后台主会话，但同伴插件未出现在 presence 中；未报告为已恢复。' }
    listCache = null
    return { status: 'completed', to: keyOf(sid), resumed: true, session: describeHeld(st), note: '已恢复但未发送消息；原会话 ID 与授权保留。' }
  }
  const cliPath = claudeExecutable()
  const options = { resume: sid, cwd: info.cwd, plugins: [{ type: 'local', path: ROOT }], settings: { crossSessionInbound: 'accept' }, ...(cliPath ? { pathToClaudeCodeExecutable: cliPath } : {}) }
  const warm = await startup({ options, initializeTimeoutMs: 30000 })
  const q = warm.query((async function* idle() { await new Promise(() => {}) })())
  const st = { sessionId: sid, cwd: info.cwd || '', title: titleOf(info), busy: false, archived: false, initSeen: false, q, actual: null, error: null }
  held.set(sid, st)
  void pump(st, q)
  let present = false
  for (let i = 0; i < 15; i++) {
    const rows = await livePresence()
    if (rows.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) { present = true; break }
    await sleep(200)
  }
  if (!present) {
    try { q.close() } catch {}
    held.delete(sid)
    return { status: 'failed', to: keyOf(sid), reason: '已请求恢复，但同伴插件未出现在 presence 中；未报告为已恢复。' }
  }
  listCache = null
  return { status: 'completed', to: keyOf(sid), resumed: true, session: describeHeld(st), note: '已恢复但未发送消息；原会话 ID 与授权保留。' }
}

async function archive(a, undo) {
  await refreshBackgroundHeld()
  const sid = rawOf(String(a.sessionId || ''))
  const info = await findInfo(sid)
  if (!info) return { status: 'unreachable', to: keyOf(sid), reason: 'Claude 找不到这个会话：' + sid }
  const st = held.get(sid)
  const activeRequests = (await new Ledger().listRequests()).filter(r => r.to === keyOf(sid) && ACTIVE.has(r.status))
  if (undo) {
    if (!info.archived) return { status: 'completed', to: keyOf(sid), archived: false, note: '目标本来没有归档。' }
    await unarchiveSession(sid, info.cwd ? { dir: info.cwd } : undefined)
    try { await updateDesktopSession(sid, { isArchived: false }) } catch {}
    listCache = null
    return { status: 'completed', to: keyOf(sid), archived: false }
  }
  if (info.archived) return { status: 'completed', to: keyOf(sid), archived: true, note: '目标已归档。' }
  if (st?.busy || activeRequests.length) return { status: 'needs_user', to: keyOf(sid), reason: '目标有正在进行的轮次或待办请求；不静默停止或归档。请先决定是否 stop。', pending_requests: activeRequests.length }
  const pres = await livePresence()
  if (!st && pres.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) return { status: 'needs_user', to: keyOf(sid), reason: '有另一个活 Claude 进程正在使用该会话，不能从旁归档。' }
  if (!st) {
    let owners
    try { owners = await externalOwners(sid) } catch (e) { return { status: 'needs_user', to: keyOf(sid), reason: '无法读取 Claude 活动索引，不能确认是否有外部终端占用；未归档：' + String(e?.message || e) } }
    if (owners.length) return { status: 'needs_user', to: keyOf(sid), reason: ownerReason(owners), occupied_by: ownerInfo(owners) }
  }
  try { await archiveSession(sid, info.cwd ? { dir: info.cwd } : undefined) } catch (e) { throw new AdminError('ARCHIVE_FAILED', 'Claude 官方 archiveSession 失败：' + String(e?.message || e)) }
  if (st) st.archived = true
  try { await updateDesktopSession(sid, { isArchived: true }) } catch {}
  listCache = null
  return { status: 'completed', to: keyOf(sid), archived: true, note: '已用 Claude 官方 archiveSession 归档；记录保留，可 unarchive。' }
}

async function removeClaudeSession(a) {
  const sid = rawOf(String(a.sessionId || ''))
  await refreshBackgroundHeld()
  const st = held.get(sid)
  const info = await findInfo(sid)
  let bgRow = null
  try { bgRow = backgroundAgentRow(await backgroundAgents(), { sessionId: sid, shortId: st?.shortId }) } catch {}
  if (!st && !info && !bgRow) return { status: 'unreachable', to: keyOf(sid), deleted: false, reason: 'Claude 找不到这个会话：' + sid }
  const cwd = st?.cwd || info?.cwd || ''
  // Deleting something currently running in the user's own terminal would
  // break that terminal. A plugin-held session or a finished/cold one is ours
  // to remove. The manager was granted full authority; this is an outcome
  // check, not an extra approval dialog.
  if (!st && !bgRow) {
    let owners = []
    try { owners = await externalOwners(sid) } catch (error) { return { status: 'needs_user', to: keyOf(sid), deleted: false, reason: '无法确认会话是否被外部终端占用：' + String(error?.message || error) } }
    if (owners.length) {
      // Only the self-delete cleanup (delete_self / switch(delete_self:true))
      // passes force:true, and only Claude Desktop occupants may be ended.
      // A terminal/other owner is never killed; model-driven delete also never
      // passes force. After the desktop process exits its session is unowned and
      // the normal delete below applies (transcript + desktop tombstone).
      const desktopOnly = owners.every(o => o.entrypoint === 'claude-desktop-3p')
      if (a.force !== true || !desktopOnly) {
        return { status: 'needs_user', to: keyOf(sid), deleted: false, reason: '该 Claude 会话仍被外部 Claude 进程占用（' + owners.map(o => 'PID ' + o.pid).join('、') + '）；请先退出那个终端，再 delete。', occupied_by: ownerInfo(owners) }
      }
      for (const o of owners) { try { process.kill(o.pid, 'SIGTERM') } catch {} }
      let left = owners
      for (let i = 0; i < 40 && left.length; i += 1) {
        await sleep(100)
        try { left = await externalOwners(sid) } catch { break }
      }
      if (left.length) {
        for (const o of left) { try { process.kill(o.pid, 'SIGKILL') } catch {} }
        for (let i = 0; i < 20 && left.length; i += 1) {
          await sleep(100)
          try { left = await externalOwners(sid) } catch { break }
        }
      }
      if (left.length) return { status: 'needs_user', to: keyOf(sid), deleted: false, reason: '已请求结束桌面端进程，但它仍未退出；没有删除会话。', occupied_by: ownerInfo(left) }
      owners = []
    }
  }
  if (st?.busy) {
    if (st.via === 'bg') {
      try { await runClaude(['stop', st.shortId || bgRow?.id], 20000) } catch (error) { throw new AdminError('DELETE_FAILED', '停止目标失败：' + String(error?.stderr || error?.message || error).slice(0, 300)) }
      st.busy = false
    } else {
      try { await st.q.interrupt() } catch {}
      for (let i = 0; i < 60 && st.busy; i++) await sleep(100)
    }
  }
  const shortId = st?.shortId || bgRow?.id || ''
  if (shortId) {
    await cleanupBackground(sid, shortId, cwd)
  } else if (st?.q) {
    try { st.q.close() } catch {}
    for (let i = 0; i < 100 && !st.exited; i++) await sleep(50)
    try { await deleteSession(sid, cwd ? { dir: cwd } : undefined) } catch (error) { throw new AdminError('DELETE_FAILED', '删除 Claude 会话失败：' + String(error?.message || error).slice(0, 300)) }
  } else {
    try { await deleteSession(sid, cwd ? { dir: cwd } : undefined) } catch (error) { throw new AdminError('DELETE_FAILED', '删除 Claude 会话失败：' + String(error?.message || error).slice(0, 300)) }
  }
  held.delete(sid)
  if (bgKnown.delete(sid)) { try { await fs.writeFile(BG_STATE_FILE, JSON.stringify([...bgKnown]), { mode: 0o600 }) } catch {} }
  try { await removePresence('claude', keyOf(sid)) } catch {}
  listCache = null
  let remains = null
  try { remains = (await infos(true)).find(row => row.sessionId === sid) || null } catch {}
  if (remains) return { status: 'failed', to: keyOf(sid), deleted: false, reason: 'deleteSession 已调用，但 listSessions 仍能查到该会话。' }
  let desktopCleanup = null
  try { desktopCleanup = await tombstoneDesktopSessions(sid) } catch (error) { desktopCleanup = { removed: 0, error: String(error?.message || error).slice(0, 200) } }
  return { status: 'completed', to: keyOf(sid), deleted: true, note: '已永久删除该 Claude 会话（不可恢复）。', ...(desktopCleanup?.removed ? { desktop_records_removed: desktopCleanup.removed } : {}), ...(desktopCleanup?.error ? { desktop_cleanup_error: desktopCleanup.error } : {}) }
}

async function handle(method, args) {
  if (method === 'admin.list') return list()
  if (method === 'admin.renameTitle') return renameTitle(args)
  if (method === 'admin.create') return create(args)
  if (method === 'admin.stop') return stop(args)
  if (method === 'admin.release') return release(args)
  if (method === 'admin.resume') return resume(args)
  if (method === 'admin.archive') return archive(args, false)
  if (method === 'admin.unarchive') return archive(args, true)
  if (method === 'admin.delete') return removeClaudeSession(args)
  throw new AdminError('UNKNOWN_METHOD', 'unknown admin method: ' + method)
}

await fs.mkdir(DIR, { recursive: true, mode: 0o700 })
try { const stored = JSON.parse(await fs.readFile(BG_STATE_FILE, 'utf8')); if (Array.isArray(stored)) for (const id of stored) if (typeof id === 'string') bgKnown.add(id) } catch {}
const server = net.createServer(socket => {
  let buf = ''
  socket.on('data', chunk => {
    buf += chunk
    while (buf.includes('\n')) {
      const line = buf.slice(0, buf.indexOf('\n'))
      buf = buf.slice(buf.indexOf('\n') + 1)
      if (!line.trim()) continue
      Promise.resolve().then(async () => {
        let call
        try { call = JSON.parse(line) } catch { socket.write(JSON.stringify({ ok: false, error: { code: 'BAD_JSON', message: 'bad json' } }) + '\n'); return }
        try { socket.write(JSON.stringify({ ok: true, value: await handle(call.method, call.args || {}) }) + '\n') }
        catch (e) { socket.write(JSON.stringify({ ok: false, error: { code: e?.code || 'ADMIN_ERROR', message: String(e?.message || e).slice(0, 1000) } }) + '\n') }
      })
    }
  })
})
server.on('error', async err => {
  if (err.code === 'EADDRINUSE') process.exit(0)
  process.stderr.write(String(err) + '\n')
  process.exit(1)
})
server.listen(SOCK, () => { void fs.chmod(SOCK, 0o600).catch(() => {}) })
async function shutdown() {
  for (const st of held.values()) { try { st.q.close() } catch {} }
  try { await fs.unlink(SOCK) } catch {}
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
