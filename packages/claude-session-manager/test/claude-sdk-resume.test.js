import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, readFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { planLaunch, usage } from '../../../bin/claude-sdk-resume.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const wrapper = path.resolve(here, '../../../bin/claude-sdk-resume.js')
const id = '9989b0a1-eff0-4537-9e07-1a591b4d1153'

test('claude-sdk-resume: 只生成 resume 调用，拒绝当成普通 claude 启动', () => {
  assert.deepEqual(planLaunch([]), { args: ['--resume'] })
  assert.deepEqual(planLaunch([id]), { args: ['--resume', id] })
  assert.deepEqual(planLaunch(['--resume', id, '--ax-screen-reader']), { args: ['--resume', id, '--ax-screen-reader'] })
  assert.equal(planLaunch(['--help']).help, true)
  assert.match(usage(), /CLAUDE_CODE_ENTRYPOINT=sdk-ts/)
  assert.throws(() => planLaunch(['hello']), /只接受/)
  assert.throws(() => planLaunch(['--print', 'hi']), /只接受/)
})

test('claude-sdk-resume: 入口环境只传给子 claude，argv 是 --resume', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-sdk-resume-test-'))
  try {
    const fake = path.join(dir, 'claude')
    await writeFile(fake, ['#!/bin/sh','printf "%s" "$CLAUDE_CODE_ENTRYPOINT" > "$CAPTURE/entrypoint"','printf "%s\\n" "$@" > "$CAPTURE/args"','exit 0'].join('\n') + '\n')
    await chmod(fake, 0o755)
    const env = { ...process.env, PATH: dir + ':' + (process.env.PATH || ''), CAPTURE: dir, CLAUDE_SDK_RESUME_QUIET: '1' }
    delete env.CLAUDE_CODE_ENTRYPOINT
    const r = spawnSync(process.execPath, [wrapper], { env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(await readFile(path.join(dir, 'entrypoint'), 'utf8'), 'sdk-ts')
    assert.equal(await readFile(path.join(dir, 'args'), 'utf8'), '--resume\n')
    assert.equal(process.env.CLAUDE_CODE_ENTRYPOINT, undefined)
    const r2 = spawnSync(process.execPath, [wrapper, id], { env, encoding: 'utf8' })
    assert.equal(r2.status, 0, r2.stderr)
    assert.equal(await readFile(path.join(dir, 'args'), 'utf8'), '--resume\n' + id + '\n')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('claude-sdk-resume: 非 resume 参数在启动 claude 前就被拒绝', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-sdk-resume-test-'))
  try {
    const fake = path.join(dir, 'claude')
    await writeFile(fake, '#!/bin/sh\ntouch "$CAPTURE/called"\n', { mode: 0o755 })
    const env = { ...process.env, PATH: dir + ':' + (process.env.PATH || ''), CAPTURE: dir, CLAUDE_SDK_RESUME_QUIET: '1' }
    const r = spawnSync(process.execPath, [wrapper, '--print', 'hi'], { env, encoding: 'utf8' })
    assert.equal(r.status, 2)
    assert.match(r.stderr, /只接受无参数/)
    await assert.rejects(readFile(path.join(dir, 'called')))
  } finally { await rm(dir, { recursive: true, force: true }) }
})
