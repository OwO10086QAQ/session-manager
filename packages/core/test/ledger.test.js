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
  let request = await ledger.getRequest(id)
  assert.equal(request.anchorTurn, 4)
  assert.equal('message' in request, false)
  // 完成回复要能落盘（跨设备调用方靠它拿 reply）；消息正文仍不落盘。
  await ledger.updateRequest(id, { status: 'completed', finishedAt: 99, reason: null, reply: 'final answer' })
  request = await ledger.getRequest(id)
  assert.equal(request.status, 'completed')
  assert.equal(request.reply, 'final answer')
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

test('用户可逐条收回管理会话转授的任意授权，其他来源不受影响', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantByUser(B, 'contact')
  const fromA = await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  const fromUser = (await ledger.listGrants({ target: B })).find(grant => grant.source.kind === 'user')
  assert.equal(await ledger.levelOf(B), 'manage')
  assert.deepEqual((await ledger.revokeAnyByUser({ grantId: fromA.grant.id })).revoked, 1)
  assert.equal(await ledger.levelOf(B), 'contact')
  assert.equal((await ledger.listGrants({ target: B })).some(grant => grant.id === fromUser.id), true)
  assert.equal((await ledger.revokeAnyByUser({ grantId: fromA.grant.id })).revoked, 0)
  await assert.rejects(ledger.revokeAnyByUser({}), /grantId is required/)
}))

test('选择无会收回一个会话的全部来源，普通用户 direct 授权也可撤', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantByUser(B, 'contact')
  await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  assert.equal(await ledger.levelOf(B), 'manage')
  const revoked = await ledger.revokeAllByUser({ target: B })
  assert.equal(revoked.revoked, 2)
  assert.equal(await ledger.levelOf(B), 'none')
  assert.equal(await ledger.levelOf(A), 'manage')
  assert.equal((await ledger.revokeAllByUser({ target: B })).revoked, 0)
  const activeB = await ledger.listGrants({ target: B })
  assert.equal(activeB.length, 0)
}))

test('收回其他来源只留下用户选择的档位，不碰其他目标', () => withLedger(async ledger => {
  await ledger.grantByUser(A, 'manage')
  await ledger.grantByUser(B, 'contact')
  await ledger.grantBySession({ from: A, to: B, level: 'manage' })
  await ledger.grantBySession({ from: A, to: C, level: 'contact' })
  const lowered = await ledger.grantByUser(B, 'contact')
  assert.equal(lowered.changed, false)
  assert.equal(await ledger.levelOf(B), 'manage')
  assert.equal((await ledger.revokeDelegatedByUser({ target: B })).revoked, 1)
  assert.equal(await ledger.levelOf(B), 'contact')
  assert.equal(await ledger.levelOf(C), 'contact')
  const activeB = await ledger.listGrants({ target: B })
  assert.equal(activeB.length, 1)
  assert.equal(activeB[0].source.kind, 'user')
}))

test('设备级信任的授权：grantByDevice 生效且可被设备自己 revoke；用户可覆盖', async () => {
  await withLedger(async ledger => {
    const out = await ledger.grantByDevice({ deviceId: 'dev-x', to: D, level: 'manage', sourceSession: 'device:dev-x:dsh:remote' })
    assert.equal(out.changed, true)
    assert.equal((await ledger.levels()).get(D), 'manage', '设备授予的档位立即生效')
    const grants = await ledger.listGrants({ target: D })
    assert.equal(grants.find(g => g.id === out.grant.id).source.deviceId, 'dev-x')
    await assert.rejects(() => ledger.revokeByDevice({ deviceId: 'dev-y', to: D }), /no active grant/)
    const revoked = await ledger.revokeByDevice({ deviceId: 'dev-x', to: D })
    assert.equal(revoked.revoked, 1)
    assert.equal((await ledger.levels()).get(D) || 'none', 'none')
    await ledger.grantByDevice({ deviceId: 'dev-x', to: C, level: 'contact' })
    await ledger.grantByUser(C, 'manage')
    assert.equal((await ledger.levels()).get(C), 'manage')
  })
})
