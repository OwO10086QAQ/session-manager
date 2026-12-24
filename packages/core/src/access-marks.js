// Visible title markers for sessions with an effective cross-session level.
// They are presentation only: grant checks always read the ledger, never a title.
export const ACCESS_TITLE_MARKS = Object.freeze({ contact: 'C · ', manage: 'M · ' })
const MARKS = Object.values(ACCESS_TITLE_MARKS)
// The first emoji prefixes are stripped too, so titles migrate on the next sync.
const LEGACY_MARKS = ['🛡️ 管理｜', '🛡 管理｜', '💬 联络｜']

export function stripAccessTitleMark(title) {
  const text = String(title || '')
  for (const mark of MARKS.concat(LEGACY_MARKS)) if (text.startsWith(mark)) return text.slice(mark.length)
  return text
}

export function titleWithAccessMark(title, level) {
  const base = stripAccessTitleMark(title)
  const mark = ACCESS_TITLE_MARKS[level]
  return mark ? mark + base : base
}
