#!/usr/bin/env node
// 微信调试通道：不经过真实微信，直接在当前微信连接（link）上模拟一条用户消息。
// 走的是与真实入站消息完全相同的处理链路；回复写入本地调试出站日志。
//
//   node wechat-debug.mjs send "你好" [--timeout 120]
//   node wechat-debug.mjs status
//   node wechat-debug.mjs tail 20
//   node wechat-debug.mjs reset-capture
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const dataDir = process.env.DSH_WECHAT_LINK_DIR || join(home, 'integrations', 'dsh-wechat-link')
const debugDir = join(dataDir, 'debug')
const inboxDir = join(debugDir, 'inbox')
const outboxFile = join(debugDir, 'outbox.jsonl')
const ledgerFile = join(home, 'session-manager', 'ledger.json')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function argValue(argv, name, fallback) {
  const i = argv.indexOf(name)
  if (i >= 0 && argv[i + 1] !== undefined) return argv[i + 1]
  return fallback
}

async function readOutbox() {
  let text = ''
  try { text = await fs.readFile(outboxFile, 'utf8') } catch { return [] }
  return text.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
}

async function status() {
  let link = null
  try { link = JSON.parse(await fs.readFile(ledgerFile, 'utf8'))?.links?.wechat || null } catch {}
  const target = link?.target || null
  console.log(JSON.stringify({
    target: target ? { id: target.id, title: target.title, runtime: target.runtime, cwd: target.cwd, workspace: target.workspace } : null,
    updatedAt: link?.updatedAt || null,
    hasAccount: await fs.access(join(dataDir, 'account.json')).then(() => true, () => false),
  }, null, 2))
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0] || 'help'
  if (command === 'status') { await status(); return }
  if (command === 'tail') {
    const n = Number(argv[1]) || 20
    const rows = await readOutbox()
    for (const row of rows.slice(-n)) console.log(JSON.stringify(row))
    return
  }
  if (command === 'reset-capture') {
    await fs.mkdir(inboxDir, { recursive: true, mode: 0o700 })
    await fs.writeFile(join(inboxDir, 'reset-' + randomUUID() + '.json'), JSON.stringify({ resetCapture: true }))
    console.log('调试捕获窗口已重置。')
    return
  }
  if (command !== 'send') {
    console.log('用法：\n  wechat-debug.mjs send "<文字>" [--timeout 120]\n  wechat-debug.mjs status\n  wechat-debug.mjs tail [n]\n  wechat-debug.mjs reset-capture')
    process.exitCode = 1
    return
  }
  const text = argv.slice(1).filter((value, i, all) => {
    const prev = all[i - 1]
    return prev !== '--timeout'
  }).filter(value => !String(value).startsWith('--timeout')).join(' ').trim()
  if (!text) { console.error('缺少要发送的文字。'); process.exitCode = 1; return }
  const timeoutSec = Number(argValue(argv, '--timeout', '300'))
  const id = 'dbg-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8)
  const startedAt = Date.now()
  await fs.mkdir(inboxDir, { recursive: true, mode: 0o700 })
  // 先记录本次发送前已经存在的出站条数，之后只看新增行。
  const beforeCount = (await readOutbox()).length
  const tmp = join(inboxDir, id + '.tmp')
  const file = join(inboxDir, id + '.json')
  await fs.writeFile(tmp, JSON.stringify({ id, text, at: startedAt }))
  await fs.rename(tmp, file)
  console.log('[debug] 已发送给当前微信连接：' + text + '\n[debug] 等待答复（' + timeoutSec + ' 秒）…')
  const deadline = Date.now() + timeoutSec * 1000
  let printed = 0
  while (Date.now() < deadline) {
    await sleep(250)
    const rows = await readOutbox()
    for (const row of rows.slice(beforeCount + printed)) {
      printed += 1
      if (row.id !== id && !(row.kind === 'push' && Number(row.at) >= startedAt - 1000)) continue
      const label = row.kind === 'push' ? '推送' : row.kind === 'steered' ? '插话' : (row.kind === 'reply' ? '回复' : row.kind)
      console.log('\n[' + label + ']\n' + row.text)
      if (row.kind === 'reply' && row.id === id) return
      if (row.kind === 'steered' && row.id === id) return
    }
  }
  console.error('\n[debug] 等待超时；消息已投递，后续答复仍会写进 outbox：' + outboxFile)
  process.exitCode = 2
}

await main()
