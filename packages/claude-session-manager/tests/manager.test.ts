import { expect, mock, test } from 'claude-code/testing'

const TASK_FULL = 'mcp__session-manager__session_task'
const MANAGE_FULL = 'mcp__session-manager__session_manage'

// claude plugin test turns test files into hooks modules: no Node imports.
// This in-memory double answers the helper's JSON-RPC calls so the tests can
// observe the mod's real hooks without touching the user's ledger or spool.
function makeBackend() {
  const levels = new Map()
  const requests = new Map()
  const presence = { dsh: [], claude: [] }
  const mailbox = { dsh: [], claude: [] }
  const held = new Map()
  const adminSessions = []
  const adminCalls = []
  const relayCalls = []
  const grants = []
  let grantSeq = 0
  let seq = 0
  let adminSeq = 0
  const api = {
    mailbox,
    adminSessions,
    adminCalls,
    relayCalls,
    grants,
    levels,
    grantUser(key, level) { levels.set(key, level) },
    getRequest(id) { return requests.get(id) || null },
    publishPresence(record) {
      const list = presence[record.runtime]
      const i = list.findIndex(r => r.id === record.id)
      const value = { ...record, updatedAt: Date.now() }
      if (i >= 0) list[i] = value; else list.push(value)
      return value
    },
    handle(method, a) {
      switch (method) {
        case 'ledger.levelOf': return levels.get(a.key) || 'none'
        case 'ledger.levels': return [...levels.entries()]
        case 'ledger.listGrants': {
          let out = grants.slice()
          if (a.options?.target) out = out.filter(g => g.target === a.options.target)
          if (!a.options?.includeRevoked) out = out.filter(g => !g.revokedAt)
          return out
        }
        case 'ledger.grantBySession': {
          const input = a.input || {}
          if (!input.from || input.from === input.to) throw new Error('SELF_GRANT')
          if (levels.get(input.from) !== 'manage') throw new Error('NOT_MANAGER')
          const old = grants.find(g => g.target === input.to && g.source?.sessionId === input.from && !g.revokedAt)
          if (old && old.level === input.level) return { changed: false, grant: old }
          if (old) old.revokedAt = Date.now()
          const grant = { id: 'g-' + (++grantSeq), target: input.to, level: input.level,
            source: { kind: 'session', sessionId: input.from }, sourceSession: input.sourceSession || input.from,
            createdAt: Date.now(), revokedAt: null, valid: true }
          grants.push(grant)
          levels.set(input.to, input.level)
          return { changed: true, grant }
        }
        case 'ledger.listRequests': return [...requests.values()]
        case 'ledger.getRequest': return requests.get(a.id) || null
        case 'ledger.createRequest': {
          const request = { expectReply: true, createdAt: Date.now(), status: 'queued', anchorTurn: null, receiptSentAt: null, finishedAt: null, reason: null, ...a.record }
          requests.set(request.id, request)
          return { created: true, request }
        }
        case 'ledger.updateRequest': {
          const request = requests.get(a.id)
          if (!request) return { changed: false, request: null }
          if (a.options?.ifStatusIn && !a.options.ifStatusIn.includes(request.status)) return { changed: false, request }
          Object.assign(request, a.patch)
          return { changed: true, request }
        }
        case 'presence.publish': return api.publishPresence(a.record)
        case 'presence.remove': {
          const list = presence[a.runtime]
          const i = list.findIndex(r => r.id === a.id)
          if (i >= 0) list.splice(i, 1)
          return null
        }
        case 'presence.read': return [...(presence[a.runtime] || [])]
        case 'mailbox.enqueue': {
          const runtime = a.runtime
          if (!mailbox[runtime]) throw new Error('unknown runtime')
          seq += 1
          const envelope = { ...a.value, id: a.value.id || 'env-' + seq, runtime, createdAt: Date.now() + seq }
          mailbox[runtime].push({ path: 'memory/' + runtime + '/' + envelope.id, envelope })
          return envelope
        }
        case 'mailbox.list': return mailbox[a.runtime].map(item => ({ path: item.path, envelope: item.envelope }))
        case 'mailbox.claim': {
          const i = mailbox[a.runtime].findIndex(item => item.path === a.path)
          if (i < 0) return null
          const item = mailbox[a.runtime].splice(i, 1)[0]
          const workPath = item.path + '.work'
          held.set(workPath, { runtime: a.runtime, item })
          return { workPath }
        }
        case 'mailbox.discard': held.delete(a.workPath); return true
        case 'mailbox.release': {
          const h = held.get(a.workPath)
          if (h) mailbox[h.runtime].push(h.item)
          held.delete(a.workPath)
          return true
        }
        case 'admin.list': return { status: 'completed', sessions: adminSessions.map(s => ({ ...s })) }
        case 'relay.manage': relayCalls.push(a); return { status: 'completed', routed: true, ...(a.args?.to ? { to: a.args.to } : {}) }
        case 'admin.create': {
          adminCalls.push({ method, args: a })
          const rawId = 'new' + (++adminSeq)
          const session = { rawId, id: 'claude:' + rawId, title: a.title || '新会话', cwd: a.cwd, runtime: 'claude',
            live: true, running: false, archived: false, managed_by_plugin: true,
            workspace: 'c1', workspacePath: a.cwd }
          adminSessions.push(session)
          return { status: 'completed', session,
            requested: a, actual: { runtime: 'claude', cwd: a.cwd, title: session.title, pending_verification: 'test' }, init: null }
        }
        case 'admin.stop': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, stopped: true }
        case 'admin.resume': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, resumed: true }
        case 'admin.archive': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, archived: true }
        case 'admin.unarchive': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, archived: false }
        default: throw new Error('unknown helper method: ' + method)
      }
    },
  }
  return api
}

function helperRun(backend) {
  return ($, e) => {
    try {
      const call = JSON.parse(e.init?.stdin || '{}')
      const value = backend.handle(call.method, call.args || {})
      return { value: { exitCode: 0, stdout: JSON.stringify({ ok: true, value }), stderr: '' } }
    } catch (err) {
      return { value: { exitCode: 0, stdout: JSON.stringify({ ok: false, error: { message: String(err?.message || err) } }), stderr: '' } }
    }
  }
}

async function startHost($, on, { backend, current = { id: 'c1' }, cwd = '/work/c1', setup, engine = { mode: 'default', rules: [], directories: [] } } = {}) {
  on('process.run', helperRun(backend))
  on('ui.invalidate', () => ({ value: undefined }))
  on('state.get', ($, e) => {
    if (e.plugin !== 'engine') throw new Error('unexpected state plugin: ' + e.plugin)
    if (e.key === 'mode') return { value: { value: engine.mode, version: 1 } }
    if (e.key === 'rules') return { value: { value: { rules: engine.rules || [], directories: engine.directories || [] }, version: 1 } }
    throw new Error('unexpected state key: ' + e.key)
  })
  on('session.id', () => ({ value: current.id }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.start', () => ({ cwd }))
  on('tool.register', () => ({ value: undefined }))
  on('session.messages', () => ({ value: [] }))
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('turn.complete', () => ({ text: '' }))
  on('session.receive', ($, e) => ({ text: e.text }))
  if (setup) setup(on)
  const clock = mock.clock(on)
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd })
  return clock
}

test('授权前两个工具都不向主会话提供，用户授予联络后才提供 session_task', async ($, on) => {
  const backend = makeBackend()
  const clock = await startHost($, on, { backend })
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toEqual({ isOffered: false, breakPromptCache: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toEqual({ isOffered: false, breakPromptCache: true })
  backend.grantUser('claude:c1', 'contact')
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toMatchObject({ isOffered: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toMatchObject({ isOffered: false })
  await clock.advance(1200)
})

test('恢复前已获管理授权：首次重新评估立即提供两个工具，并带 breakPromptCache 覆盖旧清单', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'manage')
  await startHost($, on, { backend })
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toEqual({ isOffered: true, breakPromptCache: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toEqual({ isOffered: true, breakPromptCache: true })
})

test('session_task 经 Claude 官方 send 投递给同宿主目标，结束时用 prompt.submit 送一次回执', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const sent = []
  const submitted = []
  const clock = await startHost($, on, { backend, current, setup(register) {
    register('session.send', ($, e) => { sent.push(e); return { isDelivered: true } })
    register('prompt.submit', ($, e) => { submitted.push(e.text); return { text: e.text } })
  } })
  backend.grantUser('claude:c1', 'manage')
  backend.publishPresence({ runtime: 'claude', id: 'claude:c2', rawId: 'c2', title: 'Claude 目标', cwd: '/work/c2', live: true })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'Claude 目标', message: '请给一句答复' })
  const out = JSON.parse(raw.result)
  if (out.status !== 'accepted') throw new Error('task handler: ' + JSON.stringify(out))
  expect(out.status).toBe('accepted')
  const requestId = out.request_id
  await clock.advance(1200)
  expect(sent.length).toBe(1)
  expect(sent[0].to).toBe('c2')
  expect(sent[0].text).toContain('请给一句答复')
  expect(backend.getRequest(requestId).status).toBe('accepted')
  // Simulate delivery to the target by switching the current session ID.
  current.id = 'c2'
  await $.session.receive({ origin: { kind: 'peer-send-message' }, text: sent[0].text })
  await $.turn.start({ turnId: 't1', agentId: undefined })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '这是最终答复', durationMs: 1, isAborted: false })
  expect(backend.getRequest(requestId).status).toBe('completed')
  // Switch back to the origin: tick picks up the receipt and makes it visible.
  current.id = 'c1'
  await clock.advance(1200)
  expect(submitted.length).toBe(1)
  expect(submitted[0]).toContain('这是最终答复')
  expect(submitted[0]).toContain(requestId)
  expect(backend.getRequest(requestId).receiptSentAt).toBeGreaterThan(0)
})

test('发给自己这个 Claude 会话的请求走 prompt.submit，不走无法投递到自身的 session.send', async ($, on) => {
  const backend = makeBackend()
  const sent = []
  const submitted = []
  const clock = await startHost($, on, { backend, setup(register) {
    register('session.send', ($, e) => { sent.push(e); return { isDelivered: true } })
    register('prompt.submit', ($, e) => { submitted.push(e); return { text: e.text } })
  } })
  backend.handle('ledger.createRequest', { record: {
    id: 'req-self', from: 'dsh:s1', fromTitle: 'DSH 主会话', to: 'claude:c1', toTitle: 'Claude 自己', expectReply: true,
  } })
  backend.handle('mailbox.enqueue', { runtime: 'claude', value: {
    kind: 'request', requestId: 'req-self', fromId: 'dsh:s1', toId: 'claude:c1', text: '【跨会话请求】自投递测试',
  } })
  await clock.advance(1200)
  expect(sent.length).toBe(0)
  expect(submitted.length).toBe(1)
  expect(submitted[0].origin).toMatchObject({ kind: 'plugin', asUser: true })
  expect(submitted[0].text).toContain('自投递测试')
  expect(backend.getRequest('req-self').status).toBe('accepted')
  await $.turn.start({ turnId: 't-self', agentId: undefined })
  await $.turn.complete({ turnId: 't-self', reason: 'answer', answer: '自己会话的答复', durationMs: 1, isAborted: false })
  expect(backend.getRequest('req-self').status).toBe('completed')
  expect(backend.getRequest('req-self').receiptSentAt).toBeGreaterThan(0)
})

test('Claude 管理者：list 合并离线官方索引；create 不当越权、成功时传选项并附首条请求，完成后回执', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const submitted = []
  const clock = await startHost($, on, { backend, current, setup(register) {
    register('prompt.submit', ($, e) => { submitted.push(e.text); return { text: e.text } })
  } })
  backend.grantUser('claude:c1', 'manage')
  backend.adminSessions.push({ rawId: 'old', id: 'claude:old', title: '旧 Claude 会话', cwd: '/work/old',
    runtime: 'claude', live: false, running: false, archived: false, managed_by_plugin: false,
    workspace: 'old', workspacePath: '/work/old' })
  const listed = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'list', runtime: 'claude' })).result)
  expect(listed.status).toBe('completed')
  if (!listed.sessions.some(s => s.id === 'claude:old' && s.live === false)) throw new Error('LIST_DEBUG ' + JSON.stringify(listed).slice(0, 3000))

  const denied = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1',
    title: '越权目标', permission: 'bypassPermissions' })).result)
  expect(denied.status).toBe('needs_user')
  expect(backend.adminCalls.filter(c => c.method === 'admin.create').length).toBe(0)

  const created = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1',
    title: '新 Claude 目标', model: 'claude-test-model', reasoning_effort: 'high', permission: 'plan',
    access: 'contact', message: '请完成测试并回答' })).result)
  expect(created.status).toBe('accepted')
  expect(created.session_id).toMatch(/^claude:new/)
  expect(created.actual.access).toBe('contact')
  expect(backend.levels.get(created.session_id)).toBe('contact')
  expect(backend.grants.find(g => g.target === created.session_id)).toMatchObject({ level: 'contact', source: { kind: 'session', sessionId: 'claude:c1' }, sourceSession: 'claude:c1' })
  const createCall = backend.adminCalls.find(c => c.method === 'admin.create')
  expect(createCall.args).toMatchObject({ cwd: '/work/c1', title: '新 Claude 目标', model: 'claude-test-model', effort: 'high', permissionMode: 'plan' })
  expect(backend.getRequest(created.request_id).status).toBe('queued')
  const envelope = backend.mailbox.claude.find(item => item.envelope.requestId === created.request_id)
  expect(envelope).toBeTruthy()
  expect(envelope.envelope.toId).toBe(created.session_id)
  expect(envelope.envelope.text).toContain('请完成测试并回答')

  current.id = created.session_id.slice('claude:'.length)
  await clock.advance(1200) // 模拟目标会话自己的 mods 轮询：claim 该请求并经 prompt.submit 启动首轮
  expect(submitted.some(text => text.includes('请完成测试并回答'))).toBe(true)
  await $.session.receive({ origin: { kind: 'peer-send-message' }, text: envelope.envelope.text })
  await $.turn.start({ turnId: 't-new', agentId: undefined })
  await $.turn.complete({ turnId: 't-new', reason: 'answer', answer: '新会话的完成答复', durationMs: 1, isAborted: false })
  expect(backend.getRequest(created.request_id).status).toBe('completed')
  current.id = 'c1'
  await clock.advance(1200)
  expect(submitted.some(text => text.includes('新会话的完成答复'))).toBe(true)
})

test('Claude 管理者：Claude 目标走本机 admin，DSH 目标经 relay 路由，不冒名调用 Claude admin', async ($, on) => {
  const backend = makeBackend()
  const engine = { mode: 'default', rules: [], directories: [] }
  const clock = await startHost($, on, { backend, engine })
  backend.grantUser('claude:c1', 'manage')
  backend.adminSessions.push({ rawId: 'target', id: 'claude:target', title: 'Claude 生命周期目标', cwd: '/work/target',
    runtime: 'claude', live: true, running: true, archived: false, managed_by_plugin: true,
    workspace: 'target', workspacePath: '/work/target' })
  for (const action of ['stop', 'resume', 'archive', 'unarchive']) {
    const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action, to: 'claude:target' })).result)
    expect(out.to).toBe('claude:target')
  }
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').map(c => c.method)).toEqual([
    'admin.stop', 'admin.resume', 'admin.archive', 'admin.unarchive'])
  expect(backend.adminCalls.find(c => c.method === 'admin.stop').args).toEqual({ sessionId: 'target' })

  backend.publishPresence({ runtime: 'dsh', id: 'dsh:d1', rawId: 'd1', title: 'DSH 会话', cwd: '/work/d1', live: true })
  const callsBefore = backend.adminCalls.filter(c => c.method !== 'admin.list').length
  const cross = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'stop', to: 'dsh:d1', tool_use_id: 'tu-stop', consent: true })).result)
  expect(cross).toMatchObject({ status: 'completed', routed: true, to: 'dsh:d1' })
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').length).toBe(callsBefore)
  expect(backend.relayCalls).toHaveLength(1)
  expect(backend.relayCalls[0]).toMatchObject({ fromId: 'claude:c1', fromCwd: '/work/c1', args: { action: 'stop', to: 'dsh:d1' } })
  expect(backend.relayCalls[0]).not.toHaveProperty('callerPermission')
  expect(backend.relayCalls[0].args).not.toHaveProperty('tool_use_id')
  expect(backend.relayCalls[0].args).not.toHaveProperty('consent')
  engine.rules.push({ behavior: 'allow', rule: 'Bash(*)', source: 'test' })
  const blockedByRules = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', runtime: 'dsh', workspace: '/work/d1', permission: 'read-only', title: '额外规则阻断' })).result)
  expect(blockedByRules.status).toBe('needs_user')
  expect(backend.relayCalls).toHaveLength(1)
  engine.rules.length = 0
  const crossCreate = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', runtime: 'dsh', workspace: '/work/d1', permission: 'read-only', title: '跨宿主测试', message: '只读创建', tool_use_id: 'tu-create' })).result)
  expect(crossCreate).toMatchObject({ status: 'completed', routed: true })
  expect(backend.relayCalls).toHaveLength(2)
  expect(backend.relayCalls[1].callerPermission).toEqual({ mode: 'default', rulesClean: true })
  expect(backend.relayCalls[1].callerPermission).not.toHaveProperty('rules')
  expect(backend.relayCalls[1].args).toMatchObject({ action: 'create', runtime: 'dsh', workspace: '/work/d1', permission: 'read-only', title: '跨宿主测试', message: '只读创建' })
  expect(backend.relayCalls[1].args).not.toHaveProperty('tool_use_id')
  expect(backend.relayCalls[1].args).not.toHaveProperty('callerPermission')
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').length).toBe(callsBefore)
  await clock.advance(1200)
})

test('Claude 管理者 create：用官方 state.get 模式比较上限，默认 access=none，显式授权不超过自己', async ($, on) => {
  const backend = makeBackend()
  const engine = { mode: 'default', rules: [], directories: [] }
  const clock = await startHost($, on, { backend, engine })
  backend.grantUser('claude:c1', 'manage')
  const creates = () => backend.adminCalls.filter(c => c.method === 'admin.create').length

  // 同模式下创建不需要额外确认；省略 permission 就是 Claude 默认。
  for (const mode of ['default', 'plan', 'dontAsk', 'acceptEdits', 'auto', 'bypassPermissions']) {
    engine.mode = mode
    const args = { tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '同级 ' + mode }
    if (mode !== 'default') args.permission = mode
    const ok = JSON.parse((await $.tool.call(args)).result)
    expect(ok.status).toBe('completed')
    expect(ok.actual.permission).toBe(mode)
    expect(ok.actual.access).toBe('none')
    expect(backend.levels.get(ok.session_id) || 'none').toBe('none')
  }
  expect(creates()).toBe(6)

  // 不能借新建会话得到比当前模式更高的自动权限。
  for (const [caller, requested] of [['default', 'acceptEdits'], ['plan', 'acceptEdits'], ['dontAsk', 'acceptEdits'], ['acceptEdits', 'bypassPermissions'], ['auto', 'bypassPermissions']]) {
    engine.mode = caller
    const denied = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', permission: requested })).result)
    expect(denied.status).toBe('needs_user')
    expect(denied.caller_permission_mode).toBe(caller)
  }
  expect(creates()).toBe(6)

  // 识别不了的宿主 mode 一律 fail closed。
  engine.mode = 'invented-mode'
  const unknown = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', permission: 'plan' })).result)
  expect(unknown.status).toBe('needs_user')
  expect(creates()).toBe(6)

  engine.mode = 'acceptEdits'
  const managed = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '带管理授权', permission: 'acceptEdits', access: 'manage' })).result)
  expect(managed.status).toBe('completed')
  expect(managed.actual.access).toBe('manage')
  expect(backend.levels.get(managed.session_id)).toBe('manage')
  expect(backend.grants.find(g => g.target === managed.session_id)).toMatchObject({ level: 'manage', source: { kind: 'session', sessionId: 'claude:c1' }, sourceSession: 'claude:c1' })
  expect(creates()).toBe(7)

  const invalid = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '非法档位', permission: 'acceptEdits', access: 'owner' })).result)
  expect(invalid.status).toBe('failed')
  expect(invalid.reason).toContain('access 只能是')
  expect(creates()).toBe(7)
  await clock.advance(1200)
})
