import { openSuggestionAge } from '../shared/workspace-deadlines.mts'
import type { Database } from './database.mts'
import { randomUUID } from 'node:crypto'
import { redact } from './native.mts'

type SuggestionText = { title: string, why: string, ask: string }
type SuggestionStatus = 'open' | 'started' | 'dismissed'
export type BotSuggestion = SuggestionText & { id: string, botId: string, link: string | null, createdAt: number, seen: 0 | 1 }

const day = 86_400_000
const credentialParam = /(?:token|secret|password|signature|api[-_]?key|^auth$|^code$)/i
const unavailable = () => new Error('这条建议已不在列表中。')

export function normalizeCandidate(input: unknown): (SuggestionText & { key: string, link?: string }) | null {
  if (!input || typeof input !== 'object') return null
  const clean = { title: '', why: '', ask: '' }
  const fields = input as Record<string, unknown>
  for (const [field, limit] of [['title',80],['why',400],['ask',2000]] as const) {
    const value = typeof fields[field] === 'string' ? fields[field].trim() : ''
    if (!value || value.length > limit || redact(value) !== value) return null
    clean[field] = value
  }
  if (!fields.link) return {...clean, key:'title:'+clean.title.toLowerCase().replace(/\s+/gu,' ')}
  if (typeof fields.link !== 'string') return null
  let url
  try { url = new URL(fields.link) } catch { return null }
  const params = [...url.searchParams.keys(), ...new URLSearchParams(url.hash.slice(1)).keys()]
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      params.some(name => credentialParam.test(name)) || redact(url.href) !== url.href) return null
  const path = url.pathname.toLowerCase().replace(/\/+$/, '')
  const issuePath = path.match(/^(.*?\/(?:issues|pull)\/\d+|.*?\/issue\/[^/]+)(?:\/|$)/)?.[1]
  return {...clean, link:url.href, key:'link:'+url.host.toLowerCase().replace(/^www\./,'')+(issuePath || path)}
}

export class BotSuggestions {
  readonly db: Database

  constructor(db: Database) {
    this.db = db
    db.db.exec(`CREATE TABLE IF NOT EXISTS bot_suggestions (
      id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      subject TEXT NOT NULL, title TEXT NOT NULL, why TEXT NOT NULL, ask TEXT NOT NULL, link TEXT,
      createdAt INTEGER NOT NULL, resolvedAt INTEGER, seen INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('open','started','dismissed')));
      CREATE INDEX IF NOT EXISTS bot_suggestions_owner ON bot_suggestions(botId,status,createdAt);
      CREATE UNIQUE INDEX IF NOT EXISTS bot_suggestions_open_subject ON bot_suggestions(botId,subject) WHERE status='open';`)
  }
  listed(now = Date.now()) {
    return this.db.all<BotSuggestion>(`SELECT id,botId,title,why,ask,link,createdAt,seen FROM bot_suggestions
      WHERE status='open' AND createdAt>=? ORDER BY createdAt,rowid`,now-openSuggestionAge)
  }
  history(id: string, now = Date.now()) {
    const history: Record<SuggestionStatus, string[]> = {open:[],started:[],dismissed:[]}
    for (const {title,status} of this.db.all<{ title: string, status: SuggestionStatus }>(`SELECT title,status FROM bot_suggestions WHERE botId=? AND
      ((status='open' AND createdAt>=?) OR (status='started' AND resolvedAt>=?) OR
       (status='dismissed' AND resolvedAt>=?)) ORDER BY rowid`,id,now-openSuggestionAge,now-14*day,now-30*day)) {
      history[status].push(title)
    }
    return history
  }
  // Called only after a successful look. Failure keeps the last good list.
  replace(id: string, candidates: unknown[], now = Date.now(), {preserveMissing=false} = {}) {
    let added = 0
    const write = () => {
      this.db.run(`DELETE FROM bot_suggestions WHERE botId=? AND
        ((status='open' AND createdAt<?) OR (status<>'open' AND resolvedAt<?))`,id,now-openSuggestionAge,now-30*day)
      const dismissed = new Set(this.db.all<{ subject: string }>("SELECT subject FROM bot_suggestions WHERE botId=? AND status='dismissed'",id).map(row=>row.subject))
      const current = new Map<string, string | null>(this.db.all<{ id: string, subject: string }>("SELECT id,subject FROM bot_suggestions WHERE botId=? AND status='open'",id).map(row=>[row.subject,row.id]))
      const retained = new Set<string>()
      for (const candidate of candidates) {
        const entry = normalizeCandidate(candidate)
        if (!entry || dismissed.has(entry.key) || retained.has(entry.key)) continue
        const existing = current.get(entry.key)
        if (preserveMissing && !existing && current.size>=5) continue
        retained.add(entry.key)
        if (existing) {
          this.db.run('UPDATE bot_suggestions SET title=?,why=?,ask=?,link=? WHERE id=?',
            entry.title,entry.why,entry.ask,entry.link || null,existing)
        } else {
          added++
          if (preserveMissing) current.set(entry.key,null)
          this.db.run(`INSERT INTO bot_suggestions(id,botId,subject,title,why,ask,link,createdAt,status)
            VALUES(?,?,?,?,?,?,?,?,'open')`,randomUUID(),id,entry.key,entry.title,entry.why,entry.ask,entry.link || null,now)
        }
        if (retained.size === 5) break
      }
      for (const [key,suggestionId] of current) {
        if (!preserveMissing && !retained.has(key)) this.db.run('DELETE FROM bot_suggestions WHERE id=?',suggestionId)
      }
    }
    if (this.db.db.isTransaction) write()
    else this.db.transaction(write)
    return added
  }
  markSeen(id: string, through: number) {
    if (!Number.isSafeInteger(through)) return
    return this.db.run("UPDATE bot_suggestions SET seen=1 WHERE botId=? AND status='open' AND createdAt<=? AND seen=0",id,through).changes
  }
  resolve(id: string, suggestionId: string, status: 'started' | 'dismissed') {
    if (!['started','dismissed'].includes(status)) throw unavailable()
    const now = Date.now()
    const row = this.db.get<{ ask: string }>(`UPDATE bot_suggestions SET status=?, resolvedAt=? WHERE botId=? AND id=?
      AND status='open' AND createdAt>=? RETURNING ask`,status,now,id,suggestionId,now-openSuggestionAge)
    if (!row) throw unavailable()
    return row.ask
  }
}
