import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { sendPeerMessage, claudeTranscriptCursor, pollClaudePeerReply } from '../helper/peer-message.js'

test('Claude peer socket: auth + user NDJSON、key sha256 定位与错误处理', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sm-peer-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessions = path.join(root, 'sessions')
  await mkdir(sessions)
  const sock = path.join(root, 'peer.sock')
  const frames = []
  let resolveFrames
  const gotFrames = new Promise(resolve => { resolveFrames = resolve })
  const server = net.createServer(socket => {
    let buf = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buf += chunk
      let at
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at)
        buf = buf.slice(at + 1)
        try { frames.push(JSON.parse(line)) } catch {}
        if (frames.length === 2) resolveFrames()
      }
    })
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(sock, resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const sessionId = '11111111-2222-3333-4444-555555555555'
  await writeFile(path.join(sessions, String(process.pid) + '.json'), JSON.stringify({
    pid: process.pid, sessionId, peerProtocol: 1, peerFeatures: ['notify_idle'],
    messagingSocketPath: sock, procStart: 'test-proc', entrypoint: 'claude-desktop-3p',
    kind: 'interactive', status: 'idle',
  }))
  const digest = createHash('sha256').update(sock).digest('hex')
  await writeFile(path.join(sessions, String(process.pid) + '.' + digest + '.key'), JSON.stringify({
    peerToken: 'a'.repeat(32), procStart: 'test-proc', pidDomain: 'darwin',
  }))
  const env = { ...process.env, CLAUDE_CONFIG_DIR: root }
  const out = await sendPeerMessage({ sessionId, message: '你好，peer', env })
  assert.equal(out.delivered, true)
  assert.equal(out.via, 'claude-peer-socket')
  assert.equal(out.entrypoint, 'claude-desktop-3p')
  await gotFrames
  assert.equal(frames[0].type, 'auth')
  assert.equal(frames[0].token, 'a'.repeat(32))
  assert.equal(frames[1].type, 'user')
  assert.equal(frames[1].message.role, 'user')
  assert.equal(frames[1].message.content, '你好，peer')
  await assert.rejects(sendPeerMessage({ sessionId: 'missing', message: 'x', env }), error => error.code === 'CLAUDE_PEER_UNAVAILABLE')
})
test('Claude transcript poll：peer 消息后，thinking end_turn 不提前结束，文本答案才完成', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sm-peer-tx-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projects = path.join(root, 'projects')
  await mkdir(path.join(projects, 'p'), { recursive: true })
  const sessionId = '99999999-aaaa-bbbb-cccc-dddddddddddd'
  const file = path.join(projects, 'p', sessionId + '.jsonl')
  await writeFile(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '旧答复' }] } }) + '\n')
  const env = { ...process.env, CLAUDE_CONFIG_DIR: root }
  const cursor = await claudeTranscriptCursor(sessionId, { env })
  assert.ok(cursor && cursor.offset > 0)
  const requestId = 'req-test-transcript'
  const lines = [
    { type: 'user', isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message: request_id: ' + requestId } },
    { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '想一下' }] } },
    { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '星期日' }] } },
    { type: 'system', subtype: 'stop_hook_summary' },
  ]
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { flag: 'a' })
  const out = await pollClaudePeerReply({ file, requestId, offset: cursor.offset, seen: false })
  assert.equal(out.seen, true)
  assert.equal(out.done, true)
  assert.equal(out.reply, '星期日')
})

test('Claude transcript poll：忙碌轮次被吸收成 queued_command 的微信消息也能识别并等到最终答复', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sm-peer-tx-absorbed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projects = path.join(root, 'projects')
  await mkdir(path.join(projects, 'p'), { recursive: true })
  const sessionId = '88888888-aaaa-bbbb-cccc-dddddddddddd'
  const file = path.join(projects, 'p', sessionId + '.jsonl')
  await writeFile(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '旧答复' }] } }) + '\n')
  const env = { ...process.env, CLAUDE_CONFIG_DIR: root }
  const cursor = await claudeTranscriptCursor(sessionId, { env })
  const requestId = 'req-test-absorbed'
  const lines = [
    { type: 'attachment', attachment: { type: 'queued_command', prompt: '【微信消息 · 来自微信用户】\nrequest_id: ' + requestId + '\n---\n你好', origin: { kind: 'plugin', name: 'session-manager' }, sentAs: 'system' } },
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: '正在查' }, { type: 'tool_use', name: 'Bash' }] } },
    { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '处理好了' }] } },
  ]
  await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', { flag: 'a' })
  const out = await pollClaudePeerReply({ file, requestId, offset: cursor.offset, seen: false })
  assert.equal(out.seen, true)
  assert.equal(out.done, true)
  assert.equal(out.reply, '处理好了')
})
