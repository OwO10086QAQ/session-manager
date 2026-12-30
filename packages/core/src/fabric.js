/**
 * LAN device fabric for session-manager.
 *
 * One process per device exposes:
 *   - POST /fabric/pair  one-time pairing (6-digit code -> HMAC proof) exchanges
 *     identities and pins each other's Ed25519 + X25519 public keys;
 *   - POST /fabric/rpc   sealed request/response (X25519 ECDH -> HKDF ->
 *     AES-256-GCM, Ed25519 signature, replay window) carrying the same
 *     session-manager language (manage actions / task requests / receipts);
 *   - UDP discovery so a pairing code can find the device on the LAN.
 *
 * Trust is per-device and permanent until unpair. The device service is
 * started by the DSH plugin (and can later be started by the Claude helper);
 * all state lives under <session-manager dir>/fabric/.
 */
import { promises as fs } from 'node:fs'
import { join, dirname } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { createSocket } from 'node:dgram'
import { hostname } from 'node:os'
import { createHash, createHmac, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomInt, randomUUID, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify, constants as cryptoConstants } from 'node:crypto'
import { defaultLedgerPath } from './ledger.js'
import { atomicWrite } from './mailbox.js'

export const FABRIC_PROTOCOL = 'session-manager-fabric/1'
export const DEFAULT_HTTP_PORT = 45869
export const DEFAULT_DISCOVERY_PORT = 45870
const PAIRING_TTL_MS = 5 * 60 * 1000
const REPLAY_WINDOW_MS = 5 * 60 * 1000
const OFFER_WAIT_MS = 2500
const MAX_BODY = 1024 * 1024

export function fabricDir(env = process.env) {
  return join(dirname(defaultLedgerPath(env)), 'fabric')
}

function portFromEnv(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 0 && n < 65536 ? n : fallback
}

function keyPair(type) {
  return generateKeyPairSync(type, {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

export function deviceFingerprint(edPublicKeyPem) {
  return 'dev-' + createHash('sha256').update(String(edPublicKeyPem)).digest('hex').slice(0, 12)
}

function cleanName(value) {
  const s = String(value || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 60)
  return s || '未命名设备'
}

async function loadOrCreateIdentity(dir, env) {
  const path = join(dir, 'identity.json')
  try {
    const raw = JSON.parse(await fs.readFile(path, 'utf8'))
    if (raw?.deviceId && raw.ed25519?.publicKey && raw.ed25519?.privateKey && raw.x25519?.publicKey && raw.x25519?.privateKey) {
      return { ...raw, name: cleanName(env.DSH_SESSION_MANAGER_DEVICE_NAME || raw.name), platform: raw.platform || process.platform }
    }
  } catch {}
  const ed = keyPair('ed25519')
  const x = keyPair('x25519')
  const identity = {
    version: 1,
    deviceId: deviceFingerprint(ed.publicKey),
    name: cleanName(env.DSH_SESSION_MANAGER_DEVICE_NAME || hostname()),
    platform: process.platform,
    createdAt: Date.now(),
    ed25519: { publicKey: ed.publicKey, privateKey: ed.privateKey },
    x25519: { publicKey: x.publicKey, privateKey: x.privateKey },
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await atomicWrite(path, identity)
  try { await fs.chmod(path, 0o600) } catch {}
  return identity
}

async function loadTrusted(dir) {
  try {
    const raw = JSON.parse(await fs.readFile(join(dir, 'trusted.json'), 'utf8'))
    if (Array.isArray(raw?.devices)) return raw.devices.filter(d => d && d.id && d.edPublicKey && d.xPublicKey)
  } catch {}
  return []
}

function publicIdentity(identity, httpPort) {
  return {
    deviceId: identity.deviceId,
    name: identity.name,
    platform: identity.platform,
    edPublicKey: identity.ed25519.publicKey,
    xPublicKey: identity.x25519.publicKey,
    httpPort,
  }
}

function publicDevice(d, now = Date.now()) {
  return {
    id: d.id, name: d.name, platform: d.platform,
    address: d.host && d.port ? d.host + ':' + d.port : null,
    paired_at: d.pairedAt || null,
    last_seen_at: d.lastSeenAt || null,
    online: Boolean(d.lastSeenAt && now - d.lastSeenAt < 120000),
  }
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8')
  const y = Buffer.from(String(b || ''), 'utf8')
  return x.length === y.length && timingSafeEqual(x, y)
}

function sharedKey(identity, peer, salt) {
  const secret = diffieHellman({
    privateKey: createPrivateKey(identity.x25519.privateKey),
    publicKey: createPublicKey(peer.xPublicKey),
  })
  const info = [identity.deviceId, peer.id].sort().join('|')
  return Buffer.from(hkdfSync('sha256', secret, Buffer.from(salt), Buffer.from(info), 32))
}

function sealEnvelope(identity, peer, message) {
  const key = sharedKey(identity, peer, FABRIC_PROTOCOL)
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(FABRIC_PROTOCOL + '|' + identity.deviceId + '|' + peer.id))
  const plain = Buffer.from(JSON.stringify(message), 'utf8')
  const body = Buffer.concat([nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  const bodyText = body.toString('base64')
  const sig = cryptoSign(null, Buffer.from(FABRIC_PROTOCOL + '|' + identity.deviceId + '|' + bodyText), createPrivateKey(identity.ed25519.privateKey)).toString('base64')
  return { v: 1, from: identity.deviceId, body: bodyText, sig }
}

function openEnvelope(identity, peer, envelope, replay) {
  if (!envelope || envelope.v !== 1 || envelope.from !== peer.id || typeof envelope.body !== 'string' || typeof envelope.sig !== 'string') {
    throw Object.assign(new Error('无效的设备消息。'), { code: 'FABRIC_BAD_ENVELOPE' })
  }
  const signed = Buffer.from(FABRIC_PROTOCOL + '|' + peer.id + '|' + envelope.body)
  let verified = false
  try { verified = cryptoVerify(null, signed, createPublicKey(peer.edPublicKey), Buffer.from(envelope.sig, 'base64')) } catch {}
  if (!verified) throw Object.assign(new Error('设备消息签名校验失败。'), { code: 'FABRIC_BAD_SIGNATURE' })
  const body = Buffer.from(envelope.body, 'base64')
  const replayKey = createHash('sha256').update(body).digest('hex')
  const now = Date.now()
  for (const [k, t] of replay) { if (now - t > REPLAY_WINDOW_MS) replay.delete(k) }
  if (replay.has(replayKey)) throw Object.assign(new Error('重复的设备消息。'), { code: 'FABRIC_REPLAY' })
  if (body.length < 12 + 16 + 2) throw Object.assign(new Error('设备消息太短。'), { code: 'FABRIC_BAD_BODY' })
  const nonce = body.subarray(0, 12)
  const tag = body.subarray(body.length - 16)
  const ciphertext = body.subarray(12, body.length - 16)
  let plain
  try {
    const decipher = createDecipheriv('aes-256-gcm', sharedKey(identity, peer, FABRIC_PROTOCOL), nonce)
    decipher.setAAD(Buffer.from(FABRIC_PROTOCOL + '|' + peer.id + '|' + identity.deviceId))
    decipher.setAuthTag(tag)
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch { throw Object.assign(new Error('设备消息解密失败。'), { code: 'FABRIC_BAD_CIPHER' }) }
  let message
  try { message = JSON.parse(plain) } catch { throw Object.assign(new Error('设备消息不是 JSON。'), { code: 'FABRIC_BAD_JSON' }) }
  if (message?.ts !== undefined && Math.abs(now - Number(message.ts)) > 5 * 60 * 1000) throw Object.assign(new Error('设备消息已过期。'), { code: 'FABRIC_STALE' })
  replay.set(replayKey, now)
  return message
}

function pairProof(code, label, challenge) {
  return createHmac('sha256', String(code)).update('session-manager-pair:' + label + ':' + String(challenge)).digest('base64')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_BODY) { reject(Object.assign(new Error('请求体过大。'), { code: 'FABRIC_TOO_LARGE' })); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify(payload))
}

function postJson({ host, port, path, payload, timeoutMs = 150000 }) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = httpRequest({ hostname: host, port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json })
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('设备请求超时。'), { code: 'FABRIC_TIMEOUT' })))
    req.on('error', reject)
    req.end(body)
  })
}

function addressOfRequest(req) {
  let host = String(req.socket?.remoteAddress || '')
  if (host.startsWith('::ffff:')) host = host.slice(7)
  return host
}

function parseAddress(value) {
  const text = String(value || '').trim()
  if (!text) return null
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(text) || /^([^:]+):(\d+)$/.exec(text)
  if (!m) return null
  const port = Number(m[2])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host: m[1], port }
}

export async function createFabric({ env = process.env, handlers = {} } = {}) {
  const dir = fabricDir(env)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const identity = await loadOrCreateIdentity(dir, env)
  let trusted = await loadTrusted(dir)
  const replay = new Map()
  let pairing = null
  let httpServer = null
  let udpSocket = null
  let announceTimer = null
  let httpPort = 0
  let udpPort = 0
  let stopping = false
  const handlersMap = { ping: async () => ({ ok: true, time: Date.now() }), ...handlers }

  function saveTrusted() {
    return atomicWrite(join(dir, 'trusted.json'), { version: 1, devices: trusted })
    .then(() => { try { return fs.chmod(join(dir, 'trusted.json'), 0o600) } catch { return null } })
  }
  async function persistSafe() { try { await saveTrusted() } catch {} }

  function findTrusted(ref) {
    const text = String(ref || '').trim()
    if (!text) return { ok: false, reason: '缺少设备 ID 或名称。' }
    let hit = trusted.find(d => d.id === text)
    if (!hit) {
      const q = text.toLowerCase()
      const matches = trusted.filter(d => String(d.name || '').toLowerCase() === q)
      if (matches.length === 1) hit = matches[0]
      else if (matches.length > 1) return { ok: false, reason: '设备名称匹配多个设备，请用设备 ID：' + matches.map(d => d.id + '(' + d.name + ')').join('、') }
      else {
        const partial = trusted.filter(d => String(d.name || '').toLowerCase().includes(q))
        if (partial.length === 1) hit = partial[0]
        else if (partial.length > 1) return { ok: false, reason: '设备名称匹配多个设备，请给更明确的名称或设备 ID。' }
      }
    }
    if (!hit) return { ok: false, reason: '没有这个已配对设备：' + text + '（先 session_manage action=devices 查看，或 action=pair 配对）。' }
    return { ok: true, device: hit }
  }

  function upsertTrusted(peer) {
    const i = trusted.findIndex(d => d.id === peer.id)
    if (i >= 0) trusted[i] = { ...trusted[i], ...peer }
    else trusted.push(peer)
    return i >= 0 ? trusted[i] : trusted[trusted.length - 1]
  }

  async function handlePairSecure(req, res) {
    const raw = await readBody(req)
    let body = null
    try { body = JSON.parse(raw) } catch {}
    const from = body?.from
    if (!from || typeof from.deviceId !== 'string' || !from.edPublicKey || !from.xPublicKey || typeof body.challenge !== 'string') {
      sendJson(res, 400, { ok: false, error: '配对请求缺少设备身份或挑战。' }); return
    }
    if (stopping) { sendJson(res, 503, { ok: false, error: '设备服务正在关闭。' }); return }
    const active = pairing && Date.now() <= pairing.expiresAt
    if (!active) { sendJson(res, 403, { ok: false, error: '本机当前没有待配对码（或已过期/已使用）。' }); return }
    const code = pairing.code
    if (!safeEqual(body.proof, pairProof(code, 'pair', body.challenge))) { sendJson(res, 403, { ok: false, error: '配对码不正确。' }); return }
    if (from.deviceId === identity.deviceId) { sendJson(res, 400, { ok: false, error: '不能和自己配对。' }); return }
    const host = addressOfRequest(req)
    const port = Number(from.httpPort) || 0
    const peer = {
      id: from.deviceId, name: cleanName(from.name || from.deviceId), platform: String(from.platform || ''),
      edPublicKey: String(from.edPublicKey), xPublicKey: String(from.xPublicKey),
      host, port: port > 0 ? port : null,
      pairedAt: Date.now(), lastSeenAt: Date.now(),
    }
    upsertTrusted(peer)
    pairing = null
    await persistSafe()
    sendJson(res, 200, { ok: true, device: publicIdentity(identity, httpPort), proof: pairProof(code, 'pair-ack', body.challenge), ack: 'paired' })
  }

  async function handleRpc(req, res) {
    let envelope = null
    try { envelope = JSON.parse(await readBody(req)) } catch { sendJson(res, 400, { error: '无效请求。' }); return }
    const found = trusted.find(d => d.id === envelope?.from)
    if (!found) { sendJson(res, 403, { error: '设备未配对。' }); return }
    let message = null
    try { message = openEnvelope(identity, found, envelope, replay) }
    catch (error) { sendJson(res, 403, { error: String(error?.message || error) }); return }
    found.lastSeenAt = Date.now()
    const host = addressOfRequest(req)
    if (host) found.host = host
    const handler = handlersMap[message.method]
    let result
    let errorText = ''
    if (typeof handler !== 'function') { result = { status: 'failed', reason: '未知的设备方法：' + String(message.method) } }
    else {
      try { result = await handler(message.params || {}, { id: found.id, name: found.name, platform: found.platform }) }
      catch (error) { errorText = String(error?.message || error) }
    }
    let reply
    try { reply = sealEnvelope(identity, found, { id: message.id, ts: Date.now(), ...(errorText ? { error: errorText } : { result }) }) }
    catch (error) { sendJson(res, 500, { error: '无法封装回复。' }); return }
    await persistSafe()
    sendJson(res, 200, reply)
  }

  function onUdpMessage(buf, rinfo) {
    let msg = null
    try { msg = JSON.parse(buf.toString('utf8')) } catch { return }
    if (!msg || msg.v !== 1) return
    if (msg.t === 'discover') {
      const reply = { v: 1, t: 'offer', deviceId: identity.deviceId, name: identity.name, platform: identity.platform, httpPort, ts: Date.now() }
      try { udpSocket.send(Buffer.from(JSON.stringify(reply)), rinfo.port, rinfo.address) } catch {}
      return
    }
    if (msg.t === 'announce' && typeof msg.deviceId === 'string') {
      const d = trusted.find(x => x.id === msg.deviceId)
      if (!d) return
      let changed = false
      const host = String(rinfo.address || '')
      if (host && host !== d.host) { d.host = host; changed = true }
      if (Number(msg.httpPort) > 0 && Number(msg.httpPort) !== d.port) { d.port = Number(msg.httpPort); changed = true }
      d.lastSeenAt = Date.now()
      if (changed) void persistSafe()
    }
  }

  function broadcast(obj) {
    if (!udpSocket || udpPort === 0) return
    const text = Buffer.from(JSON.stringify(obj))
    try { udpSocket.send(text, udpPort, '255.255.255.255') } catch {}
  }

  function discover(timeoutMs = OFFER_WAIT_MS) {
    return new Promise(resolve => {
      const offers = new Map()
      const sock = createSocket({ type: 'udp4', reuseAddr: true })
      try { sock.setBroadcast(true) } catch {}
      let done = false
      const finish = () => {
        if (done) return
        done = true
        try { sock.close() } catch {}
        resolve([...offers.values()])
      }
      sock.on('message', (buf, rinfo) => {
        let msg = null
        try { msg = JSON.parse(buf.toString('utf8')) } catch { return }
        if (!msg || msg.t !== 'offer' || msg.v !== 1 || typeof msg.deviceId !== 'string') return
        const port = Number(msg.httpPort) || 0
        if (port <= 0) return
        offers.set(rinfo.address + ':' + port, { host: rinfo.address, port, deviceId: msg.deviceId, name: msg.name || '' })
      })
      sock.on('error', finish)
      sock.bind(0, () => {
        const msg = Buffer.from(JSON.stringify({ v: 1, t: 'discover', from: identity.deviceId, ts: Date.now() }))
        try { sock.send(msg, udpPort || DEFAULT_DISCOVERY_PORT, '255.255.255.255') } catch {}
        setTimeout(finish, timeoutMs)
      })
    })
  }

  async function request(ref, method, params = {}, { timeoutMs = 150000 } = {}) {
    const found = findTrusted(ref)
    if (!found.ok) return { status: 'unreachable', reason: found.reason }
    const device = found.device
    if (!device.host || !device.port) {
      return { status: 'unreachable', reason: '还不知道设备 ' + (device.name || device.id) + ' 的地址；请让它在局域网里广播一次（或重新配对），并确认两台设备在同一网络。' }
    }
    const id = 'rpc-' + randomUUID()
    let envelope
    try { envelope = sealEnvelope(identity, device, { id, method, params, ts: Date.now() }) }
    catch (error) { return { status: 'failed', reason: '封装设备请求失败：' + String(error?.message || error) } }
    let res
    try { res = await postJson({ host: device.host, port: device.port, path: '/fabric/rpc', payload: envelope, timeoutMs }) }
    catch (error) {
      if (error?.code === 'FABRIC_TIMEOUT') return { status: 'accepted', pending: true, note: '远程设备响应超时；请求可能仍在执行，不要直接重发，请先查对端状态。' }
      return { status: 'unreachable', reason: '连不上设备 ' + (device.name || device.id) + '（' + device.host + ':' + device.port + '）：' + String(error?.message || error) }
    }
    device.lastSeenAt = Date.now()
    void persistSafe()
    if (!res.ok) {
      if (res.status === 403 && res.json?.error) return { status: 'failed', reason: '设备拒绝了请求：' + String(res.json.error) }
      return { status: 'unreachable', reason: '设备返回 HTTP ' + res.status + (res.json?.error ? '：' + String(res.json.error) : '') }
    }
    let reply
    try { reply = openEnvelope(identity, device, res.json, replay) }
    catch (error) { return { status: 'failed', reason: '设备回复无法验证：' + String(error?.message || error) } }
    if (reply.error) return { status: 'failed', reason: String(reply.error) }
    return reply.result ?? { status: 'failed', reason: '设备返回了空结果。' }
  }

  async function pairWithCode({ code, address } = {}) {
    const value = String(code || '').trim()
    if (!/^\d{6}$/.test(value)) return { status: 'failed', reason: '配对码是 6 位数字。' }
    let candidates = []
    const direct = parseAddress(address)
    if (direct) candidates = [{ ...direct, deviceId: '' }]
    else if (String(address || '').trim()) return { status: 'failed', reason: 'address 格式应为 主机:端口，例如 192.168.1.20:45869。' }
    else candidates = await discover()
    if (!candidates.length) return { status: 'failed', reason: '局域网里没有发现正在等待配对的设备。请确认两台设备在同一网络，或给 address=主机:端口。' }
    const challenge = randomBytes(16).toString('hex')
    for (const candidate of candidates) {
      try {
        const res = await postJson({
          host: candidate.host, port: candidate.port, path: '/fabric/pair', timeoutMs: 8000,
          payload: {
            from: { deviceId: identity.deviceId, name: identity.name, platform: identity.platform, edPublicKey: identity.ed25519.publicKey, xPublicKey: identity.x25519.publicKey, httpPort },
            challenge,
            proof: pairProof(value, 'pair', challenge),
          },
        })
        if (!res.ok || !res.json?.ok) continue
        if (!safeEqual(res.json.proof, pairProof(value, 'pair-ack', challenge))) continue
        const me = res.json.device
        if (!me || typeof me.deviceId !== 'string' || !me.edPublicKey || !me.xPublicKey || me.deviceId === identity.deviceId) continue
        dropStalePeers()
        const peer = {
          id: me.deviceId, name: cleanName(me.name || candidate.name || me.deviceId), platform: String(me.platform || ''),
          edPublicKey: String(me.edPublicKey), xPublicKey: String(me.xPublicKey),
          host: candidate.host, port: Number(me.httpPort) || candidate.port,
          pairedAt: Date.now(), lastSeenAt: Date.now(),
        }
        upsertTrusted(peer)
        await persistSafe()
        return { status: 'completed', device: publicDevice(peer), devices: trusted.map(d => publicDevice(d)), message: '配对成功：' + (peer.name || peer.id) }
      } catch {}
    }
    return { status: 'failed', reason: '没有找到使用这个配对码的设备（或配对码已过期/不正确）。' }
  }

  function dropStalePeers() {
    trusted = trusted.filter(d => d && d.id && d.edPublicKey && d.xPublicKey)
  }

  async function start() {
    if (stopping) return
    httpServer = createServer((req, res) => {
      void (async () => {
        try {
          if (req.method === 'POST' && req.url === '/fabric/pair') return await handlePairSecure(req, res)
          if (req.method === 'POST' && req.url === '/fabric/rpc') return await handleRpc(req, res)
          if (req.method === 'GET' && req.url === '/fabric/info') return sendJson(res, 200, { protocol: FABRIC_PROTOCOL, device: publicIdentity(identity, httpPort), pairing: Boolean(pairing && Date.now() <= pairing.expiresAt) })
          sendJson(res, 404, { error: 'not found' })
        } catch (error) { try { sendJson(res, 500, { error: String(error?.message || error) }) } catch {} }
      })()
    })
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(portFromEnv(env.DSH_SESSION_MANAGER_FABRIC_PORT, DEFAULT_HTTP_PORT), '0.0.0.0', resolve)
    })
    httpPort = httpServer.address().port
    const discoveryPort = portFromEnv(env.DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT, DEFAULT_DISCOVERY_PORT)
    udpSocket = createSocket({ type: 'udp4', reuseAddr: true })
    try { udpSocket.setBroadcast(true) } catch {}
    await new Promise(resolve => {
      udpSocket.once('error', () => resolve())
      udpSocket.bind(discoveryPort, () => { udpPort = udpSocket.address().port; resolve() })
    })
    udpSocket.on('message', onUdpMessage)
    if (discoveryPort !== 0) {
      announceTimer = setInterval(() => { if (!stopping) broadcast({ v: 1, t: 'announce', deviceId: identity.deviceId, httpPort, ts: Date.now() }) }, 30000)
      announceTimer.unref?.()
      broadcast({ v: 1, t: 'announce', deviceId: identity.deviceId, httpPort, ts: Date.now() })
    }
  }

  async function stop() {
    stopping = true
    if (announceTimer) { clearInterval(announceTimer); announceTimer = null }
    if (udpSocket) { try { udpSocket.close() } catch {} udpSocket = null }
    if (httpServer) { await new Promise(resolve => { try { httpServer.close(() => resolve()) } catch { resolve() } }); httpServer = null }
  }

  function createPairingCode() {
    const code = String(randomInt(0, 1000000)).padStart(6, '0')
    pairing = { code, expiresAt: Date.now() + PAIRING_TTL_MS }
    return { code, expires_in_sec: Math.round(PAIRING_TTL_MS / 1000), expires_at: pairing.expiresAt }
  }

  function pairingInfo() {
    if (!pairing || Date.now() > pairing.expiresAt) { pairing = null; return null }
    return { expires_in_sec: Math.round((pairing.expiresAt - Date.now()) / 1000), expires_at: pairing.expiresAt }
  }

  async function unpair(ref) {
    const found = findTrusted(ref)
    if (!found.ok) return { status: 'failed', reason: found.reason }
    trusted = trusted.filter(d => d.id !== found.device.id)
    await persistSafe()
    return { status: 'completed', removed: found.device.id, name: found.device.name }
  }

  return {
    dir, identity, deviceId: identity.deviceId,
    get port() { return httpPort },
    publicIdentity: () => publicIdentity(identity, httpPort),
    listDevices: () => trusted.map(d => publicDevice(d)),
    pairingInfo, createPairingCode, pairWithCode, unpair, request,
    start, stop,
    _debug: { dir, get trusted() { return trusted } },
  }
}
