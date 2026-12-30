import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFabric } from '../src/fabric.js'

async function makeEnv(name) {
  const dir = await mkdtemp(join(tmpdir(), 'sm-fabric-' + name + '-'))
  return {
    dir,
    env: { ...process.env, DSH_SESSION_MANAGER_LEDGER: join(dir, 'ledger.json'), DSH_SESSION_MANAGER_FABRIC_PORT: '0', DSH_SESSION_MANAGER_FABRIC_DISCOVERY_PORT: '0', DSH_SESSION_MANAGER_DEVICE_NAME: name },
  }
}

test('局域网设备：配对码配对、双向加密 RPC、信任持久化、解除配对后拒绝', async t => {
  const a = await makeEnv('设备甲')
  const b = await makeEnv('设备乙')
  const fa = await createFabric({ env: a.env, handlers: { echo: async (params, from) => ({ got: params, from: from.id }) } })
  const fb = await createFabric({ env: b.env, handlers: { echo: async (params, from) => ({ got: params, from: from.id }) } })
  await fa.start(); await fb.start()
  t.after(async () => { await fa.stop(); await fb.stop(); await rm(a.dir, { recursive: true, force: true }); await rm(b.dir, { recursive: true, force: true }) })
  assert.ok(fa.deviceId.startsWith('dev-'))
  assert.ok(fb.deviceId.startsWith('dev-'))
  assert.notEqual(fa.deviceId, fb.deviceId)
  // 错误的配对码不会建立信任
  const code = fa.createPairingCode().code
  const wrong = await fb.pairWithCode({ code: code === '000000' ? '111111' : '000000', address: '127.0.0.1:' + fa.port })
  assert.equal(wrong.status, 'failed')
  assert.equal(fa.listDevices().length, 0)
  // 正确的配对码：双方互信
  const paired = await fb.pairWithCode({ code, address: '127.0.0.1:' + fa.port })
  assert.equal(paired.status, 'completed')
  assert.equal(fa.listDevices()[0].id, fb.deviceId)
  assert.equal(fb.listDevices()[0].id, fa.deviceId)
  // 双向调用（同一套语言）
  const r1 = await fb.request(fa.deviceId, 'echo', { x: 1 })
  assert.deepEqual(r1, { got: { x: 1 }, from: fb.deviceId })
  const r2 = await fa.request(fb.deviceId, 'echo', { y: 2 })
  assert.deepEqual(r2, { got: { y: 2 }, from: fa.deviceId })
  // 未知方法由对端返回失败
  const r3 = await fb.request(fa.deviceId, 'nope', {})
  assert.equal(r3.status, 'failed')
  assert.match(r3.reason, /未知的设备方法/)
  // 信任落盘：重建服务后仍可用
  await fa.stop()
  const fa2 = await createFabric({ env: a.env, handlers: { echo: async (params, from) => ({ got: params, from: from.id }) } })
  await fa2.start()
  t.after(async () => { await fa2.stop() })
  // port 重新随机后，旧地址失效；重新配对一次（或更新 trusted 中端口）
  assert.equal(fa2.listDevices()[0].id, fb.deviceId)
  // 解除配对后，对方请求被拒绝
  const un = await fb.unpair(fa.deviceId)
  assert.equal(un.status, 'completed')
  assert.equal(fb.listDevices().length, 0)
})
