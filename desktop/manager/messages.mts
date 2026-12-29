import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { storedJson } from '../../shared/guards.mts'
import { dispatchReceipts } from '../dispatch-files.mts'
import { commitmentsSchema } from '../bot-item-commitments.mts'
import { answeredQuestion } from '../collaboration.mts'
import { accountBinding } from '../workers/access.mts'
import { observations, parseReport, verification } from '../workers/plan.mts'
import { batchFor, dispatchFor, jobFor, jobsFor, sessionFor, specsFor } from '../workers/store.mts'
import { receiptTool } from '../workers/tools.mts'
import { currentRun, findRun } from './runs.mts'
import { criteria, proofSource, requirementsSchema } from './acceptance.mts'
import { citedValues, factKeys } from './facts.mts'
import { authority, body, once, receipt, ref, request, tool, type Manager, type Request } from './context.mts'
import { botAddress, workHistory } from './directory.mts'
import { project } from './projects.mts'
import { reportHints } from './associations.mts'
import { reportHead } from './pr-identity.mts'
import { openItem, runItem, uniqueItem } from './items.mts'
import { focus } from './scope.mts'
import { bindHandoff } from './handoffs.mts'
import { launch } from './launch.mts'
import { dispatchRecord, verifyArtifactGrant, type Mail } from './store.mts'

type Delivery=Pick<Mail,'recipient'|'type'|'body'> & Partial<Pick<Mail,'id'|'runId'|'dispatchId'|'replyTo'|'targetId'|'subject'>> & {
  targetBinding?: string
}
function deliver(ctx: Manager, item: Delivery) {
  const id=item.id ?? randomUUID()
  ctx.ws.db.run(`INSERT INTO orchestration_messages(id,rootId,runId,dispatchId,sourceId,targetId,sender,recipient,targetBinding,
    type,subject,body,replyTo,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id,ctx.rootId,item.runId ?? null,item.dispatchId ?? null,ctx.attempt.task.id,item.targetId ?? null,ctx.actorId,
    item.recipient,item.targetBinding ?? null,item.type,item.subject ?? '',item.body,item.replyTo ?? null,Date.now())
  return id
}
export function incoming(ctx: Manager) {
  const {db}=ctx.ws
  return db.get<Mail>(`SELECT * FROM orchestration_messages WHERE rootId=? AND targetId=? AND recipient=?
    AND type IN ('question','handoff')`,ctx.rootId,ctx.attempt.task.id,ctx.actorId)
}
// Pair replies only with the coordinator's own committed questions in this
// request. Never inject free-form member text into the system prompt.
export function answeredQuestions(ctx:Manager) {
  if (ctx.role!=='coordinator') return []
  return ctx.ws.db.all<{id:string}>(`SELECT q.id FROM orchestration_messages q
    JOIN orchestration_messages a ON a.replyTo=q.id AND a.rootId=q.rootId AND a.type='reply'
      AND a.sender=q.recipient AND a.recipient=q.sender
    JOIN tasks s ON s.id=q.sourceId AND s.botId=q.sender AND s.chatId=? AND s.status='done' AND s.verifiedKey<>''
    JOIN tasks t ON t.id=a.sourceId AND t.botId=a.sender AND t.status='done' AND t.verifiedKey<>''
    WHERE q.type='question' AND q.rootId=? AND q.sender=?`,ctx.chatId,ctx.rootId,ctx.actorId).map(q=>q.id)
}

function mailbox(ctx: Manager, options: {all?:boolean;runId?:string;pending?:boolean;limit?:number}, consume=false) {
  const {db}=ctx.ws
  const answer=ctx.job && ctx.attempt.task.managed==='answer' ? parseReport(storedJson(ctx.job.result)) : undefined
  if (answer && answer.type!=='ask') throw new Error('本次答疑的问题已失效。')
  const only=answer?.dispatchId ?? ctx.question?.id ?? null
  const questions=answeredQuestions(ctx)
  const records=db.all<Mail & {answered:number;question:string|null}>(`SELECT m.*,
    (SELECT q.body FROM orchestration_messages q WHERE q.id=m.replyTo AND m.type='reply'
      AND q.id IN (SELECT value FROM json_each(?))) AS question,EXISTS(
      SELECT 1 FROM orchestration_messages a JOIN tasks reply ON reply.id=a.sourceId
      WHERE a.replyTo=m.id AND reply.status='done') AS answered
    FROM orchestration_messages m JOIN tasks t ON t.id=m.sourceId JOIN collaboration_roots r ON r.id=m.rootId
    WHERE m.recipient=? AND (? IS NULL OR m.id=?) AND (m.rootId=? OR (m.type='status' AND m.targetBinding=? AND
      (r.chatId=? OR (json_extract(r.policy,'$.group')=0 AND EXISTS(
        SELECT 1 FROM bot_profiles p WHERE p.homeChatId=? AND p.botId=m.recipient)))))
    AND (m.targetBinding IS NULL OR m.targetBinding=?) AND t.status='done' AND r.stopped=0 AND (? OR m.consumedBy IS NULL)
    AND (? IS NULL OR m.runId=?) AND (?=0 OR (m.type IN ('question','ask') AND NOT answered))
    ORDER BY m.rowid DESC LIMIT ?`,JSON.stringify(questions),ctx.actorId,only,only,ctx.rootId,ctx.binding,ctx.chatId,ctx.chatId,ctx.binding,
    Number(!!options.all),options.runId ?? null,options.runId ?? null,Number(!!options.pending),options.limit ?? 30)
  if (consume) for (const item of records)
    db.run('UPDATE orchestration_messages SET consumedBy=? WHERE id=? AND consumedBy IS NULL',ctx.attempt.task.id,item.id)
  return {messages:records.map(m=>({messageId:m.id,runId:m.runId,dispatchId:m.dispatchId,from:m.sender,type:m.type,
    subject:m.subject,body:m.body,replyTo:m.replyTo,...(m.question && {question:m.question}),unread:!consume && !m.consumedBy,createdAt:m.createdAt,
    needsReply:['question','ask'].includes(m.type) && !m.answered}))}
}

export function inboxTools(ctx: Manager) {
  const filters={runId:ref.optional(),limit:z.number().int().min(1).max(80).optional()}
  return [
    tool(ctx,'orchestration_request_show','按原请求编号核对本人的持久化回执。',z.strictObject({requestId:ref}),args=>
      receipt(ctx,args.requestId) ?? {requestId:args.requestId,found:false}),
    tool(ctx,'orchestration_inbox','查看消息历史。正式咨询回复包含原问题 question 和答复 body。pending 仅列未回答问题，不更改已读状态。',z.strictObject({
      ...filters,pending:z.boolean().optional(),
    }),args=>mailbox(ctx,{...args,all:true})),
    tool(ctx,'orchestration_check','领取未读消息。peek 或 all 只读。需要重放同一领取结果时传 requestId。',z.strictObject({
      ...filters,peek:z.boolean().optional(),all:z.boolean().optional(),...request,
    }),args=>{
      if (args.peek || args.all) return mailbox(ctx,args)
      return once(ctx,'check',{...args,requestId:args.requestId ?? randomUUID()},op=>ctx.ws.db.transaction(()=>
        op.save(mailbox(ctx,args,true))))
    }),
  ]
}

// A private status records progress on the sender's own open item.
// It is not mail, an answer to an outstanding ask, or a new wake.
function statusNote(ctx:Manager,target:{id:string;name:string},subject:string|undefined,body:string,itemId?:string,runId?:string) {
  const {ws:{db,botProfiles:{items}},actorId,chatId}=ctx
  const linked=runId ? runItem(ctx,runId) : undefined
  const ref=itemId ?? ctx.itemScope ?? linked ?? uniqueItem(ctx)
  if (!ref) throw new Error('进度仅记在本人的未结事项中，请指定 itemId。')
  const item=openItem(ctx,ref)
  if (linked && item.id!==linked) throw new Error('请使用本计划的事项。')
  if (db.get(`SELECT 1 FROM orchestration_messages m JOIN tasks t ON t.id=m.targetId AND t.chatId=?
    JOIN collaboration_roots r ON r.id=m.rootId AND r.stopped=0
    LEFT JOIN orchestration_handoffs h ON h.messageId=m.id
    WHERE m.sender=? AND m.recipient=? AND m.targetBinding=? AND m.createdAt>=? AND (
      m.type='question' AND NOT EXISTS(SELECT 1 FROM orchestration_messages a JOIN tasks ans ON ans.id=a.sourceId
        WHERE a.replyTo=m.id AND a.type='reply' AND ans.status='done' AND ans.verifiedKey<>'')
      OR m.type='handoff' AND h.recipientItem=? AND h.accepted=1)`,chatId,target.id,actorId,ctx.binding,Date.now()-86400000,item.id))
    throw new Error('对方仍在等待回报。请按原请求正式答复或提交交付回执，进度记录不能代替答复。')
  const text=['进展记录 · '+target.name,subject,body].filter(Boolean).join('\n')
  const note=items.comment({actor:'bot',botId:actorId,itemId:item.id,taskId:ctx.attempt.task.id,text})
  focus(ctx,item.id)
  db.afterCommit(()=>{items.afterWrite?.(actorId);ctx.ws.notify()})
  return {itemId:note.id,version:note.version,status:'recorded',delivered:false,woke:false}
}

const send=z.strictObject({
  to:ref.transform(v=>v.replace(/^bot:\s*/iu,'bot:')),type:z.enum(['question','handoff','status','dispatch','message','followup']).optional(),
  subject:body(240).optional(),body:body(),reason:body(240).optional(),
  requireReport:z.boolean().optional(),commitments:commitmentsSchema.optional(),acceptance:body(1200).optional(),evidenceSource:proofSource.optional(),requirements:requirementsSchema.optional(),
  runId:ref.optional(),itemId:ref.optional(),chatId:ref.optional(),artifactFrom:ref.optional(),followUpTo:ref.optional(),...request,
})

export function sendTool(ctx: Manager) {
  return tool(ctx,'orchestration_send','向 bot:ID 发送 question、handoff 或无唤醒的 status。私聊 status 用 itemId 在自己的事项记进度，对方收不到。移交用 itemId 选原事项。subject、acceptance 和 commitments 只写可分享的目标。commitments 在接手人的本地事项登记，由对方核验并提交回执。每次 Bot 移交都建立双方事项、需要回执和逐级签收。仅需答复用 question。向 dispatch:ID 续办原工作仅需 to 和 body，保留既有验收要求。评审退回时用 body 明确补证要求，重试原任务。执行失败请改用 worker_start 和 retryOf。',
    send,args=>once(ctx,'send',args,async op=>{
      const {db}=ctx.ws
      if (ctx.attempt.task.managed==='progress' && !args.to.startsWith('dispatch:') && args.type!=='status')
        throw new Error('中间回合可续办、派 Worker 或同步进度。请在汇总时再发起新咨询或移交。')
      const peer=ctx.role==='participant' || ctx.role==='relay'
      if (peer && (!args.to.startsWith('bot:') || args.runId || args.artifactFrom ||
          args.type!=='question' && !(ctx.role==='participant' && args.type==='handoff')))
        throw new Error('群内参与者只能在本群咨询或移交，接力成员仅可咨询。')
      if (args.commitments && (peer || args.type!=='handoff' || !args.to.startsWith('bot:') || args.requireReport===false))
        throw new Error('交接条件仅限正式负责人移交给接管人，必须保留回执。')
      if (args.requireReport!==undefined && (args.type!=='handoff' || !args.to.startsWith('bot:')))
        throw new Error('只能要求接管人提交交付结论。')
      if (args.followUpTo && (args.type!=='question' || !args.to.startsWith('bot:')))
        throw new Error('追问只能关联同一成员的已答复咨询。')
      const chain=authority(ctx,args.type!=='status',peer)
      const runId=args.runId ? findRun(ctx,args.runId).id : currentRun(ctx)?.id
      if (args.to.startsWith('dispatch:')) {
        const dispatchId=args.to.slice('dispatch:'.length)
        if (!z.uuid().safeParse(dispatchId).success || args.chatId || args.artifactFrom ||
            args.type && !['dispatch','handoff','message','followup'].includes(args.type))
          throw new Error('续办只能投递给原 Dispatch。')
        // Corrections belong to the rejected task. A parallel new task would
        // strand its dependents and silently lose the original criteria.
        const returned=db.get<{taskId:string;runId:string}>(`SELECT d.taskId,t.runId FROM orchestration_reviews v
          JOIN orchestration_dispatches d ON d.id=v.dispatchId JOIN orchestration_tasks t ON t.id=d.taskId
          JOIN orchestration_runs r ON r.id=t.runId
          WHERE v.dispatchId=? AND v.verdict='rework' AND r.actorId=? AND r.chatId=? AND r.binding=?`,
          dispatchId,ctx.actorId,ctx.chatId,ctx.binding)
        if (returned) {
          if (args.runId && args.runId!==returned.runId || args.body.length>1000)
            throw new Error('返工须在原 Run 中进行，请用不超过 1000 字说明修正要求。')
          return launch(ctx,{...returned,retryOf:dispatchId,changed:args.body,itemId:args.itemId,
            acceptance:args.acceptance,requirements:args.requirements,evidenceSource:args.evidenceSource},op,dispatchId)
        }
        return launch(ctx,{spec:args.body,runId,title:args.subject,itemId:args.itemId,
          acceptance:args.acceptance,requirements:args.requirements,evidenceSource:args.evidenceSource},op,dispatchId)
      }
      if ((args.acceptance || args.itemId && (args.type!=='status' || chain.policy.group)) && args.type!=='handoff' ||
          args.requirements || args.evidenceSource)
        throw new Error('Bot 仅在正式移交或私聊记录进度时支持事项编号，验收条件只用于移交。')
      const mode=args.type
      if (!args.to.startsWith('bot:') || mode!=='question' && mode!=='handoff' && mode!=='status')
        throw new Error('请指定 Bot 地址和投递类型。')
      const bot=botAddress(ctx,args.to,mode,args.chatId)
      const targetBinding=accountBinding(db.account(ctx.ws.chatBot(bot.id).accountId))
      const prior=answeredQuestion(db,chain,bot.id)
      const normalize=(value:string)=>value.normalize('NFKC').replace(/[\s\p{P}]/gu,'').toLowerCase()
      if (args.followUpTo && args.followUpTo!==prior?.id || prior &&
          (mode!=='question' || normalize(prior.body)===normalize(args.body) || prior.targetBinding!==targetBinding))
        throw new Error('请核实原问题编号和成员，禁止重复发送相同问题。')
      if (args.artifactFrom) {
        if (mode!=='question' || !chain.policy.group) throw new Error('仅可为本群只读咨询关联已核验产物。')
        const {source,sourceIdentity}=await project(ctx)
        const row=workHistory(ctx,source,sourceIdentity,args.artifactFrom)[0]
        if (!row || !row.version || row.mode!=='implement' || !row.latest || row.status!=='succeeded' || row.control ||
            row.rootId!==chain.rootId) throw new Error('该产物不在本次咨询的授权范围内。')
      }
      const mail={type:mode,subject:args.subject,body:args.body,recipient:bot.id,runId,dispatchId:args.artifactFrom,targetBinding}
      if (mode==='status') return db.transaction(()=>{
        authority(ctx)
        if (!chain.policy.group) return op.save(statusNote(ctx,bot,args.subject,args.body,args.itemId,args.runId))
        const messageId=deliver(ctx,mail)
        return op.save({messageId,status:'recorded',woke:false,to:'bot:'+bot.id})
      })
      let saved: Record<string,unknown>|undefined
      const itemId=mode==='handoff' ? args.itemId ?? uniqueItem(ctx) : ctx.itemScope
      const target=ctx.directory((childId,delegationId)=>{
        authority(ctx,false,peer)
        if (accountBinding(db.account(ctx.ws.chatBot(bot.id).accountId))!==targetBinding)
          throw new Error('目标 Bot 的账号已变更。')
        const messageId=deliver(ctx,{...mail,targetId:childId})
        if (args.artifactFrom) {
          db.run(`INSERT INTO orchestration_artifacts(messageId,dispatchId,version,origin)
            SELECT ?,j.id,j.artifact,s.sourceIdentity FROM worker_session_jobs j
            JOIN worker_sessions s ON s.id=j.nativeSessionId WHERE j.id=? AND j.artifact IS NOT NULL`,messageId,args.artifactFrom)
          verifyArtifactGrant(db,messageId,args.artifactFrom,ctx.rootId,ctx.chatId,bot.id)
        }
        const transfer=mode==='handoff' ? bindHandoff(ctx,messageId,childId,args) : undefined
        const files=dispatchReceipts(db,childId)
        saved=op.save({messageId,delegationId,...transfer,...(files.length && {files}),...(prior && {followUpTo:prior.id}),runId:runId ?? null,status:'queued',to:'bot:'+bot.id,type:mode,next:'end_turn'})
      },itemId)
      if (!target) throw new Error('目标不可用，请重新查询 bot_list。')
      await target.request({botId:bot.id,mode,task:[args.subject,args.body].filter(Boolean).join('\n'),reason:args.reason},op.id)
      if (!saved) throw new Error('未取得已提交的消息回执，请按原请求编号核实。')
      return saved
    }))
}

export function replyTool(ctx: Manager) {
  return tool(ctx,'orchestration_reply','按原消息编号答复，不可指定新收件人。',z.strictObject({messageId:ref,body:body(4000),...request}),
    args=>once(ctx,'reply',args,op=>{
      const {ws,job,attempt,question}=ctx
      const {db}=ws
      if (job && attempt.task.managed==='answer') {
        const ask=parseReport(storedJson(job.result))
        if (ask.type!=='ask' || ask.dispatchId!==args.messageId) throw new Error('问题编号与当前直属 Worker 不符。')
        return receiptTool(ws,attempt,ctx.cwd,job,()=>{
          const messageId=deliver(ctx,{type:'reply',recipient:'worker:'+sessionFor(db,job.sessionId).id,
            replyTo:args.messageId,body:args.body,dispatchId:job.id,runId:dispatchRun(ctx,job.id)})
          return op.save({messageId,replyTo:args.messageId,status:'answered'})
        }).call({questionId:args.messageId,answer:args.body})
      }
      if (!question || question.rootId!==ctx.rootId || question.id!==args.messageId || question.recipient!==ctx.actorId)
        throw new Error('只能答复当前收到的咨询。')
      return db.transaction(()=>{
        if (db.get('SELECT 1 FROM orchestration_messages WHERE replyTo=?',args.messageId) ||
            db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',attempt.task.id))
          throw new Error('问题已答复或正在等待只读核验。')
        const messageId=deliver(ctx,{type:'reply',recipient:question.sender,replyTo:question.id,
          body:args.body,runId:question.runId,dispatchId:question.dispatchId})
        return op.save({messageId,replyTo:args.messageId,status:'answered'})
      })
    }))
}

function dispatchRun(ctx: Manager, id: string) {
  return ctx.ws.db.required<{runId:string}>(`SELECT t.runId FROM orchestration_dispatches d
    JOIN orchestration_tasks t ON t.id=d.taskId WHERE d.id=?`,id).runId
}

interface Report {
  type: 'worker_done'|'status'|'escalation'|'ask'
  body: string
  subject?: string
  outcome?: 'succeeded'|'failed'
  evidence?: string[]
  pullRequests?: string[]
  facts?: z.infer<typeof observations>
  verification?: z.infer<typeof verification>
  taskId?: string
  dispatchId?: string
  attemptId?: string
}
async function report(ctx: Manager, data: Report, op: Request) {
  const {ws,job,attempt}=ctx
  const {db}=ws
  const dispatch=job && dispatchRecord(db,job.id)
  if (!job || !dispatch || data.taskId && data.taskId!==dispatch.taskId ||
      data.dispatchId && data.dispatchId!==job.id || data.attemptId && data.attemptId!==attempt.task.id)
    throw new Error('报告只能关联本次执行的任务与派发。')
  if (data.type!=='worker_done' && (data.facts || data.evidence || data.outcome || data.verification || data.pullRequests) || data.type==='worker_done' && !data.outcome)
    throw new Error('只有 worker_done 需要 outcome 和验收证据。')
  if (data.pullRequests && dispatch.questionId)
    throw new Error('咨询助手请把地址告知直属负责人，由主派发统一回报。')
  if (data.type==='worker_done' && data.outcome==='succeeded') {
    const spec=specsFor(jobsFor(db,job.batchId)).get(job.key)
    if (!spec) throw new Error('缺少已核实的任务要求。')
    if ((spec.mode==='verify' || spec.mode==='review') && !data.verification)
      throw new Error('请用 verification 区分核验通过、未通过及无法确认。')
    const acceptance=spec.acceptance || criteria(db,dispatch.taskId)
    if ((acceptance || data.verification) && !data.evidence?.length)
      throw new Error('请附实际核验依据。没有依据时应报告阻塞或失败。')
    // Reviewed reports, including independent observations, stay available
    // for an explicit rework decision. Unreviewed work has no later gate.
    if (data.facts && !acceptance && !factKeys(db,dispatch.taskId) &&
        (!data.verification || data.verification==='passed')) citedValues(data)
  }
  const batch=batchFor(db,job.batchId)
  const head=data.type==='worker_done' && data.outcome==='succeeded' && !dispatch.questionId && job.depth===1
    ? await reportHead(ws,job.id,attempt.state.controller.signal) : undefined
  return receiptTool(ws,attempt,ctx.cwd,job,()=>{
    if (head) db.run(`INSERT INTO orchestration_report_heads(dispatchId,attemptId,repository,branch,head)
      VALUES(?,?,?,?,?)`,job.id,attempt.task.id,head.repository,head.branch,head.head)
    if (data.type==='worker_done' && !dispatch.questionId)
      reportHints(db,job.id,data.body,data.evidence ?? [],head?.repository,data.pullRequests)
    const messageId=deliver(ctx,{id:data.type==='ask'?attempt.task.id:undefined,
      recipient:batch.actorId,type:data.type,body:data.body,subject:data.subject,dispatchId:job.id,runId:dispatchRun(ctx,job.id)})
    return op.save({messageId,taskId:dispatch.taskId,dispatchId:job.id,attemptId:attempt.task.id,
      status:'accepted',woke:false,next:data.type==='status'?'continue':'end_turn'})
  }).call({type:data.type,body:data.body,taskId:job.id,dispatchId:attempt.task.id,
    ...(data.type==='worker_done' && {outcome:data.outcome,evidence:data.evidence,facts:data.facts,verification:data.verification})})
}
export function reportingTools(ctx: Manager) {
  const identifiers={taskId:ref.optional(),dispatchId:ref.optional(),attemptId:ref.optional(),...request}
  return [
    tool(ctx,'orchestration_send','给 coordinator 回报 worker_done、escalation 或 status。PR 交付用 pullRequests 逐一附完整地址，仅作为待核实线索。完成时用 outcome 表示执行结果，验收、核验与复核须另给 verification 和 evidence。核算时一条证据需包含对象、原始分项、算式、结果和单位。按 factKeys 用 facts 回传原值和证据编号，补充事实也须引用原值。',z.strictObject({
      ...identifiers,to:z.literal('coordinator'),type:z.enum(['worker_done','escalation','status']),subject:body(240).optional(),
      pullRequests:z.array(body(500).refine(s=>!!pullRequest(s),'请提供完整 PR 地址。')).min(1).max(16).optional(),
      body:body(8000),outcome:z.enum(['succeeded','failed']).optional(),verification:verification.optional(),facts:observations.optional(),evidence:z.array(body(500)).max(16).optional(),
    }),args=>once(ctx,'send',args,op=>report(ctx,args,op))),
    tool(ctx,'orchestration_ask','向直属上级提问并结束当前回合。主机在答复到达时恢复。',z.strictObject({
      question:body(4000),options:z.array(body(240)).max(8).optional(),...identifiers,
    }),args=>once(ctx,'ask',args,op=>report(ctx,{...args,type:'ask',
      body:args.question+(args.options?.length?'\n'+JSON.stringify(args.options):'')},op))),
    tool(ctx,'orchestration_task_update','为当前派发追加进度，不变更任务状态或唤醒协调者。',z.strictObject({
      note:body(500),...request,
    }),args=>once(ctx,'task_update',args,op=>ctx.ws.db.transaction(()=>{
      const {db}=ctx.ws
      const dispatch=ctx.job && dispatchRecord(db,ctx.job.id)
      if (!dispatch || dispatchFor(db,ctx.attempt.task.id)?.report || jobFor(db,dispatch.id).activeTaskId!==ctx.attempt.task.id)
        throw new Error('此派发已结束。')
      db.run('INSERT INTO orchestration_notes(taskId,sourceId,note,createdAt) VALUES(?,?,?,?)',
        dispatch.taskId,ctx.attempt.task.id,args.note,Date.now())
      return op.save({taskId:dispatch.taskId,dispatchId:dispatch.id,status:'recorded'})
    }))),
  ]
}

export function verifyReply(ctx: Manager) {
  if (ctx.question && !ctx.ws.db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',ctx.attempt.task.id) &&
      !ctx.ws.db.get('SELECT 1 FROM orchestration_messages WHERE replyTo=? AND sourceId=?',ctx.question.id,ctx.attempt.task.id))
    throw new Error('尚未按原消息编号答复本次咨询。')
}
