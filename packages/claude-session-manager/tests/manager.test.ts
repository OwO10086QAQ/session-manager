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
  let seq = 0
  const api = {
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
        case 'ledger.listGrants': return []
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

async function startHost($, on, { backend, current = { id: 'c1' }, cwd = '/work/c1', setup } = {}) {
  on('process.run', helperRun(backend))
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
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toEqual({ isOffered: false })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toEqual({ isOffered: false })
  backend.grantUser('claude:c1', 'contact')
  expect(await $.tool.offer({ tool: TASK_FULL, for: 'list' })).toMatchObject({ isOffered: true })
  expect(await $.tool.offer({ tool: MANAGE_FULL, for: 'list' })).toEqual({ isOffered: false })
  await clock.advance(1200)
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
