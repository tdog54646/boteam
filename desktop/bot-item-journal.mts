import type { DatabaseSync } from 'node:sqlite'
import type { Database } from './database.mts'
import type { ItemClosure } from './bot-types.mts'
import { appendItemClosure } from './bot-home-template.mts'

// The event and its pending journal entry are committed together, even inside a bulk edit.
// Clear the entry only after the correct Bot's monthly file contains that date and item.
export function installItemJournal(db: Database) {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_item_journal_pending'")) return
  db.transaction(()=>{
    db.db.exec(`CREATE TABLE bot_item_journal_pending(
        eventId TEXT PRIMARY KEY REFERENCES bot_item_events(id) ON DELETE CASCADE,
        botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE);
      CREATE INDEX bot_item_journal_by_bot ON bot_item_journal_pending(botId);
      CREATE TRIGGER bot_item_closed AFTER INSERT ON bot_item_events
        WHEN NEW.kind IN ('created','status') AND NEW.status IN ('done','canceled') BEGIN
          INSERT INTO bot_item_journal_pending(eventId,botId) SELECT NEW.id,botId FROM bot_items WHERE id=NEW.itemId;
        END;`)
    recoverRecentItemClosures(db.db)
  })
}

// First launch or a restored backup. The reference runtime's first pass covers
// the last day, and existing lines in either journal format remain authoritative.
export function recoverRecentItemClosures(sqlite: DatabaseSync) {
  sqlite.prepare(`INSERT OR IGNORE INTO bot_item_journal_pending(eventId,botId)
      SELECT e.id,i.botId FROM bot_items i JOIN bot_item_events e ON e.itemId=i.id
      WHERE i.status IN ('done','canceled') AND e.status=i.status AND e.kind IN ('created','status')
        AND e.createdAt>=? AND e.rowid=(SELECT max(s.rowid) FROM bot_item_events s
        WHERE s.itemId=i.id AND s.kind IN ('created','status'))`).run(Date.now()-86400000)
}

export function flushItemJournal(db: Database, botId: string, home: string) {
  if (db.db.isTransaction) return
  const pending = db.all<ItemClosure & { id: string, actor: string, source: string | null, external: string | null, guest: number | null }>(`SELECT e.id,e.itemId,e.title,e.status,e.actor,e.createdAt,i.number,
    t.chatId AS source, cc.chatId AS external,json_extract(t.runSettings,'$.guestMention') AS guest
    FROM bot_item_journal_pending j
    JOIN bot_item_events e ON e.id=j.eventId JOIN bot_items i ON i.id=e.itemId AND i.botId=j.botId
    LEFT JOIN tasks t ON t.id=e.taskId AND t.botId=i.botId
    LEFT JOIN channel_chats cc ON cc.chatId=t.chatId
    WHERE j.botId=? ORDER BY e.createdAt,e.rowid`,botId)
  for (const event of pending) {
    const refs = db.all<{ ref: string }>("SELECT ref FROM bot_item_links WHERE itemId=? AND kind='pr' ORDER BY rowid",event.itemId).map(link=>link.ref)
    const start = new Date(event.createdAt)
    start.setHours(0,0,0,0)
    const priorCloses = db.all<{ createdAt: number }>(`SELECT DISTINCT createdAt FROM bot_item_events WHERE itemId=?
      AND kind IN ('created','status') AND status IN ('done','canceled') AND createdAt>=? AND createdAt<?`,
      event.itemId,start.getTime(),event.createdAt).map(row=>row.createdAt)
    const closedFor = event.actor==='user' || (event.actor==='bot' && event.source && !event.external && !event.guest)
      ? '' : 'asker unknown, not known to be your owner'
    appendItemClosure(home,event,refs,closedFor,priorCloses)
    db.run('DELETE FROM bot_item_journal_pending WHERE eventId=? AND botId=?',event.id,botId)
  }
}
