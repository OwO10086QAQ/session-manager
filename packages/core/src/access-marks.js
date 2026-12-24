// Visible title markers for sessions with an effective cross-session level.
// They are presentation only: grant checks always read the ledger, never a title.
export const ACCESS_TITLE_MARKS = Object.freeze({ contact: '💬 联络｜', manage: '🛡️ 管理｜' })
const MARKS = Object.values(ACCESS_TITLE_MARKS)

export function stripAccessTitleMark(title) {
  const text = String(title || '')
  for (const mark of MARKS) if (text.startsWith(mark)) return text.slice(mark.length)
  return text
}

export function titleWithAccessMark(title, level) {
  const base = stripAccessTitleMark(title)
  const mark = ACCESS_TITLE_MARKS[level]
  return mark ? mark + base : base
}
