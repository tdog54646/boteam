import type { DatabaseSync } from 'node:sqlite'
import type { Database } from './database.mts'
import type { TopicOwner } from './bot-profile-access.mts'
import type { MemoryTurn, TopicStamps } from './bot-memory-types.mts'

// Native sessions share a Bot's directory. A failed or untrusted writer can
// leave files there, and an external editor can be using the directory too.
// Quarantine the affected versions rather than undoing someone's disk edits.
import { createHash } from 'node:crypto'

export interface TopicGuardRow { pending: string | null, denied: string }

const key=(name: string)=>createHash('sha256').update(name).digest('hex')

export function installTopicGuard(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_topic_guard(
    botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
    pending TEXT, denied TEXT NOT NULL)`)
}

function decode(row?: TopicGuardRow | null) {
  return {baseline:row?.pending ? new Map<string, string>(JSON.parse(row.pending)) : null,
    denied:new Map<string, string>(row ? JSON.parse(row.denied) : [])}
}

function saved(db: Database, id: string) {
  return decode(db.get<TopicGuardRow>('SELECT pending,denied FROM bot_topic_guard WHERE botId=?',id))
}

function hidden(state: ReturnType<typeof decode>, file: string, stamp: string) {
  return state.denied.get(file)===stamp || Boolean(state.baseline && state.baseline.get(file)!==stamp)
}

// Only approve versions that were visible at the time of the SQLite snapshot.
// A new writer can start after that snapshot but before the directory walk.
export function backupTopicGuard(row: TopicGuardRow | undefined, versions: TopicStamps) {
  const state=decode(row), denied=new Map<string, string>()
  return {
    denied,
    observe(name: string, stamp: string) {
      const file=key(name)
      if (versions.get(name)!==stamp || hidden(state,file,stamp)) denied.set(file,stamp)
    },
  }
}

// Large notes use filesystem timestamps, which change on restore. Bind only
// the denied files to their restored versions, never a live writer window.
export async function restoredTopicGuard(row: TopicGuardRow, names: Iterable<string>, version: (name: string) => Promise<string> | string) {
  const {denied}=decode(row)
  for (const name of names) {
    const file=key(name)
    if (denied.has(file)) denied.set(file,await version(name))
  }
  return JSON.stringify([...denied])
}

export function topicFilter(profiles: TopicOwner, id: string) {
  const state=profiles.turnMemory.active.get(id)?.topicWindow ?? saved(profiles.db,id)
  if (!state.baseline && !state.denied.size) return null
  return (name: string, stamp: string)=>hidden(state,key(name),stamp)
}

export function openTopicWindow(profiles: Pick<TopicOwner,'db'>, turn: MemoryTurn, snapshot: TopicStamps) {
  const {record,id}=turn
  if (record.topicWindow) return
  const previous=saved(profiles.db,id)
  // A previous launch that never settled is treated like an interrupted turn.
  // Keep only fingerprints, including for filenames, outside the Bot's home.
  const baseline=new Map([...snapshot].map(([name,stamp])=>[key(name),stamp]))
  const denied=new Map([...baseline].filter(([file,stamp])=>hidden(previous,file,stamp)))
  profiles.db.run('INSERT OR REPLACE INTO bot_topic_guard(botId,pending,denied) VALUES(?,?,?)',
    id,JSON.stringify([...baseline]),JSON.stringify([...denied]))
  record.topicWindow={baseline,denied,failed:false}
  if (turn.writable && turn.query) turn.topics=snapshot
}

export function closeTopicWindow(profiles: Pick<TopicOwner,'db'>, turn: MemoryTurn, authorized: boolean, snapshotTopics: (homePath: string) => TopicStamps) {
  const {id,record}=turn
  const state=record.topicWindow
  if (!state) return
  // Without per-file authorship, all overlapping writers must succeed before
  // we can trust a change. A second writer must not establish a newer baseline.
  if (!authorized) state.failed=true
  if (record.count>1) return
  if (state.failed) {
    for (const [name,stamp] of snapshotTopics(record.homePath)) {
      const file=key(name)
      if (state.baseline.get(file)!==stamp) state.denied.set(file,stamp)
    }
  }
  if (state.denied.size)
    profiles.db.run('UPDATE bot_topic_guard SET pending=NULL,denied=? WHERE botId=?',JSON.stringify([...state.denied]),id)
  else profiles.db.run('DELETE FROM bot_topic_guard WHERE botId=?',id)
}
