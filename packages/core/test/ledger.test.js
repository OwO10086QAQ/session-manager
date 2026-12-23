import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Ledger, effectiveLevels } from '../src/ledger.js'

async function withLedger(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'session-manager-ledger-'))
  try { return await fn(new Ledger({ path: join(dir, 'ledger.json') })) }
  finally { await rm(dir, { recursive: true, force: true }) }
}

const A = 'dsh:a'; const B = 'dsh:b'; const C = 'dsh:c'; const D = 'dsh:d'

test('默认无权限，用户授权可以升级；用户可撤回', () => withLedger(async ledger => {
  assert.equal(await ledger.levelOf(A), 'none')
  await ledger.grantByUser(A, 'contact')
  assert.equal(await ledger.levelOf(A), 'contact')
  await ledger.grantByUser(A, 'manage')
  assert.equal(await ledger.levelOf(A), 'manage')
  await ledger.revokeByUser({ target: A })
  assert.equal(await ledger.levelOf(A), 'none')
}))

test('管理档可转授，不能授给自己，不能再传给无权链', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  await ledger.grantBySession({ from: B, to: C, level: 'contact' })
  assert.equal(await ledger.levelOf(C), 'contact')
  await assert.rejects(ledger.grantBySession({ from: C, to: D, level: 'contact' }), /only an effective manage/)
  await assert.rejects(ledger.grantBySession({ from: A, to: A, level: 'contact' }), /cannot change its own authority/)
}))

test('断链连带失效，用户直接授权不受影响', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantByUser(D, 'contact')
  await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  await ledger.grantBySession({ from: B, to: C, level: 'manage' })
  await ledger.revokeByUser({ target: A })
  const levels = await ledger.levels()
  assert.equal(levels.get(A), undefined)
  assert.equal(levels.get(B), undefined)
  assert.equal(levels.get(C), undefined)
  assert.equal(levels.get(D), 'contact')
}))

test('多条来源取最高，管理档撤回自己的转授不撤别人的', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantByUser(B, 'manage')
  await ledger.grantByUser(C, 'contact')
  await ledger.grantBySession({ from: A, to: C, level: 'manage' })
  assert.equal(await ledger.levelOf(C), 'manage')
  await ledger.revokeBySession({ from: A, to: C })
  assert.equal(await ledger.levelOf(C), 'contact')
  await assert.rejects(ledger.revokeBySession({ from: A, to: C }), /no active grant/)
  await assert.rejects(ledger.revokeBySession({ from: B, to: C }), /no active grant/)
}))

test('同来源重复授权不产生重复记录；升级会替换自己的旧记录', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  const first = await ledger.grantBySession({ from: A, to: B, level: 'contact' })
  const same = await ledger.grantBySession({ from: A, to: B, level: 'contact' })
  assert.equal(same.changed, false)
  assert.equal(same.grant.id, first.grant.id)
  const upgraded = await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  assert.equal(upgraded.changed, true)
  assert.equal(await ledger.levelOf(B), 'manage')
  const active = await ledger.listGrants({ target: B })
  assert.equal(active.length, 1)
  assert.equal(active[0].level, 'manage')
}))

test('授权与请求元数据落盘，无聊天正文字段', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  const id = 'req-1'
  const created = await ledger.createRequest({ id, from: A, fromTitle: '甲', to: B, toTitle: '乙', expectReply: true, message: 'SHOULD-NOT-BE-PERSISTED' })
  assert.equal(created.created, true)
  const again = await ledger.createRequest({ id, from: A, to: B })
  assert.equal(again.created, false)
  await ledger.updateRequest(id, { status: 'queued', anchorTurn: 4 })
  const request = await ledger.getRequest(id)
  assert.equal(request.anchorTurn, 4)
  assert.equal('message' in request, false)
  const text = await (await import('node:fs/promises')).readFile(ledger.path, 'utf8')
  assert.equal(text.includes('SHOULD-NOT-BE-PERSISTED'), false)
  assert.equal(text.includes('"body"'), false)
  const mode = (await stat(ledger.path)).mode & 0o777
  assert.equal(mode, 0o600)
}))

test('有效档位纯函数对断链、循环与普通联络都稳定', () => {
  const state = { version: 1, requests: [], grants: [
    { id: 'x', target: A, level: 'manage', granter: { kind: 'session', sessionId: B }, revokedAt: null },
    { id: 'y', target: B, level: 'manage', granter: { kind: 'session', sessionId: A }, revokedAt: null },
    { id: 'z', target: C, level: 'contact', granter: { kind: 'user' }, revokedAt: null },
  ] }
  const levels = effectiveLevels(state)
  assert.equal(levels.get(A), undefined)
  assert.equal(levels.get(B), undefined)
  assert.equal(levels.get(C), 'contact')
})

