import type { Database } from './database.mts'
import type { MemoryAccess, ProfileRuntime, ProfileStore } from './bot-profile-access.mts'
import type { BotFiles, BotProfileRow } from './bot-types.mts'
import type {
  MemoryCheckpoint, MemoryCopies, MemoryEntry, MemoryRequest, MemoryRun, MemorySuggestion, MemorySummary,
  OwnerMessage, StoredMemoryRun,
} from './bot-memory-types.mts'
import { isMemoryStatement, preferenceKey, withoutWithdrawals } from './bot-turn-statements.mts'
import { parseManagement } from './bot-turn-management.mts'
import { MemoryVersions, transfer } from './bot-memory-versions.mts'
import { bounded } from './bot-background.mts'
import { randomUUID, createHash } from 'node:crypto'
import { hiddenTopicNames, withdrawals } from './bot-turn-recall.mts'
import { memoryDate, memoryLines, tidyCopies } from './bot-memory-archive.mts'
import { memoryFact, memoryFactChanges } from './bot-memory-facts.mts'
import { recentReadds, reverseMemoryChange } from './bot-memory-ledger.mts'
import { saveBotFiles } from './bot-files.mts'
import { readAgentSettings } from './agent-settings.mts'
import { isSystemAccount } from '../shared/auth-errors.mts'
import { memoryReviewInput, applyMemoryOperations, appendMemoryCopies, readMemoryContext, datedCorrectionTargets } from './bot-memory-operations.mts'
import { maskMemory, explicitMemory, originalText, ownerMessageText, extractionInput, extractionRequest, applyExtraction, memoryKey, safeMemoryText, declinesRetention } from './bot-auto-memory.mts'

export type TidyOwner = Omit<ProfileStore,'workspaceKind'> & {
  workspace: ProfileRuntime
  turnMemory: Pick<MemoryAccess,'active'|'trustedMemory'>
}

interface SuppressionOptions {
  ownerOnly?: boolean
  remembered?: Set<string>
  known?: Set<string>
}
interface SourceProof { id: string, hash?: string }
type HistoryRow = Pick<StoredMemoryRun, 'id' | 'at' | 'summary' | 'state' | 'fileCopies'>
type SourceRow = OwnerMessage & { seq: number, createdAt: string }

const tooLate = () => new Error('记忆已修改，无法撤销这次整理。请查看当前 MEMORY.md。')
const day = 86_400_000
const digest = (text: string)=>createHash('sha256').update(text).digest('hex')
const keysIn = (memory: string)=>new Set(memoryLines(maskMemory(memory)).lines
  .filter((line,index): line is string=>!!line && line!=='[已隐藏]' && !!memoryFact(line,index)).map(memoryKey))
const afterOptIn=(entry: SourceRow, cutoff?: MemoryCheckpoint)=>!cutoff || entry.createdAt>cutoff.at || (entry.createdAt===cutoff.at && entry.seq>cutoff.seq)
const forgetRequest=/^(?:请)?(?:忘记|忘掉|删除记忆|forget)(?:[：:]\s*|\s+)(.{1,1000})$/iu
const excerptSegments=new Intl.Segmenter(undefined,{granularity:'grapheme'})
function excerpt(text: string) {
  let result=''
  for (const {segment} of excerptSegments.segment(text)) {
    if (result.length+segment.length>250) break
    result+=segment
  }
  return result
}
const ownerFilter=`m.author='user' AND m.botId IS NULL AND m.terminalParts IS NULL AND c.kind='direct'
      AND (m.chatId=$home OR EXISTS(SELECT 1 FROM bot_side_chats side WHERE side.chatId=m.chatId AND side.botId=$id))
      AND NOT EXISTS(SELECT 1 FROM channel_chats channel WHERE channel.chatId=m.chatId)
      AND NOT EXISTS(SELECT 1 FROM panel_side_chats panel WHERE panel.chatId=m.chatId)
      AND NOT EXISTS(SELECT 1 FROM tasks t WHERE t.messageId=m.id AND (t.inherited=1 OR t.chatItemId IS NOT NULL
        OR t.status NOT IN ('done','failed') OR json_extract(t.runSettings,'$.guestMention')=1
        OR json_extract(t.runSettings,'$.permission') IN ('plan','read-only') OR json_extract(t.runSettings,'$.planMode')=1
        OR EXISTS(SELECT 1 FROM bot_delegation_children child WHERE child.childTaskId=t.id)
        OR EXISTS(SELECT 1 FROM bot_delegations d WHERE d.resumeTaskId=t.id)
        OR json_extract(t.runSettings,'$.slashCommand') IS NOT NULL OR json_extract(t.runSettings,'$.goalObjective') IS NOT NULL))
      AND json_array_length(m.recipients)=1 AND json_extract(m.recipients,'$[0]')=$id`

// Preserve Markdown structure and original line endings. Only merge identical consecutive,
// standalone bullet lines; identical text under another heading or in a code block has a meaning.
function draftMemory(original: string, entries: MemoryEntry[], skipMerge?: boolean) {
  const learned = [], known = new Set<string>(), chunks = [], evidence=[]
  let previous = '', merged = 0
  const visible=memoryLines(maskMemory(original)).lines
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (const [n,chunk] of lines.entries()) {
    const line = chunk.replace(/\r?\n$/,'')
    const fact = visible[n]===line && /^[-*] +(.+)$/.exec(line)?.[1]?.trim()
    if (fact) known.add(preferenceKey(fact))
    const continuation = /^\s+\S/.test(lines[n+1] || '')
    if (!skipMerge && fact && line === previous && !continuation) merged++
    else chunks.push(chunk)
    previous = fact ? line : ''
  }
  for (const row of entries) {
    const fact = explicitMemory.exec(row.text.trim())?.[1]?.trim()
    if (fact && !known.has(preferenceKey(fact)) && isMemoryStatement(fact,true) && originalText({text:fact})===fact) {
      learned.push(fact)
      evidence.push({text:fact,messageIds:[row.id],kind:'explicit'})
      known.add(preferenceKey(fact))
    }
  }
  let memory = chunks.join('')
  if (learned.length) {
    const separator = memory && !memory.endsWith('\n') ? newline : ''
    memory += separator + learned.map(fact=>'- '+fact).join(newline) + newline
  }
  return {memory,learned,merged,evidence}
}

// Store opaque placeholders, never the private lines. Unchanged lines can
// be put back from the current file, but editing a secret is not undoable.
function historySnapshot(id: string, text: string) {
  const hidden: string[]=[]
  const masked=maskMemory(text,line=>{
    hidden.push(line)
    return '\0'+digest(id+line)+'\0'
  })
  return {masked,hidden}
}
function restoreSnapshot<T extends StoredMemoryRun>(run: T, files: BotFiles) {
  if (!run.beforeMemory.includes('\0') && !run.afterMemory.includes('\0')) return run
  const {hidden}=historySnapshot(run.id,files.memory)
  const values=new Map(hidden.map(line=>[digest(run.id+line),line]))
  const recover=(text: string)=>text.replace(/\0([a-f0-9]{64})\0/gu,(match, key: string)=>values.get(key) ?? match)
  return {...run,beforeMemory:recover(run.beforeMemory),afterMemory:recover(run.afterMemory)}
}

export class BotMemoryTidy {
  readonly profiles: TidyOwner
  readonly db: Database
  readonly running: Map<string, Promise<void>>
  readonly versions: MemoryVersions

  constructor(profiles: TidyOwner) {
    this.profiles = profiles
    this.db = profiles.db
    this.running = new Map()
    this.versions = new MemoryVersions(this.db)
    if (!this.db.all('PRAGMA table_info(bot_profiles)').some(col=>col.name==='sideMemoryCursor'))
      this.db.db.exec('ALTER TABLE bot_profiles ADD COLUMN sideMemoryCursor INTEGER NOT NULL DEFAULT 0')
    if (!this.db.all('PRAGMA table_info(bot_profiles)').some(col=>col.name==='memoryCheckpoint'))
      this.db.db.exec('ALTER TABLE bot_profiles ADD COLUMN memoryCheckpoint TEXT')
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_memory_tidy_runs(
      id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, beforeMemory TEXT NOT NULL, afterMemory TEXT NOT NULL,
      summary TEXT NOT NULL, homeCursor INTEGER NOT NULL, sideCursor INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN('applying','applied','undoing','undone')));
      CREATE INDEX IF NOT EXISTS bot_memory_tidy_owner ON bot_memory_tidy_runs(botId,at);
      CREATE TABLE IF NOT EXISTS bot_memory_suggestions(
        id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        at INTEGER NOT NULL, text TEXT NOT NULL, factKey TEXT NOT NULL, proof TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','ignored')), UNIQUE(botId,factKey))`)
    if (!this.db.all('PRAGMA table_info(bot_memory_tidy_runs)').some(col=>col.name==='fileCopies'))
      this.db.db.exec("ALTER TABLE bot_memory_tidy_runs ADD COLUMN fileCopies TEXT NOT NULL DEFAULT '{}'")
  }
  setCursors(id: string, now: number, homeCursor: number, sideCursor: number, checkpoint?: MemoryCheckpoint) {
    this.db.run(`UPDATE bot_profiles SET lastTidy=?,memoryCursor=max(memoryCursor,?),
      sideMemoryCursor=max(sideMemoryCursor,?),memoryCheckpoint=coalesce(?,memoryCheckpoint) WHERE botId=?`,
      now,homeCursor,sideCursor,checkpoint ? JSON.stringify(checkpoint) : null,id)
  }
  // The sqlite record precedes the file write. A restart can finish either half without
  // replaying a change over a third-party edit or forgetting the original for Undo.
  settle(run: StoredMemoryRun, files: BotFiles) {
    const undoing = run.state === 'undoing'
    const from = undoing ? run.afterMemory : run.beforeMemory
    const to = undoing ? run.beforeMemory : run.afterMemory
    const summary: MemorySummary=JSON.parse(run.summary)
    if (to.includes('\0')) throw tooLate()
    if (files.memory === from || (!undoing && summary._intermediate===files.revision)) {
      if (!undoing && run.fileCopies && run.fileCopies !== '{}') {
        try { appendMemoryCopies(files.homePath,JSON.parse(run.fileCopies)) }
        catch (error) {
          this.db.run('DELETE FROM bot_memory_tidy_runs WHERE id=?',run.id)
          throw error
        }
      }
      saveBotFiles(files.homePath,{revision:files.revision,memory:to})
    } else if (files.memory !== to) {
      if (undoing) this.db.run("UPDATE bot_memory_tidy_runs SET state='applied' WHERE id=?",run.id)
      else this.db.run('DELETE FROM bot_memory_tidy_runs WHERE id=?',run.id)
      throw tooLate()
    }
    // Advance the recovery baseline before marking this change applied. An
    // interruption on either side can still replay the pending ledger entry.
    this.profiles.turnMemory?.trustedMemory(run.botId,to)
    this.db.transaction(() => {
      this.versions.sync(run.botId,to,{at:run.at,ownerOrder:summary._ownerOrder,
        transfers:undoing ? [] : summary._transfers})
      if (!undoing && (!summary.source || summary.checkpoint))
        this.setCursors(run.botId,run.at,run.homeCursor,run.sideCursor,summary.checkpoint)
      this.db.run('UPDATE bot_memory_tidy_runs SET state=? WHERE id=?',undoing?'undone':'applied',run.id)
      // The inverse change is a separate recovery-safe write. Mark its
      // original only after the replacement file is known to be on disk.
      if (summary.source==='undo' && summary.undoOf) {
        this.db.run(`UPDATE bot_memory_tidy_runs SET state='undone',
          summary=json_set(summary,'$._undoId',?,'$._undoneAt',?)
          WHERE botId=? AND id=?`,run.id,run.at,run.botId,summary.undoOf)
      }
    })
  }
  recover(id: string) {
    const run = this.db.get<StoredMemoryRun>("SELECT * FROM bot_memory_tidy_runs WHERE botId=? AND state IN('applying','undoing')",id)
    if (run) {
      const files=this.profiles.files(id)
      this.settle(restoreSnapshot(run,files),files)
    }
  }
  prune(id: string, now: number) {
    this.db.run('DELETE FROM bot_memory_suggestions WHERE botId=? AND at<?',id,now-90*day)
    this.db.run("DELETE FROM bot_memory_tidy_runs WHERE botId=? AND at<? AND state IN ('applied','undone')",id,now-90*day)
    this.db.run(`DELETE FROM bot_memory_tidy_runs WHERE rowid IN
      (SELECT rowid FROM bot_memory_tidy_runs WHERE botId=? AND state IN ('applied','undone')
       ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 1000)`,id)
  }
  history(id: string) {
    const profile=this.profiles.row(id)
    this.recover(id)
    this.prune(id,Date.now())
    const rows=this.db.all<HistoryRow>(`SELECT id,at,summary,state,fileCopies FROM bot_memory_tidy_runs WHERE botId=?
      ORDER BY at DESC,rowid DESC LIMIT 1000`,id)
      .map(row=>({...row,summary:JSON.parse(row.summary) as MemorySummary}))

    // Look up current titles in one query. A private conversation renamed,
    // reassigned or deleted after the write leaves no stale title in the log.
    const titles=new Map<string, { chat: string, title: string, hash: string }>(), {autoLearnAfter}=this.profiles.config(profile)
    const sources=(summary: MemorySummary)=>Object.keys(summary._sourceHashes || {})
    const ids=new Set(rows.flatMap(row=>sources(row.summary)))
    if (ids.size) {
      const matches=this.db.all<SourceRow & { id: string, chatId: string, name: string }>(`SELECT m.id,m.rowid AS seq,m.createdAt,m.text,m.inputMeta,m.chatId,c.name
        FROM messages m JOIN chats c ON c.id=m.chatId
        WHERE m.id IN (SELECT value FROM json_each($ids)) AND ${ownerFilter}`,
        {home:profile.homeChatId,id,ids:JSON.stringify([...ids])})
      for (const message of matches) {
        const text=originalText(message)
        if (text && afterOptIn(message,autoLearnAfter) && safeMemoryText(message.name) &&
            safeMemoryText(text.replace(/[\r\n]+/gu,' ')))
          titles.set(message.id,{chat:message.chatId,title:message.name,hash:digest(text)})
      }
    }
    return rows.map(row=>{
      const topicLines: MemoryCopies=JSON.parse(row.fileCopies), summary=row.summary
      delete topicLines.archive
      const owners=sources(summary).map(key=>{
        const match=titles.get(key)
        return match && match.hash===summary._sourceHashes?.[key] ? match : null
      })
      if (owners[0] && owners.every(owner=>owner?.chat===owners[0]?.chat)) summary.chatTitle=owners[0].title
      for (const key of Object.keys(summary)) if (key.startsWith('_')) delete summary[key as keyof MemorySummary]
      return {id:row.id,at:row.at,...summary,topicLines,undone:row.state==='undone'}
    })
  }
  undo(id: string, runId: string) {
    this.profiles.row(id)
    this.recover(id)
    this.prune(id,Date.now())
    let run = this.db.get<StoredMemoryRun & { seq: number }>('SELECT rowid AS seq,* FROM bot_memory_tidy_runs WHERE botId=? AND id=?',id,runId)
    if (!run) throw new Error('未找到这次记忆整理。')
    if (run.state === 'undone') return
    const files = this.profiles.writableFiles(id)
    const {undoable,_ownerRow,_transfers}: MemorySummary=JSON.parse(run.summary)
    if (undoable===false) throw new Error('本次修改涉及敏感内容，无法撤销。')
    run=restoreSnapshot(run,files)
    const later=this.db.all<{ summary: string }>(`SELECT summary FROM bot_memory_tidy_runs
      WHERE botId=? AND rowid>? AND state IN ('applied','undone')`,id,run.seq)
    const touched=new Set<string>()
    for (const {summary} of later) {
      const entry: MemorySummary=JSON.parse(summary)
      for (const key of [...(entry._added || []),...(entry._removed || [])]) touched.add(key)
      // A rewrite that changes only case or punctuation leaves the normalized
      // key set unchanged but still supersedes the prior correction.
      for (const text of [...(entry.change?.added || []),...(entry.change?.removed || [])]) touched.add(memoryKey(text))
    }
    const target=!later.length && files.memory===run.afterMemory
      ? {memory:run.beforeMemory,transfers:_transfers}
      : reverseMemoryChange(run.beforeMemory,run.afterMemory,files.memory,touched,_ownerRow,_transfers)
    if (!target || target.memory===files.memory || target.memory.includes('\0')) throw tooLate()
    return this.commitChange(id,files,target.memory,{source:'undo',undoOf:run.id,_ownerRow,
      _transfers:target.transfers?.map(([a,b])=>[b,a])})
  }
  // Tidy-up can retire a fact while an older chat still knows it. Preserve
  // reappearing lines in the archive before omitting them from the index.
  keepOut(id: string, additions: string[] | Set<string>, ownerWords: string, now=Date.now()): Set<string> {
    if (Array.isArray(additions) ? !additions.length : !additions.size) return new Set()
    const retired=new Set<string>()
    for (const {summary} of this.db.all<{ summary: string }>(`SELECT summary FROM bot_memory_tidy_runs
      WHERE botId=? AND at>=? AND state='applied' AND json_extract(summary,'$.source')='tidy'`,id,now-14*day)) {
      for (const key of JSON.parse(summary)._removed || []) retired.add(key)
    }
    const out=recentReadds(additions,retired,ownerWords)
    if (!out.length) return new Set()
    const date=memoryDate(now)
    const archive=out.map(line=>(/^[-*] +/u.test(line)?'':'- ')+line.trimEnd()+' · kept out '+date)
    try { appendMemoryCopies(this.profiles.home(id),{archive}) }
    catch { return new Set() }
    return new Set(out)
  }
  // Manual/turn changes share the crash recovery and Undo ledger, not the nightly
  // cursor. A turn may already have edited the file: validate that exact snapshot.
  commitChange(id: string, files: BotFiles, afterMemory: string, summary: MemorySummary={}, currentFiles=files) {
    this.recover(id)
    const current=this.profiles.files(id)
    if (current.revision!==currentFiles.revision || current.homePath!==files.homePath)
      throw new Error('记忆已修改，请重新读取后保存。')
    if (typeof afterMemory!=='string' || afterMemory.includes('\0') || Buffer.byteLength(afterMemory)>128*1024)
      throw new Error('整理后的 MEMORY.md 超过 128 KB。')
    if (files.memory===afterMemory) {
      if (current.memory!==afterMemory) saveBotFiles(current.homePath,{revision:current.revision,memory:afterMemory})
      this.profiles.turnMemory?.trustedMemory(id,afterMemory)
      return
    }
    const row=this.profiles.row(id)
    const details: MemorySummary={source:'manual',learned:[],merged:0,automatic:[],evidence:[],filed:[],retired:[],mergedFacts:[],replaced:[],chats:0,tookMs:0,...summary}
    delete details.checkpoint
    if (current.memory!==files.memory && current.memory!==afterMemory) details._intermediate=current.revision
    const run: MemoryRun={id:randomUUID(),botId:id,at:Date.now(),beforeMemory:files.memory,afterMemory,
      homeCursor:row.memoryCursor,sideCursor:row.sideMemoryCursor,state:'applying',fileCopies:'{}'}
    this.record(run,details,current)
    return run.id
  }
  record(run: MemoryRun, summary: MemorySummary, current: BotFiles) {
    summary.change=memoryFactChanges(run.beforeMemory,run.afterMemory)
    if (summary.source==='manual' || summary.source==='undo')
      summary._ownerOrder=this.versions.manualOrder(run.at)
    const {added,removed}=summary.change
    if (summary.source==='manual' && summary._ownerRow && added.length===1 && removed.length===1 && added[0] && removed[0])
      summary._transfers=[transfer(removed[0],added[0])]
    if (summary.source==='manual' || summary.source==='undo') {
      summary.learned=summary.change.added
      summary.removed=summary.change.removed
    }
    // Preserve the identity of the evidence, not another copy of private transcripts.
    summary._sourceHashes={}
    for (const item of summary.evidence || []) {
      for (const key of item.messageIds || []) {
        const row=this.db.get<OwnerMessage>('SELECT text,inputMeta FROM messages WHERE id=?',key)
        if (row) summary._sourceHashes[key]=digest(originalText(row))
      }
    }
    const before=keysIn(run.beforeMemory), after=keysIn(run.afterMemory)
    summary._added=[...after].filter(key=>!before.has(key))
    summary._removed=[...before].filter(key=>!after.has(key))
    const beforeFile=historySnapshot(run.id,run.beforeMemory), afterFile=historySnapshot(run.id,run.afterMemory)
    if (JSON.stringify(beforeFile.hidden)!==JSON.stringify(afterFile.hidden)) summary.undoable=false
    const stored = {...run, summary:JSON.stringify(summary)}
    this.db.run(`INSERT INTO bot_memory_tidy_runs(id,botId,at,beforeMemory,afterMemory,homeCursor,sideCursor,state,summary,fileCopies)
      VALUES($id,$botId,$at,$beforeMemory,$afterMemory,$homeCursor,$sideCursor,$state,$summary,$fileCopies)`,
      {...stored,beforeMemory:beforeFile.masked,afterMemory:afterFile.masked})
    this.settle(stored,current)
  }
  suppressed(id: string, handled?: Map<string, string>, automaticDates?: Map<string, { line: string, date: string }> | null, removedAt?: Map<string, number>, {ownerOnly=false,remembered,known}: SuppressionOptions={}) {
    this.profiles.row(id)
    const blocked = new Set<string>()
    const cutoff=Date.now()-90*day
    for (const {state,summary,at} of this.db.all<Pick<StoredMemoryRun, 'state' | 'summary' | 'at'>>(`SELECT state,summary,at FROM bot_memory_tidy_runs
        WHERE botId=? AND at>=? AND state IN ('applied','undone') ORDER BY at,rowid`,id,cutoff)) {
      const data: MemorySummary=JSON.parse(summary)
      const legacyUndo=state==='undone' && !data._undoId
      // Model-authored writes pass through the 14-day archive guard after
      // parsing. Only explicit owner deletions and reversals block them here.
      const dropped = legacyUndo ? data._added || [...(data.learned || []),...(data.automatic || [])] :
        ownerOnly && data.source==='tidy' ? [] : data._removed || []
      for (const key of (legacyUndo ? data._removed : data._added) || []) blocked.delete(key)
      for (const text of dropped) {
        const key=memoryKey(text)
        blocked.add(key)
        removedAt?.set(key,Math.max(removedAt.get(key) || 0,legacyUndo ? data._undoneAt || at : at))
      }
      // A repeated request may already have a paraphrased entry. Match its
      // source hash only for as long as the corresponding fact still exists.
      if (remembered && state==='applied') for (const item of data.evidence || []) {
        if (item.kind!=='explicit' || !known?.has(memoryKey(item.text))) continue
        for (const message of item.messageIds || []) {
          const hash=data._sourceHashes?.[message]
          if (hash) remembered.add(hash)
        }
      }
      if (handled) for (const [key,hash] of Object.entries(data._sourceHashes || {})) handled.set(key,hash)
      // An undated line is owner-controlled unless an applied automatic write
      // introduced that exact fact. A later manual edit invalidates the date.
      if (automaticDates) {
        for (const key of [...(data._added || []),...(data._removed || [])]) automaticDates.delete(key)
        if (state!=='applied' || !['turn','tidy'].includes(data.source ?? '')) continue
        for (const item of data.evidence || []) {
          const key=memoryKey(item.text)
          if (['statement','fact'].includes(item.kind) && data._added?.includes(key) &&
              item.messageIds?.some(message=>data._sourceHashes?.[message]))
            automaticDates.set(key,{line:'- [自动记忆] '+item.text,date:memoryDate(at)})
        }
      }
    }
    for (const row of this.db.all<{ factKey: string }>("SELECT factKey FROM bot_memory_suggestions WHERE botId=? AND state='ignored' AND at>=?",id,cutoff))
      blocked.add(row.factKey)
    return blocked
  }
  // Reuse the same private-owner predicate as the overnight pass. A removed chat,
  // edited message or opt-out invalidates a proposal before it can be accepted.
  verifiedEvidence(row: BotProfileRow, proof: SourceProof[]) {
    const {autoLearnAfter}=this.profiles.config(row)
    return proof.flatMap(({id,hash})=>{
      const message=this.db.get<SourceRow>(`SELECT m.rowid AS seq,m.createdAt,m.text,m.inputMeta
        FROM messages m JOIN chats c ON c.id=m.chatId WHERE m.id=$message AND ${ownerFilter}`,
        {home:row.homeChatId,id:row.botId,message:id})
      if (!message || !afterOptIn(message,autoLearnAfter)) return []
      const text=originalText(message)
      if (!text || digest(text)!==hash || !safeMemoryText(text.replace(/[\r\n]+/gu,' '))) return []
      return [{id,at:message.createdAt,text:excerpt(text)}]
    })
  }
  evidence(id: string, {runId,suggestionId}: { runId?: string, suggestionId?: string }={}) {
    if ((runId==null)===(suggestionId==null) || typeof (runId ?? suggestionId)!=='string' || !(runId ?? suggestionId))
      throw new Error('请选择一条记忆变更或建议。')
    const row=this.profiles.row(id)
    this.prune(id,Date.now())
    if (runId) {
      const run=this.db.get<{ summary: string }>(`SELECT summary FROM bot_memory_tidy_runs WHERE botId=? AND id=?
        AND state IN ('applied','undone')`,id,runId)
      if (!run) return []
      const data: MemorySummary=JSON.parse(run.summary)
      const ids=new Set((data.evidence || []).flatMap(item=>item.messageIds || []))
      return this.verifiedEvidence(row,[...ids].map(key=>({id:key,hash:data._sourceHashes?.[key]})))
    }
    const item=this.db.get<{ proof: string }>("SELECT proof FROM bot_memory_suggestions WHERE botId=? AND id=? AND state='pending'",id,suggestionId!)
    if (!item || !this.profiles.config(row).tidyUp.autoLearn) return []
    const proof: SourceProof[]=JSON.parse(item.proof), verified=this.verifiedEvidence(row,proof)
    return verified.length===proof.length ? verified : []
  }
  pending(id: string) {
    const row=this.profiles.row(id)
    this.prune(id,Date.now())
    if (!this.profiles.config(row).tidyUp.autoLearn) return []
    const known=keysIn(this.profiles.trustedFiles(id).memory), blocked=this.suppressed(id)
    const pending=[]
    for (const item of this.db.all<{ proof: string, factKey: string, id: string, at: number, text: string }>("SELECT * FROM bot_memory_suggestions WHERE botId=? AND state='pending' ORDER BY at DESC,rowid DESC LIMIT 100",id)) {
      const proof: SourceProof[]=JSON.parse(item.proof)
      if (known.has(item.factKey) || blocked.has(item.factKey) || proof.length<2 || this.verifiedEvidence(row,proof).length!==proof.length) {
        this.db.run('DELETE FROM bot_memory_suggestions WHERE id=?',item.id)
        continue
      }
      pending.push({id:item.id,at:item.at,text:item.text,count:proof.length,messageIds:proof.map(entry=>entry.id)})
    }
    return pending
  }
  decide(id: string, suggestionId: string, accept: boolean) {
    if (typeof accept!=='boolean') throw new Error('请选择接受或忽略。')
    const item=this.pending(id).find(row=>row.id===suggestionId)
    if (!item) throw new Error('这条记忆建议已失效，请重新查看。')
    if (accept) {
      const before=this.profiles.writableFiles(id)
      const newline=before.memory.includes('\r\n')?'\r\n':'\n'
      const next=before.memory+(before.memory && !before.memory.endsWith('\n')?newline:'')+'- [自动记忆] '+item.text+newline
      this.commitChange(id,before,next,{source:'suggestion',automatic:[item.text],
        evidence:[{text:item.text,messageIds:item.messageIds,kind:'confirmed'}]})
      this.db.run('DELETE FROM bot_memory_suggestions WHERE botId=? AND id=?',id,item.id)
    } else this.db.run("UPDATE bot_memory_suggestions SET state='ignored',at=? WHERE botId=? AND id=?",Date.now(),id,item.id)
    return this.pending(id)
  }
  propose(id: string, now: number, suggestions: MemorySuggestion[], entries: MemoryEntry[]) {
    const byId=new Map(entries.map(entry=>[entry.id,entry]))
    let added=0
    for (const item of suggestions) {
      const proof=item.messageIds.map(key=>({id:key,hash:digest(originalText(byId.get(key)!))}))
      added+=Number(this.db.run(`INSERT OR IGNORE INTO bot_memory_suggestions(id,botId,at,text,factKey,proof,state)
        VALUES(?,?,?,?,?,?,'pending')`,randomUUID(),id,now,item.text,memoryKey(item.text),JSON.stringify(proof)).changes)
    }
    return added ? {added} : {}
  }
  batch(row: BotProfileRow, through?: MemoryCheckpoint) {
    // The old rowid cursors covered explicit requests only. Start from a bounded
    // recent window even on upgrade. An edited turn keeps its rowid but gets a new timestamp.
    const checkpoint: MemoryCheckpoint | null = row.memoryCheckpoint ? JSON.parse(row.memoryCheckpoint) : null
    const order = checkpoint ? 'ASC' : 'DESC'
    const entries = this.db.all<MemoryEntry>(`SELECT m.rowid AS seq,m.id,m.chatId,m.text,m.inputMeta,m.createdAt,
      EXISTS(SELECT 1 FROM tasks failed WHERE failed.messageId=m.id AND failed.status='failed') AS proposalOnly,
      (SELECT reply.text FROM tasks t JOIN messages reply ON reply.taskId=t.id
        WHERE t.messageId=m.id AND t.botId=$id AND t.status='done' AND t.chatId=m.chatId
        AND reply.author='bot' AND reply.botId=$id AND reply.chatId=m.chatId AND reply.terminalParts IS NULL
        AND t.events='[]' AND length(reply.text)<=4000 ORDER BY t.rowid DESC LIMIT 1) AS reply
      FROM messages m JOIN chats c ON c.id=m.chatId
      WHERE ${ownerFilter}
      AND (m.createdAt,m.rowid)>($at,$seq) AND (m.createdAt,m.rowid)<=($endAt,$endSeq)
      ORDER BY m.createdAt ${order},m.rowid ${order} LIMIT 100`,{
        home:row.homeChatId,id:row.botId,at:checkpoint?.at || '',seq:checkpoint?.seq || 0,
        endAt:through?.at ?? '\uffff',endSeq:through?.seq ?? Number.MAX_SAFE_INTEGER})
    if (!checkpoint) entries.reverse()
    const last = entries.at(-1)
    return {entries,checkpoint:last ? {at:last.createdAt,seq:last.seq} : checkpoint || {at:'',seq:0}}
  }
  async collect(id: string, now: number, {recheck=false,signal:awake}: { recheck?: boolean, signal?: AbortSignal }={}) {
    awake?.throwIfAborted()
    this.recover(id)
    this.prune(id,now)
    const row = this.profiles.row(id)
    const files = this.profiles.files(id)
    const windowFor=(profile: BotProfileRow)=>recheck ? {...profile,memoryCheckpoint:null} : profile
    const batch = this.batch(windowFor(row))
    const {tidyUp:settings,autoLearnAfter} = this.profiles.config(row)
    if (recheck && !settings.autoLearn) throw new Error('请先开启自动提取记忆。')
    const automaticDates=settings.autoLearn && (files.memory.match(/^[-*] +\S/gmu)?.length || 0)>60 ? new Map<string, { line: string, date: string }>() : null
    const handled=new Map<string, string>(), removedAt=new Map<string, number>(), remembered=new Set<string>()
    const suppressed=this.suppressed(id,handled,automaticDates,removedAt,{remembered,known:keysIn(files.memory)})
    // Process withdrawals newest first. A later explicit request may restore a
    // fact, but an earlier unprocessed one must not bring it back overnight.
    const withdrawn=new Set<string>()
    const version=this.versions.cursor(id)
    const withdrawnAfter=this.versions.withdrawalFilter(id,batch.entries)
    const recorded=new Set([...keysIn(files.memory)].map(preferenceKey))
    const entries = [...batch.entries].reverse().map(entry=>{
      if (!entry.proposalOnly) {
        const owner=ownerMessageText(entry)
        // Resolve exact withdrawals against an empty index, including old
        // messages from before per-fact versions were recorded.
        const targets=parseManagement(owner,'')?.withdrawals
        if (targets?.length) for (const fact of targets) withdrawn.add(memoryKey(fact))
        else {
          const remove=forgetRequest.exec(owner)?.[1]
          if (remove && originalText({text:remove})===remove.trim()) withdrawn.add(memoryKey(remove))
        }
      }
      const original=originalText(entry), hash=digest(original)
      const text=withoutWithdrawals(original,fact=>withdrawn.has(memoryKey(fact)) || withdrawnAfter(fact,entry))
      const explicit=explicitMemory.exec(text)?.[1], key=memoryKey(explicit || text)
      const skip=(explicit && (!isMemoryStatement(explicit,true) || recorded.has(preferenceKey(explicit)))) ||
        (removedAt.has(key) && Date.parse(entry.createdAt)<=removedAt.get(key)!) ||
        handled.get(entry.id)===hash || (explicit && remembered.has(hash))
      return {...entry,text:skip?'':text,
        reply:text!==original || declinesRetention.test(entry.text) ? '' : entry.reply}
    }).reverse()
    for (const key of withdrawn) suppressed.add(key)
    const last = this.db.get<Pick<StoredMemoryRun, 'id' | 'state' | 'beforeMemory' | 'afterMemory' | 'summary'>>('SELECT id,state,beforeMemory,afterMemory,summary FROM bot_memory_tidy_runs WHERE botId=? ORDER BY at DESC,rowid DESC LIMIT 1',id)
    const restored = last && (last.state==='undone' ? last.beforeMemory :
      JSON.parse(last.summary).source==='undo' ? last.afterMemory : null)===historySnapshot(last.id,files.memory).masked
    // Do not bring back old explicit requests that were undone or manually removed.
    const fresh=entries.filter(e=>!e.proposalOnly && (row.memoryCheckpoint ||
      e.seq>(e.chatId===row.homeChatId ? row.memoryCursor : row.sideMemoryCursor)))
    const ws = this.profiles.workspace, bot = ws.bot(id), account = this.db.account(bot.accountId)
    const sample = ws.adapters[account.provider]?.followupSuggestion
    const canLearn = sample && settings.autoLearn
    const explicitOnly = fresh.filter(entry=>!canLearn || !afterOptIn(entry,autoLearnAfter))
    const draft = draftMemory(files.memory,recheck ? [] : explicitOnly,recheck || restored)
    const eligible = canLearn ? entries.filter(entry=>entry.text && afterOptIn(entry,autoLearnAfter) &&
      (!explicitMemory.test(entry.text) || (!recheck && fresh.includes(entry)))) : []
    const context=readMemoryContext(files.homePath,draft.memory,withdrawals(this.db,id,{onlyForgotten:true}).facts)
    const hidden=hiddenTopicNames(this.profiles,id,files.homePath,context.topics)
    context.topics=context.topics.filter(topic=>!hidden.has(topic.name))
    for (const key of keysIn(context.archive)) suppressed.add(key)
    // A later explicit request can restore these exact words. Entries from
    // before the withdrawal were already removed from the batch above.
    for (const entry of eligible) {
      const fact=explicitMemory.exec(entry.text)?.[1]
      if (fact) suppressed.delete(memoryKey(fact))
    }
    // A failed reply does not invalidate the owner's request as corroboration
    // for a suggestion. Never use it alone, for a fact, or for an index edit.
    const completed=eligible.filter(entry=>!entry.proposalOnly)
    const input = completed.length ? extractionInput(draft.memory,eligible,{suppressed,context}) : null
    if (input) {
      input.addOnly=recheck
      for (const item of this.pending(id)) input.known.add(memoryKey(item.text))
    }
    const review = sample && !recheck && (!restored || entries.length) && memoryReviewInput(draft.memory,completed,context,suppressed,automaticDates)
    let semantic, extraction
    if (sample && (input || review)) {
      const revision = ws.bindingRevisions.get(account.id)
      const current = ()=>{
        if (ws.closed || ws.bot(id).accountId!==account.id || revision!==ws.bindingRevisions.get(account.id) ||
            ws.accounts.updating.has(account.id)) return false
        const updated = this.profiles.row(id), config = this.profiles.config(updated)
        if (config.paused || JSON.stringify(config.autoLearnAfter)!==JSON.stringify(autoLearnAfter) || config.tidyUp.autoLearn!==settings.autoLearn || (settings.on && !config.tidyUp.on)) return false
        if (this.profiles.files(id).revision !== files.revision) throw new Error('整理期间记忆已修改，已保留当前文件。')
        // Recheck the sampled range for edits and deletions without canceling on new arrivals.
        return this.versions.cursor(id)===version && updated.memoryCheckpoint===row.memoryCheckpoint &&
          JSON.stringify(this.batch(windowFor(updated),batch.checkpoint).entries)===JSON.stringify(batch.entries)
      }
      if (ws.accounts.updating.has(account.id) || readAgentSettings(this.db).agents[account.provider]?.enabled===false)
        throw new Error('此 Bot 的智能体暂时不可用。')
      const requestSignal=()=>AbortSignal.any([ws.lifetime.signal,AbortSignal.timeout(55_000),...(awake?[awake]:[])])
      if (isSystemAccount(account))
        await bounded(requestSignal(),()=>ws.accounts.current(account))
      const request = async ({instructions,transcript,prompt}: MemoryRequest)=>{
        const signal = requestSignal()
        const response = await bounded(signal,()=>sample({account,bot,prompt,instructions,transcript,signal}))
        signal.throwIfAborted()
        if (response==null) throw new Error('此 Bot 的智能体暂时不可用。')
        return response
      }
      if (!current()) return
      if (review) {
        const response = await request(review)
        if (!current()) return
        semantic = applyMemoryOperations(draft.memory,review.facts,response)
        draft.memory = semantic.memory
        draft.merged += semantic.merged
        if (input) input.datedCorrections=datedCorrectionTargets(review,semantic)
      }
      if (input) {
        const response = await request(extractionRequest(input))
        if (!current()) return
        extraction = applyExtraction(draft.memory,input,response)
        draft.memory = extraction.memory
        draft.learned.push(...extraction.learned)
      }
    }
    let homeCursor = row.memoryCursor, sideCursor = row.sideMemoryCursor
    for (const entry of entries) {
      if (entry.chatId === row.homeChatId) homeCursor = entry.seq
      else sideCursor = entry.seq
    }
    const skipped=[...(semantic?.skipped || []),...(extraction?.skipped || [])]
    const diagnostics=skipped.length ? {skipped} : {}
    const suggestions=extraction?.suggestions || []
    if (draft.memory === files.memory) {
      const added=this.propose(id,now,suggestions,batch.entries)
      if (!recheck) this.setCursors(id,now,homeCursor,sideCursor,batch.checkpoint)
      return {checked:entries.length,changes:0,...added,...diagnostics}
    }
    if (Buffer.byteLength(draft.memory) > 128*1024) throw new Error('整理后的 MEMORY.md 超过 128 KB。')
    const copies=tidyCopies(semantic,extraction,now)
    const run: MemoryRun = {id:randomUUID(),botId:id,at:now,beforeMemory:files.memory,afterMemory:draft.memory,
      homeCursor,sideCursor,state:'applying',fileCopies:JSON.stringify(copies)}
    const organized = semantic ? semantic.retired.length + semantic.replaced.length +
      semantic.filed.reduce((total,topic)=>total+topic.count,0) : 0
    const changes=draft.learned.length + draft.merged + organized +
      (extraction?.automatic.length || 0) + (extraction?.replaced.length || 0)
    const anchor=this.db.get<{ id: string }>('SELECT id FROM messages WHERE chatId=? ORDER BY rowid DESC LIMIT 1',row.homeChatId)
    this.record(run,{source:'tidy',_homeChatId:row.homeChatId,_homeAnchor:anchor?.id ?? null,_changes:changes,
        evidence:[...draft.evidence,...(extraction?.evidence || [])],
        ...(recheck ? {} : {checkpoint:batch.checkpoint}),automatic:extraction?.automatic || [],
        filed:semantic?.filed || [],replaced:[...(semantic?.replaced || []),...(extraction?.replaced || [])],retired:semantic?.retired || [],mergedFacts:semantic?.mergedFacts || [],
        chats:new Set(entries.map(e=>e.chatId)).size,
        tookMs:Math.max(0,Date.now()-now),learned:draft.learned,merged:draft.merged},files)
    const added=this.propose(id,now,suggestions,batch.entries)
    return {checked:entries.length,...added,...diagnostics,changes}
  }
}
