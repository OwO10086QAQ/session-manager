import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { desktopStoreDirs, listDesktopSessions, desktopFolderOf, registerDesktopSession, updateDesktopSession, tombstoneDesktopSessions } from '../helper/claude-desktop.js'

async function makeStore(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-desktop-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const dir = path.join(base, 'claude-code-sessions', 'account', 'org')
  await mkdir(dir, { recursive: true })
  const env = { ...process.env, CLAUDE_DESKTOP_DIR: base }
  return { base, dir, env }
}

test('Claude Desktop store：register 写 ccd local record，list 读取，update 标题/归档，tombstone 后移除', async t => {
  const { dir, env } = await makeStore(t)
  const sid = '11111111-2222-4333-8444-555555555555'
  const cwd = '/tmp'
  const r = await registerDesktopSession({ sessionId: sid, cwd, title: '桌面测试', permissionMode: 'acceptEdits', model: 'sonnet' }, { env, now: 1000 })
  assert.equal(r.registered, true)
  const file = path.join(dir, 'local_' + sid + '.json')
  const rec = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(rec.recordKind, 'ccd')
  assert.equal(rec.sessionId, 'local_' + sid)
  assert.equal(rec.cliSessionId, sid)
  assert.equal(rec.cwd, cwd)
  assert.equal(rec.folderPlace.cwd, cwd)
  assert.equal(rec.title, '桌面测试')
  assert.equal(rec.permissionMode, 'acceptEdits')
  assert.equal(rec.adoptedFromOtherSurface, true)
  const again = await registerDesktopSession({ sessionId: sid, cwd }, { env })
  assert.equal(again.registered, false)
  assert.equal(again.already, 1)
  const rows = await listDesktopSessions({ env })
  assert.equal(rows.length, 1)
  assert.equal(desktopFolderOf(rows[0]), rec.folderPlace.realPath)
  await updateDesktopSession(sid, { title: '新标题', isArchived: true }, { env, now: 2000 })
  const after = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(after.title, '新标题')
  assert.equal(after.titleSetAtMs, 2000)
  assert.equal(after.isArchived, true)
  assert.equal(after.archiveSetAtMs, 2000)
  const gone = await tombstoneDesktopSessions(sid, { env, now: 3000 })
  assert.equal(gone.removed, 1)
  assert.deepEqual(await readdir(dir), ['deleted_' + sid])
  assert.equal(await readFile(path.join(dir, 'deleted_' + sid), 'utf8'), '3000')
  assert.equal((await listDesktopSessions({ env })).length, 0)
})

test('Claude Desktop store：已有 deleted 墓碑时保留原时间，不会重新注册', async t => {
  const { dir, env } = await makeStore(t)
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  await writeFile(path.join(dir, 'deleted_' + sid), '12345')
  const r = await registerDesktopSession({ sessionId: sid, cwd: '/tmp' }, { env, now: 99999 })
  assert.equal(r.registered, false)
  assert.equal(r.skippedTombstone, 1)
  await writeFile(path.join(dir, 'local_' + sid + '.json'), JSON.stringify({ recordKind: 'ccd', sessionId: 'local_' + sid, cliSessionId: sid }))
  const out = await tombstoneDesktopSessions(sid, { env, now: 99999 })
  assert.equal(out.removed, 1)
  assert.equal(await readFile(path.join(dir, 'deleted_' + sid), 'utf8'), '12345')
})

test('Claude Desktop store：两个 app store 时只取最近活跃的（Claude-3p），不混旧 Claude 数据', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-desktop-active-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const oldDir = path.join(base, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'a', 'o')
  const newDir = path.join(base, 'Library', 'Application Support', 'Claude-3p', 'claude-code-sessions', 'a', 'o')
  await mkdir(oldDir, { recursive: true }); await mkdir(newDir, { recursive: true })
  const rec = sid => JSON.stringify({ recordKind: 'ccd', sessionId: 'local_' + sid, cliSessionId: sid })
  const oldFile = path.join(oldDir, 'local_' + '11111111-1111-4111-8111-111111111111' + '.json')
  const newFile = path.join(newDir, 'local_' + '22222222-2222-4222-8222-222222222222' + '.json')
  await writeFile(oldFile, rec('11111111-1111-4111-8111-111111111111'))
  await writeFile(newFile, rec('22222222-2222-4222-8222-222222222222'))
  const oldTime = new Date(Date.now() - 86400000)
  await (await import('node:fs/promises')).utimes(oldFile, oldTime, oldTime)
  const env = { ...process.env, HOME: base }; delete env.CLAUDE_DESKTOP_DIR
  const rows = await listDesktopSessions({ env })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].cliSessionId, '22222222-2222-4222-8222-222222222222')
})
