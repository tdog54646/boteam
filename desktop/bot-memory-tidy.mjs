import { randomUUID } from 'node:crypto'
import { saveBotFiles } from './bot-files.mjs'
import { redact } from './native.mjs'
import { readAgentSettings } from './agent-settings.mjs'
import { isSystemAccount } from './auth-errors.mjs'
import { memoryReviewInput, applyMemoryOperations, appendMemoryCopies } from './bot-memory-operations.mjs'

const remember = /^(?:请?记住[：:\s]*|remember(?: that)?[\s:]+)([^\r\n]{1,1000})$/iu
const tooLate = () => new Error('记忆已修改，无法撤销这次整理。请查看当前 MEMORY.md。')
const day = 86_400_000

// Preserve Markdown structure and original line endings. Only merge identical consecutive,
// standalone bullet lines; identical text under another heading or in a code block has a meaning.
function draftMemory(original, entries, skipMerge) {
  const learned = [], known = new Set(), chunks = []
  let previous = '', fence = '', merged = 0
  const newline = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.match(/[^\n]*\n|[^\n]+$/g) ?? []
  for (let n = 0; n < lines.length; n++) {
    const chunk = lines[n], line = chunk.replace(/\r?\n$/,'')
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker && (!fence || (marker[0] === fence[0] && marker.length >= fence.length))) fence = fence ? '' : marker
    const fact = !fence && /^[-*] +(.+)$/.exec(line)?.[1].trim()
    if (fact) known.add(fact)
    const continuation = /^\s+\S/.test(lines[n+1] || '')
    if (!skipMerge && fact && line === previous && !continuation) merged++
    else chunks.push(chunk)
    previous = fact ? line : ''
  }
  for (const row of entries) {
    const fact = remember.exec(row.text.trim())?.[1].trim()
    if (fact && !known.has(fact) && redact(fact) === fact) {
      learned.push(fact)
      known.add(fact)
    }
  }
  let memory = chunks.join('')
  if (learned.length) {
    const separator = memory && !memory.endsWith('\n') ? newline : ''
    memory += separator + learned.map(fact=>'- '+fact).join(newline) + newline
  }
  return {memory,learned,merged}
}

export class BotMemoryTidy {
  constructor(profiles) {
    this.profiles = profiles
    this.db = profiles.db
    this.running = new Map()
    if (!this.db.all('PRAGMA table_info(bot_profiles)').some(col=>col.name==='sideMemoryCursor'))
      this.db.db.exec('ALTER TABLE bot_profiles ADD COLUMN sideMemoryCursor INTEGER NOT NULL DEFAULT 0')
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_memory_tidy_runs(
      id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      at INTEGER NOT NULL, beforeMemory TEXT NOT NULL, afterMemory TEXT NOT NULL,
      summary TEXT NOT NULL, homeCursor INTEGER NOT NULL, sideCursor INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN('applying','applied','undoing','undone')));
      CREATE INDEX IF NOT EXISTS bot_memory_tidy_owner ON bot_memory_tidy_runs(botId,at)`)
    if (!this.db.all('PRAGMA table_info(bot_memory_tidy_runs)').some(col=>col.name==='fileCopies'))
      this.db.db.exec("ALTER TABLE bot_memory_tidy_runs ADD COLUMN fileCopies TEXT NOT NULL DEFAULT '{}'")
  }
  setCursors(id,now,homeCursor,sideCursor) {
    this.db.run(`UPDATE bot_profiles SET lastTidy=?,memoryCursor=max(memoryCursor,?),
      sideMemoryCursor=max(sideMemoryCursor,?),maintenanceError='' WHERE botId=?`,now,homeCursor,sideCursor,id)
  }
  // The sqlite record precedes the file write. A restart can finish either half without
  // replaying a change over a third-party edit or forgetting the original for Undo.
  settle(run, files) {
    const undoing = run.state === 'undoing'
    const from = undoing ? run.afterMemory : run.beforeMemory
    const to = undoing ? run.beforeMemory : run.afterMemory
    if (files.memory === from) {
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
    this.db.transaction(() => {
      if (!undoing) this.setCursors(run.botId,run.at,run.homeCursor,run.sideCursor)
      this.db.run('UPDATE bot_memory_tidy_runs SET state=? WHERE id=?',undoing?'undone':'applied',run.id)
    })
  }
  recover(id) {
    const run = this.db.get("SELECT * FROM bot_memory_tidy_runs WHERE botId=? AND state IN('applying','undoing')",id)
    if (run) this.settle(run,this.profiles.files(id))
  }
  prune(id,now) {
    this.db.run("DELETE FROM bot_memory_tidy_runs WHERE botId=? AND at<? AND state IN ('applied','undone')",id,now-90*day)
  }
  history(id) {
    this.profiles.row(id)
    this.recover(id)
    this.prune(id,Date.now())
    return this.db.all(`SELECT id,at,summary,state,fileCopies FROM bot_memory_tidy_runs WHERE botId=?
      ORDER BY at DESC,rowid DESC LIMIT 100`,id)
      .map(row=>{
        const topicLines = JSON.parse(row.fileCopies)
        delete topicLines.archive
        return {id:row.id,at:row.at,...JSON.parse(row.summary),topicLines,undone:row.state==='undone'}
      })
  }
  undo(id,runId) {
    this.profiles.row(id)
    this.recover(id)
    this.prune(id,Date.now())
    const run = this.db.get('SELECT * FROM bot_memory_tidy_runs WHERE botId=? AND id=?',id,runId)
    if (!run) throw new Error('未找到这次记忆整理。')
    if (run.state === 'undone') return
    const files = this.profiles.files(id)
    if (files.memory !== run.afterMemory) throw tooLate()
    this.db.run("UPDATE bot_memory_tidy_runs SET state='undoing' WHERE id=?",run.id)
    this.settle({...run,state:'undoing'},files)
  }
  run(id,now) {
    const existing = this.running.get(id)
    if (existing) return existing
    const ws = this.profiles.workspace
    const pending = ws.accountOperation(this.collect(id,now)).catch(error => {
      if (!ws.closed) this.db.run('UPDATE bot_profiles SET lastTidy=max(lastTidy,?),maintenanceError=? WHERE botId=?',
        now,redact(error.message).slice(0,350),id)
      throw error
    }).finally(() => {
      this.running.delete(id)
      if (!ws.closed) ws.notify()
    })
    this.running.set(id,pending)
    return pending
  }
  async collect(id,now) {
    this.recover(id)
    this.prune(id,now)
    const row = this.profiles.row(id)
    const files = this.profiles.files(id)
    const entries = this.db.all(`SELECT m.rowid AS seq,m.chatId,m.text FROM messages m WHERE m.author='user'
      AND ((m.chatId=$home AND m.rowid>$homeCursor) OR (m.rowid>$sideCursor AND EXISTS(
        SELECT 1 FROM bot_side_chats side WHERE side.chatId=m.chatId AND side.botId=$id)))
      AND NOT EXISTS(SELECT 1 FROM channel_chats channel WHERE channel.chatId=m.chatId)
      AND json_array_length(m.recipients)=1 AND json_extract(m.recipients,'$[0]')=$id
      ORDER BY m.rowid LIMIT 1000`,{home:row.homeChatId,homeCursor:row.memoryCursor,sideCursor:row.sideMemoryCursor,id})
    const last = this.db.get('SELECT state,beforeMemory FROM bot_memory_tidy_runs WHERE botId=? ORDER BY at DESC,rowid DESC LIMIT 1',id)
    const restored = last?.state==='undone' && last.beforeMemory===files.memory
    const draft = draftMemory(files.memory,entries,restored)
    let semantic
    const review = (!restored || entries.length) && memoryReviewInput(draft.memory,entries)
    if (review) {
      const ws = this.profiles.workspace, bot = ws.bot(id), account = this.db.account(bot.accountId)
      const sample = ws.adapters[account.provider]?.followupSuggestion
      if (sample) {
        const revision = ws.bindingRevisions.get(account.id)
        if (ws.accounts.updating.has(account.id) || readAgentSettings(this.db).agents[account.provider]?.enabled===false)
          throw new Error('此 Bot 的智能体暂时不可用。')
        if (isSystemAccount(account)) await ws.accounts.current(account)
        const signal = AbortSignal.any([ws.lifetime.signal,AbortSignal.timeout(55_000)])
        const response = await sample({account,bot,prompt:review.prompt,instructions:review.instructions,transcript:review.transcript,signal})
        signal.throwIfAborted()
        if (ws.closed || ws.bot(id).accountId!==account.id || revision!==ws.bindingRevisions.get(account.id) ||
            this.profiles.config(this.profiles.row(id)).paused) return
        if (this.profiles.files(id).revision !== files.revision) throw new Error('整理期间记忆已修改，已保留当前文件。')
        semantic = applyMemoryOperations(draft.memory,review.facts,response)
        draft.memory = semantic.memory
        draft.merged += semantic.merged
      }
    }
    let homeCursor = row.memoryCursor, sideCursor = row.sideMemoryCursor
    for (const entry of entries) {
      if (entry.chatId === row.homeChatId) homeCursor = entry.seq
      else sideCursor = entry.seq
    }
    if (draft.memory === files.memory) { this.setCursors(id,now,homeCursor,sideCursor); return }
    if (Buffer.byteLength(draft.memory) > 128*1024) throw new Error('整理后的 MEMORY.md 超过 128 KB。')
    const run = {id:randomUUID(),botId:id,at:now,beforeMemory:files.memory,afterMemory:draft.memory,
      homeCursor,sideCursor,state:'applying',fileCopies:JSON.stringify(semantic?.copies || {}),summary:JSON.stringify({
        filed:semantic?.filed || [],replaced:semantic?.replaced || [],retired:semantic?.retired || [],mergedFacts:semantic?.mergedFacts || [],
        chats:new Set(entries.map(e=>e.chatId)).size,
        tookMs:Math.max(0,Date.now()-now),learned:draft.learned,merged:draft.merged})}
    this.db.run(`INSERT INTO bot_memory_tidy_runs(id,botId,at,beforeMemory,afterMemory,homeCursor,sideCursor,state,summary,fileCopies)
      VALUES($id,$botId,$at,$beforeMemory,$afterMemory,$homeCursor,$sideCursor,$state,$summary,$fileCopies)`,run)
    this.settle(run,files)
  }
}
