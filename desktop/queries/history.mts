import { isRecord, storedJson } from '../../shared/guards.mts'
import { validId } from '../../shared/view-guards.mts'
import type { HistoryAnchor } from '../../shared/contracts/workspace-views.mts'
import type { Database, ListingScope } from '../database.mts'

export type ReadStore = Pick<Database, 'get' | 'all'>
export function invalidQuery(): never {
  throw new Error('无效的工作区查询。')
}

interface Key {
  id: string
  taskId: string | null
  author: string
  arrival: number
  position: number
  atPosition: number
}
export interface PageKeys {
  chatId: string
  before: string | null
  after: string | null
  related: string[]
  answered: string[]
  scope: ListingScope
}

const size = 224
const padding = 32
const limit = size + padding

// Cursors identify a row, never an offset. Resolve its ordering key in the same
// read as the page, including turns backfilled before a terminal anchor.
export function encode(epoch: string, scope: string, id: string) {
  return Buffer.from(JSON.stringify([epoch, scope, id])).toString('base64url')
}

export function decode(cursor: unknown, epoch: string, chatId: string) {
  if (typeof cursor !== 'string' || cursor.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return invalidQuery()
  const value = storedJson(Buffer.from(cursor, 'base64url').toString('utf8'))
  if (!Array.isArray(value) || value.length !== 3 || value[1] !== chatId || !validId(value[2])) return invalidQuery()
  return value[0] === epoch ? value[2] : null
}

// Sparse terminal recovery in one chat must not force a sort of every
// other chat. If the bounded probe fills up, prefer the authoritative view.
export function hasBackfill(db: ReadStore, chatId: string | null) {
  if (!chatId) return !!db.get('SELECT 1 FROM messages WHERE terminalBefore IS NOT NULL LIMIT 1')
  return !!db.get(
    `SELECT count(*) FROM (
      SELECT chatId FROM messages INDEXED BY messages_with_anchor
      WHERE terminalBefore IS NOT NULL LIMIT 512
    ) HAVING count(*)=512 OR max(chatId=?)`,
    chatId
  )
}

export function primaryChat(db: ReadStore, chatId: string) {
  return (
    validId(chatId) &&
    !!db.get(
      `SELECT 1 FROM chats c WHERE c.id=?
    AND NOT EXISTS (SELECT 1 FROM panel_side_chats s WHERE s.chatId=c.id)`,
      chatId
    )
  )
}

export function pageKeys(
  db: ReadStore,
  epoch: string,
  chatId: string,
  anchor: HistoryAnchor,
  side = false
): PageKeys | 'gone' | 'expiredCursor' {
  if (!validId(chatId) || !isRecord(anchor)) return invalidQuery()
  const kind = anchor.kind
  let target: string | null = null
  if (kind === 'before' || kind === 'after') {
    target = decode(anchor.cursor, epoch, chatId)
    if (!target) return 'expiredCursor'
  } else if (kind === 'around') {
    if (!validId(anchor.messageId)) return invalidQuery()
    target = anchor.messageId
  } else if (kind === 'task') {
    if (!validId(anchor.taskId)) return invalidQuery()
    const task = db.get<{ id: string }>(
      `SELECT coalesce(r.id,t.messageId) AS id FROM tasks t
      LEFT JOIN messages r ON r.taskId=t.id AND r.chatId=t.chatId WHERE t.chatId=? AND t.id=?`,
      chatId,
      anchor.taskId
    )
    if (!task) return 'expiredCursor'
    target = task.id
  } else if (kind !== 'latest') return invalidQuery()

  if (!side && !primaryChat(db, chatId)) return 'gone'
  const anchored = hasBackfill(db, chatId)
  const sql = anchored
    ? 'SELECT id,taskId,author,position,atPosition,arrival FROM message_timeline WHERE chatId=?'
    : 'SELECT id,taskId,author,rowid AS arrival FROM messages WHERE chatId=?'
  const key = target ? db.get<Key>(sql + ' AND id=?', chatId, target) : undefined
  if (target && !key) return 'expiredCursor'
  const position = anchored ? '(position,atPosition,arrival)' : 'rowid'
  function scan(older: boolean, take: number) {
    const op = older ? '<' : '>'
    const direction = older ? ' DESC' : ' ASC'
    const order = anchored ? ['position', 'atPosition', 'arrival'] : ['rowid']
    const values = key ? (anchored ? [key.position, key.atPosition, key.arrival] : [key.arrival]) : []
    const bound = key ? ' AND ' + position + op + (anchored ? '(?,?,?)' : '?') : ''
    return db.all<Key>(
      sql + bound + ' ORDER BY ' + order.map((field) => field + direction).join(',') + ' LIMIT ?',
      chatId,
      ...values,
      take + 1
    )
  }

  let rows: Key[],
    before = false,
    after = false
  if ((kind === 'around' || kind === 'task') && key) {
    const earlier = scan(true, limit)
    const later = scan(false, limit)
    const start = Math.max(0, Math.min(earlier.length, Math.max(size >> 1, size - 1 - later.length)))
    const finish = size - start - 1
    before = earlier.length > start
    after = later.length > finish
    rows = [...earlier.slice(0, start).reverse(), key, ...later.slice(0, finish)]
  } else {
    const backwards = kind !== 'after'
    rows = scan(backwards, limit)
    if (rows.length > limit) {
      // Prefer a prompt boundary. Uninterrupted imports still have a hard limit.
      let count = size
      while (count < limit && rows[count - Number(backwards)]?.author !== 'user') count++
      rows.length = count
      before = backwards
      after = !backwards
    }
    if (backwards) rows.reverse()
    if (kind === 'before') after = true
    if (kind === 'after') before = true
  }
  // Budget variable payloads before decoding JSON. Never split one message
  // across pages. A giant anchor is returned intact on a page of its own.
  const sizes = db.all<{ id: string; bytes: number; quote: string | null; parent: string | null }>(
    `SELECT
    m.id,m.replyToMessageId AS quote,t.messageId AS parent,octet_length(m.text)+coalesce(octet_length(m.segments),0)
    + coalesce((SELECT sum(octet_length(events)+coalesce(octet_length(approval),0)) FROM tasks
      WHERE messageId=m.id),0) AS bytes
    FROM messages m LEFT JOIN tasks t ON t.id=m.taskId AND t.chatId=m.chatId
    WHERE m.id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(rows.map((row) => row.id))
  )
  const budget = 320 * 1024
  if (sizes.reduce((n, row) => n + row.bytes, 0) > budget) {
    const costs = new Map(sizes.map((row) => [row.id, row.bytes]))
    const center =
      kind === 'after'
        ? 0
        : kind === 'before' || kind === 'latest'
          ? rows.length - 1
          : rows.findIndex((row) => row.id === target)
    let start = center,
      end = center + 1,
      remaining = budget - costs.get(rows[center]!.id)!
    while (remaining >= 0) {
      const left = start > 0 ? costs.get(rows[start - 1]!.id)! : Infinity
      const right = end < rows.length ? costs.get(rows[end]!.id)! : Infinity
      if (left <= remaining && (right > remaining || center - start < end - center)) {
        start--
        remaining -= left
      } else if (right <= remaining) {
        end++
        remaining -= right
      } else break
    }
    before ||= start > 0
    after ||= end < rows.length
    rows = rows.slice(start, end)
  }
  const ids = new Set(rows.map((row) => row.id))
  const related = new Set<string>()
  for (const row of sizes) {
    if (!ids.has(row.id)) continue
    for (const id of [row.quote, row.parent]) if (id && !ids.has(id)) related.add(id)
  }
  const answered = db.all<{ id: string }>(
    `SELECT t.id FROM tasks t WHERE t.messageId IN (SELECT value FROM json_each(?))
    AND EXISTS (SELECT 1 FROM messages r WHERE r.taskId=t.id AND r.chatId=t.chatId)`,
    JSON.stringify([...ids])
  )
  const cursor = (row?: Key) => (row ? encode(epoch, chatId, row.id) : null)
  return {
    chatId,
    related: [...related],
    answered: answered.map((t) => t.id),
    before: before ? cursor(rows[0]) : null,
    after: after ? cursor(rows.at(-1)) : null,
    scope: {
      messages: rows.map((row) => row.id),
      tasks: rows.flatMap((row) => (row.taskId ? [row.taskId] : [])),
    },
  }
}
