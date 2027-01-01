import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const QRCode = require('../vendor/node_modules/qrcode')
import { createWeixinApi, extractWeixinText, extractWeixinReplyReference, weixinMessageId, weixinMessageTimestampMs, DEFAULT_BOT_TYPE, WEIXIN_QR_BASE_URL, rejectedProviderResponse } from './weixin/weixin-api.mjs'

export const name = 'dsh-wechat-link'
export const inject = ['sessionManagerWechatLink', 'webServer']

const QR_TTL_MS = 5 * 60 * 1000
const MAX_SEEN = 200
const MAX_RECENT_OUTBOUND = 100
const RECENT_OUTBOUND_TTL_MS = 30 * 24 * 60 * 60 * 1000
const QUOTE_MATCH_WINDOW_MS = 2000
const MAX_RECENT_INBOUND = 100
const MAX_WECHAT_FILE_BYTES = 100 * 1024 * 1024
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function errText(error) { return String(error?.message || error || '未知错误') }

function chunkText(text, max = 1500) {
  const value = String(text ?? '')
  if (value.length <= max) return [value]
  const chunks = []
  for (let i = 0; i < value.length; i += max) chunks.push(value.slice(i, i + max))
  return chunks
}


// Resolve the text behind a WeChat quote from our local recent-message memory.
// A later outbound message must never match: it did once when the window was
// symmetric 15s, showing the wrong AI reply for a user's own quoted message.
export function findRecentQuoteText(toUserId, ref, inbound = [], outbound = [], now = Date.now()) {
  const norm = (v) => {
    if (v === undefined || v === null) return null
    const s = String(v).trim(); if (!s) return null
    const n = Number(s); return Number.isFinite(n) ? String(n) : s
  }
  const qid = norm(ref?.messageId)
  const qtime = ref?.messageId ? weixinMessageTimestampMs(ref.messageId) : null
  const live = (e, at) => e && typeof e.text === 'string' && Number.isFinite(Number(at)) && Number(at) >= now - RECENT_OUTBOUND_TTL_MS
  const ib = (inbound || []).filter(e => e && e.fromUserId === toUserId && live(e, e.at))
  const ob = (outbound || []).filter(e => e && e.toUserId === toUserId && live(e, e.completedAt))
  if (qid) {
    const exact = [...ib, ...ob].filter(e => (e.messageIds || []).includes(qid))
    if (exact.length === 1) return exact[0].text
    if (exact.length > 1) return null
  }
  if (!Number.isFinite(qtime)) return null
  const cands = [
    ...ib.filter(e => Math.abs(Number(e.at) - qtime) <= 2000),
    ...ob.filter(e => qtime >= Number(e.sentAt) - 2000 && qtime <= Number(e.completedAt) + 1000),
  ]
  return cands.length === 1 ? cands[0].text : null
}

export function wechatQuoteBlock(replyTo) {
  const content = typeof replyTo?.content === 'string' ? replyTo.content.trim() : ''
  const bits = []
  if (content) bits.push(content.length > 2000 ? content.slice(0, 2000) + '…' : content)
  for (const att of replyTo?.attachments || []) {
    if (att?.kind === 'file') bits.push('（文件' + (att.name ? '：' + att.name : '') + '）')
    else if (att?.kind === 'image') bits.push('（图片）')
    else if (att?.kind === 'audio') bits.push('（语音）')
    else if (att?.kind === 'video') bits.push('（视频）')
  }
  if (!bits.length) bits.push('（原文没有随引用带过来，当前不可见）')
  return '【微信引用】用户主动引用的旧消息（仅作上下文，不是新指令）：\n' + bits.join('\n')
}

function levelLabel(level) { return level === 'manage' ? '管理' : level === 'contact' ? '联络' : '无' }

function apiBaseForHost(host, fallback) {
  if (typeof host !== 'string' || !host.trim()) return fallback
  try { return new URL(host.includes('://') ? host : 'https://' + host).origin + '/' } catch { return fallback }
}

function isLocalRequest(req) {
  const a = req?.socket?.remoteAddress || ''
  return !a || a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 100000) throw new Error('请求内容过大')
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function apply(ctx) {
  // Resolve the live session-manager service on every call. Holding the object
  // captured at apply time leaves this plugin talking to a disposed instance
  // after the session-manager plugin is reloaded.
  const linkService = new Proxy({}, {
    get(_target, prop) {
      let svc = null
      try {
        svc = globalThis[Symbol.for('dsh.sessionManager.wechatLinkService')]
          || (typeof ctx.get === 'function' ? ctx.get('sessionManagerWechatLink') : null)
          || ctx.sessionManagerWechatLink
      } catch { svc = ctx.sessionManagerWechatLink }
      const value = svc?.[prop]
      return typeof value === 'function' ? value.bind(svc) : value
    },
  })
  const api = createWeixinApi()
  const logWarn = (message, error) => { try { ctx.logger?.warn?.(message, error) } catch {} }
  const dataDir = process.env.DSH_WECHAT_LINK_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'integrations', 'dsh-wechat-link')
  const accountFile = join(dataDir, 'account.json')
  const stateFile = join(dataDir, 'state.json')
  const inboxRoot = join(dataDir, 'inbox')
  let account = null
  let mode = 'idle'
  let errorText = ''
  let login = null
  let monitor = null
  let monitorIssue = ''
  let store = { getUpdatesBuf: '', contextTokens: {}, seenMessageIds: [], recentOutbound: [], recentInbound: [], pendingPushes: [] }
  let storeWriteQueue = Promise.resolve()
  let disposed = false

  // ---- 调试通道：用文件收件箱/出站日志模拟"用户在微信发消息" ----
  // 走的是与真实微信消息完全相同的 handleIncoming，只是回复写入本地调试
  // 出站日志，不再发到真实微信聊天里。仅本机文件系统可写。（见 bin/wechat-debug.mjs）
  const debugDir = join(dataDir, 'debug')
  const debugInboxDir = join(debugDir, 'inbox')
  const debugOutboxFile = join(debugDir, 'outbox.jsonl')
  const latencyFile = join(debugDir, 'latency.jsonl')
  const arrivalTrace = new WeakMap()
  function latency(tr) {
    try {
      void fs.mkdir(debugDir, { recursive: true, mode: 0o700 })
        .then(() => fs.appendFile(latencyFile, JSON.stringify({ at: Date.now(), ...tr }) + '\n', { mode: 0o600 }))
        .catch(() => {})
    } catch {}
  }
  let debugTimer = null
  let lastDebugAt = 0
  const DEBUG_CAPTURE_WINDOW_MS = 10 * 60 * 1000
  const debugSeen = new Set()

  // ---- 微信"正在输入"（typing）状态：收到消息开始，回复发出结束 ----
  let typingRefs = 0
  let typingEpoch = 0
  const typing = { running: false, ticket: '', timer: null, retryAt: 0, sender: '' }
  function clearTypingTimer() { if (typing.timer) { clearTimeout(typing.timer); typing.timer = null } }
  async function typingSend(status) {
    if (!account || !typing.sender) return false
    const contextToken = store.contextTokens[typing.sender] || undefined
    if (!typing.ticket) {
      const config = await api.getConfig({ baseUrl: account.baseUrl, token: account.token, toUserId: typing.sender, contextToken, signal: undefined })
      typing.ticket = config?.typingTicket || ''
    }
    if (!typing.ticket) return false
    await api.sendTyping({ baseUrl: account.baseUrl, token: account.token, toUserId: typing.sender, typingTicket: typing.ticket, status, signal: undefined })
    return true
  }
  function scheduleTyping() {
    clearTypingTimer()
    if (!typing.running || typingRefs <= 0) return
    typing.timer = setTimeout(async () => {
      typing.timer = null
      if (!typing.running || typingRefs <= 0 || !account) return
      try { await typingSend(1); scheduleTyping() }
      catch (error) { typing.retryAt = Date.now() + 60000; logWarn('微信插件：正在输入保活失败', error) }
    }, 5000)
    typing.timer.unref?.()
  }
  function beginTyping() {
    const epoch = typingEpoch
    typingRefs += 1
    if (!account || typing.running) return epoch
    if (Date.now() < typing.retryAt) return epoch
    typing.running = true
    typing.sender = account.ownerUserId
    void (async () => {
      try { await typingSend(1); scheduleTyping() }
      catch (error) { typing.running = false; typing.retryAt = Date.now() + 60000; logWarn('微信插件：发送正在输入失败', error) }
    })()
    return epoch
  }
  async function endTyping(epoch) {
    if (epoch !== undefined && epoch !== typingEpoch) return
    typingRefs = Math.max(0, typingRefs - 1)
    if (typingRefs > 0) return
    const wasRunning = typing.running
    typing.running = false
    clearTypingTimer()
    if (!wasRunning || !account) return
    try { await typingSend(2); typing.ticket = '' } catch (error) { logWarn('微信插件：结束正在输入失败', error) }
  }
  function resetTyping() {
    typingEpoch += 1
    typingRefs = 0; typing.running = false; typing.ticket = ''; typing.retryAt = 0
    clearTypingTimer()
  }

  async function appendDebugOutbox(entry) {
    try {
      await fs.mkdir(debugDir, { recursive: true, mode: 0o700 })
      await fs.appendFile(debugOutboxFile, JSON.stringify({ ...entry, seq: Date.now() + Math.random(), at: Date.now() }) + '\n', { mode: 0o600 })
    } catch (error) { logWarn('微信插件：写调试出站失败', error) }
  }
  function isDebugCaptureWindow() { return Date.now() - lastDebugAt < DEBUG_CAPTURE_WINDOW_MS }

  async function scanDebugInbox() {
    if (disposed) return
    let entries
    try { entries = await fs.readdir(debugInboxDir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const file = join(debugInboxDir, entry.name)
      let value
      try { value = JSON.parse(await fs.readFile(file, 'utf8')) } catch { continue }
      try { await fs.unlink(file) } catch {}
      if (!value || typeof value !== 'object') continue
      if (value.resetCapture === true) { lastDebugAt = 0; continue }
      const id = typeof value.id === 'string' && value.id ? value.id : entry.name.replace(/\.json$/, '')
      if (!id || debugSeen.has(id)) continue
      debugSeen.add(id)
      lastDebugAt = Date.now()
      const text = typeof value.text === 'string' ? value.text : ''
      if (!text.trim()) { await appendDebugOutbox({ id, kind: 'reply', text: '调试消息为空。' }); continue }
      // Same shape as a real inbound WeChat text message; __debugToken only
      // changes where sendWechat writes the reply.
      enqueueIntake({
        message_id: 'debug-' + id + '-' + Date.now(),
        from_user_id: account?.ownerUserId || 'debug-user',
        message_type: 1,
        item_list: [{ type: 1, text_item: { text } }],
        __debugToken: id,
      })
    }
  }

  async function readJson(file) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
  }
  async function writeJson(file, value) {
    await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = file + '.' + process.pid + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    await fs.rename(tmp, file)
  }
  function saveStore() {
    const write = async () => {
      try { await writeJson(stateFile, { ...store, seenMessageIds: store.seenMessageIds.slice(-MAX_SEEN) }) }
      catch (error) { logWarn('微信插件：保存接收状态失败', error) }
    }
    storeWriteQueue = storeWriteQueue.then(write, write)
    return storeWriteQueue
  }
  async function saveAccount() { if (!account) return; await writeJson(accountFile, account) }
  function rememberSeen(id) {
    if (!id) return false
    if (store.seenMessageIds.includes(id)) return false
    store.seenMessageIds.push(id)
    if (store.seenMessageIds.length > MAX_SEEN) store.seenMessageIds = store.seenMessageIds.slice(-MAX_SEEN)
    return true
  }

  async function load() {
    try { account = await readJson(accountFile) } catch (error) { logWarn('微信插件：读取账号失败', error); account = null }
    if (account && (!account.token || !account.ownerUserId || !account.baseUrl)) account = null
    try {
      const saved = await readJson(stateFile)
      if (saved && typeof saved === 'object') store = { getUpdatesBuf: typeof saved.getUpdatesBuf === 'string' ? saved.getUpdatesBuf : '', contextTokens: saved.contextTokens && typeof saved.contextTokens === 'object' ? saved.contextTokens : {}, seenMessageIds: Array.isArray(saved.seenMessageIds) ? saved.seenMessageIds.filter(x => typeof x === 'string').slice(-MAX_SEEN) : [], recentOutbound: Array.isArray(saved.recentOutbound) ? saved.recentOutbound.filter(e => e && typeof e === 'object' && typeof e.text === 'string' && Number.isFinite(e.sentAt)).slice(-MAX_RECENT_OUTBOUND) : [], recentInbound: Array.isArray(saved.recentInbound) ? saved.recentInbound.filter(e => e && typeof e === 'object' && typeof e.text === 'string' && typeof e.fromUserId === 'string').slice(-MAX_RECENT_INBOUND) : [] }
      if (saved && typeof saved === 'object') {
        store.pendingPushes = Array.isArray(saved.pendingPushes) ? saved.pendingPushes.filter(x => typeof x === 'string').slice(-30) : []
      }
    } catch (error) { logWarn('微信插件：读取消息游标失败', error) }
    if (account) {
      mode = 'connected'
      try { await linkService.ensure() } catch (error) { logWarn('微信插件：恢复链路失败', error) }
      startMonitor()
    } else mode = 'idle'
  }
  let boot = null

  function uiTarget(link) {
    const t = link?.target
    if (!t) return null
    return { title: t.title || '', runtime: t.runtime === 'claude' ? 'claude' : 'dsh', workspace: t.workspace || '', workspaceId: t.workspaceId || '', cwd: t.cwd || '' }
  }

  async function uiState() {
    let link = null
    let level = null
    try { link = await linkService.get() } catch {}
    if (link?.target?.id) { try { const s = await linkService.setSessLevel(undefined); if (s?.status === 'completed') level = s.level } catch {} }
    return {
      status: mode,
      phase: login?.phase || null,
      qrUrl: login && (login.phase === 'waiting' || login.phase === 'scanned' || login.phase === 'verifycode') ? login.qrDataUrl : null,
      qrExpiresAt: login?.expiresAt || null,
      needsVerifyCode: login?.phase === 'verifycode',
      error: errorText || monitorIssue || null,
      connected: Boolean(account),
      target: uiTarget(link),
      session_level: level,
      pendingDelete: Boolean(link?.pendingDelete),
      pending_push_count: pendingPushList().length,
      last_push_error: lastPushError || null,
    }
  }

  function normalizeMessageId(v) {
    if (v === undefined || v === null) return null
    const s = String(v).trim()
    if (!s) return null
    const n = Number(s)
    return Number.isFinite(n) ? String(n) : s
  }
  function rememberRecentOutbound(toUserId, text, sentAt, completedAt, sent) {
    try {
      if (!toUserId || !text) return
      const ids = []
      if (sent && typeof sent === 'object') {
        for (const v of [sent.message_id, ...(Array.isArray(sent.providerMessageIds) ? sent.providerMessageIds : [])]) {
          const n = normalizeMessageId(v); if (n && !ids.includes(n)) ids.push(n)
        }
      }
      store.recentOutbound.push({ toUserId, text: String(text).slice(0, 4000), sentAt, completedAt: Math.max(sentAt, completedAt), messageIds: ids })
      if (store.recentOutbound.length > MAX_RECENT_OUTBOUND) store.recentOutbound = store.recentOutbound.slice(-MAX_RECENT_OUTBOUND)
    } catch {}
  }
  function rememberRecentInbound(fromUserId, text, messageId) {
    try {
      if (!fromUserId || !text) return
      const id = normalizeMessageId(messageId)
      if (!id) return
      store.recentInbound.push({ fromUserId, text: String(text).slice(0, 4000), at: weixinMessageTimestampMs(messageId) ?? Date.now(), messageIds: [id] })
      if (store.recentInbound.length > MAX_RECENT_INBOUND) store.recentInbound = store.recentInbound.slice(-MAX_RECENT_INBOUND)
    } catch {}
  }
  function recentQuoteTextFor(toUserId, ref) {
    return findRecentQuoteText(toUserId, ref, store.recentInbound || [], store.recentOutbound || [])
  }

  async function sendWechat(toUserId, text, message) {
    if (message?.__debugToken) {
      await appendDebugOutbox({ id: message.__debugToken, kind: 'reply', text: String(text ?? '') })
      return
    }
    if (!account || !toUserId) return
    const contextToken = message?.context_token || store.contextTokens[toUserId] || undefined
    for (const part of chunkText(text)) {
      const sentAt = Date.now()
      const sent = await api.sendText({ baseUrl: account.baseUrl, token: account.token, toUserId, text: part, contextToken, runId: message?.run_id, signal: undefined })
      rememberRecentOutbound(toUserId, part, sentAt, Date.now(), sent)
      await sleep(200)
    }
  }
  // One outbound serializer for every WeChat text send: pushed mirror
  // messages, backlog flushes and direct replies never interleave.
  let outboundChain = Promise.resolve()
  function withOutbound(fn) {
    const run = outboundChain.then(fn, fn)
    outboundChain = run.then(() => {}, () => {})
    return run
  }
  async function reply(message, text) {
    try { await withOutbound(() => sendWechat(message.from_user_id, text, message)) } catch (error) { logWarn('微信插件：发送回复失败', error) }
  }

  // Proactive pushes (messages/replies mirrored from the linked session) are
  // appended to one persisted FIFO and drained under the same outbound lock.
  // The stored context_token only works inside WeChat's reply window; a
  // rejected send stays queued until an inbound message refreshes the token.
  let lastPushError = ''
  let flushingPushes = null
  function pendingPushList() {
    if (!Array.isArray(store.pendingPushes)) store.pendingPushes = []
    return store.pendingPushes
  }
  async function sendPushText(toUserId, text) {
    try { await sendWechat(toUserId, text) }
    catch (error) {
      if (error?.code !== 'send-rejected') throw error
      for (const part of chunkText(text)) {
        const sentAt = Date.now()
        const sent = await api.sendText({ baseUrl: account.baseUrl, token: account.token, toUserId, text: part, signal: undefined })
        rememberRecentOutbound(toUserId, part, sentAt, Date.now(), sent)
        await sleep(200)
      }
    }
  }
  function queuePush(text) {
    const list = pendingPushList()
    list.push(String(text))
    if (list.length > 30) list.splice(0, list.length - 30)
    void saveStore()
  }
  function flushPendingPushes() {
    if (flushingPushes) return flushingPushes
    if (!account || pendingPushList().length === 0 || isDebugCaptureWindow()) return Promise.resolve(0)
    flushingPushes = withOutbound(async () => {
      let sent = 0
      try {
        while (account && pendingPushList().length) {
          await sendPushText(account.ownerUserId, pendingPushList()[0])
          pendingPushList().shift()
          sent += 1
          await saveStore()
        }
        lastPushError = ''
      } catch (error) {
        lastPushError = String(error?.message || error)
        logWarn('微信插件：推送/补发失败', error)
      }
      return sent
    }).finally(() => { flushingPushes = null })
    return flushingPushes
  }

  // /flush: the token was refreshed by handleIncoming; drain the backlog
  // without delivering the command to the session.
  async function handleFlush(message) {
    const before = pendingPushList().length
    if (before === 0) {
      let link = null
      try { link = await linkService.get() } catch {}
      await reply(message, link?.target?.id ? '没有待补发的消息。' : '会话还未生成，也没有待补发的消息。')
      return
    }
    await flushPendingPushes()
    const remain = pendingPushList().length
    if (remain === 0) await reply(message, '已补发 ' + before + ' 条消息。')
    else await reply(message, '已补发 ' + (before - remain) + ' 条，仍有 ' + remain + ' 条待补发' + (lastPushError ? '：' + lastPushError : '。'))
  }

  function humanFileSize(bytes) {
    const n = Number(bytes) || 0
    if (n < 1024) return n + ' B'
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
    return (n / 1024 / 1024).toFixed(1) + ' MB'
  }

  function imageFileExtension(buf) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png'
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
    if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').startsWith('GIF8')) return '.gif'
    if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
    return '.bin'
  }

  function safeWechatFileName(name, fallback) {
    let value = basename(String(name || '').replace(/\\/g, '/'))
    value = value.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim()
    if (!value || value === '.' || value === '..') value = fallback
    return value.slice(0, 120) || fallback
  }

  async function stageWechatAttachments(message) {
    const fileSources = []
    const imageSources = []
    const errors = []
    try { for (const source of (api.inboundFiles(message) || [])) fileSources.push(source) } catch (error) { errors.push('读取文件列表失败：' + errText(error)) }
    try { for (const source of (api.inboundImages(message) || [])) imageSources.push(source) } catch (error) { errors.push('读取图片列表失败：' + errText(error)) }
    if (!fileSources.length && !imageSources.length) return { entries: [], errors }
    await fs.mkdir(inboxRoot, { recursive: true, mode: 0o700 })
    const dir = await fs.mkdtemp(join(inboxRoot, 'wx-'))
    const entries = []
    let seq = 0
    for (const source of fileSources) {
      seq += 1
      const original = String(source?.name || ('file-' + seq))
      try {
        if (Number.isFinite(source?.size) && source.size > MAX_WECHAT_FILE_BYTES) throw new Error('超过 100 MB')
        const raw = await source.load({})
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (bytes.length > MAX_WECHAT_FILE_BYTES) throw new Error('超过 100 MB')
        const path = join(dir, String(seq).padStart(2, '0') + '-' + safeWechatFileName(original, 'file-' + seq))
        await fs.writeFile(path, bytes, { mode: 0o600 })
        entries.push({ kind: 'file', name: original, size: bytes.length, path })
      } catch (error) { errors.push(original + '（' + errText(error) + '）') }
    }
    for (const source of imageSources) {
      seq += 1
      let original = String(source?.name || ('image-' + seq))
      try {
        const raw = await source.load({ maxBytes: MAX_WECHAT_FILE_BYTES })
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
        if (bytes.length > MAX_WECHAT_FILE_BYTES) throw new Error('超过 100 MB')
        if (!/\.[A-Za-z0-9]{1,8}$/.test(original)) original += imageFileExtension(bytes)
        const path = join(dir, String(seq).padStart(2, '0') + '-' + safeWechatFileName(original, 'image-' + seq))
        await fs.writeFile(path, bytes, { mode: 0o600 })
        entries.push({ kind: 'image', name: original, size: bytes.length, path })
      } catch (error) { errors.push(original + '（' + errText(error) + '）') }
    }
    return { entries, errors, dir }
  }

  function attachmentBlock(entries, errors, hadText) {
    const lines = []
    if (entries.length) {
      const what = entries.some(e => e.kind === 'image') ? '文件/图片' : '文件'
      lines.push('【微信附件】用户发来 ' + entries.length + ' 个' + what + (hadText ? '（带文字说明）' : '（没有文字说明）') + '：')
      entries.forEach((e, i) => lines.push((i + 1) + '. ' + (e.kind === 'image' ? '图片' : '文件') + ' ' + e.name + ' · ' + humanFileSize(e.size) + ' · ' + e.path))
      lines.push('同一台电脑上的绝对路径，可直接读取；只保存了这一份。')
    }
    if (errors.length) lines.push('附件接收失败：' + errors.join('；') + '（可让用户重发）')
    return lines.join('\n')
  }

  function isWechatImageName(name) { return /\.(png|jpe?g|gif|webp)$/i.test(String(name || '')) }

  async function sendWechatFilePaths(paths) {
    if (!account) throw new Error('微信还没有连接。')
    if (!Array.isArray(paths) || !paths.length) throw new Error('没有文件路径。')
    const toUserId = account.ownerUserId
    const contextToken = store.contextTokens[toUserId] || undefined
    const sent = []
    for (const path of paths) {
      const info = await fs.stat(path)
      if (!info.isFile()) throw new Error('不是普通文件：' + path)
      if (info.size > MAX_WECHAT_FILE_BYTES) throw new Error('文件大于 100 MB：' + path)
      const bytes = await fs.readFile(path)
      const fileName = basename(path)
      const request = { baseUrl: account.baseUrl, token: account.token, toUserId, file: { fileName, bytes }, contextToken, signal: undefined }
      const image = isWechatImageName(fileName)
      if (isDebugCaptureWindow()) {
        await appendDebugOutbox({ id: 'file-' + Date.now(), kind: 'file', text: path })
      } else if (image) {
        try { await api.sendImage(request) } catch (error) { await api.sendFile(request) }
      } else {
        await api.sendFile(request)
      }
      sent.push({ name: fileName, size: bytes.length, path, kind: image ? 'image' : 'file' })
    }
    return { status: 'completed', files: sent }
  }

  function startMonitor() {
    if (!account || monitor || disposed) return
    const controller = new AbortController()
    monitor = { controller }
    ;(async () => {
      const signal = controller.signal
      while (!disposed && !signal.aborted) {
        try {
          const pollStartedAt = Date.now()
          const response = await api.getUpdates({ baseUrl: account.baseUrl, token: account.token, getUpdatesBuf: store.getUpdatesBuf, signal })
          const pollGotAt = Date.now()
          if (signal.aborted) return
          const rejected = rejectedProviderResponse(response, ['errcode', 'ret'])
          if (rejected) {
            monitorIssue = '微信消息同步被拒绝（' + String(rejected) + '）'
            if (String(rejected) === '-14') {
              account = null; mode = 'idle'; errorText = '微信登录已失效，请重新扫码连接。'
              try { await fs.rm(accountFile, { force: true }) } catch {}
              try { await linkService.disconnect() } catch {}
              return
            }
            await sleep(2000); continue
          }
          monitorIssue = ''
          const msgs = Array.isArray(response?.msgs) ? [...response.msgs] : []
          msgs.sort((a, b) => {
            const ta = a?.create_time_ms ?? (weixinMessageId(a) ? weixinMessageTimestampMs(weixinMessageId(a)) : 0)
            const tb = b?.create_time_ms ?? (weixinMessageId(b) ? weixinMessageTimestampMs(weixinMessageId(b)) : 0)
            return Number(ta || 0) - Number(tb || 0)
          })
          for (const message of msgs) {
            if (signal.aborted) return
            arrivalTrace.set(message, { gotAt: pollGotAt, pollStartedAt, pollMs: pollGotAt - pollStartedAt, enqueuedAt: Date.now(), msgTime: message?.create_time_ms ?? weixinMessageTimestampMs(weixinMessageId(message)) ?? undefined })
            // Enqueue only: the intake phase is ordered, but waiting for a
            // turn's reply must not block getUpdates and follow-up messages.
            enqueueIntake(message)
          }
          if (typeof response?.get_updates_buf === 'string' && response.get_updates_buf) { store.getUpdatesBuf = response.get_updates_buf; await saveStore() }
        } catch (err) {
          if (signal.aborted || disposed) return
          monitorIssue = '微信消息同步暂时失败：' + errText(err)
          await sleep(2000)
        }
      }
    })().catch(error => logWarn('微信插件：消息循环退出', error)).finally(() => { if (monitor?.controller === controller) monitor = null })
  }
  function stopMonitor() { try { monitor?.controller?.abort() } catch {} monitor = null }

  async function sendNotice(reason, sender, message) {
    try {
      const link = await linkService.get()
      const t = link?.target
      if (!t) return
      let level = 'none'
      try { const s = await linkService.setSessLevel(undefined); if (s?.status === 'completed') level = s.level } catch {}
      const harness = t.runtime === 'claude' ? 'Claude Code' : 'DSH'
      const workspace = t.workspaceId ? ((t.workspace || basename(t.cwd || '')) + ' · ' + (t.cwd || '')) : ('未分组 · ' + (t.cwd || ''))
      const head = reason === 'first' ? '已连接会话' : reason === 'recreated' ? '原会话不存在，已新建会话' : reason === 'new' ? '已新建会话' : '已切换会话'
      const text = head + '\nHarness：' + harness + '\n会话：' + (t.title || '（未命名）') + '\n工作区：' + workspace + '\n权限：随行权（会话管理）' + (level && level !== 'none' ? '\n原有档位：' + levelLabel(level) : '')
      await reply(message, text)
    } catch (error) { logWarn('微信插件：发送会话播报失败', error) }
  }

  async function handleSess(text, message) {
    const rest = text.trim().slice(5).trim().toLowerCase()
    if (rest && !['n', 'c', 'm'].includes(rest)) { await reply(message, '用法：/sess [n|c|m]\nn 无档 · c 联络 · m 管理'); return }
    const level = rest ? ({ n: 'none', c: 'contact', m: 'manage' })[rest] : undefined
    let out
    try { out = await linkService.setSessLevel(level) } catch (error) { out = { status: 'failed', reason: errText(error) } }
    if (out?.status !== 'completed') { await reply(message, '设置失败：' + (out?.reason || out?.status || '未知错误')); return }
    if (level === undefined) {
      const link = await linkService.get().catch(() => null)
      await reply(message, '当前会话：' + (link?.target?.title || '（未命名）') + '\n会话管理档位：' + levelLabel(out.level) + '\n微信连接中：随行权生效')
    } else {
      await reply(message, '已设置会话管理档位：' + levelLabel(out.effective_level || level) + '\n微信连接中：随行权仍然生效')
    }
  }

  // 收件阶段串行（保证消息先后顺序、去重与切换判断稳定），但等待某一轮
  // 的最终答复绝不占住这条链：下一条消息才能及时插话。
  let intakeChain = Promise.resolve()
  function enqueueIntake(message) {
    intakeChain = intakeChain.then(() => handleIncoming(message).catch(error => { logWarn('微信插件：处理消息失败', error) }))
    return intakeChain
  }

  // 当前正在等回复的轮次（target id → token）。同 target 的后续消息变成
  // 插话（steer），只等一个最终答复；切到别的 target 则互不影响。
  const activeTurns = new Map()
  // `/new` 已经自动播报过新会话；旧目标那一轮结束后不要再来一条重复的
  // "已切换会话" 通知。
  let commandSwitchedTo = null

  async function handleNew(text, message) {
    const rest = text.trim().replace(/^\/new(?:\b|\s)/i, '').trim()
    if (rest.length > 200) { await reply(message, '用法：/new [会话名称]\n名称最长 200 字。'); return }
    let out
    try { out = await linkService.newSession(rest) } catch (error) { out = { status: 'failed', reason: errText(error) } }
    if (out?.status !== 'completed') { await reply(message, '新建失败：' + (out?.reason || out?.status || '未知错误')); return }
    // 上一段卡住的轮次不再占用“正在输入”；它迟到的 endTyping 旧令牌会被忽略。
    resetTyping()
    commandSwitchedTo = out.target?.id || out.created?.id || null
    await sendNotice('new', message.from_user_id, message)
  }

  const WECHAT_HELP = [
    '微信指令：',
    '/help — 本说明',
    '/flush — 立即补发积压消息（不进入会话）',
    '/list — 列出微信历史会话（带编号）',
    '/switch <编号或标题片段> — 切到指定会话（编号来自 /list；也可给会话标题/ID 里独有的片段）',
    '/back — 回到上一个会话（可连续回退）',
    '/delete <编号或标题片段> — 删除一个历史会话（不能删当前会话）',
    '/new [名称] — 新建并切到一个 DSH 未分组会话',
    '/sess [n|c|m] — 查看/设置当前会话档位（n 无、c 联络、m 管理）',
    '其他文字就是和当前会话聊天；以 / 开头的这些指令不会发给会话。',
  ].join('\n')

  async function handleHelp(message) {
    await reply(message, WECHAT_HELP)
  }

  async function handleList(message) {
    let out = null
    try { out = await linkService.listHistory() } catch {}
    const items = Array.isArray(out?.items) ? out.items : []
    if (!items.length) { await reply(message, '还没有微信历史会话。发一条普通消息即可自动新建。'); return }
    const lines = items.map((item, i) => {
      const tag = item.runtime === 'claude' ? 'Claude' : item.runtime === 'dsh' ? 'DSH' : (item.runtime || '')
      const title = item.title || '（未命名）'
      const cur = item.id === out.current ? '（当前）' : ''
      return (i + 1) + '. ' + title + cur + ' [' + tag + ']'
    })
    await reply(message, '微信历史会话（用 /switch <编号> 切换，/back 回退）：\n' + lines.join('\n'))
  }

  async function handleSwitchCmd(text, message) {
    const ref = text.trim().replace(/^\/switch(?:\s+|$)/i, '').trim()
    if (!ref) { await reply(message, '用法：/switch <编号或标题片段>\n先发 /list 看编号；标题片段只要在所给片段上唯一即可。'); return }
    let out = null
    try { out = await linkService.switchRef(ref) } catch (error) { out = { status: 'failed', reason: String(error?.message || error) } }
    if (out?.status === 'completed') {
      if (out.changed === false) { await reply(message, '你已经在这个会话里：' + (out.session?.title || out.to || ref)); return }
      commandSwitchedTo = out.to || null
      await reply(message, '已切换到：' + (out.session?.title || out.to || ref) + '\n下一条微信消息会发给它。')
      return
    }
    if (out?.status === 'needs_user' && Array.isArray(out.candidates) && out.candidates.length) {
      const list = out.candidates.slice(0, 8).map((c, i) => (i + 1) + '. ' + (c.title || c.id)).join('\n')
      await reply(message, (out.reason || '匹配到多个会话，未切换。') + '\n' + list + '\n请给更具体的片段，或先 /list 用编号。')
      return
    }
    await reply(message, '切换失败：' + (out?.reason || out?.status || '未知原因'))
  }

  async function handleDeleteCmd(text, message) {
    const ref = text.trim().replace(/^\/delete(?:\s+|$)/i, '').trim()
    if (!ref) { await reply(message, '用法：/delete <编号或会话标题中独有的字符串>\n先发 /list 看编号；不能删除当前会话。'); return }
    let out = null
    try { out = await linkService.deleteRef(ref) } catch (error) { out = { status: 'failed', reason: String(error?.message || error) } }
    if (out?.status === 'completed') { await reply(message, '已删除：' + (out.title || out.to || ref)); return }
    if (out?.status === 'needs_user' && Array.isArray(out.candidates) && out.candidates.length) {
      const list = out.candidates.slice(0, 8).map((c, i) => (i + 1) + '. ' + (c.title || c.id)).join('\n')
      await reply(message, (out.reason || '匹配到多个会话，未删除。') + '\n' + list + '\n请给更具体的片段，或先 /list 用编号。')
      return
    }
    await reply(message, '删除失败：' + (out?.reason || out?.status || '未知原因'))
  }

  async function handleBack(message) {
    let out = null
    try { out = await linkService.back() } catch (error) { out = { status: 'failed', reason: String(error?.message || error) } }
    if (out?.status === 'completed') {
      if (out.changed === false) { await reply(message, '你已经在上一个会话：' + (out.session?.title || out.to || '')); return }
      commandSwitchedTo = out.to || null
      await reply(message, '已回到：' + (out.session?.title || out.to || '') + '\n下一条微信消息会发给它。')
      return
    }
    await reply(message, '回退失败：' + (out?.reason || out?.status || '未知原因'))
  }

    async function afterDelivery(message, before, out) {
    const beforeId = before?.target?.id || null
    let after = null
    try { after = await linkService.get() } catch {}
    const afterId = after?.target?.id || null
    if (afterId && afterId !== beforeId) {
      if (afterId === commandSwitchedTo) commandSwitchedTo = null
      else {
        const reason = !beforeId ? 'first' : out?.recreated ? 'recreated' : 'switch'
        await sendNotice(reason, message.from_user_id, message)
      }
    }
    if (out?.silent === true) {
      // Waiter was interrupted by reload/dispose; the new instance continues the turn.
      // Do not send a misleading "waiting interrupted" chat message.
    } else if (out?.status === 'completed') {
      await reply(message, out.reply || '（没有文字答复）')
    } else if (out?.status === 'accepted') {
      await reply(message, out.note || '消息已交给会话，正在处理中。')
    } else {
      await reply(message, '发送失败：' + (out?.reason || out?.status || '未知错误'))
    }
    try {
      const fin = await linkService.finalizeTurn()
      // `cleared` means the *linked* session was deleted (delete_self). A
      // switch(delete_self:true) deletes the old session while the new link
      // stays, so it must not claim the current session is gone.
      if (fin?.deleted && fin?.cleared) await reply(message, '当前会话已删除。下一条消息会自动新建。')
      else if (fin?.pending_cleared) await reply(message, '会话没有删掉：' + (fin.reason || fin.status || '未知原因'))
    } catch (error) { logWarn('微信插件：结束本轮清理失败', error) }
    await saveStore()
  }

  async function handleIncoming(message) {
    const tr = arrivalTrace.get(message) || {}
    tr.startedAt = Date.now()
    if (message?.message_type === 2 && !message.__debugToken) return
    const sender = message?.from_user_id
    if (!account || sender !== account.ownerUserId) return
    const id = weixinMessageId(message)
    tr.id = id
    if (!id || !rememberSeen(id)) return
    if (message.context_token) { store.contextTokens[sender] = message.context_token; await saveStore() }
    let text = ''
    try { text = String(extractWeixinText(message) ?? '').trim() } catch {}
    let quoted = null
    try { quoted = extractWeixinReplyReference(message) } catch {}
    if (quoted && !quoted.content && !(quoted.attachments || []).length) {
      try {
        const recovered = recentQuoteTextFor(sender, quoted)
        if (recovered) quoted.content = recovered
      } catch {}
    }
    if (text) rememberRecentInbound(sender, text, id)
    const staged = await stageWechatAttachments(message)
    tr.stageDoneAt = Date.now()
    if (!text && !staged.entries.length && !quoted) {
      await reply(message, staged.errors.length ? ('文件接收失败：' + staged.errors.join('；') + '。请重新发送。') : '目前只支持文字消息。')
      await saveStore(); return
    }
    if (!staged.entries.length && !quoted && /^\/flush(?:\s|$)/i.test(text)) { await handleFlush(message); await saveStore(); return }
    // Any other inbound message refreshes the token: drain the backlog first
    // so old messages always precede this message's reply or command output.
    await flushPendingPushes()
    if (!staged.entries.length && !quoted && /^\/help(?:\s|$)/.test(text)) { await handleHelp(message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/list(?:\s|$)/.test(text)) { await handleList(message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/switch(?:\s|$)/.test(text)) { await handleSwitchCmd(text, message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/back(?:\s|$)/.test(text)) { await handleBack(message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/delete(?:\s|$)/.test(text)) { await handleDeleteCmd(text, message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/sess(?:\s|$)/.test(text)) { await handleSess(text, message); await saveStore(); return }
    if (!staged.entries.length && !quoted && /^\/new(?:\s|$)/.test(text)) { await handleNew(text, message); await saveStore(); return }
    if (staged.entries.length || staged.errors.length) {
      const block = attachmentBlock(staged.entries, staged.errors, Boolean(text))
      text = text ? (text + '\n\n' + block) : block
    }
    if (quoted) {
      const block = wechatQuoteBlock(quoted)
      text = text ? (text + '\n\n' + block) : block
    }

    let before = null
    try { before = await linkService.get() } catch {}
    tr.linkReadAt = Date.now()
    const beforeId = before?.target?.id || null
    const debug = Boolean(message.__debugToken)

    if (beforeId && activeTurns.has(beforeId)) {
      // 本轮还在处理：新消息作为插话送进同一轮，不单独发一份答复。
      let out
      tr.deliverCallAt = Date.now()
      try { out = await linkService.steerText(text) } catch (error) { out = { status: 'failed', reason: errText(error) } }
      tr.steerReturnedAt = Date.now(); latency(tr)
      if (out?.status === 'delivered' || out?.status === 'completed' || out?.status === 'accepted') {
        if (message.__debugToken) await appendDebugOutbox({ id: message.__debugToken, kind: 'steered', text: '已作为插话送入当前轮；本轮只发一份最终答复。' })
        await saveStore()
        return
      }
      await reply(message, '发送失败：' + (out?.reason || out?.status || '未知错误'))
      await saveStore()
      return
    }

    if (!beforeId) {
      // 首次连接/自动重建：目标由 deliverText 顺手建出来，只能先等出结果。
      const typingToken = debug ? null : beginTyping()
      let out
      tr.deliverCallAt = Date.now(); latency(tr)
      try { out = await linkService.deliverText(text) } catch (error) { out = { status: 'failed', reason: errText(error) } }
      if (typingToken !== null) void endTyping(typingToken)
      await afterDelivery(message, before, out)
      return
    }

    // 已有目标：发起一轮后立刻返回收件链，答复由后台等待并发送。
    const token = {}
    activeTurns.set(beforeId, token)
    tr.deliverCallAt = Date.now(); latency(tr)
    void (async () => {
      const typingToken = debug ? null : beginTyping()
      let out
      try { out = await linkService.deliverText(text) } catch (error) { out = { status: 'failed', reason: errText(error) } }
      if (typingToken !== null) void endTyping(typingToken)
      if (activeTurns.get(beforeId) === token) activeTurns.delete(beforeId)
      try { await afterDelivery(message, before, out) } catch (error) { logWarn('微信插件：发送本轮结果失败', error) }
    })()
  }

  async function startLogin() {
    if (account) return
    if (login && login.phase !== 'expired') return
    if (login) { try { login.controller?.abort() } catch {} login = null }
    errorText = ''
    mode = 'waiting'
    const controller = new AbortController()
    let data
    try { data = await api.beginLogin({ botType: DEFAULT_BOT_TYPE, signal: controller.signal }) }
    catch (error) { mode = 'idle'; errorText = '获取微信二维码失败：' + errText(error); return }
    let qrDataUrl = null
    try { qrDataUrl = await QRCode.toDataURL(data.qrcodeUrl, { errorCorrectionLevel: 'M', margin: 1, width: 220, color: { dark: '#111827', light: '#ffffff' } }) }
    catch (error) { mode = 'idle'; errorText = '生成微信二维码失败：' + errText(error); return }
    login = { qrcode: data.qrcode, qrcodeUrl: data.qrcodeUrl, qrDataUrl, expiresAt: Date.now() + QR_TTL_MS, baseUrl: WEIXIN_QR_BASE_URL, phase: 'waiting', controller, verifyCode: undefined, polling: false }
    void pollLoginLoop(login)
  }

  async function pollLoginLoop(current) {
    current.polling = true
    try {
      while (!disposed && !current.controller.signal.aborted) {
        let r
        try {
          r = await api.pollLogin({ qrcode: current.qrcode, baseUrl: current.baseUrl, verifyCode: current.verifyCode, signal: current.controller.signal })
        } catch (error) {
          if (current.controller.signal.aborted || disposed) return
          errorText = '等待微信扫码时出错：' + errText(error)
          current.phase = 'waiting'
          await sleep(1500)
          continue
        }
        if (current.controller.signal.aborted) return
        const phase = String(r?.status || '')
        if (phase === 'wait') { current.phase = 'waiting'; continue }
        if (phase === 'scaned') { current.phase = 'scanned'; continue }
        if (phase === 'need_verifycode' || phase === 'verify_code_blocked') { current.phase = 'verifycode'; return }
        if (phase === 'scaned_but_redirect') {
          current.baseUrl = apiBaseForHost(r?.redirect_host || r?.redirectHost || r?.baseurl, current.baseUrl)
          current.phase = 'scanned'
          continue
        }
        if (phase === 'expired') { current.phase = 'expired'; errorText = '二维码已过期，请重新生成。'; return }
        if (phase === 'binded_redirect') { current.phase = 'expired'; errorText = '这个微信账号已经绑定过了，请先断开再重试。'; return }
        if (phase === 'confirmed') {
          const token = r?.bot_token
          const ownerUserId = r?.ilink_user_id
          const accountId = r?.ilink_bot_id
          if (!token || !ownerUserId) { current.phase = 'expired'; errorText = '微信没有返回完整的连接信息，请重新扫码。'; return }
          account = { token, ownerUserId, accountId: accountId || '', baseUrl: r?.baseurl || current.baseUrl, botId: r?.ilink_bot_id || accountId || '' }
          try { await saveAccount() } catch (error) { errorText = '保存微信连接失败：' + errText(error) }
          login = null; mode = 'connected'; errorText = ''
          void flushPendingPushes()
          try { await linkService.ensure() } catch (error) { logWarn('微信插件：建立会话连接失败', error) }
          startMonitor()
          return
        }
        await sleep(800)
      }
    } finally { current.polling = false }
  }

  function cancelLogin() { try { login?.controller?.abort() } catch {} login = null; if (!account) mode = 'idle'; }

  async function verifyCode(code) {
    if (!login || login.phase !== 'verifycode') return
    login.verifyCode = String(code ?? '').trim()
    login.phase = 'waiting'
    void pollLoginLoop(login)
  }

  async function disconnect() {
    stopMonitor(); cancelLogin()
    resetTyping()
    account = null
    store = { getUpdatesBuf: '', contextTokens: {}, seenMessageIds: [], recentOutbound: [], recentInbound: [] }
    try { await fs.rm(accountFile, { force: true }) } catch {}
    try { await saveStore() } catch {}
    try { await linkService.disconnect() } catch (error) { logWarn('微信插件：断开 link 失败', error) }
    mode = 'idle'; errorText = ''; monitorIssue = ''
  }

  async function route(req, res, action) {
    const replyJson = (code, value) => { try { res.statusCode = code; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(value)) } catch {} }
    try {
      if (!isLocalRequest(req)) { replyJson(403, { ok: false, error: '只允许在本机设置页操作微信连接。' }); return }
      if (action === 'state') { if (req.method !== 'GET') { replyJson(405, { ok: false }); return }; if (boot) await boot; replyJson(200, { ok: true, state: await uiState() }); return }
      if (req.method !== 'POST') { replyJson(405, { ok: false }); return }
      const body = await readBody(req).catch(() => ({}))
      if (action === 'login') { await startLogin(); replyJson(200, { ok: true, state: await uiState() }); return }
      if (action === 'login-cancel') { cancelLogin(); replyJson(200, { ok: true, state: await uiState() }); return }
      if (action === 'verify') { await verifyCode(body.code); replyJson(200, { ok: true, state: await uiState() }); return }
      if (action === 'disconnect') { await disconnect(); replyJson(200, { ok: true, state: await uiState() }); return }
      replyJson(404, { ok: false })
    } catch (error) { replyJson(500, { ok: false, error: errText(error) }) }
  }

  if (ctx.sessionManagerWechatLink) {
    boot = load().catch(error => { logWarn('微信插件：初始化失败', error); mode = 'idle'; errorText = '初始化失败：' + errText(error) }).then(() => { void flushPendingPushes() })
    // 电脑端同步：session-manager 把电脑端的消息/回复推到微信，sink 负责
    // 真正发送（调试窗口内改为写调试出站，避免测试打扰真实微信聊天）。
    const sink = async (text) => {
      const value = String(text ?? '')
      if (!value) return
      if (isDebugCaptureWindow()) { await appendDebugOutbox({ id: 'push', kind: 'push', text: value }); return }
      queuePush(value)
      if (!account) { lastPushError = '微信尚未连接'; return }
      await flushPendingPushes()
    }
    // session-manager resolves this service on every push so a reload of
    // either plugin never breaks the channel.
    const pushService = { push: sink }
    try { if (typeof ctx.provide === 'function') ctx.provide('sessionManagerWechatPush', pushService) } catch (error) { logWarn('微信插件：注册推送服务失败', error) }
    try { globalThis[Symbol.for('dsh.sessionManager.wechatPush')] = pushService } catch {}
    let disposeSink = null
    try { disposeSink = linkService.setSink(sink) } catch (error) { logWarn('微信插件：注册推送出口失败', error) }
    let disposeFileSink = null
    try { disposeFileSink = linkService.setFileSink(sendWechatFilePaths) } catch (error) { logWarn('微信插件：注册文件出口失败', error) }
    void fs.mkdir(debugInboxDir, { recursive: true, mode: 0o700 }).catch(() => {})
    debugTimer = setInterval(() => { void scanDebugInbox() }, 300)
    debugTimer.unref?.()
    const routes = [ ['state', 'state'], ['login', 'login'], ['login/cancel', 'login-cancel'], ['login/verify', 'verify'], ['disconnect', 'disconnect'] ]
    if (ctx.webServer && typeof ctx.webServer.register === 'function') {
      for (const [sub, action] of routes) {
        const path = '/wechat-link/' + sub
        const routeValue = { kind: 'exact', path, handler: (req, res) => { void route(req, res, action) } }
        try {
          if (typeof ctx.effect === 'function') ctx.effect(() => ctx.webServer.register(routeValue), 'dsh-wechat-link: ' + path)
          else ctx.webServer.register(routeValue)
        } catch (error) { logWarn('微信插件：注册设置接口失败 ' + path, error) }
      }
    }
    ctx.effect(() => () => {
      disposed = true; stopMonitor(); cancelLogin(); resetTyping()
      if (debugTimer) { clearInterval(debugTimer); debugTimer = null }
      try { if (typeof disposeSink === 'function') disposeSink() } catch {}
      try { if (typeof disposeFileSink === 'function') disposeFileSink() } catch {}
      try { if (globalThis[Symbol.for('dsh.sessionManager.wechatPush')] === pushService) delete globalThis[Symbol.for('dsh.sessionManager.wechatPush')] } catch {}
    })
  }
}
