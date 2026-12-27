// Best-effort adapter for Claude Code Desktop's own persisted session index.
// Desktop keeps a second index at ~/Library/Application Support/Claude*/
// claude-code-sessions/<account>/<org>/local_<cli-session-id>.json.  It is
// separate from the CLI's ~/.claude/projects transcripts.  Creating a real
// `claude --bg` session does not make Desktop list it; adding the local record
// below does (verified against Claude-3p 2.1.358 / app 20.3155.1).
// The storage schema is internal and may change; every function is best-effort.
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function appDataRoots(env) {
  if (env.CLAUDE_DESKTOP_DIR) return [env.CLAUDE_DESKTOP_DIR]
  const home = env.HOME || os.homedir()
  if (process.platform === 'darwin') return [path.join(home, 'Library', 'Application Support')]
  if (process.platform === 'win32') return [env.APPDATA || path.join(home, 'AppData', 'Roaming')]
  return [env.XDG_CONFIG_HOME || path.join(home, '.config')]
}

async function isDirectory(p) {
  try { return (await fs.stat(p)).isDirectory() } catch { return false }
}

async function storeDirsForApp(appDir) {
  const store = path.join(appDir, 'claude-code-sessions')
  const out = []
  let accounts
  try { accounts = await fs.readdir(store, { withFileTypes: true }) } catch { return out }
  for (const account of accounts) {
    if (!account.isDirectory()) continue
    let orgs
    try { orgs = await fs.readdir(path.join(store, account.name), { withFileTypes: true }) } catch { continue }
    for (const org of orgs) if (org.isDirectory()) out.push(path.join(store, account.name, org.name))
  }
  return out.sort()
}

async function storeRecency(dirs) {
  let max = 0
  for (const dir of dirs) {
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isFile() || !(entry.name.startsWith('local_') || entry.name.startsWith('deleted_'))) continue
      try { const st = await fs.stat(path.join(dir, entry.name)); if (st.mtimeMs > max) max = st.mtimeMs } catch {}
    }
    try { const st = await fs.stat(dir); if (st.mtimeMs > max) max = st.mtimeMs } catch {}
  }
  return max
}

export async function desktopStoreDirs({ env = process.env, all = false } = {}) {
  const apps = []
  for (const root of appDataRoots(env)) {
    let names = []
    if (env.CLAUDE_DESKTOP_DIR) names = [root]
    else {
      try { names = (await fs.readdir(root, { withFileTypes: true })).filter(e => e.isDirectory() && /^claude/i.test(e.name)).map(e => path.join(root, e.name)) } catch { continue }
    }
    for (const appDir of names) {
      const dirs = await storeDirsForApp(appDir)
      if (dirs.length) apps.push({ appDir, dirs, recency: await storeRecency(dirs) })
    }
  }
  if (!apps.length) return []
  if (env.CLAUDE_DESKTOP_DIR || all) return [...new Set(apps.flatMap(app => app.dirs))].sort()
  // Two installs may leave two stores (for example Claude and Claude-3p).
  // Only the app whose session records changed most recently is the live one.
  apps.sort((a, b) => b.recency - a.recency || (/-3p$/.test(b.appDir) ? 1 : 0) - (/-3p$/.test(a.appDir) ? 1 : 0))
  return apps[0].dirs
}

function localRecords(files) {
  return files.filter(name => name.startsWith('local_') && name.endsWith('.json')).map(name => name.slice(0, -5))
}

export async function listDesktopSessions({ env = process.env } = {}) {
  const out = []
  for (const dir of await desktopStoreDirs({ env })) {
    let files
    try { files = await fs.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.startsWith('local_') || !entry.name.endsWith('.json')) continue
      const file = path.join(dir, entry.name)
      let record
      try { record = JSON.parse(await fs.readFile(file, 'utf8')) } catch { continue }
      if (!record || record.recordKind !== 'ccd' || typeof record.cliSessionId !== 'string') continue
      out.push({ ...record, storeDir: dir, storeFile: file })
    }
  }
  return out
}

export function desktopFolderOf(record) {
  const place = record?.folderPlace
  if (place && place.lost !== true && typeof place.realPath === 'string' && place.realPath) return place.realPath
  return typeof record?.cwd === 'string' ? record.cwd : ''
}

export async function registerDesktopSession({ sessionId, cwd, title, permissionMode, model }, { env = process.env, now = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return { registered: false, reason: '缺少 session id' }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return { registered: false, reason: 'cwd 必须是绝对路径' }
  const dirs = await desktopStoreDirs({ env })
  if (!dirs.length) return { registered: false, reason: '未找到 Claude Code 桌面端的会话目录' }
  let realCwd = cwd
  try { realCwd = await fs.realpath(cwd) } catch {}
  const label = typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : '新会话'
  const record = {
    recordKind: 'ccd',
    sessionId: 'local_' + sessionId,
    cliSessionId: sessionId,
    cwd, originCwd: cwd, gitAnchorsFolderRealpath: realCwd,
    folderPlace: { cwd, realPath: realCwd },
    title: label, titleSetAtMs: now,
    createdAt: now, lastActivityAt: now, lastFocusedAt: now, lastTurnEdgeAt: now, indexedAt: now,
    isArchived: false,
    permissionMode: permissionMode || 'default',
    completedTurns: 0,
    sessionPermissionUpdates: [], alwaysAllowedReasons: [],
    appSpokeLast: false, steeredByRemoteClient: false, lastSpawnRootDetected: false,
    interruptedAwaitingPerson: null, usedBeforeMcpScan: false,
    adoptedFromOtherSurface: true, fromCliTranscript: true,
  }
  if (model) record.model = String(model)
  const files = []
  let already = 0, skippedTombstone = 0
  for (const dir of dirs) {
    const file = path.join(dir, 'local_' + sessionId + '.json')
    if (await isDirectory(file)) continue
    try { await fs.access(file); already += 1; continue } catch {}
    try { await fs.access(path.join(dir, 'deleted_' + sessionId)); skippedTombstone += 1; continue } catch {}
    const tmp = file + '.tmp'
    try {
      await fs.writeFile(tmp, JSON.stringify(record, null, 1), { mode: 0o600 })
      await fs.rename(tmp, file)
      files.push(file)
    } catch { try { await fs.unlink(tmp) } catch {} }
  }
  return { registered: files.length > 0, already, skippedTombstone, files }
}

export async function updateDesktopSession(sessionId, patch, { env = process.env, now = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return { updated: 0 }
  const allowed = ['title', 'titleSetAtMs', 'isArchived', 'archiveSetAtMs']
  let updated = 0
  const effective = { ...patch }
  if (Object.prototype.hasOwnProperty.call(patch, 'title') && !Object.prototype.hasOwnProperty.call(patch, 'titleSetAtMs')) effective.titleSetAtMs = now
  if (Object.prototype.hasOwnProperty.call(patch, 'isArchived') && !Object.prototype.hasOwnProperty.call(patch, 'archiveSetAtMs')) effective.archiveSetAtMs = now
  for (const record of await listDesktopSessions({ env })) {
    if (record.cliSessionId !== sessionId || !record.storeFile) continue
    const next = { ...record }
    for (const key of allowed) {
      if (Object.prototype.hasOwnProperty.call(effective, key)) {
        if (key === 'titleSetAtMs' || key === 'archiveSetAtMs') next[key] = effective[key] ?? now
        else next[key] = effective[key]
      }
    }
    delete next.storeDir; delete next.storeFile
    try {
      const tmp = record.storeFile + '.tmp'
      await fs.writeFile(tmp, JSON.stringify(next, null, 1), { mode: 0o600 })
      await fs.rename(tmp, record.storeFile)
      updated += 1
    } catch {}
  }
  return { updated }
}

export async function tombstoneDesktopSessions(sessionId, { env = process.env, now = Date.now() } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return { removed: 0 }
  let removed = 0
  const tombstoned = []
  for (const dir of await desktopStoreDirs({ env })) {
    const local = path.join(dir, 'local_' + sessionId + '.json')
    try { await fs.access(local) } catch { continue }
    const tomb = path.join(dir, 'deleted_' + sessionId)
    try { await fs.access(tomb) } catch {
      try { await fs.writeFile(tomb, String(now), { mode: 0o600 }) } catch { continue }
    }
    try { await fs.unlink(local); removed += 1; tombstoned.push(tomb) } catch {}
  }
  return { removed, tombstoned }
}
