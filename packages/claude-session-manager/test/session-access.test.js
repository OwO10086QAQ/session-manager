import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Ledger } from '../../core/src/ledger.js'
import { publishPresence } from '../../core/src/mailbox.js'

const run = promisify(execFile)
const HELPER = fileURLToPath(new URL('../helper/session-access.js', import.meta.url))
const SID = '11111111-2222-4333-8444-555555555555'

async function runAccess(env, args) {
  const { stdout, stderr } = await run(process.execPath, [HELPER, ...args], {
    env, timeout: 30000, encoding: 'utf8',
  })
  return stdout + stderr
}

test('未加载插件时 /sess c 明确警告：授权已保存但本会话不会出现工具', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-sess-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.json')
  const env = { ...process.env, DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_CONFIG_DIR: join(dir, 'claude') }
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true })

  const out = await runAccess(env, ['--session', SID, 'c'])
  assert.match(out, /已设置：claude:11111111-2222-4333-8444-555555555555 → contact/)
  assert.match(out, /未检测到 session-manager 插件在本会话中运行/)
  assert.match(out, /不会出现 session_task\/session_manage 工具/)
  assert.match(out, /--plugin-dir/)
  const ledger = new Ledger({ path: ledgerPath })
  assert.equal(await ledger.levelOf('claude:' + SID), 'contact')
})

test('插件心跳存在时 /sess m 不再出现误导警告，且不带参数查看也会判断', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-sess-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.json')
  const env = { ...process.env, DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_CONFIG_DIR: join(dir, 'claude') }
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true })
  await publishPresence({ runtime: 'claude', id: 'claude:' + SID, rawId: SID, title: null, cwd: '/tmp' }, env)

  const set = await runAccess(env, ['--session', SID, 'm'])
  assert.match(set, /→ manage/)
  assert.doesNotMatch(set, /未检测到 session-manager 插件/)

  const view = await runAccess(env, ['--session', SID])
  assert.match(view, /有效档位：manage/)
  assert.doesNotMatch(view, /未检测到 session-manager 插件/)
})

test('/sess n 收回时即使插件未加载也不显示“工具不会出现”的警告', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'sm-sess-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ledgerPath = join(dir, 'ledger.json')
  const env = { ...process.env, DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_CONFIG_DIR: join(dir, 'claude') }
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true })
  const ledger = new Ledger({ path: ledgerPath })
  await ledger.grantByUser('claude:' + SID, 'contact')

  const out = await runAccess(env, ['--session', SID, 'n'])
  assert.match(out, /→ none/)
  assert.doesNotMatch(out, /未检测到 session-manager 插件/)
  assert.equal(await ledger.levelOf('claude:' + SID), 'none')
})
