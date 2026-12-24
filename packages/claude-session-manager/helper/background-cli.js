// Pure helpers for the official Claude Code background main-session path.
// The CLI owns the UUID of a --bg session; we parse its short id and look up
// the real sessionId from `claude agents --json`.
export const BACKGROUND_BOOT_PROMPT = '【会话管理 · 初始化】新主会话已创建。请只回复“就绪”，不要调用任何工具。'
// Claude Code's default inbound policy matches permission-mode classes. A
// manager-created session is bypass-class while a resumed interactive session
// may be prompting-class, so replies would be held until approval. Accept on
// this managed session only (via --settings), never in the user's global file.
export const CROSS_SESSION_INBOUND_SETTINGS = JSON.stringify({ crossSessionInbound: 'accept' })

export function buildBackgroundCreateArgs({ root, title, model, effort, permissionMode, bootPrompt = BACKGROUND_BOOT_PROMPT }) {
  const args = ['--bg', '--plugin-dir', root, '--settings', CROSS_SESSION_INBOUND_SETTINGS]
  if (title) args.push('--name', title)
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (permissionMode && permissionMode !== 'default') args.push('--permission-mode', permissionMode)
  if (permissionMode === 'bypassPermissions') args.push('--dangerously-skip-permissions')
  args.push(bootPrompt)
  return args
}

export function parseBackgrounded(stdout) {
  const line = String(stdout || '').split('\n').find(l => /backgrounded/i.test(l)) || ''
  const m = /backgrounded\s*·\s*([0-9a-f]+)/i.exec(line) || /\b([0-9a-f]{8})\b/i.exec(line)
  return m ? m[1].toLowerCase() : ''
}

export function backgroundAgentRow(rows, { shortId, sessionId } = {}) {
  if (!Array.isArray(rows)) return null
  if (shortId) { const byShort = rows.find(row => row?.id === shortId && row?.kind === 'background'); if (byShort) return byShort }
  if (sessionId) return rows.find(row => row?.sessionId === sessionId && row?.kind === 'background') || null
  return null
}

export function isBackgroundBusy(row) {
  return row?.state === 'working' || row?.status === 'busy'
}
