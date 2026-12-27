// Claude Code's cross-session messaging socket (peerProtocol 1).
// The registry and auth key are internal Claude Code files; this is a best-effort
// fallback for a Claude session occupied by an interactive Claude Code process
// (for example the Claude Desktop app) when our own presence-based mailbox is absent.
import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import net from 'node:net'
import path from 'node:path'
import { claudeConfigDir, isLiveProcess } from './session-activity.js'

function peerError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function sendFrames(socketPath, token, text, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: socketPath })
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.destroy() } catch {}
      if (error) reject(error); else resolve()
    }
    const timer = setTimeout(() => finish(new Error('Claude Code peer socket timeout')), timeoutMs)
    socket.once('error', finish)
    socket.once('connect', () => {
      try {
        socket.write(JSON.stringify({ type: 'auth', token }) + '\n')
        socket.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n')
        setTimeout(() => finish(null), 250)
      } catch (error) { finish(error) }
    })
  })
}

export async function sendPeerMessage({ sessionId, message, env = process.env, isAlive = isLiveProcess, timeoutMs = 2500 } = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw peerError('CLAUDE_PEER_INVALID', '缺少 sessionId。')
  if (typeof message !== 'string' || !message.trim()) throw peerError('CLAUDE_PEER_INVALID', 'message 不能为空。')
  const dir = path.join(claudeConfigDir(env), 'sessions')
  let entries
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch (error) {
    if (error?.code === 'ENOENT') throw peerError('CLAUDE_PEER_UNAVAILABLE', '没有 Claude Code 的 sessions 目录。')
    throw error
  }
  let lastReason = ''
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    let row
    try { row = JSON.parse(await fs.readFile(path.join(dir, entry.name), 'utf8')) } catch { continue }
    if (!row || String(row.sessionId || '').toLowerCase() !== sessionId.trim().toLowerCase()) continue
    if (row.peerProtocol !== 1) { lastReason = 'peerProtocol 不是 1'; continue }
    if (typeof row.messagingSocketPath !== 'string' || !row.messagingSocketPath) { lastReason = '没有 messagingSocketPath'; continue }
    if (!isAlive(Number(row.pid))) { lastReason = '占用进程已不存活'; continue }
    const digest = createHash('sha256').update(row.messagingSocketPath).digest('hex')
    const keyPath = path.join(dir, String(row.pid) + '.' + digest + '.key')
    let key
    try { key = JSON.parse(await fs.readFile(keyPath, 'utf8')) } catch { lastReason = '找不到 peer auth key'; continue }
    if (typeof key.peerToken !== 'string' || !key.peerToken) { lastReason = 'peer auth key 无 token'; continue }
    if (row.procStart && key.procStart && String(row.procStart) !== String(key.procStart)) { lastReason = 'peer key 与进程不匹配'; continue }
    try {
      await sendFrames(row.messagingSocketPath, key.peerToken, message, timeoutMs)
    } catch (error) {
      lastReason = String(error?.message || error).slice(0, 200)
      continue
    }
    return {
      delivered: true, via: 'claude-peer-socket', sessionId,
      pid: Number(row.pid), entrypoint: row.entrypoint || null,
      status: typeof row.status === 'string' ? row.status : null,
    }
  }
  throw peerError('CLAUDE_PEER_UNAVAILABLE', '没有可用的 Claude Code 跨会话 socket' + (lastReason ? '：' + lastReason : '。'))
}

function transcriptMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim()
}

export async function claudeTranscriptCursor(sessionId, { env = process.env } = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null
  const projects = path.join(claudeConfigDir(env), 'projects')
  let entries
  try { entries = await fs.readdir(projects, { withFileTypes: true }) } catch { return null }
  let best = null
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const file = path.join(projects, entry.name, sessionId + '.jsonl')
    try {
      const st = await fs.stat(file)
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file, offset: st.size, mtimeMs: st.mtimeMs }
    } catch {}
  }
  return best ? { file: best.file, offset: best.offset } : null
}

export async function pollClaudePeerReply({ file, requestId, offset = 0, seen = false, anyUser = false } = {}) {
  if (!file || !requestId) return { offset, seen, done: false, reply: '' }
  let handle
  try { handle = await fs.open(file, 'r') } catch (error) {
    if (error?.code === 'ENOENT') return { offset, seen, done: false, reply: '', missing: true }
    throw error
  }
  try {
    const st = await handle.stat()
    if (st.size < offset) offset = 0
    if (st.size <= offset) return { offset, seen, done: false, reply: '' }
    const length = st.size - offset
    const buf = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const part = await handle.read(buf, read, length - read, offset + read)
      if (!part.bytesRead) break
      read += part.bytesRead
    }
    const nl = buf.subarray(0, read).lastIndexOf(10)
    if (nl < 0) return { offset, seen, done: false, reply: '' }
    const chunk = buf.subarray(0, nl + 1).toString('utf8')
    let reply = ''
    let done = false
    for (const line of chunk.split('\n')) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      const text = transcriptMessageText(event.message)
      if (!seen) {
        // A busy Claude turn does not always keep a cross-session message as a
        // plain user row. Claude Code may absorb it into the running turn as an
        // attachment (queued_command) whose prompt carries the same request id.
        // Both forms mean the message reached the turn; keep waiting for its
        // final text answer either way.
        const attachment = event.type === 'attachment' && event.attachment && typeof event.attachment === 'object'
          ? event.attachment
          : null
        const attachmentText = attachment
          ? String(attachment.prompt ?? attachment.text ?? attachment.content ?? '')
          : ''
        const matches = (event.type === 'user' && text.includes(requestId))
          || (attachmentText.includes(requestId))
        if (matches) seen = true
        continue
      }
      if (event.type === 'assistant' && event.isSidechain !== true) {
        if (text) {
          reply = text
          const stop = event.message?.stop_reason
          if (stop && stop !== 'tool_use') { done = true; break }
        }
      }
      if (event.type === 'system' && event.subtype === 'stop_hook_summary') { done = true; break }
    }
    return { offset: offset + nl + 1, seen, done, reply }
  } finally { await handle.close() }
}
