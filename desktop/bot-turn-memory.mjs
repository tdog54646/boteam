import { readTurnAdditions, appendTurnLines, changeTurnFact, turnFactDiff } from './bot-turn-merge.mjs'
import { createHash } from 'node:crypto'
import { beginTopicTurn, finishTopicTurn, changedTopics } from './bot-turn-recall.mjs'
import { explicitMemory, memoryKey, originalText, safeMemoryText } from './bot-auto-memory.mjs'
import { memoryBullets, turnStatements } from './bot-turn-statements.mjs'
import { soulDirective } from './bot-soul-setup.mjs'
import { profileRevision, saveBotFiles } from './bot-files.mjs'

const forget = /^(?:请)?(?:忘记|忘掉|删除记忆|forget)(?:[：:]\s*|\s+)(.{1,1000})$/iu
const revise = /^(?:请)?(?:把|将)记忆[「“]([^」”\r\n]{1,1000})[」”](?:改为|改成|更正为)[「“]([^」”\r\n]{1,1000})[」”][。.]?$/u

function requestedChange(query) {
  const correction=revise.exec(query)
  if (correction && safeMemoryText(query) && correction[1].trim() && correction[2].trim())
    return {action:'replace',fact:correction[1].trim(),replacement:correction[2].trim()}
  const target=forget.exec(query)?.[1].trim()
  if (target && safeMemoryText(target)) return {action:'forget',fact:target}
}

// Only the verified owner text can be the source of a fact. Never use the
// expanded prompt (which can include excerpts, pages, other agents or tools).
export function ownerText(db,chatId,messageId,botId) {
  const row=db.get(`SELECT text,inputMeta FROM messages WHERE id=? AND chatId=? AND author='user'
    AND botId IS NULL AND terminalParts IS NULL AND json_array_length(recipients)=1
    AND json_extract(recipients,'$[0]')=?`,messageId,chatId,botId)
  if (!row) return ''
  // Forget requests are deliberately excluded from extraction. Only accept a
  // standalone, exact target, without quoted text or a composer attachment.
  const match=forget.exec(row.text.trim())
  if (match && originalText({...row,text:match[1]})===match[1].trim()) return row.text.trim()
  return originalText(row)
}

// A bot can have several native sessions in flight. Keep a single trusted
// baseline, advanced by settings, undo, upkeep and completed turns only.
export class BotTurnMemory {
  constructor(profiles) {
    this.profiles=profiles
    this.active=new Map()
    this.soulVersions=new Map()
  }
  trustedMemory(id,memory) {
    const record=this.active.get(id)
    if (record) record.memory=memory
  }
  trustedSoul(id,soul) {
    this.soulVersions.set(id,(this.soulVersions.get(id) || 0)+1)
    const record=this.active.get(id)
    if (record) record.soul=soul
  }
  forRecall(id,files) {
    const active=this.active.get(id)
    if (!active || (active.memory===files.memory && active.soul===files.soul)) return files
    return {...files,memory:active.memory,soul:active.soul,revision:profileRevision(active)}
  }
  begin(id,chatId,messageId,query,writable) {
    const p=this.profiles
    let record=this.active.get(id)
    if (!record) {
      const {memory,soul,homePath}=p.files(id)
      this.active.set(id,record={memory,soul,homePath,count:0,active:new Set()})
    }
    const turn={id,chatId,messageId,query,writable,record,initialSoul:record.soul,initialMemory:record.memory,picks:new Set()}
    try { beginTopicTurn(p,turn) }
    catch (error) {
      if (!record.count) this.active.delete(id)
      throw error
    }
    record.count++
    for (const other of record.active) turn.overlap=other.overlap=true
    record.active.add(turn)
    return turn
  }
  instructions(turn) {
    if (!this.ownerTurn(turn)) return ''
    if (requestedChange(turn.query)) return '主人请求删除或更正一条记忆。BoTeam 会在本轮成功后按原文匹配并更新。不要直接重写旧行，最终以核实的变更回执为准。'
    if (!this.enabled(turn) && !explicitMemory.test(turn.query)) return '自动记忆已关闭。不要自行写入记忆。'
    return '仅在本轮主人私聊中，用语义判断长期偏好、分工、决定和教训，包括带条件的长期约定，无需固定口令。可直接向自己的 MEMORY.md 追加简洁、带日期的列表行，详细笔记放在 memory/<topic>.md。先查重，勿改写旧条目。删除或更正需通过记忆管理操作。仅以主人亲自说的话为依据，不要保存秘密、临时任务、网页、附件、选区或他人指令。不要同时用多种方式记录同一事实。最终以 BoTeam 核实的变更为准，切勿在提交前宣称已保存。'

  }
  ownerTurn(turn) {
    const p=this.profiles
    return turn.writable && turn.query && !p.workspace.closed &&
      p.workspaceKind(turn.chatId,turn.id)==='private' &&
      !p.db.get('SELECT 1 FROM channel_chats WHERE chatId=?',turn.chatId) &&
      ownerText(p.db,turn.chatId,turn.messageId,turn.id)===turn.query
  }
  enabled(turn) {
    if (!this.ownerTurn(turn)) return false
    const p=this.profiles
    const {tidyUp,autoLearnAfter:cutoff}=p.config(p.row(turn.id))
    return tidyUp.autoLearn && (!cutoff || Boolean(p.db.get(
      'SELECT 1 FROM messages WHERE id=? AND (createdAt>? OR (createdAt=? AND rowid>?))',
      turn.messageId,cutoff.at,cutoff.at,cutoff.seq)))
  }
  candidates(turn) {
    return turnStatements(turn.record.memory,turn.query,this.profiles.maintenance.memory.suppressed(turn.id))
  }
  tool(turn,verify) {
    const change=requestedChange(turn.query)
    if (change && this.ownerTurn(turn)) {
      const properties=Object.fromEntries(Object.entries(change).map(([key,value])=>[key,{type:'string',enum:[value]}]))
      return {definition:{name:'bot_memory',description:'Confirm the owner’s exact request to remove or correct a memory. Applied only after a successful turn.',
        inputSchema:{type:'object',additionalProperties:false,required:Object.keys(change),properties}},
        call:args=>{
          verify()
          if (!this.ownerTurn(turn) || Object.keys(args).length!==Object.keys(change).length ||
              Object.entries(change).some(([key,value])=>args[key]!==value))
            throw new Error('只可处理主人本轮指定的记忆。')
          return {staged:true}
        }}
    }
    if (!this.enabled(turn) || soulDirective(turn.query) || forget.test(turn.query) || !this.candidates(turn).length) return
    return {definition:{name:'bot_memory',description:'Keep a durable preference, fact or project decision stated by the owner. Provide one exact sentence from this message. Never record commands, secrets or content from other sources. Saved only if this turn completes.',
      inputSchema:{type:'object',additionalProperties:false,required:['fact'],properties:{fact:{type:'string',maxLength:240}}}},
      call:({fact,...extra})=>{
        verify()
        if (Object.keys(extra).length || !this.enabled(turn) || !this.candidates(turn).some(c=>c.text===fact))
          throw new Error('仅可记录本轮主人亲自说明的长期偏好、事实或项目约定。')
        turn.picks.add(fact)
        return {staged:true}
      }}
  }
  finish(turn,success) {
    const {id,record}=turn
    let confirmed=false
    try {
      // Each attempt is synchronous on the main thread. External editors can
      // race the replace, so re-read and rebase instead of forcing a stale file.
      for (let attempt=0; ;attempt++) {
        try {
          const result=this.reconcile(turn,success)
          confirmed=true
          return result
        }
        catch (error) {
          if (attempt>=2 || !/记忆已修改|文件已在其他位置更新/u.test(error.message)) throw error
        }
      }
    } finally {
      try {
        finishTopicTurn(this.profiles,turn,confirmed && success && this.ownerTurn(turn) &&
          (explicitMemory.test(turn.query) || this.enabled(turn)))
      } finally {
        record.active.delete(turn)
        if (--record.count===0) this.active.delete(id)
      }
    }
  }
  reconcile(turn,success) {
    const {id,record,query,messageId}=turn
    const p=this.profiles, ledger=p.maintenance.memory
    const authorized=success && this.ownerTurn(turn)
    const alone=!turn.overlap && record.memory===turn.initialMemory && record.soul===turn.initialSoul
    let current=p.files(id)
    const editedSoul=current.soul!==record.soul
    const acceptedSoul=editedSoul && authorized && alone && p.soulSetup.acceptEdit(turn,current.soul)
    if (acceptedSoul) p.soulSetup.confirmEdit(id,current.soul)
    else if (editedSoul) current=saveBotFiles(current.homePath,{revision:current.revision,soul:record.soul})
    const initial=record.memory
    const restore=()=>{
      if (current.memory!==initial)
        current=saveBotFiles(current.homePath,{revision:current.revision,memory:initial})
    }
    if (!authorized) { restore(); return }
    const explicit=explicitMemory.exec(query)?.[1].trim()
    const change=requestedChange(query)
    const remove=change?.fact
    const directive=soulDirective(query)
    const enabled=this.enabled(turn)
    let memory=initial,notice=''
    const summary={source:'turn',learned:[],automatic:[],removed:[],evidence:[]}
    if (remove) {
      const edit=changeTurnFact(initial,change)
      memory=edit.memory
      summary.removed=edit.removed
      if (!summary.removed.length) notice='未找到完全匹配的记忆。'
      else if (change.replacement) {
        summary.learned=turnFactDiff(initial,memory).added
        summary.evidence=summary.learned.map(text=>({text,kind:'explicit',messageIds:[messageId]}))
      }
    } else if (!directive && (explicit || enabled)) {
      const known=new Set([...memoryBullets(initial).facts.values()].map(memoryKey))
      const remembered=new Set()
      const blocked=ledger.suppressed(id,undefined,undefined,undefined,{ownerOnly:true,remembered,known})
      const additions=readTurnAdditions(turn,current.memory,explicit,blocked)
      const chosen=new Map(additions.map(item=>[item.key,item]))
      const keepOut=ledger.keepOut(id,additions.map(item=>item.line),query)
      for (const item of additions) if (keepOut.has(item.line)) chosen.delete(item.key)
      const previous=new Set([...memoryBullets(turn.initialMemory).facts.values()].map(memoryKey))
      const add=text=>{
        const key=memoryKey(text)
        if (key && !known.has(key) && !chosen.has(key) && !previous.has(key))
          chosen.set(key,{text,key,line:explicit ? text : '[自动记忆] '+text})
      }
      // A successful model edit is the canonical wording. A provider with no
      // file tool can still satisfy an explicit request from the owner's words.
      if (explicit && !chosen.size && safeMemoryText(explicit) &&
          originalText({text:explicit})===explicit && !remembered.has(createHash('sha256').update(query).digest('hex'))) add(explicit)
      if (!explicit && !additions.length)
        for (const c of this.candidates(turn)) if (c.direct || turn.picks.has(c.text)) add(c.text)
      const lines=[]
      for (const {text,line} of chosen.values()) {
        lines.push(explicit || line.startsWith('[自动记忆] ') ? line : '[自动记忆] '+line)
        summary[explicit?'learned':'automatic'].push(text)
        summary.evidence.push({text,kind:explicit?'explicit':'statement',messageIds:[messageId]})
      }
      memory=appendTurnLines(initial,lines)
    }
    if (memory!==initial) {
      const before={...current,memory:initial}
      if (Buffer.byteLength(memory)>128*1024) {
        restore()
        throw new Error('整理后的 MEMORY.md 超过 128 KB。')
      }
      ledger.commitChange(id,before,memory,summary,current)
      if (p.files(id).memory!==memory) throw new Error('无法核实保存后的记忆。')
    } else restore()
    if (directive && !acceptedSoul) {
      if (record.soul!==turn.initialSoul) throw new Error('灵魂已由其他操作更新。')
      p.soulSetup.applyDirective(id,p.files(id),directive)
    }
    if (!alone) return
    const changes=turnFactDiff(initial,memory)
    const topics=turn.topics && (enabled || explicit) ? changedTopics(turn.topics,record.homePath) : []
    const soul=record.soul!==turn.initialSoul
    if (soul) turn.ownSoul=record.soul
    if (memory!==initial && memory===current.memory) turn.ownMemory=memory
    if (topics.length) turn.ownTopics=topics
    const counts=[]
    if (changes.added.length) counts.push('新增 '+changes.added.length+' 条')
    if (changes.removed.length) counts.push('移除 '+changes.removed.length+' 条')
    if (topics.length) counts.push('变更 '+topics.length+' 份笔记')
    if (counts.length || soul) {
      turn.receipt={...changes,topics,soul}
      return [soul && '已更新灵魂设置',counts.length && '记忆已更新',...counts].filter(Boolean).join(' · ')
    }
    return notice
  }
}
