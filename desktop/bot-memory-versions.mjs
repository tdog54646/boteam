// MEMORY.md remains editable. The index stores no owner sentences, and can
// bootstrap old workspaces from the trusted file without changing its bytes.
import {createHash,randomUUID} from 'node:crypto'
import {maskMemory,safeMemoryText} from './bot-auto-memory.mjs'
import {memoryFact} from './bot-memory-facts.mjs'
import {memoryBullets,preferenceKey} from './bot-turn-statements.mjs'

export const digest=text=>createHash('sha256').update(text).digest('hex')
const exact=text=>digest(text.trim().replace(/\s+/gu,' '))
export {exact as factDigest}
const scope=text=>digest(preferenceKey(text))

function indexedFacts(memory) {
  const result=new Map()
  for (const line of memoryBullets(maskMemory(memory)).facts.values()) {
    const text=memoryFact('- '+line,0)?.text
    if (!safeMemoryText(text)) continue
    const key=exact(text)
    const item=result.get(key)
    if (item) item.count++
    else result.set(key,{scope:scope(text),count:1})
  }
  return result
}

export class MemoryVersions {
  constructor(db) {
    this.db=db
    db.db.exec(`CREATE TABLE IF NOT EXISTS bot_memory_versions(
      botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      factKey TEXT NOT NULL, scope TEXT NOT NULL, factId TEXT NOT NULL,
      version INTEGER NOT NULL, copies INTEGER NOT NULL, deletedAt INTEGER,
      ownerOrder TEXT NOT NULL, PRIMARY KEY(botId,factKey));
      CREATE INDEX IF NOT EXISTS bot_memory_cursor ON bot_memory_versions(botId,version);
      CREATE INDEX IF NOT EXISTS bot_memory_live ON bot_memory_versions(botId) WHERE deletedAt IS NULL;
      CREATE INDEX IF NOT EXISTS bot_memory_scope ON bot_memory_versions(botId,scope,version)`)
  }
  // Called inside the ledger's settle transaction, including on crash recovery.
  // A correction transfers identity. A deliberate new add after deletion does not.
  sync(id,memory,{at=Date.now(),ownerOrder='',transfers=[]}={}) {
    const live=this.db.all('SELECT factKey,factId,copies FROM bot_memory_versions WHERE botId=? AND deletedAt IS NULL',id)
    const known=new Map(live.map(row=>[row.factKey,row]))
    const incoming=indexedFacts(memory)
    const moves=new Map(transfers.map(([from,to])=>[to,known.get(from)?.factId]))
    const version=this.cursor(id)+1
    for (const {factKey} of live) {
      if (!incoming.has(factKey)) this.db.run(
        'UPDATE bot_memory_versions SET deletedAt=?,copies=0,version=?,ownerOrder=? WHERE botId=? AND factKey=?',
        at,version,ownerOrder,id,factKey)
    }
    for (const [key,{scope,count}] of incoming) {
      const prior=known.get(key)
      if (prior?.copies===count) continue
      const factId=prior?.factId || moves.get(key) || randomUUID()
      this.db.run(`INSERT INTO bot_memory_versions(botId,factKey,scope,factId,version,copies,ownerOrder)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(botId,factKey) DO UPDATE SET
        scope=excluded.scope,factId=excluded.factId,version=excluded.version,copies=excluded.copies,
        deletedAt=NULL,ownerOrder=excluded.ownerOrder`,id,key,scope,factId,version,count,ownerOrder)
    }
  }
  cursor(id) {
    return this.db.get('SELECT coalesce(max(version),0) AS v FROM bot_memory_versions WHERE botId=?',id).v
  }
  // Use the same message time/rowid ordering as autoLearnAfter. A manual edit
  // wins over messages already queued in the same millisecond, not future ones.
  order(at,seq) {
    return at+'#'+String(seq).padStart(16,'0')
  }
  manualOrder(at) {
    const {seq}=this.db.get('SELECT coalesce(max(rowid),0) AS seq FROM messages')
    return this.order(new Date(at).toISOString(),seq)+'+'
  }
  begin(turn) {
    const {id,record}=turn
    // Observe external edits between sessions, never unverified writes from
    // another native session sharing this home.
    if (!record.indexed) {
      this.db.transaction(()=>this.sync(id,record.memory))
      record.indexed=true
    }
    turn.version=this.cursor(id)
    const row=this.db.get('SELECT createdAt,rowid AS seq FROM messages WHERE id=?',turn.messageId)
    turn.order=row ? this.order(row.createdAt,row.seq) : ''
  }
  // An exact forget can arrive while the original add is still in flight.
  // Record only its digest, never delete or rewrite a newer live record.
  withdrawPending(turn,facts) {
    this.db.transaction(()=>{
      const version=this.cursor(turn.id)+1
      for (const text of facts) {
        if (this.changed(turn,text)) continue
        this.db.run(`INSERT INTO bot_memory_versions(botId,factKey,scope,factId,version,copies,deletedAt,ownerOrder)
          VALUES(?,?,?,?,?,0,?,?) ON CONFLICT(botId,factKey) DO UPDATE SET
          deletedAt=excluded.deletedAt,version=excluded.version,ownerOrder=excluded.ownerOrder
          WHERE deletedAt IS NOT NULL`,turn.id,exact(text),scope(text),randomUUID(),version,Date.now(),turn.order)
      }
    })
  }
  target(turn,fact) {
    const row=this.db.get(`SELECT factId,version,ownerOrder FROM bot_memory_versions
      WHERE botId=? AND factKey=? AND copies=1 AND deletedAt IS NULL`,turn.id,exact(fact))
    if (row && row.version<=turn.version && row.ownerOrder<=turn.order) return row
  }
  // Read the relevant tombstones once per sample, not once per sentence.
  withdrawalFilter(id,first) {
    if (!first) return ()=>false
    const rows=this.db.all(`SELECT scope,max(ownerOrder) AS last FROM bot_memory_versions
      WHERE botId=? AND deletedAt IS NOT NULL AND ownerOrder>? GROUP BY scope`,
      id,this.order(first.createdAt,first.seq))
    if (!rows.length) return ()=>false
    const latest=new Map(rows.map(row=>[row.scope,row.last]))
    return (text,entry)=>latest.get(scope(text))>this.order(entry.createdAt,entry.seq)
  }
  changed(turn,text) {
    return Boolean(this.db.get(`SELECT 1 FROM bot_memory_versions
      WHERE botId=? AND scope=? AND (version>? OR ownerOrder>?) LIMIT 1`,turn.id,scope(text),turn.version,turn.order))
  }
}

export const transfer=(from,to)=>[exact(from),exact(to)]
