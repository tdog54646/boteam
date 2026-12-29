import type { ItemTool } from './adapters/types.mts'
import type { BotItem, ItemWrite } from './bot-item-types.mts'
import type { BotItems } from './bot-items.mts'
import { z } from 'zod'
import { commitmentsSchema } from './bot-item-commitments.mts'
import { itemQuestionsSchema } from '../shared/bot-item-questions.mts'
import { createHash } from 'node:crypto'

export type BeforeClose=(itemId:string)=>Promise<(()=>void)|undefined>
interface ItemToolOptions {
  beforeClose?:BeforeClose
  focusItem?(itemId:string):void
  botId: string
  chatId: string
  taskId: string
  replyId: string
  itemScope?:string
  readOnly?: boolean
  questions?: 'needs-you' | 'chat'
  verify(writing?:boolean): void
  notify(): void
  attachFiles?(paths: string[], record: (ids: string[]) => BotItem): Promise<BotItem>
  canAccessOwnerChat?(chatId: string): boolean
}

type ItemToolInput = Partial<ItemWrite> & { files?: string[], scope?: 'chat' | 'bot', all?: boolean }

export const itemToolName = 'bot_item'
const statuses = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']
const fields = {
  list: ['all','scope'],
  get: ['itemId'],
  create: ['title', 'description', 'doneMeans', 'commitments', 'status'],
  update: ['itemId', 'version', 'title', 'description', 'doneMeans', 'commitments', 'status', 'waitNote', 'ask', 'options', 'questions', 'note', 'reason'],
  link: ['itemId','refs','purpose'],
  comment: ['itemId', 'text', 'attachmentIds', 'files'],
} satisfies Record<string, (keyof ItemToolInput)[]>

function isItemAction(value: unknown): value is keyof typeof fields {
  return typeof value === 'string' && Object.hasOwn(fields, value)
}

export const isReadOnlyItemRun = ({permission,planMode}: { permission: string, planMode?: boolean }) => Boolean(planMode || ['read-only','plan'].includes(permission))

// Included in the actual native turn once its item tool is connected.
const itemRules = (questions:ItemToolOptions['questions']) => [
  'BoTeam 事项由你通过 bot_item 管理。只有主人明确要求建待办，或你接下需要追踪的交付、审查或决定时，才建事项。寒暄、即问即答、小查询和仅供参考的状态消息直接回复即可。',
  '先看现有事项；同一项交付或决定只跟踪一条。用 create 记下标题和可验收的 doneMeans。受管事项有 doneMeans 时，须在结案或移交前用 commitments 逐项登记验收人、验收条件及证据来源。尚待开展的工作设 planned，已经接手执行的设 working。修改前 get 最新版本，再 update 原事项。',
  '在支持编排时给 run_create 或 worker_start 传 itemId，也可以用 link 关联返回的 dispatch:派工编号或 GitHub Pull Request。PR 默认为交付条件。要求合并时用 purpose=merge，仅作参考的链接用 purpose=reference。先核对所有关联交付和已登记的 PR 等待。',
  questions==='chat'
    ? '主人偏好在聊天里直接提问。一次只问一个必要问题，先给建议，放在答复末尾。保留已跟踪的交付和未决问题，聊天回复不代替正式审批。'
    : '下一步需要主人提供资料、数量、选择或批准时，用 needs_you，并通过 ask 或 questions 把问题放在同一事项上。一次可提 1 至 5 个独立问题，每题可有选项、推荐项与多选。收到全部答复后继续工作。',
  'waiting 专指主人、你和你的协作 Bot 都无法推进的外部条件，例如 CI 或部署。waitNote 中写明外部依赖和到时唤醒你的机制。自己或协作 Bot 仍在执行时保持 working。',
  '核对实际交付是否符合 doneMeans。符合时用 comment 传 itemId、text 记录证据。comment 和 link 都不要传 version。评论、关联或登记等待后，重新 get 核对最新 version，再用 update 将原事项设为 done 后答复。有 commitments 时，结案的 update 须同时传 note 写明验收理由和依据。仅建了计划、写了进度、尚缺证据或这轮回复结束，都不足以结项。取消工作时用 canceled 并给出 reason。',
].join('\n')

export function botItemTool(items: BotItems, {botId, chatId, taskId, replyId, readOnly, questions, itemScope, beforeClose, focusItem, verify, notify, attachFiles, canAccessOwnerChat}: ItemToolOptions): ItemTool {
  const actions = readOnly ? ['list', 'get'] : Object.keys(fields).filter(action=>!itemScope || action!=='create')
  const signature=(action:keyof typeof fields)=>action+'('+fields[action].filter(field=>
    (field!=='scope' || canAccessOwnerChat) && (field!=='files' || attachFiles)).join(', ')+')'
  const usage=actions.filter(isItemAction).map(signature).join(' · ')
  const definition = {
    name: itemToolName,
    description: (readOnly ? 'Read this Bot’s items in the current chat.' :
      'Track a commitment, deliverable or decision. Reuse its item. Routine questions need only a reply. Record evidence and mark done when accepted. Only update takes version. Use the latest version after every comment, link or change.')+
      ' Pass action and only the applicable fields for that action. '+usage,
    inputSchema: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: {type:'string', enum:actions},
      ...(canAccessOwnerChat && {scope:{type:'string',enum:['chat','bot'],description:'For list. Use bot when your owner asks about your work in their other private chats, or references an item from one of them. Defaults to this chat.'}}),
      all: {type:'boolean',description:'For list, include closed items. Defaults to false.'},
      itemId: {type:'string', description:'Item ID, or its displayed number, e.g. "#3". Required for get, update, link and comment.'},
      ...(!readOnly && {
        commitments:{...z.toJSONSchema(commitmentsSchema,{io:'input',target:'draft-7'}),
          description:'Append immutable checks on create/update. For GitHub specify pr and stopAt. Worker criteria must match the task and evidence source. Use user only for required owner approval.'},
        purpose:{type:'string',enum:['delivery','reference','merge'],description:'For PR links only. Specify delivery for verified checks with no merge obligation. Use merge if merging is required, reference for background material only.'},
        refs:{type:'array',minItems:1,maxItems:50,items:{type:'string'},description:'For link. Use dispatch:<dispatchId> from a managed worker, dispatch:<delegationId> from a peer, or the GitHub pull request URL.'},
        title:{type:'string'}, description:{type:'string'}, doneMeans:{type:'string'},
        status:{type:'string',enum:statuses},
        waitNote:{type:'string',maxLength:200,description:'For waiting, state the external dependency and how work will resume.'},
        ask:{type:'string',maxLength:500,description:'Optional question for the owner when changing to needs_you.'},
        options:{type:'array',maxItems:8,items:{type:'string',maxLength:150},description:'Optional suggested answers to ask.'},
        questions:{...itemQuestionsSchema,description:'For needs_you. Ask independent decisions together, each with optional choices, zero-based recommended index and multi-select.'},
        note:{type:'string',description:'A short status note. Required on update to done for an item with commitments. Include the acceptance reason and evidence.'},
        reason:{type:'string',description:'The reason the work was dropped. Required for canceled.'},
        version:{type:'integer',minimum:1,description:'Current version returned by get. Required for update.'},
        text:{type:'string',description:'Comment body.'},
        ...(attachFiles && {files:{type:'array',maxItems:10,items:{type:'string'},description:'Attach generated reports or other output files using paths relative to this Bot’s working directory.'}}),
        attachmentIds:{type:'array',items:{type:'string'},description:'Existing attachment IDs from this chat.'},
      }),
    } },
  }
  const pendingFiles = new Map<string, Promise<BotItem>>()
  async function call(args: Record<string, unknown>) {
    const action = args?.action
    verify(action!=='list' && action!=='get')
    if (!isItemAction(action) || !actions.includes(action)) throw new Error('事项操作或参数无效。')
    const allowed: readonly string[] = fields[action]
    if (Object.keys(args).some(key => key !== 'action' && !allowed.includes(key)))
      throw new Error('事项操作或参数无效。此操作只接受 action 和以下参数 '+signature(action))
    if (action === 'list') {
      if (args.all !== undefined && typeof args.all !== 'boolean') throw new Error('all 应为布尔值。')
      const allChats = args.scope === 'bot'
      if (args.scope !== undefined && (!canAccessOwnerChat || (args.scope!=='chat' && args.scope!=='bot'))) throw new Error('无法在此聊天访问其他事项。')
      return items.list(botId, allChats ? undefined : chatId)
        .filter(item=>!itemScope || item.id===itemScope)
        .filter(item=>!allChats || item.chatId === chatId || canAccessOwnerChat?.(item.chatId)).filter(item=>args.all || !['done','canceled'].includes(item.status))
        .map(({id,number,title,status,version}) => ({id,number,title,status,version}))
    }
    if (action === 'create' && args.status !== undefined && args.status!=='planned' && args.status!=='working')
      throw new Error('新事项应为已计划或进行中。请创建后按实际进展更新状态。')
    const input: ItemToolInput = {}
    for (const key of fields[action]) {
      if (Object.hasOwn(args,key)) Object.assign(input, { [key]: args[key] })
    }
    let targetChatId = chatId
    if (action !== 'create') {
      if (typeof input.itemId !== 'string' || !input.itemId.trim()) throw new Error('请选择事项编号。')
      const item = items.get(botId, input.itemId)
      if (itemScope && item.id!==itemScope) throw new Error('只能操作本次评论的事项。')
      if (item.chatId !== chatId && !canAccessOwnerChat?.(item.chatId)) throw new Error('当前聊天中没有这个事项。')
      targetChatId = item.chatId
      if (targetChatId !== chatId && (input.files?.length || input.attachmentIds?.length))
        throw new Error('请在事项的来源聊天中附加文件。')
      if (action === 'get') {
        if (targetChatId===chatId) focusItem?.(item.id)
        return item
      }
      input.itemId = item.id
    }
    if (action === 'update' && (!Number.isSafeInteger(input.version) || (input.version ?? 0) < 1))
      throw new Error('请先读取事项的最新版本，再提交修改。')
    // Native clients can reconnect with a new RPC id. Identical mutations within
    // a single turn share a receipt, including edits made from an old version.
    const requestKey = createHash('sha256').update(JSON.stringify([taskId,action,input])).digest('hex')
    const {files, ...data} = input
    // A version can come from list without a preceding get. Apply the same
    // delivery rules to a legacy item before attempting to edit its terms.
    if (action==='update' && targetChatId===chatId && typeof data.itemId==='string' &&
        (data.status==='done' || data.doneMeans!==undefined)) focusItem?.(data.itemId)
    const confirm = beforeClose && action==='update' && data.status==='done' && typeof data.itemId==='string' && !items.replay(botId,requestKey)
      ? await beforeClose(data.itemId) : undefined
    const write = (ids?: string[]) => {
      verify(true)
      if (action==='update') return items.update({...data,botId,taskId,actor:'bot',requestKey},confirm)
      return items[action]({...data, ...(ids && {attachmentIds:[...(data.attachmentIds ?? []), ...ids]}),
        ...(action === 'comment' && targetChatId === chatId && {messageId:replyId}), botId, chatId:targetChatId, taskId, actor:'bot', requestKey})
    }
    let item
    if (files !== undefined) {
      if (!attachFiles || !Array.isArray(files) || !files.length) throw new Error('请选择要附上的工作目录文件。')
      item = items.replay(botId,requestKey)
      if (!item) {
        let receipt = pendingFiles.get(requestKey)
        if (!receipt) {
          receipt = attachFiles(files,write)
          pendingFiles.set(requestKey,receipt)
        }
        try { item = await receipt } finally { pendingFiles.delete(requestKey) }
      }
    } else item = write()
    if (targetChatId===chatId) focusItem?.(item.id)
    notify()
    return {id:item.id, number:item.number, title:item.title, status:item.status, version:item.version,
      ...(item.waitNote && {waitNote:item.waitNote}), ...(item.ask && {ask:item.ask,options:item.options}), ...(item.questions?.length && {questions:item.questions,answers:item.answers})}
  }
  return {definition, call, instructions: readOnly ? '' : itemRules(questions)}
}

export function linkedItemPrompt(item: BotItem, prompt: string, delegated?: boolean) {
  const reference = JSON.stringify({id:item.id, number:item.number, title:item.title,
    description:item.description, doneMeans:item.doneMeans, status:item.status, version:item.version})
  const instruction = delegated
    ? '这次派工已有对应事项。请读取并持续更新同一事项，满足完成标准时记录结果并主动标记完成。'
    : '本轮是主人对这条事项的评论。请先用 bot_item 的 get 读取最新详情和活动。需要修改时用 update 更新这个编号，再答复主人。'
  return [instruction, reference, prompt].join('\n\n')
}
