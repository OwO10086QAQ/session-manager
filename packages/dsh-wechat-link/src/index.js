import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, dirname } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const QRCode = require('../vendor/node_modules/qrcode')
import { createWeixinApi, extractWeixinText, weixinMessageId, weixinMessageTimestampMs, DEFAULT_BOT_TYPE, WEIXIN_QR_BASE_URL, rejectedProviderResponse } from './weixin/weixin-api.mjs'

export const name = 'dsh-wechat-link'
export const inject = ['sessionManagerWechatLink', 'webServer']

const QR_TTL_MS = 5 * 60 * 1000
const MAX_SEEN = 200
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function errText(error) { return String(error?.message || error || '未知错误') }

function chunkText(text, max = 1500) {
  const value = String(text ?? '')
  if (value.length <= max) return [value]
  const chunks = []
  for (let i = 0; i < value.length; i += max) chunks.push(value.slice(i, i + max))
  return chunks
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
  const linkService = ctx.sessionManagerWechatLink
  const api = createWeixinApi()
  const logWarn = (message, error) => { try { ctx.logger?.warn?.(message, error) } catch {} }
  const dataDir = process.env.DSH_WECHAT_LINK_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'integrations', 'dsh-wechat-link')
  const accountFile = join(dataDir, 'account.json')
  const stateFile = join(dataDir, 'state.json')
  let account = null
  let mode = 'idle'
  let errorText = ''
  let login = null
  let monitor = null
  let monitorIssue = ''
  let store = { getUpdatesBuf: '', contextTokens: {}, seenMessageIds: [] }
  let disposed = false

  async function readJson(file) {
    try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
  }
  async function writeJson(file, value) {
    await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = file + '.' + process.pid + '.tmp'
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
    await fs.rename(tmp, file)
  }
  async function saveStore() { try { await writeJson(stateFile, { ...store, seenMessageIds: store.seenMessageIds.slice(-MAX_SEEN) }) } catch (error) { logWarn('微信插件：保存接收状态失败', error) } }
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
      if (saved && typeof saved === 'object') store = { getUpdatesBuf: typeof saved.getUpdatesBuf === 'string' ? saved.getUpdatesBuf : '', contextTokens: saved.contextTokens && typeof saved.contextTokens === 'object' ? saved.contextTokens : {}, seenMessageIds: Array.isArray(saved.seenMessageIds) ? saved.seenMessageIds.filter(x => typeof x === 'string').slice(-MAX_SEEN) : [] }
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
    }
  }

  async function sendWechat(toUserId, text, message) {
    if (!account || !toUserId) return
    const contextToken = message?.context_token || store.contextTokens[toUserId] || undefined
    for (const part of chunkText(text)) {
      await api.sendText({ baseUrl: account.baseUrl, token: account.token, toUserId, text: part, contextToken, runId: message?.run_id, signal: undefined })
      await sleep(200)
    }
  }
  async function reply(message, text) {
    try { await sendWechat(message.from_user_id, text, message) } catch (error) { logWarn('微信插件：发送回复失败', error) }
  }

  function startMonitor() {
    if (!account || monitor || disposed) return
    const controller = new AbortController()
    monitor = { controller }
    ;(async () => {
      const signal = controller.signal
      while (!disposed && !signal.aborted) {
        try {
          const response = await api.getUpdates({ baseUrl: account.baseUrl, token: account.token, getUpdatesBuf: store.getUpdatesBuf, signal })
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
            try { await handleIncoming(message) } catch (error) { logWarn('微信插件：处理消息失败', error) }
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
      const head = reason === 'first' ? '已连接会话' : reason === 'recreated' ? '原会话不存在，已新建会话' : '已切换会话'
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

  async function handleIncoming(message) {
    if (message?.message_type === 2) return
    const sender = message?.from_user_id
    if (!account || sender !== account.ownerUserId) return
    const id = weixinMessageId(message)
    if (!id || !rememberSeen(id)) return
    if (message.context_token) { store.contextTokens[sender] = message.context_token; await saveStore() }
    let text = ''
    try { text = String(extractWeixinText(message) ?? '').trim() } catch {}
    if (!text) { await reply(message, '目前只支持文字消息。'); return }
    if (/^\/sess(?:\s|$)/.test(text)) { await handleSess(text, message); await saveStore(); return }
    let before = null
    try { before = await linkService.get() } catch {}
    let out
    try { out = await linkService.deliverText(text) } catch (error) { out = { status: 'failed', reason: errText(error) } }
    let after = null
    try { after = await linkService.get() } catch {}
    const beforeId = before?.target?.id || null
    const afterId = after?.target?.id || null
    if (afterId && afterId !== beforeId) {
      const reason = !beforeId ? 'first' : out?.recreated ? 'recreated' : 'switch'
      await sendNotice(reason, sender, message)
    }
    if (out?.status === 'completed') {
      await reply(message, out.reply || '（没有文字答复）')
    } else if (out?.status === 'accepted') {
      await reply(message, out.note || '消息已交给会话，正在处理中。')
    } else {
      await reply(message, '发送失败：' + (out?.reason || out?.status || '未知错误'))
    }
    try {
      const fin = await linkService.finalizeTurn()
      if (fin?.deleted) await reply(message, '当前会话已删除。下一条消息会自动新建。')
    } catch (error) { logWarn('微信插件：结束本轮清理失败', error) }
    await saveStore()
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
    account = null
    store = { getUpdatesBuf: '', contextTokens: {}, seenMessageIds: [] }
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

  if (linkService) {
    boot = load().catch(error => { logWarn('微信插件：初始化失败', error); mode = 'idle'; errorText = '初始化失败：' + errText(error) })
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
    ctx.effect(() => () => { disposed = true; stopMonitor(); cancelLogin() })
  }
}
