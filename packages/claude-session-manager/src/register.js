// All model-visible instructions live in these tool descriptions. An
// unauthorised Claude session is offered neither tool and has no plugin prompt.
const TASK = 'session_task'
const MANAGE = 'session_manage'
const FULL_TASK = 'mcp__session-manager__session_task'
const FULL_MANAGE = 'mcp__session-manager__session_manage'
const NEEDED = new Map([[TASK, 'contact'], [MANAGE, 'manage']])
const LEVEL_RANK = { none: 0, contact: 1, manage: 2 }
const ACTIVE = new Set(['queued', 'anchored', 'accepted'])
const TERMINAL = new Set(['completed', 'stopped', 'failed', 'delivered'])
const TICK_MS = 1200
const MAX_REPLY = 12000
// Claude's mods sandbox forbids Node imports. The bundled core is reached
// through a tiny Node helper invoked by the host; the model never sees it.
const RUNTIMES = ['dsh', 'claude']
const LEVELS = ['contact', 'manage']
let host = null
let localUuidCounter = 0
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
  const out = await host.processRun(['node', host.pluginRoot + '/helper/rpc.js'], {
    stdin: JSON.stringify({ method, args }), timeoutMs: 15000,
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
  levelOf: key => rpc('ledger.levelOf', { key }),
  listGrants: (options = {}) => rpc('ledger.listGrants', { options }),
  listRequests: () => rpc('ledger.listRequests'),
  getRequest: id => rpc('ledger.getRequest', { id }),
  createRequest: record => rpc('ledger.createRequest', { record }),
  updateRequest: (id, patch, options = {}) => rpc('ledger.updateRequest', { id, patch, options }),
  grantBySession: input => rpc('ledger.grantBySession', { input }),
  revokeBySession: input => rpc('ledger.revokeBySession', { input }),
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

function parseRequest(text) {
  if (typeof text !== 'string' || !text.includes('【跨会话请求 · 来自另一个主会话】')) return null
  const id = /^request_id: (req-[a-zA-Z0-9-]+)\s*$/m.exec(text)
  if (!id) return null
  return id[1]
}

const taskDescription = '向另一个主会话（DSH 或 Claude Code，可跨工作区）发一条具体请求或告知。to 用稳定 ID 或唯一标题；结果模糊会返回 candidates 且不发送。expect_reply 默认 true：接受后不用轮询、不重发，宿主会在目标完成这一轮后自动给发起会话投递一次可见回执。expect_reply=false 只投递，不等待答复。'
const manageDescription = '管理已授权给你的主会话（DSH 或 Claude Code）；一次只做一个 action。list 可按 query/workspace/runtime 查主会话；status(to)；create 一次设置工作区、标题、模式、权限、模型、provider、推理等级并可附首条请求；stop 只停当前一轮；resume 恢复没有活进程的会话；archive/unarchive；delete；grant(to,level=contact|manage) 转授不能超过自己且不能给自己；revoke(to) 只动自己发出的授权；list_access。宿主未实现的动作会明确返回 unsupported，不能改已有会话的设置。'

const taskSchema = {
  type: 'object',
  properties: {
    to: { type: 'string', description: '目标主会话的稳定 ID（如 dsh:... 或 claude:...）或唯一标题。' },
    message: { type: 'string', description: '要请目标做的具体事情或要告知的消息。' },
    expect_reply: { type: 'boolean', description: '是否等待目标完成后的最终答复；默认 true。' },
    workspace: { type: 'string', description: '可选：用工作区名或目录缩小按标题匹配的范围。' },
  },
  required: ['to', 'message'],
  additionalProperties: false,
}

const manageSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['list', 'status', 'create', 'stop', 'resume', 'archive', 'unarchive', 'delete', 'grant', 'revoke', 'list_access'] },
    to: { type: 'string', description: '目标主会话的稳定 ID 或唯一标题（大多数 action 必填）。' },
    workspace: { type: 'string', description: '工作区名或目录：按标题匹配目标时限定；list 时筛选；create 时指定新会话所在位置。' },
    query: { type: 'string', description: 'list：按标题、ID 或工作区筛选的子串。' },
    runtime: { type: 'string', description: 'list/create：dsh 或 claude；其他 runtime 返回 unsupported。' },
    include_archived: { type: 'boolean', description: 'list：是否也列出已归档会话。' },
    title: { type: 'string', description: 'create：新会话标题。' },
    mode: { type: 'string', description: 'create：该宿主的模式/agent preset。' },
    permission: { type: 'string', description: 'create：执行权限 preset；不能高于调用者自己的执行权限。' },
    model: { type: 'string', description: 'create：新会话模型。' },
    provider: { type: 'string', description: 'create：模型 provider（换 provider 时通常需同时给 model）。' },
    reasoning_effort: { type: 'string', description: 'create：推理等级。' },
    message: { type: 'string', description: 'create：创建后立即发一条首条请求（可选）。' },
    expect_reply: { type: 'boolean', description: 'create 的 message 是否要最终答复；默认 true。' },
    level: { type: 'string', enum: ['contact', 'manage'], description: 'grant：转授的档位，不能超过自己。' },
  },
  required: ['action'],
  additionalProperties: false,
}

const TASK_FIELDS = new Set(['to', 'message', 'expect_reply', 'workspace'])
const MANAGE_FIELDS = new Set(Object.keys(manageSchema.properties))
const RESERVED = new Set(['tool', 'tool_use_id', 'consent'])

function onlyKnownFields(args, allowed) {
  for (const key of Object.keys(args || {})) if (!RESERVED.has(key) && !allowed.has(key)) return key
  return null
}

export function register(on) {
  let timer = null
  let ticking = false
  let lastId = null
  let registered = false
  let lastTickError = ''
  const states = new Map()
  const titles = new Map()

  function stateFor(sid) {
    let st = states.get(sid)
    if (!st) { st = { pending: new Set(), currentTurn: null, offered: new Map(), lastLevelSeen: undefined }; states.set(sid, st) }
    return st
  }

  async function authz(needed) {
    const sid = await host.sessionId()
    const key = sessionKey(sid)
    const level = await ledger.levelOf(key)
    if ((LEVEL_RANK[level] ?? 0) < (LEVEL_RANK[needed] ?? 99)) return null
    return { sid, key, level }
  }

  function publicSession(rec, level) {
    return { id: rec.id, title: rec.title || null, cwd: rec.cwd || '', runtime: rec.runtime,
      workspace: rec.cwd ? basename(rec.cwd) : '', live: true, access: level }
  }

  async function readAll() {
    const out = []
    for (const runtime of RUNTIMES) {
      let rows = []
      try { rows = await readPresence(runtime) } catch {}
      for (const r of rows) out.push({ id: r.id, rawId: r.rawId || rawIdOf(r.id), title: r.title || null, cwd: r.cwd || '', runtime: r.runtime || runtime })
    }
    return out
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
      let hits = rows.filter(r => norm(r.title) === q && q)
      if (!hits.length) hits = rows.filter(r => r.title && norm(r.title).includes(q))
      if (!hits.length) return { ok: false, out: { status: 'unreachable', to: ref, reason: '没有找到匹配的活主会话：' + ref } }
      if (hits.length > 1) {
        return { ok: false, out: { status: 'needs_user', reason: '目标匹配多个主会话，需要更明确的稳定 ID 或 workspace 限定；没有发送任何消息。', candidates: hits.slice(0, 8).map(r => ({ id: r.id, title: r.title, cwd: r.cwd, runtime: r.runtime, live: true })), total_matches: hits.length } }
      }
      hit = hits[0]
    }
    return { ok: true, record: hit }
  }

  async function publish(sid) {
    try {
      const cwd = await host.cwd()
      if (!titles.has(sid)) {
        try {
          const rows = await host.messages({ last: 30 })
          if (Array.isArray(rows)) {
            for (const row of rows) {
              if (row?.role === 'user' && typeof row.text === 'string' && !row.text.includes('【跨会话')) {
                const t = oneLine(row.text).slice(0, 60)
                if (t) { titles.set(sid, t); break }
              }
            }
          }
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
            const submitted = await host.promptSubmit({ text: env.text, asUser: true })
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

  async function tick() {
    if (ticking) return
    ticking = true
    try {
      const sid = await host.sessionId()
      if (lastId && lastId !== sid) await removePresence('claude', sessionKey(lastId)).catch(() => {})
      lastId = sid
      const st = stateFor(sid)
      await publish(sid)
      const level = await ledger.levelOf(sessionKey(sid))
      if (st.lastLevelSeen !== undefined && st.lastLevelSeen !== level) await invalidateOffers()
      st.lastLevelSeen = level
      await processMailbox(sid)
      lastTickError = ''
    } catch (e) { lastTickError = errorText(e) } finally { ticking = false }
  }

  async function forwardReceipt(request, status, reply, reason) {
    const text = receiptText(request, status, reply, reason)
    await enqueue(runtimeOf(request.from), { kind: 'receipt', requestId: request.id, fromId: request.to, toId: request.from, text })
    await ledger.updateRequest(request.id, { receiptSentAt: Date.now() })
  }

  async function settleTurn(e) {
    const sid = await host.sessionId()
    const self = sessionKey(sid)
    const st = stateFor(sid)
    for (const id of [...st.pending]) {
      st.pending.delete(id)
      const request = await ledger.getRequest(id)
      if (!request || request.to !== self || TERMINAL.has(request.status)) continue
      let status, reason = null
      if (e.reason === 'answer') status = 'completed'
      else if (e.reason === 'aborted') { status = 'stopped'; reason = '目标当前轮被停止' }
      else if (e.reason === 'refusal') { status = 'failed'; reason = '目标拒绝了这个请求' }
      else { status = 'failed'; reason = '目标执行出错' }
      const updated = await ledger.updateRequest(request.id, { status, finishedAt: Date.now(), reason }, { ifStatusIn: ['queued', 'anchored', 'accepted'] })
      if (!updated.changed) continue
      const final = updated.request || request
      if (final.expectReply !== false) {
        try { await forwardReceipt(final, status, status === 'completed' ? e.answer : undefined, reason) } catch {}
      }
    }
  }

  async function taskHandler(e) {
    const bad = onlyKnownFields(e, TASK_FIELDS)
    if (bad) return fail('未知参数：' + bad)
    if (typeof e.to !== 'string' || !e.to.trim()) return fail('to 必须是非空字符串。')
    if (typeof e.message !== 'string' || !e.message.trim()) return fail('message 必须是非空字符串。')
    if (e.expect_reply !== undefined && typeof e.expect_reply !== 'boolean') return fail('expect_reply 必须是布尔值。')
    const auth = await authz('contact')
    if (!auth) return fail('当前 Claude 会话没有「联络」或「管理」授权，未发送。')
    const target = await resolveTarget(e)
    if (!target.ok) return target.out
    const rec = target.record
    if (rec.id === auth.key) return fail('不能把 session_task 发给自己；请直接执行。')
    if (!isKey(rec.id)) return fail('目标 ID 无法识别。')
    const expectReply = e.expect_reply !== false
    const requestId = 'req-' + randomUUID()
    let fromTitle = titles.get(auth.sid)
    if (!fromTitle) { try { fromTitle = basename(await host.cwd()) || 'Claude 会话' } catch { fromTitle = 'Claude 会话' } }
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

  async function manageHandler(e) {
    const bad = onlyKnownFields(e, MANAGE_FIELDS)
    if (bad) return fail('未知参数：' + bad)
    const action = e.action
    if (typeof action !== 'string') return fail('缺少 action。')
    const auth = await authz('manage')
    if (!auth) return fail('当前 Claude 会话没有「管理」授权。')
    if (action === 'delete') return { status: 'unsupported', reason: 'Claude 侧尚未接入官方删除会话入口；本插件不删除会话文件、索引或日志。' }
    if (action === 'list') {
      let rows = await readAll()
      if (e.runtime !== undefined) {
        if (e.runtime !== 'dsh' && e.runtime !== 'claude') return { status: 'unsupported', reason: 'runtime 只能是 dsh 或 claude。' }
        rows = rows.filter(r => r.runtime === e.runtime)
      }
      if (e.workspace !== undefined) rows = rows.filter(r => workspaceMatches(r, e.workspace))
      if (e.query !== undefined) { const q = norm(e.query); rows = rows.filter(r => [r.id, r.title, r.cwd, r.runtime].some(v => norm(v).includes(q))) }
      const levels = await ledger.levels()
      const sessions = rows.slice(0, 50).map(r => publicSession(r, levels.get(r.id) || 'none'))
      return { status: 'completed', your_access: auth.level, sessions, total: rows.length, ...(rows.length > 50 ? { truncated: true } : {}) }
    }
    if (action === 'status' || action === 'grant' || action === 'revoke' || action === 'list_access') {
      if (action === 'list_access' && e.to === undefined) {
        const levels = await ledger.levels()
        return { status: 'completed', grants: await ledger.listGrants({}), effective_levels: Object.fromEntries(levels) }
      }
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
    if (['create', 'stop', 'resume', 'archive', 'unarchive'].includes(action)) {
      return { status: 'unsupported', reason: 'Claude 侧这一版只接入了跨会话发请求与共同的 list/status/授权账本；' + action + ' 尚未接入官方接口，没有执行任何操作。' }
    }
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
      }
    } catch (err) { lastTickError = errorText(err) }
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
    const leaf = e.tool === FULL_TASK ? TASK : e.tool === FULL_MANAGE ? MANAGE : null
    if (!leaf) return next(e)
    let offered = false
    try {
      if (e.agentId === undefined) {
        const st = stateFor(await $.session.id())
        const level = await ledger.levelOf(sessionKey(await $.session.id()))
        offered = (LEVEL_RANK[level] ?? 0) >= (LEVEL_RANK[NEEDED.get(leaf)] ?? 99)
        if (e.for === 'list') {
          const previous = st.offered.get(leaf)
          st.offered.set(leaf, offered)
          if (previous !== undefined && previous !== offered) return { isOffered: offered, breakPromptCache: true }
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
