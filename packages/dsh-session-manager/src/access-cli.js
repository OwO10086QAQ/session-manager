#!/usr/bin/env node
// 用户本人的本机授权入口。模型工具不能调用此文件；它直接改共同账本。
import { Ledger, defaultLedgerPath, LEVELS } from '../../core/src/ledger.js'

const USAGE = [
  '用法：dsh-session-manager-access <command> [args]',
  '',
  '  grant <会话ID> <contact|manage>   用户授予联络或管理档（可省略 dsh: 前缀）',
  '  revoke <会话ID>                 撤回你直接给这个会话的授权（不撤回会话转授）',
  '  revoke --grant <授权ID>         撤回你直接给出的某一条授权',
  '  list [--json]                   查看账本里的授权和有效档位',
  '',
  '环境变量 DSH_SESSION_MANAGER_LEDGER 可覆盖账本路径；默认 ' + defaultLedgerPath(process.env),
].join('\n')

function usage() { console.error(USAGE); process.exitCode = 2 }
function fail(message) { console.error(message); process.exitCode = 1 }
function normalizeKey(value) {
  const text = String(value).trim()
  if (!text) throw new Error('会话 ID 不能为空')
  if (text !== 'user' && text.includes(':')) return text
  return 'dsh:' + text
}
function json(value) { process.stdout.write(JSON.stringify(value, null, 2) + '\n') }

async function main(argv) {
  const [command, ...rest] = argv
  const ledger = new Ledger({ path: defaultLedgerPath(process.env) })
  if (!command || command === '--help' || command === '-h' || command === 'help') { usage(); return }
  if (command === 'list') {
    const state = await ledger.read()
    const filtered = await ledger.listGrants({ includeRevoked: rest.includes('--all') })
    const levels = await ledger.levels()
    json({ ledger: ledger.path, effective_levels: Object.fromEntries(levels), grants: filtered, pending_requests: state.requests.filter(r => ['queued','anchored','accepted'].includes(r.status)).length })
    return
  }
  if (command === 'grant') {
    const [targetArg, level] = rest
    if (!targetArg || !LEVELS.includes(level)) { usage(); throw new Error('grant 需要 <会话ID> <contact|manage>') }
    const target = normalizeKey(targetArg)
    const result = await ledger.grantByUser(target, level)
    json({ ledger: ledger.path, changed: result.changed, target, level, grant_id: result.grant.id })
    return
  }
  if (command === 'revoke') {
    let grantId, targetArg
    if (rest[0] === '--grant') { grantId = rest[1]; if (!grantId) { usage(); throw new Error('revoke --grant 需要授权 ID') } }
    else { targetArg = rest[0]; if (!targetArg) usage() }
    const result = await ledger.revokeByUser(grantId === undefined ? { target: normalizeKey(targetArg) } : { grantId })
    json({ ledger: ledger.path, revoked: result.revoked, ...(targetArg ? { target: normalizeKey(targetArg) } : { grant_id: grantId }) })
    return
  }
  usage()
}

main(process.argv.slice(2)).catch(error => { fail('操作失败：' + (error?.message || String(error))) })
