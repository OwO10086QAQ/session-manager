/**
 * User-only access controls for the DSH session-manager.
 *
 * These are same-origin JSON routes used by the composer menu and the settings
 * page. They are deliberately separate from model tools: only the local user
 * can use this surface to grant or revoke any source of authority. The body
 * never names an actor; the host connection decides whether the caller may
 * reach the route at all.
 */
import { LEVELS, CREATED_SESSION_PERMISSION_LEVELS } from '../../core/src/ledger.js'

export const ACCESS_ROUTE_PATH = '/session-manager/access'
export const OVERVIEW_ROUTE_PATH = '/session-manager/overview'
export const SETTINGS_ROUTE_PATH = '/session-manager/settings'
export const DEVICES_ROUTE_PATH = '/session-manager/devices'
const MAX_BODY_BYTES = 4096
const RANK = { none: 0, contact: 1, manage: 2 }
const CHOICES = ['none', ...LEVELS]

function headerOf(req, name) {
  const raw = req.headers?.[name]
  return Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '')
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
  return status
}

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code })
}

/** Only loopback is allowed when there is no host connection service to ask. */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string' || address === '') return false
  const value = address.toLowerCase()
  return value === '::1' || value === '127.0.0.1' || value.startsWith('127.') || value.startsWith('::ffff:127.')
}

function rejectionOf(host, req) {
  const connection = host?.get?.('connection') ?? host?.connection
  if (connection !== undefined && typeof connection.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection(req)
      return typeof rejection === 'number' ? rejection : undefined
    } catch {
      return 403
    }
  }
  return isLoopbackAddress(req.socket?.remoteAddress) ? undefined : 403
}

async function readJsonBody(req) {
  if (typeof req[Symbol.asyncIterator] !== 'function') return {}
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'invalid-body', '请求体超过 4 KiB。')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') throw httpError(400, 'invalid-body', '需要 JSON 请求体。')
  try {
    return JSON.parse(text)
  } catch {
    throw httpError(400, 'invalid-body', '请求体不是有效的 JSON。')
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeTarget(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 240) {
    throw httpError(400, 'invalid-target', 'target 必须是会话的稳定 ID。')
  }
  const target = value.trim()
  if (!target.startsWith('dsh:') && !target.startsWith('claude:')) {
    throw httpError(400, 'invalid-target', 'target 必须以 dsh: 或 claude: 开头。')
  }
  return target
}

function grantView(grant, titleOf) {
  const sessionSource = grant.source.kind === 'session'
  const sourceId = sessionSource ? grant.source.sessionId : 'user'
  return {
    id: grant.id,
    target: grant.target,
    level: grant.level,
    source_kind: grant.source.kind,
    source_id: sourceId,
    source_title: sessionSource ? (titleOf(sourceId) || sourceId) : '用户',
    source_session: grant.source_session,
    created_at: grant.createdAt,
    valid: grant.valid,
  }
}

function levelOrThrow(value) {
  if (!CHOICES.includes(value)) throw httpError(400, 'invalid-level', 'level 只能是 none、contact 或 manage。')
  return value
}

export function createAccessService({ ledger, getMainRecords, syncAll, lookupTitles, targetExists, getFabric, setFabricPort, getFabricError }) {
  // The access snapshot is on the hot path for the composer menu. It must not
  // enumerate every session or launch the Claude session-index helper. Callers
  // inject a targeted lookup; the old full-list fallback keeps direct users of
  // this factory working.
  async function titlesFor(ids) {
    const wanted = Array.from(new Set(ids.filter(Boolean)))
    if (wanted.length === 0) return new Map()
    if (typeof lookupTitles === 'function') {
      const found = await lookupTitles(wanted)
      if (found instanceof Map) return found
      return new Map(found && typeof found === 'object' ? Object.entries(found) : [])
    }
    const records = await getMainRecords()
    return new Map(records.map(record => [record.id, record.title || '']))
  }

  async function snapshot(target) {
    const [levels, grants] = await Promise.all([
      ledger.levels(), ledger.listGrants({ target }),
    ])
    const sourceIds = grants
      .filter(grant => grant.source.kind === 'session' && grant.source.sessionId)
      .map(grant => grant.source.sessionId)
    const titles = await titlesFor(sourceIds)
    const userGrant = grants.find(grant => grant.source.kind === 'user' && grant.valid)
    const levelFor = id => titles.get(id) || id
    return {
      session_id: target,
      effective_level: levels.get(target) || 'none',
      user_level: userGrant?.level || 'none',
      grants: grants.map(grant => grantView(grant, levelFor)),
      fetched_at: Date.now(),
    }
  }

  async function settings() {
    return await ledger.getSettings()
  }

  // LAN device fabric surface for the settings page (same user-only loopback
  // guard as the rest of this file). Never returns private keys.
  async function fabricService() {
    if (typeof getFabric !== 'function') return null
    try { return (await getFabric()) || null } catch { return null }
  }

  async function devicesPayload() {
    const service = await fabricService()
    if (!service) {
      const why = typeof getFabricError === 'function' ? String(getFabricError() || '') : ''
      return { available: false, reason: why ? ('设备服务未启动：' + why) : '设备服务未启动（可能被 DSH_SESSION_MANAGER_DISABLE_FABRIC 禁用）。', this_device: null, devices: [], pairing: null }
    }
    return { available: true, this_device: service.publicIdentity(), devices: service.listDevices(), pairing: service.pairingInfo() }
  }

  async function changeDevices(body) {
    if (!isPlainObject(body)) throw httpError(400, 'invalid-body', '请求体必须是 JSON 对象。')
    const service = await fabricService()
    if (!service) throw httpError(503, 'fabric-unavailable', '本机设备服务未启动（可能被禁用）。')
    const op = body.op
    if (op === 'generate_code') {
      const created = service.createPairingCode()
      return { ok: true, ...(await devicesPayload()), pairing: { code: created.code, expires_in_sec: created.expires_in_sec, expires_at: created.expires_at } }
    }
    if (op === 'pair') {
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (!/^\d{6}$/.test(code)) throw httpError(400, 'invalid-code', '配对码是 6 位数字。')
      const address = body.address === undefined || body.address === null ? '' : String(body.address).trim()
      const out = await service.pairWithCode({ code, address: address || undefined })
      if (!out || out.status !== 'completed') throw httpError(400, 'pair-failed', out?.reason || '配对失败。')
      return { ok: true, message: out.message || '配对成功', ...(await devicesPayload()) }
    }
    if (op === 'set_port') {
      if (typeof setFabricPort !== 'function') throw httpError(500, 'unavailable', '当前环境不支持修改端口。')
      const raw = body.port
      let port = null
      if (raw !== null && raw !== undefined && raw !== '') {
        const n = Number(raw)
        if (!Number.isInteger(n) || n < 1024 || n > 65535) throw httpError(400, 'invalid-port', '端口必须是 1024–65535 的整数；留空恢复默认 45869。')
        port = n
      }
      const out = await setFabricPort(port)
      if (!out || out.status !== 'completed') throw httpError(400, 'port-failed', out?.reason || '端口修改失败。')
      return { ok: true, message: '端口已设为 ' + out.port + '；对端设备会在广播后自动使用新端口。', ...(await devicesPayload()) }
    }
    if (op === 'unpair') {
      const to = typeof body.to === 'string' ? body.to.trim() : ''
      if (!to) throw httpError(400, 'invalid-device', '缺少要解除配对的设备。')
      const out = await service.unpair(to)
      if (!out || out.status !== 'completed') throw httpError(400, 'unpair-failed', out?.reason || '解除配对失败。')
      return { ok: true, ...(await devicesPayload()) }
    }
    throw httpError(400, 'invalid-op', '未知操作。支持 generate_code、pair、unpair。')
  }

  async function handleDevices(req, res, host = req) {
    const rejection = rejectionOf(host, req)
    if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message: '当前连接不能访问本地设备接口。' } })
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') {
      try { return sendJson(res, 200, { ok: true, ...(await devicesPayload()) }) }
      catch (error) { return sendJson(res, 500, { ok: false, error: { code: 'internal-error', message: error?.message || String(error) } }) }
    }
    if (method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, POST')
      res.setHeader('cache-control', 'no-store')
      res.end()
      return 405
    }
    const contentType = headerOf(req, 'content-type').split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') return sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'content-type 必须是 application/json。' } })
    try { return sendJson(res, 200, await changeDevices(await readJsonBody(req))) }
    catch (error) {
      return sendJson(res, Number.isInteger(error?.status) ? error.status : 500, {
        ok: false, error: { code: error?.code || 'internal-error', message: error?.message || String(error) },
      })
    }
  }


  async function overview() {
    // The settings page only needs already-authorized sessions. Do not enumerate
    // every session (the old full overview used to do that for its grant UI).
    const [levels, grants, currentSettings] = await Promise.all([ledger.levels(), ledger.listGrants(), settings()])
    const authorized = Array.from(levels).filter(function (entry) { return entry[1] !== 'none' }).map(function (entry) { return entry[0] })
    if (authorized.length === 0) return { sessions: [], generated_at: Date.now(), settings: currentSettings }
    const grantsByTarget = new Map()
    for (const grant of grants) {
      if (!grantsByTarget.has(grant.target)) grantsByTarget.set(grant.target, [])
      grantsByTarget.get(grant.target).push(grant)
    }
    const sourceIds = grants
      .filter(function (grant) { return grant.source && grant.source.kind === 'session' && grant.source.sessionId })
      .map(function (grant) { return grant.source.sessionId })
    const titles = await titlesFor(authorized.concat(sourceIds))
    const titleFor = function (id) { return titles.get(id) || id }
    const sessions = authorized.map(function (id) {
      const active = grantsByTarget.get(id) || []
      const userGrant = active.find(function (grant) { return grant.source.kind === 'user' && grant.valid })
      const title = titles.get(id) || ''
      return {
        id: id,
        title: title,
        runtime: id.startsWith('claude:') ? 'claude' : 'dsh',
        orphan: !title,
        effective_level: levels.get(id) || 'none',
        user_level: userGrant ? userGrant.level : 'none',
        grants: active.map(function (grant) { return grantView(grant, titleFor) }),
      }
    })
    sessions.sort(function (a, b) { return (RANK[b.effective_level] - RANK[a.effective_level]) || (a.title || a.id).localeCompare(b.title || b.id, 'zh-CN') })
    return { sessions, generated_at: Date.now(), settings: currentSettings }
  }

  async function changeSettings(body) {
    if (!isPlainObject(body)) throw httpError(400, 'invalid-body', '请求体必须是 JSON 对象。')
    const extra = Object.keys(body).filter(key => key !== 'created_session_permission')
    if (extra.length) throw httpError(400, 'invalid-request', '设置接口只接受 created_session_permission。')
    const wanted = body.created_session_permission
    if (!CREATED_SESSION_PERMISSION_LEVELS.includes(wanted)) {
      throw httpError(400, 'invalid-permission', 'created_session_permission 只能是 full、workspace 或 readonly。')
    }
    const out = await ledger.setSettings({ createdSessionPermission: wanted })
    return { ok: true, changed: Boolean(out.changed), settings: out.settings }
  }

  async function change(body) {
    if (!isPlainObject(body)) throw httpError(400, 'invalid-body', '请求体必须是 JSON 对象。')
    const op = body.op
    if (op === 'set_level') {
      const target = normalizeTarget(body.target)
      const level = levelOrThrow(body.level)
      if (body.revoke_other_sources !== undefined && typeof body.revoke_other_sources !== 'boolean') {
        throw httpError(400, 'invalid-request', 'revoke_other_sources 必须是布尔值。')
      }
      if (level === 'none') {
        const result = await ledger.revokeAllByUser({ target })
        await syncAll()
        return { ok: true, changed: result.revoked > 0, revoked: result.revoked, snapshot: await snapshot(target) }
      }
      const exists = typeof targetExists === 'function'
        ? await targetExists(target)
        : (await getMainRecords()).some(record => record.id === target)
      if (!exists) {
        throw httpError(404, 'target-not-found', '没有找到这个主会话，未授予任何权限。')
      }
      const grant = await ledger.grantByUser(target, level)
      let revokedOther = 0
      if (body.revoke_other_sources === true) revokedOther = (await ledger.revokeDelegatedByUser({ target })).revoked
      await syncAll()
      const snap = await snapshot(target)
      const out = {
        ok: true, changed: Boolean(grant.changed || revokedOther > 0), revoked_other_sources: revokedOther,
        snapshot: snap,
      }
      if (snap.effective_level !== level) {
        out.warning = '仍有其他管理会话的转授，当前有效档位是 ' + snap.effective_level + '。可以一并收回其他来源。'
      }
      return out
    }
    if (op === 'revoke_grant') {
      if (typeof body.grant_id !== 'string' || body.grant_id.trim() === '') {
        throw httpError(400, 'invalid-grant', 'grant_id 必须是非空字符串。')
      }
      const all = await ledger.listGrants({ includeRevoked: true })
      const grant = all.find(entry => entry.id === body.grant_id)
      if (!grant) throw httpError(404, 'grant-not-found', '找不到这条授权记录，未改动任何设置。')
      const result = await ledger.revokeAnyByUser({ grantId: grant.id })
      await syncAll()
      return { ok: true, changed: result.revoked > 0, revoked: result.revoked, snapshot: await snapshot(grant.target) }
    }
    if (op === 'revoke_other_sources') {
      const target = normalizeTarget(body.target)
      const result = await ledger.revokeDelegatedByUser({ target })
      await syncAll()
      return { ok: true, changed: result.revoked > 0, revoked_other_sources: result.revoked, snapshot: await snapshot(target) }
    }
    throw httpError(400, 'invalid-op', '未知操作。支持 set_level、revoke_grant、revoke_other_sources。')
  }

  async function handleAccess(req, res, host = req) {
    const rejection = rejectionOf(host, req)
    if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message: '当前连接不能访问本地授权接口。' } })
    try { return await handleAccessAuthorized(req, res) }
    catch (error) {
      return sendJson(res, Number.isInteger(error?.status) ? error.status : 500, {
        ok: false, error: { code: error?.code || 'internal-error', message: error?.message || String(error) },
      })
    }
  }

  async function handleAccessAuthorized(req, res) {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') {
      let parsed
      try { parsed = new URL(req.url || '/', 'http://localhost') } catch { throw httpError(400, 'invalid-url', '无效的请求地址。') }
      const target = normalizeTarget(parsed.searchParams.get('sessionId'))
      return sendJson(res, 200, { ok: true, snapshot: await snapshot(target) })
    }
    if (method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, POST')
      res.setHeader('cache-control', 'no-store')
      res.end()
      return 405
    }
    const contentType = headerOf(req, 'content-type').split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') return sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'content-type 必须是 application/json。' } })
    try {
      const result = await change(await readJsonBody(req))
      return sendJson(res, 200, result)
    } catch (error) {
      return sendJson(res, Number.isInteger(error?.status) ? error.status : 500, {
        ok: false, error: { code: error?.code || 'internal-error', message: error?.message || String(error) },
      })
    }
  }

  async function handleOverview(req, res, host = req) {
    const rejection = rejectionOf(host, req)
    if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message: '当前连接不能访问本地授权接口。' } })
    const method = String(req.method || 'GET').toUpperCase()
    if (method !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.setHeader('cache-control', 'no-store')
      res.end()
      return 405
    }
    try { return sendJson(res, 200, { ok: true, ...(await overview()) }) }
    catch (error) { return sendJson(res, 500, { ok: false, error: { code: 'internal-error', message: error?.message || String(error) } }) }
  }

  async function handleSettings(req, res, host = req) {
    const rejection = rejectionOf(host, req)
    if (rejection !== undefined) return sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message: '当前连接不能访问本地设置接口。' } })
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET') {
      try { return sendJson(res, 200, { ok: true, settings: await settings() }) }
      catch (error) { return sendJson(res, 500, { ok: false, error: { code: error?.code || 'internal-error', message: error?.message || String(error) } }) }
    }
    if (method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, POST')
      res.setHeader('cache-control', 'no-store')
      res.end()
      return 405
    }
    const contentType = headerOf(req, 'content-type').split(';', 1)[0]?.trim().toLowerCase()
    if (contentType !== 'application/json') return sendJson(res, 415, { ok: false, error: { code: 'unsupported-media-type', message: 'content-type 必须是 application/json。' } })
    try {
      return sendJson(res, 200, await changeSettings(await readJsonBody(req)))
    } catch (error) {
      return sendJson(res, Number.isInteger(error?.status) ? error.status : 500, {
        ok: false, error: { code: error?.code || 'internal-error', message: error?.message || String(error) },
      })
    }
  }

  return { snapshot, overview, settings, change, changeSettings, devicesPayload, changeDevices, handleAccess, handleOverview, handleSettings, handleDevices }
}

/** Attach the routes on a context that may expose the optional webServer. */
export function attachAccessRoutes(ctx, deps) {
  const service = createAccessService(deps)
  const definitions = [
    { path: ACCESS_ROUTE_PATH, handle: (host, req, res) => service.handleAccess(req, res, host) },
    { path: OVERVIEW_ROUTE_PATH, handle: (host, req, res) => service.handleOverview(req, res, host) },
    { path: SETTINGS_ROUTE_PATH, handle: (host, req, res) => service.handleSettings(req, res, host) },
    { path: DEVICES_ROUTE_PATH, handle: (host, req, res) => service.handleDevices(req, res, host) },
  ]
  function attach(host) {
    const server = host.webServer
    if (!server || typeof server.register !== 'function') return
    for (const definition of definitions) {
      const route = {
        kind: 'exact', path: definition.path,
        handler: (req, res) => { void definition.handle(host, req, res).catch(error => {
          if (!res.statusCode || res.statusCode === 200) sendJson(res, 500, { ok: false, error: { code: 'internal-error', message: error?.message || String(error) } })
        }) },
      }
      if (typeof ctx.effect === 'function') ctx.effect(() => server.register(route), 'dsh-session-manager: ' + definition.path)
      else server.register(route)
    }
  }
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], child => { attach(child) })
      return
    } catch {}
  }
  if (ctx.webServer !== undefined) attach(ctx)
}
