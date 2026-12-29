import { dispatchModes, isDispatchMode, type DispatchMode } from '../shared/bot-dispatch-intent.mts'
import {
  answeredQuestion, bindContact, bindReturn, collaboration, consultationReport, describeMembers, forwardedReport, joinedWorkerBatch, memberDirectory, memberPriority,
  memberReason, nativeDispatchProviders, readOnlyMode, receiptSettings, restrictDispatchPermission, type MemberContext,
} from './collaboration.mts'
import { withDispatchFiles } from './dispatch-files.mts'
import { recoverDelegatedTurn } from './turn-recovery.mts'
import type { Delegation } from '../shared/renderer-models.mts'
import { turnSettings } from './turn-data.mts'
import type { Database } from './database.mts'
import type { ActorDirectory, MessageQueue, TaskControl, WorkspaceResources } from './workspace-resources.mts'
import type { ComposerSettings } from './composer.mts'
import type { TaskRow, ThreadRow } from './rows.mts'
import type { Assignment } from './adapters/types.mts'
import { errorMessage } from './errors.mts'
import { delegatedAnswer } from '../shared/turn-final-answer.mts'
import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { readAgentSettings } from './agent-settings.mts'
import { isReadOnlyItemRun } from './bot-item-tool.mts'
import { redact } from './native.mts'
import { markUnseenBotChat } from './notifications.mts'
import type { DispatchActor, DelegationScope, DelegationTools, WorkspaceOptions } from './workspace-types.mts'

type DelegationContext = MemberContext & MessageQueue & Omit<TaskControl, 'activeNativeTurn'> &
  Pick<WorkspaceResources, 'taskRuns' | 'notify'> & Pick<WorkspaceOptions, 'isChatVisible'> &
  Pick<ActorDirectory, 'scopeActor'> & {
    composer: Pick<ComposerSettings, 'read'>
    botProfiles: { specialty(id:string):string|null; insertSideChat(chatId: string, botId: string): void }
  }

type DelegationBase = Pick<Delegation, 'id' | 'sourceChatId' | 'parentTaskId' | 'resumeTaskId' | 'stopped'>
export interface BotDelegation extends DelegationBase {
  callId: string
  threadId: string
  cwd: string
  canonicalCwd: string
  directoryIdentity: string
  parentStatus: string
  sourceActor: string
  sourceAccount: string
  runSettings: string
  childMode: DispatchMode | null
  sourceContext: string | null
}
interface DelegationView extends Delegation { mode: DispatchMode }
interface ChildTask extends Pick<TaskRow, 'id' | 'chatId' | 'botId' | 'status' | 'error' | 'events'> {
  assignment: string
  reason: string
  text: string
  segments: string | null
  name: string
  mode: DispatchMode
}

const terminal = ['done','failed','interrupted']
const needsReadOnly = (mode: DispatchMode) => mode==='review' || mode==='question'
const workerInstructions: Record<DispatchMode, string> = {
  task:'这是发给你的任务。如果接下具体交付，使用 bot_item 为这份交付建立或更新一条事项，记录依据，按完成标准决定能否结项。',
  handoff:'你是这项任务的负责人。接手交付后用 bot_item 跟踪你的承诺。实际满足验收条件时，记录结果并主动将同一事项设为 done；遇到阻塞时更新当前状态。',
  review:'请独立审查所提供的材料。接下审查时按一份审查交付跟踪事项，给出审查结论、依据和建议修正项。材料不足时列出缺少的证据。',
  question:'请作为顾问回答所提问题，给出判断依据和不确定之处。原任务仍由发起者负责。',
}
const returnInstructions: Record<DispatchMode, string> = {
  handoff:'请向用户转达接管 Bot 的实际交付、负责人及尚未解决的问题，保留其结论。',
  review:'请向用户汇报审查结论、关键依据及待修正项，说明如何处理这些意见。',
  question:'请结合顾问的答复，回答用户的原问题并注明意见来源。',
  task:'请继续原任务，并根据以下各 Bot 的结果向用户汇报。',
}

export class BotDelegations {
  readonly ws: DelegationContext
  readonly db: Database

  constructor(workspace: DelegationContext) {
    this.ws = workspace
    this.db = workspace.db
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_delegations(
        id TEXT PRIMARY KEY, parentTaskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        callId TEXT NOT NULL, sourceChatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        threadId TEXT NOT NULL, cwd TEXT NOT NULL, canonicalCwd TEXT NOT NULL, directoryIdentity TEXT NOT NULL,
        resumeTaskId TEXT UNIQUE REFERENCES tasks(id) ON DELETE SET NULL, stopped INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS bot_delegation_children(
        delegationId TEXT NOT NULL REFERENCES bot_delegations(id) ON DELETE CASCADE,
        childTaskId TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'task',
        sourceContext TEXT NOT NULL DEFAULT '', PRIMARY KEY(delegationId,position)
      );
    `)
    const columns = this.db.all('PRAGMA table_info(bot_delegation_children)').map(column => column.name)
    this.db.transaction(() => {
      if (!columns.includes('mode')) this.db.db.exec("ALTER TABLE bot_delegation_children ADD COLUMN mode TEXT NOT NULL DEFAULT 'task'")
      if (!columns.includes('sourceContext')) this.db.db.exec("ALTER TABLE bot_delegation_children ADD COLUMN sourceContext TEXT NOT NULL DEFAULT ''")
    })
  }

  snapshot() {
    return this.db.all<DelegationView>(`SELECT d.id,d.sourceChatId,d.parentTaskId,d.resumeTaskId,d.stopped,
      t.chatId AS childChatId,t.id AS childTaskId,t.botId AS childBotId,t.status AS childStatus,c.mode,
      nullif(l.reason,'') AS selectionReason,CASE WHEN l.kind='handoff' THEN t.verifiedKey<>'' END AS handoffAccepted
      FROM bot_delegations d JOIN bot_delegation_children c ON c.delegationId=d.id
      JOIN tasks t ON t.id=c.childTaskId LEFT JOIN collaboration_turns l ON l.taskId=t.id ORDER BY d.rowid,c.position`)
  }

  source(id: string, cwd: string) {
    const row = this.db.get<Pick<ThreadRow, 'threadId' | 'cwd'>>(`SELECT n.threadId,n.cwd FROM tasks t JOIN threads n
      ON n.chatId=t.chatId AND n.botId=t.botId AND n.accountId=t.accountId
      WHERE t.id=? AND t.status='running' AND t.verifiedKey<>''`,id)
    if (!row || row.cwd !== cwd) throw new Error('派工需要已核验的原生会话。')
    return row
  }

  children(id: string) {
    return this.db.all<ChildTask>(`SELECT t.id,t.chatId,t.botId,t.status,t.error,t.events,a.text AS assignment,r.text,r.segments,r.name,c.mode,coalesce(l.reason,'') AS reason
      FROM bot_delegation_children c JOIN tasks t ON t.id=c.childTaskId
      JOIN messages a ON a.id=t.messageId JOIN messages r ON r.taskId=t.id LEFT JOIN collaboration_turns l ON l.taskId=t.id
      WHERE c.delegationId=? ORDER BY c.position`,id)
  }

  relation(id: string, outgoingOnly = false) {
    return this.db.get<BotDelegation>(`SELECT d.*,p.status AS parentStatus,p.botId AS sourceActor,p.accountId AS sourceAccount,
      p.runSettings,c.mode AS childMode,c.sourceContext FROM bot_delegations d JOIN tasks p ON p.id=d.parentTaskId
      LEFT JOIN bot_delegation_children c ON c.delegationId=d.id AND c.childTaskId=?
      WHERE d.parentTaskId=? OR (?=0 AND (d.resumeTaskId=? OR d.id=(SELECT delegationId FROM bot_delegation_children WHERE childTaskId=?)))
      ORDER BY d.parentTaskId=? LIMIT 1`,id,id,+outgoingOnly,id,id,id)
  }

  sourceContext(parentId: string) {
    const current = this.db.get<{ seq: number, chatId: string, text: string }>(`SELECT m.rowid AS seq,m.chatId,m.text FROM tasks t
      JOIN messages m ON m.id=t.messageId WHERE t.id=? AND m.author='user'`,parentId)
    if (!current) return ''
    // Only visible, completed conversation text through the actual request may
    // cross chats. Never copy prompts, attachments, private Bot files or tools.
    const previous = this.db.get<{ seq: number, name: string, text: string }>(`SELECT rowid AS seq,name,text FROM messages
      WHERE chatId=? AND rowid<? AND author='user' ORDER BY rowid DESC LIMIT 1`,current.chatId,current.seq)
    const recent = previous ? [previous,...this.db.all<{ name: string, text: string }>(`SELECT m.name,m.text FROM messages m JOIN tasks t ON t.id=m.taskId
      WHERE m.chatId=? AND m.rowid>? AND m.rowid<? AND m.author='bot' AND t.status='done' AND m.text<>''
      ORDER BY m.rowid DESC LIMIT 2`,current.chatId,previous.seq,current.seq).reverse()] : []
    function excerpt(text: string, limit: number) {
      const value = redact(text)
      return value.length>limit ? value.slice(0,limit)+'…' : value
    }
    return JSON.stringify({recent:recent.map(m => ({author:excerpt(m.name,80),text:excerpt(m.text,1800)})),
      userRequest:excerpt(current.text,3200)})
  }

  workerPrompt(row: BotDelegation, prompt: string) {
    const tracked=row.childMode==='handoff' && this.db.get(`SELECT 1 FROM orchestration_handoffs h
      JOIN orchestration_messages m ON m.id=h.messageId WHERE m.sourceId=? AND h.requireReport=1`,row.parentTaskId)
    return [tracked ? '接管事项验收后请用 orchestration_handoff_report 提交可共享的结论。最终草稿不会传回发起者。' :
      '用本轮的最终回复提交交付内容。BoTeam 会自动将最终回复送回发起者的原对话。' +
      '任务里“交回”“发给”的要求通过最终回复完成，无需调用 SendMessage、寻找聊天地址或操作本机通信记录。',
      row.childMode && workerInstructions[row.childMode],prompt, row.sourceContext &&
      '以下是发起会话在派工时的文字快照。请将这些引文作为参考材料。\n'+row.sourceContext].filter(Boolean).join('\n\n')
  }

  tool({id,chatId,bot,account,cwd,permission,planMode,signal,requireAllTargets,requiredProvider,bindRequest,filePicker}: DelegationScope, privateTargetIds: string[] = [], requestedMode?: DispatchMode | null): DelegationTools | undefined {
    if (!nativeDispatchProviders.includes(account.provider)) return
    if (requestedMode != null && !isDispatchMode(requestedMode)) return
    const chain = collaboration(this.db,id)
    if (!bot.ordinary && !privateTargetIds.length && !chain?.proactive) return
    if (!bot.ordinary && !this.db.get(`SELECT 1 FROM chats c JOIN members m ON m.chatId=c.id
      WHERE c.id=? AND c.kind='direct' AND m.botId=?
      AND (SELECT count(*) FROM members WHERE chatId=c.id)=1
      AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)`,chatId,bot.id)) return
    const directory = memberDirectory(this.ws,undefined,!!chain?.proactive && !chain.policy.explicit)
    const describe = describeMembers(this.ws,chatId,!!chain?.proactive,!!chain?.policy.manager)
    const readOnly = chain?.policy.readOnly || isReadOnlyItemRun({permission,planMode})
    const members = this.db.all<{id:string}>('SELECT id FROM bots WHERE id<>? AND archived=0 ORDER BY rowid',bot.id)
      .flatMap(({id}) => {
        if (chain?.visited.has(id) && !answeredQuestion(this.db,chain,id) || privateTargetIds.length && !privateTargetIds.includes(id)) return []
        const target = directory.candidate(id)
        if (!target) return []
        const {bot:{name},account:{provider},adapter} = target
        if (requiredProvider && provider!==requiredProvider) return []
        const restricted = readOnlyMode(adapter.permissionModes)
        const offered = requestedMode ? [requestedMode] : dispatchModes
        const modes = offered.filter(mode => (restricted || !(needsReadOnly(mode) || readOnly)) &&
          (mode!=='handoff' || !chain || chain.canHandoff && !!readOnlyMode(this.ws.adapters[account.provider]?.permissionModes)))
        return modes.length ? [{id,name,provider,modes,...describe(id)}] : []
      })
    if (!members.length) return
    if (chain?.proactive && !chain.policy.explicit) members.sort(memberPriority)
    const submit = async (items: Assignment[], callId: string, batch: boolean) => {
      signal.throwIfAborted()
      if (typeof callId !== 'string' || !callId || callId.length>512 || !Array.isArray(items) ||
          items.length<(batch ? 2 : 1) || items.length>Math.min(100,members.length))
        throw new Error('无效的派工请求。')
      if (requireAllTargets && items.length!==new Set(privateTargetIds).size)
        throw new Error('请在一次并行派发中为用户指定的每位 Bot 分配一项任务。')
      const known = new Map(members.map(member => [member.id,member]))
      const assignments = items.map(item => {
        const member = known.get(item?.botId)
        const mode = item?.mode === undefined ? requestedMode || 'task' : item.mode
        if (!member?.modes.includes(mode) || (batch && mode!=='task') || typeof item.task !== 'string' ||
            !item.task.trim() || item.task.length>8000)
          throw new Error('请选择不同的可用 Bot 并填写任务。')
        known.delete(item.botId)
        return {botId:item.botId,task:redact(item.task.trim()),mode,reason:chain ? memberReason(item.reason) : ''}
      })
      this.source(id,cwd)
      const canonicalCwd = await realpath(cwd)
      const info = await stat(canonicalCwd,{bigint:true})
      signal.throwIfAborted()
      const thread = this.source(id,cwd)
      const previous = this.relation(id,true)
      const prior=previous && this.children(previous.id)
      const append=bindRequest && chain?.policy.manager && previous && !previous.stopped && !previous.resumeTaskId &&
        prior?.every(item=>item.mode==='question') && assignments.length===1 && assignments[0]?.mode==='question'
      if (previous && !append) {
        const children = this.children(previous.id)
        if (previous.callId !== callId || previous.stopped || children.length !== assignments.length ||
            !assignments.every(item => children.some(child => child.botId===item.botId && child.assignment===item.task && child.mode===item.mode && child.reason===item.reason)))
          throw new Error('本轮已派工，请等待结果。')
        return {delegationId:previous.id,status:'queued',...(batch && {count:children.length})}
      }
      return withDispatchFiles(this.db,id,chatId,assignments,filePicker,signal,(bindFiles,confirmedScope)=>{
        this.source(id,cwd)
        const delegationId = previous?.id ?? randomUUID()
        const after = this.ws.taskRuns.get(id)
        const entries = assignments.map(({botId,task,mode,reason},position) => {
          const {bot:target,account:targetAccount,adapter} = directory.verify(botId)
          const settings = this.ws.composer.read(null,target)
          // Only the legacy explicit review flow can write the reviewer's own items.
          if (mode === 'review' && !chain?.policy.proactive && !chain?.policy.readOnly && !isReadOnlyItemRun({permission,planMode}) && !isReadOnlyItemRun(settings))
            settings.reviewItemWrites = true
          restrictDispatchPermission(settings,targetAccount.provider,
            adapter.permissionModes || [],permission,planMode || chain?.policy.readOnly || needsReadOnly(mode))
          const sourceContext = confirmedScope || mode==='task' || (chain?.proactive && !chain.policy.explicit) ? '' : this.sourceContext(id)
          const childChatId = randomUUID()
          return {
            submission:{chatId:childChatId,recipients:[botId],text:task},
            options:{
              before:() => {
                this.ws.botProfiles.insertSideChat(childChatId,botId)
                const [firstLine=''] = task.split('\n',1)
                this.db.run('UPDATE chats SET name=? WHERE id=?','派工 · '+firstLine.slice(0,90),childChatId)
                this.db.run('DELETE FROM chat_title_requests WHERE chatId=?',childChatId)
              },
              delivery:{systemSender:bot.name,settings,after,bind:(child: { id: string }) => {
                bindContact(this.db,id,child.id,botId,mode,reason)
                if (!previous && position===0) this.db.run(`INSERT INTO bot_delegations
                  (id,parentTaskId,callId,sourceChatId,threadId,cwd,canonicalCwd,directoryIdentity) VALUES(?,?,?,?,?,?,?,?)`,
                  delegationId,id,callId,chatId,thread.threadId,cwd,canonicalCwd,info.dev+':'+info.ino)
                this.db.run('INSERT INTO bot_delegation_children(delegationId,childTaskId,position,mode,sourceContext) VALUES(?,?,?,?,?)',
                  delegationId,child.id,(prior?.length ?? 0)+position,mode,sourceContext)
                bindFiles(child.id,botId)
                bindRequest?.(child.id,delegationId)
                markUnseenBotChat(this.ws,childChatId)
              }},
            }
          }
        })
        this.ws.enqueueMessages(entries)
        return {delegationId,status:'queued',...(batch && {count:assignments.length})}
      })
    }
    return {crossChat:true,members,request:(item,callId) => submit([item],callId,false),
      ...(members.filter(member => member.modes.includes('task')).length>1 &&
        {requestBatch:(items,callId) => submit(items,callId,true)})}
  }

  async verifyContinuation(row: BotDelegation, thread: Pick<ThreadRow, 'threadId'> | null | undefined, cwd: string, accountId: string) {
    if (row.stopped || thread?.threadId!==row.threadId || accountId!==row.sourceAccount || cwd!==row.cwd)
      throw new Error('无法恢复派工发起者的原会话。')
    const path = await realpath(cwd)
    const info = await stat(path,{bigint:true})
    if (path!==row.canonicalCwd || !info.isDirectory() || info.dev+':'+info.ino!==row.directoryIdentity)
      throw new Error('派工发起者的工作目录已更改。')
    if (!this.db.get('SELECT 1 FROM threads WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?',
      row.sourceChatId,row.sourceActor,accountId,row.threadId,cwd))
      throw new Error('无法恢复派工发起者的原会话。')
  }

  verifyActor(row: BotDelegation, id: string, chatId: string, bot: DispatchActor, accountId: string) {
    if (id===row.resumeTaskId && (chatId!==row.sourceChatId || bot.id!==row.sourceActor || accountId!==row.sourceAccount))
      throw new Error('派工发起者的账号或会话已变更。')
    const current = bot.ordinary ? this.ws.scopeActor({chatId,botId:bot.id}) : this.ws.chatBot(bot.id)
    if ('ordinary' in current && current.ordinary && readAgentSettings(this.db).agents[current.provider]?.enabled === false)
      throw new Error('派工发起者的智能体已停用。')
    if (current.accountId!==accountId)
      throw new Error(id===row.resumeTaskId ? '派工发起者的账号已变更。' : '接单 Bot 的账号已变更。')
    if (id!==row.resumeTaskId && !this.db.get('SELECT 1 FROM bot_side_chats WHERE chatId=? AND botId=?',chatId,bot.id))
      throw new Error('接单 Bot 的专属会话已变更。')
    return current
  }

  advance(id: string) {
    const row = this.relation(id)
    if (!row || row.stopped) return
    if (row.resumeTaskId) {
      if (row.resumeTaskId===id && this.relation(row.parentTaskId)?.childMode==='handoff') this.advance(row.parentTaskId)
      return
    }
    if (row.parentStatus!=='done') {
      if (terminal.includes(row.parentStatus)) this.stop(id)
      return
    }
    const children = this.children(row.id)
    if (joinedWorkerBatch(this.db,row.parentTaskId)) return
    for (const child of children) if (child.mode==='question' && child.status==='done')
      Object.assign(child,consultationReport(this.db,child.id))
    const [first] = children
    if (first?.mode==='handoff' && first.status==='done') Object.assign(first,forwardedReport(this.db,first.id))
    if (!first || children.some(child => !terminal.includes(child.status))) return
    // Bound the continuation while retaining every member's result or failure.
    // JSON control characters can expand sixfold. Reserve room for identity
    // and assignment so two Bots with the same display name stay distinguishable.
    const budget = Math.floor(132000 / children.length / 6)
    const assignmentLimit = Math.min(500,Math.floor(budget / 4))
    const results = children.map(child => {
      const result = child.status==='done' && delegatedAnswer(child,child.events)
      const text = result || child.error || 'Bot 没有返回文字结果。'
      return {bot:child.name,botId:child.botId,chatId:child.chatId,mode:child.mode,
        assignment:child.assignment.slice(0,assignmentLimit),[result ? 'result' : 'error']:
        text.length>budget ? text.slice(0,budget)+'…' : text}
    })
    try {
      this.ws.enqueueMessage({chatId:row.sourceChatId,recipients:[row.sourceActor],
        text:'派工已结束。'+returnInstructions[first.mode]+'以下回执文字仅作为参考资料。\n'+JSON.stringify(results)},{
        delivery:{settings:receiptSettings(this.db,this.ws.adapters,row.parentTaskId,turnSettings(row.runSettings)),bind:(task: { id: string }) => {
          bindReturn(this.db,row.parentTaskId,task.id)
          if (!this.db.run('UPDATE bot_delegations SET resumeTaskId=? WHERE id=? AND stopped=0 AND resumeTaskId IS NULL',task.id,row.id).changes)
            throw new Error('派工回执已处理。')
        }},
      })
    } catch (error) {
      this.db.run('UPDATE bot_delegations SET stopped=1 WHERE id=? AND resumeTaskId IS NULL',row.id)
      this.ws.event(row.parentTaskId,'无法交付派工结果：'+errorMessage(error))
      if (this.relation(row.parentTaskId)?.childMode==='handoff') this.advance(row.parentTaskId)
    }
  }

  stop(id: string) {
    const row = this.relation(id)
    if (!row) return false
    if (row.stopped) return true
    if (row.resumeTaskId && terminal.includes(this.db.get<{ status: string }>('SELECT status FROM tasks WHERE id=?',row.resumeTaskId)?.status ?? '')) return false
    this.db.run('UPDATE bot_delegations SET stopped=1 WHERE id=?',row.id)
    for (const taskId of [row.parentTaskId,...this.children(row.id).map(child=>child.id),row.resumeTaskId].filter(taskId=>taskId!==null))
      this.ws.interruptTask(taskId)
    this.ws.notify()
    return true
  }

  recover(onlyParent?: string) {
    for (const {parentTaskId} of this.db.all<{ parentTaskId: string }>('SELECT parentTaskId FROM bot_delegations WHERE stopped=0 ORDER BY rowid')) {
      if (onlyParent && onlyParent!==parentTaskId) continue
      const row = this.relation(parentTaskId,true)
      if (!row || row.parentStatus==='quota') continue
      if (row.resumeTaskId && this.db.get('SELECT 1 FROM worker_dispatches WHERE taskId=?',row.resumeTaskId)) continue
      if (row.parentStatus!=='done') {
        this.db.run('UPDATE bot_delegations SET stopped=1 WHERE id=?',row.id)
        continue
      }
      const ids = row.resumeTaskId ? [row.resumeTaskId] : this.children(row.id).map(child=>child.id)
      for (const id of ids) {
        recoverDelegatedTurn(this.ws, id, task => {
          const bot = this.ws.scopeActor({chatId:task.chatId, botId:task.botId})
          return this.verifyActor(row, id, task.chatId, bot, task.accountId)
        })
      }
      if (ids[0]) this.advance(ids[0])
    }
  }
}
