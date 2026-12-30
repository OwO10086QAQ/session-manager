import { promises as fs, existsSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { Ledger, defaultLedgerPath } from '../../core/src/ledger.js'
import { sendPeerMessage, claudeTranscriptCursor, pollClaudePeerReply } from './peer-message.js'
import { publishPresence, removePresence, readPresence, enqueue, listEnvelopes, claim } from '../../core/src/mailbox.js'

// Claude Code mods cannot import Node built-ins. This helper is the only
// process allowed to touch the shared ledger or spool. It receives one JSON
// request on stdin and prints one JSON response on stdout. No model sees it.
let input = ''
for await (const chunk of process.stdin) input += chunk

function adminSocketPath() {
  const dir = path.dirname(defaultLedgerPath(process.env))
  // Windows cannot listen on a file-backed AF_UNIX path here (EACCES); Node
  // supports named pipes instead. The pipe name includes a hash of the ledger
  // dir so separate profiles/users do not collide.
  if (process.platform === 'win32') {
    const hash = createHash('sha1').update(dir.toLowerCase()).digest('hex').slice(0, 12)
    return '\\\\.\\pipe\\dsh-sm-claude-admin-' + hash
  }
  return path.join(dir, 'claude-admin.sock')
}
function connectAdmin(socketPath, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; socket.destroy(); const e = new Error('admin connect timeout'); e.code = 'ETIMEDOUT'; reject(e) } }, timeoutMs)
    socket.once('connect', () => { if (done) return; done = true; clearTimeout(timer); resolve(socket) })
    socket.once('error', error => { if (done) return; done = true; clearTimeout(timer); reject(error) })
  })
}
async function adminCall(method, args) {
  const socketPath = adminSocketPath()
  let socket
  try { socket = await connectAdmin(socketPath, 1200) }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') { try { await fs.unlink(socketPath) } catch {} }
    const localDaemon = fileURLToPath(new URL('./admin-daemon.js', import.meta.url))
    // Prefer the bundled daemon when this is the source helper (Windows/dev
    // checkouts may not have node_modules for @anthropic-ai/claude-agent-sdk).
    const bundledDaemon = fileURLToPath(new URL('../helper-dist/admin-daemon.js', import.meta.url))
    const daemon = localDaemon.includes('helper-dist') ? localDaemon : (existsSync(bundledDaemon) ? bundledDaemon : localDaemon)
    const child = spawn(process.execPath, [daemon], { detached: true, stdio: 'ignore', env: process.env, cwd: path.dirname(daemon) })
    child.unref()
    let last = error
    for (let i = 0; i < 50 && !socket; i++) {
      await new Promise(resolve => setTimeout(resolve, 200))
      try { socket = await connectAdmin(socketPath, 1200) } catch (e) { last = e }
    }
    if (!socket) throw new Error('Claude admin daemon 未启动：' + String(last?.message || last))
  }
  return await new Promise((resolve, reject) => {
    let buf = ''
    let settled = false
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); socket.destroy(); fn(value) }
    const timer = setTimeout(() => finish(reject, new Error('Claude admin 调用超时：' + method)), 65000)
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      try {
        const msg = JSON.parse(buf.slice(0, nl))
        if (!msg.ok) { const e = new Error(msg.error?.message || 'admin error'); e.code = msg.error?.code || 'ADMIN_ERROR'; finish(reject, e) }
        else finish(resolve, msg.value)
      } catch (e) { finish(reject, e) }
    })
    socket.on('error', e => finish(reject, e))
    socket.write(JSON.stringify({ method, args: args || {} }) + '\n')
  })
}

async function relayManage(payload) {
  const fromId = payload?.fromId
  if (typeof fromId !== 'string' || !fromId.startsWith('claude:') || !payload.args || typeof payload.args !== 'object') {
    return { status: 'failed', reason: '跨宿主管理调用缺少有效的发起会话或参数。' }
  }
  const dshLive = await readPresence('dsh', { maxAgeMs: 90000 })
  if (!dshLive.length) return { status: 'unreachable', reason: '当前没有活跃的 DSH 主会话能处理这个管理请求；没有执行任何操作。' }
  const callId = 'adm-' + randomUUID()
  await enqueue('dsh', {
    kind: 'manager_action', callId, fromId, fromTitle: payload.fromTitle || '', fromCwd: payload.fromCwd || '',
    args: payload.args, createdAt: Date.now(), expiresAt: Date.now() + 60000,
  })
  const deadline = Date.now() + 55000
  while (Date.now() < deadline) {
    let items = []
    try { items = await listEnvelopes('claude') } catch {}
    for (const item of items) {
      const env = item.envelope
      if (!env || env.kind !== 'manager_result' || env.callId !== callId || env.toId !== fromId) continue
      const hold = await claim('claude', item.path)
      if (!hold) continue
      try { await hold.discard() } catch {}
      return env.result || { status: 'failed', reason: 'DSH 返回了空的管理操作结果。' }
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return { status: 'accepted', pending: true, call_id: callId, note: '管理请求已交给 DSH，但 55 秒内没有收到结果；操作可能仍会执行，不要直接重发。先查 status 确认。' }
}

async function relayTask(payload) {
  const fromId = payload?.fromId
  if (typeof fromId !== 'string' || !fromId.startsWith('claude:') || !payload.args || typeof payload.args !== 'object') {
    return { status: 'failed', reason: '跨设备任务缺少有效的发起会话或参数。' }
  }
  const dshLive = await readPresence('dsh', { maxAgeMs: 90000 })
  if (!dshLive.length) return { status: 'unreachable', reason: '当前没有活跃的 DSH 主会话能转发这个跨设备任务；没有发送。' }
  const callId = 'dvt-' + randomUUID()
  await enqueue('dsh', {
    kind: 'device_task', callId, fromId, fromTitle: payload.fromTitle || '', fromCwd: payload.fromCwd || '',
    args: payload.args, createdAt: Date.now(), expiresAt: Date.now() + 60000,
  })
  const deadline = Date.now() + 55000
  while (Date.now() < deadline) {
    let items = []
    try { items = await listEnvelopes('claude') } catch {}
    for (const item of items) {
      const env = item.envelope
      if (!env || env.kind !== 'device_task_result' || env.callId !== callId || env.toId !== fromId) continue
      const hold = await claim('claude', item.path)
      if (!hold) continue
      try { await hold.discard() } catch {}
      return env.result || { status: 'failed', reason: 'DSH 返回了空的跨设备任务结果。' }
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return { status: 'accepted', pending: true, call_id: callId, note: '跨设备任务已交给 DSH，但 55 秒内没有收到结果；操作可能仍在进行，不要直接重发，先查对端状态。' }
}
async function dispatch(method, a) {
  // A Claude Desktop session must create desktop sessions through its native
  // mcp__ccd_session__start_session. admin.create only starts a `claude --bg`
  // background session, so refuse it here even if a model reaches the helper
  // through Bash (the session_manage guard cannot cover a session where our
  // MCP server is not loaded).
  if (method === 'admin.create' && /desktop/i.test(String(process.env.CLAUDE_CODE_ENTRYPOINT || ''))) {
    // Only the plugin itself may fall back to a background session, and only on
    // a WeChat/cross-session relayed turn (it passes __desktopCrossSession).
    // A model reaching this helper through Bash never has that flag.
    if (a && a.__desktopCrossSession === true) {
      const { __desktopCrossSession, ...rest } = a
      return { value: await adminCall(method, rest) }
    }
    return { value: {
      status: 'use_native_desktop_tool',
      reason: '你在 Claude Desktop 里；helper/rpc.js 的 admin.create 只能由 session_manage 的 create 调用（它会建 claude --bg 后台主会话并写入桌面端索引）。这里没有创建任何会话。请用 session_manage 的 action=create。',
    } }
  }
  if (method === 'relay.manage') return { value: await relayManage(a) }
  if (method === 'relay.task') return { value: await relayTask(a) }
  if (method === 'peer.send') return { value: await sendPeerMessage({ sessionId: a.sessionId, message: a.message }) }
  if (method === 'peer.transcriptCursor') return { value: await claudeTranscriptCursor(a.sessionId) }
  if (method === 'peer.poll') return { value: await pollClaudePeerReply(a) }
  if (method.startsWith('admin.')) return { value: await adminCall(method, a) }
  const ledger = new Ledger()
  switch (method) {
    case 'ledger.levels': return { value: [...(await ledger.levels()).entries()] }
    case 'ledger.getSettings': return { value: await ledger.getSettings() }
    case 'ledger.levelOf': return { value: await ledger.levelOf(a.key) }
    case 'ledger.getLink': return { value: await ledger.getLink(a.surface || 'wechat') }
    case 'ledger.listGrants': return { value: await ledger.listGrants(a.options || {}) }
    case 'ledger.listRequests': return { value: await ledger.listRequests() }
    case 'ledger.getRequest': return { value: await ledger.getRequest(a.id) }
    case 'ledger.createRequest': return { value: await ledger.createRequest(a.record) }
    case 'ledger.updateRequest': return { value: await ledger.updateRequest(a.id, a.patch, a.options || {}) }
    case 'ledger.grantBySession': return { value: await ledger.grantBySession(a.input) }
    case 'ledger.revokeBySession': return { value: await ledger.revokeBySession(a.input) }
    case 'ledger.revokeAllByUser': return { value: await ledger.revokeAllByUser({ target: a.target }) }
    case 'ledger.grantByUser': return { value: await ledger.grantByUser(a.target, a.level) }
    case 'ledger.revokeByUser': return { value: await ledger.revokeByUser(a.options || {}) }
    case 'presence.publish': return { value: await publishPresence(a.record) }
    case 'presence.remove': return { value: await removePresence(a.runtime, a.id) }
    case 'presence.read': return { value: await readPresence(a.runtime, a.options || {}) }
    case 'mailbox.enqueue': return { value: await enqueue(a.runtime, a.value) }
    case 'mailbox.list': return { value: await listEnvelopes(a.runtime) }
    case 'mailbox.claim': {
      const hold = await claim(a.runtime, a.path)
      return { value: hold ? { workPath: hold.path } : null }
    }
    case 'mailbox.discard': await fs.unlink(a.workPath); return { value: true }
    case 'mailbox.release': await fs.rename(a.workPath, a.originalPath); return { value: true }
    default: throw new Error('unknown helper method: ' + method)
  }
}

let out
try {
  const call = JSON.parse(input)
  if (!call || typeof call.method !== 'string') throw new Error('helper needs {method, args}')
  const result = await dispatch(call.method, call.args || {})
  out = { ok: true, value: result.value === undefined ? null : result.value }
} catch (e) {
  out = { ok: false, error: { message: String(e?.message || e).slice(0, 600), code: e?.code || e?.name || null } }
}
process.stdout.write(JSON.stringify(out))
