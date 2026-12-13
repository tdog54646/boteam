import type { TaskEvent, SubagentEntry, SubagentInfo } from '../shared/renderer-models.mts'
import type { CommandArgs } from '../shared/ipc.mts'
import type { Subagent, TranscriptEntry } from './adapters/types.mts'
import type { Database } from './database.mts'
import { activityFields } from './task-events.mts'
import { redact } from './native.mts'

const entryLimit = 200
const entryTextLimit = 120_000
const roles = new Set(['user', 'assistant', 'activity'])
const states = new Set(['pendingInit', 'running', 'dispatched', 'unconfirmed', 'interrupted', 'completed', 'errored', 'shutdown', 'notFound'])
const validId = (id: unknown, max: number) => typeof id === 'string' && id.length > 0 && id.length <= max && !id.includes('\0')

export function agentSummary(agent?: SubagentInfo) {
  if (!agent || !validId(agent.id, 160) || !states.has(agent.status)) return undefined
  const summary: SubagentInfo = { id: redact(agent.id), status: agent.status }
  for (const key of ['name', 'model', 'effort', 'nativeThreadId'] as const) {
    if (typeof agent[key] === 'string' && agent[key].trim())
      summary[key] = redact(agent[key].trim()).slice(0, 160)
  }
  return summary
}

function sanitizeEntryMeta(meta: TranscriptEntry["meta"]) {
  if (!meta || typeof meta !== 'object') return null
  const out = activityFields(meta, 'transcript')
  return Object.keys(out).length ? JSON.stringify(out) : null
}

export function saveAgentEntries(db: Database, taskId: string, { agent, entries }: {agent:Pick<Subagent,'id'>; entries: TranscriptEntry[]}) {
  if (!validId(agent?.id, 160) || !Array.isArray(entries)) return
  const agentId = redact(agent.id)
  const known = db.get(`SELECT 1 FROM tasks t, json_each(t.events) event
    WHERE t.id=? AND json_extract(event.value,'$.agent.id')=? LIMIT 1`, taskId, agentId)
  if (!known) return
  const upsert = db.db.prepare(`INSERT INTO subagent_entries(taskId,agentId,entryId,role,text,meta)
    VALUES(?,?,?,?,?,?) ON CONFLICT(taskId,agentId,entryId) DO UPDATE
    SET role=excluded.role,text=excluded.text,meta=coalesce(excluded.meta,subagent_entries.meta)
    WHERE subagent_entries.role IS NOT excluded.role
       OR subagent_entries.text IS NOT excluded.text
       OR (excluded.meta IS NOT NULL AND subagent_entries.meta IS NOT excluded.meta)`)
  return db.transaction(() => {
    let changed = false
    for (const entry of entries.slice(-entryLimit)) {
      if (!validId(entry?.id, 260) || !roles.has(entry.role) || typeof entry.text !== 'string' || !entry.text.trim()) continue
      const metaJson = entry.role === 'activity' ? sanitizeEntryMeta(entry.meta) : null
      changed = Boolean(upsert.run(taskId, agentId, redact(entry.id), entry.role,
        redact(entry.text).slice(0, entryTextLimit), metaJson).changes) || changed
    }
    db.run(`DELETE FROM subagent_entries WHERE rowid IN (
      SELECT rowid FROM subagent_entries WHERE taskId=? AND agentId=? ORDER BY rowid DESC LIMIT -1 OFFSET ?
    )`, taskId, agentId, entryLimit)
    return changed
  })
}

export function agentEntries(db: Database, { chatId, botId, agentId }: CommandArgs<'agentTranscript'>): SubagentEntry[] {
  if (!validId(chatId, 160) || !validId(botId, 160) || !validId(agentId, 160))
    throw new Error('子智能体会话标识无效。')
  return db.all<{ id: string; role: string; text: string; meta: string | null }>(`WITH ranked AS (
    SELECT e.rowid AS entryRow,
      min(e.rowid) OVER(PARTITION BY e.entryId) AS firstSeen,
      row_number() OVER(PARTITION BY e.entryId ORDER BY t.rowid DESC,e.rowid DESC) AS version
    FROM tasks t JOIN subagent_entries e ON e.taskId=t.id
    WHERE t.chatId=? AND t.botId=? AND e.agentId=?
  ), recent AS (
    SELECT entryRow,firstSeen FROM ranked WHERE version=1 ORDER BY firstSeen DESC LIMIT ?
  )
  SELECT e.entryId AS id,e.role,e.text,e.meta FROM recent JOIN subagent_entries e ON e.rowid=recent.entryRow
  ORDER BY recent.firstSeen`, chatId, botId, agentId, entryLimit).map(({ id, role, text, meta }) => {
    let parsedMeta: TaskEvent | null = null
    if (typeof meta === 'string' && meta) {
      try {
        parsedMeta = JSON.parse(meta)
      } catch {}
    }
    return parsedMeta ? { id, role, text, meta: parsedMeta } : { id, role, text }
  })
}
