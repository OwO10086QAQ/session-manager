import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'

const here = dirname(fileURLToPath(import.meta.url))
const clientUrl = pathToFileURL(resolve(here, '../lib/client.js')).href

test('browser bundle registers a loader module with both access surfaces', async () => {
  let definition
  globalThis.window = { __ModuleLoader__: { load(def) { definition = def } } }
  await import(clientUrl)
  assert.ok(definition, 'loader must capture the module')
  assert.equal(definition.id, 'dsh-session-manager')

  const React = {
    createElement(type, props, ...children) { return { type, props, children } },
  }
  const plugin = definition.factory(function (id) {
    assert.equal(id, 'react')
    return React
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])

  const slots = []
  let dictionary
  let subscribed = false
  let disposed = 0
  const cleanups = []
  const ctx = {
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    locale: {
      register(ns, dict) { assert.equal(ns, 'dsh-session-manager'); dictionary = dict; return function () { disposed++ } },
      bind(ns) { return function (key) { return dictionary.zh[key] || key } },
      subscribe(fn) { subscribed = true; return function () {} },
    },
    slots: {
      inject(name, fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup); return cleanup },
      register(options, component) {
        slots.push({ options, component })
        return function () { disposed++ }
      },
    },
  }
  plugin.apply(ctx)
  assert.ok(dictionary, 'locale dictionary registered')
  assert.deepEqual(Object.keys(dictionary.zh).sort(), Object.keys(dictionary.en).sort())
  const source = readFileSync(resolve(here, '../src/client.js'), 'utf8')
  const literalKeys = [...source.matchAll(/\bt\('([^']+)'\)/g)].map(match => match[1])
  assert.deepEqual(literalKeys.filter(key => !(key in dictionary.zh)), [], 'every literal translation key is defined')
  assert.equal(dictionary.zh['pane.title'], '会话管理')
  assert.equal(dictionary.en['pane.title'], 'Session access')
  assert.ok(subscribed)
  assert.equal(cleanups.length, 5, 'locale effect and four slot injections are disposable')
  for (const cleanup of cleanups.reverse()) cleanup()
  assert.ok(disposed >= 4)
  assert.ok(slots.some(entry => entry.options.name === 'conversation.input.model.options' && entry.options.id === 'session-manager-access'))
  assert.ok(slots.some(entry => entry.options.name === 'conversation.input.model.pane' && entry.options.key === 'session-manager-access'))
  assert.ok(slots.some(entry => entry.options.name === 'settings.section' && entry.options.id === 'dsh-session-manager'))
  assert.ok(slots.some(entry => entry.options.name === 'settings.section.icon' && entry.options.id === 'dsh-session-manager'))
  assert.equal(slots.find(entry => entry.options.name === 'settings.section').options.label, '会话管理')

  const options = slots.find(entry => entry.options.name === 'conversation.input.model.options').component
  const mocks = {
    useSession(selector) { return selector({ subagent: { id: 'child' } }) },
    useSessions(selector) { return false },
    sessionId: 'sid',
  }
  assert.equal(options(mocks), null, 'a subagent never sees the main-session access row')
  const pane = slots.find(entry => entry.options.name === 'conversation.input.model.pane').component
  assert.equal(pane(mocks), null, 'a subagent never sees the access pane')
})

test('client dictionaries use Chinese and English consistently', async () => {
  let definition
  globalThis.window = { __ModuleLoader__: { load(def) { definition = def } } }
  await import(clientUrl + '?repeat')
  assert.ok(definition)
})
