import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { activeSessionOwners, claudeConfigDir, isLiveProcess } from '../helper/session-activity.js'

test('Claude 活动索引：只把同一会话且 PID 仍活的记录算作占用', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-activity-test-'))
  try {
    const sessions = path.join(dir, 'sessions')
    await mkdir(sessions)
    const alive = new Set([111, 222])
    await writeFile(path.join(sessions, '111.json'), JSON.stringify({ pid: 111, sessionId: 'target', cwd: '/work', entrypoint: 'cli', kind: 'interactive', status: 'idle', updatedAt: 12 }))
    await writeFile(path.join(sessions, '222.json'), JSON.stringify({ pid: 222, sessionId: 'target', cwd: '/work', entrypoint: 'cli' }))
    await writeFile(path.join(sessions, '333.json'), JSON.stringify({ pid: 333, sessionId: 'target', cwd: '/work' })) // stale PID
    await writeFile(path.join(sessions, '444.json'), JSON.stringify({ pid: 111, sessionId: 'other', cwd: '/work' }))
    await writeFile(path.join(sessions, 'broken.json'), '{not json')
    const owners = await activeSessionOwners('target', { env: { CLAUDE_CONFIG_DIR: dir }, isAlive: pid => alive.has(pid) })
    assert.deepEqual(owners.map(o => o.pid), [111, 222])
    assert.equal(owners[0].cwd, '/work')
    assert.equal(owners[0].entrypoint, 'cli')
    assert.equal(owners[0].updatedAt, 12)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('Claude 活动索引：目录不存在时不报错；本进程 PID 被认作存活', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-activity-test-'))
  try {
    assert.deepEqual(await activeSessionOwners('target', { env: { CLAUDE_CONFIG_DIR: dir } }), [])
    assert.equal(isLiveProcess(process.pid), true)
    assert.equal(claudeConfigDir({ CLAUDE_CONFIG_DIR: dir }), dir)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
test('Claude 活动索引：条目读不了时抛错，调用方不能当作无占用放行', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-activity-test-'))
  const file = path.join(dir, 'sessions', 'owner.json')
  try {
    await mkdir(path.dirname(file))
    await writeFile(file, JSON.stringify({ pid: process.pid, sessionId: 'target' }))
    await chmod(file, 0o000)
    await assert.rejects(activeSessionOwners('target', { env: { CLAUDE_CONFIG_DIR: dir } }), error => error?.code === 'EACCES')
  } finally { await chmod(file, 0o600).catch(() => {}); await rm(dir, { recursive: true, force: true }) }
})
