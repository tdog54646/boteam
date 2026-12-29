import { randomUUID } from 'node:crypto'
import type { Payload } from '../../shared/ipc.mts'
import type { AttachmentStore } from '../attachments.mts'
import type { ComposerSettings } from '../composer.mts'
import type { QueuedTurn } from '../workspace-types.mts'
import type { TurnScheduler } from './scheduler.mts'
import { readAgentSettings } from '../agent-settings.mts'
import { releaseMessageAttachments } from '../chat-management.mts'
import { readOnlyMode, startCollaboration, verifyContact } from '../collaboration.mts'
import { messageInput, required, type RecipientContext } from './message-input.mts'

interface Controls extends RecipientContext, Pick<TurnScheduler,'running'|'queued'> {
  composer: Pick<ComposerSettings,'read'>
  attachments: Pick<AttachmentStore,'discardSnapshots'>
  notifyChats(ids:string[]):void
  event(id:string,text:string):void
  closed:boolean
}

// A correction must not silently retarget a queued message or grant a running
// session a new capability. Check the recipient and the original composer first.
function correction(ctx:Controls, task:QueuedTurn, text:string) {
  const {chatId,bot,account,interactive}=task
  if (!interactive || typeof text!=='string' || text.trimStart().startsWith('/'))
    throw new Error('请单独发送普通文字。')
  const input=messageInput(ctx,{chatId,text,recipients:[bot.id],expectedProjectCwd:interactive.cwd},{})
  const actor=input.bots[0]
  const live=ctx.db.account(account.id)
  if (!actor || input.bots.length!==1 || actor.id!==bot.id || actor.accountId!==account.id ||
      live.identity!==account.identity || live.provider!==account.provider || live.status!=='ready' || live.loginState==='signed-out' ||
      input.channel || input.chat.kind==='group' || input.dispatchIntent || input.mentions.size || input.reference)
    throw new Error('接收人、账号或派工范围已变更，请重新发送。')
  const current=ctx.composer.read(chatId,actor)
  if (current.permission!==interactive.settings.permission || !!current.planMode!==!!interactive.settings.planMode)
    throw new Error('执行权限已更改，请重新发送。')
  return input
}

function editQueued(ctx:Controls, task:QueuedTurn, text:string) {
  const {db}=ctx
  const {interactive,account,bot,id,messageId,chatId}=task
  if (!interactive?.editable) throw new Error('此消息包含特殊指令，请撤回后重新发送。')
  const {message,limits,inputMeta}=correction(ctx,task,text)
  const adapter=ctx.adapters[account.provider]
  const settings={...interactive.settings}
  if (limits?.readOnly || limits?.reviewers?.includes(bot.id)) {
    const permission=readOnlyMode(adapter?.permissionModes)
    if (!permission) throw new Error('当前智能体无法保证只读执行。')
    settings.permission=permission
    settings.planMode=permission==='plan'
  }
  const prompt=[message,interactive.attachmentContext].filter(Boolean).join('\n\n')
  db.transaction(()=>{
    if (db.get('SELECT 1 FROM collaboration_roots WHERE messageId=? AND (used<>0 OR stopped<>0)',messageId))
      throw new Error('协作状态已改变。')
    db.run('DELETE FROM collaboration_roots WHERE messageId=?',messageId)
    db.run('UPDATE messages SET text=?,inputMeta=? WHERE id=? AND chatId=?',message,inputMeta,messageId,chatId)
    db.run('UPDATE tasks SET runSettings=? WHERE id=?',JSON.stringify(settings),id)
    startCollaboration(db,[task],limits,false,false,!!adapter?.managerTools && !account.gateway && !account.gatewayUrl)
  })
  Object.assign(task,{prompt,permission:settings.permission,planMode:settings.planMode})
}

export async function controlQueue(ctx:Controls,p:Payload<'controlQueue'>) {
  const {db}=ctx
  const {chatId,taskId,action}=p
  const entry=ctx.queued.get(taskId)
  if (!entry || ctx.closed || entry.key!==p.key || entry.task.chatId!==chatId ||
      !db.get("SELECT 1 FROM tasks WHERE id=? AND chatId=? AND status='queued' AND startedAt IS NULL",taskId,chatId))
    throw new Error('这条排队消息已更新或已开始执行。')
  const {task}=entry
  if (action==='edit') {
    editQueued(ctx,task,p.text)
    entry.key=randomUUID()
  } else if (action==='withdraw') {
    const unlinked=db.transaction(()=>{
      const ids=[task.messageId,task.replyId]
      db.run('UPDATE chat_title_requests SET messageId=NULL,botId=NULL WHERE chatId=? AND messageId=?',chatId,task.messageId)
      db.run('DELETE FROM tasks WHERE id=?',taskId)
      const removed=releaseMessageAttachments(db,ids)
      db.run('DELETE FROM messages WHERE chatId=? AND id IN (?,?)',chatId,...ids)
      return removed
    })
    ctx.queued.delete(taskId)
    entry.resume?.(false)
    ctx.notifyChats([chatId])
    await ctx.attachments.discardSnapshots(unlinked)
    return
  } else if (action==='resume' && entry.resume) {
    ctx.queued.delete(taskId)
    entry.resume(true)
  } else throw new Error('当前队列未暂停。')
  ctx.notifyChats([chatId])
}

export async function steerTurn(ctx:Controls,p:Payload<'steerTurn'>) {
  const {db}=ctx
  const {chatId,taskId}=p
  const state=ctx.running.get(taskId)
  const live=state?.steer
  if (!live || !state || ctx.closed || state.controller.signal.aborted || !state.nativeActive || !state.verified || state.approval ||
      state.chatId!==chatId || live.key!==p.key || live.busy || !state.threadId || !state.cwd ||
      !db.get(`SELECT 1 FROM tasks t JOIN threads n ON n.chatId=t.chatId AND n.botId=t.botId AND n.accountId=t.accountId
        WHERE t.id=? AND t.status='running' AND t.chatId=? AND n.threadId=? AND n.cwd=?`,taskId,chatId,state.threadId,state.cwd))
    throw new Error('本轮已结束或暂时无法补充，草稿已保留。')
  const text=required(p.text,1900)
  const {task}=live
  const {message,limits}=correction(ctx,task,text)
  const modes=ctx.adapters[task.account.provider]?.permissionModes ?? []
  verifyContact(db,task,modes,id=>ctx.chatBot(id,readAgentSettings(db)).accountId,ctx.composer)
  if (limits?.blocked || limits?.excluded.length || limits?.worker?.explicit ||
      limits?.readOnly && task.permission!=='read-only' && !task.planMode)
    throw new Error('补充指令不能变更本轮执行权限或协作范围，请停止后重新发送。')
  live.busy=true
  try {
    await live.send(message)
    if (ctx.closed || state.controller.signal.aborted || ctx.running.get(taskId)!==state)
      throw new Error('本轮已结束，无法确认送达。')
    ctx.event(taskId,'已补充到本轮 · '+message)
    live.key=randomUUID()
  } finally {
    live.busy=false
    if (!ctx.closed) ctx.notifyChats([chatId])
  }
}
