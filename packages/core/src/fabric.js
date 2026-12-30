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
import { promises as fs, createReadStream, createWriteStream } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { Transform, Readable, pipeline } from 'node:stream'
import { createServer, request as httpRequest } from 'node:http'
import { createSocket } from 'node:dgram'
import { hostname, networkInterfaces } from 'node:os'
import { createHash, createHmac, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomInt, randomUUID, sign as cryptoSign, timingSafeEqual, verify as cryptoVerify, constants as cryptoConstants } from 'node:crypto'
import { defaultLedgerPath } from './ledger.js'
import { atomicWrite } from './mailbox.js'

export const FABRIC_PROTOCOL = 'session-manager-fabric/1'
export const DEFAULT_HTTP_PORT = 45869
export const DEFAULT_DISCOVERY_PORT = 45870
const PAIRING_TTL_MS = 5 * 60 * 1000
const REPLAY_WINDOW_MS = 5 * 60 * 1000
const OFFER_WAIT_MS = 3000
const MAX_BODY = 1024 * 1024

export function fabricDir(env = process.env) {
  return join(dirname(defaultLedgerPath(env)), 'fabric')
}

/** The inbox folder created inside the target session's workspace. */
export const INBOX_DIR_NAME = 'session-manager-inbox'

export async function setFabricConfig(env, patch = {}) {
  const dir = fabricDir(env)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  let current = {}
  try { current = JSON.parse(await fs.readFile(join(dir, 'config.json'), 'utf8')) || {} } catch {}
  const next = { ...current, ...patch }
  if (next.httpPort === null || next.httpPort === undefined) delete next.httpPort
  await atomicWrite(join(dir, 'config.json'), next)
  return next
}

async function readFabricConfig(env) {
  try { return JSON.parse(await fs.readFile(join(fabricDir(env), 'config.json'), 'utf8')) || {} } catch { return {} }
}

function safeFilename(value) {
  let name = basename(String(value || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f]/g, '').trim()
  if (!name || name === '.' || name === '..') name = 'file'
  if (name.length > 200) { const dot = name.lastIndexOf('.'); const ext = dot > 0 && name.length - dot <= 21 ? name.slice(dot) : ''; name = name.slice(0, 200 - ext.length) + ext }
  return name
}

async function uniqueFilePath(dir, name) {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let i = 0; i < 1000; i += 1) {
    const candidate = i === 0 ? name : stem + ' (' + i + ')' + ext
    const full = join(dir, candidate)
    let exists = true
    try { await fs.stat(full) } catch (error) { if (error?.code === 'ENOENT') exists = false; else throw error }
    if (!exists) return { filename: candidate, path: full }
  }
  const fallback = stem + '-' + Date.now() + ext
  return { filename: fallback, path: join(dir, fallback) }
}

function fileSharedKey(identity, peer, transferId) {
  const secret = diffieHellman({
    privateKey: createPrivateKey(identity.x25519.privateKey),
    publicKey: createPublicKey(peer.xPublicKey),
  })
  const info = [identity.deviceId, peer.id].sort().join('|')
  return Buffer.from(hkdfSync('sha256', secret, Buffer.from(FABRIC_PROTOCOL + '|file|' + transferId), Buffer.from(info + '|file'), 32))
}

function headerOf(req, name) {
  const raw = req.headers?.[name]
  return Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '')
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

function ipv4ToInt(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const part of parts) {
    const v = Number(part)
    if (!Number.isInteger(v) || v < 0 || v > 255) return null
    n = (n * 256) + v
  }
  return n >>> 0
}

function intToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
}

// Broadcast is often blocked across Wi-Fi/AP isolation or by host firewalls.
// Sweep the local subnets with tiny unicast `discover` datagrams as a fallback;
// the responder only replies to the sender's ephemeral port (unicast), which
// is what actually works on the Windows test device.
export function localDiscoveryTargets(limit = 300) {
  const broadcasts = new Set()
  const hosts = new Set()
  const own = new Set()
  let interfaces = {}
  try { interfaces = networkInterfaces() } catch {}
  const ranges = []
  for (const list of Object.values(interfaces)) {
    for (const info of list || []) {
      if (!info || info.internal) continue
      if (info.family !== 'IPv4' && info.family !== 4) continue
      const ipNum = ipv4ToInt(info.address)
      const maskNum = ipv4ToInt(info.netmask)
      if (ipNum === null || maskNum === null) continue
      own.add(info.address)
      const network = (ipNum & maskNum) >>> 0
      const broadcast = (network | ((~maskNum) >>> 0)) >>> 0
      broadcasts.add(intToIpv4(broadcast))
      let hostCount = 0
      for (let m = (~maskNum) >>> 0; m > 0; m = (m >>> 1)) hostCount += m & 1
      const size = Math.pow(2, 32 - hostCount) - 2
      if (size <= 0) continue
      let start = network + 1
      let end = broadcast - 1
      if (size > limit) {
        // Large networks: only sweep the /24 around this address.
        const base = (ipNum & 0xffffff00) >>> 0
        start = base + 1
        end = base + 254
      }
      ranges.push([start, end])
    }
  }
  let added = 0
  for (const [start, end] of ranges) {
    for (let n = start; n <= end && added < limit; n += 1) {
      const ip = intToIpv4(n)
      if (own.has(ip) || hosts.has(ip)) continue
      hosts.add(ip)
      added += 1
    }
  }
  // Helps single-machine/two-process tests and loopback-only environments.
  hosts.add('127.0.0.1')
  return { broadcasts: [...broadcasts], hosts: [...hosts] }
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

export async function createFabric({ env = process.env, handlers = {}, httpPort: httpPortOpt } = {}) {
  const dir = fabricDir(env)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const identity = await loadOrCreateIdentity(dir, env)
  let trusted = await loadTrusted(dir)
  const replay = new Map()
  const pendingFiles = new Map()
  const cfg = await readFabricConfig(env)
  let chosenPort = null
  if (httpPortOpt !== undefined && httpPortOpt !== null) chosenPort = Number(httpPortOpt)
  else if (env.DSH_SESSION_MANAGER_FABRIC_PORT !== undefined && env.DSH_SESSION_MANAGER_FABRIC_PORT !== '') chosenPort = Number(env.DSH_SESSION_MANAGER_FABRIC_PORT)
  else if (Number.isInteger(cfg.httpPort) && cfg.httpPort > 0 && cfg.httpPort < 65536) chosenPort = cfg.httpPort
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
    // A file offer creates a one-time pending transfer; the bytes arrive on
    // POST /fabric/file with the transfer id (streamed, never in memory).
    if (!errorText && message.method === 'file_offer' && result && result.status === 'completed' && typeof result.dir === 'string') {
      const params = message.params || {}
      const size = Number(params.size)
      if (!Number.isFinite(size) || size < 0) { result = { status: 'failed', reason: '文件大小无效。' } }
      else {
        const now = Date.now()
        for (const [k, v] of pendingFiles) { if (v.expiresAt < now) pendingFiles.delete(k) }
        const transferId = 'tr-' + randomUUID()
        const filename = safeFilename(params.name || result.filename || 'file')
        pendingFiles.set(transferId, { dir: result.dir, filename, size, fromId: found.id, createdAt: now, expiresAt: now + 10 * 60 * 1000 })
        result = { ...result, transfer_id: transferId, filename }
      }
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
    const port = udpPort
    const send = host => { try { udpSocket.send(text, port, host) } catch {} }
    send('255.255.255.255')
    // Broadcast is often filtered; tell paired peers directly (unicast UDP
    // works even when the router blocks broadcast, e.g. Windows on this LAN).
    try { for (const b of localDiscoveryTargets().broadcasts) send(b) } catch {}
    for (const d of trusted) { if (d && d.host) send(d.host) }
  }

  function discover(timeoutMs = OFFER_WAIT_MS) {
    return new Promise(resolve => {
      const offers = new Map()
      const sock = createSocket({ type: 'udp4', reuseAddr: true })
      try { sock.setBroadcast(true) } catch {}
      let done = false
      let graceTimer = null
      let repeatTimer = null
      const finish = () => {
        if (done) return
        done = true
        if (graceTimer) clearTimeout(graceTimer)
        if (repeatTimer) clearTimeout(repeatTimer)
        try { sock.close() } catch {}
        resolve([...offers.values()])
      }
      sock.on('message', (buf, rinfo) => {
        let msg = null
        try { msg = JSON.parse(buf.toString('utf8')) } catch { return }
        if (!msg || msg.t !== 'offer' || msg.v !== 1 || typeof msg.deviceId !== 'string') return
        if (msg.deviceId === identity.deviceId) return
        const port = Number(msg.httpPort) || 0
        if (port <= 0) return
        const key = rinfo.address + ':' + port
        if (offers.has(key)) return
        offers.set(key, { host: rinfo.address, port, deviceId: msg.deviceId, name: msg.name || '' })
        // Give other devices a short moment to answer so multiple candidates are
        // all tried against the pairing code, then stop early (fast UX).
        if (!graceTimer) graceTimer = setTimeout(finish, 450)
      })
      sock.on('error', finish)
      sock.bind(0, () => {
        try { sock.setBroadcast(true) } catch {}
        const port = udpPort || DEFAULT_DISCOVERY_PORT
        const targets = localDiscoveryTargets()
        const sendAll = () => {
          if (done) return
          const msg = Buffer.from(JSON.stringify({ v: 1, t: 'discover', from: identity.deviceId, ts: Date.now() }))
          const send = host => { try { sock.send(msg, port, host, () => {}) } catch {} }
          send('255.255.255.255')
          for (const b of targets.broadcasts) send(b)
          for (const h of targets.hosts) send(h)
        }
        sendAll()
        // Some stacks drop the first broadcast while interfaces settle; repeat once.
        repeatTimer = setTimeout(sendAll, 700)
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

  async function handleFileUpload(req, res) {
    const url = new URL(req.url, 'http://localhost')
    const transferId = url.searchParams.get('transferId') || ''
    const fromId = headerOf(req, 'x-fabric-from')
    const ts = Number(headerOf(req, 'x-fabric-ts'))
    const sig = headerOf(req, 'x-fabric-sig')
    const peer = trusted.find(d => d.id === fromId)
    if (!peer) { sendJson(res, 403, { ok: false, error: '设备未配对。' }); return }
    if (!transferId || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) { sendJson(res, 403, { ok: false, error: '文件传输凭据无效或已过期。' }); return }
    let verified = false
    try { verified = cryptoVerify(null, Buffer.from(FABRIC_PROTOCOL + '|file|' + fromId + '|' + transferId + '|' + String(ts)), createPublicKey(peer.edPublicKey), Buffer.from(sig, 'base64')) } catch {}
    if (!verified) { sendJson(res, 403, { ok: false, error: '文件传输签名校验失败。' }); return }
    const pending = pendingFiles.get(transferId)
    if (!pending || pending.fromId !== fromId || pending.expiresAt < Date.now()) { sendJson(res, 404, { ok: false, error: '传输不存在或已过期。' }); return }
    pendingFiles.delete(transferId)
    peer.lastSeenAt = Date.now(); void persistSafe()
    try { req.setTimeout(0) } catch {}
    let target = null
    let tmpPath = ''
    try {
      await fs.mkdir(pending.dir, { recursive: true })
      target = await uniqueFilePath(pending.dir, pending.filename)
      tmpPath = join(pending.dir, '.' + target.filename + '.part-' + randomUUID())
      const iterator = req[Symbol.asyncIterator]()
      let head = Buffer.alloc(0)
      while (head.length < 12) {
        const part = await iterator.next()
        if (part.done) break
        head = Buffer.concat([head, part.value])
      }
      if (head.length < 12) { sendJson(res, 400, { ok: false, error: '文件流缺少 nonce。' }); try { await fs.unlink(tmpPath) } catch {}; return }
      const nonce = head.subarray(0, 12)
      const leftover = head.subarray(12)
      const key = fileSharedKey(identity, peer, transferId)
      const decipher = createDecipheriv('aes-256-gcm', key, nonce)
      decipher.setAAD(Buffer.from(FABRIC_PROTOCOL + '|file|' + fromId + '|' + identity.deviceId + '|' + transferId))
      const hash = createHash('sha256')
      let total = 0
      const tag = Buffer.alloc(0)
      const decryptTap = new Transform({
        transform(chunk, _enc, cb) {
          try {
            let buf = this._tag.length ? Buffer.concat([this._tag, chunk]) : chunk
            if (buf.length <= 16) { this._tag = buf; cb(); return }
            const body = buf.subarray(0, buf.length - 16)
            this._tag = buf.subarray(buf.length - 16)
            const out = this._dec.update(body)
            if (out.length) { hash.update(out); total += out.length; this.push(out) }
            cb()
          } catch (error) { cb(error) }
        },
        flush(cb) {
          try {
            this._dec.setAuthTag(this._tag)
            const out = this._dec.final()
            if (out.length) { hash.update(out); total += out.length; this.push(out) }
            cb()
          } catch (error) { cb(error) }
        },
      })
      decryptTap._dec = decipher
      decryptTap._tag = tag
      const source = Readable.from((async function* () {
        if (leftover.length) yield leftover
        for await (const chunk of iterator) yield chunk
      })())
      await new Promise((resolve, reject) => {
        pipeline(source, decryptTap, createWriteStream(tmpPath), error => error ? reject(error) : resolve())
      })
      if (pending.size > 0 && total !== pending.size) throw Object.assign(new Error('文件大小不符：期望 ' + pending.size + '，收到 ' + total), { code: 'FABRIC_SIZE' })
      await fs.rename(tmpPath, target.path)
      tmpPath = ''
      const digest = hash.digest('hex')
      sendJson(res, 200, { ok: true, path: target.path, filename: target.filename, dir: pending.dir, sha256: digest, size: total })
    } catch (error) {
      if (tmpPath) { try { await fs.unlink(tmpPath) } catch {} }
      sendJson(res, 400, { ok: false, error: '文件接收失败：' + String(error?.message || error) })
    }
  }

  async function start() {
    if (stopping) return
    httpServer = createServer((req, res) => {
      void (async () => {
        try {
          if (req.method === 'POST' && req.url === '/fabric/pair') return await handlePairSecure(req, res)
          if (req.method === 'POST' && req.url === '/fabric/rpc') return await handleRpc(req, res)
          if (req.method === 'POST' && String(req.url).startsWith('/fabric/file')) return await handleFileUpload(req, res)
          if (req.method === 'GET' && req.url === '/fabric/info') return sendJson(res, 200, { protocol: FABRIC_PROTOCOL, device: publicIdentity(identity, httpPort), pairing: Boolean(pairing && Date.now() <= pairing.expiresAt) })
          sendJson(res, 404, { error: 'not found' })
        } catch (error) { try { sendJson(res, 500, { error: String(error?.message || error) }) } catch {} }
      })()
    })
    await new Promise((resolve, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(Number.isInteger(chosenPort) && chosenPort >= 0 && chosenPort < 65536 ? chosenPort : DEFAULT_HTTP_PORT, '0.0.0.0', resolve)
    })
    httpServer.requestTimeout = 0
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
    pendingFiles.clear()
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

  // Stream a local file to a paired device: offer (target session -> inbox
  // dir) then POST the encrypted bytes. Never buffers the file; the read
  // stream is back-pressured through the cipher into the HTTP request.
  async function sendFile(ref, options = {}) {
    const found = findTrusted(ref)
    if (!found.ok) return { status: 'unreachable', reason: found.reason }
    const device = found.device
    if (!device.host || !device.port) return { status: 'unreachable', reason: '还不知道设备 ' + (device.name || device.id) + ' 的地址；请让它在局域网里广播一次（或重新配对）。' }
    const localPath = String(options.localPath || '')
    let st
    try { st = await fs.stat(localPath) } catch { return { status: 'failed', reason: '找不到要投递的文件：' + localPath } }
    if (!st.isFile()) return { status: 'failed', reason: '不是普通文件：' + localPath }
    const name = safeFilename(options.name || basename(localPath))
    const offer = await request(ref, 'file_offer', {
      name, size: st.size, to: options.to, workspace: options.workspace,
      sessionId: options.sessionId || '', title: options.title || '',
    })
    if (!offer || offer.status !== 'completed' || !offer.transfer_id) {
      return { ...(offer || { status: 'failed', reason: '对端没有接受文件投递。' }), to: offer?.to || options.to || '' }
    }
    const transferId = offer.transfer_id
    const ts = Date.now()
    let sig = ''
    try { sig = cryptoSign(null, Buffer.from(FABRIC_PROTOCOL + '|file|' + identity.deviceId + '|' + transferId + '|' + String(ts)), createPrivateKey(identity.ed25519.privateKey)).toString('base64') }
    catch (error) { return { status: 'failed', reason: '签名文件传输凭据失败：' + String(error?.message || error) } }
    const key = fileSharedKey(identity, device, transferId)
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(Buffer.from(FABRIC_PROTOCOL + '|file|' + identity.deviceId + '|' + device.id + '|' + transferId))
    const hash = createHash('sha256')
    const result = await new Promise(resolve => {
      let settled = false
      const done = value => { if (settled) return; settled = true; resolve(value) }
      const req = httpRequest({
        hostname: device.host, port: device.port,
        path: '/fabric/file?transferId=' + encodeURIComponent(transferId),
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(st.size + 12 + 16),
          'x-fabric-from': identity.deviceId,
          'x-fabric-ts': String(ts),
          'x-fabric-sig': sig,
        },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => {
          let json = null
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
          if (res.statusCode < 200 || res.statusCode >= 300 || !json?.ok) {
            done({ status: 'failed', reason: '对端未接受文件：' + (json?.error || ('HTTP ' + res.statusCode)) })
            return
          }
          const localHash = hash.digest('hex')
          if (json.sha256 && json.sha256 !== localHash) { done({ status: 'failed', reason: '文件校验失败：接收端 SHA-256 与本地不一致，文件可能损坏。' }); return }
          device.lastSeenAt = Date.now(); void persistSafe()
          done({ status: 'completed', filename: json.filename, path: json.path, dir: json.dir, size: json.size, sha256: localHash })
        })
        res.on('error', error => done({ status: 'failed', reason: '读取文件投递响应失败：' + String(error?.message || error) }))
      })
      req.setTimeout(30 * 60 * 1000, () => { req.destroy(Object.assign(new Error('文件传输超时。'), { code: 'FABRIC_FILE_TIMEOUT' })) })
      req.on('error', error => done({ status: error?.code === 'FABRIC_FILE_TIMEOUT' ? 'failed' : 'unreachable', reason: '文件传输失败：' + String(error?.message || error) }))
      req.write(nonce)
      const read = createReadStream(localPath, { highWaterMark: 1 << 20 })
      const taps = new Transform({
        transform(chunk, _enc, cb) { hash.update(chunk); cb(null, chunk) },
      })
      pipeline(read, taps, cipher, error => {
        if (error) { try { req.destroy(error) } catch {} done({ status: 'failed', reason: '读取本地文件失败：' + String(error?.message || error) }) }
      })
      cipher.on('end', () => {
        try { req.end(cipher.getAuthTag()) }
        catch (error) { try { req.destroy(error) } catch {} done({ status: 'failed', reason: '发送文件失败：' + String(error?.message || error) }) }
      })
      cipher.pipe(req, { end: false })
    })
    return { ...result, to: offer.target || options.to || '', device: publicDevice(device) }
  }
  return {
    dir, identity, deviceId: identity.deviceId,
    get port() { return httpPort },
    publicIdentity: () => publicIdentity(identity, httpPort),
    listDevices: () => trusted.map(d => publicDevice(d)),
    pairingInfo, createPairingCode, pairWithCode, unpair, request, sendFile,
    start, stop,
    _debug: { dir, get trusted() { return trusted } },
  }
}
