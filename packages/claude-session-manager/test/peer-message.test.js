import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { sendPeerMessage } from '../helper/peer-message.js'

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
