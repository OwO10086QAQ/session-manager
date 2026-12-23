import { promises as fs } from 'node:fs'
import { Ledger } from '../../core/src/ledger.js'
import { publishPresence, removePresence, readPresence, enqueue, listEnvelopes, claim } from '../../core/src/mailbox.js'

// Claude Code mods cannot import Node built-ins. This helper is the only
// process allowed to touch the shared ledger or spool. It receives one JSON
// request on stdin and prints one JSON response on stdout. No model sees it.
let input = ''
for await (const chunk of process.stdin) input += chunk

async function dispatch(method, a) {
  const ledger = new Ledger()
  switch (method) {
    case 'ledger.levels': return { value: [...(await ledger.levels()).entries()] }
    case 'ledger.levelOf': return { value: await ledger.levelOf(a.key) }
    case 'ledger.listGrants': return { value: await ledger.listGrants(a.options || {}) }
    case 'ledger.listRequests': return { value: await ledger.listRequests() }
    case 'ledger.getRequest': return { value: await ledger.getRequest(a.id) }
    case 'ledger.createRequest': return { value: await ledger.createRequest(a.record) }
    case 'ledger.updateRequest': return { value: await ledger.updateRequest(a.id, a.patch, a.options || {}) }
    case 'ledger.grantBySession': return { value: await ledger.grantBySession(a.input) }
    case 'ledger.revokeBySession': return { value: await ledger.revokeBySession(a.input) }
    case 'ledger.grantByUser': return { value: await ledger.grantByUser(a.target, a.level) }
    case 'ledger.revokeByUser': return { value: await ledger.revokeByUser(a.options || {}) }
    case 'presence.publish': return { value: await publishPresence(a.record) }
    case 'presence.remove': return { value: await removePresence(a.runtime, a.id) }
    case 'presence.read': return { value: await readPresence(a.runtime, a.options || {}) }
    case 'mailbox.enqueue': return { value: await enqueue(a.runtime, a.value) }
    case 'mailbox.list': return { value: await listEnvelopes(a.runtime) }
    case 'mailbox.claim': {
      const hold = await claim(a.runtime, a.path)
      return { value: hold ? { workPath: hold.path } : null }
    }
    case 'mailbox.discard': await fs.unlink(a.workPath); return { value: true }
    case 'mailbox.release': await fs.rename(a.workPath, a.originalPath); return { value: true }
    default: throw new Error('unknown helper method: ' + method)
  }
}

let out
try {
  const call = JSON.parse(input)
  if (!call || typeof call.method !== 'string') throw new Error('helper needs {method, args}')
  const result = await dispatch(call.method, call.args || {})
  out = { ok: true, value: result.value === undefined ? null : result.value }
} catch (e) {
  out = { ok: false, error: { message: String(e?.message || e).slice(0, 600), code: e?.code || e?.name || null } }
}
process.stdout.write(JSON.stringify(out))
