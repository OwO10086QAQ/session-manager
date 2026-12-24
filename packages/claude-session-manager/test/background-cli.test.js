import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBackgroundCreateArgs, parseBackgrounded, backgroundAgentRow, isBackgroundBusy, BACKGROUND_BOOT_PROMPT, CROSS_SESSION_INBOUND_SETTINGS } from '../helper/background-cli.js'

test('Claude 后台主会话参数：--bg/--name/--plugin-dir 与权限/模型参数，不带 --session-id', () => {
  const args = buildBackgroundCreateArgs({ root: '/p', title: '部门', model: 'm', effort: 'high', permissionMode: 'bypassPermissions' })
  assert.equal(args[0], '--bg')
  assert.deepEqual(args.slice(args.indexOf('--plugin-dir'), args.indexOf('--plugin-dir') + 2), ['--plugin-dir', '/p'])
  assert.equal(args[args.indexOf('--settings') + 1], CROSS_SESSION_INBOUND_SETTINGS)
  assert.deepEqual(JSON.parse(CROSS_SESSION_INBOUND_SETTINGS), { crossSessionInbound: 'accept' })
  assert.equal(args[args.indexOf('--name') + 1], '部门')
  assert.equal(args[args.indexOf('--model') + 1], 'm')
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.ok(args.includes('--permission-mode'))
  assert.ok(args.includes('--dangerously-skip-permissions'))
  assert.equal(args.at(-1), BACKGROUND_BOOT_PROMPT)
  assert.ok(!args.includes('--session-id'))
})

test('Claude 后台主会话参数：default 权限不传 CLI 不接受的 mode，普通模式不加危险跳过', () => {
  const args = buildBackgroundCreateArgs({ root: '/p', permissionMode: 'default' })
  assert.ok(!args.includes('--permission-mode'))
  assert.ok(!args.includes('--dangerously-skip-permissions'))
  const plan = buildBackgroundCreateArgs({ root: '/p', permissionMode: 'plan' })
  assert.equal(plan[plan.indexOf('--permission-mode') + 1], 'plan')
  assert.ok(!plan.includes('--dangerously-skip-permissions'))
})

test('解析 --bg 输出与 agents 行：只有 background 行算，busy=working/busy', () => {
  assert.equal(parseBackgrounded('backgrounded · ab12cd34 · 名称'), 'ab12cd34')
  assert.equal(parseBackgrounded('nothing here'), '')
  const rows = [{ id: 'ab12cd34', kind: 'interactive', sessionId: 'x' }, { id: 'ab12cd34', kind: 'background', sessionId: 's', state: 'working' }]
  assert.deepEqual(backgroundAgentRow(rows, { shortId: 'ab12cd34' }), rows[1])
  assert.deepEqual(backgroundAgentRow(rows, { sessionId: 's' }), rows[1])
  assert.equal(backgroundAgentRow(rows, { sessionId: 'nope' }), null)
  assert.equal(isBackgroundBusy(rows[1]), true)
  assert.equal(isBackgroundBusy({ state: 'done', status: 'idle' }), false)
  assert.equal(isBackgroundBusy({ state: 'blocked', status: 'idle' }), false)
})
