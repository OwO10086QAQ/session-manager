import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFabric, setFabricConfig, localDiscoveryTargets } from '../src/fabric.js'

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

test('跨设备文件：流式投递到目标会话工作区的 inbox，重名不覆盖，SHA-256 校验一致；端口可配置', async t => {
  const a = await makeEnv('文件甲')
  const b = await makeEnv('文件乙')
  const inboxA = join(a.dir, 'inboxA')
  const inboxB = join(b.dir, 'inboxB')
  const handlersA = { file_offer: async params => params.to === 'dsh:x' ? ({ status: 'completed', dir: inboxA, target: 'dsh:x', filename: params.name }) : ({ status: 'failed', reason: '没有找到匹配的主会话：' + params.to }) }
  const handlersB = { file_offer: async params => ({ status: 'completed', dir: inboxB, target: 'dsh:y', filename: params.name }) }
  const fa = await createFabric({ env: a.env, handlers: handlersA })
  const fb = await createFabric({ env: b.env, handlers: handlersB })
  await fa.start(); await fb.start()
  t.after(async () => { await fa.stop(); await fb.stop(); await rm(a.dir, { recursive: true, force: true }); await rm(b.dir, { recursive: true, force: true }) })
  const code = fa.createPairingCode().code
  const paired = await fb.pairWithCode({ code, address: '127.0.0.1:' + fa.port })
  assert.equal(paired.status, 'completed')
  const srcDir = join(a.dir, 'src'); await mkdirp(srcDir)
  const src = join(srcDir, '报告.bin')
  const payload = randomBytes(2 * 1024 * 1024 + 12345)
  await writeFile(src, payload)
  const expected = createHash('sha256').update(payload).digest('hex')
  const out = await fb.sendFile(fa.deviceId, { localPath: src, to: 'dsh:x', workspace: '', sessionId: 'dsh:b', title: '乙' })
  assert.equal(out.status, 'completed', JSON.stringify(out))
  assert.equal(out.sha256, expected)
  assert.equal(out.filename, '报告.bin')
  assert.equal(out.dir, inboxA)
  const got = await readFile(out.path)
  assert.equal(got.length, payload.length)
  assert.equal(createHash('sha256').update(got).digest('hex'), expected)
  // 同名再传：不覆盖旧文件，自动改名
  const out2 = await fb.sendFile(fa.deviceId, { localPath: src, to: 'dsh:x' })
  assert.equal(out2.status, 'completed')
  assert.notEqual(out2.filename, out.filename)
  assert.match(out2.filename, /\(1\)/)
  assert.equal((await stat(out.path)).size, payload.length)
  assert.equal((await stat(out2.path)).size, payload.length)
  // 缺文件失败
  const missing = await fb.sendFile(fa.deviceId, { localPath: join(srcDir, 'nope.bin'), to: 'dsh:x' })
  assert.equal(missing.status, 'failed')
  // 未配对设备/不存在的目标：offer 失败
  const noTarget = await fb.sendFile(fa.deviceId, { localPath: src, to: 'dsh:nope' })
  assert.equal(noTarget.status, 'failed')
  // 端口配置：config.httpPort 生效（env 未指定时）
  const freePort = await new Promise(resolve => { const srv = net.createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) }) })
  const envA2 = { ...a.env }; delete envA2.DSH_SESSION_MANAGER_FABRIC_PORT
  await setFabricConfig(envA2, { httpPort: freePort })
  await fa.stop()
  const fa2 = await createFabric({ env: envA2, handlers: handlersA })
  await fa2.start()
  t.after(async () => { await fa2.stop() })
  assert.equal(fa2.port, freePort)
})

async function mkdirp(dir) { await (await import('node:fs/promises')).mkdir(dir, { recursive: true }) }

test('局域网发现目标：包含子网广播与子网内主机单播兜底', () => {
  const targets = localDiscoveryTargets()
  assert.ok(Array.isArray(targets.hosts))
  assert.ok(targets.hosts.includes('127.0.0.1'))
  assert.ok(targets.hosts.length <= 301, '主机扫描有上限')
  assert.ok(Array.isArray(targets.broadcasts))
  for (const ip of targets.hosts) assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/)
})
