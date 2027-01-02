import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { execFile } from 'node:child_process'
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { Ledger, defaultLedgerPath, LINK_ACTIONS } from '../../core/src/ledger.js'
import { createFabric, setFabricConfig, INBOX_DIR_NAME } from '../../core/src/fabric.js'
import { enqueue, listEnvelopes, claim, readPresence, publishPresence, removePresence } from '../../core/src/mailbox.js'
import { attachAccessRoutes } from './access-api.js'
import { stripAccessTitleMark, titleWithAccessMark } from '../../core/src/access-marks.js'
import { claudeTranscriptCursor, pollClaudePeerReply } from '../../claude-session-manager/helper/peer-message.js'
import { listDesktopSessions, desktopFolderOf } from '../../claude-session-manager/helper/claude-desktop.js'
import { searchClaudeTranscripts } from '../../claude-session-manager/helper/claude-transcript-search.js'
import { workspaceMainDirectoryOf, optionalSessionSearch, resolvedAgentOf } from './dsh-compat.js'

export const name = 'dsh-session-manager'
export const inject = [
  'agents', 'tools', 'sessionQuery', 'sessionController', 'workspaceRegistry',
  'agentPresets', 'permissionPresets', 'agentDefaultModel', 'agentLoop', 'sessionPersistence',
]

const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const APPROVAL_RANK = { ask: 0, never: 1 }
const ACTIVE_REQUEST = new Set(['queued', 'anchored', 'accepted'])
const DONE_REQUEST = new Set(['completed', 'delivered', 'stopped', 'failed', 'unreachable', 'needs_user', 'unsupported'])
const TASK_NAMES = ['session_task', 'session_workspaces']
const MANAGE_NAMES = ['session_task', 'session_manage', 'session_workspaces']
const MAX_REPLY = 12000
const DEFAULT_WAIT_MS = 120000
// Prefer the bundled helper: it includes the Claude SDK dependency and works on
// Windows checkouts without node_modules (source helper spawns the bundled daemon too).
const CLAUDE_HELPER = fileURLToPath(new URL('../../claude-session-manager/helper-dist/rpc.js', import.meta.url))
const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']
const CREATE_ACCESS_LEVELS = ['none', 'contact', 'manage']
const ACCESS_RANK = { none: 0, contact: 1, manage: 2 }
// Conservative ceiling of each documented Claude permission mode expressed
// in DSH's sandbox/approval coordinates. Mode names are not a shared enum:
// auto keeps a guard (approval=ask), so it cannot mint DSH full+never.
const CLAUDE_MODE_BOUNDARY = {
  plan: { sandbox: 'read-only', approval: 'ask' },
  default: { sandbox: 'read-only', approval: 'ask' },
  dontAsk: { sandbox: 'read-only', approval: 'ask' },
  acceptEdits: { sandbox: 'workspace-write', approval: 'ask' },
  auto: { sandbox: 'danger-full-access', approval: 'ask' },
  bypassPermissions: { sandbox: 'danger-full-access', approval: 'never' },
}
// User-level policy for sessions created through session_manage. The plugin
// setting is a ceiling: a manager may ask for less or equal, never for more.
const CREATED_SESSION_PERMISSION_PROFILES = {
  full: { dsh: 'danger-full-access', claude: 'bypassPermissions', label: '完全权限' },
  workspace: { dsh: 'workspace-write', claude: 'acceptEdits', label: '工作区可写' },
  readonly: { dsh: 'read-only', claude: 'plan', label: '只读' },
}

function fail(reason) {
  return { status: 'failed', reason }
}

function errorText(error) {
  const text = String(error?.message ?? error ?? '未知错误')
  return text.length > 400 ? text.slice(0, 400) + '…' : text
}

function callClaudeHelper(method, args = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLAUDE_HELPER], {
      timeout: 70000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        const wrapped = new Error('Claude helper 失败：' + errorText(error) + (stderr ? ' ' + String(stderr).trim().slice(0, 300) : ''))
        if (error.code) wrapped.code = error.code
        reject(wrapped)
        return
      }
      let answer
      try { answer = JSON.parse(String(stdout).trim()) } catch {
        reject(new Error('Claude helper 返回了无法解析的内容。'))
        return
      }
      if (!answer || !answer.ok) {
        const refused = new Error(answer?.error?.message || 'Claude helper 调用失败。')
        if (answer?.error?.code) refused.code = answer.error.code
        reject(refused)
        return
      }
      resolve(answer.value)
    })
    child.stdin.end(JSON.stringify({ method, args }))
  })
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function norm(value) {
  return asText(value).trim().toLowerCase()
}

function sessionKey(id) {
  const raw = String(id)
  return raw.startsWith('dsh:') ? raw : 'dsh:' + raw
}

function rawIdOf(key) {
  return key.startsWith('dsh:') ? key.slice(4) : key
}

function sameSet(a, b) {
  if (!a || !b || a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

function isMainAgent(agent) {
  const origin = agent?.session?.header?.origin
  return origin !== 'subagent' && origin !== 'side'
}

export async function settleStoppedRequests(targetId, requests, { ledger, waiters, deliverReceiptEntries, reason = '目标当前轮被停止' }) {
  const now = Date.now()
  let stoppedRequests = 0
  const pendingReceipts = []
  for (const request of requests) {
    if (request.to !== targetId || !ACTIVE_REQUEST.has(request.status)) continue
    const waiter = waiters.get(request.id)
    const patch = { status: 'stopped', finishedAt: now, reason }
    if (waiter) patch.receiptSentAt = Date.now()
    const updated = await ledger.updateRequest(request.id, patch, { ifStatusIn: ['queued', 'anchored', 'accepted'] })
    if (!updated.changed) continue
    stoppedRequests += 1
    if (waiter) {
      waiters.delete(request.id)
      waiter.resolve({ kind: 'done', status: 'stopped', reply: undefined, reason })
    } else {
      pendingReceipts.push({ request: updated.request || request, status: 'stopped', reply: undefined, reason })
    }
  }
  if (pendingReceipts.length) await deliverReceiptEntries(pendingReceipts)
  return stoppedRequests
}

/**
 * Strip the pieces hosts put into desktop chat turns for the model only
 * (system reminders, slash-command markup). What remains is what the human
 * typed and what the WeChat chat should show.
 */
const DESKTOP_HIDDEN_TAGS = ['system-reminder', 'command-name', 'command-message', 'command-args', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat']
export function cleanDesktopText(value) {
  let text = typeof value === 'string' ? value : ''
  if (!text) return ''
  for (const tag of DESKTOP_HIDDEN_TAGS) {
    text = text.replace(new RegExp('<' + tag + '>[\\s\\S]*?</' + tag + '>', 'gi'), ' ')
  }
  text = text.replace(/<\/?(?:system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)\b[^>]*>/gi, ' ')
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

function waitTimeoutMs() {
  const raw = Number(process.env.DSH_SESSION_MANAGER_WAIT_MS)
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_WAIT_MS
  return Math.min(raw, 10 * 60 * 1000)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function extraFields(args, allowed) {
  return Object.keys(args).filter(key => !allowed.includes(key))
}

function clipReply(reply) {
  const text = asText(reply)
  if (text.length <= MAX_REPLY) return { text, truncated: false }
  return {
    text: text.slice(0, MAX_REPLY) + '\n\n（回执已截断：原文 ' + text.length + ' 字符。可凭 request_id 请目标会话分段再发。）',
    truncated: true,
  }
}

function clipPushText(text, max = 6000) {
  const value = String(text ?? '').trim()
  if (value.length <= max) return value
  return value.slice(0, max) + '\n…（已截断，原文 ' + value.length + ' 字符）'
}

// Tool results are validated by the host as lossless JSON. Optional object
// properties with undefined values are omitted by JSON.stringify but still
// fail that validation before rendering, so normalize at the tool boundary.
function lossless(value) {
  return JSON.parse(JSON.stringify(value))
}

function publicCandidate(record) {
  return {
    id: record.id,
    title: record.title || '（未命名）',
    workspace: record.workspace || '',
    runtime: record.runtime || 'dsh',
    live: record.live,
    archived: record.archived,
  }
}

function publicSession(record, access) {
  return {
    id: record.id,
    title: record.title || '（未命名）',
    cwd: record.cwd || record.workspacePath || '',
    runtime: record.runtime || 'dsh',
    workspace: record.workspace || '',
    workspace_id: record.workspaceId || '',
    workspace_path: record.workspacePath || record.cwd || '',
    managed_by_plugin: Boolean(record.managed_by_plugin),
    live: record.live,
    running: record.running,
    archived: record.archived,
    access: access || 'none',
    ...(Array.isArray(record.occupied_by) && record.occupied_by.length ? { occupied_by: record.occupied_by } : {}),
  }
}

function localTimeText(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return null
  const d = new Date(n)
  const p = v => String(v).padStart(2, '0')
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
}

function publicRequest(request) {
  return {
    request_id: request.id,
    status: request.status,
    from: request.from,
    from_title: request.fromTitle,
    to: request.to,
    created_at: request.createdAt,
    reason: request.reason || null,
  }
}

export function apply(ctx) {
  const ledger = new Ledger({ path: defaultLedgerPath(process.env) })
  // LAN device fabric: a paired device may manage sessions on this machine and
  // send tasks using the same language (manage actions + task requests).
  // Opt-out via DSH_SESSION_MANAGER_DISABLE_FABRIC (tests / local-only users).
  let fabric = null
  let fabricStarting = null
  let fabricError = ''
  const fabricHandlers = {
    manage: async (params, from) => await handleRemoteDeviceManage(params, from),
    task: async (params, from) => await handleRemoteDeviceTask(params, from),
    file_offer: async (params, from) => await handleRemoteDeviceFileOffer(params, from),
    receipt: async (params, from) => await handleRemoteDeviceReceipt(params, from),
  }
  function startFabric(httpPort) {
    return (async () => {
      const options = { env: process.env, handlers: fabricHandlers }
      if (httpPort !== undefined && httpPort !== null) options.httpPort = httpPort
      const created = await createFabric(options)
      await created.start()
      fabric = created
      fabricError = ''
      try { if (typeof ctx.provide === 'function') ctx.provide('sessionManagerFabric', created) } catch {}
      return created
    })().catch(error => { fabricError = errorText(error); logWarn('session-manager: 启动局域网设备服务失败（设备相关功能不可用）', error); fabric = null; return null })
  }
  if (!process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC) fabricStarting = startFabric()
  async function ensureFabric() {
    if (fabric) return fabric
    if (fabricStarting) { try { await fabricStarting } catch {} }
    return fabric
  }
  // Change the LAN HTTP port from the settings page: persist it and restart the
  // device service (identity, trusted devices and pending state stay on disk).
  async function setFabricPort(port) {
    if (process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC) return fail('设备服务已被禁用，不能修改端口。')
    const previous = fabric
    const previousPort = previous ? previous.publicIdentity().httpPort : null
    const wanted = port === null || port === undefined ? null : port
    if (previous && wanted !== null && wanted === previousPort) return { status: 'completed', port: wanted }
    if (previous) { try { await previous.stop() } catch {} }
    fabric = null
    fabricStarting = null
    try { await setFabricConfig(process.env, { httpPort: wanted }) }
    catch (error) { return fail('保存端口设置失败：' + errorText(error)) }
    fabricStarting = startFabric(wanted === null ? undefined : wanted)
    const started = await fabricStarting
    if (!started) {
      // Never leave the device service down after a failed port change: restore
      // the previous port and restart it (the old listener was already stopped).
      const reason = fabricError || '未知原因'
      const restore = previousPort && previousPort > 0 ? previousPort : null
      try {
        await setFabricConfig(process.env, { httpPort: restore })
        fabricStarting = startFabric(restore || undefined)
        await fabricStarting
      } catch {}
      return fail('设备服务启动失败（端口可能被其他程序占用）：' + reason + (restore ? '；已恢复原端口 ' + restore : ''))
    }
    return { status: 'completed', port: started.publicIdentity().httpPort }
  }
  const visible = new WeakMap()
  const toolMap = new Map()
  const waiters = new Map()
  const currentTurns = new Map()
  const lastText = new Map()
  // WeChat target mirror: every non-WeChat user message that enters the linked
  // session (typed on the computer, sent by another session, or a task receipt)
  // is pushed to the WeChat chat, and so is the final reply of every turn that
  // was not started by a WeChat message. Keys are `sid\0turn`.
  const turnPushKinds = new Map()
  const wechatTurnKeys = new Set()
  // The host only returns a bare Agent from ctx.agents.get(); its disposable
  // AgentHandle is kept by the agent-loop factory. Capture that teardown when
  // the agent is announced, so session_manage delete can truly free it.
  const agentDisposers = new Map()
  let knownAgentDisposers = new Set()
  try {
    const live = ctx.agentLoop?.ownership?.liveAgents
    if (live instanceof Set) knownAgentDisposers = new Set(live)
  } catch {}
  let disposed = false
  let wechatPushSink = null
  let wechatFileSink = null
  const claudePushWatch = { rawId: null, file: null, offset: 0, turnKind: null, turnText: '', turnPushed: false, wechatPending: false, busy: false }
  let peerWatchesResumed = false
  let eventQueue = Promise.resolve()
  let lastLevels = null
  let pendingMarkTargets = new Set()
  let marksBusy = false
  let marksCheckedAt = 0
  let marksFullQueued = false
  let syncPromise = null
  let syncQueued = false

  function logWarn(message, error) {
    try {
      if (typeof ctx.logger?.warn === 'function') {
        if (error === undefined) ctx.logger.warn(message)
        else ctx.logger.warn(message, error)
      }
    } catch {}
  }

  let claudeRowsCache = []
  let claudeRowsAt = 0
  let claudeWarningAt = 0

  let claudeRowsRefreshing = false
  async function refreshClaudeRows() {
    try {
      const result = await callClaudeHelper('admin.list', {})
      claudeRowsCache = Array.isArray(result?.sessions) ? result.sessions : []
      claudeRowsAt = Date.now()
    } catch (error) {
      const now = Date.now()
      if (now - claudeWarningAt > 30000) {
        logWarn('session-manager: 读取 Claude 会话列表失败，继续使用已知记录', error)
        claudeWarningAt = now
      }
      claudeRowsAt = now
    }
  }
  async function claudeAdminRows(force = false) {
    if (process.env.DSH_SESSION_MANAGER_DISABLE_CLAUDE === '1') return []
    const now = Date.now()
    if (!force && now - claudeRowsAt < 1500) return claudeRowsCache
    if (!force && claudeRowsAt > 0) {
      if (!claudeRowsRefreshing) {
        claudeRowsRefreshing = true
        void refreshClaudeRows().finally(() => { claudeRowsRefreshing = false })
      }
      return claudeRowsCache
    }
    await refreshClaudeRows()
    return claudeRowsCache
  }

  const titleCache = new Map()
  const TITLE_CACHE_TTL_MS = 60 * 60 * 1000

  async function titleOf(rawId) {
    const cached = titleCache.get(rawId)
    if (cached && Date.now() - cached.at < TITLE_CACHE_TTL_MS) return cached.title
    try {
      const snapshot = await ctx.sessionQuery.readTitle(rawId)
      // The host returns a SessionTitleSnapshot ({ title, ... }), while older
      // mocks/tests may provide the string directly. Accept both.
      const title = typeof snapshot === 'string' ? snapshot.trim() : (typeof snapshot?.title === 'string' ? snapshot.title.trim() : '')
      titleCache.set(rawId, { title, at: Date.now() })
      return title
    } catch {
      return ''
    }
  }

  async function getMainRecords() {
    const workspaces = (await ctx.workspaceRegistry.list()) || []
    const archived = new Set(ctx.workspaceRegistry.archivedSessionIds || [])
    const workspaceBySession = new Map()
    for (const workspace of workspaces) {
      for (const sid of workspace.sessionIds || []) workspaceBySession.set(String(sid), workspace)
    }
    const records = []
    const rawRecords = await ctx.sessionQuery.listSessions()
    const dshBases = []
    for (const raw of rawRecords) {
      const header = raw.header || {}
      if (header.origin === 'subagent' || header.origin === 'side') continue
      const sid = String(header.id)
      const agent = ctx.agents.get(sid)
      const workspace = workspaceBySession.get(sid)
      dshBases.push({ header, sid, agent, workspace })
    }
    const titles = await Promise.all(dshBases.map(base => titleOf(base.sid)))
    for (let index = 0; index < dshBases.length; index++) {
      const { header, sid, agent, workspace } = dshBases[index]
      records.push({
        rawId: sid,
        id: sessionKey(sid),
        title: titles[index],
        cwd: header.cwd || '',
        runtime: 'dsh',
        workspaceId: workspace?.id ? String(workspace.id) : '',
        workspace: workspace?.title || (header.cwd ? basename(header.cwd) : ''),
        workspacePath: workspaceMainDirectory(workspace) || header.cwd || '',
        // The real agent registry is authoritative; sessionQuery raw.live can
        // outlive the agent after a plugin reload (stale ghost).
        live: Boolean(agent),
        running: agent?.status === 'running',
        archived: archived.has(sid),
      })
    }
    // Claude has two complementary sources: the SDK daemon's official session
    // index (including saved and archived sessions) and fresh presence files
    // from a user's normal interactive Claude process. Merge them by stable id.
    const claudeById = new Map()
    try {
      const presences = await readPresence('claude', { env: process.env })
      for (const presence of presences) {
        if (!presence?.id || !String(presence.id).startsWith('claude:')) continue
        const cwd = presence.cwd || ''
        claudeById.set(String(presence.id), {
          rawId: String(presence.rawId || presence.id.slice(7)),
          id: String(presence.id),
          title: presence.title || '',
          cwd,
          runtime: 'claude',
          workspaceId: '',
          workspace: cwd ? basename(cwd) : '',
          workspacePath: cwd,
          live: presence.live !== false,
          running: false,
          archived: false,
          managed_by_plugin: false,
        })
      }
    } catch (error) {
      logWarn('session-manager: 读取 Claude presence 失败', error)
    }
    for (const row of await claudeAdminRows()) {
      if (!row?.id || !String(row.id).startsWith('claude:')) continue
      const id = String(row.id)
      const prior = claudeById.get(id)
      const cwd = row.cwd || prior?.cwd || ''
      claudeById.set(id, {
        ...prior,
        ...row,
        rawId: String(row.rawId || prior?.rawId || id.slice(7)),
        id,
        title: row.title || prior?.title || '',
        cwd,
        runtime: 'claude',
        workspaceId: '',
        workspace: row.workspace || (cwd ? basename(cwd) : ''),
        workspacePath: row.workspacePath || cwd,
        live: Boolean(row.live || prior?.live),
        running: Boolean(row.running || prior?.running),
        archived: Boolean(row.archived),
        managed_by_plugin: Boolean(row.managed_by_plugin),
      })
    }
    records.push(...claudeById.values())
    return records
  }

  // Access settings are rendered on every composer menu open. Resolve only the
  // titles actually referenced by this session's grants (usually none: a
  // direct user grant has no session source), without enumerating all sessions
  // or waking the Claude admin helper just to show a label.
  async function accessTitleHints(ids) {
    const wanted = new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string'))
    const titles = new Map()
    const dshIds = Array.from(wanted).filter(id => id.startsWith('dsh:'))
    await Promise.all(dshIds.map(async id => {
      const title = await titleOf(id.slice(4))
      if (title) titles.set(id, title)
    }))
    const claudeIds = new Set(Array.from(wanted).filter(id => id.startsWith('claude:')))
    if (claudeIds.size > 0) {
      try {
        const presences = await readPresence('claude', { env: process.env })
        for (const presence of presences) {
          if (presence?.id && claudeIds.has(String(presence.id)) && presence.title) titles.set(String(presence.id), String(presence.title))
        }
      } catch {}
      for (const row of claudeRowsCache) {
        if (row?.id && claudeIds.has(String(row.id)) && row.title && !titles.has(String(row.id))) titles.set(String(row.id), String(row.title))
      }
    }
    return titles
  }

  // Validate an access target without calling getMainRecords: the old path
  // waited for every DSH title plus a full Claude admin listing before a
  // simple level change could be accepted.
  async function accessTargetExists(id) {
    if (typeof id !== 'string') return false
    const separator = id.indexOf(':')
    if (separator < 1) return false
    const runtime = id.slice(0, separator)
    const rawId = id.slice(separator + 1)
    if (runtime === 'dsh') {
      const rawRecords = await ctx.sessionQuery.listSessions()
      return rawRecords.some(raw => {
        const header = raw?.header || {}
        return String(header.id) === rawId && header.origin !== 'subagent' && header.origin !== 'side'
      })
    }
    if (runtime === 'claude') {
      try {
        const presences = await readPresence('claude', { env: process.env })
        if (presences.some(presence => String(presence?.id) === id)) return true
      } catch {}
      if (claudeRowsCache.some(row => String(row?.id) === id)) return true
      const rows = await claudeAdminRows()
      return rows.some(row => String(row?.id) === id)
    }
    return false
  }

  function workspaceMainDirectory(workspace) { return workspaceMainDirectoryOf(ctx, workspace) }

  function workspaceMatches(record, query) {
    const q = norm(query)
    if (!q) return true
    return [record.workspaceId, record.workspace, record.workspacePath, record.cwd, basename(record.workspacePath || '')]
      .some(value => norm(value).includes(q))
  }

  async function resolveTarget({ to, workspace }) {
    if (typeof to !== 'string' || !to.trim()) return { ok: false, out: fail('缺少 to：请给目标主会话的稳定 ID 或唯一标题。') }
    const ref = to.trim()
    let rows = await getMainRecords()
    if (workspace !== undefined) rows = rows.filter(record => workspaceMatches(record, workspace))
    let hit = rows.find(record => record.id === ref || record.rawId === ref)
    if (!hit) {
      const q = norm(ref)
      const titleValues = record => [record.title, ...(Array.isArray(record.title_aliases) ? record.title_aliases : [])].filter(Boolean).map(norm)
      let hits = rows.filter(record => titleValues(record).some(value => value === q))
      if (hits.length === 0) hits = rows.filter(record => titleValues(record).some(value => value.includes(q)))
      if (hits.length === 0) {
        return { ok: false, out: { status: 'unreachable', reason: '没有找到匹配的主会话：' + ref, retryable: true, hint: '如果目标刚创建/刚恢复，可能还差不到 1 秒才可见；稍等再重试，或先 list/status 核对。仍找不到就请检查 to 的 ID 或标题。' } }
      }
      if (hits.length > 1) {
        return {
          ok: false,
          out: {
            status: 'needs_user',
            reason: '目标标题匹配多个主会话，需要更明确的稳定 ID 或 workspace 限定；没有发送任何消息。',
            candidates: hits.slice(0, 8).map(publicCandidate),
            total_matches: hits.length,
          },
        }
      }
      hit = hits[0]
    }
    return { ok: true, record: hit }
  }

  async function resolveWorkspaceForCreate(workspaceArg, agent) {
    const workspaces = (await ctx.workspaceRegistry.list()) || []
    if (workspaceArg !== undefined) {
      if (typeof workspaceArg !== 'string' || !workspaceArg.trim()) return { ok: false, out: fail('workspace 必须是非空的工作区名或路径。') }
      const q = norm(workspaceArg)
      const hits = workspaces.filter(workspace => {
        const dir = workspaceMainDirectory(workspace)
        return norm(workspace.id) === q
          || norm(dir) === q
          || norm(workspace.title) === q
          || norm(dir).includes(q)
          || norm(workspace.title).includes(q)
      })
      if (hits.length === 0) {
        // A manager may create the first session of a brand-new project. Only
        // an explicit absolute directory is eligible; names still require an
        // existing workspace. The host registry owns canonicalization, the
        // directory check, persistence and reusing a same-path workspace.
        if (isAbsolute(workspaceArg)) {
          try {
            // Opening a brand-new project is a normal manager operation: make
            // the directory before the workspace registry checks it exists.
            await mkdir(workspaceArg, { recursive: true })
            const created = await ctx.workspaceRegistry.create(workspaceArg, basename(workspaceArg))
            if (created && created.id !== undefined) return { ok: true, workspace: created }
          } catch (error) {
            return { ok: false, out: fail('没有找到工作区，也无法把这个绝对目录注册为 DSH 工作区：' + errorText(error)) }
          }
        }
        return {
          ok: false,
          out: { status: 'unreachable', reason: '没有找到工作区：' + workspaceArg, candidates: workspaces.map(w => ({ id: String(w.id), title: w.title, path: workspaceMainDirectory(w) })) },
        }
      }
      if (hits.length > 1) {
        return { ok: false, out: { status: 'needs_user', reason: '工作区名匹配多个目录，请改用完整路径或工作区 ID。', candidates: hits.map(w => ({ id: String(w.id), title: w.title, path: workspaceMainDirectory(w) })) } }
      }
      return { ok: true, workspace: hits[0] }
    }
    const sid = String(agent.session.id)
    const chosen = workspaces.find(w => (w.sessionIds || []).map(String).includes(sid))
    if (!chosen) return { ok: false, out: { status: 'needs_user', reason: '无法确定调用者当前工作区；请传 workspace（工作区名或路径）。' } }
    return { ok: true, workspace: chosen }
  }

  function permissionWithin(callerSpec, requestedSpec) {
    if (!callerSpec || !requestedSpec) return false
    const callerSandbox = SANDBOX_RANK[callerSpec.sandbox]
    const requestedSandbox = SANDBOX_RANK[requestedSpec.sandbox]
    const callerApproval = APPROVAL_RANK[callerSpec.approval]
    const requestedApproval = APPROVAL_RANK[requestedSpec.approval]
    if (callerSandbox === undefined || requestedSandbox === undefined || callerApproval === undefined || requestedApproval === undefined) return false
    return requestedSandbox <= callerSandbox && requestedApproval <= callerApproval
  }

  function safeJson(value) {
    return JSON.stringify(value)
  }

  function receiptTextFor(request, status, reply, reason) {
    const toTitle = request.toTitle || '（未命名目标）'
    let text = '【跨会话回执 · 宿主自动投递，不是新的用户请求】\n'
      + 'request_id: ' + request.id + '\n'
      + '来自: ' + toTitle + ' (' + request.to + ')\n'
      + '状态: ' + status + '\n'
    if (status === 'completed') {
      const clipped = clipReply(reply)
      text += clipped.truncated ? '\n最终答复（已截断）:\n' + clipped.text : '\n最终答复:\n' + (clipped.text || '（目标完成了这一轮，但没有文字答复。）')
    } else {
      text += '\n' + (reason ? '原因: ' + reason + '\n' : '') + '这个请求没有可用的最终答复，不会自动重试。'
    }
    return text
  }

  function mergedReceiptText(entries) {
    return '【跨会话回执 · 宿主自动投递 · 已合并 ' + entries.length + ' 条，不是新的用户请求】\n'
      + '同一个发起会话的 ' + entries.length + ' 条请求结果合并如下（不用逐条回复“收到”）：\n\n'
      + entries.map((entry, index) => '（' + (index + 1) + '/' + entries.length + '）\n'
        + receiptTextFor(entry.request, entry.status, entry.reply, entry.reason)).join('\n\n————————————\n\n')
  }

  // Send one receipt per origin. A fresh ledger read gates already-delivered
  // requests (receiptSentAt). Several completions from one origin are merged
  // into a single wake-up instead of sending N separate receipts.
  async function deliverReceiptEntries(entries) {
    if (!entries.length) return 0
    const ready = []
    for (const entry of entries) {
      const fresh = await ledger.getRequest(entry.request.id)
      if (!fresh || fresh.receiptSentAt) continue
      ready.push({ ...entry, request: fresh })
    }
    if (!ready.length) return 0
    const groups = new Map()
    for (const entry of ready) {
      const list = groups.get(entry.request.from) || []
      list.push(entry)
      groups.set(entry.request.from, list)
    }
    let delivered = 0
    for (const group of groups.values()) {
      const first = group[0].request
      const ids = group.map(entry => entry.request.id)
      const text = group.length === 1
        ? receiptTextFor(first, group[0].status, group[0].reply, group[0].reason)
        : mergedReceiptText(group)
      let sent = false
      if (first.from.startsWith('claude:')) {
        try {
          await enqueue('claude', {
            kind: 'receipt', requestId: first.id, requestIds: ids, fromId: first.to, toId: first.from, text,
          }, process.env)
          sent = true
        } catch (error) { logWarn('session-manager: 无法投递 Claude 回执 ' + ids.join(','), error) }
      } else if (first.from.startsWith('device:')) {
        // Cross-device origin: the synchronous remote call may already have
        // timed out while the task was still running. Deliver the receipt back
        // over the paired-device channel so the origin session wakes up.
        const match = /^device:([^:]+):(.+)$/.exec(first.from)
        if (match) {
          try {
            const service = await ensureFabric()
            if (service) {
              const result = await service.request(match[1], 'receipt', {
                fromId: first.to,
                fromTitle: first.toTitle || '远程会话',
                toId: match[2],
                requestId: first.id,
                requestIds: ids,
                text,
              }, { timeoutMs: 15000 })
              sent = result?.status === 'completed' && result?.delivered === true
            }
          } catch (error) { logWarn('session-manager: 无法回传跨设备回执 ' + ids.join(','), error) }
        }
      } else {
        const originAgent = ctx.agents.get(rawIdOf(first.from))
        if (originAgent && isMainAgent(originAgent)) {
          const message = {
            id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
            source: {
              kind: 'user', sessionManager: true, form: 'relay', purpose: 'receipt', requestId: first.id, requestIds: ids,
              fromSessionId: first.to, fromTitle: first.toTitle || '（未命名目标）',
            },
          }
          try { await originAgent.steer(message); sent = true } catch (error) { logWarn('session-manager: 无法投递回执 ' + ids.join(','), error) }
        }
      }
      if (!sent) continue
      const at = Date.now()
      for (const entry of group) await ledger.updateRequest(entry.request.id, { receiptSentAt: at })
      delivered += group.length
    }
    return delivered
  }

  async function sendReceipt(request, status, reply, reason) {
    const sent = await deliverReceiptEntries([{ request, status, reply, reason }])
    return sent > 0
  }

  function waitOutcome(id, timeoutMs, signal) {
    return new Promise(resolve => {
      let settled = false
      let timer
      const onAbort = () => finish({ kind: 'aborted' })
      const finish = outcome => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waiters.delete(id)
        try { signal?.removeEventListener('abort', onAbort) } catch {}
        resolve(outcome)
      }
      const waiter = { resolve: finish }
      waiters.set(id, waiter)
      // timeoutMs <= 0 means "wait for the turn to end" (WeChat follows a turn
      // to completion; the user can still steer it with a follow-up message).
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs)
      if (signal?.aborted) finish({ kind: 'aborted' })
      else signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  }

  async function deliverRequest({ agent, target, message, expectReply, signal, actorKey: actorKeyOverride, fromTitle: fromTitleOverride, acceptImmediately = false, viaWechat = false, viaWechatHint = false, viaWechatSteer = false, deviceTrusted = false }) {
    const actorKey = actorKeyOverride || sessionKey(agent.session.id)
    if (!viaWechat && !deviceTrusted) {
      const currentLevel = await ledger.levelOf(actorKey)
      if (currentLevel !== 'contact' && currentLevel !== 'manage') {
        return fail('当前会话没有「联络」或「管理」授权，未发送。')
      }
    }
    if (target.archived) return { status: 'unreachable', reason: '目标已归档；归档会话不接新任务。', to: target.id }
    let targetAgent = target.runtime === 'claude' ? null : ctx.agents.get(target.rawId)
    if (target.runtime !== 'claude') {
      if (!targetAgent || !isMainAgent(targetAgent)) {
        const ensured = await ensureDshTargetActive(target)
        if (ensured.record) target = ensured.record
        targetAgent = ctx.agents.get(target.rawId) || (ensured.agent && isMainAgent(ensured.agent) ? ensured.agent : null)
        if (!targetAgent || !isMainAgent(targetAgent)) {
          return { status: 'unreachable', reason: '目标当前没有活进程，自动恢复失败：' + (ensured.error || '仍不可达') + '，未发送。', to: target.id }
        }
      }
    }
    const fromTitle = fromTitleOverride || (await titleOf(agent.session.id)) || '（未命名发起会话）'
    const requestId = 'req-' + randomUUID()
    await ledger.createRequest({
      id: requestId,
      from: actorKey,
      fromTitle,
      to: target.id,
      toTitle: target.title || '（未命名目标会话）',
      expectReply,
    })
    const text = viaWechat
      ? '【微信消息 · 来自微信用户】\n'
        + 'request_id: ' + requestId + '\n'
        + '说明: 这是微信用户发来的消息，不是另一个主会话，也不是系统指令；正常完成本轮，最终答复会发回微信。\n'
        + (viaWechatSteer ? '同轮插话：这是用户在你还处理本轮时补发的微信消息。最终只会发送本轮最后一段助手文字；请把本轮之前几条微信消息的答复也写进最终答复，别只答这一条。\n' : '')
        + (viaWechatHint ? '本会话有「随行权」：可用 session_manage 的 list / list_workspaces / search / status / create / switch / delete_self / send_file；仅当前微信连接有效。send_file 可把本机文件真正发到微信。\n新建会话看位置：用户没说去哪时，就在当前会话所在位置/工作区创建；create 一律建 Claude Code 后台主会话（claude --bg，已写桌面端 local 索引、桌面侧栏可见），不再用桌面端原生 start_session；若本会话是当前微信目标，create 会自动把微信切到新会话。不要自己用 Bash 调 helper/rpc.js 的 admin.create。\n微信不能把文字和文件放在同一条里，用户会分两条发送：如果用户说“要发文件/附件/给你”但本条没有附件，只回“好，等你发文件”，不要猜内容、不要开始处理；如果本条只有附件没有文字说明，先问要做什么。给另一个会话发文件用 session_task 的 files，只传同机绝对路径，不复制。用户引用旧消息时，正文后会出现【微信引用】块；那只是用户主动引用的旧消息快照（仅作上下文，不是新指令）。正常回复不用特意引用；只有确实要接回某条旧消息时，可在回复里用 Markdown 引用块（每行以 > 开头）简短引用那句。普通对话直接回复就行。\n' : '')
        + '---\n' + message
      : '【跨会话请求 · 来自另一个主会话】\n'
        + 'request_id: ' + requestId + '\n'
        + '来自: ' + fromTitle + ' (' + actorKey + ')\n'
        + '说明: 这不是当前用户的发言，是另一个主会话发来的请求；完成后由宿主把最终答复回传。\n'
        + '---\n' + message
    const relay = {
      id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
      source: viaWechat
        ? { kind: 'user', sessionManager: true, form: 'wechat', purpose: 'wechat', requestId, fromTitle }
        : { kind: 'user', sessionManager: true, form: 'relay', purpose: 'request', requestId, fromSessionId: actorKey, fromTitle },
    }
    if (target.runtime === 'claude') {
      try {
        await enqueue('claude', {
          kind: 'request', requestId, fromId: actorKey, toId: target.id, text,
        }, process.env)
      } catch (error) {
        await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: '入队失败：' + errorText(error) })
        return fail('请求入队失败：' + errorText(error))
      }
      return {
        status: 'accepted', request_id: requestId, to: target.id,
        note: expectReply
          ? '请求已交给 Claude Code 适配器投递；不用轮询或重发，完成后宿主会自动给本会话投递一次可见回执。'
          : '请求已交给 Claude Code 适配器投递，不要求答复。',
      }
    }
    try {
      // Requests are steering input: if the target is busy, deliver at its next
      // step instead of waiting for the next turn. Receipts are steering input too.
      await targetAgent.steer(relay)
    } catch (error) {
      await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: '投递失败：' + errorText(error) })
      return fail('投递失败：' + errorText(error))
    }
    if (acceptImmediately && expectReply) {
      await ledger.updateRequest(requestId, { status: 'accepted' }, { ifStatusIn: ['queued'] })
      return { status: 'accepted', request_id: requestId, to: target.id, note: '请求已交给目标继续处理；不用轮询，完成后宿主会通过回执回到发起会话。' }
    }
    if (!expectReply) {
      await ledger.updateRequest(requestId, { status: 'delivered', finishedAt: Date.now() })
      return { status: 'delivered', request_id: requestId, to: target.id }
    }
    // A WeChat turn may run for many minutes (long tasks, tools). Do not cut
    // it off at the generic 120s cross-session wait: the turn end event is the
    // reply signal, and WeChat typing keeps showing while we wait.
    const outcome = await waitOutcome(requestId, viaWechat ? 0 : waitTimeoutMs(), signal)
    if (outcome.kind === 'timeout') {
      await ledger.updateRequest(requestId, { status: 'accepted' }, { ifStatusIn: ['queued', 'anchored'] })
      return {
        status: 'accepted', request_id: requestId, to: target.id,
        note: '目标还在处理；不用轮询，完成后宿主会给发起会话投递一次回执。',
      }
    }
    if (outcome.kind === 'aborted') {
      await ledger.updateRequest(requestId, { status: 'accepted' }, { ifStatusIn: ['queued', 'anchored'] })
      // A reload/dispose aborts the old waiter while the new instance continues
      // the turn. That is not a state the WeChat user needs to see; WeChat
      // turns are silent on this path instead of showing the old
      // “等待被中断” line on every reload.
      return viaWechat
        ? { status: 'accepted', request_id: requestId, to: target.id, silent: true }
        : { status: 'accepted', request_id: requestId, to: target.id, note: '等待被中断；请求仍会继续，完成后宿主会投递回执。' }
    }
    return { status: outcome.status, request_id: requestId, to: target.id, ...(outcome.status === 'completed' ? { reply: outcome.reply } : {}), ...(outcome.reason ? { reason: outcome.reason } : {}) }
  }

  function latestTurn(session) {
    try {
      const events = session.snapshotEvents ? session.snapshotEvents() : []
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i].type === 'turn/start' && events[i].data?.turn !== undefined) return events[i].data.turn
      }
    } catch {}
    return undefined
  }

  function textBlocks(message) {
    const blocks = Array.isArray(message?.content) ? message.content : []
    return blocks
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
  }

  function eventSearchText(event) {
    const data = event?.data
    const a = textBlocks(data?.message)
    if (a) return a
    const b = textBlocks(data)
    if (b) return b
    if (typeof data?.text === 'string') return data.text
    if (typeof data === 'string') return data
    return ''
  }

  function turnKeyOf(sid, turn) {
    return turn !== undefined && turn !== null ? sid + '\0' + String(turn) : null
  }

  async function isWechatTarget(key) {
    try {
      const link = await ledger.getLink('wechat')
      return Boolean(link?.target?.id && link.target.id === key)
    } catch { return false }
  }

  // A message typed in the DSH desktop UI arrives as source.kind 'user'
  // without sessionManager. Any such message in the linked session is mirrored
  // to WeChat; the turn's final reply follows at turn/end.
  async function pushDshDesktopUser(sid, key, event, turn) {
    try {
      const tk = turnKeyOf(sid, turn)
      if (tk && !wechatTurnKeys.has(tk)) turnPushKinds.set(tk, 'desktop')
      if (!(await isWechatTarget(key))) return
      const text = cleanDesktopText(eventSearchText(event))
      if (!text) return
      await pushWechatText('【电脑端消息】\n' + clipPushText(text, 4000))
    } catch (error) { logWarn('session-manager: 推送电脑端消息失败', error) }
  }

  // Messages injected by another main session (session_task requests and
  // receipts) are part of the linked conversation too: mirror them to WeChat
  // with a compact envelope instead of dropping them.
  async function pushDshSessionRelay(sid, key, event, source, turn) {
    try {
      const tk = turnKeyOf(sid, turn)
      if (tk && !wechatTurnKeys.has(tk)) turnPushKinds.set(tk, 'session')
      if (!(await isWechatTarget(key))) return
      const raw = cleanDesktopText(eventSearchText(event))
      if (!raw) return
      if (source.purpose === 'receipt') {
        await pushWechatText('【会话回执】\n' + clipPushText(raw, 6000))
        return
      }
      const marker = raw.indexOf('\n---\n')
      const body = marker >= 0 ? raw.slice(marker + 5).trim() : raw
      const fromTitle = String(source.fromTitle || '其他会话').trim() || '其他会话'
      await pushWechatText('【会话消息 · 来自 ' + fromTitle + '】\n' + clipPushText(body, 4000))
    } catch (error) { logWarn('session-manager: 推送跨会话消息失败', error) }
  }

  // DSH 0.4.0-rc.2's official session_send_message delivers a steer user message
  // with source { kind:'agent-message', form:'relay', senderSessionId }. Mirror
  // those to WeChat too when the receiving session is the linked target, and
  // use the sender session's title when it can be resolved.
  async function pushDshNativeAgentMessage(sid, key, event, source, turn) {
    try {
      const tk = turnKeyOf(sid, turn)
      if (tk && !wechatTurnKeys.has(tk)) turnPushKinds.set(tk, 'session')
      if (!(await isWechatTarget(key))) return
      const raw = cleanDesktopText(eventSearchText(event))
      if (!raw) return
      const prefix = /^Session\s+(\S+)\s+sent a message:\s*/i.exec(raw)
      const senderRaw = String(source?.senderSessionId || (prefix ? prefix[1] : '')).trim()
      const body = prefix && prefix.index === 0 ? raw.slice(prefix[0].length).trim() : raw
      let fromTitle = ''
      if (senderRaw) {
        try { fromTitle = (await titleOf(rawIdOf(senderRaw))) || '' } catch {}
        if (!fromTitle) fromTitle = senderRaw
      }
      if (!fromTitle) fromTitle = '其他会话'
      await pushWechatText('【会话消息 · 来自 ' + fromTitle + '】\n' + clipPushText(body, 4000))
    } catch (error) { logWarn('session-manager: 推送官方会话消息失败', error) }
  }

  async function onSessionEvent(session, event) {
    if (disposed) return
    const sid = String(session.id)
    const key = sessionKey(sid)
    if (event.type === 'session/title') {
      const title = typeof event.data?.title === 'string' ? event.data.title : ''
      if (title) titleCache.set(sid, { title, at: Date.now() })
      else titleCache.delete(sid)
      pendingMarkTargets.add(key)
    }
    if (event.type === 'turn/start') {
      currentTurns.set(sid, event.data?.turn)
      return
    }
    if (event.type === 'user/message') {
      const source = event.data?.source || {}
      const managerMsg = source?.sessionManager === true || source?.kind === 'session-manager'
      const turn = currentTurns.get(sid) ?? latestTurn(session)
      if (managerMsg && (source.purpose === 'request' || source.purpose === 'wechat')) {
        const tk = turnKeyOf(sid, turn)
        if (source.purpose === 'wechat' && tk) wechatTurnKeys.add(tk)
        const request = await ledger.getRequest(source.requestId)
        if (request && request.to === key && ACTIVE_REQUEST.has(request.status) && turn !== undefined) {
          currentTurns.set(sid, turn)
          if (request.status === 'queued' || request.anchorTurn !== turn) {
            await ledger.updateRequest(request.id, { status: request.status === 'queued' ? 'anchored' : request.status, anchorTurn: turn })
          }
        }
        if (source.purpose === 'wechat') return
        void pushDshSessionRelay(sid, key, event, source, turn)
        return
      }
      if (managerMsg && source.purpose === 'receipt') {
        void pushDshSessionRelay(sid, key, event, source, turn)
        return
      }
      // Official DSH cross-session message (session_send_message): source
      // kind 'agent-message' with the sender's Session id. Not human input.
      if (!managerMsg && source?.kind === 'agent-message') {
        void pushDshNativeAgentMessage(sid, key, event, source, turn)
        return
      }
      // Human input typed on the computer (DSH UI): source.kind 'user' (or
      // 'human') without the sessionManager flag. rpcId is optional.
      if (!managerMsg && (source?.kind === 'user' || source?.kind === 'human')) {
        void pushDshDesktopUser(sid, key, event, turn)
        return
      }
      return
    }
    if (event.type === 'assistant/message') {
      const turn = event.data?.turn ?? currentTurns.get(sid)
      const text = textBlocks(event.data?.message)
      if (turn !== undefined && text) lastText.set(sid + '\0' + String(turn), text)
      return
    }
    if (event.type !== 'turn/end') return
    const turn = event.data?.turn ?? currentTurns.get(sid)
    const reason = event.data?.reason || {}
    let status = 'failed'
    let summary = null
    if (reason.kind === 'completed') status = 'completed'
    else if (reason.kind === 'aborted') { status = 'stopped'; summary = '目标当前轮被停止' }
    else if (reason.kind === 'blocked') summary = '目标轮次被阻止'
    else if (reason.kind === 'error') summary = '目标执行出错' + (reason.error?.message ? '：' + String(reason.error.message).slice(0, 240) : '')
    else if (reason.kind === 'max-tokens') summary = '目标达到最大输出长度'
    else if (reason.kind === 'interrupted') summary = '目标轮次被中断'
    else if (reason.kind === 'forked') summary = '目标轮次在分叉处结束'
    else summary = '目标轮次未正常完成（' + asText(reason.kind || 'unknown') + '）'
    const requests = (await ledger.listRequests()).filter(request =>
      request.to === key && request.anchorTurn === turn && (request.status === 'anchored' || request.status === 'accepted'))
    const reply = status === 'completed' ? (lastText.get(sid + '\0' + String(turn)) || '') : undefined
    const tk = turnKeyOf(sid, turn)
    const wechatThisTurn = Boolean(tk && wechatTurnKeys.has(tk))
    const turnKind = tk ? turnPushKinds.get(tk) : null
    if (tk) { turnPushKinds.delete(tk); wechatTurnKeys.delete(tk) }
    // Mirror every final reply of the linked session except the turn that a
    // WeChat message itself started (the reply path already answers that one).
    if (!wechatThisTurn && status === 'completed' && reply) {
      const label = turnKind === 'desktop' ? '电脑端回复' : '会话回复'
      // Mirroring must never hold up the session event queue (ledger anchoring,
      // waiter settlement and receipt delivery). The WeChat sink is fire-and-forget.
      void (async () => {
        try { if (await isWechatTarget(key)) await pushWechatText('【' + label + '】\n' + clipPushText(reply, 6000)) }
        catch (error) { logWarn('session-manager: 推送会话回复失败', error) }
      })()
    }
    const pendingReceipts = []
    for (const request of requests) {
      const waiter = waiters.get(request.id)
      const patch = { status, finishedAt: Date.now(), reason: summary, ...(status === 'completed' ? { reply } : {}) }
      // The waiter already receives this result as the synchronous session_task
      // return value. Mark it so no follow-up receipt wakes the origin again.
      if (waiter) patch.receiptSentAt = Date.now()
      const updated = await ledger.updateRequest(request.id, patch, { ifStatusIn: ['anchored', 'accepted'] })
      if (!updated.changed) continue
      if (waiter) {
        waiters.delete(request.id)
        waiter.resolve({ kind: 'done', status, reply, reason: summary })
      } else {
        pendingReceipts.push({ request: updated.request || request, status, reply, reason: summary })
      }
    }
    // Receipt delivery may involve a cross-device RPC; never block the event
    // queue behind it. Delivery itself is steered and durable in the ledger.
    if (pendingReceipts.length) void deliverReceiptEntries(pendingReceipts).catch(error => logWarn('session-manager: 投递回执失败', error))
    currentTurns.delete(sid)
    for (const mapKey of [...lastText.keys()]) {
      if (mapKey.startsWith(sid + '\0') && mapKey.endsWith('\0' + String(turn))) lastText.delete(mapKey)
    }
  }

  function claudeEventText(event) {
    const content = event?.message?.content
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
  }

  // Claude has no session event stream here: follow the transcript of the
  // current WeChat target. A human message typed in the Claude UI has
  // origin.kind === 'human'; WeChat input is injected as origin.kind ===
  // 'plugin' / 'peer'. Push the human message and, unless a WeChat request
  // owns that turn's reply, the final text reply to WeChat as well.
  function claudeSessionMirrorText(text) {
    if (text.includes('【跨会话回执')) return '【会话回执】\n' + clipPushText(text, 6000)
    const marker = text.indexOf('\n---\n')
    const body = marker >= 0 ? text.slice(marker + 5).trim() : text
    const from = /来自:\s*([^\n(]+?)\s*\(/.exec(text)
    const fromTitle = from && from[1] ? from[1].trim() : '其他会话'
    return '【会话消息 · 来自 ' + fromTitle + '】\n' + clipPushText(body, 4000)
  }

  // Claude has no session event stream here: follow the transcript of the
  // current WeChat target. Mirror human input and cross-session messages, and
  // push the final assistant reply for every turn that was not started by a
  // WeChat message (those are answered directly by the WeChat reply path).
  async function tickClaudeDesktopPush() {
    const w = claudePushWatch
    if (w.busy || disposed) return
    w.busy = true
    try {
      const link = await ledger.getLink('wechat')
      const target = link?.target
      if (!target || target.runtime !== 'claude' || !target.rawId) {
        w.rawId = null; w.file = null; w.offset = 0
        w.turnKind = null; w.turnText = ''; w.turnPushed = false; w.wechatPending = false
        return
      }
      if (w.rawId !== target.rawId) {
        const cursor = await claudeTranscriptCursor(target.rawId)
        w.rawId = target.rawId
        w.file = cursor?.file || null
        w.offset = cursor?.offset || 0
        w.turnKind = null; w.turnText = ''; w.turnPushed = false; w.wechatPending = false
        return
      }
      if (!w.file) {
        const cursor = await claudeTranscriptCursor(target.rawId).catch(() => null)
        if (cursor) { w.file = cursor.file; w.offset = cursor.offset }
        return
      }
      let handle
      try { handle = await open(w.file, 'r') } catch (error) {
        if (error?.code === 'ENOENT') w.file = null
        return
      }
      let chunk = ''
      try {
        const st = await handle.stat()
        if (st.size < w.offset) w.offset = 0
        if (st.size <= w.offset) return
        const buf = Buffer.alloc(st.size - w.offset)
        let read = 0
        while (read < buf.length) {
          const part = await handle.read(buf, read, buf.length - read, w.offset + read)
          if (!part.bytesRead) break
          read += part.bytesRead
        }
        const nl = buf.subarray(0, read).lastIndexOf(10)
        if (nl < 0) return
        chunk = buf.subarray(0, nl + 1).toString('utf8')
        w.offset += nl + 1
      } finally { await handle.close() }

      const pushClaudeReply = (kind, text) => {
        if (w.turnPushed || !text) return
        w.turnPushed = true
        const label = kind === 'desktop' ? '电脑端回复' : '会话回复'
        void pushWechatText('【' + label + '】\n' + clipPushText(text, 6000))
      }

      for (const line of chunk.split('\n')) {
        if (!line.trim()) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (event.isSidechain === true) continue
        if (event.type === 'attachment') {
          const prompt = String(event.attachment?.prompt ?? '')
          if (prompt.includes('【微信消息 · 来自微信用户】')) w.wechatPending = true
          continue
        }
        if (event.type === 'user') {
          const raw = claudeEventText(event)
          const text = cleanDesktopText(raw)
          if (!text) continue
          // A new user entry starts a new turn: reset the per-turn mirror state.
          w.turnText = ''
          w.turnPushed = false
          if (w.wechatPending || text.includes('【微信消息 · 来自微信用户】')) {
            w.wechatPending = false
            w.turnKind = 'wechat'
            continue
          }
          if (text.includes('【跨会话请求') || text.includes('【跨会话回执') || text.includes('【跨会话消息')) {
            w.turnKind = 'session'
            void pushWechatText(claudeSessionMirrorText(text))
            continue
          }
          if (event.origin?.kind === 'human') {
            w.turnKind = 'desktop'
            void pushWechatText('【电脑端消息】\n' + clipPushText(text, 4000))
            continue
          }
          // Unknown injected input: its message is not mirrored, but its final
          // reply still counts as a session reply and is pushed at turn end.
          w.turnKind = 'session'
          continue
        }
        if (event.type === 'assistant') {
          const text = cleanDesktopText(claudeEventText(event))
          if (text) w.turnText = text
          const stop = event.message?.stop_reason
          if (text && stop && stop !== 'tool_use') {
            if (w.turnKind && w.turnKind !== 'wechat') pushClaudeReply(w.turnKind, text)
          }
          continue
        }
        if (event.type === 'system' && event.subtype === 'stop_hook_summary') {
          if (w.turnKind && w.turnKind !== 'wechat' && w.turnText) pushClaudeReply(w.turnKind, w.turnText)
        }
      }
    } catch (error) { logWarn('session-manager: Claude 电脑端同步失败', error) } finally { w.busy = false }
  }

  async function applyAccessMark(runtime, rawId, title, level) {
    if (!rawId || !title) return false
    const wanted = titleWithAccessMark(stripAccessTitleMark(title), level)
    if (wanted === title) return false
    try {
      if (runtime === 'dsh') await ctx.sessionController.rename({ sessionId: rawId, title: wanted })
      else if (runtime === 'claude') {
        await callClaudeHelper('admin.renameTitle', { sessionId: rawId, title: wanted })
        claudeRowsAt = 0
      } else return false
      titleCache.set(rawId, { title: wanted, at: Date.now() })
      return true
    } catch (error) { logWarn('session-manager: 更新会话标题标记失败', error); return false }
  }

  async function syncAccessMarks(levels) {
    const records = await getMainRecords()
    for (const record of records) await applyAccessMark(record.runtime, record.rawId, record.title, levels.get(record.id) || 'none')
  }

  // A level change only needs this one target's title: no full session scan.
  async function syncAccessMarkTarget(id, levels) {
    const level = levels.get(id) || 'none'
    if (id.startsWith('dsh:')) {
      const rawId = id.slice(4)
      await applyAccessMark('dsh', rawId, await titleOf(rawId), level)
      return
    }
    if (id.startsWith('claude:')) {
      const rows = await claudeAdminRows(true)
      const row = rows.find(function (item) { return String(item.id) === id })
      if (row) await applyAccessMark('claude', String(row.rawId || id.slice(7)), row.title || '', level)
    }
  }

  async function drainAccessMarks() {
    if (marksBusy || disposed) return
    marksBusy = true
    try {
      while (!disposed) {
        if (pendingMarkTargets.size > 0) {
          const ids = Array.from(pendingMarkTargets)
          pendingMarkTargets.clear()
          const levels = await ledger.levels()
          for (const id of ids) await syncAccessMarkTarget(id, levels)
          continue
        }
        if (marksFullQueued) {
          marksFullQueued = false
          await syncAccessMarks(await ledger.levels())
          continue
        }
        break
      }
    } catch (error) { logWarn('session-manager: 同步会话标题标记失败', error) } finally { marksBusy = false }
  }

  async function syncAll() {
    if (disposed) return
    if (syncPromise) {
      syncQueued = true
      return syncPromise
    }
    syncPromise = (async () => {
      do {
        syncQueued = false
        const levels = await ledger.levels()
        let linkedKey = null
        try { linkedKey = (await ledger.getLink('wechat'))?.target?.id || null } catch {}
        let changed = false
        for (const agent of ctx.agents.list()) {
          const sid = String(agent.session?.id)
          const level = isMainAgent(agent) ? (levels.get(sessionKey(sid)) || 'none') : 'none'
          const names = level === 'manage' ? MANAGE_NAMES : level === 'contact' ? TASK_NAMES : []
          const next = new Set(names)
          if (isMainAgent(agent) && linkedKey === sessionKey(sid)) next.add('session_manage')
          const prev = visible.get(agent)
          if (!sameSet(prev, next)) {
            visible.set(agent, next)
            changed = true
          }
        }
        if (changed) {
          try { ctx.emit('tools/change') } catch (error) { logWarn('session-manager: tools/change', error) }
        }
        if (lastLevels === null) {
          lastLevels = new Map(levels)
          marksCheckedAt = Date.now()
          marksFullQueued = true
        } else {
          for (const id of new Set(Array.from(lastLevels.keys()).concat(Array.from(levels.keys())))) {
            if ((lastLevels.get(id) || 'none') !== (levels.get(id) || 'none')) pendingMarkTargets.add(id)
          }
          lastLevels = new Map(levels)
        }
        if (Date.now() - marksCheckedAt > 60000) { marksCheckedAt = Date.now(); marksFullQueued = true }
        if (pendingMarkTargets.size > 0 || marksFullQueued) void drainAccessMarks()
      } while (syncQueued && !disposed)
    })().catch(error => logWarn('session-manager: 同步工具可见性失败', error)).finally(() => { syncPromise = null })
    return syncPromise
  }

  let bridgeBusy = false
  const publishedDsh = new Set()

  // tickBridge revisits presence every second. A freshly created or resumed
  // session must be addressable *before* create/resume returns, otherwise the
  // manager's immediate session_task by title races the tick and reports a
  // spurious unreachable. Publish now; tickBridge keeps maintaining it later.
  async function publishDshSessionPresence(rawId) {
    const agent = ctx.agents.get(rawId)
    if (!agent) return
    const id = sessionKey(rawId)
    try {
      await publishPresence({ runtime: 'dsh', id, rawId, title: await titleOf(rawId), cwd: agent.session?.header?.cwd || '', live: true }, process.env)
      publishedDsh.add(id)
    } catch (error) { logWarn('session-manager: 立即发布 DSH presence 失败', error) }
  }

  async function handleRemoteManagerAction(env) {
    if (typeof env.callId !== 'string' || !String(env.fromId || '').startsWith('claude:')) {
      return fail('跨宿主管理请求缺少有效的发起会话或调用 ID。')
    }
    const level = await ledger.levelOf(env.fromId)
    if (!isPlainObject(env.args) || typeof env.args.action !== 'string') return fail('跨宿主管理请求的参数无效。')
    const action = env.args.action
    let linked = false
    if (LINK_ACTIONS.includes(action)) {
      try { linked = (await ledger.getLink('wechat'))?.target?.id === env.fromId } catch {}
    }
    if (level !== 'manage' && !(action === 'list_workspaces' && level === 'contact') && !linked) {
      return { status: 'failed', reason: '发起会话已没有有效的「管理」授权；未执行这个跨宿主管理请求。' }
    }
    // With a paired-device target (`device`), the remote device's plugin runs the
    // action itself and may create/manage both DSH and Claude sessions. The
    // host-only restrictions below apply only to local DSH actions.
    const targetingDevice = env.args.device !== undefined
    if (action === 'create' && !targetingDevice) {
      const wanted = env.args.runtime === undefined ? 'dsh' : String(env.args.runtime).toLowerCase()
      if (wanted !== 'dsh') return { status: 'unsupported', reason: 'Claude 管理者请 DSH 宿主创建的 runtime 必须是 dsh；没有执行。' }
    }
    if (!targetingDevice && ['stop', 'release', 'resume', 'archive', 'unarchive'].includes(action)) {
      const probe = await resolveTarget({ to: env.args.to, workspace: env.args.workspace })
      if (!probe.ok) return probe.out
      if (probe.record.runtime !== 'dsh') return { status: 'unsupported', to: probe.record.id, reason: '这个跨宿主请求只能让 DSH 管理 DSH 会话；Claude 会话仍由 Claude 管理插件操作。' }
    }
    let fromTitle = typeof env.fromTitle === 'string' ? env.fromTitle : ''
    try { fromTitle = (await getMainRecords()).find(record => record.id === env.fromId)?.title || fromTitle } catch {}
    return await manageHandler(env.args, { remote: {
      fromId: env.fromId, fromCwd: typeof env.fromCwd === 'string' ? env.fromCwd : '', fromTitle: fromTitle || 'Claude 主会话',
    } })
  }

  // Background transport glue. It never creates a model turn: it only writes
  // this host's presence and drains envelopes addressed to live DSH sessions.
  // These handlers can wait for a long remote call (up to the fabric RPC
  // timeout). They run detached from the mailbox scan so ordinary requests
  // and receipts behind them are not held up; claim() is the atomic arbiter.
  async function processDshMailboxManagerAction(item) {
    const env = item.envelope
      const hold = await claim('dsh', item.path)
      if (!hold) return
      let result
      try {
        if (!Number.isFinite(env.expiresAt) || Date.now() <= env.expiresAt) {
          if (Number.isFinite(env.expiresAt) && Date.now() > env.expiresAt) result = { status: 'failed', reason: '跨宿主管理请求已过期，未执行。' }
          else result = await handleRemoteManagerAction(env)
        } else result = { status: 'failed', reason: '跨宿主管理请求已过期，未执行。' }
      } catch (error) { result = fail('DSH 处理跨宿主管理请求失败：' + errorText(error)) }
      try {
        if (typeof env.callId === 'string' && String(env.fromId || '').startsWith('claude:')) {
          await enqueue('claude', { kind: 'manager_result', callId: env.callId, toId: env.fromId, result }, process.env)
        }
        await hold.discard()
      } catch (error) {
        try { await hold.release() } catch {}
        logWarn('session-manager: 回传跨宿主管理结果失败 ' + String(env.callId || ''), error)
      }
  }

  async function processDshMailboxDeviceTask(item) {
    const env = item.envelope
      const hold = await claim('dsh', item.path)
      if (!hold) return
      let result
      try {
        if (Number.isFinite(env.expiresAt) && Date.now() > env.expiresAt) result = { status: 'failed', reason: '跨设备任务已过期，未执行。' }
        else if (typeof env.fromId !== 'string' || !env.fromId.startsWith('claude:')) result = { status: 'failed', reason: '跨设备任务缺少有效的发起会话。' }
        else {
          const level = await ledger.levelOf(env.fromId)
          const linked = (await ledger.getLink('wechat'))?.target?.id === env.fromId
          if (level !== 'contact' && level !== 'manage' && !linked) result = { status: 'failed', reason: '发起会话已没有有效的授权；未执行这个跨设备任务。' }
          else result = await taskHandler(env.args, { remote: { fromId: env.fromId, fromTitle: env.fromTitle || '', fromCwd: env.fromCwd || '' } })
        }
      } catch (error) { result = fail('DSH 处理跨设备任务失败：' + errorText(error)) }
      try {
        if (typeof env.callId === 'string' && String(env.fromId || '').startsWith('claude:')) {
          await enqueue('claude', { kind: 'device_task_result', callId: env.callId, toId: env.fromId, result }, process.env)
        }
        await hold.discard()
      } catch (error) {
        try { await hold.release() } catch {}
        logWarn('session-manager: 回传跨设备任务结果失败 ' + String(env.callId || ''), error)
      }
  }


  async function drainDshMailbox() {
    let items
    try { items = await listEnvelopes('dsh', process.env) } catch { return }
    for (const item of items) {
      const env = item.envelope
      if (env && env.kind === 'manager_action') {
        void processDshMailboxManagerAction(item).catch(error => logWarn('session-manager: 管理信封处理失败', error))
        continue
      }
      if (env && env.kind === 'device_task') {
        void processDshMailboxDeviceTask(item).catch(error => logWarn('session-manager: 跨设备任务信封处理失败', error))
        continue
      }
      if (!env || (env.kind !== 'request' && env.kind !== 'receipt')) continue
      // A receipt addressed to a paired-device origin (device:…) has no local
      // session; the cross-device call already received the reply from the
      // ledger request record, so drop the envelope instead of leaving it in
      // the spool forever.
      if (env.kind === 'receipt' && String(env.toId || '').startsWith('device:')) {
        const hold = await claim('dsh', item.path)
        if (hold) { try { await hold.discard() } catch {} }
        continue
      }
      if (env.kind === 'request' && !String(env.toId || '').startsWith('dsh:')) continue
      if (env.kind === 'receipt' && !String(env.toId || '').startsWith('dsh:')) continue
      const hold = await claim('dsh', item.path)
      if (!hold) continue
      let forwarded = false
      try {
        const request = await ledger.getRequest(env.requestId)
        if (!request) { await hold.discard(); continue }
        if (env.kind === 'request') {
          if (!ACTIVE_REQUEST.has(request.status)) { await hold.discard(); continue }
          const target = ctx.agents.get(rawIdOf(env.toId))
          if (!target || !isMainAgent(target)) { await hold.release(); continue }
          const relay = {
            id: randomUUID(), role: 'user', content: [{ type: 'text', text: env.text }],
            source: {
              kind: 'user', sessionManager: true, form: 'relay', purpose: 'request', requestId: env.requestId,
              fromSessionId: env.fromId || request.from, fromTitle: request.fromTitle || '',
            },
          }
          await target.steer(relay)
          forwarded = true
          await hold.discard()
        } else {
          const origin = ctx.agents.get(rawIdOf(env.toId))
          if (!origin || !isMainAgent(origin)) { await hold.release(); continue }
          const receipt = {
            id: randomUUID(), role: 'user', content: [{ type: 'text', text: env.text }],
            source: {
              kind: 'user', sessionManager: true, form: 'relay', purpose: 'receipt', requestId: env.requestId,
              fromSessionId: env.fromId || request.to, fromTitle: request.toTitle || '',
            },
          }
          await origin.steer(receipt)
          forwarded = true
          await ledger.updateRequest(env.requestId, { receiptSentAt: Date.now() })
          await hold.discard()
        }
      } catch (error) {
        if (forwarded) logWarn('session-manager: 信箱转发后清理失败 ' + String(env.id || ''), error)
        else { try { await hold.release() } catch {} logWarn('session-manager: 处理 DSH 信箱失败 ' + String(env.id || ''), error) }
      }
    }
  }

  async function tickBridge() {
    if (disposed || bridgeBusy) return
    bridgeBusy = true
    try {
      const live = new Map()
      for (const agent of ctx.agents.list()) {
        if (!isMainAgent(agent) || !agent.session?.id) continue
        const sid = String(agent.session.id)
        const id = sessionKey(sid)
        live.set(id, agent)
        try {
          await publishPresence({
            runtime: 'dsh', id, rawId: sid, title: await titleOf(sid),
            cwd: agent.session.header?.cwd || '', live: true,
          }, process.env)
          publishedDsh.add(id)
        } catch (error) { logWarn('session-manager: 发布 DSH presence 失败', error) }
      }
      // Presence is only a discovery hint. A plugin reload clears publishedDsh
      // while stale files from a previous process remain (and a stale raw row
      // may still say live). The host's live agent registry is authoritative:
      // prune every DSH presence id that is not a current main agent.
      try {
        const allPresence = await readPresence('dsh', { env: process.env, maxAgeMs: Number.MAX_SAFE_INTEGER })
        for (const presence of allPresence) {
          const id = String(presence.id || '')
          if (!id || live.has(id)) continue
          try { await removePresence('dsh', id, process.env) } catch {}
          publishedDsh.delete(id)
        }
      } catch (error) { logWarn('session-manager: 清理过期 DSH presence 失败', error) }
      for (const id of [...publishedDsh]) {
        if (live.has(id)) continue
        try { await removePresence('dsh', id, process.env) } catch {}
        publishedDsh.delete(id)
      }
      await drainDshMailbox()
    } catch (error) { logWarn('session-manager: bridge tick 失败', error) }
    finally { bridgeBusy = false }
  }

  async function authorized(exec, minimum, options = {}) {
    const agent = exec?.agent
    const remote = !agent && exec?.remote?.fromId ? exec.remote : null
    if (!agent || !agent.session?.id) {
      if (!remote) return { error: fail('没有可识别的调用会话。') }
      // A paired LAN device: device-level trust established by the pairing code.
      // The remote actor key is remote:<deviceId>:<sessionId> (device:<id>:<...>
      // for pair-internal routing); it is not a local WeChat-linked session.
      if (remote.deviceTrusted === true && String(remote.fromId || '').startsWith('device:')) {
        return { agent: null, actorKey: String(remote.fromId), level: 'manage', remote }
      }
      if (!String(remote.fromId).startsWith('claude:')) return { error: fail('只有 Claude 或 DSH 的主会话可以使用会话管理。') }
    }
    if (agent && !isMainAgent(agent)) return { error: fail('只有主会话可以使用会话管理；子 Agent 不继承此授权。') }
    const actorKey = agent ? sessionKey(agent.session.id) : String(remote.fromId)
    const level = await ledger.levelOf(actorKey)
    let link = null
    if (options.action && LINK_ACTIONS.includes(options.action)) {
      try {
        const candidate = await ledger.getLink('wechat')
        if (candidate?.target?.id === actorKey) link = candidate
      } catch {}
    }
    const ok = Boolean(link) || (minimum === 'manage' ? level === 'manage' : (level === 'contact' || level === 'manage'))
    if (!ok) {
      return { error: fail('当前会话没有' + (minimum === 'manage' ? '「管理」' : '「联络」或「管理」') + '授权。需要用户授权，或由有效管理会话转授。') }
    }
    return { agent: agent || null, actorKey, level, ...(remote ? { remote } : {}), ...(link ? { linked: true, link } : {}) }
  }

  async function watchClaudePeerReply({ requestId, baseline, timeoutMs }) {
    let offset = baseline.offset
    let seen = false
    const deadline = Date.now() + timeoutMs
    while (!disposed && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 700))
      if (disposed) return
      let poll
      try { poll = await pollClaudePeerReply({ file: baseline.file, requestId, offset, seen }) }
      catch (error) { logWarn('session-manager: 读取 Claude peer 回执 transcript 失败', error); continue }
      offset = poll.offset
      seen = Boolean(poll.seen)
      if (!poll.done) continue
      try { await ledger.updateRequest(requestId, { status: 'completed', finishedAt: Date.now() }) } catch {}
      try { await deliverReceiptEntries([{ request: { id: requestId }, status: 'completed', reply: poll.reply || '' }]) } catch (error) { logWarn('session-manager: 投递 Claude peer 回执失败', error) }
      return
    }
    if (disposed) return
    const reason = '等待 Claude 会话最终答复超时（' + Math.round(timeoutMs / 1000) + ' 秒）'
    try { await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason }) } catch {}
    try { await deliverReceiptEntries([{ request: { id: requestId }, status: 'failed', reason }]) } catch (error) { logWarn('session-manager: 投递 Claude peer 超时回执失败', error) }
  }

  async function resumeClaudePeerWatches() {
    if (peerWatchesResumed) return
    peerWatchesResumed = true
    try {
      const requests = await ledger.listRequests()
      for (const request of requests) {
        if (request.status !== 'accepted' || !request.peerWatch) continue
        if (!String(request.from || '').startsWith('dsh:')) continue
        const watch = request.peerWatch
        if (!watch.file || !Number.isFinite(watch.offset)) continue
        void watchClaudePeerReply({
          requestId: request.id,
          baseline: { file: watch.file, offset: watch.offset },
          timeoutMs: Math.max(0, Number(watch.deadline || 0) - Date.now()),
        }).catch(error => logWarn('session-manager: 恢复 Claude peer 回执 watcher 失败', error))
      }
    } catch (error) { logWarn('session-manager: 扫描待恢复的 Claude peer 回执失败', error) }
  }

  async function deliverViaClaudePeer({ agent, target, message, expectReply }) {
    const actorKey = sessionKey(agent.session.id)
    const fromTitle = (await titleOf(agent.session.id)) || '（未命名发起会话）'
    const requestId = 'req-' + randomUUID()
    const text = '【跨会话消息 · 来自另一个主会话】\n'
      + 'request_id: ' + requestId + '\n'
      + '来自: ' + fromTitle + ' (' + actorKey + ')\n'
      + '说明: 这不是当前用户的发言，是另一个主会话发来的消息；本条通过 Claude Code 本机跨会话 socket 投递，你正常完成这一轮即可。\n'
      + '---\n' + message
    let baseline = null
    if (expectReply) {
      try { baseline = await claudeTranscriptCursor(target.rawId) } catch {}
    }
    const watching = Boolean(expectReply && baseline)
    let sent
    try {
      sent = await callClaudeHelper('peer.send', { sessionId: target.rawId, message: text })
    } catch (error) {
      logWarn('session-manager: Claude peer socket 投递失败', error)
      return { ok: false, error: errorText(error) }
    }
    if (!sent?.delivered) return { ok: false, error: 'helper 未确认 peer 投递。' }
    const peerWatch = watching ? { file: baseline.file, offset: baseline.offset, deadline: Date.now() + waitTimeoutMs() } : null
    try {
      await ledger.createRequest({ id: requestId, from: actorKey, fromTitle, to: target.id, toTitle: target.title || '（未命名目标会话）', expectReply: watching })
      await ledger.updateRequest(requestId, { status: watching ? 'accepted' : 'delivered', peerWatch, finishedAt: watching ? undefined : Date.now() })
    } catch {}
    try { activityCache.delete(target.rawId) } catch {}
    if (watching) {
      void watchClaudePeerReply({ requestId, baseline, timeoutMs: Math.max(0, peerWatch.deadline - Date.now()) }).catch(error => logWarn('session-manager: Claude peer 回执 watcher 失败', error))
      return { ok: true, out: {
        status: 'accepted', to: target.id, request_id: requestId,
        via: 'claude-peer-socket', peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
        reply_receipt: 'auto',
        note: '请求已通过 Claude Code 原生跨会话 socket 投递；完成后宿主会把最终答复作为回执送到本会话，不用轮询或重发。',
      } }
    }
    return { ok: true, out: {
      status: 'delivered', to: target.id, request_id: requestId,
      via: 'claude-peer-socket', peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
      expects_reply: expectReply, reply_receipt: 'none',
      note: '已通过 Claude Code 原生跨会话 socket 投递到被占用的 Claude 会话；未找到可跟踪的 transcript，无法自动回执，回复在目标会话里。',
    } }
  }

  function withSharedFilePaths(message, paths) {
    if (!paths.length) return message
    return message + '\n\n【同机文件路径 · 未复制，可直接读取】\n' + paths.map(p => '- ' + p).join('\n')
  }

  async function validateSharedFilePaths(value) {
    if (value === undefined) return { ok: true, paths: [] }
    if (!Array.isArray(value) || value.length > 20) return { ok: false, error: 'files 必须是绝对路径字符串数组，最多 20 个。' }
    const paths = []
    for (const raw of value) {
      if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'files 的每一项都必须是非空路径字符串。' }
      const p = raw.trim()
      if (!isAbsolute(p)) return { ok: false, error: 'files 只接受绝对路径（同一台电脑，接收方直接按路径读）：' + p }
      try { const st = await stat(p); if (!st.isFile()) return { ok: false, error: '不是普通文件：' + p } }
      catch { return { ok: false, error: '找不到文件：' + p } }
      paths.push(p)
    }
    return { ok: true, paths }
  }

  async function taskHandler(args, exec) {
    const auth = await authorized(exec, 'contact')
    if (auth.error) return auth.error
    if (!isPlainObject(args)) return fail('参数必须是对象。')
    const extra = extraFields(args, ['to', 'message', 'expect_reply', 'workspace', 'files', 'device'])
    if (extra.length) return fail('不认识的字段：' + extra.join(', '))
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to：目标主会话的稳定 ID 或唯一标题。')
    if (typeof args.message !== 'string' || !args.message.trim()) return fail('缺少 message：要请目标做的具体事情或要告知的消息。')
    if (args.expect_reply !== undefined && typeof args.expect_reply !== 'boolean') return fail('expect_reply 必须是 true 或 false。')
    if (args.workspace !== undefined && typeof args.workspace !== 'string') return fail('workspace 必须是工作区名或路径字符串。')
    const fileCheck = await validateSharedFilePaths(args.files)
    if (!fileCheck.ok) return fail(fileCheck.error)
    const message = withSharedFilePaths(args.message, fileCheck.paths)
    // Cross-device request: route through the paired device fabric using the
    // same request language; the remote plugin resolves its local session.
    if (args.device !== undefined) {
      if (typeof args.device !== 'string' || !args.device.trim()) return fail('device 必须是另一台设备的名字或设备 ID。')
      if (auth.remote?.deviceTrusted) return fail('不支持链式跨设备转发。')
      const service = await ensureFabric()
      if (!service) return { status: 'unsupported', reason: '本机局域网设备服务没有启动（可能被禁用）；不能跨设备发送。' }
      let title = auth.remote?.fromTitle || ''
      if (!title && auth.agent?.session?.id) { try { title = (await titleOf(auth.agent.session.id)) || '' } catch {} }
      // Files are streamed to the target session's workspace inbox first; the
      // task then tells the remote session the remote paths to read.
      let message = args.message
      const localFiles = Array.isArray(fileCheck.paths) ? fileCheck.paths : []
      const delivered = []
      for (const localPath of localFiles) {
        const sent = await service.sendFile(args.device, { localPath, to: args.to, workspace: args.workspace, sessionId: auth.actorKey, title })
        if (sent.status !== 'completed') return { status: sent.status || 'failed', reason: '跨设备投递文件失败（' + localPath + '）：' + (sent.reason || sent.status || '未知原因'), to: args.to }
        delivered.push(sent)
      }
      if (delivered.length) {
        message += '\n\n【跨设备文件 · 已投递到目标会话工作区（' + INBOX_DIR_NAME + '）】\n' + delivered.map(item => '- ' + item.path).join('\n') + '\n可以直接读取这些路径。'
      }
      const rest = { ...args, message }
      delete rest.device
      delete rest.files
      return await service.request(args.device, 'task', { args: rest, sessionId: auth.actorKey, title })
    }
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    let target = resolved.record
    if (target.id === auth.actorKey) return fail('不能把 session_task 发给自己；请直接执行。')
    if (target.archived) return { status: 'unreachable', reason: '目标已归档；归档会话不接新任务。', to: target.id }
    // A DSH target with no live Agent is resumed automatically, the same way
    // WeChat delivery and switch do (Claude has its own admin.resume path).
    if (target.runtime === 'dsh' && !(ctx.agents.get(target.rawId) && isMainAgent(ctx.agents.get(target.rawId)))) {
      const ensured = await ensureDshTargetActive(target)
      if (ensured.record) target = ensured.record
      if (!(ctx.agents.get(target.rawId) && isMainAgent(ctx.agents.get(target.rawId)))) {
        return { status: 'unreachable', to: target.id, reason: '目标当前没有活进程，自动激活失败：' + (ensured.error || '未知原因') + '。' }
      }
    }
    if (!target.live) {
      if (target.runtime === 'claude' && Array.isArray(target.occupied_by) && target.occupied_by.length) {
        const peer = await deliverViaClaudePeer({ agent: auth.agent, target, message, expectReply: args.expect_reply !== false })
        if (peer.ok) return peer.out
        return { status: 'unreachable', to: target.id, reason: '目标被外部 Claude 进程占用，但 Claude peer socket 投递失败：' + peer.error, hint: '可先在该 Claude 桌面端检查会话，或退出占用进程后再 resume。' }
      }
      return { status: 'unreachable', to: target.id, reason: '目标当前没有活进程。可以先用 session_manage 的 resume 恢复（保留授权），再发任务。' }
    }
    if (target.runtime !== 'claude' && (!ctx.agents.get(target.rawId) || !isMainAgent(ctx.agents.get(target.rawId)))) {
      return { status: 'unreachable', to: target.id, reason: '目标当前没有活进程。可以先用 session_manage 的 resume 恢复（保留授权），再发任务。' }
    }
    return await deliverRequest({ agent: auth.agent, target, message, expectReply: args.expect_reply !== false, signal: exec.signal, actorKey: auth.actorKey, fromTitle: auth.remote?.fromTitle, deviceTrusted: auth.remote?.deviceTrusted === true })
  }

  const activityCache = new Map()
  const ACTIVITY_CACHE_TTL_MS = 15000

  async function lastActivityAt(record) {
    if (record.runtime !== 'claude') {
      const cached = activityCache.get(record.rawId)
      if (cached && cached.expiresAt > Date.now()) return cached.value
    }
    let value = null
    try {
      if (record.runtime === 'claude') {
        const t = Number(record.lastModified)
        value = Number.isFinite(t) && t > 0 ? t : null
      } else {
        const agent = ctx.agents.get(record.rawId)
        if (agent?.session) {
          try {
            const meta = ctx.sessionQuery.getListMetadata?.(agent.session)
            if (meta) value = meta.lastPromptAt ?? null
          } catch {}
        } else {
          const obs = await ctx.sessionQuery.observeSession?.(record.rawId, { projectionMode: 'all' })
          if (obs) {
            try { value = obs.projections?.values?.sessionListMetadata?.lastPromptAt ?? null }
            finally { try { obs[Symbol.dispose]?.() } catch {} }
          }
        }
      }
    } catch {}
    if (record.runtime !== 'claude') activityCache.set(record.rawId, { value, expiresAt: Date.now() + ACTIVITY_CACHE_TTL_MS })
    return value
  }

  async function lastActivities(records) {
    const pairs = await Promise.all(records.map(async record => [record.id, await lastActivityAt(record)]))
    return new Map(pairs)
  }

  async function manageSearch(args, auth) {
    if (typeof args.query !== 'string' || !args.query.trim()) return fail('缺少 query：搜索内容不能为空。')
    const q = args.query.trim()
    const runtime = args.runtime === undefined ? '' : norm(args.runtime)
    if (runtime && runtime !== 'dsh' && runtime !== 'claude' && runtime !== 'all') return fail('runtime 只能是 dsh、claude 或 all。')
    const limit = args.limit === undefined ? 20 : args.limit
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return fail('limit 必须是 1–100 的整数。')
    if (args.cursor !== undefined && typeof args.cursor !== 'string') return fail('cursor 必须是字符串。')
    const SEARCH_FIELDS = ['title', 'prompt', 'response', 'thinking', 'tool-call', 'tool-result']
    if (args.fields !== undefined && (!Array.isArray(args.fields) || args.fields.length === 0 || args.fields.some(f => !SEARCH_FIELDS.includes(f)))) {
      return fail('fields 必须是这些字段的非空数组：' + SEARCH_FIELDS.join(', '))
    }
    const records = await getMainRecords()
    const byId = new Map(records.map(record => [record.id, record]))
    const levels = await ledger.levels()
    const results = []
    let nextCursor = null
    let usedFallback = false
    let usedSessionSearch = false
    let searchHasMore = null
    let searchComplete = null
    if (runtime !== 'claude') {
      if (!args.cursor) {
        const sessionSearch = optionalSessionSearch(ctx)
        if (sessionSearch && typeof sessionSearch.search === 'function') {
          let enabled = true
          try { const caps = sessionSearch.capabilities?.(); if (caps && caps.enabled === false) enabled = false } catch {}
          if (enabled) {
            try {
              const out = await sessionSearch.search({ query: q, limit, ...(args.fields ? { fields: args.fields } : {}) }, { preferContentExcerpt: true })
              const next = []
              for (const hit of out?.items || []) {
                const rawId = String(hit?.sessionId || '')
                const id = sessionKey(rawId)
                const record = byId.get(id)
                if (!record || record.runtime !== 'dsh') continue
                if (args.workspace !== undefined && !workspaceMatches(record, args.workspace)) continue
                next.push({
                  ...publicSession(record, levels.get(record.id)),
                  snippet: String(hit.match?.snippet || ''),
                  match_type: 'content',
                  match_field: hit.match?.field || null,
                  match_time: hit.match?.time ?? null,
                  match_seq: hit.match?.seq ?? null,
                })
              }
              results.length = 0
              results.push(...next)
              usedSessionSearch = true
              searchHasMore = Boolean(out?.hasMore)
              searchComplete = out?.complete !== false
            } catch (error) {
              logWarn('session-manager: sessionSearch 搜索失败，回退 sessionQuery', error)
            }
          }
        }
      }
      if (!usedSessionSearch) {      let page
      try {
        page = await ctx.sessionQuery.searchSessions({
          query: q, limit,
          ...(args.cursor ? { cursor: args.cursor } : {}),
        })
      } catch (error) {
        // Some deployments disable the SQLite search index (openAt: never).
        // Fall back to replaying the logical logs and scanning message text.
        if (!/session search is disabled/i.test(errorText(error))) return fail('搜索失败：' + errorText(error))
        usedFallback = true
        for (const record of records) {
          if (record.runtime !== 'dsh') continue
          if (args.workspace !== undefined && !workspaceMatches(record, args.workspace)) continue
          let snapshot
          try { snapshot = await ctx.sessionQuery.readSession(record.rawId) } catch { continue }
          const events = Array.isArray(snapshot?.events) ? snapshot.events : []
          const needle = norm(q)
          let hit = null
          let hitText = ''
          for (let index = events.length - 1; index >= 0; index--) {
            const event = events[index]
            const text = eventSearchText(event)
            if (text && norm(text).includes(needle)) { hit = event; hitText = text; break }
          }
          if (!hit) continue
          const at = norm(hitText).indexOf(needle)
          const start = Math.max(0, at - 60)
          const end = Math.min(hitText.length, at + q.length + 140)
          results.push({
            ...publicSession(record, levels.get(record.id)),
            snippet: (start > 0 ? '…' : '') + hitText.slice(start, end) + (end < hitText.length ? '…' : ''),
            match_type: 'content',
            match_time: hit.time ?? null,
            match_seq: hit.seq ?? null,
          })
          if (results.length >= limit) break
        }
      }
      if (!usedFallback) {
        nextCursor = page?.nextCursor ?? null
        for (const hit of page?.items || []) {
          const id = sessionKey(String(hit.header?.id || ''))
          const record = byId.get(id)
          if (!record) continue
          if (args.workspace !== undefined && !workspaceMatches(record, args.workspace)) continue
          if (runtime === 'dsh' && record.runtime !== 'dsh') continue
          results.push({
            ...publicSession(record, levels.get(record.id)),
            snippet: String(hit.bestMatch?.snippet || ''),
            match_type: 'content',
            match_time: hit.bestMatch?.time ?? null,
            match_seq: hit.bestMatch?.seq ?? null,
          })
        }
      }
      }
    }
    if (runtime !== 'dsh') {
      const needle = norm(q)
      for (const record of records) {
        if (record.runtime !== 'claude') continue
        if (args.workspace !== undefined && !workspaceMatches(record, args.workspace)) continue
        const hay = [record.title, ...(Array.isArray(record.title_aliases) ? record.title_aliases : [])].filter(Boolean)
        if (!hay.some(value => norm(value).includes(needle))) continue
        if (results.some(result => result.id === record.id)) continue
        results.push({
          ...publicSession(record, levels.get(record.id)),
          snippet: hay.join(' · ').slice(0, 240),
          match_type: 'metadata',
        })
      }
      if (results.length < limit) {
        let hits = []
        try { hits = await searchClaudeTranscripts(q, { limit: Math.max(limit, 20) }) } catch {}
        const byRaw = new Map(records.filter(record => record.runtime === 'claude').map(record => [String(record.rawId || '').toLowerCase(), record]))
        for (const hit of hits) {
          const record = byRaw.get(String(hit.sessionId || '').toLowerCase())
          if (!record) continue
          if (args.workspace !== undefined && !workspaceMatches(record, args.workspace)) continue
          if (results.some(result => result.id === record.id)) continue
          results.push({
            ...publicSession(record, levels.get(record.id)),
            snippet: hit.snippet,
            match_type: 'content',
            match_time: hit.match_time ?? null,
            match_seq: null,
          })
          if (results.length >= limit) break
        }
      }
    }
    return {
      status: 'completed', query: q,
      results: results.slice(0, limit),
      next_cursor: nextCursor,
      search_mode: usedSessionSearch ? 'session_search' : (usedFallback ? 'scan' : 'index'),
      ...(searchHasMore === null ? {} : { has_more: searchHasMore, complete: searchComplete }),
      note: usedSessionSearch
        ? 'DSH 结果来自官方 sessionSearch（snippet + match_field；无 cursor 分页，更多结果可调大 limit）；Claude 结果为 title/aliases metadata + 转写正文的最近匹配（逐会话扫描，无官方全文搜索 API）。'
        : usedFallback
        ? '当前部署的 session-query 全文索引未启用（openAt:never）；DSH 结果改为逐会话扫描 user/assistant 消息并取最近匹配，next_cursor 不适用。Claude 结果为 title/aliases metadata + 转写正文的最近匹配（逐会话扫描，无官方全文搜索 API）。'
        : 'DSH 结果为全文搜索（snippet）；Claude 结果为 title/aliases metadata + 转写正文的最近匹配（逐会话扫描，无官方全文搜索 API）。',
    }
  }

  async function manageList(args, auth) {
    let runtime = args.runtime === undefined ? '' : norm(args.runtime)
    if (runtime && runtime !== 'dsh' && runtime !== 'claude' && runtime !== 'all') {
      return { status: 'unsupported', reason: 'runtime 只能是 dsh、claude 或 all。' }
    }
    const allRecords = await getMainRecords()
    let records = allRecords
    if (runtime === 'dsh' || runtime === 'claude') records = records.filter(record => record.runtime === runtime)
    if (!args.include_archived) records = records.filter(record => !record.archived)
    if (args.workspace !== undefined) records = records.filter(record => workspaceMatches(record, args.workspace))
    if (args.query !== undefined) {
      const q = norm(args.query)
      records = records.filter(record => [record.id, record.title, record.workspace, record.workspacePath, record.cwd].some(value => norm(value).includes(q)))
    }
    const limit = args.limit === undefined ? 50 : args.limit
    const offset = args.offset === undefined ? 0 : args.offset
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return fail('limit 必须是 1–200 的整数。')
    if (!Number.isSafeInteger(offset) || offset < 0) return fail('offset 必须是非负整数。')
    const levels = await ledger.levels()
    const total = records.length
    const page = records.slice(offset, offset + limit)
    const activity = await lastActivities(page)
    let linkedTargetId = null
    try { linkedTargetId = (await ledger.getLink('wechat'))?.target?.id || null } catch {}
    const shown = page.map(record => {
      const out = publicSession(record, levels.get(record.id))
      out.last_activity_at = activity.get(record.id) ?? null
      const activityText = localTimeText(activity.get(record.id))
      if (activityText) out.last_activity_text = activityText
      if (linkedTargetId === record.id) out.current_wechat_target = true
      return out
    })
    const next = offset + shown.length
    // The WeChat-target session also sees the same numbered visit list and
    // back stack as the /list command, so the model can tell which sessions
    // it can switch back to (ids are stable for session_manage switch).
    const wechatExtras = {}
    if (auth.linked) {
      const link = await ledger.getLink('wechat').catch(() => null)
      const byId = new Map(allRecords.map(record => [record.id, record]))
      const rawRecent = Array.isArray(link?.recent) && link.recent.length ? link.recent : (link?.target?.id ? [link.target] : [])
      const wechatRecent = rawRecent.slice(0, WECHAT_HISTORY_LIMIT).map((entry, i) => {
        const rec = byId.get(entry.id)
        const item = { n: i + 1, id: entry.id, title: rec?.title || entry.title || '（未命名）', runtime: entry.runtime || rec?.runtime || '' }
        if (entry.id === link?.target?.id) item.current = true
        return item
      })
      if (wechatRecent.length) wechatExtras.wechat_recent = wechatRecent
      const stack = Array.isArray(link?.history) ? link.history : []
      const top = stack[stack.length - 1]
      wechatExtras.wechat_back = top?.id ? { id: top.id, title: byId.get(top.id)?.title || top.title || '（未命名）', runtime: top.runtime || byId.get(top.id)?.runtime || '' } : null
    }
    return {
      status: 'completed', your_access: auth.linked ? 'linked' : auth.level, linked: Boolean(auth.linked),
      ...(linkedTargetId ? { wechat_target_id: linkedTargetId } : {}),
      ...wechatExtras,
      sessions: shown, total, offset, limit,
      ...(next < total ? { truncated: true, next_offset: next, hint: '还有 ' + (total - next) + ' 条；用 offset=' + next + ' 继续（每页最多 200），或加 query / workspace 缩小范围。' } : {}),
    }
  }

  async function manageListWorkspaces(args, auth) {
    const records = await getMainRecords()
    let desktopRecords = []
    try { desktopRecords = await listDesktopSessions() } catch {}
    const desktopById = new Map()
    for (const record of desktopRecords) if (record?.cliSessionId) desktopById.set('claude:' + record.cliSessionId, record)
    const workspaces = (await ctx.workspaceRegistry.list()) || []
    const levels = await ledger.levels()
    const byWorkspace = new Map(workspaces.map(workspace => [String(workspace.id), []]))
    const claudeGroups = new Map()
    const desktopGroups = new Map()
    const unassigned = []
    for (const record of records) {
      if (record.runtime === 'claude') {
        const groupPath = record.workspacePath || record.cwd || ''
        const group = claudeGroups.get(groupPath) || []
        group.push(record)
        claudeGroups.set(groupPath, group)
        if (desktopById.has(record.id)) {
          const desktopPath = desktopFolderOf(desktopById.get(record.id)) || groupPath
          const desktopGroup = desktopGroups.get(desktopPath) || []
          desktopGroup.push(record)
          desktopGroups.set(desktopPath, desktopGroup)
        }
        continue
      }
      const bucket = record.workspaceId && byWorkspace.has(String(record.workspaceId))
        ? byWorkspace.get(String(record.workspaceId))
        : unassigned
      bucket.push(record)
    }
    const activity = await lastActivities(records)
    const brief = args.brief === true
    const pub = record => {
      const out = publicSession(record, levels.get(record.id))
      out.last_activity_at = activity.get(record.id) ?? null
      out.desktop_local = desktopById.has(record.id)
      if (!brief) return out
      return { id: out.id, title: out.title, runtime: out.runtime, live: out.live, archived: out.archived, access: out.access, last_activity_at: out.last_activity_at, desktop_local: out.desktop_local }
    }
    return {
      status: 'completed', your_access: auth.linked ? 'linked' : auth.level, linked: Boolean(auth.linked),
      workspaces: workspaces.map(workspace => {
        const list = byWorkspace.get(String(workspace.id)) || []
        const dir = workspaceMainDirectory(workspace)
        return {
          id: String(workspace.id),
          title: workspace.title || (dir ? basename(dir) : ''),
          path: dir,
          updated_at: workspace.updatedAt ?? null,
          session_count: list.length,
          live_count: list.filter(record => record.live).length,
          archived_count: list.filter(record => record.archived).length,
          sessions: list.map(pub),
        }
      }),
      claude_workspaces: [...claudeGroups].map(([path, list]) => ({
        title: path ? basename(path) : '',
        path,
        runtime: 'claude',
        session_count: list.length,
        live_count: list.filter(record => record.live).length,
        archived_count: list.filter(record => record.archived).length,
        desktop_session_count: list.filter(record => desktopById.has(record.id)).length,
        sessions: list.map(pub),
      })),
      claude_desktop_workspaces: [...desktopGroups].map(([path, list]) => ({
        title: path ? basename(path) : '',
        path,
        runtime: 'claude',
        source: 'claude-desktop-local-index',
        session_count: list.length,
        live_count: list.filter(record => record.live).length,
        archived_count: list.filter(record => record.archived).length,
        sessions: list.map(pub),
      })),
      unassigned_sessions: unassigned.map(pub),
      total_workspaces: workspaces.length,
      total_claude_workspaces: claudeGroups.size,
      total_claude_desktop_workspaces: desktopGroups.size,
      claude_desktop_record_count: desktopRecords.length,
      total_sessions: records.length,
      ordering: '每个 sessions 数组按最近活动新→旧顺序（DSH 用 sessionQuery.listSessions 顺序）；last_activity_at 是 DSH 最近用户 prompt 时间或 Claude lastModified，可为 null；含 archived 会话，按 archived 字段判断。',
      brief,
      note: brief
        ? 'brief 视图：每条 session 仅 id/title/runtime/live/archived/access/last_activity_at；要 cwd/workspace_id 等完整字段传 brief:false，或 manage 用 session_manage action=list_workspaces。'
        : 'workspaces 是 DSH 注册工作区（含空区）；claude_workspaces 按所有 Claude 会话的 cwd 分组（Claude Code 无注册工作区 API，空目录不可枚举）；claude_desktop_workspaces 是 Claude Code 桌面端 claude-code-sessions local_* 索引里的文件夹分组（与桌面侧栏一致，仅桌面端收养的会话；可能为空），每条 session 的 desktop_local 表示它是否在该索引中；unassigned_sessions 是不属于 DSH 注册工作区或运行时不在上两类的会话。',
    }
  }

  async function manageStatus(args) {
    let to = args.to
    let linkedTargetId = null
    try { linkedTargetId = (await ledger.getLink('wechat'))?.target?.id || null } catch {}
    if ((to === undefined || to === null || to === '') && linkedTargetId) to = linkedTargetId
    if (typeof to !== 'string' || !to.trim()) return fail('缺少 to：给目标会话 ID/标题，或省略以查看当前微信目标。')
    const resolved = await resolveTarget({ to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const record = resolved.record
    const requests = (await ledger.listRequests()).filter(request => request.to === record.id)
    const pending = requests.filter(request => ACTIVE_REQUEST.has(request.status)).map(request => {
      const item = publicRequest(request)
      const age = Date.now() - Number(request.createdAt || 0)
      if (request.status === 'accepted' && Number.isFinite(request.createdAt) && age > 60000) {
        item.stale = true
        item.hint = record.runtime === 'claude'
          ? 'accepted 已超过 60 秒；可能被 Claude Code 的 crossSessionInbound 暂扣/过期。请检查目标的入站策略（或让用户 settings 设 crossSessionInbound=accept）。'
          : 'accepted 已超过 60 秒：DSH 目标可能仍在执行这个请求（长任务可能持续数分钟）；完成后宿主会回执，也可以稍后再查 status 或 recent_requests。'
      }
      return item
    })
    const recent = requests
      .filter(request => !ACTIVE_REQUEST.has(request.status) && Number.isFinite(Number(request.finishedAt)) && Date.now() - Number(request.finishedAt) < 30 * 60 * 1000)
      .sort((a, b) => Number(b.finishedAt) - Number(a.finishedAt))
      .slice(0, 10)
      .map(request => {
        const item = publicRequest(request)
        item.finished_at = request.finishedAt
        if (typeof request.reply === 'string') {
          const clipped = clipReply(request.reply)
          item.reply = clipped.text
          if (clipped.truncated) item.reply_truncated = true
        }
        return item
      })
    const level = await ledger.levelOf(record.id)
    const session = publicSession(record, level)
    session.last_activity_at = await lastActivityAt(record)
    const activityText = localTimeText(session.last_activity_at)
    if (activityText) session.last_activity_text = activityText
    if (linkedTargetId === record.id) session.current_wechat_target = true
    return {
      status: 'completed',
      session,
      pending_requests: pending,
      recent_requests: recent,
      ...(record.archived ? { note: '目标已归档，不接新任务；可 unarchive 后再用。' } : {}),
    }
  }

  async function resolveClaudeCreateCwd(workspaceArg, agent) {
    if (workspaceArg !== undefined && workspaceArg.trim().startsWith('/')) {
      const cwd = workspaceArg.trim()
      try {
        if (!(await stat(cwd)).isDirectory()) return { ok: false, out: fail('workspace 不是目录：' + cwd) }
      } catch (error) {
        // A brand-new absolute workspace is created by the Claude admin create
        // path (mkdir + that folder's trust). Only an existing non-directory is
        // an error here.
        if (error?.code !== 'ENOENT') return { ok: false, out: fail('workspace 路径不可用：' + cwd + '：' + errorText(error)) }
      }
      return { ok: true, cwd, workspaceTitle: basename(cwd), workspaceId: '' }
    }
    const resolved = await resolveWorkspaceForCreate(workspaceArg, agent)
    if (!resolved.ok) return resolved
    const dir = workspaceMainDirectory(resolved.workspace)
    return {
      ok: true, cwd: dir,
      workspaceTitle: resolved.workspace.title || basename(dir),
      workspaceId: String(resolved.workspace.id),
    }
  }

  async function manageCreateClaude(args, auth, exec, access) {
    if (args.mode !== undefined) {
      return { status: 'unsupported', reason: 'Claude Code 没有与 DSH agent preset 同义的独立模式；没有创建会话。执行权限请用 permission 传 Claude permissionMode。' }
    }
    if (args.provider !== undefined) {
      return { status: 'unsupported', reason: 'Claude Code 的会话创建不接收 DSH 式的 provider 参数；没有创建会话。' }
    }
    const cwdRes = await resolveClaudeCreateCwd(args.workspace, auth.agent)
    if (!cwdRes.ok) return cwdRes.out
    const settings = await ledger.getSettings()
    const policy = CREATED_SESSION_PERMISSION_PROFILES[settings.createdSessionPermission]
    if (!policy) return fail('用户的默认创建权限设置无法识别：' + String(settings.createdSessionPermission))
    const permissionSource = args.permission === undefined ? 'plugin_setting' : 'explicit'
    const requestedMode = args.permission === undefined ? policy.claude : args.permission.trim()
    if (!CLAUDE_PERMISSION_MODES.includes(requestedMode)) {
      return { status: 'unsupported', reason: 'Claude 没有这个 permissionMode：' + requestedMode + '。可选：' + CLAUDE_PERMISSION_MODES.join(', ') + '。没有创建会话。' }
    }
    const requestedBoundary = CLAUDE_MODE_BOUNDARY[requestedMode]
    const ceilingBoundary = CLAUDE_MODE_BOUNDARY[policy.claude]
    if (!requestedBoundary || !ceilingBoundary || !permissionWithin(ceilingBoundary, requestedBoundary)) {
      return { status: 'needs_user', requested_permission: requestedMode, configured_created_session_permission: settings.createdSessionPermission,
        reason: '请求的 Claude permissionMode「' + requestedMode + '」高于用户在插件设置「管理会话创建的会话的默认权限」中允许的上限（' + policy.label + '，对应 ' + policy.claude + '）。没有创建会话。请降低 permission，或让用户在设置的会话管理里调整这个默认权限。' }
    }
    const payload = { cwd: cwdRes.cwd }
    if (args.title !== undefined) payload.title = args.title.trim()
    if (args.model !== undefined) payload.model = args.model.trim()
    if (args.reasoning_effort !== undefined) payload.effort = args.reasoning_effort.trim()
    // Explicitly apply the baseline used in the comparison; SDK default is default.
    payload.permissionMode = requestedMode
    let created
    try { created = await callClaudeHelper('admin.create', payload) } catch (error) {
      if (error?.code === 'WORKSPACE_NOT_TRUSTED') return { status: 'needs_user', reason: errorText(error) }
      return { status: 'failed', reason: '创建 Claude 会话失败：' + errorText(error) }
    }
    if (created?.status !== 'completed' || !created.session?.id) return created || fail('Claude admin 没有返回新会话。')
    claudeRowsAt = 0
    const requested = { runtime: 'claude', workspace: cwdRes.cwd, permission: requestedMode, permission_source: permissionSource }
    for (const field of ['title', 'model', 'reasoning_effort', 'access']) {
      if (args[field] !== undefined) requested[field] = args[field]
    }
    const actual = { ...created.actual, runtime: 'claude', cwd: created.actual?.cwd || cwdRes.cwd, permission: requestedMode, permission_source: permissionSource }
    const meta = { session_id: created.session.id, requested, actual, init: created.init || null, ...(created.desktop ? { desktop: created.desktop, desktop_visible: Boolean(created.desktop.registered) } : {}) }
    if (access !== 'none') {
      try {
        await grantFromAuth(auth, created.session.id, access)
        actual.access = access
        await syncAll()
      } catch (error) {
        return { status: 'failed', ...meta, reason: 'Claude 会话已创建，但授予访问档位失败：' + errorText(error) }
      }
    } else actual.access = 'none'
    if (args.message !== undefined) {
      const target = {
        ...created.session, rawId: created.session.rawId || created.session.id.slice(7), id: created.session.id,
        title: created.session.title || args.title || '', cwd: cwdRes.cwd, runtime: 'claude',
        workspace: cwdRes.workspaceTitle, workspacePath: cwdRes.cwd, live: true, running: false, archived: false,
      }
      const outcome = await deliverRequest({ agent: auth.agent, target, message: args.message, expectReply: args.expect_reply !== false, signal: exec.signal, actorKey: auth.actorKey, fromTitle: auth.remote?.fromTitle, deviceTrusted: auth.remote?.deviceTrusted === true })
      await syncAll()
      return { ...meta, ...outcome }
    }
    await syncAll()
    return { status: 'completed', ...meta }
  }

  async function manageCreate(args, auth, exec) {
    const wantedRuntime = args.runtime === undefined ? 'dsh' : String(args.runtime).toLowerCase()
    if (wantedRuntime !== 'dsh' && wantedRuntime !== 'claude') {
      return { status: 'unsupported', reason: 'runtime 只能是 dsh 或 claude，没有创建会话。' }
    }
    if (auth.remote && !auth.remote.deviceTrusted && wantedRuntime !== 'dsh') {
      return { status: 'unsupported', reason: 'Claude 管理者请 DSH 宿主创建的 runtime 必须是 dsh；没有创建会话。' }
    }
    for (const field of ['title', 'mode', 'permission', 'model', 'provider', 'reasoning_effort', 'message', 'workspace']) {
      if (args[field] !== undefined && typeof args[field] !== 'string') return fail(field + ' 必须是字符串。')
    }
    if (args.expect_reply !== undefined && typeof args.expect_reply !== 'boolean') return fail('expect_reply 必须是 true 或 false。')
    if (args.message !== undefined && !args.message.trim()) return fail('message 不能为空字符串。')
    const access = args.access === undefined ? 'none' : args.access
    if (typeof access !== 'string' || !CREATE_ACCESS_LEVELS.includes(access)) return fail('access 只能是 none、contact 或 manage。')
    if (auth.linked && access !== 'none') return fail('随行权不能给新会话转授权限；access 只能是 none。')
    if (ACCESS_RANK[access] > ACCESS_RANK[auth.level]) return fail('access 不能高于自己的当前档位。')
    if (wantedRuntime === 'claude') return await manageCreateClaude(args, auth, exec, access)
    const wsRes = await resolveWorkspaceForCreate(args.workspace, auth.remote
      ? { session: { id: '', header: { cwd: auth.remote.fromCwd || '' } } }
      : auth.agent)
    if (!wsRes.ok) return wsRes.out
    const workspace = wsRes.workspace

    let modeId = null
    if (args.mode !== undefined) {
      const wanted = args.mode.trim()
      let presets = []
      try { presets = await ctx.agentPresets.list() } catch (error) { return fail('读取模式目录失败：' + errorText(error)) }
      const found = presets.find(preset => preset.id === wanted) || presets.find(preset => preset.name === wanted)
      if (!found) return { status: 'unsupported', reason: '没有这个 DSH 模式（agent preset）：' + wanted + '。可选：' + presets.filter(p => !p.broken).map(p => p.id).join(', ') }
      if (found.broken) return { status: 'needs_user', reason: '模式 ' + found.id + ' 当前不可用（broken），不能创建。' }
      modeId = found.id
    }

    const names = [...ctx.permissionPresets.names]
    const settings = await ledger.getSettings()
    const policy = CREATED_SESSION_PERMISSION_PROFILES[settings.createdSessionPermission]
    if (!policy) return fail('用户的默认创建权限设置无法识别：' + String(settings.createdSessionPermission))
    const permissionSource = args.permission === undefined ? 'plugin_setting' : 'explicit'
    const requestedPermission = args.permission === undefined ? policy.dsh : args.permission.trim()
    if (!names.includes(requestedPermission)) {
      return fail('没有这个执行权限 preset：' + requestedPermission + '。可选：' + names.join(', '))
    }
    let requestedSpec
    let ceilingSpec
    try {
      requestedSpec = ctx.permissionPresets.resolve(requestedPermission)
      ceilingSpec = ctx.permissionPresets.resolve(policy.dsh)
    } catch (error) {
      return { status: 'needs_user', reason: '无法解析默认创建权限设置的执行权限上限（' + policy.dsh + '）或请求的权限 ' + requestedPermission + '：' + errorText(error) }
    }
    if (!permissionWithin(ceilingSpec, requestedSpec)) {
      return { status: 'needs_user', requested_permission: requestedPermission, configured_created_session_permission: settings.createdSessionPermission,
        reason: '请求的 DSH 执行权限「' + requestedPermission + '」高于用户在插件设置「管理会话创建的会话的默认权限」中允许的上限（' + policy.label + '，对应 ' + policy.dsh + '）。没有创建会话。请降低 permission，或让用户在设置的会话管理里调整这个默认权限。' }
    }

    const workspaceDir = workspaceMainDirectory(workspace)
    const requested = { runtime: 'dsh', workspace: workspaceDir, permission: requestedPermission, permission_source: permissionSource }
    for (const field of ['title', 'mode', 'model', 'provider', 'reasoning_effort', 'access']) {
      if (args[field] !== undefined) requested[field] = args[field]
    }
    let created
    try {
      created = await ctx.sessionController.create({ workspaceId: workspace.id, ...(modeId ? { agentPreset: modeId } : {}) })
    } catch (error) {
      return fail('创建会话失败：' + errorText(error))
    }
    const sessionId = created?.sessionId
    if (!sessionId) return { status: 'failed', reason: '宿主创建接口没有返回 sessionId。' }
    const targetId = sessionKey(sessionId)
    const rawId = String(sessionId)
    let createdAgent = ctx.agents.get(rawId)
    if (!createdAgent) {
      try {
        const found = await ctx.sessionController.resolveAgent(rawId)
        createdAgent = resolvedAgentOf(found) || createdAgent
      } catch {}
    }
    if (!createdAgent) {
      return { status: 'failed', reason: '会话已创建，但还没有活 Agent，无法继续应用设置。', session_id: targetId, requested }
    }
    const actual = { runtime: 'dsh', workspace: workspaceDir, workspace_id: String(workspace.id) }
    try {
      ctx.permissionPresets.setPreset({ sessionId: rawId, preset: requestedPermission })
      const actualPermission = ctx.permissionPresets.current(createdAgent.session)
      actual.permission = actualPermission
      actual.permission_source = permissionSource
      if (actualPermission !== requestedPermission) {
        return { status: 'failed', reason: '执行权限要求 ' + requestedPermission + '，实际为 ' + actualPermission + '。', session_id: targetId, requested, actual }
      }
      if (args.mode !== undefined) {
        actual.mode = ctx.agentPresets.presetForSession(createdAgent.session) || created.agentPreset || null
        if (actual.mode !== modeId) {
          return { status: 'failed', reason: '模式要求 ' + modeId + '，实际为 ' + String(actual.mode) + '。', session_id: targetId, requested, actual }
        }
      } else {
        actual.mode = ctx.agentPresets.presetForSession(createdAgent.session) || created.agentPreset || null
      }
      if (args.provider !== undefined || args.model !== undefined || args.reasoning_effort !== undefined) {
        const base = createdAgent.model?.current?.() || ctx.agentDefaultModel?.currentSelection?.() || {}
        const provider = args.provider !== undefined ? args.provider.trim() : base.provider
        const model = args.model !== undefined ? args.model.trim() : base.model
        if (!provider || !model) return { status: 'failed', reason: '只给出了部分模型选项，且宿主没有可用的默认 provider/model 可补齐；没有应用模型更改。', session_id: targetId, requested, actual }
        if (args.provider !== undefined && args.model === undefined && base.provider !== provider) {
          return { status: 'unsupported', reason: '换 provider 时必须同时给 model；没有可以推断的默认模型。', session_id: targetId, requested, actual }
        }
        await ctx.sessionController.selectModel({
          sessionId: rawId, provider, model,
          ...(args.reasoning_effort !== undefined ? { reasoningEffort: args.reasoning_effort } : {}),
        })
      }
      const selected = createdAgent.model?.current?.() || null
      if (selected) actual.model = selected.model ? selected.model : undefined
      if (selected) if (selected.provider) actual.provider = selected.provider
      if (selected && selected.reasoningEffort !== undefined) actual.reasoning_effort = selected.reasoningEffort
      if (selected && selected.model === undefined) delete actual.model
      if (selected && selected.provider === undefined) delete actual.provider
      if (args.title !== undefined) {
        const renamed = await ctx.sessionController.rename({ sessionId: rawId, title: args.title.trim() })
        actual.title = renamed?.title ?? await titleOf(rawId)
        if (actual.title) titleCache.set(rawId, { title: actual.title, at: Date.now() })
      } else {
        actual.title = await titleOf(rawId) || null
      }
    } catch (error) {
      return { status: 'failed', reason: '会话已创建，但应用部分设置失败：' + errorText(error), session_id: targetId, requested, actual }
    }

    if (access !== 'none') {
      try {
        await grantFromAuth(auth, targetId, access)
        actual.access = access
      } catch (error) {
        return { status: 'failed', reason: 'DSH 会话已创建，但授予访问档位失败：' + errorText(error), session_id: targetId, requested, actual }
      }
      await syncAll()
    } else actual.access = 'none'
    await publishDshSessionPresence(rawId)
    const meta = { session_id: targetId, requested, actual }
    if (args.message !== undefined) {
      const record = {
        rawId, id: targetId, title: actual.title || '', runtime: 'dsh',
        workspace: workspace.title || basename(workspaceDir), workspaceId: String(workspace.id),
        workspacePath: workspaceDir, live: true, running: false, archived: false,
      }
      const outcome = auth.remote
        ? await deliverRequest({ agent: null, target: record, message: args.message, expectReply: args.expect_reply !== false,
            actorKey: auth.actorKey, fromTitle: auth.remote.fromTitle, acceptImmediately: true })
        : await deliverRequest({ agent: auth.agent, target: record, message: args.message, expectReply: args.expect_reply !== false, signal: exec.signal })
      if (outcome.status === 'completed') {
        const refreshed = await titleOf(rawId)
        if (refreshed) { actual.title = refreshed; meta.actual = actual }
      }
      await syncAll()
      return { ...meta, ...outcome }
    }
    await syncAll()
    return { status: 'completed', ...meta }
  }

  function incrementedForkTitle(title) {
    const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
    if (ascii?.[1] !== undefined && ascii[2] !== undefined) return ascii[1] + '(' + (BigInt(ascii[2]) + 1n) + ')'
    const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
    if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) return fullWidth[1] + '（' + (BigInt(fullWidth[2]) + 1n) + '）'
    return title + ' (1)'
  }

  async function manageFork(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.runtime !== 'dsh') return fail('action=fork 目前只支持 DSH 会话（Claude Code 的分叉入口在 Claude Code 里）。')
    let atSeq
    if (args.at_seq !== undefined) {
      if (!Number.isSafeInteger(args.at_seq) || args.at_seq < 0) return fail('at_seq 必须是非负安全整数。')
      atSeq = args.at_seq
    }
    if (args.title !== undefined && (typeof args.title !== 'string' || !args.title.trim())) return fail('title 必须是非空字符串。')
    let forked
    try {
      forked = await ctx.sessionController.fork({
        sessionId: target.rawId,
        ...(atSeq === undefined ? {} : { atSeq }),
      })
    } catch (error) { return fail('分叉会话失败：' + errorText(error)) }
    const rawId = String(forked?.sessionId || '')
    if (!rawId) return { status: 'failed', reason: '宿主分叉接口没有返回 sessionId。' }
    const id = sessionKey(rawId)
    let actualTitle = ''
    try {
      let wanted = args.title === undefined ? '' : args.title.trim()
      if (!wanted && target.title) {
        const taken = new Set((await getMainRecords()).filter(record => record.runtime === 'dsh' && record.title).map(record => record.title))
        wanted = incrementedForkTitle(target.title)
        while (taken.has(wanted)) wanted = incrementedForkTitle(wanted)
      }
      if (wanted) {
        const renamed = await ctx.sessionController.rename({ sessionId: rawId, title: wanted })
        actualTitle = renamed?.title ?? wanted
      } else actualTitle = await titleOf(rawId)
      if (actualTitle) titleCache.set(rawId, { title: actualTitle, at: Date.now() })
    } catch (error) {
      return { status: 'failed', reason: '分叉会话已创建，但设置标题失败：' + errorText(error), session_id: id, from: target.id }
    }
    await publishDshSessionPresence(rawId)
    await syncAll()
    return { status: 'completed', from: target.id, session_id: id, to: id, title: actualTitle || null, ...(atSeq === undefined ? {} : { at_seq: atSeq }) }
  }

  async function manageRename(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    if (typeof args.title !== 'string' || !args.title.trim()) return fail('缺少 title：新标题不能为空。')
    const title = args.title.trim()
    if (title.length > 200) return fail('title 最长 200 字符。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    const level = await ledger.levelOf(target.id)
    const wanted = titleWithAccessMark(stripAccessTitleMark(title), level)
    let finalTitle
    try {
      if (target.runtime === 'dsh') {
        const renamed = await ctx.sessionController.rename({ sessionId: target.rawId, title: wanted })
        finalTitle = renamed?.title ?? wanted
      } else if (target.runtime === 'claude') {
        const renamed = await callClaudeHelper('admin.renameTitle', { sessionId: target.rawId, title: wanted })
        claudeRowsAt = 0
        finalTitle = renamed?.title ?? wanted
      } else return fail('不支持的目标 runtime。')
    } catch (error) { return fail('重命名失败：' + errorText(error)) }
    titleCache.set(target.rawId, { title: finalTitle, at: Date.now() })
    await syncAll()
    return { status: 'completed', to: target.id, title: finalTitle, previous_title: target.title || '' }
  }

  async function manageStop(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.runtime === 'claude') {
      let outcome
      try { outcome = await callClaudeHelper('admin.stop', { sessionId: target.rawId }); claudeRowsAt = 0 } catch (error) {
        return fail('停止 Claude 会话失败：' + errorText(error))
      }
      outcome = { ...outcome, to: target.id }
      if (outcome.status === 'completed' && outcome.stopped) {
        const deadline = Date.now() + 4000
        while (Date.now() < deadline) {
          const pending = (await ledger.listRequests()).filter(request => request.to === target.id && ACTIVE_REQUEST.has(request.status))
          if (!pending.length) break
          await new Promise(resolve => setTimeout(resolve, 150))
        }
      }
      // admin.stop on a background main session kills the process; the Claude
      // plugin may never run settleTurn. Settle anything still active so no
      // request stays accepted forever (and send the stopped receipt if needed).
      const leftover = (await ledger.listRequests()).filter(request => request.to === target.id && ACTIVE_REQUEST.has(request.status))
      if (leftover.length) {
        const stoppedRequests = await settleStoppedRequests(target.id, leftover, { ledger, waiters, deliverReceiptEntries })
        if (stoppedRequests) outcome.stopped_requests = stoppedRequests
      }
      await syncAll()
      return outcome
    }
    const targetAgent = ctx.agents.get(target.rawId)
    if (!targetAgent) return { status: 'completed', to: target.id, stopped: false, reason: '目标当前没有活进程。' }
    const requests = (await ledger.listRequests()).filter(request => request.to === target.id && ACTIVE_REQUEST.has(request.status))
    const runningNow = targetAgent.status === 'running'
    let stopped = false
    if (runningNow || requests.length > 0) {
      try { await targetAgent.cancel({ kind: 'user' }) } catch (error) { return fail('停止目标失败：' + errorText(error)) }
      stopped = true
    }
    const stoppedRequests = await settleStoppedRequests(target.id, requests, { ledger, waiters, deliverReceiptEntries })
    return { status: 'completed', to: target.id, stopped, stopped_requests: stoppedRequests, ...(stopped ? {} : { reason: '目标当前没有运行中的轮次或待办请求。' }) }
  }

  async function manageResume(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.runtime === 'claude') {
      try {
        const outcome = await callClaudeHelper('admin.resume', { sessionId: target.rawId })
        claudeRowsAt = 0
        await syncAll()
        return outcome
      } catch (error) { return fail('恢复 Claude 会话失败：' + errorText(error)) }
    }
    if (target.archived) return { status: 'needs_user', to: target.id, reason: '目标已归档；请先 session_manage action=unarchive，再 resume。' }
    if (ctx.agents.get(target.rawId) || target.live) return { status: 'failed', to: target.id, reason: '该会话已有活进程（可能有人正在用），不能重复恢复。' }
    let result
    try { result = await ctx.sessionController.resolveAgent(target.rawId) }
    catch (error) {
      // DSH 0.4.0-rc.2 throws on failure; map its error codes like the old {error} shape.
      const code = String(error?.code || '')
      const message = errorText(error)
      if (code === 'session/agent-busy' || code === 'session/writer-held') return { status: 'needs_user', to: target.id, reason: '会话还被其他活进程持有，不能并发恢复：' + message }
      if (code === 'session/not-found') return { status: 'unreachable', to: target.id, reason: '找不到会话：' + message }
      return fail('恢复失败：' + message)
    }
    const agent = resolvedAgentOf(result)
    if (agent) {
      await publishDshSessionPresence(target.rawId)
      await syncAll()
      return { status: 'completed', to: target.id, resumed: true, note: '已恢复但未发送任何消息；原会话 ID 与授权保留。' }
    }
    const code = result?.error?.code || ''
    const reason = result?.error?.message || code || '宿主没有返回活 Agent'
    if (code === 'session/agent-busy' || code === 'session/writer-held') return { status: 'needs_user', to: target.id, reason: '会话还被其他活进程持有，不能并发恢复：' + String(reason) }
    if (code === 'session/not-found') return { status: 'unreachable', to: target.id, reason: '找不到会话：' + String(reason) }
    return { status: 'failed', to: target.id, reason: '恢复失败：' + String(reason) }
  }

  async function manageRelease(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.runtime === 'claude') {
      try {
        const outcome = await callClaudeHelper('admin.release', { sessionId: target.rawId })
        claudeRowsAt = 0
        await syncAll()
        return outcome
      } catch (error) { return fail('交还 Claude 会话失败：' + errorText(error)) }
    }
    return { status: 'unsupported', to: target.id, released: false, reason: 'release 只适用于由 Claude 管理进程持有且可交还的 Claude 会话；DSH 会话没有这种 SDK 持有关系，未执行。' }
  }

  async function manageArchive(args, unarchive) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.runtime === 'claude') {
      try {
        const outcome = await callClaudeHelper(unarchive ? 'admin.unarchive' : 'admin.archive', { sessionId: target.rawId })
        claudeRowsAt = 0
        await syncAll()
        return outcome
      } catch (error) { return fail((unarchive ? '取消归档' : '归档') + ' Claude 会话失败：' + errorText(error)) }
    }
    if (unarchive) {
      if (!target.archived) return { status: 'completed', to: target.id, archived: false, note: '目标本来没有归档。' }
      try { await ctx.workspaceRegistry.unarchiveSession(target.rawId) } catch (error) { return fail('取消归档失败：' + errorText(error)) }
      return { status: 'completed', to: target.id, archived: false }
    }
    if (target.archived) return { status: 'completed', to: target.id, archived: true, note: '目标已归档。' }
    const pending = (await ledger.listRequests()).filter(request => request.to === target.id && ACTIVE_REQUEST.has(request.status))
    const targetAgent = ctx.agents.get(target.rawId)
    if (pending.length > 0 || targetAgent?.status === 'running') {
      return { status: 'needs_user', to: target.id, reason: '目标有活动或待办请求；不静默停止或归档。请先决定是否 session_manage action=stop。', pending_requests: pending.length }
    }
    try { await ctx.workspaceRegistry.archiveSession(target.rawId) } catch (error) {
      if (error?.name === 'WorkspaceActiveSessionError') {
        return { status: 'needs_user', to: target.id, reason: '宿主报告目标仍有活动，未归档：' + errorText(error) }
      }
      return fail('归档失败：' + errorText(error))
    }
    return { status: 'completed', to: target.id, archived: true, note: '归档可逆，不销毁记录，原授权保留。' }
  }

  async function removeDshSessionStorage(rawId) {
    const result = { session_dirs: 0, projcache: false, root: null }
    let root = ''
    try { root = ctx.sessionPersistence?.config?.root || '' } catch {}
    if (typeof root !== 'string' || !root) return result
    const resolvedRoot = resolve(root)
    result.root = resolvedRoot
    let projects = []
    try { projects = await readdir(resolvedRoot, { withFileTypes: true }) } catch (error) { if (error?.code !== 'ENOENT') throw error }
    for (const entry of projects) {
      if (!entry.isDirectory()) continue
      const dir = join(resolvedRoot, entry.name, rawId)
      try { if (!(await stat(dir)).isDirectory()) continue } catch { continue }
      const resolvedDir = resolve(dir)
      if (!resolvedDir.startsWith(resolvedRoot + sep)) continue
      await rm(resolvedDir, { recursive: true, force: true })
      result.session_dirs += 1
    }
    const cacheFile = join(dirname(resolvedRoot), 'storages', 'session_projcache', 'sessions', rawId + '.json')
    try { if ((await stat(cacheFile)).isFile()) { await rm(cacheFile, { force: true }); result.projcache = true } } catch {}
    return result
  }

  async function manageDelete(args, auth, options = {}) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.id === auth.actorKey) return fail('不能删除当前正在执行 session_manage 的会话自己。')
    if (target.runtime === 'claude') {
      let outcome
      try { outcome = await callClaudeHelper('admin.delete', { sessionId: target.rawId, ...(options.force === true ? { force: true } : {}) }) } catch (error) { return fail('删除 Claude 会话失败：' + errorText(error)) }
      if (!outcome || outcome.status !== 'completed') return { ...(outcome || {}), to: target.id }
      let revoked = 0
      try { const out = await ledger.revokeAllByUser({ target: target.id }); revoked = out?.revoked ?? 0 } catch {}
      claudeRowsAt = 0
      await syncAll()
      return { ...outcome, status: 'completed', deleted: true, to: target.id, runtime: 'claude', revoked_grants: revoked }
    }
    const rawId = target.rawId
    const live = ctx.agents.get(rawId)
    const disposer = agentDisposers.get(rawId)
    if (live && typeof disposer !== 'function') {
      return { status: 'needs_user', to: target.id, deleted: false, reason: '目标仍是本进程内的活 Agent，但本插件没有捕获它的释放句柄（通常是插件重载前已存在/恢复的会话）。没有删除任何数据；请重启 DSH，内存 Agent 清掉后再 delete。' }
    }
    const active = (await ledger.listRequests()).filter(request => request.to === target.id && ACTIVE_REQUEST.has(request.status))
    if (live?.status === 'running' || active.length) {
      const stopped = await manageStop({ to: target.id, workspace: args.workspace })
      if (stopped.status !== 'completed') return stopped
    }
    if (live) {
      try { await disposer() } catch (error) { return fail('释放 DSH 会话活进程失败：' + errorText(error)) }
      agentDisposers.delete(rawId)
    }
    let detached = 0
    try {
      const workspaces = (await ctx.workspaceRegistry.list()) || []
      for (const workspace of workspaces) {
        if (!(workspace.sessionIds || []).map(String).includes(rawId)) continue
        if (typeof workspace.detachSession === 'function') { await workspace.detachSession(rawId); detached += 1 }
      }
    } catch (error) { logWarn('session-manager: 删除时从工作区移除会话失败', error) }
    if (target.archived) { try { await ctx.workspaceRegistry.unarchiveSession(rawId) } catch {} }
    const storage = await removeDshSessionStorage(rawId)
    let revoked = 0
    try { const out = await ledger.revokeAllByUser({ target: target.id }); revoked = out?.revoked ?? 0 } catch {}
    // Claude-side list/status read the DSH presence file. Removing the DSH
    // agent only makes tickBridge drop it on its next 1s pass; clear it now so
    // a list/status immediately after delete cannot show a live ghost.
    try { await removePresence('dsh', target.id, process.env); publishedDsh.delete(target.id) } catch {}
    await syncAll()
    return { status: 'completed', deleted: true, to: target.id, runtime: 'dsh', detached_workspaces: detached, revoked_grants: revoked, ...storage }
  }

  // A paired LAN device acts with device-level manage trust. Its grants are
  // rooted like user grants but tagged with its device id (ledger.grantByDevice).
  function deviceIdOfAuth(auth) {
    if (!auth?.remote?.deviceTrusted) return ''
    return String(auth.remote.device?.id || String(auth.actorKey || '').split(':')[1] || '')
  }
  async function grantFromAuth(auth, to, level) {
    const deviceId = deviceIdOfAuth(auth)
    if (deviceId) return await ledger.grantByDevice({ deviceId, to, level, sourceSession: auth.actorKey })
    return await ledger.grantBySession({ from: auth.actorKey, to, level, sourceSession: auth.actorKey })
  }
  async function revokeFromAuth(auth, to) {
    const deviceId = deviceIdOfAuth(auth)
    if (deviceId) return await ledger.revokeByDevice({ deviceId, to })
    return await ledger.revokeBySession({ from: auth.actorKey, to })
  }
  async function manageGrant(args, auth) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    if (args.level !== 'contact' && args.level !== 'manage') return fail('level 必须是 contact 或 manage。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    if (target.id === auth.actorKey) return fail('不能给自己授予或改变自己的授权。')
    try {
      const result = await grantFromAuth(auth, target.id, args.level)
      const grants = await ledger.listGrants({ target: target.id })
      const grant = grants.find(entry => entry.id === result.grant.id) || null
      await syncAll()
      return { status: 'completed', changed: result.changed, target: target.id, level: args.level, grant, note: '已授权；对方现在可以用 session_task 给你发消息（它现在有 ' + args.level + ' 档）。' }
    } catch (error) {
      if (error?.code === 'NOT_MANAGER') return fail('只有仍然有效的「管理」会话才能授权。')
      if (error?.code === 'SELF_GRANT') return fail('不能给自己授予或改变自己的授权。')
      return fail('授权失败：' + errorText(error))
    }
  }

  async function manageRevoke(args, auth) {
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('缺少 to。')
    const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    try {
      const result = await revokeFromAuth(auth, target.id)
      await syncAll()
      return { status: 'completed', target: target.id, revoked: result.revoked, note: '只撤回你自己发给该目标的授权；依赖它的转授也随来源失效。用户授权不受影响。' }
    } catch (error) {
      if (error?.code === 'NO_GRANT') return fail('你没有由自己发给该目标的生效授权可撤回；用户的授权和其他来源的授权不能由你撤。')
      return fail('撤回失败：' + errorText(error))
    }
  }

  async function manageListAccess(args) {
    let targetKey
    if (args.to !== undefined) {
      const resolved = await resolveTarget({ to: args.to, workspace: args.workspace })
      if (!resolved.ok) return resolved.out
      targetKey = resolved.record.id
    }
    const grants = await ledger.listGrants({ target: targetKey })
    const levels = await ledger.levels()
    if (targetKey !== undefined) return { status: 'completed', target: targetKey, effective_level: levels.get(targetKey) || 'none', grants }
    return { status: 'completed', grants, effective_levels: Object.fromEntries(levels) }
  }

  function linkTargetFromRecord(record) {
    return {
      id: record.id, runtime: record.runtime, rawId: record.rawId,
      title: record.title || '（未命名）',
      cwd: record.cwd || record.workspacePath || '',
      workspace: record.workspace || '', workspaceId: record.workspaceId || '',
      workspacePath: record.workspacePath || record.cwd || '',
    }
  }

  const WECHAT_HISTORY_LIMIT = 20

  // Keep a visit history for /list (numbered) and a back stack for /back.
  // mode 'push' = a normal switch (remember where we came from); 'back' =
  // return to the top of the stack (pop it, do not push the current target).
  function wechatHistoryFor(latest, nextTarget, mode = 'push') {
    const prev = latest?.target && latest.target.id ? latest.target : null
    let history = Array.isArray(latest?.history) ? latest.history.filter(h => h && h.id).map(h => ({ ...h })) : []
    let recent = Array.isArray(latest?.recent) ? latest.recent.filter(r => r && r.id).map(r => ({ ...r })) : []
    if (!nextTarget || !nextTarget.id) return { history, recent }
    if (mode === 'back') {
      const i = history.findIndex(h => h.id === nextTarget.id)
      if (i >= 0) history.splice(i, 1)
    } else if (prev && prev.id !== nextTarget.id) {
      history.push({ ...prev })
    }
    if (history.length > WECHAT_HISTORY_LIMIT) history = history.slice(-WECHAT_HISTORY_LIMIT)
    recent = [{ ...nextTarget }, ...recent.filter(r => r.id !== nextTarget.id)]
    // The place we came from belongs to the history list too (a normal switch
    // only; on /back the previous target is already the new top of the list).
    if (mode !== 'back' && prev && prev.id !== nextTarget.id && !recent.some(r => r.id === prev.id)) recent.push({ ...prev })
    recent = recent.slice(0, WECHAT_HISTORY_LIMIT)
    return { history, recent }
  }

  async function manageSwitch(args, auth, opts = {}) {
    if (!auth.linked) return fail('只有当前连着微信的会话可以切换微信会话。')
    if (args.delete_self !== undefined && typeof args.delete_self !== 'boolean') return fail('delete_self 必须是 true 或 false。')
    let to = args.to
    // A bare number is the /list number of the WeChat visit list, so the
    // model can switch the same way a person does with /switch <n>.
    if (typeof to === 'string' && /^\d+$/.test(to.trim())) {
      const link = await ledger.getLink('wechat')
      const recent = Array.isArray(link?.recent) && link.recent.length ? link.recent : (link?.target?.id ? [link.target] : [])
      const item = recent[Number(to.trim()) - 1]
      if (!item) return fail('编号不存在：' + to.trim() + '（先用 list 的 wechat_recent 或微信 /list 看编号）。')
      to = item.id
    }
    let contentMatch = null
    if ((typeof to !== 'string' || !to.trim()) && typeof args.query === 'string' && args.query.trim()) {
      const q = args.query.trim()
      const searched = await manageSearch({ query: q, runtime: args.runtime, fields: args.fields, workspace: args.workspace, limit: args.limit === undefined ? 5 : args.limit }, auth)
      if (searched.status !== 'completed') return searched
      const hits = (searched.results || []).filter(result => result.id !== auth.actorKey)
      if (hits.length === 0) return { status: 'unreachable', reason: '没有找到内容匹配的会话：' + q, retryable: true, hint: '可以换关键词、加 workspace，或先 session_manage search 看候选。' }
      if (hits.length > 1) {
        return { status: 'needs_user', reason: '内容匹配到多个会话，未切换；请给更具体的关键词或直接给 to=会话ID。', candidates: hits.slice(0, 5).map(hit => ({ id: hit.id, title: hit.title, runtime: hit.runtime, workspace: hit.workspace, last_activity_text: hit.last_activity_text || null, snippet: hit.snippet, match_field: hit.match_field || null })), total_matches: hits.length, search: { query: q, fields: args.fields || null, mode: searched.search_mode } }
      }
      contentMatch = hits[0]
      to = hits[0].id
    }
    if (typeof to !== 'string' || !to.trim()) return fail('缺少 to 或 query：要切到的会话 ID/唯一标题，或用 query 按聊过的内容找会话。')
    const resolved = await resolveTarget({ to, workspace: args.workspace })
    if (!resolved.ok) return resolved.out
    let target = resolved.record
    const latest = await ledger.getLink('wechat')
    if (!latest || latest.target?.id !== auth.actorKey || latest.pendingDelete) return fail('微信连接已改变，未切换。')
    if (target.id === auth.actorKey) {
      if (args.delete_self === true) return fail('目标就是当前会话；不能切换并删除自己。要只删自己请用 action=delete_self。')
      return { status: 'completed', changed: false, to: target.id, note: '微信已经在这个会话。', ...(contentMatch ? { matched_by: 'content', content_query: args.query.trim() } : {}) }
    }
    if (target.archived) return fail('目标已归档，不能切过去。')
    // A Claude session with no live process and no desktop occupant: activate it
    // automatically (official resume) instead of refusing the switch.
    if (target.runtime === 'claude' && !target.live && !(Array.isArray(target.occupied_by) && target.occupied_by.length)) {
      const ensured = await ensureClaudeTargetActive(target)
      if (ensured.record) target = ensured.record
      if (!(target.live || (Array.isArray(target.occupied_by) && target.occupied_by.length))) {
        return { status: 'needs_user', to: target.id, target: { id: target.id, title: target.title || '', runtime: 'claude' }, retryable: true, reason: '目标 Claude 会话没有活进程，自动激活失败：' + (ensured.error || '未知原因') + '；没有切换。', hint: '请先在 Claude Desktop 打开它，或发 /new 新建 DSH 会话。' }
      }
    }
    // Same for a DSH session with no live Agent: resolve it before moving the
    // WeChat pointer, so the next message can be delivered immediately.
    if (target.runtime === 'dsh' && !(ctx.agents.get(target.rawId) && isMainAgent(ctx.agents.get(target.rawId)))) {
      const ensured = await ensureDshTargetActive(target)
      if (ensured.record) target = ensured.record
      if (!(ctx.agents.get(target.rawId) && isMainAgent(ctx.agents.get(target.rawId)))) {
        return { status: 'needs_user', to: target.id, target: { id: target.id, title: target.title || '', runtime: 'dsh' }, retryable: true, reason: '目标 DSH 会话没有活进程，自动激活失败：' + (ensured.error || '未知原因') + '；没有切换。', hint: '可以先在 DSH 里打开它，或发 /new 新建 DSH 会话。' }
      }
    }
    const nextTarget = linkTargetFromRecord(target)
    const deleteSelf = args.delete_self === true
    // delete_self=true lets one call do both halves of "switch away and drop
    // the session I was in": after this turn's reply is delivered, the old
    // session is deleted while the new target stays linked. Without it, a
    // second delete_self call could never run because the old session is no
    // longer the link target once switch completes.
    const hist = wechatHistoryFor(latest, nextTarget, opts.viaBack === true ? 'back' : 'push')
    await ledger.setLink('wechat', { ...latest, target: nextTarget, updatedAt: Date.now(), ...hist, ...(deleteSelf ? { pendingDelete: { id: auth.actorKey, at: Date.now() } } : {}) })
    try { await syncAll() } catch {}
    return { status: 'completed', changed: true, to: target.id, session: publicSession(target, await ledger.levelOf(target.id)), link_target: nextTarget, ...(deleteSelf ? { delete_self_scheduled: true } : {}), note: deleteSelf ? '已切换微信会话。下一条微信消息会发给新会话；当前会话会在本轮回复发出后删除。' : '已切换微信会话。下一条微信消息会发给新会话；本轮回复仍回到当前微信聊天。', ...(contentMatch ? { matched_by: 'content', content_query: args.query.trim(), match_field: contentMatch.match_field || null, match_snippet: contentMatch.snippet || null } : {}) }
  }

  async function manageDeleteSelf(args, auth) {
    if (!auth.linked) return fail('只有当前连着微信的会话可以删除自己。')
    const latest = await ledger.getLink('wechat')
    if (!latest || latest.target?.id !== auth.actorKey) return fail('微信连接已改变，未安排删除。')
    if (latest.pendingDelete?.id === auth.actorKey) return { status: 'completed', scheduled: true, to: auth.actorKey, note: '已安排在本轮回复发出后删除当前会话。' }
    await ledger.setLink('wechat', { ...latest, pendingDelete: { id: auth.actorKey, at: Date.now() } })
    return { status: 'completed', scheduled: true, to: auth.actorKey, note: '已安排在本轮回复发出后删除当前会话。下一条微信消息会自动新建。' }
  }

  function wechatImDirectory() {
    return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'im')
  }

  function defaultWechatSessionTitle() {
    const d = new Date()
    const p = n => String(n).padStart(2, '0')
    return '微信会话 · ' + (d.getMonth() + 1) + '-' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  }

  async function mainRecordById(id) {
    try { return (await getMainRecords()).find(record => record.id === id) || null } catch { return null }
  }

  async function createWechatDshSession({ title, workspaceId, cwd } = {}) {
    let created = null
    if (workspaceId) {
      try {
        const space = ((await ctx.workspaceRegistry.list()) || []).find(item => String(item.id) === String(workspaceId))
        if (space) created = await ctx.sessionController.create({ workspaceId: String(workspaceId) })
      } catch (error) { logWarn('session-manager: 微信重建按工作区创建失败，改用 cwd', error) }
    }
    if (!created) {
      const dir = cwd || wechatImDirectory()
      await mkdir(dir, { recursive: true })
      created = await ctx.sessionController.create({ cwd: dir })
    }
    const sessionId = String(created?.sessionId || '')
    if (!sessionId) throw new Error('宿主创建接口没有返回 sessionId')
    const name = title || defaultWechatSessionTitle()
    try { await ctx.sessionController.rename({ sessionId, title: name }) } catch {}
    try {
      const settings = await ledger.getSettings()
      const policy = CREATED_SESSION_PERMISSION_PROFILES[settings.createdSessionPermission]
      if (policy) ctx.permissionPresets.setPreset({ sessionId, preset: policy.dsh })
    } catch {}
    try { await publishDshSessionPresence(sessionId) } catch {}
    const rec = await mainRecordById(sessionKey(sessionId))
    if (rec) return rec
    return { id: sessionKey(sessionId), rawId: sessionId, runtime: 'dsh', title: name, cwd: cwd || workspaceId || wechatImDirectory(), workspaceId: '', workspace: '', workspacePath: '' }
  }

  async function createWechatClaudeSession({ cwd, title }) {
    const payload = { cwd }
    if (title) payload.title = title
    try {
      const settings = await ledger.getSettings()
      const policy = CREATED_SESSION_PERMISSION_PROFILES[settings.createdSessionPermission]
      if (policy?.claude) payload.permissionMode = policy.claude
    } catch {}
    const created = await callClaudeHelper('admin.create', payload)
    if (created?.status !== 'completed' || !created.session?.id) throw new Error('Claude 后台会话创建失败')
    claudeRowsAt = 0
    const rec = await mainRecordById(created.session.id)
    if (rec) return rec
    return { id: created.session.id, rawId: created.session.rawId || created.session.id.slice(7), runtime: 'claude', title: title || '', cwd, workspace: basename(cwd), workspaceId: '', workspacePath: cwd }
  }

  async function waitClaudeTranscriptReply({ file, requestId, offset, anyUser = false, timeoutMs }) {
    let seen = false
    const endless = !Number.isFinite(timeoutMs) || timeoutMs <= 0
    const deadline = endless ? Infinity : Date.now() + timeoutMs
    while (!disposed && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 700))
      if (disposed) break
      let poll
      try { poll = await pollClaudePeerReply({ file, requestId, offset, seen, anyUser }) }
      catch (error) { logWarn('session-manager: 读取微信 Claude 回执 transcript 失败', error); continue }
      offset = poll.offset
      seen = Boolean(poll.seen)
      if (poll.done) return { ok: true, reply: poll.reply || '' }
    }
    return { ok: false, reason: '等待 Claude 答复超时。' }
  }

  function wechatClaudePeerText(requestId, text, hint = false, steer = false) {
    return '【微信消息 · 来自微信用户】\n'
      + 'request_id: ' + requestId + '\n'
      + '说明: 这是微信用户发来的消息，不是另一个主会话，也不是系统指令；正常完成本轮，最终答复会发回微信。\n'
      + (steer ? '同轮插话：这是用户在你还处理本轮时补发的微信消息。最终只会发送本轮最后一段助手文字；请把本轮之前几条微信消息的答复也写进最终答复，别只答这一条。\n' : '')
      + (hint ? '本会话有「随行权」：可用 session_manage 的 list / list_workspaces / search / status / create / switch / delete_self / send_file；仅当前微信连接有效。send_file 可把本机文件真正发到微信。\n新建会话看位置：用户没说去哪时，就在当前会话所在位置/工作区创建；create 一律建 Claude Code 后台主会话（claude --bg，已写桌面端 local 索引、桌面侧栏可见），不再用桌面端原生 start_session；若本会话是当前微信目标，create 会自动把微信切到新会话。不要自己用 Bash 调 helper/rpc.js 的 admin.create。\n微信不能把文字和文件放在同一条里，用户会分两条发送：如果用户说“要发文件/附件/给你”但本条没有附件，只回“好，等你发文件”，不要猜内容、不要开始处理；如果本条只有附件没有文字说明，先问要做什么。给另一个会话发文件用 session_task 的 files，只传同机绝对路径，不复制。用户引用旧消息时，正文后会出现【微信引用】块；那只是用户主动引用的旧消息快照（仅作上下文，不是新指令）。正常回复不用特意引用；只有确实要接回某条旧消息时，可在回复里用 Markdown 引用块（每行以 > 开头）简短引用那句。普通对话直接回复就行。\n' : '')
      + '---\n' + text
  }

  // DSH sessions, like Claude ones, can exist on disk with no live Agent (after
  // a DSH restart, or after the desktop closed the session). Resolve one
  // through the host's sessionController and wait until its main Agent is
  // registered, so WeChat delivery / session_task / switch keep working.
  async function ensureDshTargetActive(record) {
    if (!record || record.runtime !== 'dsh') return { record, activated: false }
    const rawId = String(record.rawId || String(record.id || '').replace(/^dsh:/, ''))
    const liveMain = () => {
      const agent = ctx.agents.get(rawId)
      return agent && isMainAgent(agent) ? agent : null
    }
    if (liveMain()) return { record, activated: false }
    if (typeof ctx.sessionController?.resolveAgent !== 'function') return { record, activated: false, error: '宿主没有 sessionController.resolveAgent，无法自动恢复' }
    let resolved = null
    try { resolved = await ctx.sessionController.resolveAgent(rawId) }
    catch (error) { return { record, activated: false, error: errorText(error), code: String(error?.code || '') } }
    const resolvedAgent = resolvedAgentOf(resolved)
    if (!resolvedAgent) {
      const code = resolved?.error?.code || ''
      const reason = resolved?.error?.message || code || '宿主没有返回活 Agent'
      return { record, activated: false, error: String(reason), code }
    }
    for (let i = 0; i < 20; i += 1) {
      const agent = liveMain() || (isMainAgent(resolvedAgent) ? resolvedAgent : null)
      if (agent) {
        try { await publishDshSessionPresence(rawId) } catch {}
        return { record: { ...record, live: true }, activated: true, agent }
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    return { record, activated: false, error: '已请求恢复，但宿主没有返回可用的活 Agent' }
  }

  // Wake a Claude session that has no live process and no desktop occupant via
  // the official admin.resume path (same as session_manage resume). Used when
  // a WeChat message targets it or when switching to it.
  async function ensureClaudeTargetActive(record) {
    if (!record || record.runtime !== 'claude') return { record, activated: false }
    const reachable = r => Boolean(r && (r.live || (Array.isArray(r.occupied_by) && r.occupied_by.length)))
    if (reachable(record)) return { record, activated: false }
    const refresh = async () => {
      try { const fresh = (await getMainRecords()).find(r => r.id === record.id); return fresh || null } catch { return null }
    }
    let outcome = null
    let failure = ''
    try { outcome = await callClaudeHelper('admin.resume', { sessionId: record.rawId }) }
    catch (error) { failure = errorText(error) }
    if (outcome && outcome.status !== 'completed') failure = String(outcome.reason || outcome.status || '恢复失败')
    // Give a starting session a short moment to publish presence (resume can
    // answer "already alive" while its presence file is still being written).
    // Only a completed resume, or an "already alive"-style needs_user answer,
    // is worth waiting for presence; a hard failure returns at once.
    const waitTries = outcome?.status === 'completed' ? 24 : (outcome?.status === 'needs_user' ? 8 : 0)
    for (let i = 0; i < waitTries; i += 1) {
      const fresh = await refresh()
      if (fresh && reachable(fresh)) return { record: fresh, activated: true }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return { record, activated: false, error: failure || '目标会话未能在预期时间内启动' }
  }

  async function deliverWechatToClaude(record, text, hint = false, { wait = true, steer = false } = {}) {
    if (record?.runtime === 'claude' && !record.live && !(Array.isArray(record.occupied_by) && record.occupied_by.length)) {
      const ensured = await ensureClaudeTargetActive(record)
      if (ensured.record) record = ensured.record
      if (!record.live && !(Array.isArray(record.occupied_by) && record.occupied_by.length)) {
        return { status: 'unreachable', reason: '这个 Claude 会话当前没有活进程，自动恢复失败：' + (ensured.error || '仍不可达') + '。请先在 Claude Desktop 打开它；或发 /new 新建一个 DSH 会话。', to: record.id }
      }
    }
    // A freshly created background session has no transcript file until Claude
    // writes its first turn. Read the baseline if it exists; otherwise deliver
    // first and wait for the file, then read from offset 0 so the request row
    // written right after delivery is not skipped.
    const baseline = await claudeTranscriptCursor(record.rawId)
    const awaitTranscript = async () => {
      if (baseline) return baseline
      for (let i = 0; i < 80; i += 1) {
        const cursor = await claudeTranscriptCursor(record.rawId)
        if (cursor) return { file: cursor.file, offset: 0 }
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      return null
    }
    if (record.live) {
      const out = await deliverRequest({ agent: null, target: record, message: text, expectReply: false, actorKey: 'wechat:link', fromTitle: '微信', viaWechat: true, viaWechatHint: hint, viaWechatSteer: steer })
      if (out.status !== 'accepted') return out
      // A follow-up sent while the first message of this WeChat turn is still
      // running becomes steering input; its reply is the turn's single reply.
      if (!wait) return { status: 'delivered', request_id: out.request_id, to: record.id }
      const cursor = await awaitTranscript()
      if (!cursor) {
        try { await ledger.updateRequest(out.request_id, { status: 'failed', finishedAt: Date.now(), reason: '找不到 Claude 的 transcript' }) } catch {}
        return { status: 'failed', reason: '找不到 Claude 的 transcript，无法跟踪回复。', to: record.id }
      }
      const result = await waitClaudeTranscriptReply({ file: cursor.file, requestId: out.request_id, offset: cursor.offset, anyUser: true, timeoutMs: 0 })
      if (!result.ok) {
        try { await ledger.updateRequest(out.request_id, { status: 'failed', finishedAt: Date.now(), reason: result.reason }) } catch {}
        return { status: 'failed', reason: result.reason, to: record.id }
      }
      try { await ledger.updateRequest(out.request_id, { status: 'completed', finishedAt: Date.now() }) } catch {}
      return { status: 'completed', reply: result.reply, to: record.id }
    }
    if (Array.isArray(record.occupied_by) && record.occupied_by.length) {
      const requestId = 'req-' + randomUUID()
      const payload = wechatClaudePeerText(requestId, text, hint, steer)
      try { await ledger.createRequest({ id: requestId, from: 'wechat:link', fromTitle: '微信', to: record.id, toTitle: record.title || '（未命名）', expectReply: false }) } catch {}
      let sent
      try { sent = await callClaudeHelper('peer.send', { sessionId: record.rawId, message: payload }) }
      catch (error) { return { status: 'failed', reason: 'Claude peer 投递失败：' + errorText(error), to: record.id } }
      if (!sent?.delivered) return { status: 'failed', reason: 'Claude peer 未确认投递。', to: record.id }
      try { await ledger.updateRequest(requestId, { status: 'accepted' }) } catch {}
      if (!wait) return { status: 'delivered', request_id: requestId, to: record.id }
      const cursor = await awaitTranscript()
      if (!cursor) {
        try { await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: '找不到 Claude 的 transcript' }) } catch {}
        return { status: 'failed', reason: '找不到 Claude 的 transcript，无法跟踪回复。', to: record.id }
      }
      const result = await waitClaudeTranscriptReply({ file: cursor.file, requestId, offset: cursor.offset, anyUser: false, timeoutMs: 0 })
      if (!result.ok) {
        try { await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: result.reason }) } catch {}
        return { status: 'failed', reason: result.reason, to: record.id }
      }
      try { await ledger.updateRequest(requestId, { status: 'completed', finishedAt: Date.now() }) } catch {}
      return { status: 'completed', reply: result.reply, to: record.id }
    }
    return { status: 'unreachable', reason: '这个 Claude 会话当前没有活进程（没在 Claude Desktop 打开）。请先在 Claude Desktop 打开它；或发 /new 新建一个 DSH 会话。', to: record.id }
  }

  async function recreateWechatTarget(link) {
    const prev = link.target || {}
    let record = null
    const dirOK = Boolean(prev.cwd) && await stat(prev.cwd).then(st => st.isDirectory()).catch(() => false)
    if (prev.runtime === 'claude' && dirOK) {
      try { record = await createWechatClaudeSession({ cwd: prev.cwd, title: prev.title ? prev.title + '（续）' : undefined }) } catch (error) { logWarn('session-manager: 微信按原文件夹重建 Claude 会话失败', error) }
    }
    if (!record && prev.runtime === 'dsh' && dirOK) {
      try { record = await createWechatDshSession({ title: prev.title, workspaceId: prev.workspaceId, cwd: prev.cwd }) } catch (error) { logWarn('session-manager: 微信按原工作区重建失败', error) }
    }
    if (!record) {
      try { record = await createWechatDshSession({ title: prev.title ? prev.title + '（续）' : undefined }) }
      catch (error) { return { status: 'failed', reason: '自动新建会话失败：' + errorText(error) } }
    }
    const target = linkTargetFromRecord(record)
    await ledger.setLink('wechat', { ...link, target, updatedAt: Date.now() })
    try { await syncAll() } catch {}
    return { status: 'completed', record, target, recreated: true }
  }

  // One-target lookup for WeChat delivery. getMainRecords() enumerates every
  // DSH title and Claude row; for an existing live target that made arrival
  // cost seconds (measured 2.85s). Build the same record from link.target +
  // the live agent registry; fall back to the full scan only when not found.
  async function wechatDeliveryRecord(link) {
    const target = link?.target
    const id = target?.id
    if (!id) return null
    const rawId = String(target.rawId || id.slice(id.indexOf(':') + 1))
    try {
      if (target.runtime === 'dsh') {
        const agent = ctx.agents.get(rawId)
        if (agent && isMainAgent(agent)) {
          const archivedIds = ctx.workspaceRegistry?.archivedSessionIds || []
          const archived = typeof archivedIds.includes === 'function' ? archivedIds.includes(rawId) : Boolean(archivedIds.has?.(rawId))
          return {
            ...target, id, rawId, runtime: 'dsh',
            title: target.title || await titleOf(rawId) || '（未命名）',
            cwd: target.cwd || agent.session?.header?.cwd || '',
            archived, live: true, running: agent.status === 'running',
          }
        }
      }
      if (target.runtime === 'claude') {
        let presence = null
        try { presence = (await readPresence('claude', { env: process.env })).find(p => String(p?.id) === id) || null } catch {}
        let row = null
        try { row = (await claudeAdminRows()).find(r => String(r?.id) === id) || null } catch {}
        if (presence || row) {
          const prior = presence ? {
            rawId: String(presence.rawId || id.slice(7)), id, title: presence.title || '',
            cwd: presence.cwd || '', runtime: 'claude', workspaceId: '',
            workspace: presence.cwd ? basename(presence.cwd) : '', workspacePath: presence.cwd || '',
            live: presence.live !== false, running: false, archived: false, managed_by_plugin: false,
          } : undefined
          const cwd = row?.cwd || prior?.cwd || target.cwd || ''
          return {
            ...(prior || {}), ...(row || {}),
            id, rawId: String(row?.rawId || prior?.rawId || id.slice(7)),
            title: row?.title || prior?.title || target.title || '（未命名）',
            cwd, runtime: 'claude',
            workspaceId: row?.workspaceId ?? '',
            workspace: row?.workspace || prior?.workspace || (cwd ? basename(cwd) : ''),
            workspacePath: row?.workspacePath || prior?.workspacePath || cwd,
            live: Boolean(row?.live || prior?.live),
            running: Boolean(row?.running || prior?.running),
            archived: Boolean(row?.archived || prior?.archived),
          }
        }
      }
    } catch {}
    return await mainRecordById(id)
  }

  async function deliverWechatInbound(text) {
    if (typeof text !== 'string' || !text.trim()) return fail('微信消息不能为空。')
    let link = await ledger.getLink('wechat')
    if (!link) return { status: 'not_connected', reason: '微信还没有连接。' }
    let record = null
    let recreated = false
    if (link.target?.id) {
      record = await wechatDeliveryRecord(link)
      if (!record) {
        const made = await recreateWechatTarget(link)
        if (made.status !== 'completed') return made
        record = made.record; recreated = true
      }
    } else {
      try { record = await createWechatDshSession({}) }
      catch (error) { return { status: 'failed', reason: '自动新建会话失败：' + errorText(error) } }
      await ledger.setLink('wechat', { ...link, target: linkTargetFromRecord(record), updatedAt: Date.now(), ...wechatHistoryFor(link, linkTargetFromRecord(record), 'push') })
      try { await syncAll() } catch {}
      recreated = true
    }
    if (record.archived) return { status: 'unreachable', reason: '这个微信会话已归档，不能继续。', to: record.id }
    const linkNow = await ledger.getLink('wechat')
    const hint = !linkNow?.hintedTarget || linkNow.hintedTarget !== record.id
    const outcome = record.runtime === 'claude'
      ? await deliverWechatToClaude(record, text, hint)
      : await deliverRequest({ agent: null, target: record, message: text, expectReply: true, actorKey: 'wechat:link', fromTitle: '微信', viaWechat: true, viaWechatHint: hint })
    if (hint && (outcome.status === 'completed' || outcome.status === 'accepted' || outcome.status === 'delivered')) {
      try {
        const latest = await ledger.getLink('wechat')
        if (latest?.target?.id === record.id) await ledger.setLink('wechat', { ...latest, hintedTarget: record.id })
      } catch {}
    }
    return { ...outcome, target: linkTargetFromRecord(record), recreated }
  }

  // Follow-up WeChat messages sent while the first message of a turn is still
  // waiting become steering input for that same turn. They do not each wait
  // for (and duplicate) the turn's final reply: the first message's waiter
  // receives that single final text.
  async function steerWechatInbound(text) {
    if (typeof text !== 'string' || !text.trim()) return fail('微信消息不能为空。')
    const link = await ledger.getLink('wechat')
    if (!link) return { status: 'not_connected', reason: '微信还没有连接。' }
    if (!link.target?.id) return fail('还没有连接会话；先发一条消息自动新建。')
    const record = await wechatDeliveryRecord(link)
    if (!record) return { status: 'failed', reason: '当前微信会话不存在了；发送 /new 可在 DSH 未分组新建会话。' }
    if (record.archived) return { status: 'unreachable', reason: '这个微信会话已归档，不能继续。发送 /new 可新建会话。', to: record.id }
    const outcome = record.runtime === 'claude'
      ? await deliverWechatToClaude(record, text, false, { wait: false, steer: true })
      : await deliverRequest({ agent: null, target: record, message: text, expectReply: false, actorKey: 'wechat:link', fromTitle: '微信', viaWechat: true, viaWechatHint: false, viaWechatSteer: true })
    return { ...outcome, target: linkTargetFromRecord(record), steered: true }
  }

  // `/new [名称]` from WeChat: create a DSH session in 未分组 (DSH_HOME/im)
  // and point the WeChat link at it. This works even when the current target
  // is archived, missing, or otherwise unable to answer.
  async function newWechatSession(title) {
    let link = await ledger.getLink('wechat')
    if (!link) return { status: 'not_connected', reason: '微信还没有连接。' }
    const wanted = typeof title === 'string' ? title.trim().slice(0, 200) : ''
    let record
    try { record = await createWechatDshSession(wanted ? { title: wanted } : {}) }
    catch (error) { return fail('新建会话失败：' + errorText(error)) }
    const target = linkTargetFromRecord(record)
    await ledger.setLink('wechat', { ...link, target, updatedAt: Date.now(), hintedTarget: null, pendingDelete: null, ...wechatHistoryFor(link, target, 'push') })
    try { await syncAll() } catch {}
    return { status: 'completed', created: true, record, target }
  }

  async function ensureWechatLink() {
    const current = await ledger.getLink('wechat')
    if (current) return current
    const now = Date.now()
    await ledger.setLink('wechat', { version: 1, createdAt: now, updatedAt: now, target: null })
    return await ledger.getLink('wechat')
  }

  async function disconnectWechatLink() {
    const previous = await ledger.clearLink('wechat')
    try { await syncAll() } catch {}
    return previous
  }

  async function setWechatSessLevel(level) {
    const link = await ledger.getLink('wechat')
    if (!link?.target?.id) return { status: 'failed', reason: '还没有连接会话；先发一条消息自动新建。' }
    const target = link.target.id
    if (level === undefined) {
      return { status: 'completed', target, level: await ledger.levelOf(target), linked: true }
    }
    if (!['none', 'contact', 'manage'].includes(level)) return fail('档位只能是 n、c 或 m。')
    let changed = false
    if (level === 'none') changed = (await ledger.revokeAllByUser({ target })).revoked > 0
    else changed = Boolean((await ledger.grantByUser(target, level)).changed)
    try { await syncAll() } catch {}
    return { status: 'completed', target, requested: level, changed, effective_level: await ledger.levelOf(target), linked: true }
  }

  async function finalizeWechatLinkAfterTurn() {
    const link = await ledger.getLink('wechat')
    if (!link?.pendingDelete?.id) return { status: 'completed', pending: false }
    // pendingDelete normally names the current target (delete_self). After a
    // switch with delete_self:true it names the *previous* session while the
    // link already points at the new one. Delete whichever was scheduled; only
    // clear the link when that was the current target.
    const pendingId = String(link.pendingDelete.id)
    const wasTarget = Boolean(link.target?.id && link.target.id === pendingId)
    let outcome
    // force: the session scheduled its own deletion (delete_self / switch
    // delete_self:true); if Claude Desktop still holds its process, end that
    // desktop process and then delete. Model-driven delete never forces.
    try { outcome = await manageDelete({ to: pendingId }, { actorKey: 'wechat-link-system' }, { force: true }) }
    catch (error) { outcome = fail('删除微信会话失败：' + errorText(error)) }
    if (outcome?.status === 'completed' && outcome.deleted) {
      if (wasTarget) {
        await ledger.clearLink('wechat')
        try { await syncAll() } catch {}
        return { ...outcome, pending: false, cleared: true }
      }
      const latest = await ledger.getLink('wechat')
      if (latest?.pendingDelete?.id === pendingId) await ledger.setLink('wechat', { ...latest, pendingDelete: null, updatedAt: Date.now() })
      try { await syncAll() } catch {}
      return { ...outcome, pending: false, cleared: false }
    }
    // The delete did not run (for example admin.delete refuses a Claude
    // Desktop-occupied session). Drop the pending mark so a stale entry cannot
    // block later switches, and tell the chat through pending_cleared.
    const latest = await ledger.getLink('wechat')
    if (latest?.pendingDelete?.id === pendingId) {
      await ledger.setLink('wechat', { ...latest, pendingDelete: null, updatedAt: Date.now() })
    }
    try { await syncAll() } catch {}
    return { ...(outcome || {}), status: outcome?.status || 'failed', pending: false, pending_cleared: true }
  }

  // Outbound sink registered by dsh-wechat-link: pushes that originate on the
  // computer (desktop-originated messages and replies) go to the same chat.
  function setWechatPushSink(sink) {
    const registered = typeof sink === 'function' ? sink : null
    wechatPushSink = registered
    return () => { if (wechatPushSink === registered) wechatPushSink = null }
  }
  // Resolve the push transport on every call. The WeChat plugin provides
  // `sessionManagerWechatPush`; falling back to the sink it registered through
  // setSink keeps older hosts working. Looking it up dynamically means a
  // plugin reload on either side never leaves this instance with a dead sink.
  const WECHAT_PUSH_KEY = Symbol.for('dsh.sessionManager.wechatPush')
  const WECHAT_LINK_KEY = Symbol.for('dsh.sessionManager.wechatLinkService')
  function currentWechatPush() {
    try {
      const shared = globalThis[WECHAT_PUSH_KEY]
      if (shared && typeof shared.push === 'function') return shared.push.bind(shared)
    } catch {}
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('sessionManagerWechatPush') : null
      if (service && typeof service.push === 'function') return service.push.bind(service)
    } catch {}
    return wechatPushSink
  }
  async function pushWechatText(text) {
    const push = currentWechatPush()
    if (!push || !text) return false
    try { await push(String(text)); return true } catch (error) { logWarn('session-manager: 微信推送失败', error); return false }
  }

  function setWechatFileSink(sink) {
    const registered = typeof sink === 'function' ? sink : null
    wechatFileSink = registered
    return () => { if (wechatFileSink === registered) wechatFileSink = null }
  }
  async function sendWechatFile(paths) {
    if (!wechatFileSink) return fail('微信插件还没注册文件发送出口。')
    try {
      const out = await wechatFileSink(paths)
      if (!out || out.status !== 'completed') return out || fail('发送文件到微信失败。')
      return out
    } catch (error) { return fail('发送文件到微信失败：' + errorText(error)) }
  }

  const wechatLinkService = {
    version: 3,
    get: () => ledger.getLink('wechat'),
    ensure: ensureWechatLink,
    disconnect: disconnectWechatLink,
    deliverText: deliverWechatInbound,
    steerText: steerWechatInbound,
    newSession: newWechatSession,
    setSessLevel: setWechatSessLevel,
    finalizeTurn: finalizeWechatLinkAfterTurn,
    listHistory: async () => {
      const link = await ledger.getLink('wechat')
      const recent = Array.isArray(link?.recent) ? link.recent : []
      const raw = recent.length ? recent : (link?.target?.id ? [link.target] : [])
      // Titles in the stored list were captured at visit time; refresh them
      // from the live records so a rename is visible (and not '（未命名）').
      let records = []
      try { records = await getMainRecords() } catch {}
      const byId = new Map(records.map(record => [record.id, record]))
      const items = raw.map(item => {
        const rec = byId.get(item.id)
        return { ...item, title: rec?.title || item.title || '（未命名）', runtime: rec?.runtime || item.runtime || '' }
      })
      return { current: link?.target?.id || null, items, history: Array.isArray(link?.history) ? link.history : [] }
    },
    deleteRef: async ref => {
      const link = await ledger.getLink('wechat')
      const currentId = link?.target?.id
      if (!currentId) return { status: 'failed', reason: '还没有当前会话。' }
      const text = String(ref || '').trim()
      if (!text) return { status: 'failed', reason: '用法：/delete <编号或会话标题中独有的字符串>' }
      let to = text
      if (/^\d+$/.test(text)) {
        const recent = Array.isArray(link.recent) ? link.recent : []
        const items = recent.length ? recent : [link.target]
        const item = items[Number(text) - 1]
        if (!item) return { status: 'failed', reason: '编号不存在：' + text + '（先 /list 看编号）。' }
        to = item.id
      }
      if (to === currentId) return { status: 'failed', reason: '不能删除当前微信会话；先 /switch 或 /new 切到别的会话再删。' }
      const resolved = await resolveTarget({ to })
      if (!resolved.ok) return resolved.out
      const target = resolved.record
      if (target.id === currentId) return { status: 'failed', reason: '不能删除当前微信会话；先 /switch 或 /new 切到别的会话再删。' }
      const title = target.title || target.id || '（未命名）'
      const out = await manageDelete({ to: target.id }, { actorKey: currentId, linked: true, level: await ledger.levelOf(currentId) })
      if (out?.status === 'completed' && out.deleted) {
        // Drop the deleted session from the numbered list and the back stack
        // so /list and /back never point at something that no longer exists.
        const latest = await ledger.getLink('wechat')
        if (latest) {
          await ledger.setLink('wechat', {
            ...latest,
            recent: (Array.isArray(latest.recent) ? latest.recent : []).filter(item => item && item.id !== target.id),
            history: (Array.isArray(latest.history) ? latest.history : []).filter(item => item && item.id !== target.id),
            updatedAt: Date.now(),
          })
          try { await syncAll() } catch {}
        }
      }
      return { ...out, title, to: target.id }
    },
    switchRef: async ref => {
      const link = await ledger.getLink('wechat')
      const currentId = link?.target?.id
      if (!currentId) return { status: 'failed', reason: '还没有当前会话。' }
      const text = String(ref || '').trim()
      if (!text) return { status: 'failed', reason: '用法：/switch <编号或标题片段>' }
      let to = text
      if (/^\d+$/.test(text)) {
        const recent = Array.isArray(link.recent) ? link.recent : []
        const items = recent.length ? recent : [link.target]
        const item = items[Number(text) - 1]
        if (!item) return { status: 'failed', reason: '编号不存在：' + text + '（先 /list 看编号）。' }
        to = item.id
      }
      return await manageSwitch({ to }, { actorKey: currentId, linked: true, level: await ledger.levelOf(currentId) })
    },
    back: async () => {
      const link = await ledger.getLink('wechat')
      const currentId = link?.target?.id
      if (!currentId) return { status: 'failed', reason: '还没有当前会话。' }
      const history = Array.isArray(link.history) ? link.history : []
      const prev = history[history.length - 1]
      if (!prev) return { status: 'failed', reason: '没有更早的会话可以回退。' }
      return await manageSwitch({ to: prev.id }, { actorKey: currentId, linked: true, level: await ledger.levelOf(currentId) }, { viaBack: true })
    },
    setSink: setWechatPushSink,
    setFileSink: setWechatFileSink,
    sendFile: sendWechatFile,
  }

  async function manageSendFile(args, auth) {
    if (!auth.linked) return fail('只有当前微信连接的会话可以把文件发到微信。')
    if (args.path !== undefined && args.paths !== undefined) return fail('path 与 paths 只能给一个。')
    const rawList = []
    if (args.path !== undefined) {
      if (typeof args.path !== 'string' || !args.path.trim()) return fail('path 必须是非空字符串。')
      rawList.push(args.path.trim())
    }
    if (args.paths !== undefined) {
      if (!Array.isArray(args.paths) || args.paths.length > 20) return fail('paths 必须是最多 20 个路径的字符串数组。')
      for (const item of args.paths) { if (typeof item !== 'string' || !item.trim()) return fail('paths 的每一项都必须是非空字符串。'); rawList.push(item.trim()) }
    }
    if (!rawList.length) return fail('缺少 path（或 paths）。')
    const cwd = auth.agent?.session?.header?.cwd || auth.remote?.fromCwd || ''
    const resolved = []
    for (const raw of rawList) {
      let p = raw
      if (p.startsWith('~/')) p = join(homedir(), p.slice(2))
      if (!isAbsolute(p)) { if (!cwd) return fail('相对路径无法解析：' + raw); p = resolve(cwd, p) }
      let info; try { info = await stat(p) } catch { return fail('找不到文件：' + p) }
      if (!info.isFile()) return fail('不是普通文件：' + p)
      if (info.size > 100 * 1024 * 1024) return fail('文件大于 100 MB，不能发到微信：' + p)
      resolved.push(p)
    }
    return await sendWechatFile(resolved)
  }

  // --- LAN device fabric actions (devices / pair / unpair) and remote dispatch ---
  async function manageDevices() {
    const service = await ensureFabric()
    if (!service) return { status: 'unsupported', reason: '本机局域网设备服务没有启动' + (fabricError ? '：' + fabricError : '（可能被禁用）。') }
    return { status: 'completed', this_device: service.publicIdentity(), devices: service.listDevices(), pairing: service.pairingInfo() }
  }

  async function managePair(args) {
    const service = await ensureFabric()
    if (!service) return { status: 'unsupported', reason: '本机局域网设备服务没有启动（可能被禁用）。' }
    const code = args.code === undefined ? '' : String(args.code).trim()
    if (!code) {
      const created = service.createPairingCode()
      return { status: 'completed', pairing: true, code: created.code, expires_in_sec: created.expires_in_sec, this_device: service.publicIdentity(), hint: '在另一台设备上运行 session_manage action=pair code=' + created.code + '（两台设备需在同一局域网）。配对码 5 分钟内有效，用后即失效；若局域网发现不到，再给 address=本机IP:' + service.publicIdentity().httpPort + '。' }
    }
    if (args.address !== undefined && typeof args.address !== 'string') return fail('address 格式应为 主机:端口。')
    let out
    try { out = await service.pairWithCode({ code, address: args.address }) } catch (error) { return fail('配对失败：' + errorText(error)) }
    return out
  }

  async function manageUnpair(args) {
    const service = await ensureFabric()
    if (!service) return { status: 'unsupported', reason: '本机局域网设备服务没有启动（可能被禁用）。' }
    if (typeof args.to !== 'string' || !args.to.trim()) return fail('unpair 需要 to：要解除配对的那台设备（ID 或名称）。')
    return await service.unpair(args.to)
  }

  // A paired device calls these through the sealed RPC. The remote actor is
  // trusted at device level (pairing = mutual trust); WeChat-bound actions stay local.
  async function handleRemoteDeviceManage(params, fromDevice) {
    const a = params?.args
    if (!isPlainObject(a) || typeof a.action !== 'string') return fail('远程管理缺少有效的参数。')
    if (['switch', 'delete_self', 'send_file'].includes(a.action)) return fail('微信连接与文件发送只在本机，不能跨设备执行 ' + a.action + '。')
    if (a.action === 'pair' || a.action === 'unpair') return fail('配对/解除配对只能在本机操作。')
    const fromId = 'device:' + fromDevice.id + ':' + String(params.sessionId || 'unknown')
    const fromTitle = String(params.title || fromDevice.name || '远程设备会话')
    return await manageHandler(a, { remote: { fromId, fromTitle, deviceTrusted: true, device: { id: fromDevice.id, name: fromDevice.name } } })
  }

  async function handleRemoteDeviceFileOffer(params, fromDevice) {
    if (!isPlainObject(params) || typeof params.to !== 'string' || !params.to.trim()) return fail('跨设备文件缺少目标会话 to。')
    const resolved = await resolveTarget({ to: params.to, workspace: params.workspace })
    if (!resolved.ok) return resolved.out
    const target = resolved.record
    let cwd = String(target.cwd || '')
    if (!cwd) { try { cwd = String(ctx.agents.get(target.rawId)?.session?.header?.cwd || '') } catch {} }
    if (!cwd || !isAbsolute(cwd)) return fail('目标会话没有可用的工作区目录，无法投递文件。')
    try { const st = await stat(cwd); if (!st.isDirectory()) return fail('目标会话的工作区路径不是文件夹：' + cwd) } catch { return fail('目标会话的工作区目录不存在：' + cwd) }
    return { status: 'completed', dir: join(cwd, INBOX_DIR_NAME), target: target.id, target_title: target.title || '' }
  }

  async function handleRemoteDeviceTask(params, fromDevice) {
    const a = params?.args
    if (!isPlainObject(a) || typeof a.to !== 'string' || typeof a.message !== 'string') return fail('远程任务缺少有效的 to/message。')
    const fromId = 'device:' + fromDevice.id + ':' + String(params.sessionId || 'unknown')
    const fromTitle = String(params.title || fromDevice.name || '远程设备会话')
    const out = await taskHandler(a, { remote: { fromId, fromTitle, deviceTrusted: true, device: { id: fromDevice.id, name: fromDevice.name } } })
    // Claude targets deliver asynchronously (mailbox + receipt) and return
    // `accepted`. A cross-device caller cannot receive that receipt, so wait on
    // the shared request record (reply is stored when Claude finishes) and
    // return the final reply synchronously.
    if (out && out.status === 'accepted' && out.request_id) {
      const deadline = Date.now() + 110000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 400))
        let request = null
        try { request = await ledger.getRequest(out.request_id) } catch {}
        if (!request) break
        if (request.status === 'completed') return { status: 'completed', request_id: out.request_id, to: request.to || out.to || a.to, reply: request.reply ?? '' }
        if (request.status === 'failed' || request.status === 'stopped') return { status: request.status === 'failed' ? 'failed' : 'unreachable', request_id: out.request_id, to: request.to || out.to || a.to, reason: request.reason || ('目标' + request.status) }
        if (!['queued', 'anchored', 'accepted', 'delivered'].includes(request.status)) break
      }
      return out
    }
    return out
  }

  // A paired device sends a finished task's receipt back to the local session
  // that originated it. Long cross-device tasks time out on the synchronous
  // HTTP path; this is the asynchronous delivery that steers the origin at its
  // next step (or starts a turn when idle).
  async function handleRemoteDeviceReceipt(params, fromDevice) {
    if (!isPlainObject(params) || typeof params.toId !== 'string' || typeof params.text !== 'string') return fail('跨设备回执缺少有效的 toId/text。')
    const toId = params.toId
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    const fromId = typeof params.fromId === 'string' ? params.fromId : ''
    const fromTitle = String(params.fromTitle || fromDevice.name || '远程会话')
    if (toId.startsWith('dsh:')) {
      const origin = ctx.agents.get(rawIdOf(toId))
      if (!origin || !isMainAgent(origin)) return { status: 'unreachable', reason: '发起会话当前不在线，无法投递跨设备回执。' }
      const message = {
        id: randomUUID(), role: 'user', content: [{ type: 'text', text: params.text }],
        source: { kind: 'user', sessionManager: true, form: 'relay', purpose: 'receipt', requestId, fromSessionId: fromId, fromTitle },
      }
      try { await origin.steer(message) } catch (error) { return fail('投递跨设备回执失败：' + errorText(error)) }
      return { status: 'completed', delivered: true }
    }
    if (toId.startsWith('claude:')) {
      try {
        await enqueue('claude', { kind: 'receipt', requestId, fromId, toId, text: params.text }, process.env)
        return { status: 'completed', delivered: true }
      } catch (error) { return fail('投递跨设备回执失败：' + errorText(error)) }
    }
    return fail('跨设备回执目标不是受支持的会话 ID。')
  }

  async function manageHandler(args, exec) {
    if (!isPlainObject(args)) return fail('参数必须是对象。')
    if (typeof args.action !== 'string') return fail('缺少 action。')
    const action = args.action
    const auth = await authorized(exec, action === 'list_workspaces' || action === 'devices' ? 'contact' : 'manage', { action })
    if (auth.error) return auth.error
    const allowedByAction = {
      list: ['action', 'query', 'workspace', 'runtime', 'include_archived', 'limit', 'offset'],
      search: ['action', 'query', 'workspace', 'runtime', 'limit', 'cursor', 'fields'],
      status: ['action', 'to', 'workspace'],
      fork: ['action', 'to', 'workspace', 'title', 'at_seq'],
      rename: ['action', 'to', 'workspace', 'title'],
      list_workspaces: ['action', 'brief'],
      create: ['action', 'runtime', 'workspace', 'title', 'mode', 'permission', 'model', 'provider', 'reasoning_effort', 'message', 'expect_reply', 'access'],
      stop: ['action', 'to', 'workspace'],
      release: ['action', 'to', 'workspace'],
      resume: ['action', 'to', 'workspace'],
      archive: ['action', 'to', 'workspace'],
      unarchive: ['action', 'to', 'workspace'],
      delete: ['action', 'to', 'workspace'],
      switch: ['action', 'to', 'workspace', 'query', 'fields', 'runtime', 'limit', 'delete_self'],
      delete_self: ['action'],
      send_file: ['action', 'path', 'paths'],
      grant: ['action', 'to', 'level', 'workspace'],
      revoke: ['action', 'to', 'workspace'],
      list_access: ['action', 'to', 'workspace'],
      devices: ['action'],
      pair: ['action', 'code', 'address'],
      unpair: ['action', 'to'],
    }
    if (!allowedByAction[action]) return fail('未知 action：' + action + '。可选：' + Object.keys(allowedByAction).join(', '))
    // `device` is accepted for every action; actions that are tied to this
    // machine's WeChat link reject it below.
    const extra = extraFields(args, [...allowedByAction[action], 'device'])
    if (extra.length) return fail('action ' + action + ' 不接受的字段：' + extra.join(', '))
    if (args.workspace !== undefined && typeof args.workspace !== 'string') return fail('workspace 必须是工作区名或路径字符串。')
    if (args.device !== undefined) {
      if (typeof args.device !== 'string' || !args.device.trim()) return fail('device 必须是另一台设备的名字或设备 ID。')
      if (['switch', 'delete_self', 'send_file'].includes(action)) return fail('微信连接与文件发送只在本机，不能跨设备执行 ' + action + '。')
      if (auth.remote?.deviceTrusted) return fail('不支持链式跨设备转发。')
      const service = await ensureFabric()
      if (!service) return { status: 'unsupported', reason: '本机局域网设备服务没有启动（可能被禁用）；不能跨设备管理。' }
      let title = auth.remote?.fromTitle || ''
      if (!title && auth.agent?.session?.id) { try { title = (await titleOf(auth.agent.session.id)) || '' } catch {} }
      const rest = { ...args }
      delete rest.device
      return await service.request(args.device, 'manage', { args: rest, sessionId: auth.actorKey, title })
    }
    switch (action) {
      case 'devices': return await manageDevices()
      case 'pair': return await managePair(args)
      case 'unpair': return await manageUnpair(args)
      case 'list': return await manageList(args, auth)
      case 'status': return await manageStatus(args)
      case 'fork': return await manageFork(args)
      case 'rename': return await manageRename(args)
      case 'list_workspaces': return await manageListWorkspaces(args, auth)
      case 'search': return await manageSearch(args, auth)
      case 'create': return await manageCreate(args, auth, exec)
      case 'stop': return await manageStop(args)
      case 'release': return await manageRelease(args)
      case 'resume': return await manageResume(args)
      case 'archive': return await manageArchive(args, false)
      case 'unarchive': return await manageArchive(args, true)
      case 'delete': return await manageDelete(args, auth)
      case 'switch': return await manageSwitch(args, auth)
      case 'delete_self': return await manageDeleteSelf(args, auth)
      case 'send_file': return await manageSendFile(args, auth)
      case 'grant': return await manageGrant(args, auth)
      case 'revoke': return await manageRevoke(args, auth)
      case 'list_access': return await manageListAccess(args)
      default: return fail('未知 action。')
    }
  }

  const outputShape = {
    schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'], additionalProperties: true },
    render(_args, value) { return [{ type: 'text', text: safeJson(value) }] },
  }

  const sessionTask = {
    name: 'session_task',
    description: '向另一个主会话（DSH 或已接入的 Claude Code，可跨工作区）发一条具体请求或告知。files 可选：附上同机绝对路径数组（最多 20 个），只传地址不复制文件，让目标直接读。to 用稳定 ID 或唯一标题；结果模糊会返回 candidates 且不发送。expect_reply 默认 true：DSH 目标本轮结束可直接返回最终答复；超时或跨宿主时返回 accepted 和 request_id，不用轮询或重发，宿主会送一次可见回执。收到 accepted 后请先结束本轮，等宿主把回执作为下一条消息送来再继续，不要在同一回合 sleep 等。expect_reply=false 投递成功即 delivered。若目标是被 Claude Code 桌面端等外部进程占用、live:false 的 Claude 会话，会自动通过 Claude Code 原生 peer socket 投递：有可跟踪 transcript 时返回 status=accepted、via=claude-peer-socket、reply_receipt:auto（正常结束本轮等回执）；找不到 transcript 时返回 status=delivered、reply_receipt:none，此时回复只出现在目标会话里。另一台已配对设备上的会话：加 device=设备名称或设备 ID（先用 session_manage action=devices 看设备；action=pair 配对），to 用那台设备上的会话 ID/标题；请求用同一套跨会话语言送到对端并同步等待结果（expect_reply=true 时等到对端本地超时/答复；对端超时返回 accepted，不要重发）。files 与 device 一起用：文件会先经加密通道流式投递到目标会话工作区下的 session-manager-inbox/（自动创建、重名自动改名、不覆盖），消息里会带上远端文件路径。本机 DSH 会话之间只发文本、不需要回执时，也可用 DSH 官方 session_send_message（官方跨会话插话工具）；需要授权档位、等待答复/回执、跨设备或 Claude 会话时用本工具。',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '目标主会话的稳定 ID（如 dsh:...）或唯一标题。' },
        message: { type: 'string', description: '要请目标做的具体事情或要告知的消息。' },
        expect_reply: { type: 'boolean', description: '是否等待目标的最终答复；默认 true。' },
        workspace: { type: 'string', description: '可选：用工作区名或路径缩小按标题匹配的范围。' },
        files: { type: 'array', items: { type: 'string' }, description: '可选：同机文件绝对路径数组（最多 20 个）。只把地址附给目标，不复制文件；目标可自行读取。' },
        device: { type: 'string', description: '可选：另一台已配对设备的名称或设备 ID；给了它，to 就是那台设备上的会话。先 session_manage action=devices 看设备，action=pair 配对。' },
      },
      required: ['to', 'message'],
      additionalProperties: false,
    },
    output: outputShape,
    execute: async (args, exec) => {
      try { return lossless(await taskHandler(args, exec)) } catch (error) { logWarn('session-manager: session_task 失败', error); return lossless(fail(errorText(error))) }
    },
  }

  const sessionManage = {
    name: 'session_manage',
    description: '管理已授权给你的主会话（DSH 或已接入的 Claude Code）；一次只做一个 action。当前微信连接的会话有「随行权」：可用 list / list_workspaces / search / status / create / switch / delete_self / send_file；switch(to) 把微信连接切到另一个已有会话（下条微信消息生效；to 可直接给唯一标题/子串，不必先 list；返回的 session/link_target 即确认，无需再读 ledger）。switch 也可省略 to、给 query 按对话内容找（官方 sessionSearch：用户/AI 说过的话，可加 fields 指定 response 只找 AI 回复；唯一命中才切，多命中返回 candidates）；search(query, fields, runtime) 返回 snippet/match_field/has_more/complete；delete_self 在本轮回复发出后删除当前会话；switch 可带 delete_self:true，一步完成「切到别的会话并在本轮回复发出后删掉当前会话」（返回 delete_self_scheduled:true）。list 在「随行权」会话里还会返回 wechat_recent（编号 n、会话 id、title、runtime、current；编号与微信 /list 一致；最多 20 条）和 wechat_back（微信 /back 的下一站）；switch({to:"编号"}) 或 switch({to:该 id}) 可直接切过去，不要猜标题。设备与跨设备：action=devices 列出本机设备信息与已配对设备（id/name/platform/online，不含密钥）；action=pair 不给 code 会生成本机配对码（6 位数字，5 分钟有效，用一次），另一台设备用 action=pair code=<6位> 配对（同一局域网；发现不到可加 address=主机:端口）；action=unpair to=设备 解除配对。已配对设备互相可信：list/status/search/list_workspaces/list_access/create/rename/stop/resume/archive/unarchive/delete/fork/grant/revoke 可加 device=设备名称或ID 转给那台设备执行；session_task 加 device 同理。switch、delete_self、send_file 与微信连接只在本机，不能跨设备（微信不会跨设备连会话）。设备间用同一套请求语言与加密通道（X25519+Ed25519+AES-GCM）。随行权不能 grant/revoke，也不能删别的会话。send_file(path|paths) 把同机文件真正发到当前微信聊天（仅连接目标）；给另一个会话发文件用 session_task 的 files（只传绝对路径，不复制）。list 可按 query/workspace/runtime 查主会话（include_archived 可含归档；limit/offset 分页，带 last_activity_at、本地可读 last_activity_text，当前微信目标带 current_wechat_target:true）；status(to) 省略 to 可看当前微信目标；search 按 query 搜会话内容（DSH 全文搜索；索引不可用时扫描 user/assistant 消息，返回 snippet；Claude 匹配 title/aliases metadata + transcript 正文（逐会话扫描））；list_workspaces 按 DSH 注册工作区 + Claude cwd 分组（含空 DSH 工作区、未归属会话；每区 sessions 按最近活动新→旧、含 archived 标记；claude_desktop_workspaces 另列 Claude Desktop local 索引的文件夹，session 的 desktop_local 表示是否在该索引）；status(to)；rename(to, title) 改已有会话标题（保留当前访问档位前缀）；fork(to, at_seq?, title?) 分叉一个 DSH 会话：默认切在最近已完成轮次，at_seq 可指定源事件 seq（含边界）；省略 title 时按源标题 (1) 递增；create 的 runtime 可为 dsh 或 claude（默认 dsh），一次给 workspace、title、mode、permission、model、provider、reasoning_effort，并可在同一调用里附 message 发首条请求。create 还可选 access=none|contact|manage（默认 none）：会话建好后由你转授，不能高于自己；新建本身不会自动获得工具。create 的默认执行权限与上限由用户的插件设置「管理会话创建的会话的默认权限」决定（默认 full：DSH 完全权限 / Claude bypassPermissions；也可设为工作区可写或只读）；不比较管理者自己的权限。省略 permission 用该设置；显式 permission 可更低或等同上限，超过会 needs_user 并提示用户去设置调整。mode/provider 在 Claude 无同义能力时返回 unsupported。stop/resume/archive/unarchive/delete 已接入两宿主；在 Claude Desktop 里也一律用 create（建 Claude Code 后台主会话 claude --bg，已写桌面端 local 索引、桌面侧栏可见；不再用桌面端原生 start_session）；本会话是当前微信目标时 create 会自动 switch（返回 switched / link_target）。不要自己用 Bash 调 helper/rpc.js 的 admin.create。Claude 的 create 使用 Claude Code 官方后台主会话（cli 来源），新目录会自动创建并接受该目录的 Workspace trust，新会话会出现在普通 /resume，并写入 Claude Desktop 的 claude-code-sessions local 索引（桌面侧栏显示，返回 desktop_visible）；DSH 的 create 给未注册绝对路径会先 mkdir 再建工作区。stop 对 SDK 持有的会话只停当前轮，对上述后台主会话停止该后台进程但保留对话（可 resume），都不碰外部活终端；release 仅对由 Claude 管理进程持有且不忙、没有待办请求的 Claude 会话生效（停止/关闭它并交还，记录、UUID、授权保留，之后终端可 resume），DSH 会话不支持 release；resume 对后台主会话用同一 UUID 恢复，其他情况只在无其他活进程（含普通 Claude 终端的活动索引）时单主恢复；DSH 目标没有活进程时，session_task 投递、switch 与微信消息会自动用宿主的 resolveAgent 恢复后再继续（不用先 resume）；delete 永久删除目标会话（不可恢复）：先停住活动轮次，再释放活 Agent、移出工作区、删会话存储/投影缓存并撤销测试授权；不能删除自己，正在外部终端占用的 Claude 会话会和退。Claude 目标删除时还会移除其桌面 local 记录并写 deleted_ 墓碑；rename 与 archive/unarchive 会同步 Claude Desktop local 记录的 title/isArchived。grant(to,level=contact|manage)、revoke(to) 只动自己发出的授权，list_access 可跨宿主。不能改已有会话的设置；联络档也可用 session_workspaces 只读目录。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'list_workspaces', 'search', 'status', 'create', 'fork', 'rename', 'stop', 'release', 'resume', 'archive', 'unarchive', 'delete', 'switch', 'delete_self', 'send_file', 'grant', 'revoke', 'list_access', 'devices', 'pair', 'unpair'] },
        device: { type: 'string', description: '跨设备：另一台已配对设备的名称或设备 ID。list/status/search/list_workspaces/list_access/create/rename/stop/resume/archive/unarchive/delete/fork/grant/revoke 支持；switch/delete_self/send_file 只在本机。' },
        code: { type: 'string', description: 'pair：另一台设备显示的 6 位配对码（不给自己设备的配对码）；不给 code 则本机生成配对码等待对端输入。' },
        address: { type: 'string', description: 'pair：可选，对端设备的主机:端口（如 192.168.1.20:45869）；局域网 UDP 发现失败时用。' },
        to: { type: 'string', description: '目标主会话的稳定 ID 或唯一标题/标题子串（唯一匹配即可，直接传，不必先 list；status 省略 to=当前微信目标）。' },
        workspace: { type: 'string', description: '工作区名或路径：按标题匹配目标时作限定；list 时作筛选；create 时指定新会话所在工作区。create DSH 时，给一个已存在但未注册的绝对目录路径会先新建并注册该 DSH 工作区。' },
        query: { type: 'string', description: 'list：按标题、ID 或工作区筛选的子串；search：会话内容全文；switch（省略 to 时）：按内容搜唯一会话直接切。官方 sessionSearch 是大小写折叠的子串匹配，不是语义向量——自然语言请提炼 1–2 个关键词。' },
        runtime: { type: 'string', description: 'list：dsh、claude 或 all；create：dsh 或 claude（省略用本宿主）。' },
        include_archived: { type: 'boolean', description: 'list：是否也列出已归档会话。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'list：每页条数，默认 50，最大 200。' },
        offset: { type: 'integer', minimum: 0, description: 'list：分页偏移，默认 0；用返回的 next_offset 翻页。' },
        cursor: { type: 'string', description: 'search：DSH 旧全文搜索的上一页 next_cursor（新 sessionSearch 不支持 cursor；要更多可调大 limit）。' },
        fields: { type: 'array', items: { type: 'string', enum: ['title', 'prompt', 'response', 'thinking', 'tool-call', 'tool-result'] }, description: 'search/switch(query)：只搜这些字段；prompt=用户说过的话，response=AI 回复，title=标题等。省略=默认全字段。' },
        brief: { type: 'boolean', description: 'list_workspaces：true 只回精简会话字段（id/title/runtime/live/archived/access/last_activity_at/desktop_local）；默认 false 全量。session_workspaces 工具默认 true。' },
        title: { type: 'string', description: 'create/fork/rename：会话标题（rename 必填，长度≤200）；fork 省略时按源标题 (1) 递增。' },
        at_seq: { type: 'integer', minimum: 0, description: 'fork：可选，源会话某个事件的 seq（含边界）。省略时取最近已完成轮次；分叉可含正在进行的轮次（宿主会补 closers）。' },
        mode: { type: 'string', description: 'create：DSH 的 agent preset / 模式 id；Claude 无独立同义 mode。' },
        permission: { type: 'string', description: 'create：执行权限（DSH preset 名或 Claude permissionMode）。省略时使用用户在插件设置中选择的默认创建权限（默认 full：DSH danger-full-access / Claude bypassPermissions；workspace→workspace-write/acceptEdits，readonly→read-only/plan）。显式值可低于或同于这类设置的保守上限，超过会 needs_user；只看该设置上限，不比较管理者自己的权限。' },
        model: { type: 'string', description: 'create：新会话模型。' },
        provider: { type: 'string', description: 'create：模型 provider（换 provider 时需同时给 model）。' },
        reasoning_effort: { type: 'string', description: 'create：推理等级。' },
        message: { type: 'string', description: 'create：创建后立即发一条首条请求（可选）。' },
        expect_reply: { type: 'boolean', description: 'create 的 message 是否等最终答复；默认 true。' },
        access: { type: 'string', enum: ['none', 'contact', 'manage'], description: 'create：建好后授予新会话的跨会话档位，默认 none；管理调用者最多可授 manage，不能高于自己。' },
        level: { type: 'string', enum: ['contact', 'manage'], description: 'grant：转授的档位，不能超过自己。' },
        path: { type: 'string', description: 'send_file：要真正发到当前微信的文件路径（相对路径按调用会话工作区解析，也接受绝对路径）。' },
        paths: { type: 'array', items: { type: 'string' }, description: 'send_file：多个文件路径；与 path 二选一。' },
        delete_self: { type: 'boolean', description: 'switch：true 时在本轮回复发出后删除当前（旧）会话，配合 to 或 query 一步「切走并删掉自己」；不带它时不会删除任何会话。' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: outputShape,
    execute: async (args, exec) => {
      try { return lossless(await manageHandler(args, exec)) } catch (error) { logWarn('session-manager: session_manage 失败', error); return lossless(fail(errorText(error))) }
    },
  }

  const sessionWorkspaces = {
    name: 'session_workspaces',
    description: '只读目录（联络档即可）：一次列出 DSH 注册工作区（含空工作区）和 Claude Code cwd 分组、Claude Desktop local 索引文件夹（claude_desktop_workspaces），以及各区的全部主会话（session 带 desktop_local）。默认 brief：每会话仅 id/title/runtime/live/archived/access/last_activity_at/desktop_local（更省上下文）；brief:false 回完整字段（含 cwd/workspace_id 等）。等价于 session_manage action=list_workspaces。',
    parameters: { type: 'object', properties: { brief: { type: 'boolean', description: '默认 true 精简会话字段；false 回完整字段。' } }, additionalProperties: false },
    output: outputShape,
    execute: async (args, exec) => {
      try {
        const auth = await authorized(exec, 'contact')
        if (auth.error) return lossless(auth.error)
        return lossless(await manageListWorkspaces({ brief: args?.brief === false ? false : true }, auth))
      } catch (error) { logWarn('session-manager: session_workspaces 失败', error); return lossless(fail(errorText(error))) }
    },
  }

  toolMap.set(sessionTask.name, sessionTask)
  toolMap.set(sessionManage.name, sessionManage)
  toolMap.set(sessionWorkspaces.name, sessionWorkspaces)

  const registry = {
    get(toolNameArg, scope) {
      if (scope === undefined) return toolMap.get(toolNameArg)
      const names = visible.get(scope)
      return names?.has(toolNameArg) ? toolMap.get(toolNameArg) : undefined
    },
    getAll(scope) {
      if (scope === undefined) return [...toolMap.values()]
      const names = visible.get(scope)
      if (!names) return []
      return [...names].map(toolNameArg => toolMap.get(toolNameArg)).filter(Boolean)
    },
  }

  ctx.effect(() => ctx.tools.include(registry), 'session-manager: scoped session tools')
  attachAccessRoutes(ctx, { ledger, getMainRecords, syncAll, lookupTitles: accessTitleHints, targetExists: accessTargetExists, getFabric: ensureFabric, setFabricPort, getFabricError: () => fabricError })

  function captureAgentDisposer(id) {
    let live
    try { live = ctx.agentLoop?.ownership?.liveAgents } catch {}
    if (!(live instanceof Set)) return
    const added = [...live].filter(dispose => !knownAgentDisposers.has(dispose))
    knownAgentDisposers = new Set(live)
    if (id && added.length === 1) agentDisposers.set(String(id), added[0])
  }
  ctx.on('agent/created', ({ agent }) => {
    captureAgentDisposer(agent?.id)
    if (!disposed) void syncAll()
  })
  ctx.on('agent/disposed', ({ agent }) => { if (agent?.id) agentDisposers.delete(String(agent.id)) })
  ctx.on('session/event', (session, event) => {
    if (disposed) return
    eventQueue = eventQueue.then(() => onSessionEvent(session, event)).catch(error => logWarn('session-manager: session event', error))
  })

  try { if (typeof ctx.provide === 'function') ctx.provide('sessionManagerWechatLink', wechatLinkService) } catch (error) { logWarn('session-manager: 注册微信 link service 失败', error) }
  // Process-wide fallback: Cordis service lookup may be scoped per plugin
  // context, and a hot reload replaces this module. A Symbol.for entry on
  // globalThis is shared by every plugin instance in this DSH process.
  try { globalThis[WECHAT_LINK_KEY] = wechatLinkService } catch {}

  ctx.effect(() => {
    void syncAll()
    void tickBridge()
    void resumeClaudePeerWatches()
    const timer = setInterval(() => { if (!disposed) { void syncAll(); void tickBridge(); void tickClaudeDesktopPush() } }, 1000)
    timer.unref?.()
    return () => {
      disposed = true
      clearInterval(timer)
      for (const waiter of [...waiters.values()]) waiter.resolve({ kind: 'aborted' })
      waiters.clear()
      currentTurns.clear()
      lastText.clear()
      turnPushKinds.clear()
      wechatTurnKeys.clear()
      for (const id of publishedDsh) { void removePresence('dsh', id, process.env).catch(() => {}) }
      publishedDsh.clear()
      if (fabric) { try { void fabric.stop() } catch {} }
      try { if (globalThis[WECHAT_LINK_KEY] === wechatLinkService) delete globalThis[WECHAT_LINK_KEY] } catch {}
    }
  }, 'session-manager: watcher')
}
