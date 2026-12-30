// All model-visible instructions live in these tool descriptions. An
// unauthorised Claude session is offered neither tool and has no plugin prompt.
const TASK = 'session_task'
const MANAGE = 'session_manage'
const WS = 'session_workspaces'
const FULL_TASK = 'mcp__session-manager__session_task'
const FULL_MANAGE = 'mcp__session-manager__session_manage'
const FULL_WS = 'mcp__session-manager__session_workspaces'
const NEEDED = new Map([[TASK, 'contact'], [MANAGE, 'manage'], [WS, 'contact']])
const LEVEL_RANK = { none: 0, contact: 1, manage: 2 }
const ACTIVE = new Set(['queued', 'anchored', 'accepted'])
const TERMINAL = new Set(['completed', 'stopped', 'failed', 'delivered'])
const TICK_MS = 1200
const PEER_REPLY_TIMEOUT_MS = 120000
const MAX_REPLY = 12000
// Claude's mods sandbox forbids Node imports. The bundled core is reached
// through a tiny Node helper invoked by the host; the model never sees it.
const RUNTIMES = ['dsh', 'claude']
const LEVELS = ['contact', 'manage']
const LINK_ACTIONS = new Set(['list', 'list_workspaces', 'search', 'status', 'create', 'switch', 'delete_self', 'send_file'])
const SANDBOX_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const APPROVAL_RANK = { ask: 0, never: 1 }
const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']
// Same conservative mode-to-DSH ceiling table the DSH plugin uses. It only
// interprets a mode's documented baseline; extra rules are checked separately.
const CLAUDE_MODE_BOUNDARY = {
  plan: { sandbox: 'read-only', approval: 'ask' },
  default: { sandbox: 'read-only', approval: 'ask' },
  dontAsk: { sandbox: 'read-only', approval: 'ask' },
  acceptEdits: { sandbox: 'workspace-write', approval: 'ask' },
  auto: { sandbox: 'danger-full-access', approval: 'ask' },
  bypassPermissions: { sandbox: 'danger-full-access', approval: 'never' },
}
const CREATED_SESSION_PERMISSION_MODES = { full: 'bypassPermissions', workspace: 'acceptEdits', readonly: 'plan' }
function boundaryWithin(caller, requested) {
  if (!caller || !requested) return false
  const a = SANDBOX_RANK[caller.sandbox], b = SANDBOX_RANK[requested.sandbox]
  const x = APPROVAL_RANK[caller.approval], y = APPROVAL_RANK[requested.approval]
  return a !== undefined && b !== undefined && x !== undefined && y !== undefined && b <= a && y <= x
}
let host = null
let localUuidCounter = 0
let adminRowsCache = []
let adminRowsAt = 0
let adminWarningAt = 0
let adminListError = ''
const ADMIN_LIST_TTL_MS = 1500
function basename(p) {
  const s = String(p || '').replace(/[\\/]+$/, '')
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return i >= 0 ? s.slice(i + 1) : s
}
function randomUUID() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID()
  localUuidCounter += 1
  return 'local-' + Date.now().toString(36) + '-' + localUuidCounter + '-' + Math.random().toString(36).slice(2)
}
async function rpc(method, args = {}) {
  if (!host) throw new Error('Claude host API unavailable')
  const out = await host.processRun(['node', host.pluginRoot + '/helper-dist/rpc.js'], {
    stdin: JSON.stringify({ method, args }), timeoutMs: method.startsWith('admin.') || method === 'relay.manage' ? 70000 : 15000,
  })
  if (out.exitCode !== 0) throw new Error('ledger helper exit ' + out.exitCode + ': ' + String(out.stderr || '').slice(0, 300))
  let answer
  try { answer = JSON.parse(out.stdout) } catch { throw new Error('ledger helper returned invalid JSON') }
  if (!answer || !answer.ok) {
    const e = new Error(answer?.error?.message || 'ledger helper failed')
    if (answer?.error?.code) e.code = answer.error.code
    throw e
  }
  return answer.value
}
const ledger = {
  levels: async () => new Map(await rpc('ledger.levels')),
  getSettings: () => rpc('ledger.getSettings'),
  levelOf: key => rpc('ledger.levelOf', { key }),
  getLink: () => rpc('ledger.getLink', { surface: 'wechat' }),
  listGrants: (options = {}) => rpc('ledger.listGrants', { options }),
  listRequests: () => rpc('ledger.listRequests'),
  getRequest: id => rpc('ledger.getRequest', { id }),
  createRequest: record => rpc('ledger.createRequest', { record }),
  updateRequest: (id, patch, options = {}) => rpc('ledger.updateRequest', { id, patch, options }),
  grantBySession: input => rpc('ledger.grantBySession', { input }),
  revokeBySession: input => rpc('ledger.revokeBySession', { input }),
  revokeAllByUser: input => rpc('ledger.revokeAllByUser', { target: input?.target }),
}
async function publishPresence(record) { return rpc('presence.publish', { record }) }
async function removePresence(runtime, id) { return rpc('presence.remove', { runtime, id }) }
async function readPresence(runtime) { return rpc('presence.read', { runtime }) }
async function enqueue(runtime, value) { return rpc('mailbox.enqueue', { runtime, value }) }
async function listEnvelopes(runtime) { return rpc('mailbox.list', { runtime }) }
async function claim(runtime, path) {
  const held = await rpc('mailbox.claim', { runtime, path })
  if (!held) return null
  return {
    discard: () => rpc('mailbox.discard', { workPath: held.workPath }),
    release: () => rpc('mailbox.release', { workPath: held.workPath, originalPath: path }),
  }
}

async function adminRows(force = false) {
  const now = Date.now()
  if (!force && adminRowsAt && now - adminRowsAt < ADMIN_LIST_TTL_MS) return adminRowsCache
  try {
    const result = await rpc('admin.list', {})
    adminRowsCache = Array.isArray(result?.sessions) ? result.sessions : []
    adminListError = ''
  } catch (error) {
    if (now - adminWarningAt > 30000) { adminListError = errorText(error); adminWarningAt = now }
  }
  adminRowsAt = now
  return adminRowsCache
}


function sessionKey(id) { return 'claude:' + id }
function runtimeOf(key) { const i = String(key).indexOf(':'); return i < 0 ? 'claude' : String(key).slice(0, i) }
function rawIdOf(key) { const s = String(key); const i = s.indexOf(':'); return i < 0 ? s : s.slice(i + 1) }
function isKey(key) { return RUNTIMES.includes(runtimeOf(key)) && rawIdOf(key).length > 0 }
function norm(v) { return String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim() }
function fail(reason, extra = {}) { return { status: 'failed', reason, ...extra } }
function errorText(e) { return String(e?.message ?? e).slice(0, 400) }
function ok(value) { return { result: JSON.stringify(value) } }
function clipReply(reply) {
  const text = typeof reply === 'string' ? reply : ''
  if (text.length <= MAX_REPLY) return { text, truncated: false }
  return { text: text.slice(0, MAX_REPLY), truncated: true, originalLength: text.length }
}

function oneLine(text) { return String(text || '').replace(/\s+/g, ' ').trim() }

// Claude Code records a slash command as a normal user-role row whose text is
// command markup (e.g. <command-name>/reload-plugins</command-name> ...).
// Host messages also include our own cross-session envelopes and local command
// output. None of those are a useful human title.
function isCommandLikeTitle(text) {
  const t = String(text || '').trim()
  if (!t) return true
  if (t.includes('<command-name>') || t.includes('<command-message>') || t.includes('<local-command-caveat>')) return true
  if (/^<(?:command|local-command|system-reminder)/i.test(t)) return true
  if (/^\/[A-Za-z][\w:-]*(?:\s|$)/.test(t)) return true
  return false
}

/** Pick the first real human prompt from host messages; exported for unit tests. */
export function pickUserTitle(rows) {
  if (!Array.isArray(rows)) return ''
  for (const row of rows) {
    if (row?.role !== 'user' || typeof row.text !== 'string') continue
    if (row.text.includes('【跨会话请求') || row.text.includes('【跨会话回执')) continue
    const text = oneLine(row.text)
    if (!text || isCommandLikeTitle(text)) continue
    return text.slice(0, 60)
  }
  return ''
}

function requestText(requestId, fromTitle, fromId, message) {
  return '【跨会话请求 · 来自另一个主会话】\n'
    + 'request_id: ' + requestId + '\n'
    + '来自: ' + fromTitle + ' (' + fromId + ')\n'
    + '说明: 这不是当前用户的发言，是另一个主会话发来的请求；完成后由宿主把最终答复回传。\n'
    + '---\n' + message
}

function receiptText(request, status, reply, reason) {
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
      + receiptText(entry.request, entry.status, entry.reply, entry.reason)).join('\n\n————————————\n\n')
}

function parseRequest(text) {
  if (typeof text !== 'string' || !text.includes('【跨会话请求 · 来自另一个主会话】')) return null
  const id = /^request_id: (req-[a-zA-Z0-9-]+)\s*$/m.exec(text)
  if (!id) return null
  return id[1]
}

const taskDescription = '向另一个主会话（DSH 或 Claude Code，可跨工作区）发一条具体请求或告知。files 可选：附上同机绝对路径数组（最多 20 个），只传地址不复制文件，让目标直接读。to 用稳定 ID 或唯一标题；结果模糊会返回 candidates 且不发送。expect_reply 默认 true：接受后不用轮询、不重发，宿主会在目标完成这一轮后自动给发起会话投递一次可见回执。收到 accepted 后请先结束本轮，等回执作为下一条消息送达再继续，不要在同一回合 sleep 等。expect_reply=false 只投递，不等待答复。若目标是被 Claude Code 桌面端等外部进程占用、live:false 的 Claude 会话，会自动通过 Claude Code 原生 peer socket 投递：有可跟踪 transcript 时返回 status=accepted、via=claude-peer-socket、reply_receipt:auto（正常结束本轮等回执）；找不到 transcript 时返回 status=delivered、reply_receipt:none，此时回复只出现在目标会话里。'
const manageDescription = '管理已授权给你的主会话（DSH 或 Claude Code）；一次只做一个 action。当前微信连接的会话有「随行权」：可用 list / list_workspaces / search / status / create / switch / delete_self / send_file；switch(to) 把微信连接切到另一个已有会话（下条微信消息生效），delete_self 在本轮回复发出后删除当前会话；switch 可带 delete_self:true，一步完成「切到别的会话并在本轮回复发出后删掉当前会话」。新建会话尊重用户明确指定的位置；用户没说去哪时就在当前会话所在位置/工作区创建。create 一律建 Claude Code 后台主会话（claude --bg，已写桌面端 local 索引，桌面侧栏可见）；不要用原生 mcp__ccd_session__start_session，也不要用 Bash 调 helper/rpc.js 的 admin.create。list 在「随行权」会话里还会返回 wechat_recent（编号 n、会话 id、title、runtime、current；编号与微信 /list 一致；最多 20 条）和 wechat_back（微信 /back 的下一站）；switch({to:"编号"}) 或 switch({to:该 id}) 可直接切过去，不要猜标题。随行权不能 grant/revoke，也不能删别的会话。send_file(path|paths) 把同机文件真正发到当前微信聊天（仅连接目标）；给另一个会话发文件用 session_task 的 files（只传绝对路径，不复制）。list/list_workspaces/search/rename/status/grant/revoke/list_access 可跨宿主（list_workspaces 按 DSH 注册工作区 + Claude cwd 分组，含空工作区与未归属会话，一次返回全部；claude_desktop_workspaces 另列 Claude Desktop local 索引的文件夹，session 的 desktop_local 表示是否在该索引；list 支持 limit/offset 分页并带 last_activity_at；search 的 DSH 为全文/无索引扫描，Claude 匹配 title/aliases metadata + transcript 正文（逐会话扫描）；rename 改已有会话标题并保留档位前缀）；create/stop/resume/archive/unarchive 也可对任一宿主执行，路由由宿主插件自动处理；release 只操作由 Claude 管理进程持有的 Claude 会话。create 省略 runtime 就在当前宿主创建，runtime 可指定 dsh 或 claude；可设 workspace、title、model、reasoning_effort，并可附首条 message。如果当前 Claude 会话运行在 Claude Desktop 桌面端里也一样：create 走同一条后台主会话路径（不再要求原生桌面会话）。当前会话若是当前微信连接目标，create 会自动把微信切到新会话（返回 switched:true 与 link_target），无需再单独调 switch。还可选 access=none|contact|manage（默认 none）：新会话建好后由你转授，不能高于自己的档位；没授权它不会自动拿到工具。Claude 没有与 DSH 同义的 mode/provider，目标为 Claude 时传了会返回 unsupported。create 的默认执行权限与上限由用户的插件设置「管理会话创建的会话的默认权限」决定，默认完全权限（DSH danger-full-access / Claude bypassPermissions），也可设为工作区可写（workspace-write / acceptEdits）或只读（read-only / plan）。不比较管理者自己的权限，也不再向另一 agent 询问审批。省略 permission 用设置值；显式 permission 可更低或等同该设置上限，超过会 needs_user 并提示用户去设置调整；权限模式沿用保守上限映射，不会默默越级。Claude 的 create 使用 Claude Code 官方后台主会话（cli 来源）：新目录会自动创建并写入该目录的 Workspace trust，新会话会出现在普通 /resume，并写入 Claude Desktop 的 claude-code-sessions local 索引（桌面侧栏显示，返回 desktop_visible），可被用户直接查看。stop 对 SDK 持有的会话只停当前轮，对上述后台主会话则停止该后台进程但保留对话（可 resume）；两者都不碰外部活终端；release 只对由本插件持有且当前不忙、没有待办请求的 Claude 会话生效：停止/关闭它并交还，磁盘记录、UUID 与授权保留，之后终端可以 resume；resume 对后台主会话用同一 UUID 恢复，其他情况只在无其他活进程（含普通 Claude 终端的活动索引）时恢复；archive/unarchive 是目标宿主官方可逆归档；delete 永久删除目标会话（不可恢复），会先停住活动轮次、释放内存 Agent、移出工作区并删会话记录/缓存，不能删除自己；Claude 目标还会移除其桌面 local 记录并写 deleted_ 墓碑。rename 与 archive/unarchive 会同步 Claude Desktop local record 的 title/isArchived。grant 不能超过自己且不能给自己；revoke 只动自己发出的授权；不能改已有会话设置。'

const taskSchema = {
  type: 'object',
  properties: {
    to: { type: 'string', description: '目标主会话的稳定 ID（如 dsh:... 或 claude:...）或唯一标题。' },
    message: { type: 'string', description: '要请目标做的具体事情或要告知的消息。' },
    expect_reply: { type: 'boolean', description: '是否等待目标完成后的最终答复；默认 true。' },
    workspace: { type: 'string', description: '可选：用工作区名或目录缩小按标题匹配的范围。' },
    files: { type: 'array', items: { type: 'string' }, description: '可选：同机文件绝对路径数组（最多 20 个）。只把地址附给目标，不复制文件；目标可自行读取。' },
    device: { type: 'string', description: '可选：另一台已配对局域网设备的名称或设备 ID；给了它，to 就是那台设备上的会话（先 session_manage action=devices 看设备，action=pair 配对）。' },
  },
  required: ['to', 'message'],
  additionalProperties: false,
}

const manageSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'list_workspaces', 'search', 'status', 'create', 'rename', 'stop', 'release', 'resume', 'archive', 'unarchive', 'delete', 'switch', 'delete_self', 'send_file', 'grant', 'revoke', 'list_access', 'devices', 'pair', 'unpair'] },
    device: { type: 'string', description: '跨设备：另一台已配对设备的名称或设备 ID（list/status/search/list_workspaces/list_access/create/rename/stop/resume/archive/unarchive/delete/fork/grant/revoke 支持；switch/delete_self/send_file 与微信只在本机）。' },
    code: { type: 'string', description: 'pair：另一台设备显示的 6 位配对码；不给则本机生成配对码等待对端输入。' },
    address: { type: 'string', description: 'pair：可选，对端主机:端口（局域网 UDP 发现失败时用）。' },
    to: { type: 'string', description: '目标主会话的稳定 ID 或唯一标题（大多数 action 必填）。' },
    workspace: { type: 'string', description: '工作区名或目录：按标题匹配目标时限定；list 时筛选；create 时指定新会话所在位置。create DSH 时，给一个已存在但未注册的绝对目录路径会先新建并注册该 DSH 工作区。' },
    query: { type: 'string', description: 'list：按标题、ID 或工作区筛选的子串。' },
    runtime: { type: 'string', description: 'list/create：dsh 或 claude；create 省略时在当前宿主创建。' },
    include_archived: { type: 'boolean', description: 'list：是否也列出已归档会话。' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'list：每页条数，默认 50，最大 200。' },
    offset: { type: 'integer', minimum: 0, description: 'list：分页偏移；用 next_offset 翻页。' },
    cursor: { type: 'string', description: 'search：DSH 全文搜索的上一页 next_cursor。' },
    brief: { type: 'boolean', description: 'list_workspaces：true 只回精简会话字段；默认 false 全量。session_workspaces 工具默认 true。' },
    title: { type: 'string', description: 'create：新会话标题。' },
    mode: { type: 'string', description: 'create：该宿主的模式/agent preset。' },
    permission: { type: 'string', description: 'create：DSH permission preset 名或 Claude permissionMode。省略时用用户在插件设置中选择的默认创建权限（默认 full：danger-full-access / bypassPermissions；workspace→workspace-write/acceptEdits，readonly→read-only/plan）。显式值可低于或等同该设置上限，超过会 needs_user；只看设置上限，不比较管理者自己的权限。' },
    model: { type: 'string', description: 'create：新会话模型。' },
    provider: { type: 'string', description: 'create：模型 provider（换 provider 时通常需同时给 model）。' },
    reasoning_effort: { type: 'string', description: 'create：推理等级。' },
    message: { type: 'string', description: 'create：创建后立即发一条首条请求（可选）。' },
    expect_reply: { type: 'boolean', description: 'create 的 message 是否要最终答复；默认 true。' },
    access: { type: 'string', enum: ['none', 'contact', 'manage'], description: 'create：建好后授予新会话的跨会话档位，默认 none；不能高于自己。' },
    level: { type: 'string', enum: ['contact', 'manage'], description: 'grant：转授的档位，不能超过自己。' },
    path: { type: 'string', description: 'send_file：要真正发到当前微信的文件路径（相对路径按调用会话工作区解析，也接受绝对路径）。' },
    paths: { type: 'array', items: { type: 'string' }, description: 'send_file：多个文件路径；与 path 二选一。' },
    delete_self: { type: 'boolean', description: 'switch：true 时在本轮回复发出后删除当前（旧）会话，配合 to 或 query 一步「切走并删掉自己」；不带它时不会删除任何会话。' },
  },
  required: ['action'],
  additionalProperties: false,
}

const workspacesDescription = '只读目录（联络档即可）：一次列出 DSH 注册工作区（含空工作区）与 Claude Code cwd 分组、Claude Desktop local 索引文件夹（claude_desktop_workspaces），及各区的全部主会话（标题、workspace_id、在线/运行/归档/access）。等价于 session_manage action=list_workspaces；不需要 manage。'
const workspacesSchema = { type: 'object', properties: { brief: { type: 'boolean', description: '默认 true 只回精简会话字段；false 回完整字段。' } }, additionalProperties: false }

const TASK_FIELDS = new Set(['to', 'message', 'expect_reply', 'workspace', 'files', 'device'])
const MANAGE_FIELDS = new Set(Object.keys(manageSchema.properties))
const RESERVED = new Set(['tool', 'tool_use_id', 'consent'])

function onlyKnownFields(args, allowed) {
  for (const key of Object.keys(args || {})) if (!RESERVED.has(key) && !allowed.has(key)) return key
  return null
}

function withoutHostFields(args) {
  const out = {}
  for (const [key, value] of Object.entries(args || {})) if (!RESERVED.has(key)) out[key] = value
  return out
}

export function register(on) {
  let timer = null
  let ticking = false
  let lastId = null
  let registered = false
  let lastTickError = ''
  const states = new Map()
  const titles = new Map()
  const peerWatches = new Map()
  const peerResumeSids = new Set()

  function stateFor(sid) {
    let st = states.get(sid)
    if (!st) { st = { pending: new Set(), currentTurn: null, offered: new Map(), lastLevelSeen: undefined, lastLinkSeen: undefined }; states.set(sid, st) }
    return st
  }

  async function authz(needed) {
    const sid = await host.sessionId()
    const key = sessionKey(sid)
    const level = await ledger.levelOf(key)
    if ((LEVEL_RANK[level] ?? 0) < (LEVEL_RANK[needed] ?? 99)) return null
    return { sid, key, level }
  }

  async function authzLinked(action) {
    if (!LINK_ACTIONS.has(action)) return null
    const sid = await host.sessionId()
    const key = sessionKey(sid)
    let link = null
    try { link = await ledger.getLink() } catch {}
    if (!link?.target || link.target.id !== key) return null
    return { sid, key, level: await ledger.levelOf(key), linked: true, link }
  }

  function publicSession(rec, level) {
    return { id: rec.id, title: rec.title || null, cwd: rec.cwd || '', runtime: rec.runtime,
      workspace: rec.cwd ? basename(rec.cwd) : '', workspace_path: rec.workspacePath || rec.cwd || '',
      live: rec.live !== false, running: Boolean(rec.running), archived: Boolean(rec.archived),
      managed_by_plugin: Boolean(rec.managed_by_plugin), access: level,
      last_activity_at: typeof rec.lastModified === 'number' ? rec.lastModified : null,
      ...(Array.isArray(rec.occupied_by) && rec.occupied_by.length ? { occupied_by: rec.occupied_by } : {}) }
  }

  async function readAll() {
    const out = new Map()
    for (const runtime of RUNTIMES) {
      let rows = []
      try { rows = await readPresence(runtime) } catch {}
      for (const r of rows) {
        if (!r?.id || !isKey(r.id)) continue
        const cwd = r.cwd || ''
        out.set(r.id, { id: r.id, rawId: r.rawId || rawIdOf(r.id), title: r.title || null, cwd, runtime: r.runtime || runtime,
          live: r.live !== false, running: false, archived: false, managed_by_plugin: false,
          workspace: cwd ? basename(cwd) : '', workspacePath: cwd })
      }
    }
    for (const row of await adminRows()) {
      if (!row?.id || typeof row.id !== 'string' || !row.id.startsWith('claude:')) continue
      const prior = out.get(row.id)
      const cwd = row.cwd || prior?.cwd || ''
      out.set(row.id, { ...prior, ...row, id: row.id, rawId: row.rawId || prior?.rawId || rawIdOf(row.id),
        title: row.title || prior?.title || null, cwd, runtime: 'claude',
        live: Boolean(row.live || prior?.live), running: Boolean(row.running || prior?.running), archived: Boolean(row.archived),
        managed_by_plugin: Boolean(row.managed_by_plugin), workspace: cwd ? basename(cwd) : '', workspacePath: row.workspacePath || cwd })
    }
    return [...out.values()]
  }

  function workspaceMatches(rec, query) {
    const q = norm(query)
    return !q || [rec.cwd, rec.cwd ? basename(rec.cwd) : '', rec.runtime].some(v => norm(v).includes(q))
  }

  async function resolveTarget(args) {
    if (typeof args.to !== 'string' || !args.to.trim()) return { ok: false, out: fail('缺少 to：请给目标主会话的稳定 ID 或唯一标题。') }
    let rows = await readAll()
    if (args.workspace !== undefined) {
      if (typeof args.workspace !== 'string') return { ok: false, out: fail('workspace 必须是工作区名或目录字符串。') }
      rows = rows.filter(r => workspaceMatches(r, args.workspace))
    }
    const ref = args.to.trim()
    let hit = rows.find(r => r.id === ref || r.rawId === ref)
    if (!hit) {
      const q = norm(ref)
      const titleValues = record => [record.title, ...(Array.isArray(record.title_aliases) ? record.title_aliases : [])].filter(Boolean).map(norm)
      let hits = rows.filter(r => q && titleValues(r).some(value => value === q))
      if (!hits.length) hits = rows.filter(r => titleValues(r).some(value => value.includes(q)))
      if (!hits.length) return { ok: false, out: { status: 'unreachable', to: ref, reason: '没有找到匹配的活主会话：' + ref, retryable: true, hint: '如果目标刚创建/刚恢复，可能还没上到列表；稍候重试或先 list/status 核对。仍找不到就请检查 to 的 ID 或标题。' } }
      if (hits.length > 1) {
        return { ok: false, out: { status: 'needs_user', reason: '目标匹配多个主会话，需要更明确的稳定 ID 或 workspace 限定；没有发送任何消息。', candidates: hits.slice(0, 8).map(r => ({ id: r.id, title: r.title, cwd: r.cwd, runtime: r.runtime, live: true })), total_matches: hits.length } }
      }
      hit = hits[0]
    }
    return { ok: true, record: hit }
  }

  // Outgoing request envelopes should show the same real title the target's
  // session_manage status/list shows. adminRows() is already cached by
  // resolveTarget()/readAll() in the common task path; otherwise this is one
  // call at send time. Message-derived titles remain a fallback only.
  async function senderTitle(sid, fallback = '') {
    try {
      const row = (await adminRows()).find(r => r.rawId === sid || r.id === sessionKey(sid))
      if (row && typeof row.title === 'string' && row.title.trim()) return oneLine(row.title).slice(0, 120)
    } catch {}
    const cached = titles.get(sid)
    if (cached && !isCommandLikeTitle(cached)) return cached
    if (fallback) return fallback
    try { return basename(await host.cwd()) || 'Claude 会话' } catch { return 'Claude 会话' }
  }

  async function publish(sid) {
    try {
      const cwd = await host.cwd()
      if (!titles.has(sid)) {
        try {
          const picked = pickUserTitle(await host.messages({ last: 30 }))
          if (picked) titles.set(sid, picked)
        } catch {}
      }
      await publishPresence({ runtime: 'claude', id: sessionKey(sid), rawId: sid, title: titles.get(sid) || null, cwd, live: true })
    } catch {}
  }

  async function invalidateOffers() { try { host.invalidate('tool.offer') } catch {} }

  async function processMailbox(sid) {
    const self = sessionKey(sid)
    let items
    try { items = await listEnvelopes('claude') } catch { return }
    for (const item of items) {
      const env = item.envelope
      if (!env || typeof env !== 'object') continue
      if (env.kind === 'receipt' && env.toId !== self) continue
      if (env.kind !== 'request' && env.kind !== 'receipt') continue
      const hold = await claim('claude', item.path)
      if (!hold) continue
      try {
        if (env.kind === 'request') {
          if (runtimeOf(env.toId) !== 'claude') { await hold.discard(); continue }
          if (env.toId === self) {
            // session.send only reaches another live peer; a -p session is not
            // a peer of itself. Use the official background prompt route for
            // mail addressed to this session. It resolves once the new turn
            // starts, so register the request before any later turn.complete.
            // wait:false = steering input: enter the running turn at its next
            // step instead of waiting for a new turn. Receipts stay queued.
            const submitted = await host.promptSubmit({ text: env.text, asUser: true, wait: false })
            if (submitted?.drop) {
              await ledger.updateRequest(env.requestId, { status: 'failed', finishedAt: Date.now(), reason: '宿主未交付：' + String(submitted.drop) }, { ifStatusIn: ['queued', 'anchored'] })
              await hold.discard()
              continue
            }
            stateFor(sid).pending.add(env.requestId)
            const req = await ledger.getRequest(env.requestId)
            if (req && req.expectReply === false) await ledger.updateRequest(req.id, { status: 'delivered', finishedAt: Date.now() }, { ifStatusIn: ['queued', 'anchored'] })
            else await ledger.updateRequest(env.requestId, { status: 'accepted' }, { ifStatusIn: ['queued', 'anchored'] })
            await hold.discard()
          } else {
            // Other live Claude hosts use the official programmatic send. The
            // receiving session's session.receive hook tracks the turn.
            const sent = await host.send({ to: { sessionId: rawIdOf(env.toId) }, text: env.text })
            if (sent?.isDelivered) {
              const req = await ledger.getRequest(env.requestId)
              if (req && req.expectReply === false) await ledger.updateRequest(req.id, { status: 'delivered', finishedAt: Date.now() }, { ifStatusIn: ['queued', 'anchored'] })
              else await ledger.updateRequest(env.requestId, { status: 'accepted' }, { ifStatusIn: ['queued', 'anchored'] })
              await hold.discard()
            } else {
              await ledger.updateRequest(env.requestId, { status: 'failed', finishedAt: Date.now(), reason: '宿主未交付：' + String(sent?.reason ?? '未知原因') }, { ifStatusIn: ['queued', 'anchored'] })
              await hold.discard()
            }
          }
        } else {
          // Only the origin session may make its own transcript continue. Other
          // live Claude sessions leave this envelope for that session's timer.
          const submitted = host.promptSubmit({ text: env.text })
          await submitted
          await hold.discard()
        }
      } catch (e) {
        try { await hold.release() } catch {}
        throw e
      }
    }
  }

  async function pollPeerWatches() {
    if (!peerWatches.size) return
    for (const watch of [...peerWatches.values()]) {
      if (!peerWatches.has(watch.requestId)) continue
      let out
      try { out = await rpc('peer.poll', { file: watch.file, requestId: watch.requestId, offset: watch.offset, seen: watch.seen }) }
      catch (error) { lastTickError = errorText(error); continue }
      watch.offset = out.offset
      watch.seen = Boolean(out.seen)
      if (out.done) {
        peerWatches.delete(watch.requestId)
        await ledger.updateRequest(watch.requestId, { status: 'completed', finishedAt: Date.now(), reply: out.reply || '' })
        await forwardReceipts([{ request: { id: watch.requestId }, status: 'completed', reply: out.reply || '' }])
      } else if (Date.now() >= watch.deadline) {
        peerWatches.delete(watch.requestId)
        const reason = '等待 Claude 会话最终答复超时（120 秒）'
        await ledger.updateRequest(watch.requestId, { status: 'failed', finishedAt: Date.now(), reason })
        await forwardReceipts([{ request: { id: watch.requestId }, status: 'failed', reason }])
      }
    }
  }

  async function resumePeerWatches(sid) {
    const self = sessionKey(sid)
    const requests = await ledger.listRequests()
    for (const request of requests) {
      const watch = request.peerWatch
      if (request.status !== 'accepted' || !watch || request.from !== self) continue
      if (!watch.file || !Number.isFinite(watch.offset) || peerWatches.has(request.id)) continue
      peerWatches.set(request.id, { requestId: request.id, file: watch.file, offset: watch.offset, seen: false, deadline: Number(watch.deadline) || Date.now() + PEER_REPLY_TIMEOUT_MS })
    }
  }

  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const sid = await host.sessionId()
      if (lastId && lastId !== sid) await removePresence('claude', sessionKey(lastId)).catch(() => {})
      lastId = sid
      const st = stateFor(sid)
      if (!peerResumeSids.has(sid)) { peerResumeSids.add(sid); try { await resumePeerWatches(sid) } catch {} }
      await publish(sid)
      const level = await ledger.levelOf(sessionKey(sid))
      let linkTarget = null
      try { linkTarget = (await ledger.getLink())?.target?.id || null } catch {}
      // Also invalidate on the first tick after session.start: MCP tools may
      // not be ready when session.start calls invalidate, and the first model
      // step of a resumed session was observed to check old withheld offers.
      if (st.lastLevelSeen !== level || st.lastLinkSeen !== linkTarget) await invalidateOffers()
      st.lastLevelSeen = level
      st.lastLinkSeen = linkTarget
      await processMailbox(sid)
      await pollPeerWatches()
      lastTickError = ''
    } catch (e) { lastTickError = errorText(e) } finally { ticking = false }
  }

  // One receipt per origin. Read receiptSentAt before sending (dedupe); several
  // finished requests for the same origin in one settle become one wake-up.
  async function forwardReceipts(entries) {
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
        ? receiptText(first, group[0].status, group[0].reply, group[0].reason)
        : mergedReceiptText(group)
      try {
        await enqueue(runtimeOf(first.from), {
          kind: 'receipt', requestId: first.id, requestIds: ids, fromId: first.to, toId: first.from, text,
        })
      } catch { continue }
      const at = Date.now()
      for (const entry of group) await ledger.updateRequest(entry.request.id, { receiptSentAt: at })
      delivered += group.length
    }
    return delivered
  }

  async function forwardReceipt(request, status, reply, reason) {
    await forwardReceipts([{ request, status, reply, reason }])
  }

  async function settleTurn(e) {
    const sid = await host.sessionId()
    const self = sessionKey(sid)
    const st = stateFor(sid)
    const receipts = []
    for (const id of [...st.pending]) {
      st.pending.delete(id)
      const request = await ledger.getRequest(id)
      if (!request || request.to !== self || TERMINAL.has(request.status)) continue
      let status, reason = null
      if (e.reason === 'answer') status = 'completed'
      else if (e.reason === 'aborted') { status = 'stopped'; reason = '目标当前轮被停止' }
      else if (e.reason === 'refusal') { status = 'failed'; reason = '目标拒绝了这个请求' }
      else { status = 'failed'; reason = '目标执行出错' }
      // Keep the final reply on the request too: cross-device callers cannot
      // receive the normal receipt envelope (their origin is `device:…`), so
      // the device handler waits on this record and returns the reply itself.
      const reply = status === 'completed' ? String(e.answer ?? '') : undefined
      const updated = await ledger.updateRequest(request.id, { status, finishedAt: Date.now(), reason, ...(reply !== undefined ? { reply } : {}) }, { ifStatusIn: ['queued', 'anchored', 'accepted'] })
      if (!updated.changed) continue
      const final = updated.request || request
      if (final.expectReply !== false) {
        receipts.push({ request: final, status, reply: status === 'completed' ? e.answer : undefined, reason })
      }
    }
    if (receipts.length) {
      try { await forwardReceipts(receipts) } catch {}
    }
  }

  async function deliverPeerFromClaude(rec, e, auth) {
    const requestId = 'req-' + randomUUID()
    const fromTitle = await senderTitle(auth.sid)
    const rawId = rec.rawId || rawIdOf(rec.id)
    const expectReply = e.expect_reply !== false
    const text = '【跨会话消息 · 来自另一个主会话】\n'
      + 'request_id: ' + requestId + '\n'
      + '来自: ' + fromTitle + ' (' + auth.key + ')\n'
      + '说明: 这不是当前用户的发言，是另一个主会话发来的消息；本条通过 Claude Code 本机跨会话 socket 投递，你正常完成这一轮即可。\n'
      + '---\n' + e.message
    let cursor = null
    if (expectReply) {
      try { cursor = await rpc('peer.transcriptCursor', { sessionId: rawId }) } catch {}
    }
    const watching = Boolean(expectReply && cursor)
    let sent
    try { sent = await rpc('peer.send', { sessionId: rawId, message: text }) }
    catch (error) { return { ok: false, error: errorText(error) } }
    if (!sent?.delivered) return { ok: false, error: 'helper 未确认 peer 投递。' }
    const watchEntry = watching ? { file: cursor.file, offset: cursor.offset, deadline: Date.now() + PEER_REPLY_TIMEOUT_MS } : null
    try {
      await ledger.createRequest({ id: requestId, from: auth.key, fromTitle, to: rec.id, toTitle: rec.title || '（未命名目标会话）', expectReply: watching })
      await ledger.updateRequest(requestId, { status: watching ? 'accepted' : 'delivered', peerWatch: watchEntry, finishedAt: watching ? undefined : Date.now() })
    } catch {}
    if (watching) {
      peerWatches.set(requestId, { requestId, ...watchEntry, seen: false })
      return { ok: true, out: {
        status: 'accepted', to: rec.id, request_id: requestId,
        via: 'claude-peer-socket', peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
        reply_receipt: 'auto',
        note: '请求已通过 Claude Code 原生跨会话 socket 投递；完成后宿主会把最终答复作为回执送到本会话，不用轮询或重发。',
      } }
    }
    return { ok: true, out: {
      status: 'delivered', to: rec.id, request_id: requestId,
      via: 'claude-peer-socket', peer: { pid: sent.pid ?? null, entrypoint: sent.entrypoint ?? null },
      expects_reply: expectReply, reply_receipt: 'none',
      note: '已通过 Claude Code 原生跨会话 socket 投递到被占用的 Claude 会话；未找到可跟踪的 transcript，无法自动回执，回复在目标会话里。',
    } }
  }

  async function taskHandler(e) {
    const bad = onlyKnownFields(e, TASK_FIELDS)
    if (bad) return fail('未知参数：' + bad)
    if (typeof e.to !== 'string' || !e.to.trim()) return fail('to 必须是非空字符串。')
    if (typeof e.message !== 'string' || !e.message.trim()) return fail('message 必须是非空字符串。')
    if (e.expect_reply !== undefined && typeof e.expect_reply !== 'boolean') return fail('expect_reply 必须是布尔值。')
    const sharedFiles = []
    if (e.files !== undefined) {
      if (!Array.isArray(e.files) || e.files.length > 20) return fail('files 必须是绝对路径字符串数组，最多 20 个。')
      for (const raw of e.files) {
        if (typeof raw !== 'string' || !raw.trim()) return fail('files 的每一项都必须是非空路径字符串。')
        const p = raw.trim()
        if (!p.startsWith('/')) return fail('files 只接受绝对路径（同一台电脑，接收方直接按路径读）：' + p)
        sharedFiles.push(p)
      }
    }
    const auth = await authz('contact')
    if (!auth) return fail('当前 Claude 会话没有「联络」或「管理」授权，未发送。')
    // Cross-device task: ask the local DSH host to route it through the device
    // fabric (same request language); the remote device resolves its local session.
    // Files stay as paths for the DSH side to stream; do not append the local
    // 'same-machine' path block (those paths do not exist on the remote device).
    if (e.device !== undefined) {
      if (typeof e.device !== 'string' || !e.device.trim()) return fail('device 必须是另一台设备的名字或设备 ID。')
      let fromCwd = ''
      try { fromCwd = await host.cwd() } catch {}
      const fromTitle = await senderTitle(auth.sid, basename(fromCwd) || 'Claude 主会话')
      try {
        const out = await rpc('relay.task', { fromId: auth.key, fromTitle, fromCwd, args: withoutHostFields(e) })
        return out
      } catch (err) { return { status: 'failed', reason: '经 DSH 跨设备发送失败：' + errorText(err) } }
    }
    if (sharedFiles.length) e = { ...e, message: e.message + '\n\n【同机文件路径 · 未复制，可直接读取】\n' + sharedFiles.map(p => '- ' + p).join('\n') }
    const target = await resolveTarget(e)
    if (!target.ok) return target.out
    const rec = target.record
    if (rec.id === auth.key) return fail('不能把 session_task 发给自己；请直接执行。')
    if (!isKey(rec.id)) return fail('目标 ID 无法识别。')
    if (rec.archived) return { status: 'unreachable', to: rec.id, reason: '目标已归档；归档会话不接新任务。' }
    // A DSH target with no live Agent is resumed by the DSH side when the
    // queued request is delivered, so let it through here instead of refusing.
    if (rec.live === false && rec.runtime !== 'dsh') {
      if (Array.isArray(rec.occupied_by) && rec.occupied_by.length) {
        const peer = await deliverPeerFromClaude(rec, e, auth)
        if (peer.ok) return peer.out
        return { status: 'unreachable', to: rec.id, reason: '目标被外部 Claude 进程占用，但 Claude peer socket 投递失败：' + peer.error, hint: '可先在该 Claude 桌面端检查会话，或退出占用进程后再 resume。' }
      }
      return { status: 'unreachable', to: rec.id, reason: '目标当前没有活进程。可以先用 session_manage 的 resume 恢复（保留授权），再发任务。' }
    }
    const expectReply = e.expect_reply !== false
    const requestId = 'req-' + randomUUID()
    const fromTitle = await senderTitle(auth.sid)
    await ledger.createRequest({ id: requestId, from: auth.key, fromTitle, to: rec.id, toTitle: rec.title || '（未命名目标会话）', expectReply })
    try {
      await enqueue(runtimeOf(rec.id), { kind: 'request', requestId, fromId: auth.key, toId: rec.id,
        text: requestText(requestId, fromTitle, auth.key, e.message) })
    } catch (err) {
      await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: '入队失败：' + errorText(err) })
      return fail('请求入队失败：' + errorText(err))
    }
    return { status: 'accepted', request_id: requestId, to: rec.id,
      note: expectReply ? '请求已接受；不用轮询，完成后宿主会自动给本会话投递一次可见回执。' : '请求已接受，不要求答复。' }
  }

  async function createCwdFor(workspace) {
    if (workspace === undefined) {
      try { const cwd = await host.cwd(); if (typeof cwd === 'string' && cwd.startsWith('/')) return { ok: true, cwd } } catch {}
      return { ok: false, out: fail('无法读取当前会话的工作区；请给 workspace 绝对路径。') }
    }
    if (typeof workspace !== 'string' || !workspace.trim()) return { ok: false, out: fail('workspace 必须是非空路径或工作区名。') }
    const value = workspace.trim()
    if (value.startsWith('/')) return { ok: true, cwd: value }
    const q = norm(value)
    const rows = await readAll()
    const seen = new Set()
    const matching = rows.filter(r => {
      if (!r.cwd || seen.has(r.cwd)) return false
      const hit = [r.cwd, basename(r.cwd), r.workspacePath].some(v => q && norm(v).includes(q))
      if (hit) seen.add(r.cwd)
      return hit
    })
    if (!matching.length) return { ok: false, out: fail('找不到工作区「' + value + '」；请用已存在目录的绝对路径。') }
    if (seen.size > 1) return { ok: false, out: { status: 'needs_user', reason: 'workspace 匹配多个目录；请给绝对路径。没有创建会话。', candidates: [...seen].slice(0, 8) } }
    return { ok: true, cwd: matching[0].cwd }
  }

  async function manageCreateClaude(e, auth) {
    if (e.mode !== undefined) return { status: 'unsupported', reason: 'Claude Code 没有与 DSH agent preset 同义的独立模式；没有创建会话。执行权限用 permission（permissionMode）。' }
    if (e.provider !== undefined) return { status: 'unsupported', reason: 'Claude Code 的会话创建不接收 DSH 式的 provider 参数；没有创建会话。' }
    if (e.runtime !== undefined && e.runtime !== 'claude') return { status: 'unsupported', reason: 'Claude 管理插件本版只在 Claude 宿主执行 create（省略 runtime 即 Claude）；没有创建 DSH 会话。' }
    if (e.message !== undefined && (typeof e.message !== 'string' || !e.message.trim())) return fail('message 不能为空字符串。')
    if (e.expect_reply !== undefined && typeof e.expect_reply !== 'boolean') return fail('expect_reply 必须是 true 或 false。')
    for (const key of ['title', 'model', 'reasoning_effort']) {
      if (e[key] !== undefined && (typeof e[key] !== 'string' || !e[key].trim())) return fail(key + ' 必须是非空字符串。')
    }
    const access = e.access === undefined ? 'none' : e.access
    if (typeof access !== 'string' || (access !== 'none' && !LEVELS.includes(access))) return fail('access 只能是 none、contact 或 manage。')
    if (auth.linked && access !== 'none') return fail('随行权不能给新会话转授权限；access 只能是 none。')
    if ((LEVEL_RANK[access] ?? 99) > (LEVEL_RANK[auth.level] ?? 0)) return fail('access 不能高于自己的当前档位。')
    if (e.permission !== undefined && (typeof e.permission !== 'string' || !e.permission.trim())) return fail('permission 必须是非空字符串。')
    const settings = await ledger.getSettings()
    const ceilingMode = CREATED_SESSION_PERMISSION_MODES[settings.createdSessionPermission]
    if (!ceilingMode) return fail('用户的默认创建权限设置无法识别：' + String(settings.createdSessionPermission))
    const permissionSource = e.permission === undefined ? 'plugin_setting' : 'explicit'
    const permissionMode = e.permission === undefined ? ceilingMode : e.permission.trim()
    if (!CLAUDE_PERMISSION_MODES.includes(permissionMode)) return { status: 'unsupported', reason: 'permission 不是已知的 Claude permissionMode；没有创建会话。' }
    const requestedBoundary = CLAUDE_MODE_BOUNDARY[permissionMode]
    const ceilingBoundary = CLAUDE_MODE_BOUNDARY[ceilingMode]
    if (!requestedBoundary || !ceilingBoundary || !boundaryWithin(ceilingBoundary, requestedBoundary)) {
      return { status: 'needs_user', requested_permission: permissionMode, configured_created_session_permission: settings.createdSessionPermission,
        reason: '请求的 Claude permissionMode「' + permissionMode + '」高于用户在插件设置「管理会话创建的会话的默认权限」中允许的上限（' + ceilingMode + '）。没有创建会话。请降低 permission，或让用户在设置的会话管理里调整这个默认权限。' }
    }
    const cwdRes = await createCwdFor(e.workspace)
    if (!cwdRes.ok) return cwdRes.out

    let entrypoint = ''
    try {
      const envOut = await host.processRun(['node', '-e', 'process.stdout.write(String(process.env.CLAUDE_CODE_ENTRYPOINT || ""))'], { timeoutMs: 4000 })
      entrypoint = String(envOut?.stdout || '').trim()
    } catch {}
    // Every created Claude session is an official background main session
    // (claude --bg) with a desktop local index record. We no longer create
    // desktop-native sessions: those need the user present in Claude Desktop,
    // arrive as proposal cards, may hit deferred peer messages when their
    // permission mode is unknown, and cannot be deleted while the app holds
    // their process. Background sessions work for WeChat immediately and are
    // owned by our admin daemon (so switch+delete_self can remove them).
    const desktopEntry = /desktop/i.test(entrypoint)

    const payload = { cwd: cwdRes.cwd }
    // Internal marker: helper/rpc.js rejects desktop admin.create unless this
    // flag is set by the plugin itself (a model's direct Bash call has none).
    if (desktopEntry) payload.__desktopCrossSession = true
    if (e.title !== undefined) payload.title = e.title.trim()
    if (e.model !== undefined) payload.model = e.model.trim()
    if (e.reasoning_effort !== undefined) payload.effort = e.reasoning_effort.trim()
    if (permissionMode !== undefined) payload.permissionMode = permissionMode
    let created
    try { created = await rpc('admin.create', payload) } catch (err) {
      if (err?.code === 'WORKSPACE_NOT_TRUSTED') return { status: 'needs_user', reason: errorText(err) }
      return fail('创建 Claude 会话失败：' + errorText(err))
    }
    if (!created || created.status !== 'completed' || !created.session?.id) return created || fail('Claude admin 没有返回新会话。')
    adminRowsAt = 0
    const requested = { runtime: 'claude', workspace: cwdRes.cwd, permission: permissionMode, permission_source: permissionSource }
    for (const key of ['title', 'model', 'reasoning_effort', 'access']) if (e[key] !== undefined) requested[key] = e[key]
    const actual = { ...created.actual, runtime: 'claude', cwd: created.actual?.cwd || cwdRes.cwd, permission: permissionMode, permission_source: permissionSource, access }
    const desktopFallbackNote = desktopEntry ? '新会话是 Claude Code 后台主会话（claude --bg），已写入桌面端 local 索引，桌面侧栏可见。微信里可直接接着聊；若要在 Claude Desktop 打开它，先 session_manage stop 再打开（后台进程占用会让桌面端报 session_held_by_background）。' : ''
    const meta = { session_id: created.session.id, requested, actual, init: created.init || null, ...(desktopEntry ? { via: 'background_desktop_indexed' } : {}) }
    if (access !== 'none') {
      try {
        await ledger.grantBySession({ from: auth.key, to: created.session.id, level: access, sourceSession: auth.key })
        await invalidateOffers()
      } catch (err) {
        return { status: 'failed', reason: 'Claude 会话已创建，但授予访问档位失败：' + errorText(err), ...meta }
      }
    }
    if (e.message === undefined) return { status: 'completed', ...meta, ...(desktopFallbackNote ? { note: desktopFallbackNote } : {}) }
    const expectReply = e.expect_reply !== false
    const requestId = 'req-' + randomUUID()
    const fromTitle = await senderTitle(auth.sid)
    await ledger.createRequest({ id: requestId, from: auth.key, fromTitle, to: created.session.id,
      toTitle: created.session.title || e.title || '（未命名新会话）', expectReply })
    try {
      await enqueue('claude', { kind: 'request', requestId, fromId: auth.key, toId: created.session.id,
        text: requestText(requestId, fromTitle, auth.key, e.message) })
    } catch (err) {
      await ledger.updateRequest(requestId, { status: 'failed', finishedAt: Date.now(), reason: '入队失败：' + errorText(err) })
      return { status: 'failed', ...meta, request_id: requestId, reason: '会话已创建，但首条请求入队失败：' + errorText(err) }
    }
    return { status: 'accepted', ...meta, request_id: requestId, to: created.session.id,
      note: '新 Claude 会话已创建并附上首条请求；不用轮询，完成后宿主会自动投递一次可见回执。' + (desktopFallbackNote ? ' ' + desktopFallbackNote : '') }
  }

  async function manageOnDsh(e, auth) {
    let fromCwd = ''
    try { fromCwd = await host.cwd() } catch {}
    const fromTitle = await senderTitle(auth.sid, basename(fromCwd) || 'Claude 主会话')
    try {
      const out = await rpc('relay.manage', { fromId: auth.key, fromTitle, fromCwd, args: withoutHostFields(e) })
      adminRowsAt = 0
      return out
    } catch (err) { return { status: 'failed', reason: '经 DSH 管理失败：' + errorText(err) } }
  }

  async function manageLifecycle(e, auth) {
    const action = e.action
    const target = await resolveTarget(e)
    if (!target.ok) return target.out
    const rec = target.record
    if (action === 'delete' && rec.id === auth.key) return fail('不能删除当前正在执行 session_manage 的会话自己。')
    if (action === 'release' && rec.id === auth.key) return { status: 'needs_user', to: rec.id, released: false, reason: '不能 release 当前正在处理这个调用的会话本身；请从另一个管理会话操作。' }
    if (rec.runtime === 'dsh') return await manageOnDsh({ ...e, to: rec.id }, auth)
    if (rec.runtime !== 'claude') return { status: 'unsupported', to: rec.id, reason: '不支持的 runtime。' }
    try {
      const out = await rpc('admin.' + action, { sessionId: rec.rawId })
      adminRowsAt = 0
      if (action === 'delete' && out?.status === 'completed') {
        try { await ledger.revokeAllByUser({ target: rec.id }) } catch {}
        await invalidateOffers()
      }
      if (out && typeof out === 'object' && !out.to) out.to = rec.id
      return out
    } catch (err) { return { status: 'failed', to: rec.id, reason: 'Claude ' + action + ' 失败：' + errorText(err) } }
  }

  async function manageHandler(e) {
    const bad = onlyKnownFields(e, MANAGE_FIELDS)
    if (bad) return fail('未知参数：' + bad)
    const action = e.action
    if (typeof action !== 'string') return fail('缺少 action。')
    const auth = (await authz('manage')) || (await authzLinked(action))
    if (!auth) return fail('当前 Claude 会话没有「管理」授权。')
    // `auth.linked` is set only on the authzLinked path; a manage-level
    // session can also be the current WeChat target, so check the link here.
    let linkedToWechat = Boolean(auth.linked)
    if (!linkedToWechat) {
      try { const link = await ledger.getLink(); linkedToWechat = link?.target?.id === auth.key } catch {}
    }
    // Cross-device management: hand it to the local DSH host, whose device
    // fabric routes to the paired device (WeChat-bound actions stay local).
    if (e.device !== undefined) {
      if (['switch', 'delete_self', 'send_file'].includes(action)) return fail('微信连接与文件发送只在本机，不能跨设备执行 ' + action + '。')
      return await manageOnDsh(e, auth)
    }
    if (action === 'switch' || action === 'delete_self' || action === 'send_file') return await manageOnDsh(e, auth)
    if (action === 'list_workspaces' || action === 'rename' || action === 'search') return await manageOnDsh(e, auth)
    if (action === 'list') {
      const allRows = await readAll()
      let rows = allRows
      if (e.runtime !== undefined) {
        if (e.runtime !== 'dsh' && e.runtime !== 'claude') return { status: 'unsupported', reason: 'runtime 只能是 dsh 或 claude。' }
        rows = rows.filter(r => r.runtime === e.runtime)
      }
      if (e.include_archived !== true) rows = rows.filter(r => !r.archived)
      if (e.workspace !== undefined) rows = rows.filter(r => workspaceMatches(r, e.workspace))
      if (e.query !== undefined) { const q = norm(e.query); rows = rows.filter(r => [r.id, r.title, r.cwd, r.workspacePath, r.runtime].some(v => norm(v).includes(q))) }
      const limit = e.limit === undefined ? 50 : e.limit
      const offset = e.offset === undefined ? 0 : e.offset
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) return fail('limit 必须是 1–200 的整数。')
      if (!Number.isSafeInteger(offset) || offset < 0) return fail('offset 必须是非负整数。')
      const levels = await ledger.levels()
      const sessions = rows.slice(offset, offset + limit).map(r => publicSession(r, levels.get(r.id) || 'none'))
      const next = offset + sessions.length
      // The current WeChat target also sees the same numbered visit list and
      // back stack as the /list command (titles refreshed from live rows).
      const wechatExtras = {}
      if (linkedToWechat) {
        try {
          const link = await ledger.getLink()
          const byId = new Map(allRows.map(r => [r.id, r]))
          const rawRecent = Array.isArray(link?.recent) && link.recent.length ? link.recent : (link?.target?.id ? [link.target] : [])
          const wechatRecent = rawRecent.slice(0, 20).map((entry, i) => {
            const rec = byId.get(entry.id)
            const item = { n: i + 1, id: entry.id, title: rec?.title || entry.title || '（未命名）', runtime: entry.runtime || rec?.runtime || '' }
            if (entry.id === link?.target?.id) item.current = true
            return item
          })
          if (wechatRecent.length) wechatExtras.wechat_recent = wechatRecent
          const stack = Array.isArray(link?.history) ? link.history : []
          const top = stack[stack.length - 1]
          wechatExtras.wechat_back = top?.id ? { id: top.id, title: byId.get(top.id)?.title || top.title || '（未命名）', runtime: top.runtime || byId.get(top.id)?.runtime || '' } : null
        } catch {}
      }
      return { status: 'completed', your_access: auth.level, ...wechatExtras, sessions, total: rows.length, offset, limit, ...(next < rows.length ? { truncated: true, next_offset: next } : {}) }
    }
    if (action === 'status' || action === 'grant' || action === 'revoke' || action === 'list_access') {
      if (action === 'list_access' && e.to === undefined) {
        const levels = await ledger.levels()
        return { status: 'completed', grants: await ledger.listGrants({}), effective_levels: Object.fromEntries(levels) }
      }
      // status without `to` means the current WeChat target; DSH's manageStatus
      // implements that, so forward instead of demanding `to` here.
      if (action === 'status' && (e.to === undefined || e.to === null || e.to === '')) return await manageOnDsh(e, auth)
      const target = await resolveTarget(e)
      if (!target.ok) return target.out
      const rec = target.record
      if (action === 'status') {
        const requests = (await ledger.listRequests()).filter(r => r.to === rec.id && ACTIVE.has(r.status))
        return { status: 'completed', session: publicSession(rec, await ledger.levelOf(rec.id)), pending_requests: requests }
      }
      if (action === 'list_access') {
        return { status: 'completed', target: rec.id, effective_level: await ledger.levelOf(rec.id), grants: await ledger.listGrants({ target: rec.id }) }
      }
      if (e.to === auth.key) return fail('不能给自己授权。')
      if (action === 'grant') {
        if (!LEVELS.includes(e.level)) return fail('level 必须是 contact 或 manage。')
        try {
          const out = await ledger.grantBySession({ from: auth.key, to: rec.id, level: e.level, sourceSession: auth.key })
          await invalidateOffers()
          return { status: 'completed', changed: out.changed, to: rec.id, level: e.level, grant: out.grant }
        } catch (err) { return fail(errorText(err)) }
      }
      try {
        const out = await ledger.revokeBySession({ from: auth.key, to: rec.id })
        await invalidateOffers()
        return { status: 'completed', to: rec.id, revoked: out.revoked }
      } catch (err) { return fail(errorText(err)) }
    }
    if (action === 'create') {
      const out = e.runtime === 'dsh' ? await manageOnDsh(e, auth) : await manageCreateClaude(e, auth)
      // From the WeChat-linked session, one create call should also move the
      // link: the user's ask is "create a session and switch there".
      if (linkedToWechat && out && typeof out === 'object' && out.session_id && (out.status === 'completed' || out.status === 'accepted')) {
        let sw = null
        for (let attempt = 0; attempt < 12; attempt += 1) {
          try { sw = await manageOnDsh({ action: 'switch', to: String(out.session_id) }, auth) } catch (err) { sw = { status: 'failed', reason: errorText(err) } }
          if (sw?.status === 'completed') break
          if (!/没有活进程/.test(String(sw?.reason || ''))) break
          await new Promise(resolve => setTimeout(resolve, 300))
        }
        if (sw?.status === 'completed') {
          return { ...out, switched: true, switch_changed: Boolean(sw.changed), ...(sw.link_target ? { link_target: sw.link_target } : {}),
            note: (out.note ? out.note + ' ' : '') + '当前会话是微信连接目标，已自动把微信切到新会话（下一条微信消息会发给它）。' }
        }
        return { ...out, switched: false, switch_error: sw?.reason || sw?.status || '切换失败' }
      }
      return out
    }
    if (['stop', 'release', 'resume', 'archive', 'unarchive', 'delete'].includes(action)) return await manageLifecycle(e, auth)
    return fail('未知 action。')
  }

  on('session.start', async ($, e, next) => {
    host = {
      sessionId: () => $.session.id(),
      cwd: () => $.session.cwd(),
      messages: (args) => $.session.messages(args),
      send: (args) => $.session.send(args),
      promptSubmit: (args) => $.prompt.submit(args),
      invalidate: (name) => $.ui.invalidate(name),
      processRun: (argv, init) => $.process.run(argv, init),
      pluginRoot: $.plugin.root,
    }
    try {
      if (!registered) {
        registered = true
        await $.tool.register({ name: TASK, description: taskDescription, inputSchema: taskSchema, isDeferred: false })
        await $.tool.register({ name: MANAGE, description: manageDescription, inputSchema: manageSchema, isDeferred: false })
        await $.tool.register({ name: WS, description: workspacesDescription, inputSchema: workspacesSchema, isDeferred: false })
      }
    } catch (err) { lastTickError = errorText(err) }
    // A resumed session may reuse the previously sent tool list. Ask the engine
    // to re-evaluate offers from the ledger before its first model step.
    try { await invalidateOffers() } catch {}
    try {
      const sid = await $.session.id()
      lastId = sid
      await publish(sid)
    } catch {}
    if (!timer) {
      try { timer = $.clock.every(TICK_MS, () => { void tick() }) } catch {}
    }
    return next(e)
  })

  // The plugin registers early enough to conditionally offer the tools. The
  // grant ledger is the only switch: no separate "enabled" flag can drift.
  on('tool.offer', async ($, e, next) => {
    const leaf = e.tool === FULL_TASK ? TASK : e.tool === FULL_MANAGE ? MANAGE : e.tool === FULL_WS ? WS : null
    if (!leaf) return next(e)
    let offered = false
    try {
      if (e.agentId === undefined) {
        const st = stateFor(await $.session.id())
        const sid = await $.session.id()
        const level = await ledger.levelOf(sessionKey(sid))
        offered = (LEVEL_RANK[level] ?? 0) >= (LEVEL_RANK[NEEDED.get(leaf)] ?? 99)
        if (!offered && leaf === MANAGE) {
          try { const link = await ledger.getLink(); offered = link?.target?.id === sessionKey(sid) } catch {}
        }
        if (e.for === 'list') {
          const previous = st.offered.get(leaf)
          st.offered.set(leaf, offered)
          // The first evaluation in this process can differ from a list persisted
          // in an earlier CLI process (resume after grant or revoke). The outer
          // result must carry breakPromptCache or the change waits for compaction.
          if (previous === undefined || previous !== offered) return { isOffered: offered, breakPromptCache: true }
        }
      }
    } catch {}
    return { isOffered: offered }
  })

  on('tool.call', { tool: FULL_TASK }, async ($, e) => {
    try { return ok(await taskHandler(e)) } catch (err) { return ok(fail(errorText(err))) }
  })

  on('tool.call', { tool: FULL_MANAGE }, async ($, e) => {
    try { return ok(await manageHandler(e)) } catch (err) { return ok(fail(errorText(err))) }
  })

  on('tool.call', { tool: FULL_WS }, async ($, e) => {
    try {
      const auth = await authz('contact')
      if (!auth) return ok(fail('当前 Claude 会话没有「联络」或「管理」授权。'))
      return ok(await manageOnDsh({ action: 'list_workspaces', brief: e.brief === false ? false : true }, auth))
    } catch (err) { return ok(fail(errorText(err))) }
  })

  on('session.receive', async ($, e, next) => {
    try {
      if (e.agentId === undefined) {
        const id = parseRequest(e.text)
        if (id) {
          const sid = await $.session.id()
          const req = await ledger.getRequest(id)
          if (req && req.to === sessionKey(sid)) stateFor(sid).pending.add(id)
        }
      }
    } catch {}
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    try { if (e.agentId === undefined) { const sid = await $.session.id(); stateFor(sid).currentTurn = e.turnId } } catch {}
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    try { if (e.agentId === undefined) await settleTurn(e) } catch {}
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    try { await removePresence('claude', sessionKey(e.sessionId)) } catch {}
    return next(e)
  })
}
