#!/usr/bin/env node
// claude-sdk-resume: open Claude Code's own /resume picker with SDK-origin
// sessions included. This only changes the entrypoint label of this child
// process; it does not edit Claude settings, transcripts, or the caller env.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NOTICE = 'claude-sdk-resume：仅在本次进程临时使用 CLAUDE_CODE_ENTRYPOINT=sdk-ts；仅用于恢复，不用于新建会话。'

export class UsageError extends Error {}

/** @param {string[]} argv */
export function planLaunch(argv) {
  if (argv.length === 0) return { args: ['--resume'] }
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true }
  if (argv[0] === '--resume') return { args: [...argv] } // permit --resume <id> and Claude's resume flags
  if (argv.length === 1 && UUID.test(argv[0])) return { args: ['--resume', argv[0]] }
  throw new UsageError('只接受无参数、会话 UUID，或 --resume …；不要用这个命令新建会话。')
}

export function usage() {
  return [
    'claude-sdk-resume — 临时显示并恢复 SDK 来源的 Claude Code 会话',
    '',
    '用法：',
    '  claude-sdk-resume                  打开 /resume 选择器（包含 sdk-* 会话）',
    '  claude-sdk-resume <session-id>     直接恢复指定会话',
    '  claude-sdk-resume --resume [id] [Claude 的 resume 参数…]',
    '',
    '仅在这个子进程临时设置 CLAUDE_CODE_ENTRYPOINT=sdk-ts；退出命令后自动失效。',
    '不会改 ~/.claude、不会改 transcript，也不改你平常启动 claude 的环境。',
    '这是非官方兼容入口，Claude Code 升级后可能失效；不要用它新建日常会话。',
  ].join('\n')
}

async function main() {
  let planned
  try { planned = planLaunch(process.argv.slice(2)) }
  catch (error) { console.error('claude-sdk-resume: ' + error.message + '\n\n' + usage()); process.exitCode = 2; return }
  if (planned.help) { console.log(usage()); return }
  if (process.env.CLAUDE_SDK_RESUME_QUIET !== '1') console.error(NOTICE)
  const bin = process.env.CLAUDE_SDK_RESUME_BIN || 'claude'
  const child = spawn(bin, planned.args, {
    stdio: 'inherit',
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
  })
  const forward = signal => { try { child.kill(signal) } catch {} }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => forward(signal))
  child.on('error', error => {
    if (error.code === 'ENOENT') console.error('找不到 claude 命令；请确认 PATH，或用 CLAUDE_SDK_RESUME_BIN 指定可执行文件。')
    else console.error('claude-sdk-resume: ' + error.message)
    process.exitCode = error.code === 'ENOENT' ? 127 : 1
  })
  child.on('exit', (code, signal) => {
    if (signal) process.exitCode = 128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal] || 0)
    else process.exitCode = code ?? 1
  })
}

let isMain = false
try { isMain = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch {}
if (isMain) {
  try { await main() }
  catch (error) { console.error('claude-sdk-resume: ' + (error?.message || error)); process.exitCode = 1 }
}
