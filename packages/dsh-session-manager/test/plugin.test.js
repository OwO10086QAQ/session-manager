import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'
import { Ledger } from '../../core/src/ledger.js'
import { publishPresence, enqueue, listEnvelopes, readPresence } from '../../core/src/mailbox.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label = '条件', timeout = 3000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('等待超时：' + label)
    await sleep(15)
  }
}

const specs = {
  'read-only': { sandbox: 'read-only', approval: 'ask', name: '只读' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: '工作区可写' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: '完全访问' },
}

function makeAgent(h, id, { title = id, cwd = '/work/' + id, origin = 'standard', permission = 'workspace-write', mode = 'standard', provider = 'deepseek', model = 'base-model', reasoningEffort = 'high' } = {}) {
  const session = {
    id,
    header: { id, cwd, origin },
    snapshotEvents() { return [] },
    permission,
    mode,
  }
  let selection = { provider, model, reasoningEffort }
  const agent = {
    id,
    session,
    status: 'idle',
    followups: [],
    cancelled: 0,
    selection: () => selection,
    setSelection: next => { selection = { ...selection, ...next } },
    async followup(message) { this.followups.push(message) },
    async cancel() { this.cancelled += 1; this.status = 'idle' },
  }
  agent.model = { current: () => ({ ...selection }) }
  h.agents.set(id, agent)
  h.sessions.set(id, { header: session.header, live: true })
  h.titles.set(id, title)
  h.sessionMode.set(id, mode)
  h.sessionPermission.set(id, permission)
  return agent
}

async function harness({ waitMs = 1200, callerPermission = 'workspace-write', defaultPermission = 'workspace-write' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-plugin-test-'))
  const ledgerPath = join(dir, 'ledger.json')
  const oldLedger = process.env.DSH_SESSION_MANAGER_LEDGER
  const oldWait = process.env.DSH_SESSION_MANAGER_WAIT_MS
  process.env.DSH_SESSION_MANAGER_LEDGER = ledgerPath
  process.env.DSH_SESSION_MANAGER_WAIT_MS = String(waitMs)
  const ledger = new Ledger({ path: ledgerPath })
  const h = {
    ledger, ledgerPath, agents: new Map(), sessions: new Map(), titles: new Map(),
    sessionMode: new Map(), sessionPermission: new Map(), archived: new Set(),
    workspaces: [{ id: 'ws-a', title: '工作区甲', path: '/work/a', sessionIds: [] }, { id: 'ws-b', title: '工作区乙', path: '/work/b', sessionIds: [] }],
    handlers: new Map(), cleanups: [], registry: null, createCalls: 0, nextId: 1,
    sessionController: {}, permissionPresets: {}, agentPresets: {}, workspaceRegistry: {}, sessionQuery: {}, agentsService: {},
  }
  const addAgent = (id, options = {}) => {
    const agent = makeAgent(h, id, options)
    const cwd = agent.session.header.cwd
    const workspace = h.workspaces.find(w => w.path === cwd || w.path === cwd + '/' + id)
      || h.workspaces.find(w => cwd.startsWith(w.path))
    if (workspace && !workspace.sessionIds.includes(id)) workspace.sessionIds.push(id)
    return agent
  }
  h.addAgent = addAgent
  h.a = addAgent('a', { title: '甲主会话', cwd: '/work/a', permission: callerPermission })
  h.b = addAgent('b', { title: '乙目标', cwd: '/work/b' })

  h.agentsService.list = () => [...h.agents.values()]
  h.agentsService.get = id => h.agents.get(String(id))

  h.sessionQuery.listSessions = async () => [...h.sessions.values()].map(s => ({ header: s.header, live: h.agents.has(String(s.header.id)) }))
 h.sessionQuery.readTitle = async id => {
   const title = h.titles.get(String(id))
   return title === undefined ? undefined : { title, messageSeqs: [], source: { kind: 'fallback' }, eventSeq: 1, updatedAt: 0 }
 }

  h.agentPresets.list = async () => [{ id: 'standard', name: '标准模式' }, { id: 'creative', name: '创造模式' }]
  h.agentPresets.presetForSession = session => h.sessionMode.get(String(session.id)) ?? null

  Object.assign(h.permissionPresets, {
    names: Object.keys(specs), defaultPreset: defaultPermission,
    current: session => h.sessionPermission.get(String(session.id)) ?? defaultPermission,
    resolve: name => specs[name],
    setPreset: ({ sessionId, preset }) => { h.sessionPermission.set(String(sessionId), preset); return { currentValue: preset } },
  })

  h.agentDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'base-model', reasoningEffort: 'high' }) }

  Object.assign(h.workspaceRegistry, {
    list: async () => h.workspaces,
    archiveSession: async id => {
      const agent = h.agents.get(String(id))
      if (agent?.status === 'running') { const e = new Error('active'); e.name = 'WorkspaceActiveSessionError'; throw e }
      h.archived.add(String(id))
    },
    unarchiveSession: async id => { h.archived.delete(String(id)) },
  })
  Object.defineProperty(h.workspaceRegistry, 'archivedSessionIds', { enumerable: true, get: () => [...h.archived] })

  h.sessionController.create = async ({ workspaceId, agentPreset }) => {
    h.createCalls += 1
    const ws = h.workspaces.find(w => w.id === workspaceId)
    if (!ws) throw new Error('unknown workspace')
    const id = 'new-' + h.nextId++
    h.sessions.set(id, { header: { id, cwd: ws.path, origin: 'standard' }, live: true })
    ws.sessionIds.push(id)
    h.sessionPermission.set(id, defaultPermission)
    h.sessionMode.set(id, agentPreset || 'standard')
    makeAgent(h, id, { title: '', cwd: ws.path, permission: defaultPermission, mode: agentPreset || 'standard' })
    // makeAgent 用 id 作为默认标题；新建未命名会话应读取不到标题。
    h.titles.delete(id)
    return { sessionId: id, agentPreset: h.sessionMode.get(id) }
  }
  h.sessionController.resolveAgent = async id => {
    id = String(id)
    if (!h.sessions.has(id)) return { error: { code: 'session/not-found', message: 'not found' } }
    if (h.agents.has(id)) return { agent: h.agents.get(id) }
    if (h.resumeError) return { error: h.resumeError }
    const cwd = h.sessions.get(id).header.cwd
    const agent = makeAgent(h, id, { title: h.titles.get(id) || '已恢复', cwd })
    return { agent }
  }
  h.sessionController.selectModel = async ({ sessionId, provider, model, reasoningEffort }) => {
    const agent = h.agents.get(String(sessionId))
    if (!agent) throw new Error('no agent')
    const next = { provider, model }
    if (reasoningEffort !== undefined) next.reasoningEffort = reasoningEffort
    agent.setSelection(next)
  }
  h.sessionController.rename = async ({ sessionId, title }) => { h.titles.set(String(sessionId), title); return { title } }

  const ctx = {
    agents: h.agentsService,
    tools: { include(registry) { h.registry = registry; return () => {} } },
    sessionQuery: h.sessionQuery,
    sessionController: h.sessionController,
    workspaceRegistry: h.workspaceRegistry,
    agentPresets: h.agentPresets,
    permissionPresets: h.permissionPresets,
    agentDefaultModel: h.agentDefaultModel,
    logger: { warn() {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') h.cleanups.push(dispose); return () => {} },
    on(event, handler) { if (!h.handlers.has(event)) h.handlers.set(event, []); h.handlers.get(event).push(handler); return () => {} },
    emit() {},
  }
  apply(ctx)

  h.tool = (agent, name) => h.registry.getAll(agent).find(tool => tool.name === name)
  h.invoke = async (agent, name, args) => {
    const def = h.tool(agent, name) || h.registry.get(name)
    assert.ok(def, '工具不存在：' + name)
    return def.execute(args, { agent, signal: new AbortController().signal })
  }
  h.fire = async (agent, type, data) => {
    for (const handler of h.handlers.get('session/event') || []) handler(agent.session, { type, data })
    await sleep(12)
  }
  h.completeTurn = async (agent, turn, text, relay) => {
    await h.fire(agent, 'turn/start', { turn })
    await h.fire(agent, 'user/message', { ...relay })
    await h.fire(agent, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: '不该回传的思考' }, { type: 'text', text }] } })
    await h.fire(agent, 'turn/end', { turn, reason: { kind: 'completed' } })
  }
  h.cleanup = async () => {
    for (const fn of h.cleanups.reverse()) { try { fn() } catch {} }
    if (oldLedger === undefined) delete process.env.DSH_SESSION_MANAGER_LEDGER
    else process.env.DSH_SESSION_MANAGER_LEDGER = oldLedger
    if (oldWait === undefined) delete process.env.DSH_SESSION_MANAGER_WAIT_MS
    else process.env.DSH_SESSION_MANAGER_WAIT_MS = oldWait
    await rm(dir, { recursive: true, force: true })
  }
  await sleep(30)
  return h
}

test('默认零工具；用户授予联络/管理后热显形，撤回后立即拒绝、随后视觉隐藏', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  assert.deepEqual(h.registry.getAll(h.a), [])
  assert.deepEqual(h.registry.getAll(h.b), [])
  await h.ledger.grantByUser('dsh:a', 'contact')
  await until(() => !!h.tool(h.a, 'session_task'), '联络工具出现')
  assert.equal(h.tool(h.a, 'session_manage'), undefined)
  assert.deepEqual(h.registry.getAll(h.b), [])
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  assert.deepEqual(h.registry.getAll(h.a).map(x => x.name).sort(), ['session_manage', 'session_task'])
  await h.ledger.revokeByUser({ target: 'dsh:a' })
  // 不等 1 秒同步：旧工具定义直接调用也必须在入口被拒。
  const stale = h.registry.get('session_task', h.a)
  if (stale) {
    const refused = await stale.execute({ to: h.b.session.id, message: '不应送出' }, { agent: h.a, signal: new AbortController().signal })
    assert.equal(refused.status, 'failed')
    assert.equal(h.b.followups.length, 0)
  }
  await until(() => h.registry.getAll(h.a).length === 0, '撤回后工具隐藏', 3000)
})

test('重名标题返回候选且不发送；唯一标题可送达并只回传最终文字答复', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  // 同名会话放在另一个工作区，验证 workspace 过滤后只剩乙目标。
  const c = h.addAgent('c', { title: '乙目标', cwd: '/work/a' })
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_task'), '工具出现')
  const ambiguous = await h.invoke(h.a, 'session_task', { to: '乙目标', message: '请回答' })
  assert.equal(ambiguous.status, 'needs_user')
  assert.equal(ambiguous.candidates.length, 2)
  assert.equal(h.b.followups.length, 0)
  assert.equal((await h.ledger.listRequests()).length, 0)

  // 用 workspace 限定后唯一，发一条应该完成的任务。
  const pending = h.invoke(h.a, 'session_task', { to: '乙目标', message: '请回答', workspace: '工作区乙' })
  await until(() => h.b.followups.length === 1, '目标收到请求')
  await sleep(20)
  const relay = h.b.followups[0]
  assert.equal(relay.source.kind, 'session-manager')
  assert.match(relay.content[0].text, /跨会话请求/)
  await h.completeTurn(h.b, 7, '这是最终答复。', relay)
  const out = await pending
  assert.equal(out.status, 'completed')
  assert.equal(out.reply, '这是最终答复。')
  assert.equal(h.a.followups.length, 0)
  const req = (await h.ledger.listRequests())[0]
  assert.equal(req.status, 'completed')
  assert.equal(req.finishedAt !== null, true)
  assert.equal(c.followups.length, 0)
})

test('等待超时返回 accepted，结束该轮后自动投递一次可见回执', async t => {
  const h = await harness({ waitMs: 30 })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'contact')
  await until(() => !!h.tool(h.a, 'session_task'), '工具出现')
  const out = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '请慢慢做' })
  assert.equal(out.status, 'accepted')
  const relay = h.b.followups[0]
  let req = await h.ledger.getRequest(out.request_id)
  assert.equal(req.status, 'accepted')
  await h.completeTurn(h.b, 3, '迟到的答复', relay)
  await until(() => h.a.followups.length === 1, '收到回执')
  const receipt = h.a.followups[0]
  assert.equal(receipt.source.purpose, 'receipt')
  assert.match(receipt.content[0].text, /迟到的答复/)
  assert.match(receipt.content[0].text, /跨会话回执/)
  req = await h.ledger.getRequest(out.request_id)
  assert.equal(req.status, 'completed')
  assert.ok(req.receiptSentAt)
  assert.equal(h.tool(h.b, 'session_task'), undefined)
})

test('expect_reply=false 投递即 delivered；管理动作可转授、按来源收回、停止与归档', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  const immediate = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '只告知', expect_reply: false })
  assert.equal(immediate.status, 'delivered')
  assert.equal(h.b.followups.length, 1)
  assert.equal((await h.ledger.getRequest(immediate.request_id)).status, 'delivered')

  const granted = await h.invoke(h.a, 'session_manage', { action: 'grant', to: 'dsh:b', level: 'manage' })
  assert.equal(granted.status, 'completed')
  await until(() => !!h.tool(h.b, 'session_manage'), '乙获得管理工具')
  h.addAgent('c', { title: '丙目标', cwd: '/work/a' })
  const byB = await h.invoke(h.b, 'session_manage', { action: 'grant', to: 'dsh:c', level: 'contact' })
  assert.equal(byB.status, 'completed')

  const d = h.addAgent('d', { title: '丁目标', cwd: '/work/b' })
  await h.invoke(h.a, 'session_manage', { action: 'grant', to: 'dsh:d', level: 'contact' })
  await until(() => !!h.tool(d, 'session_task'), '丁获得联络工具')
  const revoked = await h.invoke(h.a, 'session_manage', { action: 'revoke', to: 'dsh:d' })
  assert.equal(revoked.status, 'completed')
  await until(() => h.registry.getAll(d).length === 0, '丁的工具被隐藏')
  await until(() => h.registry.getAll(h.b).length === 2, '乙仍有自己的管理授权')

  // 超时后停掉目标当前轮：状态 stopped，并给 A 一次回执。
  process.env.DSH_SESSION_MANAGER_WAIT_MS = '20'
  // 已存在 env 在 waitTimeoutMs 中动态读取，可直接改。
  const pending = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '长任务' })
  assert.equal(pending.status, 'accepted')
  h.b.status = 'running'
  const stopped = await h.invoke(h.a, 'session_manage', { action: 'stop', to: 'dsh:b' })
  assert.equal(stopped.status, 'completed')
  assert.equal(stopped.stopped, true)
  assert.equal(h.b.cancelled, 1)
  assert.equal((await h.ledger.getRequest(pending.request_id)).status, 'stopped')
  await until(() => h.a.followups.length === 1, '停止回执')

  const archived = await h.invoke(h.a, 'session_manage', { action: 'archive', to: 'dsh:b' })
  assert.equal(archived.status, 'completed')
  assert.ok(h.archived.has('b'))
  const blocked = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '不应投递' })
  assert.equal(blocked.status, 'unreachable')
  const restored = await h.invoke(h.a, 'session_manage', { action: 'unarchive', to: 'dsh:b' })
  assert.equal(restored.status, 'completed')
  assert.ok(!h.archived.has('b'))

  const unsupported = await h.invoke(h.a, 'session_manage', { action: 'delete', to: 'dsh:b' })
  assert.equal(unsupported.status, 'unsupported')
})

test('create 一次设置工作区、模式、权限、模型、标题并附首条消息；不能借创建提权', async t => {
  const h = await harness({ callerPermission: 'workspace-write' })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  const escalated = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区乙', permission: 'danger-full-access' })
  assert.equal(escalated.status, 'needs_user')
  assert.equal(h.createCalls, 0)

  const out = await h.invoke(h.a, 'session_manage', {
    action: 'create', workspace: '工作区乙', title: '新建的测试会话', mode: 'creative', permission: 'workspace-write',
    provider: 'deepseek', model: 'big-model', reasoning_effort: 'low', message: '请先打一声招呼', expect_reply: false,
  })
  assert.equal(out.status, 'delivered')
  assert.match(out.session_id, /^dsh:new-/)
  const raw = out.session_id.slice(4)
  assert.equal(h.titles.get(raw), '新建的测试会话')
  assert.equal(h.sessionMode.get(raw), 'creative')
  assert.equal(h.sessionPermission.get(raw), 'workspace-write')
  assert.equal(h.agents.get(raw).selection().model, 'big-model')
  assert.equal(h.agents.get(raw).selection().reasoningEffort, 'low')
  assert.equal(out.actual.provider, 'deepseek')
  assert.equal(out.actual.model, 'big-model')
  assert.equal(out.actual.reasoning_effort, 'low')
  assert.equal(h.agents.get(raw).followups.length, 1)
  const listed = await h.invoke(h.a, 'session_manage', { action: 'list', query: '新建的测试会话' })
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].id, out.session_id)
})

test('跨宿主：发布 DSH presence，DSH→Claude 请求进 Claude 信箱，Claude→DSH 请求被送达并回执', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await publishPresence({ runtime: 'claude', id: 'claude:cc1', rawId: 'cc1', title: 'Claude 目标', cwd: '/work/cc', live: true }, process.env)
  await until(() => !!h.tool(h.a, 'session_task'), '工具出现')

  // DSH 主会话会发布自己的 freshness 记录，另一个宿主才找得到它。
  await until(async () => (await readPresence('dsh', { env: process.env })).some(x => x.id === 'dsh:a'), 'DSH presence 发布', 4000)

  // DSH→Claude：只入 Claude 信箱，不假称已经送达或已经完成。
  const toClaude = await h.invoke(h.a, 'session_task', { to: 'Claude 目标', message: '请帮我核对一件事' })
  assert.equal(toClaude.status, 'accepted')
  assert.equal(toClaude.to, 'claude:cc1')
  let envelopes = await listEnvelopes('claude', process.env)
  const envRequest = envelopes.map(x => x.envelope).find(x => x.requestId === toClaude.request_id)
  assert.ok(envRequest)
  assert.equal(envRequest.kind, 'request')
  assert.equal(envRequest.fromId, 'dsh:a')
  assert.equal(envRequest.toId, 'claude:cc1')
  assert.match(envRequest.text, /请帮我核对一件事/)

  // Claude→DSH：投放请求信封，由 DSH 后台轮询送给乙。不能要求发起方轮询。
  const crossId = 'req-from-claude'
  await h.ledger.createRequest({ id: crossId, from: 'claude:cc1', fromTitle: 'Claude 目标', to: 'dsh:b', toTitle: '乙目标', expectReply: true })
  await enqueue('dsh', { kind: 'request', requestId: crossId, fromId: 'claude:cc1', toId: 'dsh:b', text: '【跨会话请求 · 来自另一个主会话】\nrequest_id: ' + crossId + '\n---\n请回报状态' }, process.env)
  await until(() => h.b.followups.length === 1, 'DSH 收到 Claude 信件', 4000)
  const relay = h.b.followups[0]
  assert.equal(relay.source.kind, 'session-manager')
  assert.equal(relay.source.requestId, crossId)
  assert.equal(relay.source.fromSessionId, 'claude:cc1')
  await h.completeTurn(h.b, 17, '状态很好。', relay)
  await until(() => true, 'noop')
  const done = await h.ledger.getRequest(crossId)
  assert.equal(done.status, 'completed')
  envelopes = await listEnvelopes('claude', process.env)
  const envReceipt = envelopes.map(x => x.envelope).find(x => x.requestId === crossId && x.kind === 'receipt')
  assert.ok(envReceipt)
  assert.equal(envReceipt.toId, 'claude:cc1')
  assert.match(envReceipt.text, /状态很好。/)

  // Claude 的回执入 DSH 信箱后，宿主把它交回发起会话一次。
  await enqueue('dsh', { kind: 'receipt', requestId: toClaude.request_id, fromId: 'claude:cc1', toId: 'dsh:a', text: '【跨会话回执 · 宿主自动投递，不是新的用户请求】\n最终答复：核对完成' }, process.env)
  await until(() => h.a.followups.length === 1, 'DSH 收到 Claude 回执', 4000)
  assert.equal(h.a.followups[0].source.purpose, 'receipt')
  assert.match(h.a.followups[0].content[0].text, /核对完成/)
  assert.equal(h.a.followups[0].source.requestId, toClaude.request_id)

  // list 能同时看见两个运行时，按 runtime 筛选。
  const all = await h.invoke(h.a, 'session_manage', { action: 'list', runtime: 'all' })
  assert.equal(all.status, 'completed')
  assert.ok(all.sessions.some(x => x.id === 'dsh:a'))
  assert.ok(all.sessions.some(x => x.id === 'claude:cc1' && x.runtime === 'claude'))
  const onlyClaude = await h.invoke(h.a, 'session_manage', { action: 'list', runtime: 'claude' })
  assert.deepEqual(onlyClaude.sessions.map(x => x.id), ['claude:cc1'])
})
