import { requestHints } from './manager/associations.mts'
import { withdrawTransfers } from './manager/transfer.mts'
import type { Database } from './database.mts'
import type {
  BotItem, ItemActor, ItemChange, ItemEdit, ItemEventInput, ItemEventRow, ItemKind, ItemOperation,
  ItemRecord, ItemRow, ItemStatus, ItemWrite, QuestionState,
} from './bot-item-types.mts'
import { isItemClosed as closed, isItemStatus } from '../shared/bot-item-status.mts'
import { decodeItem, decodeEvent } from './bot-item-data.mts'
import { normalizeItemQuestions, answerItemQuestions } from '../shared/bot-item-questions.mts'
import { randomUUID } from 'node:crypto'
import { addCommitments, commitments, managedItem } from './bot-item-commitments.mts'
import { attachItemLinks, checkItemDelivery, linkItemRefs, recordItemSignOff, recordItemWorker } from './bot-item-links.mts'

type StatusDetails = Pick<ItemRecord, 'waitNote' | 'ask' | 'options'> & Partial<QuestionState> & { status: ItemStatus | null }

const unreadableQuestions = () => new Error('无法读取事项问题。请重新提问或更改事项状态。')
const limits = {title:200,description:20000,doneMeans:2000,text:8000,waitNote:200,ask:500,option:150}
const has = <T extends object, K extends keyof T>(obj: T, field: K): obj is T & Required<Pick<T, K>> => Object.hasOwn(obj, field) && obj[field] !== undefined

function checkedText(value: unknown, field: keyof typeof limits) {
  if (typeof value !== 'string' || value.length > limits[field] || value.includes('\0') ||
      (field === 'title' && !value.trim())) throw new Error('事项内容为空、过长或无效，请修改后重试。')
  return value.trim()
}

function checkedStatus(value: ItemStatus) {
  if (!isItemStatus(value)) throw new Error('无效的事项状态。')
  return value
}

function askEventChanges(detail: Pick<ItemRecord, 'options' | 'questions'>): ItemChange[] {
  return [{field:'options',after:detail.options},{field:'questions',after:detail.questions}]
}

function statusDetails(item: StatusDetails, input: ItemEdit, status: ItemStatus, actor: ItemActor) {
  const entering = item.status !== status
  let waitNote = status === 'waiting' ? item.waitNote : ''
  let ask = status === 'needs_you' ? item.ask : ''
  let options = status === 'needs_you' ? item.options : []
  if (has(input,'waitNote')) {
    if (status !== 'waiting') throw new Error('等待原因只适用于等待中事项。')
    waitNote = checkedText(input.waitNote,'waitNote')
    if (!waitNote || /[\r\n]/.test(waitNote)) throw new Error('请用一行文字说明正在等什么。')
  }
  if (status === 'waiting' && entering) {
    if (!waitNote) throw new Error('请填写等待原因。')
    if (actor === 'bot' && item.status === 'needs_you') throw new Error('事项正在等主人答复，请将进展补充在评论中。')
  }
  if (has(input,'ask') || has(input,'options')) {
    if (status !== 'needs_you') throw new Error('请将需要主人决定的事项设为「需要你」。')
    if (has(input,'ask')) {
      const question = checkedText(input.ask,'ask')
      if (!question) throw new Error('请填写问题。')
      if (question !== ask) options = []
      ask = question
    }
    if (has(input,'options')) {
      if (!ask || !Array.isArray(input.options) || input.options.length > 8) throw new Error('请为问题提供有效的选项。')
      options = input.options.map(value => checkedText(value,'option'))
      if (options.some(value => !value) || new Set(options).size !== options.length) throw new Error('问题选项不能为空或重复。')
    }
  }
  let questions = status === 'needs_you' ? item.questions || [] : []
  if (has(input,'questions')) {
    if (status !== 'needs_you' || has(input,'ask') || has(input,'options')) throw new Error('请在「需要你」中单独提供问题列表。')
    const normalized = normalizeItemQuestions(input.questions)
    questions = normalized
    ask = normalized[0].prompt
    options = normalized[0].options.map(option => option.label)
  } else if (has(input,'ask') || has(input,'options')) {
    questions = [{prompt:ask,options:options.map(label => ({label}))}]
  }
  const changed = JSON.stringify(questions) !== JSON.stringify(item.questions || [])
  const askId = questions.length ? (changed ? randomUUID() : item.askId ?? null) : null
  const state = askId ? JSON.stringify({askId,questions,answers:changed ? questions.map(()=>null) : item.answers}) : ''
  return {waitNote,ask,options,questions,askId,state}
}

// A savepoint also works when dispatch or chat delivery owns the outer transaction.
function transaction<T>(db: Database, action: () => T) {
  db.db.exec('SAVEPOINT write_bot_item')
  try {
    const value = action()
    db.db.exec('RELEASE write_bot_item')
    return value
  } catch (error) {
    db.db.exec('ROLLBACK TO write_bot_item; RELEASE write_bot_item')
    throw error
  }
}

// A progress note from the verified coordinator can update the display
// version of its own pending observations. Never cross an intervening edit,
// adopt another request's watch or extend its lease. Run inside the item write.
function retainWaitingProgress(db:Database,item:ItemRecord,input:ItemWrite) {
  if (input.actor!=='bot' || !input.taskId || item.status!=='waiting' || !managedItem(db,item.id)) return
  db.run(`UPDATE orchestration_pr_watches SET itemVersion=itemVersion+1
    WHERE itemId=? AND itemVersion=? AND event IS NULL AND batchId IN (
      SELECT b.id FROM worker_batches b JOIN collaboration_turns c ON c.rootId=b.rootId AND c.actorId=b.actorId
      JOIN collaboration_roots r ON r.id=c.rootId AND r.stopped=0 AND r.ownerId=b.actorId
      JOIN tasks t ON t.id=c.taskId AND t.botId=c.actorId AND t.chatId=b.chatId
      WHERE t.id=? AND t.status='running' AND t.verifiedKey<>'' AND b.actorId=? AND b.chatId=?
        AND c.kind IN ('initial','return','handoff') AND b.state IN ('waiting','active','returning','closed'))`,
    item.id,item.version,input.taskId,item.botId,item.chatId)
}

export class BotItems {
  readonly db: Database
  readonly afterWrite?: (botId: string) => void

  readonly interrupt?: (id:string)=>void

  constructor(db: Database, afterWrite?: (botId: string) => void, interrupt?: (id:string)=>void) {
    this.interrupt = interrupt
    this.db = db
    this.afterWrite = afterWrite
    transaction(db, () => {
      const columns = db.all('PRAGMA table_info(bot_items)')
      const legacy = columns.length > 0 && !columns.some(col => col.name === 'number')
      // The old unique (botId,taskId) allowed just one finding per turn. Each native call may create an item.
      if (legacy) db.db.exec('ALTER TABLE bot_items RENAME TO bot_items_legacy')
      db.db.exec(`
        CREATE TABLE IF NOT EXISTS bot_items(
          id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          taskId TEXT NOT NULL DEFAULT '',chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          title TEXT NOT NULL,detail TEXT NOT NULL DEFAULT '',status TEXT NOT NULL,updatedAt INTEGER NOT NULL,
          number INTEGER UNIQUE,doneMeans TEXT NOT NULL DEFAULT '',version INTEGER NOT NULL DEFAULT 1,
          snoozedUntil INTEGER,createdAt INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS bot_items_by_bot ON bot_items(botId,updatedAt);
        CREATE INDEX IF NOT EXISTS bot_items_by_task ON bot_items(botId,taskId);
        CREATE TABLE IF NOT EXISTS bot_item_events(
          id TEXT PRIMARY KEY,itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
          actor TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL,status TEXT NOT NULL,taskId TEXT NOT NULL DEFAULT '',messageId TEXT,
          changes TEXT NOT NULL DEFAULT '[]',attachmentIds TEXT NOT NULL DEFAULT '[]',createdAt INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS bot_item_history ON bot_item_events(itemId,createdAt);
        CREATE INDEX IF NOT EXISTS bot_item_link_events ON bot_item_events(taskId,itemId) WHERE actor='bot' AND kind='linked';
        CREATE TABLE IF NOT EXISTS bot_item_requests(
          botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,requestKey TEXT NOT NULL,
          itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,operation TEXT NOT NULL,
          PRIMARY KEY(botId,requestKey));
        CREATE TRIGGER IF NOT EXISTS bot_item_legacy_insert AFTER INSERT ON bot_items WHEN NEW.number IS NULL BEGIN
          UPDATE bot_items SET number=(SELECT COALESCE(MAX(number),0)+1 FROM bot_items),createdAt=NEW.updatedAt WHERE id=NEW.id;
          INSERT INTO bot_item_events(id,itemId,actor,kind,title,status,taskId,createdAt)
            VALUES(lower(hex(randomblob(16))),NEW.id,'bot','created',NEW.title,NEW.status,NEW.taskId,NEW.updatedAt);
        END;`)
      if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bot_item_links'")) {
        db.db.exec(`CREATE TABLE bot_item_links(itemId TEXT NOT NULL REFERENCES bot_items(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,ref TEXT NOT NULL,PRIMARY KEY(itemId,kind,ref));
          INSERT OR IGNORE INTO bot_item_links(itemId,kind,ref)
          SELECT i.id,'dispatch',i.taskId FROM bot_items i JOIN bot_item_requests r ON i.id=r.itemId
          WHERE r.operation='create' AND r.requestKey='dispatch:'||i.taskId;`)
      }
      db.db.exec(`CREATE TABLE IF NOT EXISTS bot_item_pr_purposes(
        itemId TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'pr' CHECK(kind='pr'),ref TEXT NOT NULL,
        purpose TEXT NOT NULL CHECK(purpose IN ('delivery','reference','merge')),
        PRIMARY KEY(itemId,ref),FOREIGN KEY(itemId,kind,ref) REFERENCES bot_item_links(itemId,kind,ref) ON DELETE CASCADE)`)
      db.db.exec(`CREATE TABLE IF NOT EXISTS bot_item_commitments(
          itemId TEXT PRIMARY KEY REFERENCES bot_items(id) ON DELETE CASCADE,criteria TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bot_item_unconfirmed_prs(
          itemId TEXT NOT NULL,ref TEXT NOT NULL,PRIMARY KEY(itemId,ref),
          FOREIGN KEY(itemId,ref) REFERENCES bot_item_pr_purposes(itemId,ref) ON DELETE CASCADE)`)
      const itemColumns = db.all('PRAGMA table_info(bot_items)').map(column => column.name)
      for (const [column,initial] of [['waitNote',''],['ask',''],['options','[]'],['questionState','']]) {
        if (!itemColumns.includes(column)) db.db.exec(`ALTER TABLE bot_items ADD COLUMN ${column} TEXT NOT NULL DEFAULT '${initial}'`)
      }
      db.db.exec('CREATE INDEX IF NOT EXISTS bot_item_link_targets ON bot_item_links(kind,ref)')
      if (legacy) db.db.exec(`
        INSERT INTO bot_items(id,botId,taskId,chatId,title,detail,status,updatedAt)
          SELECT id,botId,taskId,chatId,title,detail,status,updatedAt FROM bot_items_legacy ORDER BY rowid;
        DROP TABLE bot_items_legacy;`)
    })
  }

  row(botId: string, ref: unknown) {
    if (typeof ref !== 'string' && !Number.isSafeInteger(ref)) throw new Error('缺少事项编号。')
    const number = /^#?\d+$/.test(String(ref)) ? Number(String(ref).replace(/^#/,'')) : null
    const row = this.db.get<ItemRow>('SELECT * FROM bot_items WHERE botId=? AND (id=? OR number=?)',botId,String(ref),number)
    if (!row) throw new Error('找不到此 Bot 的事项。')
    return decodeItem(row)
  }

  get(botId: string, ref: unknown): BotItem {
    const row = this.row(botId,ref)
    const history = this.db.all<ItemEventRow>('SELECT * FROM bot_item_events WHERE itemId=? ORDER BY createdAt,rowid',row.id)
    const item: BotItem = {...row,description:row.detail,activity:history.map(decodeEvent),links:[]}
    attachItemLinks(this.db,new Map([[item.id,item]]),'WHERE i.id=?',[item.id],true)
    return item
  }

  replay(botId: string, requestKey: string) {
    const previous = this.db.get<{ itemId: string }>('SELECT itemId FROM bot_item_requests WHERE botId=? AND requestKey=?',botId,requestKey)
    return previous ? this.get(botId,previous.itemId) : null
  }

  list(botId?: string, chatId?: string) {
    const args = []
    const filters = []
    if (botId !== undefined) { filters.push('i.botId=?'); args.push(botId) }
    if (chatId !== undefined) { filters.push('i.chatId=?'); args.push(chatId) }
    const where = filters.length ? 'WHERE '+filters.join(' AND ') : ''
    const rows = this.db.all<ItemRow>('SELECT i.* FROM bot_items i '+where+' ORDER BY i.updatedAt DESC,i.number DESC',...args)
    const items = new Map<string, BotItem>(rows.map(row=>[row.id,{...decodeItem(row),description:row.detail,activity:[],links:[]}]))
    if (items.size) {
      const history = this.db.all<ItemEventRow>('SELECT e.* FROM bot_item_events e JOIN bot_items i ON i.id=e.itemId '+where+
        ' ORDER BY e.createdAt,e.rowid',...args)
      for (const event of history) items.get(event.itemId)!.activity.push(decodeEvent(event))
    }
    attachItemLinks(this.db,items,where,args)
    return [...items.values()]
  }

  write(operation: ItemOperation, input: ItemWrite, action: (actor: ItemActor) => string) {
    const {botId,requestKey} = input
    const actor = input.actor ?? 'bot'
    if (!['user','bot'].includes(actor) || typeof botId !== 'string' ||
        (requestKey !== undefined && (typeof requestKey !== 'string' || !requestKey || requestKey.length > 512)))
      throw new Error('事项请求无效。')
    const result = transaction(this.db,()=>{
      const replay = requestKey && this.db.get<{ itemId: string, operation: ItemOperation }>('SELECT itemId,operation FROM bot_item_requests WHERE botId=? AND requestKey=?',botId,requestKey)
      if (replay) {
        if (operation !== replay.operation || (operation !== 'create' && this.row(botId,input.itemId).id !== replay.itemId))
          throw new Error('此请求已用于另一项操作。')
        return this.get(botId,replay.itemId)
      }
      const itemId = action(actor)
      if (requestKey) this.db.run('INSERT INTO bot_item_requests(botId,requestKey,itemId,operation) VALUES(?,?,?,?)',
        botId,requestKey,itemId,operation)
      return this.get(botId,itemId)
    })
    if (!this.db.db.isTransaction) this.afterWrite?.(botId)
    return result
  }

  event(item: Pick<ItemRecord, 'id' | 'title' | 'status' | 'updatedAt'>, kind: ItemKind, input: ItemEventInput, actor: ItemEventRow['actor'], changes: ItemChange[] = []) {
    this.db.run(`INSERT INTO bot_item_events(id,itemId,actor,kind,text,title,status,taskId,messageId,changes,attachmentIds,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,input.eventId ?? randomUUID(),item.id,actor,kind,input.text ?? '',item.title,item.status,
      input.taskId ?? '',input.messageId || null,JSON.stringify(changes),JSON.stringify(input.attachmentIds ?? []),item.updatedAt)
  }

  register(item:Pick<ItemRow,'id'|'botId'|'chatId'>,input:ItemWrite) {
    if (!has(input,'commitments')) return
    const criteria=addCommitments(this.db,item.id,input.commitments)
    for (const c of criteria) if (c.source==='github') linkItemRefs(this.db,item,[c.pr],c.stopAt)
    return criteria.map(c=>c.criterion).join('、')
  }

  create(input: ItemWrite & { chatId: string, now?: number }) {
    return this.write('create',input,actor=>{
      const {botId,chatId,taskId = ''} = input
      const title = checkedText(input.title,'title'), description = checkedText(input.description ?? '','description')
      const doneMeans = checkedText(input.doneMeans ?? '','doneMeans'), status = checkedStatus(input.status ?? 'planned')
      const detail = statusDetails({status:null,waitNote:'',ask:'',options:[]},input,status,actor)
      const id = randomUUID(), now = input.now ?? Date.now()
      this.db.run(`INSERT INTO bot_items(id,botId,chatId,taskId,title,detail,doneMeans,status,createdAt,updatedAt,waitNote,ask,options,questionState,number)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,(SELECT COALESCE(MAX(number),0)+1 FROM bot_items))`,
        id,botId,chatId,taskId,title,description,doneMeans,status,now,now,detail.waitNote,detail.ask,JSON.stringify(detail.options),detail.state)
      this.register({id,botId,chatId},input)
      recordItemWorker(this.db,{id,botId,chatId,taskId})
      requestHints(this.db,taskId,id)
      const eventItem = {id,title,status,updatedAt:now}
      this.event(eventItem,'created',{taskId},actor)
      if (detail.ask) this.event(eventItem,'comment',{taskId,text:detail.ask,eventId:detail.askId},actor,askEventChanges(detail))
      return id
    })
  }

  usageLimitWait(item: Pick<ItemRecord, 'id' | 'botId'>, note?: string | null) {
    const changed = transaction(this.db,()=>{
      const current = this.row(item.botId,item.id)
      if (current.status==='waiting') {
        const last = this.db.get<Pick<ItemEventRow, 'actor'>>("SELECT actor FROM bot_item_events WHERE itemId=? AND kind='status' ORDER BY createdAt DESC,rowid DESC LIMIT 1",item.id)
        if (last?.actor!=='usage_limit' || current.waitNote===note) return false
      } else if (current.status!=='working' || !note) return false
      const status = note ? 'waiting' : 'working'
      const updatedAt = Math.max(Date.now(),current.updatedAt+1)
      this.db.run('UPDATE bot_items SET status=?,waitNote=?,updatedAt=?,snoozedUntil=NULL,version=version+1 WHERE id=?',
        status,note || '',updatedAt,item.id)
      this.event({...current,status,updatedAt},'status',{text:note || ''},'usage_limit',
        [{field:'status',before:current.status,after:status}])
      return true
    })
    if (changed) this.afterWrite?.(item.botId)
  }

  update(input: ItemWrite, confirmDelivery?:()=>void) {
    let stopped:string[]=[]
    const result=this.write('update',input,actor=>{
      const item = this.row(input.botId,input.itemId)
      if (has(input,'version') && input.version !== item.version) throw new Error('事项已更新，请查看最新内容后重试。')
      const changes: ItemChange[] = []
      for (const field of ['title','description','doneMeans'] as const) {
        if (!has(input,field)) continue
        const key = field === 'description' ? 'detail' : field
        const after = checkedText(input[field],field)
        if (after !== item[key]) { changes.push({field,before:item[key],after}); item[key] = after }
      }
      const original=commitments(this.db,item.id)
      const terms=changes.find(c=>c.field==='doneMeans')
      if (terms && (original.length || actor==='bot' && (terms.before || input.status==='done') && managedItem(this.db,item.id)))
        throw new Error('不能改写已登记的验收条件。请追加新的核查要求。')
      if (has(input,'commitments') && (closed(item.status) || input.status && closed(input.status)))
        throw new Error('请在结案前单独登记并复核验收条件。')
      const added=this.register(item,input)
      const beforeStatus = item.status
      const status = has(input,'status') ? checkedStatus(input.status) : beforeStatus
      if (actor==='bot' && (status==='done' || status==='canceled') && status!==beforeStatus)
        checkItemDelivery(this.db,item.id,status,confirmDelivery)
      if (closed(beforeStatus)) {
        if ((status !== beforeStatus || changes.length) && !['working','planned'].includes(status))
          throw new Error('请先将事项重新打开为「进行中」或「已计划」。')
        if (actor === 'bot' && beforeStatus === 'canceled' && status !== beforeStatus) {
          const last = this.db.get<Pick<ItemEventRow, 'actor'>>("SELECT actor FROM bot_item_events WHERE itemId=? AND kind='status' ORDER BY createdAt DESC,rowid DESC LIMIT 1",item.id)
          if (last?.actor === 'user') throw new Error('主人已取消此事项，请先在评论中询问主人。')
        }
      }
      if (item.questionsUnavailable && status === 'needs_you' && !has(input,'questions') && !has(input,'ask'))
        throw unreadableQuestions()
      const detail = statusDetails(item,input,status,actor)
      if (has(input,'reason') && status !== 'canceled') throw new Error('取消原因只适用于已取消事项。')
      const note = checkedText(input.reason ?? input.note ?? '', 'text')
      if (status==='done' && status!==beforeStatus && actor==='bot' && original.length && !note)
        throw new Error('请写明验收理由及依据。')
      if (status === 'canceled' && status !== beforeStatus && actor === 'bot' && !note) throw new Error('请说明取消原因。')
      const statusChanged = status !== beforeStatus
      const detailChanged = detail.waitNote !== item.waitNote || detail.ask !== item.ask ||
        JSON.stringify(detail.options) !== JSON.stringify(item.options) || detail.askId !== item.askId
      let until = statusChanged ? null : item.snoozedUntil
      if (has(input,'snoozedUntil')) {
        until = input.snoozedUntil
        const now = Date.now()
        if (until !== null && (closed(status) || !Number.isSafeInteger(until) || until <= now || until > now+366*86400000))
          throw new Error('请为未关闭事项选择一年内的稍后提醒时间。')
      }
      const snoozeChanged = until !== item.snoozedUntil
      if (!added && !changes.length && !statusChanged && !detailChanged && !snoozeChanged) return item.id
      item.updatedAt = Math.max(Date.now(),item.updatedAt+1)
      this.db.run(`UPDATE bot_items SET title=?,detail=?,doneMeans=?,status=?,waitNote=?,ask=?,options=?,questionState=?,snoozedUntil=?,updatedAt=?,version=version+1 WHERE id=?`,
        item.title,item.detail,item.doneMeans,status,detail.waitNote,detail.ask,JSON.stringify(detail.options),detail.state,until,item.updatedAt,item.id)
      if (beforeStatus==='waiting' && !statusChanged && !added && !changes.length && !snoozeChanged)
        retainWaitingProgress(this.db,item,input)
      const source = {taskId:input.taskId}
      if (changes.length || added) this.event(item,'edited',{...source,text:added && '新增验收条件 '+added},actor,changes)
      if (statusChanged && snoozeChanged && !has(input,'snoozedUntil') && (item.snoozedUntil ?? 0) > Date.now())
        this.event(item,'unsnoozed',source,actor,[{field:'snoozedUntil',before:item.snoozedUntil,after:null}])
      item.status = status
      if (statusChanged || (detailChanged && status === 'waiting')) {
        this.event(item,'status',{...source,text:detail.waitNote || note},actor,[{field:'status',before:beforeStatus,after:status}])
      }
      if (statusChanged && closed(status) && (actor==='user' || status==='canceled'))
        stopped=withdrawTransfers(this.db,item.id)
      if (statusChanged && status==='done') recordItemSignOff(this.db,item.id)
      if (status === 'needs_you' && detail.ask && detailChanged) {
        this.event(item,'comment',{...source,text:detail.ask,eventId:detail.askId},actor,askEventChanges(detail))
      }
      if (snoozeChanged && has(input,'snoozedUntil'))
        this.event(item,until === null ? 'unsnoozed' : 'snoozed',source,actor,[{field:'snoozedUntil',before:item.snoozedUntil,after:until}])
      return item.id
    })
    for (const id of stopped) this.db.afterCommit(()=>this.interrupt?.(id))
    return result
  }

  link(input: ItemWrite) {
    return this.write('link',input,actor=>{
      const item = this.row(input.botId,input.itemId)
      if (closed(item.status)) throw new Error('请先重新打开事项，再关联工作。')
      const added = linkItemRefs(this.db,item,input.refs,input.purpose)
      if (added.length) {
        item.updatedAt = Math.max(Date.now(),item.updatedAt+1)
        this.db.run('UPDATE bot_items SET updatedAt=?,version=version+1 WHERE id=?',item.updatedAt,item.id)
        this.event(item,'linked',{taskId:input.taskId,text:added.map(link => link.ref).join('、')},actor)
      }
      return item.id
    })
  }

  comment(input: ItemWrite) {
    return this.write('comment',input,actor=>{
      const item = this.row(input.botId,input.itemId)
      if (item.questionsUnavailable) throw unreadableQuestions()
      const text = checkedText(input.text ?? '','text'), attachmentIds = input.attachmentIds ?? []
      if (!Array.isArray(attachmentIds) || attachmentIds.length > 30 || (!text && !attachmentIds.length))
        throw new Error('请填写评论或添加附件。')
      if (input.messageId && !this.db.get('SELECT 1 FROM messages WHERE id=? AND chatId=?',input.messageId,item.chatId))
        throw new Error('评论消息不属于此事项的聊天。')
      for (const id of attachmentIds) {
        if (typeof id !== 'string' || !this.db.get(`SELECT 1 FROM message_attachments ma JOIN messages m ON m.id=ma.messageId
          WHERE ma.attachmentId=? AND m.chatId=?`,id,item.chatId))
          throw new Error('评论附件不属于此事项的聊天。')
      }
      item.updatedAt = Math.max(Date.now(),item.updatedAt+1)
      if (has(input,'askId') && (!item.askId || input.askId !== item.askId)) throw new Error('事项问题已更新，请查看最新问题后再回复。')
      if (input.submission !== undefined && (actor !== 'user' || item.status !== 'needs_you' || !item.askId))
        throw new Error('事项问题已更新，请查看最新问题后再回复。')
      const answer = input.plain !== true && actor === 'user' && item.status === 'needs_you' && item.askId
        ? answerItemQuestions(item,text,input.submission) : null
      this.event(item,'comment',{...input,text,attachmentIds:[...new Set(attachmentIds)]},actor,
        answer?.replies.length ? [{field:'answers',askId:item.askId!,after:answer.replies}] : [])
      // An owner's reply hands a Needs you item back to its Bot and wakes a snoozed item.
      const source = {taskId:input.taskId}
      if (actor === 'user') {
        if ((item.snoozedUntil ?? 0) > Date.now())
          this.event(item,'unsnoozed',source,actor,[{field:'snoozedUntil',before:item.snoozedUntil,after:null}])
        item.snoozedUntil = null
        if (item.status === 'needs_you' && input.plain !== true && (!answer || answer.complete)) {
          item.status = 'working'
          this.event(item,'status',source,actor,[{field:'status',before:'needs_you',after:'working'}])
        }
      }
      this.db.run(`UPDATE bot_items SET status=?,snoozedUntil=?,updatedAt=?,version=version+1,
        ask=CASE WHEN ?='needs_you' THEN ask ELSE '' END,
        options=CASE WHEN ?='needs_you' THEN options ELSE '[]' END,questionState=? WHERE id=?`,
        item.status,item.snoozedUntil,item.updatedAt,item.status,item.status,
        item.status === 'needs_you' && item.askId ? JSON.stringify({askId:item.askId,questions:item.questions,answers:answer?.answers || item.answers}) : '',item.id)
      if (!attachmentIds.length) retainWaitingProgress(this.db,item,input)
      return item.id
    })
  }
}
