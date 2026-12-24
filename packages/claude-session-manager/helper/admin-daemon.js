import { startup, listSessions, archiveSession, unarchiveSession } from '@anthropic-ai/claude-agent-sdk'
import net from 'node:net'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Ledger, defaultLedgerPath } from '../../core/src/ledger.js'
import { readPresence, removePresence } from '../../core/src/mailbox.js'
import { activeSessionOwners } from './session-activity.js'

// A long-lived, small Node helper. Claude mods cannot import Node or the SDK;
// they talk JSON-lines over a user-only Unix socket to this process. It keeps
// only SDK-owned live sessions in memory. Ledger/transcript stay on disk.
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const DIR = path.dirname(defaultLedgerPath(process.env))
const SOCK = path.join(DIR, 'claude-admin.sock')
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

function ownerInfo(owners) {
  return owners.map(o => ({ pid: o.pid, entrypoint: o.entrypoint || null, kind: o.kind || null, status: o.status || null }))
}

function ownerReason(owners) {
  const who = owners.map(o => 'PID ' + o.pid + (o.entrypoint ? ' (' + o.entrypoint + ')' : '')).join('、')
  return '该 Claude 会话仍被外部 Claude 进程占用（' + who + '）；请先退出那个终端会话，再恢复。'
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
    live: true,
    running: Boolean(st.busy),
    archived: Boolean(st.archived),
    managed_by_plugin: true,
  }
}

async function list() {
  const rows = await infos(false)
  const pres = await livePresence()
  const live = new Set(pres.map(p => rawOf(String(p.rawId || p.id || ''))).filter(Boolean))
  for (const sid of held.keys()) live.add(sid)
  const out = []
  const seen = new Set()
  for (const info of rows) {
    const sid = String(info.sessionId || '')
    if (!sid) continue
    seen.add(sid)
    const st = held.get(sid)
    const cwd = info.cwd || st?.cwd || ''
    out.push({
      rawId: sid, id: keyOf(sid), title: (st && st.initSeen ? st.title : '') || titleOf(info),
      cwd, runtime: 'claude', workspace: cwd ? path.basename(cwd) : '', workspacePath: cwd,
      live: live.has(sid), running: Boolean(st?.busy), archived: Boolean(info.archived),
      managed_by_plugin: Boolean(st),
    })
  }
  for (const st of held.values()) {
    if (!seen.has(st.sessionId)) out.push(describeHeld(st))
  }
  out.sort((a, b) => Number(b.live) - Number(a.live))
  return { status: 'completed', sessions: out }
}

async function create(a) {
  if (!a.cwd || typeof a.cwd !== 'string' || !path.isAbsolute(a.cwd)) throw new AdminError('INVALID_CWD', 'create 的 cwd 必须是绝对路径。')
  try { if (!(await fs.stat(a.cwd)).isDirectory()) throw new Error('not dir') } catch { throw new AdminError('INVALID_CWD', '目录不存在：' + a.cwd) }
  const sid = a.sessionId ? String(a.sessionId) : randomUUID()
  if (held.has(sid)) throw new AdminError('ALREADY_HELD', '该会话已由本插件持有。')
  if (a.permissionMode && !MODES.has(a.permissionMode)) throw new AdminError('INVALID_PERMISSION', 'Claude permissionMode 不支持：' + a.permissionMode + '。可选：' + [...MODES].join(', '))
  if (a.effort && !EFFORTS.has(a.effort)) throw new AdminError('INVALID_EFFORT', 'Claude effort 不支持：' + a.effort + '。可选：' + [...EFFORTS].join(', '))
  const requested = {}
  for (const k of ['title', 'model', 'effort', 'permissionMode']) if (a[k] !== undefined) requested[k] = a[k]
  // The user authorized this creation in the plugin setting. Attest the chosen
  // absolute workspace explicitly so the SDK's new-directory trust confirmation
  // does not block an unattended manager-created session. This does not relax
  // Claude's other permission rules; it is scoped to this one SDK session.
  const trustedCwd = await fs.realpath(a.cwd).catch(() => a.cwd)
  const options = {
    cwd: trustedCwd, sessionId: sid, plugins: [{ type: 'local', path: ROOT }],
    workspaceTrust: { accepted: true, directory: trustedCwd },
  }
  if (a.title) options.title = String(a.title).trim().slice(0, 120)
  if (a.model) options.model = String(a.model)
  if (a.effort) options.effort = a.effort
  if (a.permissionMode) {
    options.permissionMode = a.permissionMode
    if (a.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true
  }
  const warm = await startup({ options, initializeTimeoutMs: 30000 })
  const q = warm.query((async function* idle() { await new Promise(() => {}) })())
  const st = { sessionId: sid, cwd: trustedCwd, title: a.title || '', busy: false, archived: false, initSeen: false, q, actual: null, error: null }
  held.set(sid, st)
  void pump(st, q)
  let initInfo = null
  try { initInfo = await Promise.race([q.initializationResult(), sleep(5000).then(() => null)]) } catch {}
  // The mods plugin writes a presence only after it is really loaded in this
  // CLI process. Wait briefly for it; otherwise a created session could look
  // alive while unable to process the common mailbox.
  let present = false
  for (let i = 0; i < 15; i++) {
    const rows = await livePresence()
    if (rows.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) { present = true; break }
    await sleep(200)
  }
  if (!present) {
    try { q.close() } catch {}
    held.delete(sid)
    throw new AdminError('PLUGIN_NOT_LOADED', 'Claude 进程已启动，但同伴插件没有发布 presence；未把该会话报告为可管理。')
  }
  listCache = null
  const actualObserved = st.actual && typeof st.actual === 'object' ? st.actual : null
  return {
    status: 'completed', session: describeHeld(st), requested,
    actual: { ...(actualObserved || { runtime: 'claude', cwd: trustedCwd, title: st.title || null, pending_verification: 'Claude SDK 在首轮开始前不暴露实际 model/effort；已按给出的启动选项创建，首轮 init 后补齐。' }), workspace_trust: { accepted: true, directory: trustedCwd } },
    init: initInfo ? { plugins_applied: initInfo.plugins_applied ?? null, claude_code_version: initInfo.claude_code_version ?? null } : null,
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
  const st = held.get(sid)
  if (!st) return { status: 'unsupported', to: keyOf(sid), stopped: false, reason: '该 Claude 会话不是本插件用 SDK 持有；不能打断用户在终端里的会话。' }
  if (!st.busy) return { status: 'completed', to: keyOf(sid), stopped: false, reason: '目标当前没有运行中的轮次。' }
  try { await st.q.interrupt() } catch (e) { throw new AdminError('INTERRUPT_FAILED', '停止 Claude 当前轮失败：' + String(e?.message || e)) }
  for (let i = 0; i < 60 && st.busy; i++) await sleep(100)
  return { status: 'completed', to: keyOf(sid), stopped: true, settled: !st.busy }
}

async function release(a) {
  const sid = rawOf(String(a.sessionId || ''))
  const st = held.get(sid)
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
  if (held.has(sid)) return { status: 'failed', to: keyOf(sid), reason: '该 Claude 会话已在本插件中活着，不能重复恢复。' }
  const info = await findInfo(sid)
  if (!info) return { status: 'unreachable', to: keyOf(sid), reason: 'Claude 找不到这个会话：' + sid }
  if (info.archived) return { status: 'needs_user', to: keyOf(sid), reason: '目标已归档；请先 unarchive 再 resume。' }
  const pres = await livePresence()
  if (pres.some(p => rawOf(String(p.rawId || p.id || '')) === sid)) return { status: 'needs_user', to: keyOf(sid), reason: '该 Claude 会话还有别的活进程（presence 仍有效），不能并发恢复。' }
  let owners
  try { owners = await externalOwners(sid) } catch (e) { return { status: 'needs_user', to: keyOf(sid), reason: '无法读取 Claude 活动索引，不能确认是否有外部终端占用；未恢复：' + String(e?.message || e) } }
  if (owners.length) return { status: 'needs_user', to: keyOf(sid), reason: ownerReason(owners), occupied_by: ownerInfo(owners) }
  const options = { resume: sid, cwd: info.cwd, plugins: [{ type: 'local', path: ROOT }] }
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
  const sid = rawOf(String(a.sessionId || ''))
  const info = await findInfo(sid)
  if (!info) return { status: 'unreachable', to: keyOf(sid), reason: 'Claude 找不到这个会话：' + sid }
  const st = held.get(sid)
  const activeRequests = (await new Ledger().listRequests()).filter(r => r.to === keyOf(sid) && ACTIVE.has(r.status))
  if (undo) {
    if (!info.archived) return { status: 'completed', to: keyOf(sid), archived: false, note: '目标本来没有归档。' }
    await unarchiveSession(sid, info.cwd ? { dir: info.cwd } : undefined)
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
  listCache = null
  return { status: 'completed', to: keyOf(sid), archived: true, note: '已用 Claude 官方 archiveSession 归档；记录保留，可 unarchive。' }
}

async function handle(method, args) {
  if (method === 'admin.list') return list()
  if (method === 'admin.create') return create(args)
  if (method === 'admin.stop') return stop(args)
  if (method === 'admin.release') return release(args)
  if (method === 'admin.resume') return resume(args)
  if (method === 'admin.archive') return archive(args, false)
  if (method === 'admin.unarchive') return archive(args, true)
  throw new AdminError('UNKNOWN_METHOD', 'unknown admin method: ' + method)
}

await fs.mkdir(DIR, { recursive: true, mode: 0o700 })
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
