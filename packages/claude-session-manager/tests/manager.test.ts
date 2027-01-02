import { expect, mock, test } from 'claude-code/testing'

const TASK_FULL = 'mcp__session-manager__session_task'
const MANAGE_FULL = 'mcp__session-manager__session_manage'
const WORKSPACES_FULL = 'mcp__session-manager__session_workspaces'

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
  const peerCalls = []
  const settings = { createdSessionPermission: 'full' }
  let wechatLink = null
  const grants = []
  let grantSeq = 0
  let seq = 0
  let adminSeq = 0
  const api = {
    mailbox,
    adminSessions,
    adminCalls,
    relayCalls,
    peerCalls,
    settings,
    grants,
    levels,
    grantUser(key, level) { levels.set(key, level) },
    setWechatLink(value) { wechatLink = value },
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
        case 'ledger.getLink': return wechatLink
        case 'ledger.levels': return [...levels.entries()]
        case 'ledger.getSettings': return { ...settings }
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
        case 'ledger.revokeAllByUser': {
          let revoked = 0
          for (const grant of grants) if (grant.target === a.target && !grant.revokedAt) { grant.revokedAt = Date.now(); grant.valid = false; revoked += 1 }
          levels.delete(a.target)
          return { revoked }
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
        case 'peer.send': peerCalls.push({ method, args: a }); return { delivered: true, via: 'claude-peer-socket', sessionId: a.sessionId, pid: 69492, entrypoint: 'claude-desktop-3p' }
        case 'peer.transcriptCursor': return api.peerCursor
        case 'peer.poll': return api.peerPoll
        case 'relay.manage': relayCalls.push(a); return { status: 'completed', routed: true, ...(a.args?.to ? { to: a.args.to } : {}) }
        case 'relay.task': relayCalls.push(a); return { status: 'completed', routed: true, reply: '远程设备答复' }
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
        case 'admin.release': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, released: true }
        case 'admin.resume': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, resumed: true }
        case 'admin.archive': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, archived: true }
        case 'admin.unarchive': adminCalls.push({ method, args: a }); return { status: 'completed', to: 'claude:' + a.sessionId, archived: false }
        case 'admin.delete': {
          adminCalls.push({ method, args: a })
          const i = adminSessions.findIndex(s => s.rawId === a.sessionId)
          if (i < 0) return { status: 'unreachable', to: 'claude:' + a.sessionId, deleted: false }
          adminSessions.splice(i, 1)
          return { status: 'completed', to: 'claude:' + a.sessionId, deleted: true }
        }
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

async function startHost($, on, { backend, current = { id: 'c1' }, cwd = '/work/c1', setup, messages = [], entrypoint = '' } = {}) {
  const runHelper = helperRun(backend)
  on('process.run', ($, e) => {
    // manageCreateClaude probes CLAUDE_CODE_ENTRYPOINT with `node -e` (no stdin).
    if (!e.init?.stdin) return { value: { exitCode: 0, stdout: entrypoint, stderr: '' } }
    return runHelper($, e)
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('session.id', () => ({ value: current.id }))
  on('session.cwd', () => ({ value: cwd }))
  on('session.start', () => ({ cwd }))
  on('tool.register', () => ({ value: undefined }))
  on('session.messages', () => ({ value: messages }))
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
  expect(await $.tool.offer({ tool: WORKSPACES_FULL, for: 'list' })).toEqual({ isOffered: false, breakPromptCache: true })
  backend.grantUser('claude:c1', 'contact')
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toMatchObject({ isOffered: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toMatchObject({ isOffered: false })
  expect(await $.tool.offer({ tool: WORKSPACES_FULL, for: 'list' })).toMatchObject({ isOffered: true })
  const dir = JSON.parse((await $.tool.call({ tool: WORKSPACES_FULL })).result)
  expect(dir.status).toBe('completed')
  expect(backend.relayCalls.at(-1)?.args?.action).toBe('list_workspaces')
  expect(backend.relayCalls.at(-1)?.args?.brief).toBe(true)
  await $.tool.call({ tool: WORKSPACES_FULL, brief: false })
  expect(backend.relayCalls.at(-1)?.args?.brief).toBe(false)
  await clock.advance(1200)
})

test('恢复前已获管理授权：首次重新评估立即提供两个工具，并带 breakPromptCache 覆盖旧清单', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'manage')
  await startHost($, on, { backend })
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toEqual({ isOffered: true, breakPromptCache: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toEqual({ isOffered: true, breakPromptCache: true })
})

test('desktop 微信回合：create 一律走 admin.create（桌面索引，不再 start_session）并在当前会话是微信目标时自动 switch', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'manage')
  backend.setWechatLink({ target: { id: 'claude:c1' } })
  const clock = await startHost($, on, {
    backend, entrypoint: 'claude-desktop-3p',
    messages: [{ role: 'user', text: '【微信消息 · 来自微信用户】\nrequest_id: r\n---\n新建一个会话切过去' }],
  })
  const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', title: '新会话测试' })).result)
  expect(out.status).toBe('completed')
  expect(Boolean(out.session_id)).toBe(true)
  expect(out.via).toBe('background_desktop_indexed')
  expect(out.switched).toBe(true)
  const create = backend.adminCalls.find(c => c.method === 'admin.create')
  expect(Boolean(create)).toBe(true)
  expect(create.args.__desktopCrossSession).toBe(true)
  expect(backend.relayCalls.some(c => c.args?.action === 'switch' && c.args?.to === out.session_id)).toBe(true)
  await clock.advance(1200)
})

test('desktop 用户本人打字回合：create 同样走 admin.create 后台会话（不再返回 use_native_desktop_tool 指引）', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'manage')
  backend.setWechatLink({ target: { id: 'claude:c1' } })
  const clock = await startHost($, on, { backend, entrypoint: 'claude-desktop-3p', messages: [{ role: 'user', text: '在这里新建一个会话吧' }] })
  const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', title: '桌面新会话' })).result)
  expect(out.status).toBe('completed')
  expect(Boolean(out.session_id)).toBe(true)
  expect(out.switched).toBe(true)
  const create = backend.adminCalls.find(c => c.method === 'admin.create')
  expect(Boolean(create)).toBe(true)
  expect(create.args.__desktopCrossSession).toBe(true)
  expect(out.suggested_start_session).toBeUndefined()
  await clock.advance(1200)
})

test('session_task 给另一个 Claude 会话：目标自己用 prompt.submit(wait:false) 插话，回执同样插话', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const sent = []
  const submitted = []
  const clock = await startHost($, on, { backend, current, setup(register) {
    register('session.send', ($, e) => { sent.push(e); return { isDelivered: true } })
    register('prompt.submit', ($, e) => { submitted.push(e); return { text: e.text } })
  } })
  backend.grantUser('claude:c1', 'manage')
  backend.publishPresence({ runtime: 'claude', id: 'claude:c2', rawId: 'c2', title: 'Claude 目标', cwd: '/work/c2', live: true })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'Claude 目标', message: '请给一句答复' })
  const out = JSON.parse(raw.result)
  if (out.status !== 'accepted') throw new Error('task handler: ' + JSON.stringify(out))
  expect(out.status).toBe('accepted')
  const requestId = out.request_id
  // 非目标会话不抢这封信，也不能用会排队的 session.send 代投。
  await clock.advance(1200)
  expect(sent.length).toBe(0)
  expect(submitted.length).toBe(0)
  expect(backend.getRequest(requestId).status).toBe('queued')
  // 目标会话自己 tick：prompt.submit(wait:false) 插话（繁忙时进入当前 turn 的下一步）。
  current.id = 'c2'
  await clock.advance(1200)
  expect(sent.length).toBe(0)
  expect(submitted.length).toBe(1)
  expect(submitted[0].text).toContain('请给一句答复')
  expect(submitted[0].wait).toBe(false)
  expect(backend.getRequest(requestId).status).toBe('accepted')
  await $.turn.start({ turnId: 't1', agentId: undefined })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '这是最终答复', durationMs: 1, isAborted: false })
  expect(backend.getRequest(requestId).status).toBe('completed')
  // 回到发起会话：tick 领到回执，同样 wait:false 插话。
  current.id = 'c1'
  await clock.advance(1200)
  expect(submitted.length).toBe(2)
  expect(submitted[1].text).toContain('这是最终答复')
  expect(submitted[1].text).toContain(requestId)
  expect(submitted[1].wait).toBe(false)
  expect(backend.getRequest(requestId).receiptSentAt).toBeGreaterThan(0)
})
test('session_task files：同机绝对路径附在请求文本里，相对路径被拒绝；目标会话自己插话领取', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const sent = []
  const submitted = []
  const clock = await startHost($, on, { backend, current, setup(register) {
    register('session.send', ($, e) => { sent.push(e); return { isDelivered: true } })
    register('prompt.submit', ($, e) => { submitted.push(e); return { text: e.text } })
  } })
  backend.grantUser('claude:c1', 'manage')
  backend.publishPresence({ runtime: 'claude', id: 'claude:c2', rawId: 'c2', title: 'Claude 目标', cwd: '/work/c2', live: true })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'Claude 目标', message: '看看这个文件', files: ['/tmp/from-claude.txt'] })
  const out = JSON.parse(raw.result)
  expect(out.status).toBe('accepted')
  current.id = 'c2'
  await clock.advance(1200)
  expect(sent.length).toBe(0)
  expect(submitted.length).toBe(1)
  expect(submitted[0].text).toContain('/tmp/from-claude.txt')
  expect(submitted[0].text).toContain('同机文件路径 · 未复制，可直接读取')
  expect(submitted[0].wait).toBe(false)
  const bad = JSON.parse((await $.tool.call({ tool: TASK_FULL, to: 'Claude 目标', message: 'x', files: ['relative/file.txt'] })).result)
  expect(bad.status).toBe('failed')
})
test('随行权 send_file：linked Claude 会话经 relay.manage 发当前微信文件', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  await startHost($, on, { backend, current })
  backend.setWechatLink({ target: { id: 'claude:c1' } })
  const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'send_file', path: '/tmp/a.zip' })).result)
  expect(out.status).toBe('completed')
  expect(backend.relayCalls.length).toBe(1)
  expect(backend.relayCalls[0]).toMatchObject({ fromId: 'claude:c1', fromCwd: '/work/c1', args: { action: 'send_file', path: '/tmp/a.zip' } })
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
  expect(submitted[0].wait).toBe(false)
  expect(submitted[0].text).toContain('自投递测试')
  expect(backend.getRequest('req-self').status).toBe('accepted')
  await $.turn.start({ turnId: 't-self', agentId: undefined })
  await $.turn.complete({ turnId: 't-self', reason: 'answer', answer: '自己会话的答复', durationMs: 1, isAborted: false })
  expect(backend.getRequest('req-self').status).toBe('completed')
  expect(backend.getRequest('req-self').receiptSentAt).toBeGreaterThan(0)
})

test('Claude 管理者：list 合并离线官方索引；create 遵循共享权限上限并附首条请求，完成后回执', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const submitted = []
  backend.setWechatLink({
    target: { id: 'claude:c1', title: '当前会话', runtime: 'claude' },
    recent: [
      { id: 'claude:c1', title: '当前会话', runtime: 'claude' },
      { id: 'claude:old', title: '旧 Claude 会话', runtime: 'claude' },
    ],
    history: [{ id: 'claude:old', title: '旧 Claude 会话', runtime: 'claude' }],
  })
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
  // The WeChat target sees the same numbered history/back stack as /list.
  expect(listed.wechat_recent[0]).toMatchObject({ n: 1, id: 'claude:c1', current: true })
  expect(listed.wechat_recent[1]).toMatchObject({ n: 2, id: 'claude:old' })
  expect(listed.wechat_back).toMatchObject({ id: 'claude:old' })

  const page1 = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'list', runtime: 'claude', limit: 1 })).result)
  expect(page1.sessions.length).toBe(1)
  expect(page1.total).toBe(listed.total)
  expect(page1.limit).toBe(1)
  expect(page1.offset).toBe(0)
  if (listed.total > 1) expect(page1.next_offset).toBe(1)
  const pageBad = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'list', limit: 0 })).result)
  expect(pageBad.status).toBe('failed')

  // 默认设置是 full：省略 permission 就用设置，不需要 agent 间追问或比较谁当前权限更高。
  const defaultFull = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1',
    title: '默认全权目标' })).result)
  expect(defaultFull.status).toBe('completed')
  expect(defaultFull.actual.permission).toBe('bypassPermissions')
  expect(defaultFull.actual.permission_source).toBe('plugin_setting')
  expect(defaultFull.actual.access).toBe('none')
  expect(backend.levels.get(defaultFull.session_id) || 'none').toBe('none')
  expect(backend.adminCalls.find(c => c.method === 'admin.create').args.permissionMode).toBe('bypassPermissions')
  backend.settings.createdSessionPermission = 'workspace'
  const denied = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1',
    title: '越权目标', permission: 'bypassPermissions' })).result)
  expect(denied.status).toBe('needs_user')
  expect(denied.requested_permission).toBe('bypassPermissions')
  expect(denied.configured_created_session_permission).toBe('workspace')
  expect(backend.adminCalls.filter(c => c.method === 'admin.create').length).toBe(1)

  const created = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1',
    title: '新 Claude 目标', model: 'claude-test-model', reasoning_effort: 'high', permission: 'plan',
    access: 'contact', message: '请完成测试并回答' })).result)
  expect(created.status).toBe('accepted')
  expect(created.session_id).toMatch(/^claude:new/)
  expect(created.actual.access).toBe('contact')
  expect(created.actual.permission).toBe('plan')
  expect(created.actual.permission_source).toBe('explicit')
  expect(backend.levels.get(created.session_id)).toBe('contact')
  expect(backend.grants.find(g => g.target === created.session_id)).toMatchObject({ level: 'contact', source: { kind: 'session', sessionId: 'claude:c1' }, sourceSession: 'claude:c1' })
  const createCall = backend.adminCalls.find(c => c.method === 'admin.create' && c.args.title === '新 Claude 目标')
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
  const clock = await startHost($, on, { backend })
  backend.grantUser('claude:c1', 'manage')
  backend.adminSessions.push({ rawId: 'target', id: 'claude:target', title: 'Claude 生命周期目标', cwd: '/work/target',
    runtime: 'claude', live: true, running: true, archived: false, managed_by_plugin: true,
    workspace: 'target', workspacePath: '/work/target' })
  for (const action of ['stop', 'release', 'resume', 'archive', 'unarchive']) {
    const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action, to: 'claude:target' })).result)
    expect(out.to).toBe('claude:target')
  }
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').map(c => c.method)).toEqual([
    'admin.stop', 'admin.release', 'admin.resume', 'admin.archive', 'admin.unarchive'])
  expect(backend.adminCalls.find(c => c.method === 'admin.stop').args).toEqual({ sessionId: 'target' })
  expect(backend.adminCalls.find(c => c.method === 'admin.release').args).toEqual({ sessionId: 'target' })
  const beforeSelf = backend.adminCalls.filter(c => c.method !== 'admin.list').length
  const selfRelease = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'release', to: 'claude:c1' })).result)
  expect(selfRelease.status).toBe('needs_user')
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').length).toBe(beforeSelf)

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
  const crossCreate = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', runtime: 'dsh', workspace: '/work/d1', permission: 'read-only', title: '跨宿主测试', message: '只读创建', tool_use_id: 'tu-create' })).result)
  expect(crossCreate).toMatchObject({ status: 'completed', routed: true })
  expect(backend.relayCalls).toHaveLength(2)
  expect(backend.relayCalls[1]).not.toHaveProperty('callerPermission')
  expect(backend.relayCalls[1].args).toMatchObject({ action: 'create', runtime: 'dsh', workspace: '/work/d1', permission: 'read-only', title: '跨宿主测试', message: '只读创建' })
  expect(backend.relayCalls[1].args).not.toHaveProperty('tool_use_id')
  expect(backend.relayCalls[1].args).not.toHaveProperty('callerPermission')
  expect(backend.adminCalls.filter(c => c.method !== 'admin.list').length).toBe(callsBefore)
  await clock.advance(1200)
})

test('Claude 管理者 create：默认权限来自插件设置，显式请求不得高于上限；access 默认 none 且可显式转授', async ($, on) => {
  const backend = makeBackend()
  const clock = await startHost($, on, { backend })
  backend.grantUser('claude:c1', 'manage')
  const creates = () => backend.adminCalls.filter(c => c.method === 'admin.create').length
  const createCall = title => backend.adminCalls.find(c => c.method === 'admin.create' && c.args.title === title)

  // 用户设置默认 full：省略 permission 就按设置创建，不因调用者当前是哪种模式而追问。
  const full = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '默认全权' })).result)
  expect(full.status).toBe('completed')
  expect(full.actual.permission).toBe('bypassPermissions')
  expect(full.actual.permission_source).toBe('plugin_setting')
  expect(full.actual.access).toBe('none')
  expect(backend.levels.get(full.session_id) || 'none').toBe('none')
  expect(createCall('默认全权').args.permissionMode).toBe('bypassPermissions')
  expect(creates()).toBe(1)

  backend.settings.createdSessionPermission = 'workspace'
  const tooHigh = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '越级', permission: 'bypassPermissions' })).result)
  expect(tooHigh.status).toBe('needs_user')
  expect(tooHigh.requested_permission).toBe('bypassPermissions')
  expect(tooHigh.configured_created_session_permission).toBe('workspace')
  expect(creates()).toBe(1)

  const managed = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '带管理授权', permission: 'acceptEdits', access: 'manage' })).result)
  expect(managed.status).toBe('completed')
  expect(managed.actual.permission).toBe('acceptEdits')
  expect(managed.actual.permission_source).toBe('explicit')
  expect(managed.actual.access).toBe('manage')
  expect(backend.levels.get(managed.session_id)).toBe('manage')
  expect(backend.grants.find(g => g.target === managed.session_id)).toMatchObject({ level: 'manage', source: { kind: 'session', sessionId: 'claude:c1' }, sourceSession: 'claude:c1' })
  expect(createCall('带管理授权').args.permissionMode).toBe('acceptEdits')
  expect(creates()).toBe(2)

  const defaultWorkspace = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '默认工作区' })).result)
  expect(defaultWorkspace.status).toBe('completed')
  expect(defaultWorkspace.actual.permission).toBe('acceptEdits')
  expect(defaultWorkspace.actual.permission_source).toBe('plugin_setting')
  expect(createCall('默认工作区').args.permissionMode).toBe('acceptEdits')
  expect(creates()).toBe(3)

  backend.settings.createdSessionPermission = 'readonly'
  const tooHighForReadonly = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', permission: 'acceptEdits' })).result)
  expect(tooHighForReadonly.status).toBe('needs_user')
  expect(tooHighForReadonly.configured_created_session_permission).toBe('readonly')
  expect(creates()).toBe(3)
  const readonly = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '默认只读' })).result)
  expect(readonly.status).toBe('completed')
  expect(readonly.actual.permission).toBe('plan')
  expect(readonly.actual.permission_source).toBe('plugin_setting')
  expect(createCall('默认只读').args.permissionMode).toBe('plan')
  expect(creates()).toBe(4)

  backend.settings.createdSessionPermission = 'full'
  const lower = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '显式较低', permission: 'plan' })).result)
  expect(lower.status).toBe('completed')
  expect(lower.actual.permission).toBe('plan')
  expect(lower.actual.permission_source).toBe('explicit')
  expect(creates()).toBe(5)

  const invalid = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'create', workspace: '/work/c1', title: '非法档位', permission: 'acceptEdits', access: 'owner' })).result)
  expect(invalid.status).toBe('failed')
  expect(invalid.reason).toContain('access 只能是')
  expect(creates()).toBe(5)
  await clock.advance(1200)
})
test('Claude 管理者 delete：调用 admin.delete，成功后撤授权且不能删自己', async ($, on) => {
  const backend = makeBackend()
  const clock = await startHost($, on, { backend })
  backend.grantUser('claude:c1', 'manage')
  backend.adminSessions.push({ rawId: 'del', id: 'claude:del', title: '待删会话', cwd: '/work/del',
    runtime: 'claude', live: true, running: false, archived: false, managed_by_plugin: false,
    workspace: 'del', workspacePath: '/work/del' })
  backend.levels.set('claude:del', 'contact')
  backend.grants.push({ id: 'g-del', target: 'claude:del', level: 'contact', source: { kind: 'session', sessionId: 'claude:c1' }, sourceSession: 'claude:c1', createdAt: 1, revokedAt: null, valid: true })
  const out = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'delete', to: 'claude:del' })).result)
  expect(out.status).toBe('completed')
  expect(out.deleted).toBe(true)
  expect(backend.adminCalls.find(c => c.method === 'admin.delete')?.args).toEqual({ sessionId: 'del' })
  expect(backend.grants.find(g => g.id === 'g-del').revokedAt).toBeTruthy()
  expect(backend.levels.get('claude:del') || 'none').toBe('none')
  const self = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'delete', to: 'claude:c1' })).result)
  expect(self.status).toBe('failed')
  expect(backend.adminCalls.filter(c => c.method === 'admin.delete').length).toBe(1)
  await clock.advance(1200)
})
test('同轮多个 Claude 请求完成只发一条合并回执（steer 插话）；已有 receiptSentAt 的请求跳过', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  const submitted = []
  const clock = await startHost($, on, { backend, current, setup(register) {
    register('session.send', () => ({ isDelivered: true }))
    register('prompt.submit', ($, e) => { submitted.push(e); return { text: e.text } })
  } })
  backend.grantUser('claude:c1', 'manage')
  backend.publishPresence({ runtime: 'claude', id: 'claude:c2', rawId: 'c2', title: 'Claude 合并目标', cwd: '/work/c2', live: true })
  await clock.advance(1200)
  const outs = []
  for (const message of ['第一问', '第二问', '第三问']) {
    outs.push(JSON.parse((await $.tool.call({ tool: TASK_FULL, to: 'Claude 合并目标', message })).result))
  }
  for (const out of outs) expect(out.status).toBe('accepted')
  await clock.advance(1200)
  expect(submitted.length).toBe(0)
  backend.handle('ledger.updateRequest', { id: outs[0].request_id, patch: { receiptSentAt: 1 } })
  current.id = 'c2'
  await clock.advance(1200)
  expect(submitted.length).toBe(3)
  expect(submitted.every(e => e.wait === false)).toBe(true)
  await $.turn.start({ turnId: 't-multi', agentId: undefined })
  await $.turn.complete({ turnId: 't-multi', reason: 'answer', answer: '合并回答', durationMs: 1, isAborted: false })
  current.id = 'c1'
  await clock.advance(1200)
  expect(submitted.length).toBe(4)
  const receipt = submitted[3]
  expect(receipt.wait).toBe(false)
  expect(receipt.text).toContain(outs[1].request_id)
  expect(receipt.text).toContain(outs[2].request_id)
  expect(receipt.text).not.toContain(outs[0].request_id)
  expect(receipt.text).toContain('已合并 2 条')
  expect(backend.getRequest(outs[0].request_id).receiptSentAt).toBe(1)
  expect(backend.getRequest(outs[1].request_id).receiptSentAt).toBeGreaterThan(0)
  expect(backend.getRequest(outs[2].request_id).receiptSentAt).toBeGreaterThan(0)
})
test('session_task 的 fromTitle 优先用真实 Claude 会话标题，不用 /reload-plugins 命令文本或工作区名', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'contact')
  backend.adminSessions.push(
    { rawId: 'c1', id: 'claude:c1', title: 'C · 你好', cwd: '/work/c1', runtime: 'claude', live: true, running: false, archived: false, managed_by_plugin: false, workspace: 'c1', workspacePath: '/work/c1' },
    { rawId: 'c2', id: 'claude:c2', title: 'Claude 目标', cwd: '/work/c2', runtime: 'claude', live: true, running: false, archived: false, managed_by_plugin: false, workspace: 'c2', workspacePath: '/work/c2' },
  )
  const clock = await startHost($, on, { backend, current: { id: 'c1' }, cwd: '/work/c1' })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'Claude 目标', message: '请回复一句话' })
  const out = JSON.parse(raw.result)
  if (out.status !== 'accepted') throw new Error('task handler: ' + JSON.stringify(out))
  const request = backend.getRequest(out.request_id)
  if (!request) throw new Error('request not recorded')
  expect(request.fromTitle).toBe('C · 你好')
})

test('session_task：live:false 且被 Claude Desktop 占用的目标走 peer socket 返回 delivered', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'contact')
  backend.adminSessions.push(
    { rawId: 'c1', id: 'claude:c1', title: 'C · 你好', cwd: '/work/c1', runtime: 'claude', live: true, running: false, archived: false, managed_by_plugin: false },
    { rawId: 'c2', id: 'claude:c2', title: 'Claude 桌面占用目标', cwd: '/work/c2', runtime: 'claude', live: false, running: false, archived: false, managed_by_plugin: false,
      occupied_by: [{ pid: 69492, entrypoint: 'claude-desktop-3p', kind: 'interactive', status: 'idle' }] },
    { rawId: 'c3', id: 'claude:c3', title: 'Claude 死目标', cwd: '/work/c3', runtime: 'claude', live: false, running: false, archived: false, managed_by_plugin: false },
  )
  const clock = await startHost($, on, { backend, current: { id: 'c1' }, cwd: '/work/c1' })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'claude:c2', message: '你好，桌面端', expect_reply: false })
  const out = JSON.parse(raw.result)
  expect(out.status).toBe('delivered')
  expect(out.via).toBe('claude-peer-socket')
  expect(out.reply_receipt).toBe('none')
  expect(out.to).toBe('claude:c2')
  expect(backend.peerCalls.length).toBe(1)
  expect(backend.peerCalls[0].args.sessionId).toBe('c2')
  expect(backend.peerCalls[0].args.message).toContain('你好，桌面端')
  expect(backend.getRequest(out.request_id).status).toBe('delivered')
  expect(backend.mailbox.claude.length).toBe(0)
  const dead = JSON.parse((await $.tool.call({ tool: TASK_FULL, to: 'claude:c3', message: 'x' })).result)
  expect(dead.status).toBe('unreachable')
  expect(backend.peerCalls.length).toBe(1)
})

test('session_task：peer 占用目标 accepted 后 tick 轮询 transcript 并自动回执', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'contact')
  backend.adminSessions.push(
    { rawId: 'c1', id: 'claude:c1', title: 'C · 你好', cwd: '/work/c1', runtime: 'claude', live: true, running: false, archived: false, managed_by_plugin: false },
    { rawId: 'c2', id: 'claude:c2', title: 'Claude 桌面占用目标', cwd: '/work/c2', runtime: 'claude', live: false, running: false, archived: false, managed_by_plugin: false,
      occupied_by: [{ pid: 69492, entrypoint: 'claude-desktop-3p', kind: 'interactive', status: 'idle' }] },
  )
  backend.peerCursor = { file: '/fake/c2.jsonl', offset: 42 }
  backend.peerPoll = { offset: 99, seen: true, done: true, reply: '星期日' }
  const clock = await startHost($, on, { backend, current: { id: 'c1' }, cwd: '/work/c1' })
  await clock.advance(1200)
  const raw = await $.tool.call({ tool: TASK_FULL, to: 'claude:c2', message: '今天星期几？' })
  const out = JSON.parse(raw.result)
  expect(out.status).toBe('accepted')
  expect(out.via).toBe('claude-peer-socket')
  expect(out.reply_receipt).toBe('auto')
  expect(backend.getRequest(out.request_id).status).toBe('accepted')
  expect(backend.peerCalls.length).toBe(1)
  await clock.advance(1200)
  expect(backend.getRequest(out.request_id).status).toBe('completed')
  expect(backend.mailbox.claude.some(e => e.envelope.kind === 'receipt' && e.envelope.text.includes('星期日'))).toBe(true)
})

test('tick 从 ledger 的 accepted+peerWatch 恢复 watcher（重载后无需重发）', async ($, on) => {
  const backend = makeBackend()
  backend.grantUser('claude:c1', 'contact')
  backend.peerPoll = { offset: 123, seen: true, done: true, reply: '恢复回复' }
  backend.handle('ledger.createRequest', { record: { id: 'req-restore', from: 'claude:c1', fromTitle: 'C · 你好', to: 'claude:z', toTitle: '占用目标', expectReply: true } })
  backend.handle('ledger.updateRequest', { id: 'req-restore', patch: { status: 'accepted', peerWatch: { file: '/fake/transcript.jsonl', offset: 5, deadline: Date.now() + 60000 } } })
  const clock = await startHost($, on, { backend, current: { id: 'c1' }, cwd: '/work/c1' })
  await clock.advance(1200)
  expect(backend.getRequest('req-restore').status).toBe('completed')
  expect(backend.mailbox.claude.some(e => e.envelope.kind === 'receipt' && e.envelope.text.includes('恢复回复'))).toBe(true)
  expect(backend.peerCalls.length).toBe(0)
})

test('跨设备：Claude 会话的 session_manage 与 session_task 带 device 经本地 DSH 转发', async ($, on) => {
  const backend = makeBackend()
  const current = { id: 'c1' }
  await startHost($, on, { backend, current })
  backend.grantUser('claude:c1', 'manage')
  const list = JSON.parse((await $.tool.call({ tool: MANAGE_FULL, action: 'list', device: 'Windows 主机' })).result)
  expect(list.status).toBe('completed')
  expect(list.routed).toBe(true)
  expect(backend.relayCalls.at(-1)?.args).toMatchObject({ action: 'list', device: 'Windows 主机' })
  const task = JSON.parse((await $.tool.call({ tool: TASK_FULL, to: 'dsh:x', message: '帮我编译', device: 'Windows 主机', files: ['/tmp/report.txt'] })).result)
  expect(task.status).toBe('completed')
  expect(task.reply).toBe('远程设备答复')
  expect(backend.relayCalls.at(-1)).toMatchObject({ fromId: 'claude:c1', args: { device: 'Windows 主机', to: 'dsh:x', files: ['/tmp/report.txt'] } })
  expect(backend.relayCalls.at(-1).args.message).not.toContain('同机文件路径')
})
