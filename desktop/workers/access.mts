import { withdrawn } from '../manager/transfer.mts'
import { accountBinding } from '../manager/version.mts'
import { readAgentSettings } from '../agent-settings.mts'
import { agentActor } from '../agent-sessions.mts'
import { isReadOnlyItemRun } from '../bot-item-tool.mts'
import { collaboration, nativeDispatchProviders, readOnlyMode, verifyExecutionWindow } from '../collaboration.mts'
import { dispatchRecord, questionFor } from '../manager/store.mts'
import type { StoredAccount, TaskRow } from '../rows.mts'
import { turnSettings } from '../turn-data.mts'
import type { Actor, QueuedTurn, TurnAttempt, TurnSettings } from '../workspace-types.mts'
import type { WorkerStep } from './plan.mts'
import { batchFor, checkedJobs, jobFor, sessionFor, specsFor, type Batch, type Dispatch, type Job, type WorkerContext } from './store.mts'

export { accountBinding }

export function workerAccount(ws: WorkerContext, id: string | null, expected?: string) {
  const account = ws.db.account(id)
  if (!ws.adapters[account.provider] || !nativeDispatchProviders.includes(account.provider) ||
      readAgentSettings(ws.db).agents[account.provider]?.enabled===false || ws.accounts.updating.has(account.id) ||
      account.status!=='ready' || account.loginState==='signed-out' || account.gatewayUrl || account.gateway ||
      expected && accountBinding(account)!==expected)
    throw new Error('Worker 绑定的本机智能体或账号已变更或不可用。')
  return account
}

export function supervisor(ws: WorkerContext, chatId: string, id: string, account: StoredAccount): Actor {
  if (ws.threadEdits.has(chatId+'/'+id) || ws.db.get('SELECT 1 FROM chat_organization WHERE chatId=? AND archived=1',chatId))
    throw new Error('原协调会话已归档或正在变更。')
  if (id.startsWith('agent:')) return agentActor(ws.db,account.provider,id,account.id,chatId)
  const bot = ws.chatBot(id)
  if (bot.accountId!==account.id || !ws.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',chatId,id))
    throw new Error('协调成员或绑定账号已变更。')
  return bot
}

export function assertActive(ws: WorkerContext, attempt: TurnAttempt, cwd: string) {
  const {task,state,isActive} = attempt
  const {id,bot,chatId,account} = task
  state.controller.signal.throwIfAborted()
  if (ws.closed || !isActive() || !state.verified || !state.threadId || !ws.db.get(`SELECT 1 FROM tasks t
      JOIN threads th ON th.chatId=t.chatId AND th.botId=t.botId AND th.accountId=t.accountId
      WHERE t.id=? AND t.status='running' AND t.verifiedKey<>'' AND t.chatId=? AND t.botId=?
      AND t.accountId=? AND th.threadId=? AND th.cwd=?`,id,chatId,bot.id,account.id,state.threadId,cwd))
    throw new Error('Worker 操作需要已核验的当前原生会话。')
  workerAccount(ws,account.id,accountBinding(account))
  return state.threadId
}

export function topBatch(ws: WorkerContext, batch: Batch) {
  if (!batch.parentJobId) return batch
  return ws.db.required<Batch>(`SELECT * FROM worker_batches WHERE parentTaskId=? AND rootId=?
    AND chatId=? AND parentJobId IS NULL AND state='active'`,batch.coordinatorId,batch.rootId,batch.chatId)
}

// As in Orca's report mailbox, a helper reports to its immediate creator.
// If that session is gone, only the verified owner of the same run can answer.
export function answerRoute(ws: WorkerContext, batch: Batch) {
  if (!batch.parentJobId) return batch
  const parent = jobFor(ws.db,batch.parentJobId)
  const session = sessionFor(ws.db,parent.sessionId)
  if (parent.rootId!==batch.rootId || batch.actorId!=='worker:'+session.id || batch.binding!==session.binding)
    throw new Error('Worker 上级任务不属于本次协作。')
  if (parent.state==='waiting' && ws.db.get(`SELECT 1 FROM threads WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?`,
      batch.chatId,batch.actorId,session.accountId,batch.threadId,batch.cwd)) return batch
  return topBatch(ws,batch)
}

export function sourceActor(ws: WorkerContext, batch: Batch) {
  const {db} = ws
  if (withdrawn(db,batch.coordinatorId)) throw new Error('原交付已关闭或取消，执行授权已撤销。')
  const task = db.required<TaskRow>('SELECT * FROM tasks WHERE id=?',batch.coordinatorId)
  const top = topBatch(ws,batch)
  if (!db.get(`SELECT 1 FROM threads WHERE chatId=? AND botId=? AND accountId=? AND threadId=? AND cwd=?`,
    task.chatId,task.botId,task.accountId,top.threadId,top.cwd))
    throw new Error('原协调者的执行会话已变更。')
  const account = workerAccount(ws,task.accountId,top.binding)
  const actor = supervisor(ws,task.chatId,task.botId,account)
  return {actor,task,account,settings:turnSettings(task.runSettings)}
}

export function chooseExecutor(ws: WorkerContext, task: QueuedTurn, step: WorkerStep, provider?: string) {
  let target = task.account
  let model = task.bot.model, effort=task.bot.effort
  if (step.reviewerId) {
    const bot = ws.chatBot(step.reviewerId)
    if (task.groupCutoff==null || !ws.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',task.chatId,bot.id) ||
        ws.threadEdits.has(task.chatId+'/'+bot.id)) throw new Error('无法使用指定的独立评审成员。')
    target = workerAccount(ws,bot.accountId)
    if (target.provider!=='codex') throw new Error('群内独立评审需要可只读运行的 Codex 成员。')
    const member = ws.composer.read(task.chatId,bot)
    model=member.model
    effort=member.effort
  } else if (provider && provider!==target.provider) {
    // A locked provider or a separately approved manager choice can change accounts.
    target = workerAccount(ws,agentActor(ws.db,provider).accountId)
    model=''
    effort=''
  }
  const modes = ws.adapters[target.provider]?.permissionModes || []
  const permission = step.mode==='implement'
    ? (modes.includes('ask') ? 'ask' : modes.includes('default') ? 'default' : undefined)
    : readOnlyMode(modes)
  if (!permission || step.reviewerId && permission!=='read-only') throw new Error('所选执行器无法遵守本步骤的权限。')
  const settings: TurnSettings = {model,effort,permission,planMode:permission==='plan'}
  return {account:target,settings}
}

// A sibling folder is authorized by a specific dispatch and project.
// Membership of the same path in another project cannot renew that grant.
export function verifyProjectFolder(db:WorkerContext['db'],dispatchId:string,chatId:string,source:string,primary?:string) {
  const grant=db.get<{projectId:string;primaryPath:string}>(
    'SELECT projectId,primaryPath FROM orchestration_folders WHERE dispatchId=?',dispatchId)
  if (grant ? primary!==undefined && grant.primaryPath!==primary || !db.get(
    `SELECT 1 FROM chat_projects c JOIN project_folders f ON f.projectId=c.projectId AND f.path=?
     JOIN project_folders p ON p.projectId=c.projectId AND p.path=c.cwd
     WHERE c.chatId=? AND c.projectId=? AND c.cwd=?`,source,chatId,grant.projectId,grant.primaryPath)
    : primary!==undefined && source!==primary) throw new Error('已批准的项目目录不再可用。')
}

export function verifyDispatch(ws: WorkerContext, dispatch: Dispatch, task: QueuedTurn) {
  const {db} = ws
  const batch = batchFor(db,dispatch.batchId)
  const chain = collaboration(db,task.id)
  verifyExecutionWindow(chain)
  const summary = dispatch.role==='summary'
  const progress=dispatch.role==='progress'
  const now = Date.now()
  if (!Number.isSafeInteger(dispatch.deadline) || dispatch.deadline<=now ||
      !summary && (!Number.isSafeInteger(batch.deadline) || batch.deadline<=now))
    throw new Error('Worker 执行或计划已过期。')
  const jobs=checkedJobs(db,batch)
  if (task.managed!==dispatch.role || dispatch.taskId!==task.id || (summary || progress)!==(dispatch.jobId===null) ||
      progress && (!chain?.policy.manager || !chain.proactive || batch.parentJobId ||
        !db.get('SELECT 1 FROM orchestration_wakes WHERE batchId=? AND taskId=?',batch.id,task.id)) ||
      !chain || chain.rootId!==batch.rootId || chain.actorId!==task.bot.id || batch.chatId!==task.chatId ||
      (summary ? batch.state!=='returning' || batch.resumeTaskId!==task.id : batch.state!=='active'))
    throw new Error('Worker 回合或所属任务已经失效。')
  const owner = sourceActor(ws,batch)
  const question=chain.policy.manager && questionFor(db,batch.coordinatorId)
  if (chain.ownerId!==owner.actor.id && (!question || question.rootId!==chain.rootId || question.recipient!==owner.actor.id))
    throw new Error('Worker 所属的负责人已变更。')
  const policy = ws.composer.read(owner.task.chatId,owner.actor)
  if (summary || progress || dispatch.role==='answer') {
    const route = summary || progress ? batch : answerRoute(ws,batch)
    if (task.bot.id!==route.actorId || accountBinding(task.account)!==route.binding ||
        !db.get('SELECT 1 FROM threads WHERE chatId=? AND botId=? AND threadId=? AND accountId=? AND cwd=?',
          route.chatId,route.actorId,route.threadId,task.account.id,route.cwd))
      throw new Error('无法恢复原协调者会话。')
    if ((progress || dispatch.role==='answer') && !isReadOnlyItemRun(task)) throw new Error('Worker 答疑必须只读。')
  }
  if (summary || progress) return
  const specs=specsFor(jobs)
  if (dispatch.role==='work' && chain.policy.proactive && !collaboration(db,batch.coordinatorId)?.proactive &&
      db.get('SELECT 1 FROM tasks WHERE id=? AND startedAt IS NULL',task.id))
    throw new Error('主动委派已关闭，不能启动后续 Worker。')
  const job = jobFor(db,dispatch.jobId)
  const record=dispatchRecord(db,job.id)
  if (!!record!==!!chain.policy.manager || record?.control || question && record?.questionId!==question.id)
    throw new Error('Worker 派发记录已失效或停止。')
  if (job.activeTaskId!==task.id || job.batchId!==batch.id || job.rootId!==chain.rootId ||
      job.state!==(dispatch.role==='answer' ? 'answering' : 'running'))
    throw new Error('该步骤已由其他 Worker 回合接管。')
  if (dispatch.role==='answer') return
  const spec = specs.get(job.key)
  const session = sessionFor(db,job.sessionId)
  if (record) verifyProjectFolder(db,job.id,session.chatId,session.source)
  if (!spec || !!session.writable!==(spec.mode==='implement') || spec.reuse && spec.reuse!==session.id ||
      job.reviewerId && chain.policy.worker?.reviewerId!==job.reviewerId)
    throw new Error('Worker 与登记步骤的执行要求不匹配。')
  if ((dispatch.role==='resume' || spec.reuse || session.threadId) &&
      !db.get('SELECT 1 FROM threads WHERE chatId=? AND botId=? AND accountId=? AND threadId=?',
        task.chatId,task.bot.id,session.accountId,session.threadId))
    throw new Error('无法恢复 Worker 的原生会话。')
  const settings = turnSettings(session.settings)
  const account = workerAccount(ws,session.accountId,session.binding)
  if (account.id!==task.account.id || session.binding!==accountBinding(task.account) ||
      task.bot.id!=='worker:'+session.id || session.ownerId!==owner.actor.id || session.chatId!==batch.chatId ||
      settings.permission!==task.permission || Boolean(settings.planMode)!==Boolean(task.planMode) ||
      !ws.adapters[account.provider]?.permissionModes?.includes(task.permission))
    throw new Error('Worker 账号、权限或会话不匹配。')
  if (!session.writable) {
    if (!(task.permission==='read-only' || task.permission==='plan' && task.planMode)) throw new Error('此 Worker 仅可只读运行。')
  } else if (question || isReadOnlyItemRun(policy) || (record ? !record.writeApproved :
      isReadOnlyItemRun(owner.settings) || !chain.policy.worker?.write) ||
      chain.policy.readOnly || chain.policy.worker?.readOnly || !['ask','default'].includes(task.permission))
    throw new Error('Worker 写入权限已收紧。')
  if (job.reviewerId && (ws.chatBot(job.reviewerId).accountId!==account.id ||
      !db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',task.chatId,job.reviewerId)))
    throw new Error('已预约的独立评审成员或绑定账号发生变化。')
  return job
}

export function validateSupervisor(ws: WorkerContext, task: QueuedTurn, parent?: Job) {
  const {db} = ws
  const chain = collaboration(db,parent ? batchFor(db,parent.batchId).coordinatorId : task.id)
  const policy = chain?.policy.worker
  const manager=chain?.policy.manager
  const question=manager && !parent && questionFor(db,task.id)
  if (!chain || !policy || chain.policy.blocked || policy.disabled ||
      chain.policy.proactive && !chain.proactive || !chain.policy.proactive && !policy.explicit ||
      manager && manager.deadline<=Date.now() || (!question && (chain.ownerId!==chain.actorId ||
        !['initial','handoff'].includes(chain.kind) && !(manager && chain.kind==='return'))))
    throw new Error('本次 Worker 协作已关闭、停止或无授权。')
  if (parent) {
    const incoming = db.required<Dispatch>('SELECT * FROM worker_dispatches WHERE taskId=?',task.id)
    verifyDispatch(ws,incoming,task)
    if (incoming.role!=='work' && !(manager && incoming.role==='resume') || incoming.report || parent.id!==incoming.jobId ||
        parent.activeTaskId!==task.id || parent.rootId!==chain.rootId)
      throw new Error('该 Worker 不能继续派工。')
  } else supervisor(ws,task.chatId,task.bot.id,task.account)
  return {chain,policy}
}
