import test from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

// Claude Code installs a plugin by copying only its directory. This simulates
// that copy: no workspace node_modules and no sibling packages/core.
async function copiedPlugin(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sm-installed-plugin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const plugin = join(dir, 'session-manager')
  await cp(ROOT, plugin, {
    recursive: true,
    filter: (src) => !src.split('/').includes('node_modules'),
  })
  return { dir, plugin }
}

test('插件安装副本自带 helper-dist，无工作区依赖也能读写账本', async (t) => {
  const { dir, plugin } = await copiedPlugin(t)
  const ledger = join(dir, 'state', 'ledger.json')
  const env = { ...process.env, DSH_SESSION_MANAGER_LEDGER: ledger }
  const out = execFileSync(process.execPath, [join(plugin, 'helper-dist', 'rpc.js')], {
    env, encoding: 'utf8', timeout: 30000,
    input: JSON.stringify({ method: 'ledger.levelOf', args: { key: 'claude:missing' } }),
  })
  const answer = JSON.parse(out)
  assert.equal(answer.ok, true)
  assert.equal(answer.value, 'none')
})

test('helper-dist 的三个入口都是自包含 bundle，没有残留相对源码导入', async () => {
  for (const name of ['rpc.js', 'admin-daemon.js', 'session-access.js']) {
    const text = await readFile(new URL('../helper-dist/' + name, import.meta.url), 'utf8')
    assert.doesNotMatch(text, /from\s+["']\.\.?\//, name + ' still imports a relative source module')
    assert.doesNotMatch(text, /^import[^\n]*@anthropic-ai\/claude-agent-sdk/m, name + ' still imports the external SDK')
  }
})

test('安装副本里的 /sess 命令也能独立运行并给出插件未加载警告', async (t) => {
  const { dir, plugin } = await copiedPlugin(t)
  const env = { ...process.env, DSH_SESSION_MANAGER_LEDGER: join(dir, 'state', 'ledger.json'), CLAUDE_CONFIG_DIR: join(dir, 'claude') }
  await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true })
  const out = execFileSync(process.execPath, [join(plugin, 'helper-dist', 'session-access.js'), '--session', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'c'], {
    env, encoding: 'utf8', timeout: 30000,
  })
  assert.match(out, /没有在线心跳/)
  assert.match(out, /不会出现 session_task\/session_manage 工具/)
})
