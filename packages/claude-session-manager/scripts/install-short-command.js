#!/usr/bin/env node
// Claude Code namespaces plugin commands (/session-manager:sess) and does not
// expose CLAUDE_PLUGIN_ROOT to command inline shell. Install the short `/sess`
// as a user-level command that points at this checkout absolute helper path.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const helper = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../helper/session-access.js')
const target = path.join(os.homedir(), '.claude', 'commands', 'sess.md')
const content = [
  '---',
  'description: 查看或设置本会话的跨会话档位（n 无 / c 联络 / m 管理）',
  'argument-hint: "[n|c|m]"',
  'allowed-tools: Bash(node:*)',
  '---',
  '!`node "' + helper + '" $ARGUMENTS`',
  '',
  '只根据上面的命令输出简短确认；不要调用其它工具，也不要自行更改授权。',
  '',
].join('\n')

await fs.mkdir(path.dirname(target), { recursive: true })
let existing = null
try { existing = await fs.readFile(target, 'utf8') } catch {}
if (existing !== null && existing !== content && !process.argv.includes('--force')) {
  console.error('已有不同的 ' + target + '；确认要覆盖时加 --force。')
  process.exit(1)
}
await fs.writeFile(target, content, { mode: 0o644 })
console.log('Installed ' + target + ' -> ' + helper)
