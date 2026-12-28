import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Ledger } from '../../core/src/ledger.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const serverPath = path.join(repoRoot, 'packages/claude-session-manager/helper-dist/mcp-server.js')

async function makeEnv(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-mcp-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const ledgerPath = path.join(base, 'ledger.json')
  const desktopDir = path.join(base, 'desktop')
  const storeDir = path.join(desktopDir, 'claude-code-sessions', 'account', 'org')
  await mkdir(storeDir, { recursive: true })
  const cliSid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  const hostSid = 'local_11111111-2222-4333-8444-555555555555'
  await writeFile(path.join(storeDir, 'local_' + hostSid.slice(6) + '.json'), JSON.stringify({ recordKind: 'ccd', sessionId: hostSid, cliSessionId: cliSid, cwd: '/work/demo', title: '演示' }))
  return { base, ledgerPath, desktopDir, cliSid, hostSid }
}

function startServer(env) {
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''
  const waiters = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1)
      if (!line.trim()) continue
      let msg; try { msg = JSON.parse(line) } catch { continue }
      if (msg.id !== undefined && waiters.has(msg.id)) { const w = waiters.get(msg.id); waiters.delete(msg.id); w(msg) }
    }
  })
  let nextId = 1
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error('MCP 超时：' + method)) }, 15000)
    waiters.set(id, msg => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
  const notify = method => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n')
  return { child, request, notify, stop: () => { try { child.kill('SIGKILL') } catch {} } }
}

test('MCP server：桌面身份映射（local_ → cliSessionId）、按授权给工具、工具调用鉴权', async t => {
  const { ledgerPath, desktopDir, cliSid, hostSid } = await makeEnv(t)
  const ledger = new Ledger({ path: ledgerPath })
  await ledger.grantByUser('claude:' + cliSid, 'contact')
  const s = startServer({ DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_DESKTOP_DIR: desktopDir, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p', CLAUDE_CODE_HOST_SESSION_ID: hostSid })
  t.after(() => s.stop())
  const init = await s.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  assert.equal(init.result.serverInfo.name, 'session-manager-mcp')
  assert.equal(init.result.capabilities.tools.listChanged, true)
  s.notify('notifications/initialized')
  const list = await s.request('tools/list', {})
  const names = list.result.tools.map(x => x.name).sort()
  assert.deepEqual(names, ['session_task', 'session_workspaces'])
  const denied = await s.request('tools/call', { name: 'session_manage', arguments: { action: 'status' } })
  assert.match(JSON.parse(denied.result.content[0].text).reason, /没有「管理」授权/)
})

test('MCP server：未授权会话看不到工具；非桌面入口保持被动（CLI 仍用 mods）', async t => {
  const { ledgerPath, desktopDir } = await makeEnv(t)
  const noGrant = startServer({ DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_DESKTOP_DIR: desktopDir, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p', CLAUDE_CODE_HOST_SESSION_ID: 'local_99999999-8888-4777-8666-555555555555' })
  t.after(() => noGrant.stop())
  await noGrant.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  const none = await noGrant.request('tools/list', {})
  assert.equal(none.result.tools.length, 0)
  noGrant.stop()
  const cli = startServer({ DSH_SESSION_MANAGER_LEDGER: ledgerPath, CLAUDE_DESKTOP_DIR: desktopDir, CLAUDE_CODE_ENTRYPOINT: 'cli' })
  t.after(() => cli.stop())
  await cli.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } })
  const passive = await cli.request('tools/list', {})
  assert.equal(passive.result.tools.length, 0)
})
