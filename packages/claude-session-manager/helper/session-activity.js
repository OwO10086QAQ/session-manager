// Read Claude Code's per-process activity index (sessions/<pid>.json).
// It is only a safety signal: an index file can remain after the process is
// killed, so only entries whose PID is still alive count as an owner.
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(os.homedir(), '.claude')
}

export function isLiveProcess(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try { process.kill(n, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

export async function activeSessionIndex({ env = process.env, isAlive = isLiveProcess } = {}) {
  const dir = path.join(claudeConfigDir(env), 'sessions')
  let entries
  try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    let raw
    try { raw = await fs.readFile(path.join(dir, entry.name), 'utf8') } catch (error) { if (error?.code === 'ENOENT') continue; throw error }
    let row
    try { row = JSON.parse(raw) } catch { continue } // malformed entry cannot prove occupancy; a readable valid entry is required
    if (!row || typeof row !== 'object') continue
    const pid = Number(row.pid)
    if (!Number.isInteger(pid) || pid <= 0) continue
    let alive = false
    try { alive = Boolean(isAlive(pid)) } catch {}
    if (!alive) continue
    out.push({
      pid, sessionId: String(row.sessionId || ''), cwd: typeof row.cwd === 'string' ? row.cwd : '',
      entrypoint: typeof row.entrypoint === 'string' ? row.entrypoint : '',
      kind: typeof row.kind === 'string' ? row.kind : '',
      status: typeof row.status === 'string' ? row.status : '',
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : null,
    })
  }
  return out
}

export async function activeSessionOwners(sessionId, options = {}) {
  const wanted = String(sessionId || '').toLowerCase()
  if (!wanted) return []
  return (await activeSessionIndex(options)).filter(row => row.sessionId.toLowerCase() === wanted)
}
