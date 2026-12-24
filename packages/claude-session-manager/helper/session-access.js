#!/usr/bin/env node
// User-invoked Claude Code slash-command helper. It changes only the current
// session's own user grant in the shared ledger; model tools cannot call it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { Ledger, defaultLedgerPath } from '../../core/src/ledger.js'
import { titleWithAccessMark } from '../../core/src/access-marks.js'
import { listSessions, renameSession } from '@anthropic-ai/claude-agent-sdk'

const USAGE = [
  '用法：/session-access [none|contact|manage]',
  '  不带参数：查看当前会话的档位',
  '  none：解除这个会话的全部授权来源',
  '  contact：联络（可请求其他主会话做事）',
  '  manage：管理（还能查看、创建、停止、恢复会话并转授）',
].join('\n')

function sessionFromAncestors() {
  let pid = process.ppid
  for (let i = 0; i < 12; i += 1) {
    try {
      const row = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'sessions', String(pid) + '.json'), 'utf8'))
      if (row && typeof row.sessionId === 'string' && row.sessionId) return row.sessionId
    } catch {}
    let next = ''
    try { next = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim() } catch {}
    if (!/^[0-9]+$/.test(next) || Number(next) <= 1 || Number(next) === pid) break
    pid = Number(next)
  }
  return ''
}

function currentSessionId() {
  return String(process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '').trim() || sessionFromAncestors()
}

async function titleFor(sid) {
  try {
    const rows = await listSessions({ limit: 1000 })
    const row = rows.find(candidate => candidate.sessionId === sid)
    return String(row?.customTitle || row?.summary || row?.firstPrompt || '').replace(/\s+/g, ' ').trim()
  } catch { return '' }
}

async function main(argv) {
  const args = argv.slice()
  let explicit = ''
  const at = args.indexOf('--session')
  if (at !== -1 && args[at + 1]) { explicit = args.splice(at, 2)[1] }
  if (args[0] === '--help' || args[0] === '-h' || args[0] === 'help') { console.log(USAGE); return }
  const sid = explicit || currentSessionId()
  if (!sid) { console.error('找不到当前 Claude Code 会话。请在 Claude Code 里调用 /session-access。'); process.exitCode = 2; return }
  const level = (args[0] || '').toLowerCase()
  const target = 'claude:' + sid
  const ledger = new Ledger({ path: defaultLedgerPath(process.env) })
  if (!level) {
    console.log('当前会话：' + target + '\n有效档位：' + (await ledger.levelOf(target)))
    console.log(USAGE)
    return
  }
  if (!['none', 'contact', 'manage'].includes(level)) { console.error('未知档位：' + level + '\n' + USAGE); process.exitCode = 2; return }
  let changed = false
  if (level === 'none') changed = (await ledger.revokeAllByUser({ target })).revoked > 0
  else changed = Boolean((await ledger.grantByUser(target, level)).changed)
  const base = await titleFor(sid)
  let titled = false
  if (base) {
    const wanted = titleWithAccessMark(base, level)
    if (wanted !== base) {
      try { await renameSession(sid, wanted); titled = true } catch (error) { console.error('档位已更新，但标题标记未写入：' + String(error?.message || error)); }
    } else { titled = true }
  }
  const effective = await ledger.levelOf(target)
  console.log('已设置：' + target + ' → ' + effective + (changed ? '' : '（没有变化）') + (titled ? '' : '（未改动标题）'))
}

try { await main(process.argv.slice(2)) } catch (error) { console.error('操作失败：' + String(error?.message || error)); process.exitCode = 1 }
