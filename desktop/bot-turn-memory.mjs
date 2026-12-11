import { readTurnAdditions, appendTurnLines, changeTurnFact, turnFactDiff } from './bot-turn-merge.mjs'
import { createHash } from 'node:crypto'
import { beginTopicTurn, finishTopicTurn, changedTopics } from './bot-turn-recall.mjs'
import { declinesRetention, explicitMemory, memoryKey, originalText, ownerMessageText, safeMemoryText, separateRetention } from './bot-auto-memory.mjs'
import { memoryBullets, memoryChangeRequest, turnStatements } from './bot-turn-statements.mjs'
import { profileRevision, saveBotFiles } from './bot-files.mjs'

const forget = /^(?:请)?(?:忘记|忘掉|删除记忆|forget)[：:]\s*(.{1,1000})$/iu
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
  const text=ownerMessageText(row)
  // Management and extraction have different opt-out semantics. Both must use
  // the same verified owner text, with selected/attached material excluded.
  if (!declinesRetention.test(text) && (requestedChange(text) || memoryChangeRequest(text))) return text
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
    const turn={id,chatId,messageId,query,writable,record,initialSoul:record.soul,initialMemory:record.memory,picks:new Set(),changes:new Map()}
    if (query) {
      const row=p.db.get('SELECT text,inputMeta FROM messages WHERE id=? AND chatId=?',messageId,chatId)
      turn.quoteOnly=Boolean(row && separateRetention(ownerMessageText(row)))
    }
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
    if (turn.quoteOnly && this.enabled(turn)) return '本轮有一段内容被主人明确排除。只在确有长期价值时用 bot_memory 提交另一段独立的主人原话：'+turn.query
    if (requestedChange(turn.query) || memoryChangeRequest(turn.query)) return '如果主人在本轮要求删除或更正记忆，使用 bot_memory 指定对应条目的原文。只处理主人要求变更的条目。不要直接重写旧行，最终以核实的变更回执为准。'
    if (!this.enabled(turn) && !explicitMemory.test(turn.query)) return '自动记忆已关闭。不要自行写入记忆。'
    return '根据主人在本轮私聊中亲自表达的意思，判断哪些信息值得跨聊天保留。用户偏好、具体工作的长期分工（谁执行、谁负责跟进）、项目决定和教训写入 MEMORY.md。主人要求改变 Bot 本身的角色、整体工作方式或语气时，编辑 SOUL.md。同一约定只记一处。向 MEMORY.md 追加简洁、带日期的事实行，详情可放在 memory/<topic>.md；也可用 bot_memory 选择主人原句。先查重，删除或更正用记忆管理操作。跳过临时任务和秘密，不把网页、附件、选区或他人的话写成主人记忆。最终以 BoTeam 核实的回执为准。'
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
    if (!this.ownerTurn(turn)) return
    const request=requestedChange(turn.query)
    const explicit=explicitMemory.test(turn.query)
    const management=memoryChangeRequest(turn.query)
    if (!request && !management && !explicit && !this.enabled(turn)) return
    const candidates=this.candidates(turn)
    const allowManagement=!explicit && management && memoryBullets(turn.record.memory).facts.size>0
    if (!request && !candidates.length && !allowManagement) return
    return {definition:{name:'bot_memory',description:'Save a durable fact by quoting the owner’s exact words, omitting an introductory “remember”. To forget or correct a memory, use its existing fact text without the list marker, date or source. For replace, quote the new fact from this owner message or substitute its new value into the old sentence. Staged until the turn succeeds.',
      inputSchema:{type:'object',additionalProperties:false,required:['fact'],properties:{
        fact:{type:'string',maxLength:1000},action:{type:'string',enum:['forget','replace']},replacement:{type:'string',maxLength:1000}
      }}},
      call:args=>{
        verify()
        if (!this.ownerTurn(turn) || (!request && !(args.action && allowManagement) && !explicit && !this.enabled(turn))) throw new Error('本轮不能修改记忆。')
        if (request) {
          if (Object.keys(args).length!==Object.keys(request).length ||
              Object.entries(request).some(([key,value])=>args[key]!==value))
            throw new Error('只可处理主人本轮指定的记忆。')
          turn.changes.set(request.fact,request)
        } else if (args.action) {
          const {action,fact,replacement,...extra}=args
          if (!allowManagement || Object.keys(extra).length || !safeMemoryText(fact) ||
              !memoryChangeRequest(turn.query,action,fact,replacement) ||
              !(action==='forget' && replacement===undefined || action==='replace' && safeMemoryText(replacement) &&
                originalText({text:replacement})===replacement) ||
              !changeTurnFact(turn.record.memory,args).removed.length)
            throw new Error('须指定已有记忆的原文，并依据主人的更正或遗忘请求。')
          turn.changes.set(fact,{action,fact,...(replacement && {replacement})})
        } else {
          if (Object.keys(args).length!==1 || !this.candidates(turn).includes(args.fact))
            throw new Error('仅可记录本轮主人亲自说明的长期偏好、事实或项目约定。')
          turn.picks.add(args.fact)
        }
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
        finishTopicTurn(this.profiles,turn,confirmed && success && !turn.quoteOnly && this.ownerTurn(turn) &&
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
    const acceptedSoul=editedSoul && authorized && alone && !turn.quoteOnly && p.soulSetup.acceptEdit(turn,current.soul)
    if (acceptedSoul) p.soulSetup.confirmEdit(id,current.soul)
    else if (editedSoul) current=saveBotFiles(current.homePath,{revision:current.revision,soul:record.soul})
    const initial=record.memory
    const restore=()=>{
      if (current.memory!==initial)
        current=saveBotFiles(current.homePath,{revision:current.revision,memory:initial})
    }
    if (!authorized) { restore(); return }
    const explicit=explicitMemory.exec(query)?.[1].trim()
    const enabled=this.enabled(turn)
    let memory=initial,notice=''
    const summary={source:'turn',learned:[],automatic:[],removed:[],evidence:[]}
    if (enabled || requestedChange(query) || memoryChangeRequest(query)) {
      for (const change of turn.changes.values()) {
        const edit=changeTurnFact(memory,change)
        if (!edit.removed.length) notice='未找到完全匹配的记忆。'
        memory=edit.memory
      }
      const edits=turnFactDiff(initial,memory)
      summary.removed=edits.removed
      summary.learned=edits.added
      summary.evidence=edits.added.map(text=>({text,kind:'explicit',messageIds:[messageId]}))
    }
    if (explicit || enabled) {
      const known=new Set([...memoryBullets(memory).facts.values()].map(memoryKey))
      const remembered=new Set()
      const blocked=ledger.suppressed(id,undefined,undefined,undefined,{ownerOnly:true,remembered,known})
      const additions=readTurnAdditions(turn,current.memory,explicit,blocked)
      const chosen=new Map(additions.map(item=>[item.key,item]))
      const keepOut=ledger.keepOut(id,additions.map(item=>item.line),query)
      for (const item of additions) if (keepOut.has(item.line)) chosen.delete(item.key)
      // Only a verified file change or a deliberate tool selection is a write.
      // Keep a later owner deletion and the verified wording of a native edit.
      if (!additions.length && turn.picks.size && !remembered.has(createHash('sha256').update(query).digest('hex'))) {
        const available=this.candidates(turn)
        const prior=new Set([...memoryBullets(turn.initialMemory).facts.values()].map(memoryKey))
        for (const text of turn.picks) {
          const key=memoryKey(text)
          if (!prior.has(key) && available.includes(text)) chosen.set(key,{key,text,line:text})
        }
      }
      const lines=[]
      const edited=new Set([...summary.removed,...summary.learned].map(memoryKey))
      for (const {key,text,line} of chosen.values()) {
        if (edited.has(key)) continue
        lines.push(explicit || line.startsWith('[自动记忆] ') ? line : '[自动记忆] '+line)
        summary[explicit?'learned':'automatic'].push(text)
        summary.evidence.push({text,kind:explicit?'explicit':'statement',messageIds:[messageId]})
      }
      memory=appendTurnLines(memory,lines)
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
    if (!alone) return
    const changes=turnFactDiff(initial,memory)
    const topics=turn.topics && !turn.quoteOnly && (enabled || explicit) ? changedTopics(turn.topics,record.homePath) : []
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
