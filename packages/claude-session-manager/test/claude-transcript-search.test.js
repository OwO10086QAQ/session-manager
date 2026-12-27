import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { searchClaudeTranscripts } from '../helper/claude-transcript-search.js'

test('Claude transcript search 搜正文（跳过 meta），返回最近匹配与 snippet', async t => {
  const base = await mkdtemp(path.join(tmpdir(), 'sm-tx-search-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  await mkdir(path.join(base, 'projects', 'p'), { recursive: true })
  const sid = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb'
  const lines = [
    { type: 'user', timestamp: '2026-12-27T01:00:00Z', message: { content: '旧问题：蓝莓在哪里' } },
    { type: 'user', isMeta: true, message: { content: 'meta 蓝莓不应被搜到' } },
    { type: 'assistant', timestamp: '2026-12-27T02:00:00Z', message: { content: [{ type: 'text', text: '最新回答：蓝莓在冰箱' }, { type: 'tool_use', name: 'x' }] } },
    { type: 'system', message: { content: '系统蓝莓不计' } },
  ]
  await writeFile(path.join(base, 'projects', 'p', sid + '.jsonl'), lines.map(x => JSON.stringify(x)).join('\n') + '\n')
  const hits = await searchClaudeTranscripts('蓝莓', { env: { ...process.env, CLAUDE_CONFIG_DIR: base } })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].sessionId, sid)
  assert.equal(hits[0].match_time, Date.parse('2026-12-27T02:00:00Z'))
  assert.match(hits[0].snippet, /最新回答：蓝莓在冰箱/)
  assert.deepEqual(await searchClaudeTranscripts('不存在XYZ', { env: { ...process.env, CLAUDE_CONFIG_DIR: base } }), [])
})
