import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { apply, settleStoppedRequests, cleanDesktopText } from '../src/index.js'
import { Ledger } from '../../core/src/ledger.js'
import { publishPresence, enqueue, listEnvelopes, readPresence } from '../../core/src/mailbox.js'
import { createFabric } from '../../core/src/fabric.js'
import net from 'node:net'
import { ACCESS_TITLE_MARKS, stripAccessTitleMark } from '../../core/src/access-marks.js'
import { workspaceMainDirectoryOf, optionalSessionSearch } from '../src/dsh-compat.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, label = '条件', timeout = 3000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('等待超时：' + label)
    await sleep(15)
  }
}

test('dsh-compat：workspace 目录优先走 0.4 的 environments.mainDirectory，旧 .path 兜底', () => {
  const ctx = { workspaceRegistry: { environments: { mainDirectory: id => id === 'env1' ? '/new/dir' : '/other' } } }
  assert.equal(workspaceMainDirectoryOf(ctx, { defaultEnvironmentId: 'env1' }), '/new/dir')
  assert.equal(workspaceMainDirectoryOf({}, { path: '/old/dir' }), '/old/dir')
  assert.equal(workspaceMainDirectoryOf(ctx, { defaultEnvironmentId: 'env1', path: '/old/dir' }), '/new/dir')
  assert.equal(workspaceMainDirectoryOf({}, {}), '')
  assert.equal(workspaceMainDirectoryOf({ workspaceRegistry: { environments: { mainDirectory() { throw new Error('unknown env') } } } }, { defaultEnvironmentId: 'x', path: '/p' }), '/p')
})

test('dsh-compat：optionalSessionSearch 支持 ctx.get 或直挂，缺失返回 null', () => {
  const svc = { search() {} }
  assert.equal(optionalSessionSearch({ get: name => name === 'sessionSearch' ? svc : null }), svc)
  assert.equal(optionalSessionSearch({ sessionSearch: svc }), svc)
  assert.equal(optionalSessionSearch({}), null)
  assert.equal(optionalSessionSearch({ get() { throw new Error('no service') } }), null)
})

test('cleanDesktopText：桌面端同步到微信时去掉 system-reminder 等模型专用标记，保留正文', () => {
  assert.equal(cleanDesktopText('<system-reminder>\nsecret model note\n</system-reminder>\n\n\n很好'), '很好')
  assert.equal(cleanDesktopText('<command-name>/model</command-name>\n<local-command-stdout>changed</local-command-stdout>\n正常正文'), '正常正文')
  assert.equal(cleanDesktopText('<system-reminder>只有标记</system-reminder>'), '')
  assert.equal(cleanDesktopText(''), '')
})

const specs = {
  'read-only': { sandbox: 'read-only', approval: 'ask', name: '只读' },
  'workspace-write': { sandbox: 'workspace-write', approval: 'ask', name: '工作区可写' },
  'danger-full-access': { sandbox: 'danger-full-access', approval: 'never', name: '完全访问' },
  'full-ask': { sandbox: 'danger-full-access', approval: 'ask', name: '全权需审批' },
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
    followups: [], steered: [],
    cancelled: 0,
    selection: () => selection,
    setSelection: next => { selection = { ...selection, ...next } },
    async followup(message) { this.followups.push(message) },
    steer(message) { this.steered.push(message); this.followups.push(message) },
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

async function harness({ waitMs = 1200, callerPermission = 'workspace-write', defaultPermission = 'workspace-write', fabric = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsm-plugin-test-'))
  const ledgerPath = join(dir, 'ledger.json')
  const oldLedger = process.env.DSH_SESSION_MANAGER_LEDGER
  const oldWait = process.env.DSH_SESSION_MANAGER_WAIT_MS
  const oldDisableClaude = process.env.DSH_SESSION_MANAGER_DISABLE_CLAUDE
  const oldDisableFabric = process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC
  const oldFabricPort = process.env.DSH_SESSION_MANAGER_FABRIC_PORT
  const oldFabricUdp = process.env.DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT
  process.env.DSH_SESSION_MANAGER_LEDGER = ledgerPath
  process.env.DSH_SESSION_MANAGER_WAIT_MS = String(waitMs)
  process.env.DSH_SESSION_MANAGER_DISABLE_CLAUDE = '1'
  if (fabric) {
    delete process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC
    process.env.DSH_SESSION_MANAGER_FABRIC_PORT = '0'
    process.env.DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT = '0'
  } else {
    process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC = '1'
  }
  const ledger = new Ledger({ path: ledgerPath })
  const h = {
    dir, ledger, ledgerPath, agents: new Map(), sessions: new Map(), titles: new Map(),
    sessionMode: new Map(), sessionPermission: new Map(), archived: new Set(),
    workspaces: [{ id: 'ws-a', title: '工作区甲', path: '/work/a', sessionIds: [] }, { id: 'ws-b', title: '工作区乙', path: '/work/b', sessionIds: [] }],
    handlers: new Map(), cleanups: [], registry: null, createCalls: 0, forkCalls: [], nextId: 1,
    routes: new Map(),
    sessionController: {}, permissionPresets: {}, agentPresets: {}, workspaceRegistry: {}, sessionQuery: {}, agentsService: {},
    agentLoop: { ownership: { liveAgents: new Set() } },
    sessionPersistence: { config: { root: join(dir, 'sessions') } },
  }
  for (const w of h.workspaces || []) w.detachSession = async id => { w.sessionIds = w.sessionIds.filter(x => x !== String(id)) }
  h.webServer = {
    register(route) {
      h.routes.set(route.path, route)
      return () => { if (h.routes.get(route.path) === route) h.routes.delete(route.path) }
    },
  }
  h.connection = {
    requestRejection(req) { return req.headers?.['x-test-deny'] ? 401 : undefined },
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
    create: async (inputPath, title) => {
      const existing = h.workspaces.find(w => w.path === inputPath)
      if (existing) return existing
      const ws = { id: 'ws-new-' + (h.workspaces.length + 1), title: title || inputPath.split('/').filter(Boolean).pop(), path: inputPath, sessionIds: [] }
      ws.detachSession = async id => { ws.sessionIds = ws.sessionIds.filter(x => x !== String(id)) }
      h.workspaces.push(ws)
      return ws
    },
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
  h.sessionController.fork = async ({ sessionId, atSeq }) => {
    h.forkCalls.push({ sessionId: String(sessionId), atSeq })
    const source = h.sessions.get(String(sessionId))
    if (!source) throw new Error('session/not-found: ' + sessionId)
    const id = 'fork-' + h.nextId++
    makeAgent(h, id, { title: h.titles.get(String(sessionId)) || '', cwd: source.header.cwd })
    const ws = h.workspaces.find(w => w.sessionIds.includes(String(sessionId)))
    if (ws && !ws.sessionIds.includes(id)) ws.sessionIds.push(id)
    return { sessionId: id }
  }

  const ctx = {
    agents: h.agentsService,
    agentLoop: h.agentLoop,
    sessionPersistence: h.sessionPersistence,
    tools: { include(registry) { h.registry = registry; return () => {} } },
    get(name) { if (h.provided && h.provided[name]) return h.provided[name]; return name === 'sessionSearch' ? h.sessionSearch || null : undefined },
    sessionQuery: h.sessionQuery,
    sessionController: h.sessionController,
    workspaceRegistry: h.workspaceRegistry,
    agentPresets: h.agentPresets,
    permissionPresets: h.permissionPresets,
    agentDefaultModel: h.agentDefaultModel,
    webServer: h.webServer,
    connection: h.connection,
    logger: { warn() {} },
    provide(name, service) { h.provided = h.provided || {}; h.provided[name] = service; return () => { if (h.provided && h.provided[name] === service) delete h.provided[name] } },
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
  h.http = async (routePath, { method = 'GET', url = routePath, body, headers = {}, rawBody, remoteAddress = '127.0.0.1' } = {}) => {
    const route = h.routes.get(routePath)
    assert.ok(route, '路由没有注册：' + routePath)
    let resolveDone
    const done = new Promise(resolve => { resolveDone = resolve })
    const res = {
      statusCode: 200, headers: {}, body: '',
      setHeader(name, value) { this.headers[name.toLowerCase()] = String(value) },
      end(text = '') { this.body += text; resolveDone(this) },
    }
    const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body)
    const req = {
      method, url, headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      socket: { remoteAddress },
      async *[Symbol.asyncIterator]() { if (payload !== undefined) yield Buffer.from(payload) },
    }
    route.handler(req, res)
    await done
    return { status: res.statusCode, headers: res.headers, ...(res.body ? JSON.parse(res.body) : {}) }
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
    if (oldDisableClaude === undefined) delete process.env.DSH_SESSION_MANAGER_DISABLE_CLAUDE
    else process.env.DSH_SESSION_MANAGER_DISABLE_CLAUDE = oldDisableClaude
    if (oldDisableFabric === undefined) delete process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC
    else process.env.DSH_SESSION_MANAGER_DISABLE_FABRIC = oldDisableFabric
    if (oldFabricPort === undefined) delete process.env.DSH_SESSION_MANAGER_FABRIC_PORT
    else process.env.DSH_SESSION_MANAGER_FABRIC_PORT = oldFabricPort
    if (oldFabricUdp === undefined) delete process.env.DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT
    else process.env.DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT = oldFabricUdp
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
  assert.equal(h.tool(h.a, 'session_workspaces') !== undefined, true, 'contact 也可见只读目录')
  const contactDir = await h.invoke(h.a, 'session_workspaces', {})
  assert.equal(contactDir.status, 'completed')
  assert.ok(Array.isArray(contactDir.workspaces))
  assert.deepEqual(h.registry.getAll(h.a).map(x => x.name).sort(), ['session_task', 'session_workspaces'])
  assert.deepEqual(h.registry.getAll(h.b), [])
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  assert.deepEqual(h.registry.getAll(h.a).map(x => x.name).sort(), ['session_manage', 'session_task', 'session_workspaces'])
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
  assert.equal(h.b.steered.length, 1, '跨会话请求走 steer 插话')
  const relay = h.b.followups[0]
  assert.equal(relay.source.kind, 'user')
  assert.equal(relay.source.sessionManager, true)
  assert.match(relay.content[0].text, /跨会话请求/)
  await h.completeTurn(h.b, 7, '这是最终答复。', relay)
  const out = await pending
  assert.equal(out.status, 'completed')
  assert.equal(out.reply, '这是最终答复。')
  assert.equal(h.a.followups.length, 0)
  assert.equal(h.a.steered.length, 0, '同步拿到结果，不再补发回执')
  const req = (await h.ledger.listRequests())[0]
  assert.equal(req.status, 'completed')
  assert.ok(req.receiptSentAt, '同步拿到的结果标记为已交付，不再补回执')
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
  assert.equal(h.a.steered.length, 1, '异步回执走 steer 插话')
  assert.equal(receipt.source.purpose, 'receipt')
  assert.match(receipt.content[0].text, /迟到的答复/)
  assert.match(receipt.content[0].text, /跨会话回执/)
  req = await h.ledger.getRequest(out.request_id)
  assert.equal(req.status, 'completed')
  assert.equal(req.reply, '迟到的答复', '异步完成的 DSH 请求也要把最终答复写入账本')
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
  await until(() => h.registry.getAll(h.b).length === 3, '乙仍有自己的管理授权')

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
  assert.equal(h.a.steered.length, 1, '停止回执走 steer 插话')

  const archived = await h.invoke(h.a, 'session_manage', { action: 'archive', to: 'dsh:b' })
  assert.equal(archived.status, 'completed')
  assert.ok(h.archived.has('b'))
  const blocked = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '不应投递' })
  assert.equal(blocked.status, 'unreachable')
  const restored = await h.invoke(h.a, 'session_manage', { action: 'unarchive', to: 'dsh:b' })
  assert.equal(restored.status, 'completed')
  assert.ok(!h.archived.has('b'))

  const releaseDsh = await h.invoke(h.a, 'session_manage', { action: 'release', to: 'dsh:b' })
  assert.equal(releaseDsh.status, 'unsupported')
  assert.equal(releaseDsh.released, false)
})

test('create 的默认执行权限由用户插件设置控制、不能超过上限；access 转授独立于执行权限', async t => {
  const h = await harness({ callerPermission: 'workspace-write' })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')

  // 默认设置是 full：即使调用者自身 preset 只是 workspace-write、宿主默认也是 workspace-write，新建仍得到完全权限。
  const full = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区乙', title: '默认全权的初始会话' })
  assert.equal(full.status, 'completed')
  const fullRaw = full.session_id.slice(4)
  assert.equal(full.actual.permission, 'danger-full-access')
  assert.equal(full.actual.permission_source, 'plugin_setting')
  assert.equal(h.sessionPermission.get(fullRaw), 'danger-full-access')
  assert.equal(await h.ledger.levelOf(full.session_id), 'none')
  assert.equal(h.createCalls, 1)

  // 用户把创建默认权限降为工作区可写；显式要求更高会被挡下且不会先建空会话。
  const changed = await h.ledger.setSettings({ createdSessionPermission: 'workspace' })
  assert.equal(changed.changed, true)
  const escalated = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区乙', permission: 'danger-full-access' })
  assert.equal(escalated.status, 'needs_user')
  assert.equal(escalated.requested_permission, 'danger-full-access')
  assert.equal(escalated.configured_created_session_permission, 'workspace')
  assert.equal(h.createCalls, 1)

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
  assert.equal(out.actual.permission, 'workspace-write')
  assert.equal(out.actual.permission_source, 'explicit')
  assert.equal(h.agents.get(raw).selection().model, 'big-model')
  assert.equal(h.agents.get(raw).selection().reasoningEffort, 'low')
  assert.equal(out.actual.provider, 'deepseek')
  assert.equal(out.actual.model, 'big-model')
  assert.equal(out.actual.reasoning_effort, 'low')
  assert.equal(out.actual.access, 'none')
  assert.equal(await h.ledger.levelOf(out.session_id), 'none', 'create without access stays unauthorised')
  assert.equal(h.agents.get(raw).followups.length, 1)
  const listed = await h.invoke(h.a, 'session_manage', { action: 'list', query: '新建的测试会话' })
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].id, out.session_id)

  const badAccess = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区乙', access: 'owner' })
  assert.equal(badAccess.status, 'failed')
  assert.match(badAccess.reason, /access 只能是/)
  assert.equal(h.createCalls, 2)

  const delegated = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区甲', title: '创建时带授权', access: 'contact' })
  assert.equal(delegated.status, 'completed')
  assert.equal(delegated.actual.permission, 'workspace-write')
  assert.equal(delegated.actual.permission_source, 'plugin_setting')
  assert.equal(delegated.actual.access, 'contact')
  assert.equal(await h.ledger.levelOf(delegated.session_id), 'contact')
  const delegateAgent = h.agents.get(delegated.session_id.slice(4))
  assert.ok(h.tool(delegateAgent, 'session_task'))
  assert.equal(h.tool(delegateAgent, 'session_manage'), undefined)
  const grants = await h.ledger.listGrants({ target: delegated.session_id })
  assert.ok(grants.some(g => g.source.kind === 'session' && g.source.sessionId === 'dsh:a' && g.level === 'contact'))
  assert.equal(h.createCalls, 3)
})

test('create 可以给未注册的绝对目录新建 DSH 工作区并立刻在其中建会话；未知名字不误建', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  const tempRoot = await mkdtemp(join(tmpdir(), 'dsm-new-ws-'))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))
  const newPath = join(tempRoot, '新工作区')
  await assert.rejects(stat(newPath), '测试前目录应不存在')
  const out = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: newPath, title: '新工作区的首会话' })
  assert.equal(out.status, 'completed')
  assert.match(out.session_id, /^dsh:new-/)
  assert.equal((await stat(newPath)).isDirectory(), true, '绝对目录应由 create 创建')
  const ws = h.workspaces.find(w => w.path === newPath)
  assert.ok(ws, '绝对目录应被注册成 DSH 工作区')
  assert.equal(ws.title, '新工作区')
  assert.deepEqual(ws.sessionIds, [out.session_id.slice(4)])
  assert.equal(h.agents.get(out.session_id.slice(4)).session.header.cwd, newPath)
  assert.equal(h.createCalls, 1)
  const countBefore = h.workspaces.length
  const missing = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '不存在的名字' })
  assert.equal(missing.status, 'unreachable')
  assert.equal(h.workspaces.length, countBefore, '普通名字不能在找不到工作区时被当成新目录创建')
  assert.equal(h.createCalls, 1, '未找到工作区时不能先建空会话')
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
  assert.equal(relay.source.kind, 'user')
  assert.equal(relay.source.sessionManager, true)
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
  assert.ok(h.a.steered.some(m => m.source.requestId === toClaude.request_id), 'DSH 信箱里的 Claude 回执走 steer 插话')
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

test('Claude 管理者经邮箱路由 DSH 管理：实时重验授权、用户设置控制默认权限与上限、access 转授、首条请求回执与收回后拒绝', async t => {
  const h = await harness({ defaultPermission: 'workspace-write' })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('claude:cm', 'manage')

  const waitResult = async callId => {
    let found = null
    await until(async () => {
      const items = await listEnvelopes('claude', process.env)
      found = items.map(x => x.envelope).find(e => e.kind === 'manager_result' && e.callId === callId) || null
      return !!found
    }, 'manager_result ' + callId, 4000)
    return found
  }
  const send = async (callId, args) => {
    await enqueue('dsh', { kind: 'manager_action', callId, fromId: 'claude:cm', fromTitle: 'Claude 管家',
      fromCwd: '/work/cm', args, createdAt: Date.now(), expiresAt: Date.now() + 60000 }, process.env)
    return await waitResult(callId)
  }

  h.b.status = 'running'
  let env = await send('adm-stop-1', { action: 'stop', to: 'dsh:b' })
  assert.equal(env.toId, 'claude:cm')
  assert.equal(env.result.status, 'completed')
  assert.equal(env.result.stopped, true)
  assert.equal(h.b.cancelled, 1)

  // 默认 full：不再需要 Claude 报权限快照，也不比较管理者自身 preset；用户设置让新建 DSH 得到完全权限。
  env = await send('adm-create-default-full', { action: 'create', workspace: '工作区乙', title: 'Claude 管家的全权子任务' })
  assert.equal(env.result.status, 'completed')
  assert.equal(env.result.actual.permission, 'danger-full-access')
  assert.equal(env.result.actual.permission_source, 'plugin_setting')
  assert.equal(env.result.actual.access, 'none')
  assert.equal(h.sessionPermission.get(env.result.session_id.slice(4)), 'danger-full-access')
  assert.equal(await h.ledger.levelOf(env.result.session_id), 'none')
  assert.equal(h.createCalls, 1)

  // 用户设置改为 workspace：默认与显式上限随之改变，越限不创建。
  await h.ledger.setSettings({ createdSessionPermission: 'workspace' })
  env = await send('adm-create-over-ceiling', { action: 'create', workspace: '工作区乙', permission: 'danger-full-access' })
  assert.equal(env.result.status, 'needs_user')
  assert.equal(env.result.requested_permission, 'danger-full-access')
  assert.equal(env.result.configured_created_session_permission, 'workspace')
  assert.equal(h.createCalls, 1)

  env = await send('adm-create-2', { action: 'create', workspace: '工作区乙', title: 'Claude 管家的只读子任务',
    permission: 'workspace-write', access: 'contact', message: '请汇报状态', expect_reply: true })
  const created = env.result
  assert.equal(created.status, 'accepted')
  assert.match(created.session_id, /^dsh:new-/)
  assert.equal(h.createCalls, 2)
  const raw = created.session_id.slice(4)
  assert.equal(h.sessionPermission.get(raw), 'workspace-write')
  assert.equal(created.actual.permission, 'workspace-write')
  assert.equal(created.actual.permission_source, 'explicit')
  assert.equal(created.actual.access, 'contact')
  assert.equal(await h.ledger.levelOf(created.session_id), 'contact')
  assert.equal(h.titles.get(raw), ACCESS_TITLE_MARKS.contact + 'Claude 管家的只读子任务')
  let req = await h.ledger.getRequest(created.request_id)
  assert.equal(req.from, 'claude:cm')
  assert.equal(req.fromTitle, 'Claude 管家')
  assert.equal(req.to, created.session_id)
  assert.equal(req.status, 'accepted')
  const targetAgent = h.agents.get(raw)
  assert.equal(h.tool(targetAgent, 'session_manage'), undefined)
  assert.ok(h.tool(targetAgent, 'session_task'))
  await until(() => targetAgent.followups.length === 1, '目标收到首条请求', 3000)
  await h.completeTurn(targetAgent, 31, 'REMOTE_DSH_DONE', targetAgent.followups[0])
  let receipt = null
  await until(async () => {
    const items = await listEnvelopes('claude', process.env)
    receipt = items.map(x => x.envelope).find(e => e.kind === 'receipt' && e.requestId === created.request_id) || null
    return !!receipt
  }, 'Claude 收到 DSH 回执', 3000)
  assert.equal(receipt.toId, 'claude:cm')
  assert.match(receipt.text, /REMOTE_DSH_DONE/)
  req = await h.ledger.getRequest(created.request_id)
  assert.equal(req.status, 'completed')
  assert.ok(req.receiptSentAt)

  // access 是管理档位转授，不改变执行权限；新建时可以直接授予自己可转出的 manage。
  env = await send('adm-create-access-manage', { action: 'create', workspace: '工作区乙', access: 'manage' })
  assert.equal(env.result.status, 'completed')
  assert.equal(env.result.actual.access, 'manage')
  assert.equal(env.result.actual.permission, 'workspace-write')
  assert.equal(env.result.actual.permission_source, 'plugin_setting')
  assert.equal(await h.ledger.levelOf(env.result.session_id), 'manage')
  assert.ok(h.tool(h.agents.get(env.result.session_id.slice(4)), 'session_manage'))
  assert.equal(h.createCalls, 3)

  // 用户设置再降为 readonly：显式 workspace-write 被挡，省略 permission 得到只读。
  await h.ledger.setSettings({ createdSessionPermission: 'readonly' })
  env = await send('adm-create-readonly-ceiling', { action: 'create', workspace: '工作区乙', permission: 'workspace-write' })
  assert.equal(env.result.status, 'needs_user')
  assert.equal(h.createCalls, 3)
  env = await send('adm-create-readonly-default', { action: 'create', workspace: '工作区乙', title: 'Claude 管家的只读默认任务' })
  assert.equal(env.result.status, 'completed')
  assert.equal(h.sessionPermission.get(env.result.session_id.slice(4)), 'read-only')
  assert.equal(env.result.actual.permission, 'read-only')
  assert.equal(env.result.actual.permission_source, 'plugin_setting')
  assert.equal(env.result.actual.access, 'none')
  assert.equal(h.createCalls, 4)

  const callsBeforeBad = h.createCalls
  env = await send('adm-create-bad-access', { action: 'create', workspace: '工作区乙', access: 'owner' })
  assert.equal(env.result.status, 'failed')
  assert.match(env.result.reason, /access 只能是/)
  assert.equal(h.createCalls, callsBeforeBad)

  await h.ledger.revokeByUser({ target: 'claude:cm' })
  const cancelledBefore = h.b.cancelled
  h.b.status = 'running'
  env = await send('adm-stop-after-revoke', { action: 'stop', to: 'dsh:b' })
  assert.equal(env.result.status, 'failed')
  assert.match(env.result.reason, /没有有效的「管理」授权/)
  assert.equal(h.b.cancelled, cancelledBefore)
})


test('同源授权接口：用户可改档、看见多来源警告、收回其他来源与全部来源', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  assert.ok(h.routes.has('/session-manager/access'))
  assert.ok(h.routes.has('/session-manager/overview'))

  const denied = await h.http('/session-manager/access', { url: '/session-manager/access?sessionId=dsh:a', headers: { 'x-test-deny': '1' } })
  assert.equal(denied.status, 401)
  const wrongType = await h.http('/session-manager/access', { method: 'POST', headers: { 'content-type': 'text/plain' }, rawBody: '{}' })
  assert.equal(wrongType.status, 415)
  const noId = await h.http('/session-manager/access', { url: '/session-manager/access' })
  assert.equal(noId.status, 400)

  let out = await h.http('/session-manager/access', { url: '/session-manager/access?sessionId=dsh:a' })
  assert.equal(out.status, 200)
  assert.equal(out.snapshot.effective_level, 'none')
  assert.equal(h.registry.getAll(h.a).length, 0)

  out = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:a', level: 'manage' } })
  assert.equal(out.ok, true)
  assert.equal(out.snapshot.effective_level, 'manage')
  assert.equal(out.snapshot.user_level, 'manage')
  assert.ok(h.tool(h.a, 'session_manage'), '改档后工具应立即可见')

  await h.ledger.grantBySession({ from: 'dsh:a', to: 'dsh:b', level: 'manage' })
  out = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:b', level: 'contact' } })
  assert.equal(out.snapshot.user_level, 'contact')
  assert.equal(out.snapshot.effective_level, 'manage')
  assert.match(out.warning, /其他管理会话/)
  const delegated = out.snapshot.grants.find(grant => grant.source_kind === 'session')
  assert.ok(delegated)
  assert.equal(stripAccessTitleMark(delegated.source_title), '甲主会话')

  out = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:b', level: 'contact', revoke_other_sources: true } })
  assert.equal(out.snapshot.effective_level, 'contact')
  assert.equal(out.snapshot.grants.length, 1)
  assert.equal(out.snapshot.grants[0].source_kind, 'user')
  assert.equal(out.warning, undefined)

  // 管理会话再转授一条 manage，用户逐条收回它，自己的 contact 保留。
  const again = await h.ledger.grantBySession({ from: 'dsh:a', to: 'dsh:b', level: 'manage' })
  assert.equal(await h.ledger.levelOf('dsh:b'), 'manage')
  out = await h.http('/session-manager/access', { method: 'POST', body: { op: 'revoke_grant', grant_id: again.grant.id } })
  assert.equal(out.revoked, 1)
  assert.equal(out.snapshot.effective_level, 'contact')
  const revokeAgain = await h.http('/session-manager/access', { method: 'POST', body: { op: 'revoke_grant', grant_id: again.grant.id } })
  assert.equal(revokeAgain.ok, true)
  assert.equal(revokeAgain.revoked, 0)

  // “无”撤所有来源，不只撤用户直接那条。
  await h.ledger.grantBySession({ from: 'dsh:a', to: 'dsh:b', level: 'manage' })
  out = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:b', level: 'none' } })
  assert.equal(out.snapshot.effective_level, 'none')
  assert.equal(out.snapshot.grants.length, 0)
  assert.equal(h.registry.getAll(h.b).length, 0)
  assert.deepEqual((await h.ledger.listGrants({ target: 'dsh:b' })), [])

  const overview = await h.http('/session-manager/overview')
  assert.equal(overview.ok, true)
  assert.equal(overview.sessions.find(row => row.id === 'dsh:a').effective_level, 'manage')
  assert.equal(overview.sessions.some(row => row.id === 'dsh:b'), false, '设置页只返回仍有授权的会话')
  assert.equal(overview.sessions.length, 1)
  const postOverview = await h.http('/session-manager/overview', { method: 'POST', body: {} })
  assert.equal(postOverview.status, 405)
  const badOp = await h.http('/session-manager/access', { method: 'POST', body: { op: 'make_admin', target: 'dsh:a' } })
  assert.equal(badOp.status, 400)
  const unknown = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:missing', level: 'contact' } })
  assert.equal(unknown.status, 404)
})

test('跨设备设置接口：fabric 禁用时 available=false；启用后可生成 6 位配对码，非法配对码/未知操作被拒绝，非本机被拒', async t => {
  // 默认 harness 关闭 fabric：接口存在但返回 available:false，页面显示提示
  const off = await harness()
  t.after(() => off.cleanup())
  assert.ok(off.routes.has('/session-manager/devices'))
  let out = await off.http('/session-manager/devices')
  assert.equal(out.status, 200)
  assert.equal(out.ok, true)
  assert.equal(out.available, false)
  // 启用 fabric 的实例
  const h = await harness({ fabric: true })
  t.after(() => h.cleanup())
  out = await h.http('/session-manager/devices')
  assert.equal(out.status, 200)
  assert.equal(out.available, true)
  assert.ok(out.this_device && out.this_device.deviceId.startsWith('dev-'))
  assert.ok(out.this_device.httpPort > 0)
  assert.deepEqual(out.devices, [])
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'generate_code' } })
  assert.equal(out.status, 200)
  assert.match(out.pairing.code, /^\d{6}$/)
  assert.equal(out.pairing.expires_in_sec > 0, true)
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'pair', code: 'abc' } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'invalid-code')
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'pair', code: '000000', address: '127.0.0.1:1' } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'pair-failed')
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'unpair', to: '' } })
  assert.equal(out.status, 400)
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'nope' } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'invalid-op')
  out = await h.http('/session-manager/devices', { method: 'DELETE' })
  assert.equal(out.status, 405)
  // 端口可修改：保存后设备服务在新端口监听，非法端口被拒绝
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'set_port', port: 80 } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'invalid-port')
  const freePort = await new Promise(resolve => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) }) })
  out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'set_port', port: freePort } })
  assert.equal(out.status, 200, JSON.stringify(out))
  assert.equal(out.this_device.httpPort, freePort)
  out = await h.http('/session-manager/devices')
  assert.equal(out.this_device.httpPort, freePort)
  out = await h.http('/session-manager/devices', { headers: { 'x-test-deny': '1' } })
  assert.equal(out.status, 401)
  // 新端口被占用：报错并自动回滚到原端口，设备服务不能失联
  const blocker = net.createServer()
  const busyPort = await new Promise(resolve => blocker.listen(0, '0.0.0.0', () => resolve(blocker.address().port)))
  try {
    out = await h.http('/session-manager/devices', { method: 'POST', body: { op: 'set_port', port: busyPort } })
    assert.equal(out.status, 400)
    assert.equal(out.error.code, 'port-failed')
    out = await h.http('/session-manager/devices')
    assert.equal(out.status, 200)
    assert.equal(out.this_device.httpPort, freePort, '端口修改失败后应恢复原端口')
  } finally { await new Promise(resolve => blocker.close(resolve)) }
})

test('默认创建权限设置接口：默认全权，可改三档并持久化，非法值与其他字段被拒绝，overview 回显', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  assert.ok(h.routes.has('/session-manager/settings'))
  let out = await h.http('/session-manager/settings')
  assert.equal(out.status, 200)
  assert.equal(out.ok, true)
  assert.equal(out.settings.createdSessionPermission, 'full')
  out = await h.http('/session-manager/overview')
  assert.equal(out.settings.createdSessionPermission, 'full')

  out = await h.http('/session-manager/settings', { method: 'POST', body: { created_session_permission: 'workspace' } })
  assert.equal(out.status, 200)
  assert.equal(out.changed, true)
  assert.equal(out.settings.createdSessionPermission, 'workspace')
  assert.equal((await h.ledger.getSettings()).createdSessionPermission, 'workspace')
  out = await h.http('/session-manager/overview')
  assert.equal(out.settings.createdSessionPermission, 'workspace', '设置由共享账本持久化，并随总览返回')
  out = await h.http('/session-manager/settings', { method: 'POST', body: { created_session_permission: 'workspace' } })
  assert.equal(out.changed, false)
  out = await h.http('/session-manager/settings', { method: 'POST', body: { created_session_permission: 'readonly' } })
  assert.equal(out.settings.createdSessionPermission, 'readonly')

  out = await h.http('/session-manager/settings', { method: 'POST', body: { created_session_permission: 'owner' } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'invalid-permission')
  out = await h.http('/session-manager/settings', { method: 'POST', body: { created_session_permission: 'full', extra: 1 } })
  assert.equal(out.status, 400)
  assert.equal(out.error.code, 'invalid-request')
  assert.equal((await h.ledger.getSettings()).createdSessionPermission, 'readonly', '被拒绝的写入不能改变设置')
  out = await h.http('/session-manager/settings', { method: 'POST', headers: { 'content-type': 'text/plain' }, rawBody: '{}' })
  assert.equal(out.status, 415)
  out = await h.http('/session-manager/settings', { method: 'DELETE' })
  assert.equal(out.status, 405)
  out = await h.http('/session-manager/settings', { headers: { 'x-test-deny': '1' } })
  assert.equal(out.status, 401)
})

test('授权快照只查授权来源标题，改档校验也不枚举全部会话', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  let workspaceLists = 0
  const originalWorkspaceList = h.workspaceRegistry.list
  h.workspaceRegistry.list = async () => { workspaceLists += 1; return originalWorkspaceList() }
  const titleReads = []
  const originalReadTitle = h.sessionQuery.readTitle
  h.sessionQuery.readTitle = async id => { titleReads.push(String(id)); return originalReadTitle(id) }

  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.grantBySession({ from: 'dsh:a', to: 'dsh:b', level: 'contact' })
  const first = await h.http('/session-manager/access', { url: '/session-manager/access?sessionId=dsh:b' })
  assert.equal(first.status, 200)
  assert.equal(first.snapshot.effective_level, 'contact')
  const delegated = first.snapshot.grants.find(grant => grant.source_kind === 'session')
  assert.equal(stripAccessTitleMark(delegated.source_title), '甲主会话')
  assert.equal(workspaceLists, 0, '快照不能走 getMainRecords 全量列表')
  assert.ok(titleReads.every(id => id === 'a'), '只读取转授来源的标题，不读所有会话')

  const changed = await h.http('/session-manager/access', { method: 'POST', body: { op: 'set_level', target: 'dsh:b', level: 'manage' } })
  assert.equal(changed.status, 200)
  assert.equal(changed.snapshot.effective_level, 'manage')
  assert.equal(workspaceLists, 0, '改档校验只用单会话存在性查询')
  // Title cache may satisfy the mark sync without another readTitle call.
  await until(() => h.titles.get('b') === ACCESS_TITLE_MARKS.manage + '乙目标', '改档后目标标题加上管理标记')
  assert.equal(workspaceLists, 0, '目标标记同步仍然不能枚举全部会话')
  assert.ok(titleReads.every(id => id === 'a' || id === 'b'))
})
test('delete：DSH 活会话释放 handle、移出工作区、删存储并撤授权；没有 handle 不假删，不能自删', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.grantByUser('dsh:b', 'contact')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  const blocked = await h.invoke(h.a, 'session_manage', { action: 'delete', to: 'dsh:b' })
  assert.equal(blocked.status, 'needs_user')
  assert.equal(blocked.deleted, false)
  assert.ok(h.agents.has('b'))
  assert.ok(h.sessions.has('b'))
  assert.equal(await h.ledger.levelOf('dsh:b'), 'contact')
  const root = h.sessionPersistence.config.root
  const sd = join(root, 'proj', 'b')
  await mkdir(sd, { recursive: true })
  await writeFile(join(sd, 'session.v4.jsonl.zstd'), 'x')
  const pc = join(h.dir, 'storages', 'session_projcache', 'sessions', 'b.json')
  await mkdir(dirname(pc), { recursive: true })
  await writeFile(pc, '{}')
  let disposed = false
  h.agentLoop.ownership.liveAgents.add(async () => {
    h.agents.delete('b'); h.sessions.delete('b'); disposed = true
  })
  for (const handler of h.handlers.get('agent/created') || []) handler({ agent: h.b })
  const done = await h.invoke(h.a, 'session_manage', { action: 'delete', to: 'dsh:b' })
  assert.equal(done.status, 'completed')
  assert.equal(done.deleted, true)
  assert.equal(disposed, true)
  assert.ok(!h.agents.has('b'))
  assert.ok(!h.sessions.has('b'))
  assert.ok(!h.workspaces.find(w => w.id === 'ws-b').sessionIds.includes('b'))
  assert.equal(done.session_dirs, 1)
  assert.equal(await h.ledger.levelOf('dsh:b'), 'none')
  await assert.rejects(stat(sd))
  await assert.rejects(stat(pc))
  const self = await h.invoke(h.a, 'session_manage', { action: 'delete', to: 'dsh:a' })
  assert.equal(self.status, 'failed')
  assert.ok(h.agents.has('a'))
})
test('回执去重+合并：receiptSentAt 已有跳过，同 origin 多条完成只发一条合并回执', async t => {
  const h = await harness({ waitMs: 20 })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'contact')
  await until(() => !!h.tool(h.a, 'session_task'), '工具出现')
  const outs = []
  for (const message of ['第一件', '第二件', '第三件']) outs.push(await h.invoke(h.a, 'session_task', { to: 'dsh:b', message }))
  for (const out of outs) assert.equal(out.status, 'accepted')
  await h.ledger.updateRequest(outs[0].request_id, { receiptSentAt: 123 })
  await h.fire(h.b, 'turn/start', { turn: 22 })
  for (const msg of h.b.followups.slice(0, 3)) await h.fire(h.b, 'user/message', { ...msg })
  await h.fire(h.b, 'assistant/message', { turn: 22, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '合并回执答复' }] } })
  await h.fire(h.b, 'turn/end', { turn: 22, reason: { kind: 'completed' } })
  await until(() => h.a.followups.length === 1, '合并回执到达')
  assert.equal(h.a.steered.length, 1, '合并回执走 steer 插话')
  const text = h.a.followups[0].content[0].text
  assert.match(text, /已合并 2 条/)
  assert.ok(text.includes(outs[1].request_id))
  assert.ok(text.includes(outs[2].request_id))
  assert.ok(!text.includes(outs[0].request_id), '已有 receiptSentAt 的请求不应再回执')
  assert.equal(h.a.followups.length, 1)
  for (const out of outs) assert.equal((await h.ledger.getRequest(out.request_id)).status, 'completed')
  await until(async () => (await h.ledger.getRequest(outs[1].request_id)).receiptSentAt > 0, '合并回执写入 receiptSentAt')
  assert.equal((await h.ledger.getRequest(outs[1].request_id)).receiptSentAt > 0, true)
  assert.equal((await h.ledger.getRequest(outs[0].request_id)).receiptSentAt, 123)
})

test('stale live：无真实 Agent 的旧记录不显示 live，孤儿 presence 被清，delete 不再 needs_user', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具出现')
  h.addAgent('ghost', { title: '陈旧幽灵', cwd: '/work/b' })
  const root = h.sessionPersistence.config.root
  await mkdir(join(root, 'proj', 'ghost'), { recursive: true })
  await writeFile(join(root, 'proj', 'ghost', 'session.v4.jsonl.zstd'), 'x')
  await publishPresence({ runtime: 'dsh', id: 'dsh:ghost', rawId: 'ghost', title: '陈旧幽灵', cwd: '/work/b', live: true }, process.env)
  h.agents.delete('ghost')
  const originalList = h.sessionQuery.listSessions
  h.sessionQuery.listSessions = async () => (await originalList()).map(r => r.header?.id === 'ghost' ? { ...r, live: true } : r)
  const listed = await h.invoke(h.a, 'session_manage', { action: 'list', query: '陈旧幽灵' })
  assert.equal(listed.sessions.length, 1)
  assert.equal(listed.sessions[0].live, false, 'live 只信真实 agent registry，不信 raw.live')
  const status = await h.invoke(h.a, 'session_manage', { action: 'status', to: 'dsh:ghost' })
  assert.equal(status.session.live, false)
  await until(async () => !(await readPresence('dsh', { env: process.env })).some(p => p.id === 'dsh:ghost'), '孤儿 presence 被清', 4000)
  const done = await h.invoke(h.a, 'session_manage', { action: 'delete', to: 'dsh:ghost' })
  assert.equal(done.status, 'completed')
  assert.equal(done.deleted, true)
})

test('session_manage fork：分叉 DSH 会话、默认标题递增、at_seq 透传、Claude 目标拒绝', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  const first = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'dsh:b' })
  assert.equal(first.status, 'completed')
  assert.equal(first.from, 'dsh:b')
  assert.match(first.session_id, /^dsh:fork-/)
  assert.equal(first.title, '乙目标 (1)')
  assert.equal(h.forkCalls.length, 1)
  assert.equal(h.forkCalls[0].sessionId, 'b')
  assert.equal(h.forkCalls[0].atSeq, undefined)
  const raw = first.session_id.slice(4)
  assert.equal(h.titles.get(raw), '乙目标 (1)')
  assert.ok(h.workspaces.find(w => w.id === 'ws-b').sessionIds.includes(raw))

  const second = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'dsh:b', at_seq: 7, title: ' 分支丙 ' })
  assert.equal(second.status, 'completed')
  assert.equal(second.title, '分支丙')
  assert.equal(second.at_seq, 7)
  assert.equal(h.forkCalls[1].atSeq, 7)
  assert.equal(h.titles.get(second.session_id.slice(4)), '分支丙')

  const third = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'dsh:b' })
  assert.equal(third.title, '乙目标 (2)')
  assert.equal(h.titles.get(third.session_id.slice(4)), '乙目标 (2)')

  const bad = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'dsh:b', at_seq: -1 })
  assert.equal(bad.status, 'failed')
  assert.equal(h.forkCalls.length, 3)

  await publishPresence({ runtime: 'claude', id: 'claude:fork-src', rawId: 'fork-src', title: 'Claude 分支源', cwd: '/work/b', live: true }, process.env)
  const no = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'claude:fork-src' })
  assert.equal(no.status, 'failed')
  assert.match(no.reason, /只支持 DSH/)
})

test('settleStoppedRequests：stop 后残留 active 请求结算 stopped，waiter 写 receiptSentAt 不重复回执', async () => {
  const records = new Map([
    ['r-wait', { id: 'r-wait', to: 'claude:x', status: 'accepted' }],
    ['r-receipt', { id: 'r-receipt', to: 'claude:x', status: 'accepted' }],
    ['r-done', { id: 'r-done', to: 'claude:x', status: 'completed' }],
  ])
  const ledger = {
    async updateRequest(id, patch, opts = {}) {
      const row = records.get(id)
      if (!row || (opts.ifStatusIn && !opts.ifStatusIn.includes(row.status))) return { changed: false }
      const next = { ...row, ...patch }
      records.set(id, next)
      return { changed: true, request: next }
    },
  }
  let settled
  const waiters = new Map([['r-wait', { resolve: value => { settled = value } }]])
  let delivered
  const n = await settleStoppedRequests('claude:x', [...records.values()], { ledger, waiters, deliverReceiptEntries: async entries => { delivered = entries; return entries.length } })
  assert.equal(n, 2)
  assert.equal(records.get('r-wait').status, 'stopped')
  assert.ok(records.get('r-wait').receiptSentAt)
  assert.equal(records.get('r-receipt').status, 'stopped')
  assert.equal(records.get('r-receipt').receiptSentAt, undefined)
  assert.equal(records.get('r-done').status, 'completed')
  assert.equal(waiters.has('r-wait'), false)
  assert.equal(settled.status, 'stopped')
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].request.id, 'r-receipt')
  assert.equal(delivered[0].status, 'stopped')
})

test('list_workspaces：按注册工作区分组且含空工作区；未归属会话单列并带 workspace_id/归档/access', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  h.workspaces.push({ id: 'ws-empty', title: '空工作区', path: '/work/empty', sessionIds: [] })
  h.addAgent('c', { title: '游离会话', cwd: '/work/other' })
  h.archived.add('b')
  await publishPresence({ runtime: 'claude', id: 'claude:cx1', rawId: 'cx1', title: 'Claude 工作区会话', cwd: '/work/claude-project', live: true }, process.env)
  const out = await h.invoke(h.a, 'session_manage', { action: 'list_workspaces' })
  assert.equal(out.status, 'completed')
  assert.equal(out.total_workspaces, 3)
  assert.equal(out.total_sessions, 4)
  assert.equal(out.total_claude_workspaces, 1)
  assert.equal(out.claude_workspaces[0].path, '/work/claude-project')
  assert.deepEqual(out.claude_workspaces[0].sessions.map(s => s.id), ['claude:cx1'])
  assert.equal(out.claude_workspaces[0].sessions[0].workspace_id, '')
  assert.equal(out.claude_workspaces[0].sessions[0].desktop_local, false)
  assert.ok(Array.isArray(out.claude_desktop_workspaces))
  assert.equal(out.total_claude_desktop_workspaces, out.claude_desktop_workspaces.length)
  const wsA = out.workspaces.find(w => w.id === 'ws-a')
  const wsB = out.workspaces.find(w => w.id === 'ws-b')
  const wsEmpty = out.workspaces.find(w => w.id === 'ws-empty')
  assert.ok(wsA && wsB && wsEmpty)
  assert.deepEqual(wsA.sessions.map(s => s.id), ['dsh:a'])
  assert.equal(wsA.sessions[0].workspace_id, 'ws-a')
  assert.equal(wsB.sessions[0].archived, true)
  assert.equal(wsB.archived_count, 1)
  assert.deepEqual(wsEmpty.sessions, [])
  assert.equal(wsEmpty.session_count, 0)
  assert.deepEqual(out.unassigned_sessions.map(s => s.id), ['dsh:c'])
  assert.equal(out.unassigned_sessions[0].workspace_id, '')
  const normal = await h.invoke(h.a, 'session_manage', { action: 'list' })
  assert.equal(normal.sessions.find(s => s.id === 'dsh:a').workspace_id, 'ws-a')
  const brief = await h.invoke(h.a, 'session_workspaces', {})
  assert.equal(brief.status, 'completed')
  assert.equal(brief.brief, true)
  assert.deepEqual(Object.keys(brief.workspaces.find(w => w.id === 'ws-a').sessions[0]).sort(), ['access', 'archived', 'desktop_local', 'id', 'last_activity_at', 'live', 'runtime', 'title'])
  assert.equal('workspace_id' in brief.workspaces.find(w => w.id === 'ws-a').sessions[0], false)
  const wsFull = await h.invoke(h.a, 'session_workspaces', { brief: false })
  assert.equal(wsFull.brief, false)
  assert.equal(wsFull.workspaces.find(w => w.id === 'ws-a').sessions[0].workspace_id, 'ws-a')
  const manageBrief = await h.invoke(h.a, 'session_manage', { action: 'list_workspaces', brief: true })
  assert.equal(manageBrief.brief, true)
  assert.equal(manageBrief.total_sessions, 4)
})

test('session_manage rename：改 DSH 标题并保留当前档位前缀，参数校验', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  const r = await h.invoke(h.a, 'session_manage', { action: 'rename', to: 'dsh:b', title: ' 新名字 ' })
  assert.equal(r.status, 'completed')
  assert.equal(r.title, '新名字')
  assert.equal(h.titles.get('b'), '新名字')
  await h.ledger.grantByUser('dsh:b', 'contact')
  await until(() => String(h.titles.get('b') || '').startsWith('C · '), 'b 档位标题前缀', 4000)
  const r2 = await h.invoke(h.a, 'session_manage', { action: 'rename', to: 'dsh:b', title: 'C · 新名字2' })
  assert.equal(r2.status, 'completed')
  assert.equal(r2.title, 'C · 新名字2')
  assert.equal(h.titles.get('b'), 'C · 新名字2')
  const miss = await h.invoke(h.a, 'session_manage', { action: 'rename', to: 'dsh:b' })
  assert.equal(miss.status, 'failed')
  const long = await h.invoke(h.a, 'session_manage', { action: 'rename', to: 'dsh:b', title: 'x'.repeat(201) })
  assert.equal(long.status, 'failed')
})

test('list 分页与 last_activity_at：limit/offset/next_offset，DSH prompt time 映射', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  h.addAgent('c', { title: '丙', cwd: '/work/a' })
  h.addAgent('d', { title: '丁', cwd: '/work/a' })
  h.sessionQuery.getListMetadata = session => ({ blank: false, lastPromptAt: session.id === 'a' ? 111 : 222 })
  const p1 = await h.invoke(h.a, 'session_manage', { action: 'list', limit: 2 })
  assert.equal(p1.sessions.length, 2)
  assert.equal(p1.total, 4)
  assert.equal(p1.limit, 2)
  assert.equal(p1.offset, 0)
  assert.equal(p1.next_offset, 2)
  assert.equal(p1.truncated, true)
  assert.equal(p1.sessions[0].id, 'dsh:a')
  assert.equal(p1.sessions[0].last_activity_at, 111)
  const p2 = await h.invoke(h.a, 'session_manage', { action: 'list', limit: 2, offset: 2 })
  assert.equal(p2.sessions.length, 2)
  assert.equal(p2.next_offset, undefined)
  assert.equal(p2.truncated, undefined)
  const bad = await h.invoke(h.a, 'session_manage', { action: 'list', limit: 0 })
  assert.equal(bad.status, 'failed')
  const st = await h.invoke(h.a, 'session_manage', { action: 'status', to: 'dsh:b' })
  assert.equal(st.session.last_activity_at, 222)
})

test('session_manage search：DSH 全文 snippet/cursor + Claude metadata fallback，空 query 拒绝', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  await publishPresence({ runtime: 'claude', id: 'claude:cs1', rawId: 'cs1', title: '关于话题甲', cwd: '/work/cs', live: true }, process.env)
  let got
  h.sessionQuery.searchSessions = async req => {
    got = req
    return { items: [{ header: { id: 'b' }, bestMatch: { snippet: '这是关于 话题甲 的片段', time: 1234, seq: 9 } }], nextCursor: 'cur-2' }
  }
  const out = await h.invoke(h.a, 'session_manage', { action: 'search', query: '话题甲', limit: 5 })
  assert.equal(out.status, 'completed')
  assert.equal(got.query, '话题甲')
  assert.equal(got.limit, 5)
  assert.equal(out.next_cursor, 'cur-2')
  const dsh = out.results.find(r => r.id === 'dsh:b')
  assert.ok(dsh)
  assert.equal(dsh.match_type, 'content')
  assert.match(dsh.snippet, /话题甲/)
  assert.equal(dsh.match_time, 1234)
  assert.equal(dsh.match_seq, 9)
  const claude = out.results.find(r => r.id === 'claude:cs1')
  assert.ok(claude)
  assert.equal(claude.match_type, 'metadata')
  assert.ok(claude.snippet.includes('话题甲'))
  const onlyDsh = await h.invoke(h.a, 'session_manage', { action: 'search', query: '话题甲', runtime: 'dsh' })
  assert.equal(onlyDsh.results.some(r => r.runtime === 'claude'), false)
  const empty = await h.invoke(h.a, 'session_manage', { action: 'search', query: '   ' })
  assert.equal(empty.status, 'failed')
})

test('switch(query)：按内容搜到唯一目标（排除自己）并切换；fields 透传', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  let captured = null
  h.sessionSearch = { capabilities: () => ({ enabled: true }), search: async (query, options) => { captured = { query, options }; return { items: [
    { sessionId: 'a', match: { field: 'prompt', snippet: '当前会话也提到这个话题', time: 8, seq: 1 } },
    { sessionId: 'b', match: { field: 'response', snippet: '…昨天聊过的话题的 AI 回复…', time: 9, seq: 2 } },
  ], hasMore: false, complete: true } } }
  const out = await h.invoke(h.a, 'session_manage', { action: 'switch', query: '昨天的话题', fields: ['response'] })
  assert.equal(out.status, 'completed')
  assert.equal(out.changed, true)
  assert.equal(out.to, 'dsh:b')
  assert.equal(out.matched_by, 'content')
  assert.equal(out.content_query, '昨天的话题')
  assert.equal(out.match_field, 'response')
  assert.equal(captured.query.query, '昨天的话题')
  assert.deepEqual(captured.query.fields, ['response'])
  assert.equal(captured.query.limit, 5)
  assert.equal((await h.ledger.getLink('wechat')).target.id, 'dsh:b')
})

test('search fallback：session-query 索引被禁用时扫描 readSession 事件，带 snippet/time/seq', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  h.sessionQuery.searchSessions = async () => { throw new Error('session search is disabled: this deployment configures the session-query index with openAt "never"') }
  h.sessionQuery.readSession = async id => id === 'b'
    ? { events: [
        { type: 'user/message', seq: 2, time: 100, data: { message: { content: [{ type: 'text', text: '无关的话' }] } } },
        { type: 'assistant/message', seq: 3, time: 999, data: { message: { content: [{ type: 'text', text: '这是 话题乙 的回答' }] } } },
      ] }
    : { events: [] }
  const out = await h.invoke(h.a, 'session_manage', { action: 'search', query: '话题乙' })
  assert.equal(out.status, 'completed')
  assert.equal(out.search_mode, 'scan')
  assert.equal(out.next_cursor, null)
  const hit = out.results.find(r => r.id === 'dsh:b')
  assert.ok(hit)
  assert.equal(hit.match_type, 'content')
  assert.equal(hit.match_seq, 3)
  assert.equal(hit.match_time, 999)
  assert.ok(hit.snippet.includes('话题乙'))
})


test('session_manage search：优先 ctx.sessionSearch 新服务（snippet/match_field/has_more），不走旧 searchSessions', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  let captured = null
  h.sessionSearch = {
    capabilities: () => ({ enabled: true, maxLimit: 100 }),
    search: async (query, options) => { captured = { query, options }; return { items: [{ sessionId: 'b', match: { field: 'response', snippet: '…话题甲的片段…', time: 4321, seq: 7 } }], hasMore: true, complete: true } },
  }
  h.sessionQuery.searchSessions = async () => { throw new Error('旧 searchSessions 不应被调用') }
  const out = await h.invoke(h.a, 'session_manage', { action: 'search', query: '话题甲', runtime: 'dsh', limit: 5 })
  assert.equal(out.status, 'completed')
  assert.equal(out.search_mode, 'session_search')
  assert.equal(captured.query.query, '话题甲')
  assert.equal(captured.query.limit, 5)
  assert.equal(captured.options.preferContentExcerpt, true)
  const hit = out.results.find(r => r.id === 'dsh:b')
  assert.ok(hit)
  assert.equal(hit.match_field, 'response')
  assert.equal(hit.match_seq, 7)
  assert.equal(hit.match_time, 4321)
  assert.match(hit.snippet, /话题甲/)
  assert.equal(out.has_more, true)
  assert.equal(out.complete, true)

  await h.invoke(h.a, 'session_manage', { action: 'search', query: '话题甲', runtime: 'dsh', limit: 5, fields: ['response'] })
  assert.deepEqual(captured.query.fields, ['response'])
})

test('switch(delete_self:true)：切走后本轮回复后删除旧会话，保留新连接；不带标记不删', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  await until(() => Boolean(h.tool(h.a, 'session_manage')), '随行权出现')
  let disposed = false
  h.agentLoop.ownership.liveAgents.add(async () => { h.agents.delete('a'); h.sessions.delete('a'); disposed = true })
  for (const handler of h.handlers.get('agent/created') || []) handler({ agent: h.a })
  const out = await h.invoke(h.a, 'session_manage', { action: 'switch', to: 'dsh:b', delete_self: true })
  assert.equal(out.status, 'completed')
  assert.equal(out.changed, true)
  assert.equal(out.to, 'dsh:b')
  assert.equal(out.delete_self_scheduled, true)
  let link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:b')
  assert.equal(link.pendingDelete.id, 'dsh:a')
  const fin = await h.provided.sessionManagerWechatLink.finalizeTurn()
  assert.equal(fin.status, 'completed')
  assert.equal(fin.deleted, true)
  assert.equal(fin.cleared, false, '新连接不应被清掉')
  assert.equal(disposed, true)
  link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:b')
  assert.equal(link.pendingDelete || null, null)
  assert.ok(!h.agents.has('a'))
  // 不带 delete_self 时只切不删
  const plain = await h.invoke(h.b, 'session_manage', { action: 'switch', to: 'dsh:b' })
  assert.equal(plain.status, 'completed')
  link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:b')
  assert.equal(link.pendingDelete || null, null)
  // 目标就是自己时拒绝切换并删除自己
  const self = await h.invoke(h.b, 'session_manage', { action: 'switch', to: 'dsh:b', delete_self: true })
  assert.equal(self.status, 'failed')
  // 删除失败时清掉 pendingDelete，避免卡住后续切换
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:b', '乙目标', '/work/b', '工作区乙', 'ws-b'), pendingDelete: { id: 'dsh:ghost', at: Date.now() } })
  const failFin = await h.provided.sessionManagerWechatLink.finalizeTurn()
  assert.equal(failFin.pending_cleared, true)
  const afterFail = await h.ledger.getLink('wechat')
  assert.equal(afterFail.target.id, 'dsh:b')
  assert.equal(afterFail.pendingDelete || null, null, '删除失败不能留下永不清理的 pendingDelete')
})

test('DSH 目标没有活进程：微信投递、switch 与 session_task 都会自动恢复（resolveAgent）后再投递/切换', async t => {
  const h = await harness({ waitMs: 30 })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  const service = h.provided.sessionManagerWechatLink
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  h.agents.delete('b')
  let resumed = 0
  const originalResolve = h.sessionController.resolveAgent
  h.sessionController.resolveAgent = async id => { resumed += 1; return originalResolve(id) }
  // switch 到没有活进程的 DSH 目标会先恢复，再切指针
  const sw = await h.invoke(h.a, 'session_manage', { action: 'switch', to: 'dsh:b' })
  assert.equal(sw.status, 'completed')
  assert.equal(h.agents.has('b'), true)
  assert.equal(resumed, 1)
  // 微信投递到没有活进程的 DSH 目标：先恢复，再投递（不再“未发送”）
  h.agents.delete('b')
  const pending = service.deliverText('叫醒它')
  await until(() => h.agents.has('b'), 'DSH 目标通过 resolveAgent 自动恢复')
  const agent = h.agents.get('b')
  await until(() => agent.steered.length > 0, '消息投给恢复后的 Agent')
  await h.completeTurn(agent, 1, '醒了', agent.steered[0])
  const outcome = await pending
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.reply, '醒了')
  assert.equal(resumed, 2)
  // session_task 到没有活进程的 DSH 目标同样自动恢复（不再提示先 resume）
  h.agents.delete('b')
  const task = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '任务', expect_reply: false })
  assert.equal(task.status, 'delivered')
  assert.equal(h.agents.has('b'), true)
  assert.equal(resumed, 3)
})

test('局域网跨设备：配对后 list/session_task 经加密设备通道路由到对端；对端也能管理本机；微信不跨设备', async t => {
  const h = await harness({ waitMs: 60, fabric: true })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  const dev = await h.invoke(h.a, 'session_manage', { action: 'devices' })
  assert.equal(dev.status, 'completed')
  assert.ok(dev.this_device.httpPort > 0, '本机设备服务已启动并分配端口')
  // 对端设备：用 core fabric 起一个假设备（处理器记录调用并返回固定结果）
  const dirB = await mkdtemp(join(tmpdir(), 'dsm-fabric-b-'))
  const envB = { ...process.env, DSH_SESSION_MANAGER_LEDGER: join(dirB, 'ledger.json'), DSH_SESSION_MANAGER_FABRIC_PORT: '0', DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT: '0', DSH_SESSION_MANAGER_DEVICE_NAME: 'Windows 主机' }
  delete envB.DSH_SESSION_MANAGER_DISABLE_FABRIC
  const calls = []
  const inboxB = join(dirB, 'inbox')
  const fb = await createFabric({ env: envB, handlers: {
    manage: async (params, from) => { calls.push({ kind: 'manage', params, from }); return { status: 'completed', sessions: [{ id: 'dsh:x', title: '远程 Windows 会话' }], total: 1, remote_device: from.name } },
    task: async (params, from) => { calls.push({ kind: 'task', params, from }); return { status: 'completed', reply: '来自 Windows 的答复', to: params.args.to } },
    file_offer: async (params, from) => { calls.push({ kind: 'file_offer', params, from }); return { status: 'completed', dir: inboxB, target: 'dsh:x' } },
    receipt: async (params, from) => { calls.push({ kind: 'receipt', params, from }); return { status: 'completed', delivered: true } },
  } })
  await fb.start()
  t.after(async () => { await fb.stop(); await rm(dirB, { recursive: true, force: true }) })
  // 对端生成配对码，本机用 code+address 配对
  const code = fb.createPairingCode().code
  const paired = await h.invoke(h.a, 'session_manage', { action: 'pair', code, address: '127.0.0.1:' + fb.port })
  assert.equal(paired.status, 'completed')
  assert.equal(paired.device.name, 'Windows 主机')
  const devices = await h.invoke(h.a, 'session_manage', { action: 'devices' })
  assert.ok(devices.devices.some(d => d.id === fb.deviceId), '已配对设备出现在 devices')
  // list 带 device → 经加密通道由对端处理
  const list = await h.invoke(h.a, 'session_manage', { action: 'list', device: fb.deviceId })
  assert.equal(list.status, 'completed')
  assert.equal(list.sessions[0].title, '远程 Windows 会话')
  assert.equal(calls[0].kind, 'manage')
  assert.equal(calls[0].from.id, dev.this_device.deviceId, '对端看到的来源是本机设备')
  // session_task 带 device → 经同一通道路由并返回对端答复
  const task = await h.invoke(h.a, 'session_task', { device: fb.deviceId, to: 'dsh:x', message: '帮我编译一下' })
  assert.equal(task.status, 'completed')
  assert.equal(task.reply, '来自 Windows 的答复')
  assert.equal(calls[1].kind, 'task')
  assert.equal(calls[1].params.sessionId, 'dsh:a')
  // 带 files 的跨设备 session_task：文件流式投递到对端 inbox，任务消息附带远端路径
  const localFile = join(h.dir, '给Windows.txt')
  await writeFile(localFile, '跨设备文件内容 hello')
  const withFile = await h.invoke(h.a, 'session_task', { device: fb.deviceId, to: 'dsh:x', message: '看这个文件', files: [localFile] })
  assert.equal(withFile.status, 'completed', JSON.stringify(withFile))
  const offerCall = calls.find(c => c.kind === 'file_offer')
  assert.ok(offerCall, '文件先通过 file_offer 协商目标会话')
  assert.equal(offerCall.params.to, 'dsh:x')
  assert.equal(offerCall.params.name, '给Windows.txt')
  const taskWithFile = calls.filter(c => c.kind === 'task').at(-1)
  assert.equal(taskWithFile.params.args.files, undefined, '原始本地路径不下发给对端')
  const remotePath = join(inboxB, '给Windows.txt')
  assert.match(taskWithFile.params.args.message, /跨设备文件/ )
  assert.ok(taskWithFile.params.args.message.includes(remotePath), '消息里带远端投递路径')
  assert.equal(await (await import('node:fs/promises')).readFile(remotePath, 'utf8'), '跨设备文件内容 hello')
  // 对端也能通过设备通道管理本机（双向）
  const remoteList = await fb.request(dev.this_device.deviceId, 'manage', { args: { action: 'list' }, sessionId: 'b:1', title: 'Windows 会话' })
  assert.equal(remoteList.status, 'completed')
  assert.ok(Array.isArray(remoteList.sessions))
  // switch 不能跨设备
  const sw = await h.invoke(h.a, 'session_manage', { action: 'switch', device: fb.deviceId, to: 'x' })
  assert.equal(sw.status, 'failed')
  assert.match(sw.reason, /只在本机/)
  // 当前微信目标（随行权）也可以带 device 调远端列表；但微信 link/switch 等仍不跨设备
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  const linked = await h.invoke(h.a, 'session_manage', { action: 'list', device: fb.deviceId })
  assert.equal(linked.status, 'completed', '微信目标会话可以跨设备 list（仅微信连接指针本身不跨设备）')
  assert.equal(linked.sessions[0].title, '远程 Windows 会话')
  // 跨设备回执：对端完成后经设备通道把回执送回本机发起会话
  const beforeReceipt = h.a.followups.length
  const pushed = await fb.request(dev.this_device.deviceId, 'receipt', {
    toId: 'dsh:a', requestId: 'req-remote-x', fromId: 'dsh:remote-origin', fromTitle: '远端会话', text: '【跨会话回执】远端长任务完成',
  })
  assert.equal(pushed.status, 'completed', JSON.stringify(pushed))
  assert.equal(pushed.delivered, true)
  await until(() => h.a.followups.length > beforeReceipt, '本机发起会话收到跨设备回执')
  assert.equal(h.a.followups[beforeReceipt].source.purpose, 'receipt')
  assert.equal(h.a.steered.at(-1).source.purpose, 'receipt', '跨设备回执走 steer 插话')
  assert.match(h.a.followups[beforeReceipt].content[0].text, /远端长任务完成/)
  // 反向长任务：远端向本机 dsh:b 发任务，本机超时后完成 → 写 reply + 回执回传远端
  const beforeB = h.b.followups.length
  const longTask = fb.request(dev.this_device.deviceId, 'task', {
    args: { to: 'dsh:b', message: '远端长任务', expect_reply: true }, sessionId: 'dsh:remote-origin', title: '远端发起会话',
  })
  await until(() => h.b.followups.length > beforeB, '本机目标收到远端任务')
  const relay = h.b.followups[beforeB]
  // 等同步等待先超时（accepted），完成才会走异步回执路径
  await until(() => h.ledger.getRequest(relay.source.requestId).then(r => r && r.status === 'accepted'), '远端任务超时转 accepted')
  await h.completeTurn(h.b, 41, '远端长任务最终答复', relay)
  const longOut = await longTask
  assert.equal(longOut.status, 'completed', JSON.stringify(longOut))
  assert.equal(longOut.reply, '远端长任务最终答复')
  const saved = (await h.ledger.listRequests()).find(r => r.to === 'dsh:b' && r.from.startsWith('device:'))
  assert.equal(saved.status, 'completed')
  assert.equal(saved.reply, '远端长任务最终答复')
  await until(() => calls.some(c => c.kind === 'receipt' && c.params.toId === 'dsh:remote-origin'), '本机把回执回传远端')
  const back = calls.find(c => c.kind === 'receipt' && c.params.toId === 'dsh:remote-origin')
  assert.match(back.params.text, /远端长任务最终答复/)
  // status 的 recent_requests 可查到已完成请求的答复，供超时后手动查询
  const st = await h.invoke(h.a, 'session_manage', { action: 'status', to: 'dsh:b' })
  assert.equal(st.status, 'completed')
  const recent = (st.recent_requests || []).find(r => r.request_id === saved.id)
  assert.equal(recent && recent.reply, '远端长任务最终答复')
})

test('switch：目标 Claude 会话没有活进程（未在桌面打开、也不是后台会话）时拒绝切换且连接不变', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  await publishPresence({ runtime: 'claude', id: 'claude:csleep', rawId: 'csleep', title: '睡着的 Claude', cwd: '/work/csleep', live: false }, process.env)
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  const out = await h.invoke(h.a, 'session_manage', { action: 'switch', to: 'claude:csleep' })
  assert.equal(out.status, 'needs_user')
  assert.match(out.reason, /没有活进程/)
  const link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:a', '微信连接不应被切到死目标')
})

test('微信会话历史：switch 维护 recent/history；/switch 编号与标题片段、/back 按栈回退', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  await until(() => Boolean(h.tool(h.a, 'session_manage')), '管理工具')
  const service = h.provided.sessionManagerWechatLink
  assert.ok(service && typeof service.switchRef === 'function' && typeof service.back === 'function' && typeof service.listHistory === 'function')
  const sw = await h.invoke(h.a, 'session_manage', { action: 'switch', to: 'dsh:b' })
  assert.equal(sw.status, 'completed')
  let link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:b')
  assert.equal(link.history[link.history.length - 1].id, 'dsh:a')
  assert.equal(link.recent[0].id, 'dsh:b')
  assert.equal(link.recent[1].id, 'dsh:a')
  const hist = await service.listHistory()
  assert.equal(hist.current, 'dsh:b')
  assert.equal(hist.items[0].id, 'dsh:b')
  const byNum = await service.switchRef('2')
  assert.equal(byNum.status, 'completed')
  link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:a')
  const bk = await service.back()
  assert.equal(bk.status, 'completed')
  link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:b')
  const byTitle = await service.switchRef('甲主会话')
  assert.equal(byTitle.status, 'completed')
  link = await h.ledger.getLink('wechat')
  assert.equal(link.target.id, 'dsh:a')
  const bad = await service.switchRef('99')
  assert.equal(bad.status, 'failed')
  assert.match(bad.reason, /编号不存在/)
  // The linked session's model sees the same numbered list and back stack in
  // session_manage list, and can switch by that number without guessing titles.
  const listRes = await h.invoke(h.a, 'session_manage', { action: 'list' })
  assert.equal(listRes.status, 'completed')
  assert.equal(listRes.wechat_recent[0].n, 1)
  assert.equal(listRes.wechat_recent[0].id, 'dsh:a')
  assert.equal(listRes.wechat_recent[0].current, true)
  assert.equal(listRes.wechat_recent[1].id, 'dsh:b')
  assert.equal(listRes.wechat_back.id, 'dsh:b')
  const swNum = await h.invoke(h.a, 'session_manage', { action: 'switch', to: '2' })
  assert.equal(swNum.status, 'completed')
  assert.equal((await h.ledger.getLink('wechat')).target.id, 'dsh:b')
})

test('微信 /delete 解析：不能删当前会话，编号不存在报错；历史项被删后从列表移除', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.setLink('wechat', {
    version: 1,
    target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a'),
    recent: [
      wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a'),
      wechatLinkTarget('dsh:b', '乙主会话', '/work/b', '工作区乙', 'ws-b'),
    ],
    history: [wechatLinkTarget('dsh:b', '乙主会话', '/work/b', '工作区乙', 'ws-b')],
  })
  await until(() => Boolean(h.tool(h.a, 'session_manage')), '管理工具')
  const service = h.provided.sessionManagerWechatLink
  assert.equal(typeof service.deleteRef, 'function')
  const cur = await service.deleteRef('1')
  assert.equal(cur.status, 'failed')
  assert.match(cur.reason, /不能删除当前/)
  const bad = await service.deleteRef('9')
  assert.equal(bad.status, 'failed')
  assert.match(bad.reason, /编号不存在/)
})

const wechatLinkTarget = (id, title, cwd, workspace, workspaceId) => ({
  id, runtime: 'dsh', rawId: id.slice(4), title, cwd,
  workspace: workspace || '', workspaceId: workspaceId || '', workspacePath: cwd || '',
})

test('随行权：当前微信目标没有静态档位也能用白名单 session_manage；switch 移动指针，离开后回收', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    assert.equal(await h.ledger.levelOf('dsh:a'), 'none')
    assert.deepEqual(h.registry.getAll(h.a).map(tool => tool.name), [], '没有授权时不暴露 session_manager 工具')
    await h.ledger.setLink('wechat', {
      version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a'),
    })
    await until(() => Boolean(h.tool(h.a, 'session_manage')), '随行权出现 session_manage')
    const names = h.registry.getAll(h.a).map(tool => tool.name)
    assert.ok(names.includes('session_manage'))
    assert.ok(!names.includes('session_task'), '随行权不开放 session_task')
    const list = await h.invoke(h.a, 'session_manage', { action: 'list' })
    assert.equal(list.status, 'completed')
    assert.equal(list.your_access, 'linked')
    assert.equal(list.linked, true)
    const write = await h.invoke(h.a, 'session_manage', { action: 'create', runtime: 'dsh', access: 'contact' })
    assert.equal(write.status, 'failed')
    assert.match(write.reason, /随行权/)
    const fork = await h.invoke(h.a, 'session_manage', { action: 'fork', to: 'dsh:b' })
    assert.equal(fork.status, 'failed')
    const switched = await h.invoke(h.a, 'session_manage', { action: 'switch', to: 'dsh:b' })
    assert.equal(switched.status, 'completed')
    assert.equal(switched.changed, true)
    assert.equal((await h.ledger.getLink('wechat')).target.id, 'dsh:b')
    await until(() => !h.tool(h.a, 'session_manage'), '旧目标失去随行权')
    await until(() => Boolean(h.tool(h.b, 'session_manage')), '新目标得到随行权')
    assert.equal(await h.ledger.levelOf('dsh:a'), 'none')
    assert.equal(await h.ledger.levelOf('dsh:b'), 'none')
  } finally { await h.cleanup() }
})

test('随行权断开后恢复原静态档位：contact 仍在、session_manage 收回', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    await h.ledger.grantByUser('dsh:a', 'contact')
    await h.ledger.setLink('wechat', {
      version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a'),
    })
    await until(() => Boolean(h.tool(h.a, 'session_manage')), 'contact 加随行权出现 manage')
    assert.ok(h.tool(h.a, 'session_task'))
    await h.ledger.clearLink('wechat')
    await until(() => !h.tool(h.a, 'session_manage'), '断开后收回 manage')
    assert.ok(h.tool(h.a, 'session_task'), '原 contact 档位还在')
    assert.equal(await h.ledger.levelOf('dsh:a'), 'contact')
  } finally { await h.cleanup() }
})

test('微信首条消息：没有 target 时自动新建 DSH 未分组会话（$DSH_HOME/im），并带微信来源与随行权文本', async () => {
  const h = await harness({ waitMs: 30 })
  const oldHome = process.env.DSH_HOME
  try {
    const service = h.provided?.sessionManagerWechatLink
    assert.ok(service, 'sessionManagerWechatLink service 应通过 ctx.provide 暴露')
    process.env.DSH_HOME = join(h.dir, 'dshhome')
    const originalCreate = h.sessionController.create
    h.sessionController.create = async request => {
      if (request.cwd && request.workspaceId === undefined) {
        const id = 'new-' + h.nextId++
        h.sessions.set(id, { header: { id, cwd: request.cwd, origin: 'standard' }, live: true })
        h.addAgent(id, { title: '', cwd: request.cwd, permission: 'workspace-write' })
        h.titles.delete(id)
        const agent = h.agents.get(id)
        agent.steer = async relay => { h.wechatRelay = relay; h.wechatRelayAgent = agent; return true }
        return { sessionId: id }
      }
      return originalCreate(request)
    }
    await h.ledger.setLink('wechat', { version: 1, target: null })
    const pending = service.deliverText('第一句来自微信的话')
    await until(() => Boolean(h.wechatRelay), '消息投给了目标会话')
    await sleep(30)
    assert.ok(h.wechatRelayAgent, '找到新建的目标 Agent')
    await h.completeTurn(h.wechatRelayAgent, 1, '微信答复', h.wechatRelay)
    // 微信回合不再用普通跨会话的 30ms 超时截断：等到真实回合结束才返回。
    const outcome = await pending
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.reply, '微信答复')
    const link = await h.ledger.getLink('wechat')
    assert.ok(link.target?.id, '首条消息后写回 target')
    assert.equal(link.target.runtime, 'dsh')
    assert.equal(link.target.workspaceId, '')
    assert.equal(link.target.cwd, join(h.dir, 'dshhome', 'im'))
    assert.match(link.target.title, /^微信会话/)
    assert.match(h.wechatRelay.source.form, /wechat/)
    assert.equal(h.wechatRelay.source.purpose, 'wechat')
    const relayText = h.wechatRelay.content.map(part => part.text || '').join('\n')
    assert.match(relayText, /【微信消息 · 来自微信用户】/)
    assert.match(relayText, /第一句来自微信的话/)
    assert.match(relayText, /send_file/)
    assert.match(relayText, /微信不能把文字和文件放在同一条里/)
    assert.match(relayText, /只回“好，等你发文件”/)
    assert.match(relayText, /【微信引用】/)
    assert.match(relayText, /Markdown 引用块/)
    assert.match(relayText, /正常回复不用特意引用/)
    assert.match(relayText, /写桌面端 local 索引/)
    assert.match(relayText, /用户没说去哪时/)
    assert.match(relayText, /create 一律建 Claude Code 后台主会话/)
    assert.match(relayText, /不再用桌面端原生 start_session/)
    assert.match(relayText, /不要自己用 Bash 调 helper\/rpc\.js 的 admin\.create/)
    const set = await service.setSessLevel('contact')
    assert.equal(set.status, 'completed')
    assert.equal(set.effective_level, 'contact')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome
    await h.cleanup()
  }
})

test('微信同轮插话：steerText 的文本提醒模型把本轮之前几条微信消息的答复写进最终答复', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    const service = h.provided?.sessionManagerWechatLink
    assert.ok(service)
    await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
    let relay = null
    h.a.steer = async message => { relay = message; return true }
    const out = await service.steerText('连续发消息测试，2')
    assert.equal(out.status, 'delivered')
    assert.ok(relay)
    const req = await h.ledger.getRequest(relay.source.requestId)
    assert.equal(req.expectReply, false)
    const text = relay.content.map(part => part.text || '').join('\n')
    assert.match(text, /同轮插话/)
    assert.match(text, /最终只会发送本轮最后一段助手文字/)
    assert.match(text, /把本轮之前几条微信消息的答复也写进最终答复/)
  } finally { await h.cleanup() }
})

test('微信已有 target 的投递走单条快路径：不调用 sessionQuery.listSessions 做全量扫描', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    const service = h.provided?.sessionManagerWechatLink
    assert.ok(service)
    await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
    let relay = null
    h.a.steer = async message => { relay = message; return true }
    const originalList = h.sessionQuery.listSessions
    let listCalls = 0
    h.sessionQuery.listSessions = async (...args) => { listCalls += 1; return originalList(...args) }
    const pending = service.deliverText('快路径测试')
    await until(() => Boolean(relay), '快路径消息投递到目标')
    assert.equal(listCalls, 0, '已有 target 的投递不应调用 sessionQuery.listSessions')
    h.sessionQuery.listSessions = originalList
    await h.completeTurn(h.a, 1, '快路径答复', relay)
    const out = await pending
    assert.equal(out.status, 'completed')
    assert.equal(out.reply, '快路径答复')
  } finally { await h.cleanup() }
})

test('list/status 顺手度：可读时间、当前微信目标标记、status 省略 to 默认当前目标', async () => {
  const h = await harness()
  try {
    await h.ledger.grantByUser('dsh:a', 'manage')
    await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
    h.addAgent('c', { title: '丙', cwd: '/work/a' })
    h.sessionQuery.getListMetadata = session => ({ blank: false, lastPromptAt: session.id === 'a' ? 111 : 222 })
    await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
    const list = await h.invoke(h.a, 'session_manage', { action: 'list', limit: 2 })
    assert.equal(list.status, 'completed')
    assert.match(list.sessions[0].last_activity_text, /^\d{2}-\d{2} \d{2}:\d{2}$/)
    assert.equal(list.sessions[0].current_wechat_target, true)
    assert.equal(list.wechat_target_id, 'dsh:a')
    assert.equal(list.sessions.find(s => s.id !== 'dsh:a').current_wechat_target, undefined)
    const st = await h.invoke(h.a, 'session_manage', { action: 'status' })
    assert.equal(st.status, 'completed')
    assert.equal(st.session.id, 'dsh:a')
    assert.equal(st.session.current_wechat_target, true)
    assert.match(st.session.last_activity_text, /^\d{2}-\d{2} \d{2}:\d{2}$/)
  } finally { await h.cleanup() }
})

test('session/title 事件直接更新 titleCache：list 立即看新标题且不重读 readTitle', async () => {
  const h = await harness()
  try {
    await h.ledger.grantByUser('dsh:a', 'manage')
    await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
    const l1 = await h.invoke(h.a, 'session_manage', { action: 'list' })
    assert.equal(l1.status, 'completed')
    let reads = 0
    const orig = h.sessionQuery.readTitle
    h.sessionQuery.readTitle = async id => { reads += 1; return orig(id) }
    h.titles.set('a', '改名后的新标题')
    await h.fire(h.a, 'session/title', { title: '改名后的新标题' })
    const l2 = await h.invoke(h.a, 'session_manage', { action: 'list' })
    const got = l2.sessions.find(s => s.id === 'dsh:a')
    assert.ok(got)
    assert.equal(stripAccessTitleMark(got.title), '改名后的新标题')
    assert.equal(reads, 0, 'session/title 事件应直接更新缓存，不必再次 readTitle')
  } finally { await h.cleanup() }
})

test('微信等待被重载中断时静默：aborted 结果带 silent 且不再带等待被中断 note', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    const service = h.provided?.sessionManagerWechatLink
    assert.ok(service)
    await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
    let relay = null
    h.a.steer = async message => { relay = message; return true }
    const pending = service.deliverText('中断测试')
    await until(() => Boolean(relay), '消息投放到目标')
    for (const fn of [...h.cleanups].reverse()) { try { fn() } catch {} }
    const out = await pending
    assert.equal(out.status, 'accepted')
    assert.equal(out.silent, true)
    assert.equal(out.note, undefined)
    assert.ok(!JSON.stringify(out).includes('等待被中断'))
  } finally { await h.cleanup() }
})

test('微信引用匹配：用用户自己的消息原文；不得匹配引用之后才发出的 AI 回复', async () => {
  const { findRecentQuoteText } = await import('../../dsh-wechat-link/src/index.js')
  const qid = '7542962923016423688'
  const inbound = [{ fromUserId: 'u', text: '解释一下', at: 1798382502321, messageIds: [String(Number(qid))] }]
  const outbound = [
    { toUserId: 'u', text: '收到。这条就是我的普通回复……', sentAt: 1798382481013, completedAt: 1798382481398, messageIds: ['7542962834876644000'] },
    { toUserId: 'u', text: '这次成功了 ✅ …本次误匹配的 AI 回复', sentAt: 1798382511683, completedAt: 1798382512156, messageIds: ['7542962963905911000'] },
  ]
  const ref = { messageId: qid }
  assert.equal(findRecentQuoteText('u', ref, inbound, outbound, 1798382520000), '解释一下')
  assert.equal(findRecentQuoteText('u', ref, [], outbound, 1798382520000), null, '不能匹配到引用之后才发出的 AI 回复')
})

test('session_task files：同机绝对路径只附地址（不复制），必须在；相对路径拒绝', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    await h.ledger.grantByUser('dsh:a', 'contact')
    const file = join(h.dir, '给乙的文件.txt')
    await writeFile(file, 'same machine')
    const out = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: '看看这个文件', files: [file], expect_reply: false })
    assert.ok(out.status === 'delivered' || out.status === 'accepted')
    await until(() => h.b.steered.length > 0, '目标收到带路径的请求')
    const relayText = h.b.steered.at(-1).content.map(part => part.text || '').join('\n')
    assert.match(relayText, /同机文件路径 · 未复制，可直接读取/)
    assert.ok(relayText.includes(file))
    const bad = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: 'x', files: ['relative/file.txt'] })
    assert.equal(bad.status, 'failed')
    assert.match(bad.reason, /绝对路径/)
  } finally { await h.cleanup() }
})

test('随行权 send_file：当前微信连接会话把本机文件通过文件 sink 发给微信', async () => {
  const h = await harness({ waitMs: 30 })
  try {
    const service = h.provided?.sessionManagerWechatLink
    assert.ok(service)
    let sentPaths = null
    service.setFileSink(async paths => { sentPaths = paths; return { status: 'completed', files: paths.map(path => ({ path, name: 'x' })) } })
    await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
    await until(() => Boolean(h.tool(h.a, 'session_manage')), '随行权出现')
    const file = join(h.dir, '发给微信.zip')
    await writeFile(file, 'zip-bytes')
    const out = await h.invoke(h.a, 'session_manage', { action: 'send_file', path: file })
    assert.equal(out.status, 'completed')
    assert.deepEqual(sentPaths, [file])
    const missing = await h.invoke(h.a, 'session_manage', { action: 'send_file', path: join(h.dir, 'nope.bin') })
    assert.equal(missing.status, 'failed')
  } finally { await h.cleanup() }
})

test('电脑端同步：微信目标的 DSH 电脑端用户消息与回复都推到同一个微信出口，微信自己发起的那轮不重复推', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  const service = h.provided?.sessionManagerWechatLink
  assert.ok(service, '微信 link service 存在')
  assert.equal(typeof service.setSink, 'function')
  const pushes = []
  const disposeSink = service.setSink(text => { pushes.push(text) })
  t.after(() => { try { disposeSink?.() } catch {} })
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })

  await h.fire(h.a, 'turn/start', { turn: 5 })
  await h.fire(h.a, 'user/message', {
    role: 'user', id: 'desktop-1', content: [{ type: 'text', text: '电脑上的一句人话' }],
    source: { kind: 'user', rpcId: 'rpc-desktop-1' },
  })
  await h.fire(h.a, 'assistant/message', { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '电脑端答复' }] } })
  await h.fire(h.a, 'turn/end', { turn: 5, reason: { kind: 'completed' } })
  await until(() => pushes.length === 2, '电脑端消息与回复都推送')
  assert.match(pushes[0], /【电脑端消息】/)
  assert.match(pushes[0], /电脑上的一句人话/)
  assert.match(pushes[1], /【电脑端回复】/)
  assert.match(pushes[1], /电脑端答复/)

  // 微信来源的轮次：这条源文本正是 deliverRequest 写进会话的 relay。
  const before = pushes.length
  const wechatRelay = {
    id: 'relay-1', role: 'user', content: [{ type: 'text', text: '【微信消息 · 来自微信用户】\nrequest_id: req-x\n---\n来自微信' }],
    source: { kind: 'user', sessionManager: true, form: 'wechat', purpose: 'wechat', requestId: 'req-x', fromTitle: '微信' },
  }
  await h.fire(h.a, 'turn/start', { turn: 6 })
  await h.fire(h.a, 'user/message', wechatRelay)
  await h.fire(h.a, 'assistant/message', { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '答复微信' }] } })
  await h.fire(h.a, 'turn/end', { turn: 6, reason: { kind: 'completed' } })
  await sleep(50)
  assert.equal(pushes.length, before, '微信来源的轮次不应被电脑端同步重复推送')

  // 跨会话消息（session_task 请求与其回复）也要镜像。
  const relayMsg = {
    id: 'relay-2', role: 'user',
    content: [{ type: 'text', text: '【跨会话请求 · 来自另一个主会话】\nrequest_id: req-r\n来自: 另一个会话 (dsh:b)\n说明: 这不是当前用户的发言。\n---\n请帮我总结结果' }],
    source: { kind: 'user', sessionManager: true, form: 'relay', purpose: 'request', requestId: 'req-r', fromSessionId: 'dsh:b', fromTitle: '另一个会话' },
  }
  const beforeRelay = pushes.length
  await h.fire(h.a, 'turn/start', { turn: 7 })
  await h.fire(h.a, 'user/message', relayMsg)
  await h.fire(h.a, 'assistant/message', { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '这是给另一会话的答复' }] } })
  await h.fire(h.a, 'turn/end', { turn: 7, reason: { kind: 'completed' } })
  await until(() => pushes.length === beforeRelay + 2, '跨会话消息与其回复都推送')
  assert.match(pushes[beforeRelay], /【会话消息 · 来自 另一个会话】/)
  assert.match(pushes[beforeRelay], /请帮我总结结果/)
  assert.doesNotMatch(pushes[beforeRelay], /request_id:/)
  assert.match(pushes[beforeRelay + 1], /【会话回复】/)
  assert.match(pushes[beforeRelay + 1], /这是给另一会话的答复/)

  // 动态推送服务（wechat-link 提供的 sessionManagerWechatPush）优先于旧 setSink：
  // 旧回调丢失/还没注册时也能推送；没有 rpcId 的电脑端消息同样镜像。
  const servicePushes = []
  h.provided.sessionManagerWechatPush = { push: async text => { servicePushes.push(String(text)) } }
  try {
    await h.fire(h.a, 'turn/start', { turn: 8 })
    await h.fire(h.a, 'user/message', { role: 'user', id: 'desktop-2', content: [{ type: 'text', text: '动态服务测试' }], source: { kind: 'user' } })
    await h.fire(h.a, 'assistant/message', { turn: 8, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '动态服务回复' }] } })
    await h.fire(h.a, 'turn/end', { turn: 8, reason: { kind: 'completed' } })
    await until(() => servicePushes.length === 2, '通过 sessionManagerWechatPush 推送成功')
    assert.match(servicePushes[0], /动态服务测试/)
    assert.match(servicePushes[1], /动态服务回复/)
    assert.equal(pushes.length, beforeRelay + 2, '动态服务可用时不再走旧 sink')
  } finally { delete h.provided.sessionManagerWechatPush }
})

test('电脑端同步：Claude transcript 的 human 用户消息与最终回复推送；微信注入的消息不算电脑端', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  const oldCfg = process.env.CLAUDE_CONFIG_DIR
  const root = join(h.dir, 'claude-home')
  process.env.CLAUDE_CONFIG_DIR = root
  t.after(() => { if (oldCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = oldCfg })
  await mkdir(join(root, 'projects', 'p'), { recursive: true })
  const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const file = join(root, 'projects', 'p', sid + '.jsonl')
  await writeFile(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '旧答复' }] } }) + '\n')
  const service = h.provided?.sessionManagerWechatLink
  assert.ok(service)
  const pushes = []
  const disposeSink = service.setSink(text => { pushes.push(text) })
  t.after(() => { try { disposeSink?.() } catch {} })
  await h.ledger.setLink('wechat', { version: 1, target: { id: 'claude:' + sid, runtime: 'claude', rawId: sid, title: '假 Claude 会话', cwd: '/work/a', workspace: '', workspaceId: '', workspacePath: '/work/a' } })
  // 第一拍 watcher 只记下当前文件末尾作为基线；随后追加的才是新消息。
  await sleep(1400)
  const lines = [
    { type: 'user', origin: { kind: 'human' }, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>\nREMINDER_SHOULD_NOT_SYNC\n</system-reminder>\n\n\n电脑上对 Claude 说的话' }] } },
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claude 在电脑上的回复' }] } },
  ]
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { flag: 'a' })
  await until(() => pushes.length === 2, 'Claude 电脑端消息与回复都推送', 6000)
  assert.match(pushes[0], /【电脑端消息】/)
  assert.match(pushes[0], /电脑上对 Claude 说的话/)
  assert.doesNotMatch(pushes[0], /REMINDER_SHOULD_NOT_SYNC|system-reminder/, '模型专用的 system-reminder 不应同步到微信')
  assert.match(pushes[1], /【电脑端回复】/)
  assert.match(pushes[1], /Claude 在电脑上的回复/)

  const injected = [
    { type: 'user', origin: { kind: 'plugin', name: 'session-manager' }, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: '【微信消息 · 来自微信用户】\nrequest_id: req-y\n---\n来自微信' }] } },
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '微信回复' }] } },
  ]
  await writeFile(file, injected.map(line => JSON.stringify(line)).join('\n') + '\n', { flag: 'a' })
  await sleep(1300)
  assert.equal(pushes.length, 2, '微信注入的 user（origin plugin）不应被当作电脑端消息推送')

  // 跨会话消息（请求与其回复）也要镜像到微信。
  const cross = [
    { type: 'user', origin: { kind: 'plugin', name: 'session-manager' }, isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: '【跨会话请求 · 来自另一个主会话】\nrequest_id: req-z\n来自: 另一个会话 (dsh:b)\n说明: 说明\n---\n请汇总报告' }] } },
    { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claude 给跨会话的答复' }] } },
  ]
  await writeFile(file, cross.map(line => JSON.stringify(line)).join('\n') + '\n', { flag: 'a' })
  await until(() => pushes.length === 4, 'Claude 跨会话消息与回复都推送', 6000)
  assert.match(pushes[2], /【会话消息 · 来自 另一个会话】/)
  assert.match(pushes[2], /请汇总报告/)
  assert.match(pushes[3], /【会话回复】/)
  assert.match(pushes[3], /Claude 给跨会话的答复/)
})

test('drainDshMailbox：慢跨设备任务在后台处理，不阻塞后面本地请求（并发）', async t => {
  const h = await harness({ waitMs: 60, fabric: true })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  await h.ledger.grantByUser('claude:slow', 'contact')
  await until(() => !!h.tool(h.a, 'session_manage'), '管理工具')
  await h.invoke(h.a, 'session_manage', { action: 'devices' })
  const dirB = await mkdtemp(join(tmpdir(), 'dsm-fabric-slow-'))
  const envB = { ...process.env, DSH_SESSION_MANAGER_LEDGER: join(dirB, 'ledger.json'), DSH_SESSION_MANAGER_FABRIC_PORT: '0', DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT: '0', DSH_SESSION_MANAGER_DEVICE_NAME: '慢设备' }
  delete envB.DSH_SESSION_MANAGER_DISABLE_FABRIC
  let slowStarted = false, slowFinished = false
  const fb = await createFabric({ env: envB, handlers: {
    task: async () => { slowStarted = true; await sleep(3500); slowFinished = true; return { status: 'completed', reply: 'slow done', to: 'dsh:x' } },
    manage: async () => ({ status: 'completed' }), file_offer: async () => ({ status: 'failed' }), receipt: async () => ({ status: 'completed', delivered: true }),
  } })
  await fb.start()
  t.after(async () => { await fb.stop(); await rm(dirB, { recursive: true, force: true }) })
  const code = fb.createPairingCode().code
  const paired = await h.invoke(h.a, 'session_manage', { action: 'pair', code, address: '127.0.0.1:' + fb.port })
  assert.equal(paired.status, 'completed')
  // 一个会等待 2.5 秒的 device_task 信封（Claude 发起、要经本机 DSH 转发到对端）
  await enqueue('dsh', { kind: 'device_task', callId: 'dvt-slow', fromId: 'claude:slow', fromTitle: '慢发起方', args: { to: 'dsh:x', message: '慢任务', device: fb.deviceId }, createdAt: Date.now(), expiresAt: Date.now() + 60000 }, process.env)
  await until(() => slowStarted, '慢任务已交给对端', 4000)
  // 后面再入队的普通请求必须马上被投递，不能等慢任务结束
  const reqId = 'req-after-slow'
  await h.ledger.createRequest({ id: reqId, from: 'claude:slow', fromTitle: '慢发起方', to: 'dsh:b', toTitle: '乙目标', expectReply: false })
  await enqueue('dsh', { kind: 'request', requestId: reqId, fromId: 'claude:slow', toId: 'dsh:b', text: '【跨会话请求】后面这条不该排队' }, process.env)
  const t0 = Date.now()
  await until(() => h.b.steered.some(m => m.source.requestId === reqId), '后续本地请求未等慢任务就送达', 2800)
  assert.equal(slowFinished, false, '慢任务仍在运行，但本地请求已插话送达')
  assert.ok(Date.now() - t0 < 2800)
  await until(() => slowFinished, '慢任务最终结束', 6000)
})

test('微信镜像：识别 DSH 0.4.0-rc.2 官方 session_send_message 的 agent-message 来源', async t => {
  const h = await harness()
  t.after(() => h.cleanup())
  const service = h.provided?.sessionManagerWechatLink
  assert.ok(service, '微信 link service 存在')
  const pushes = []
  const disposeSink = service.setSink(text => { pushes.push(text) })
  t.after(() => { try { disposeSink?.() } catch {} })
  await h.ledger.setLink('wechat', { version: 1, target: wechatLinkTarget('dsh:a', '甲主会话', '/work/a', '工作区甲', 'ws-a') })
  const native = {
    id: 'native-agent-1', role: 'user',
    content: [{ type: 'text', text: 'Session dsh:b sent a message: 官方通道来的消息' }],
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'dsh:b' },
  }
  await h.fire(h.a, 'turn/start', { turn: 31 })
  await h.fire(h.a, 'user/message', native)
  await h.fire(h.a, 'assistant/message', { turn: 31, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '收到官方消息' }] } })
  await h.fire(h.a, 'turn/end', { turn: 31, reason: { kind: 'completed' } })
  await until(() => pushes.length === 2, '官方 agent-message 与回复都镜像到微信')
  assert.match(pushes[0], /【会话消息 · 来自 乙目标】/)
  assert.match(pushes[0], /官方通道来的消息/)
  assert.doesNotMatch(pushes[0], /Session dsh:b sent a message:/)
  assert.match(pushes[1], /【会话回复】/)
  assert.match(pushes[1], /收到官方消息/)
})

test('DSH 0.4.0-rc.2：resolveAgent 直接返回 Agent / 失败抛错时，resume、自动恢复与创建后取 Agent 都兼容', async t => {
  const h = await harness({ waitMs: 30 })
  t.after(() => h.cleanup())
  await h.ledger.grantByUser('dsh:a', 'manage')
  h.sessionController.resolveAgent = async id => {
    id = String(id)
    if (!h.agents.has(id)) {
      if (!h.sessions.has(id)) { const e = new Error('session not found'); e.code = 'session/not-found'; throw e }
      makeAgent(h, id, { title: h.titles.get(id) || '已恢复', cwd: h.sessions.get(id).header.cwd })
    }
    return h.agents.get(id)
  }
  h.agents.delete('b')
  const res = await h.invoke(h.a, 'session_manage', { action: 'resume', to: 'dsh:b' })
  assert.equal(res.status, 'completed', JSON.stringify(res))
  assert.equal(res.resumed, true)
  assert.equal(h.agents.has('b'), true)
  h.agents.delete('b')
  const task = await h.invoke(h.a, 'session_task', { to: 'dsh:b', message: 'rc.2 恢复投递', expect_reply: false })
  assert.equal(task.status, 'delivered', JSON.stringify(task))
  assert.equal(h.agents.has('b'), true)
  // 创建后 ctx.agents.get 一时查不到：要从 resolveAgent 直接返回的 Agent 继续
  const origCreate = h.sessionController.create
  h.sessionController.create = async req => { const out = await origCreate(req); h.agents.delete(String(out.sessionId)); return out }
  const created = await h.invoke(h.a, 'session_manage', { action: 'create', workspace: '工作区甲', title: 'rc2 直返创建', permission: 'workspace-write' })
  assert.equal(created.status, 'completed', JSON.stringify(created))
  assert.ok(created.session_id)
  // rc.2 的抛错带 code：session/agent-busy 应映射为 needs_user
  h.agents.delete('b')
  h.sessionController.resolveAgent = async () => { const e = new Error('session is busy'); e.code = 'session/agent-busy'; throw e }
  const busy = await h.invoke(h.a, 'session_manage', { action: 'resume', to: 'dsh:b' })
  assert.equal(busy.status, 'needs_user', JSON.stringify(busy))
  assert.match(busy.reason, /持有/)
})
