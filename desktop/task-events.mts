import { storedEvents } from '../shared/timeline-data.mts'
import type { Database } from './database.mts'
import type { TaskEvent } from '../shared/renderer-models.mts'
import { isCount } from '../shared/guards.mts'
import { redact } from './native.mts'
import { webActivity } from './adapters/chat-activity.mts'

const common = [
  ['kind', 40], ['status', 32], ['command', 800], ['path', 480], ['query', 240], ['detail', 320],
] as const
const transcriptFields = [...common, ['output', 2400], ['category', 32], ['url', 2048], ['title', 400]] as const
const taskFields = [...common, ['output', 3400], ['label', 200], ['callId', 160]] as const

// Tool responses can include provider-only metadata. Persist only the fields
// used by the timeline, regardless of whether the tool ran in a parent or child.
export function activityFields(input: TaskEvent, target: 'task' | 'transcript') {
  const fields: TaskEvent = {}
  for (const [key, max] of target === 'task' ? taskFields : transcriptFields) {
    const value = input[key]
    if (typeof value !== 'string') continue
    const text = target === 'transcript' ? value.trim() : value
    if (text) fields[key] = redact(text).slice(0, max)
  }
  const {commandKind, files, line, exitCode} = input
  if (commandKind === 'read' || commandKind === 'search' || commandKind === 'list' || commandKind === 'exec')
    fields.commandKind = commandKind
  if (isCount(line) && line > 0) fields.line = line
  if (Number.isInteger(exitCode)) fields.exitCode = exitCode
  if (Array.isArray(files)) {
    const safe = files.slice(0, 24).flatMap(file => {
      if (typeof file?.path !== 'string' || !file.path.trim()) return []
      return [{
        path: redact(file.path.trim()).slice(0, 480),
        ...(typeof file.mode === 'string' && {mode: redact(file.mode).slice(0, 16)}),
        ...(typeof file.kind === 'string' && {kind: redact(file.kind).slice(0, 40)}),
        ...(isCount(file.added) && {added: file.added}),
        ...(isCount(file.removed) && {removed: file.removed}),
      }]
    })
    if (safe.length) fields.files = safe
  }
  return fields
}

export function recordTaskEvent(db: Database, id: string, text: string, extra: TaskEvent, agent?: TaskEvent['agent']) {
  const base = {
    text: redact(text).slice(0, 2000),
    source: extra.source ? webActivity(extra.source.url, extra.source.title).source : undefined,
    ...(Number.isInteger(extra.segment) && {segment: extra.segment}),
  }
  if (agent) {
    db.run("UPDATE tasks SET events=json_insert(events,'$[#]',json(?)) WHERE id=?",
      JSON.stringify({...base, agent, observedAt: Date.now()}), id)
    return
  }
  const entry: TaskEvent = {...base, ...activityFields(extra, 'task')}
  if (extra.kind === 'memoryReceipt' && extra.memory) entry.memory = extra.memory
  if (extra.kind === 'botContext') entry.changed = extra.changed
  if (entry.callId) {
    const row = db.get<{events: string}>('SELECT events FROM tasks WHERE id=?', id)
    if (row?.events) {
      const list = storedEvents(row.events)
      if (!list) throw new Error('无法读取原任务的活动记录。')
      const index = list.findIndex(item => typeof item !== 'string' && !item.agent && item.callId === entry.callId)
      const prior = list[index]
      if (prior && typeof prior !== 'string') {
        list[index] = {
          ...prior, ...entry,
          segment: Number.isInteger(prior.segment) ? prior.segment : entry.segment,
          source: entry.source ?? prior.source,
        }
        const events = JSON.stringify(list)
        return db.run('UPDATE tasks SET events=? WHERE id=?', events, id).changes ? events : undefined
      }
    }
  }
  return db.get<{events: string}>(
    "UPDATE tasks SET events=json_insert(events,'$[#]',json(?)) WHERE id=? RETURNING events",
    JSON.stringify(entry), id,
  )?.events
}
