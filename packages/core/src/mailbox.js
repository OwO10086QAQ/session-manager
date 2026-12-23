import { promises as fs } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { defaultLedgerPath } from './ledger.js'

export const RUNTIMES = Object.freeze(['dsh', 'claude'])

/** Per-machine spool. Messages live here only until the destination host delivers them. */
export function defaultSessionManagerDir(env = process.env) {
  return dirname(defaultLedgerPath(env))
}

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 160) || 'unknown'
}

async function atomicWrite(path, value) {
  await fs.mkdir(dirname(path), { recursive: true })
  const tmp = path + '.tmp-' + process.pid + '-' + randomUUID()
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 })
  await fs.rename(tmp, path)
}

/**
 * Publish or refresh one session. Each session writes its own file so Claude's
 * several processes never overwrite one another's presence.
 */
export async function publishPresence(record, env = process.env) {
  if (!RUNTIMES.includes(record.runtime)) throw new Error('unknown runtime')
  if (!record.id) throw new Error('presence needs id')
  const path = join(defaultSessionManagerDir(env), 'presence', record.runtime, safeId(record.id) + '.json')
  const value = { runtime: record.runtime, id: record.id, rawId: record.rawId ?? null, title: record.title ?? null,
    cwd: record.cwd ?? null, live: record.live !== false, updatedAt: Date.now() }
  await atomicWrite(path, value)
  return value
}

export async function removePresence(runtime, id, env = process.env) {
  try { await fs.unlink(join(defaultSessionManagerDir(env), 'presence', runtime, safeId(id) + '.json')) } catch (e) { if (e.code !== 'ENOENT') throw e }
}

export async function readPresence(runtime, { env = process.env, maxAgeMs = 90000 } = {}) {
  const dir = join(defaultSessionManagerDir(env), 'presence', runtime)
  let names
  try { names = await fs.readdir(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const out = []
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const v = JSON.parse(await fs.readFile(join(dir, name), 'utf8'))
      if (v.runtime === runtime && typeof v.id === 'string' && now - v.updatedAt <= maxAgeMs) out.push(v)
    } catch {}
  }
  return out.sort((a, b) => (a.title || a.id).localeCompare(b.title || b.id))
}

/** Put one small JSON message on a runtime's spool. Returns the stored envelope. */
export async function enqueue(runtime, value, env = process.env) {
  if (!RUNTIMES.includes(runtime)) throw new Error('unknown runtime')
  const envelope = { ...value, id: value.id || 'env-' + randomUUID(), runtime, createdAt: value.createdAt || Date.now() }
  const path = join(defaultSessionManagerDir(env), 'mailbox', 'to-' + runtime, safeId(envelope.id) + '.json')
  await atomicWrite(path, envelope)
  return envelope
}

export async function listEnvelopes(runtime, env = process.env) {
  const dir = join(defaultSessionManagerDir(env), 'mailbox', 'to-' + runtime)
  let names
  try { names = await fs.readdir(dir) } catch (e) { if (e.code === 'ENOENT') return []; throw e }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const path = join(dir, name)
    try { out.push({ envelope: JSON.parse(await fs.readFile(path, 'utf8')), path }) } catch {}
  }
  return out.sort((a, b) => a.envelope.createdAt - b.envelope.createdAt)
}

/**
 * Atomically take one envelope out of the visible spool. Several live Claude
 * processes may poll the same queue; rename is the arbitration. A failed send
 * must call release() to put it back; a delivered one calls discard().
 */
export async function claim(runtime, path) {
  const work = path + '.work-' + process.pid + '-' + randomUUID()
  try { await fs.rename(path, work); return { path: work, discard: () => fs.unlink(work), release: () => fs.rename(work, path) } } catch (e) { if (e.code === 'ENOENT') return null; throw e }
}

export { atomicWrite }
