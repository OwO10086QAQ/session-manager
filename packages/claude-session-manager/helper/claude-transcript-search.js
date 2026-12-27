// Metadata-only Claude search could not find anything said in a conversation.
// This scans the CLI transcript (.jsonl) text blocks for a recent match. It is
// deliberately simple: no persistent index; scan results are capped and sorted
// by the event timestamp. Claude Code has no official full-text search API.
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { claudeConfigDir } from './session-activity.js'

function textOf(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim()
}

function eventText(event) {
  if (!event || event.isMeta === true || event.isSidechain === true) return ''
  if (event.type !== 'user' && event.type !== 'assistant') return ''
  return textOf(event.message)
}

function snippetAround(text, query) {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return ''
  const start = Math.max(0, at - 60)
  const end = Math.min(text.length, at + query.length + 140)
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '')
}

export async function searchClaudeTranscripts(query, { env = process.env, limit = 100 } = {}) {
  const q = typeof query === 'string' ? query.trim() : ''
  if (!q) return []
  const dir = path.join(claudeConfigDir(env), 'projects')
  let projectDirs = []
  try { projectDirs = (await fs.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name) } catch { return [] }
  const files = []
  for (const name of projectDirs) {
    const projectDir = path.join(dir, name)
    let entries = []
    try { entries = (await fs.readdir(projectDir, { withFileTypes: true })).filter(e => e.isFile() && e.name.endsWith('.jsonl')).map(e => e.name) } catch { continue }
    for (const file of entries) {
      const full = path.join(projectDir, file)
      try { const st = await fs.stat(full); if (st.size <= 64 * 1024 * 1024) files.push({ file: full, sessionId: file.slice(0, -6), mtimeMs: st.mtimeMs }) } catch {}
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const hits = []
  for (const item of files) {
    if (hits.length >= limit) break
    let raw
    try { raw = await fs.readFile(item.file, 'utf8') } catch { continue }
    const lines = raw.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue
      let event
      try { event = JSON.parse(lines[i]) } catch { continue }
      const text = eventText(event)
      if (!text) continue
      const at = text.toLowerCase().indexOf(q.toLowerCase())
      if (at < 0) continue
      const time = typeof event.timestamp === 'string' && Number.isFinite(Date.parse(event.timestamp)) ? Date.parse(event.timestamp) : null
      hits.push({ sessionId: item.sessionId, snippet: snippetAround(text, q), match_time: time })
      break
    }
  }
  hits.sort((a, b) => (b.match_time ?? 0) - (a.match_time ?? 0))
  return hits
}
