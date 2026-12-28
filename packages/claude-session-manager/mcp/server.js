// Standalone stdio MCP server exposing session_task / session_manage /
// session_workspaces. Claude Desktop's Code tab does not load the Claude Code
// plugin hooks modules (mods) that normally offer these tools, but it does
// load user-scope MCP servers. This entry reuses register()'s handlers through
// a minimal host shim. Outside Claude Desktop it stays passive: CLI sessions
// keep the mods tools, so exposing them here too would only duplicate names.
import { spawn, execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from '../src/register.js'
import { listDesktopSessions } from '../helper/claude-desktop.js'

// tell register() not to publish presence from this process (read at call time)
process.env.DSH_SESSION_MANAGER_MCP = '1'

const pluginRoot = process.env.DSH_SESSION_MANAGER_PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ACTIVE = /desktop/i.test(String(process.env.CLAUDE_CODE_ENTRYPOINT || ''))
const rawHostId = String(process.env.CLAUDE_CODE_HOST_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || '').trim()

let sid = ''
let cwd = ''

function parentSessionId() {
  try {
    const out = execFileSync('ps', ['-p', String(process.ppid), '-o', 'command='], { encoding: 'utf8', timeout: 1500 })
    const m = out.match(/--(?:resume|session-id)[= ]([0-9a-fA-F-]{36})/)
    return m ? m[1] : ''
  } catch { return '' }
}

async function resolveIdentity() {
  if (rawHostId.startsWith('local_')) {
    try {
      const rows = await listDesktopSessions({ env: process.env })
      const rec = rows.find(r => r.sessionId === rawHostId)
      if (rec?.cliSessionId) { sid = String(rec.cliSessionId); cwd = String(rec.cwd || ''); return }
    } catch {}
    sid = rawHostId.slice(6)
    return
  }
  if (rawHostId) { sid = rawHostId; return }
  sid = parentSessionId()
}

function helperRpc(method, args, timeoutMs = 15000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [pluginRoot + '/helper-dist/rpc.js'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; reject(new Error('helper timeout: ' + method)) }, timeoutMs)
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', e => { clearTimeout(timer); reject(e) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error('helper exit ' + code + ': ' + err.slice(0, 200)))
      let answer
      try { answer = JSON.parse(out) } catch { return reject(new Error('helper returned invalid JSON')) }
      if (!answer?.ok) return reject(new Error(answer?.error?.message || 'helper failed'))
      resolvePromise(answer.value)
    })
    child.stdin.end(JSON.stringify({ method, args: args || {} }))
  })
}

function processRun(argv, init = {}) {
  // The mods runtime publishes presence via the helper. This MCP process must
  // not (DSH would treat the desktop session as a live mailbox target it cannot
  // prompt-submit into), so answer that one helper call locally.
  try {
    const payload = init?.stdin ? JSON.parse(String(init.stdin)) : null
    if (payload?.method === 'presence.publish') return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ ok: true, value: null }), stderr: '' })
  } catch {}
  return new Promise(resolvePromise => {
    let child
    try { child = spawn(String(argv[0]), argv.slice(1).map(String), { stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch (e) { resolvePromise({ exitCode: 1, stdout: '', stderr: String(e?.message || e) }); return }
    let stdout = '', stderr = '', done = false
    let timer = null
    const finish = code => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolvePromise({ exitCode: typeof code === 'number' ? code : 1, stdout, stderr })
    }
    if (init?.timeoutMs) timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; finish(1) }, init.timeoutMs)
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', e => { stderr += String(e?.message || e); finish(1) })
    child.on('close', code => finish(code))
    try { child.stdin.end(init?.stdin !== undefined ? String(init.stdin) : '') } catch {}
  })
}

function transcriptMessageText(event) {
  const content = event?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

async function recentTranscriptMessages(last) {
  try {
    const cursor = await helperRpc('peer.transcriptCursor', { sessionId: sid })
    if (!cursor?.file) return []
    const raw = await readFile(cursor.file, 'utf8')
    const rows = []
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event.isSidechain === true) continue
      if (event.type !== 'user' && event.type !== 'assistant') continue
      const text = transcriptMessageText(event)
      if (!text) continue
      rows.push({ role: event.type === 'user' ? 'user' : 'assistant', text })
    }
    const n = Math.max(1, Number(last) || 30)
    return rows.slice(-n)
  } catch { return [] }
}

const toolDefs = new Map()
const handlers = []
function on(event, opts, fn) {
  if (typeof opts === 'function') { fn = opts; opts = {} }
  handlers.push({ event, opts: opts || {}, fn })
}
register(on)

const $ = {
  session: {
    id: async () => sid,
    cwd: async () => cwd || process.cwd(),
    // register() uses host.messages({last:N}) to tell whether this turn was
    // relayed by WeChat/another session (for the desktop create fallback).
    messages: async args => recentTranscriptMessages(args?.last),
    send: async args => {
      try {
        const to = args?.to?.sessionId
        const r = await helperRpc('peer.send', { sessionId: String(to || ''), message: String(args?.text || '') })
        return { isDelivered: Boolean(r?.delivered), reason: String(r?.error || '') }
      } catch (e) { return { isDelivered: false, reason: String(e?.message || e) } }
    },
  },
  prompt: {
    // The desktop session cannot be prompt-submitted from an MCP process;
    // deliver the text through Claude Code's native peer socket to itself.
    submit: async args => {
      try {
        const r = await helperRpc('peer.send', { sessionId: sid, message: String(args?.text || '') })
        return r?.delivered ? {} : { drop: String(r?.error || 'peer socket 未确认') }
      } catch (e) { return { drop: String(e?.message || e) } }
    },
  },
  ui: { invalidate: name => { if (name === 'tool.offer') scheduleOfferCheck() } },
  process: { run: processRun },
  plugin: { root: pluginRoot },
  tool: { register: async def => { if (def?.name) toolDefs.set(def.name, def) } },
  clock: { every: (ms, fn) => { const t = setInterval(() => { try { fn() } catch {} }, ms); if (t.unref) t.unref(); return t } },
}

const FULL = {
  session_task: 'mcp__session-manager__session_task',
  session_manage: 'mcp__session-manager__session_manage',
  session_workspaces: 'mcp__session-manager__session_workspaces',
}

let started = false
let initialized = false
let lastListKey = ''
let offerTimer = null

async function startSession() {
  if (started || !ACTIVE) return
  started = true
  for (const h of handlers.filter(h => h.event === 'session.start')) {
    try { await h.fn($, {}, async v => v) } catch {}
  }
}

async function offeredTools() {
  const offers = handlers.filter(h => h.event === 'tool.offer')
  const offered = []
  for (const name of Object.keys(FULL)) {
    let offeredThis = false
    for (const h of offers) {
      try {
        const res = await h.fn($, { tool: FULL[name], for: 'list' }, async v => v)
        if (res?.isOffered === true) offeredThis = true
      } catch {}
    }
    if (offeredThis) offered.push(name)
  }
  return offered
}

function scheduleOfferCheck() {
  if (offerTimer || !ACTIVE) return
  offerTimer = setTimeout(async () => {
    offerTimer = null
    try {
      const names = await offeredTools()
      const key = names.join(',')
      if (initialized && key !== lastListKey) {
        lastListKey = key
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })
      }
    } catch {}
  }, 50)
  if (offerTimer.unref) offerTimer.unref()
}

function send(message) { try { process.stdout.write(JSON.stringify(message) + '\n') } catch {} }

async function handleRequest(message) {
  const { id, method, params } = message
  if (method === 'initialize') {
    await resolveIdentity()
    initialized = true
    await startSession()
    send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2025-06-18',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'session-manager-mcp', version: '0.1.0' },
    } })
    return
  }
  if (method === 'notifications/initialized' || method === 'initialized') { initialized = true; return }
  if (id === undefined) return
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: {} }); return }
  if (method === 'tools/list') {
    if (!ACTIVE) { lastListKey = ''; send({ jsonrpc: '2.0', id, result: { tools: [] } }); return }
    await startSession()
    const names = await offeredTools()
    lastListKey = names.join(',')
    const tools = names.map(name => {
      const def = toolDefs.get(name)
      return { name, description: def?.description || '', inputSchema: def?.inputSchema || { type: 'object', properties: {} } }
    })
    send({ jsonrpc: '2.0', id, result: { tools } })
    return
  }
  if (method === 'tools/call') {
    const name = String(params?.name || '')
    if (!ACTIVE) { send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'session-manager-mcp 只在 Claude Desktop 会话启用（CLI 用 mods 插件）' } }); return }
    if (!FULL[name]) { send({ jsonrpc: '2.0', id, error: { code: -32602, message: '未知工具：' + name } }); return }
    await startSession()
    const handler = handlers.find(h => h.event === 'tool.call' && h.opts?.tool === FULL[name])
    if (!handler) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: '工具处理未注册：' + name } }); return }
    try {
      const out = await handler.fn($, params?.arguments || {}, async v => v)
      const text = typeof out?.result === 'string' ? out.result : JSON.stringify(out)
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } })
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ status: 'failed', reason: String(e?.message || e) }) }], isError: true } })
    }
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found: ' + method } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    void handleRequest(message).catch(e => {
      if (message?.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: String(e?.message || e) } })
    })
  }
})
process.stdin.on('end', () => { setTimeout(() => process.exit(0), 50) })
