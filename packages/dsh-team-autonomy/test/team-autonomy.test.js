import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/index.js'

function harness() {
  const root = { id: 'root' }
  const child = { id: 'child' }
  const disabled = { id: 'disabled' }
  let enabled = false
  let registry
  const ctx = {
    subagents: { rootOf(agent) { return agent === child ? root : agent } },
    agentTeams: {
      isEnabled(agent) { assert.equal(agent, root); return enabled },
      async setEnabled(agent, value) { assert.equal(agent, root); enabled = value },
    },
    tools: { include(value) { registry = value } },
    effect(fn) { fn() },
  }
  apply(ctx)
  return { root, child, disabled, registry, isEnabled: () => enabled }
}

test('root always sees team_mode and decides its own Team state', async () => {
  const h = harness()
  assert.deepEqual(h.registry.getAll(h.root).map(t => t.name), ['team_mode'])
  assert.equal((await h.registry.get('team_mode', h.root).execute({}, { agent: h.root })).enabled, false)
  const on = await h.registry.get('team_mode', h.root).execute({ enabled: true }, { agent: h.root })
  assert.equal(on.status, 'completed')
  assert.equal(on.changed, true)
  assert.equal(h.isEnabled(), true)
  const off = await h.registry.get('team_mode', h.root).execute({ enabled: false }, { agent: h.root })
  assert.equal(off.changed, true)
  assert.equal(h.isEnabled(), false)
})

test('a subagent sees no switch and cannot call it', async () => {
  const h = harness()
  assert.deepEqual(h.registry.getAll(h.child), [])
  assert.equal(h.registry.get('team_mode', h.child), undefined)
  const refused = await h.registry.get('team_mode', h.root).execute({ enabled: true }, { agent: h.child })
  assert.equal(refused.status, 'forbidden')
  assert.equal(h.isEnabled(), false)
})

test('an omitted enabled is only a status read; invalid input never mutates', async () => {
  const h = harness()
  const tool = h.registry.get('team_mode', h.root)
  assert.equal((await tool.execute({}, { agent: h.root })).enabled, false)
  assert.equal((await tool.execute({ enabled: 'yes' }, { agent: h.root })).status, 'failed')
  assert.equal((await tool.execute({ enabled: true, extra: 1 }, { agent: h.root })).status, 'failed')
  assert.equal(h.isEnabled(), false)
})
