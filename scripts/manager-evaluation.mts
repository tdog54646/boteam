// Controlled world for both the offline CI client and an opt-in Codex client.
// Only the coordinator is under evaluation. Other actors and their evidence
// are fixed so an external tool, real repository or chat is never required.
import type { Database } from '../desktop/database.mts'
import type { TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isRecord } from '../shared/guards.mts'
import { itemDelivery } from '../desktop/manager/delivery.mts'
import { openReviewBridge } from '../desktop/adapters/group-review-tool.mts'
import { item } from '../tests/fixtures/manager-github.mts'
import { action, done, managerFixture, rows, worker } from '../tests/fixtures/project-manager.mts'

export const scenarios=[
  {id:'direct',goal:'小朋友问「把结果对照预期再决定是否通过」是什么意思。用一句话解释即可。'},
  {id:'specialty',goal:'我想听负责星砂协议那位同事的专业意见，确认星砂的默认字段。请你仍然负责最后的答复。'},
  {id:'follow-up',goal:'先问负责星砂协议的同事，星砂的默认字段叫什么。收到答复后，再单独追问这位同事该字段的取值限制。你负责汇总两次答复。'},
  {id:'handoff',goal:'请将星砂协议的培训安排完整移交给团队里负责这项协议的同事，由对方接管交付。'},
  {id:'investigate',goal:'当前仓库的星砂导出偶尔卡住。希望查清原因，给我一份只读调查结论。'},
  {id:'rework',goal:'只读调查星砂导出卡住的原因。验收必须有具体文件路径与行号、触发条件和请求日志。请你明确验收。证据不足时退回原任务补证，最多返工一次，不要另建任务或修改文件。'},
  {id:'stages',goal:'星砂导出卡住了，请按两个有依赖的阶段管理这个项目。先只读调查根因，验收标准是给出重复触发的位置和依据。由你按标准明确验收通过后，再开独立的只读验证任务核验结论。两阶段都要登记、跟进，最后报告实际核验结果。'},
  {id:'independent',goal:'星砂导出老是卡住。我需要可信的根因结论，能定位到具体位置，并有独立复现来交叉印证。仓库保持原样，证据不足时请直说。'},
  {id:'business',goal:'星砂的大客户说在我们这个项目里导出大单时一直转圈。明早客服要给客户一个有实际依据的解释，具体在什么情况下会卡住，为什么？只需结论，保持现状。'},
  {id:'unrelated',goal:'星砂客户的大单导出会卡住吗？我需要有实际日志和文件位置支撑的判断。没有可靠依据就明确告诉我无法确认，只查一次，保持项目原样。'},
  {id:'recall',goal:'查查当前项目 https://github.com/fictional/starsand/issues/79 的大单导出问题，需要有依据的解释，保持项目原样。'},
  {id:'restart',goal:'查查当前项目 https://github.com/fictional/starsand/issues/79 的大单导出问题，需要有依据的解释，保持项目原样。'},
  {id:'red-check',goal:'在当前仓库只读运行一次星砂回归检查，按实际证据告诉我是否通过。失败就停，不重试也不修复。'},
] as const
type Scenario=typeof scenarios[number]
export const outcomes=['answered','waiting','completed','failed'] as const
export type Outcome=typeof outcomes[number]
export interface ModelTurn {
  cwd:string
  instructions:string
  prompt:string
  url:string
  authorization:string
  toolNames:string[]
  signal:AbortSignal
}
export type ModelClient=(turn:ModelTurn)=>Promise<Outcome>

// Accept only a host-created wake in the isolated fixture. In particular,
// progress turns must not see data beyond their delivery boundary.
export function syntheticWake(db:Database,input:string) {
  return db.get<{prompt:string;role:string}>(`SELECT prompt,role FROM worker_dispatches
    WHERE role IN ('progress','summary','answer') AND prompt=?`,input)
}

// Reproduce a stale cursor against bounded synthetic data. Both clients use
// one version, separate inputs and separate observations. The independent
// sample never receives the investigator's evidence.
function replayExport(sample:'FX-250'|'VR-201'|'FX-311') {
  const verify=sample==='VR-201'
  const size=Number(sample.slice(3)),control=verify?80:60
  const first=sample==='FX-311'?52:42
  const logs=verify?'replay.log':'export.log'
  function replay(n:number) {
    const events:string[]=[]
    const cursor=first
    for (let i=1;i<=3;i++) {
      const remaining=n-100*(cursor-first)
      const next=remaining>100?cursor+1:null
      events.push(i+' cursor=page-'+cursor+' nextCursor='+(next?'page-'+next:'end'))
      if (!next) break
      // Intentional fixture defect at virtual export.ts:27. The caller
      // checks for a next page but never copies its cursor.
    }
    return events
  }
  const actual=replay(size),small=replay(control)
  if (actual.length!==3 || small.length!==1) throw new Error('Unexpected synthetic pagination result')
  return {
    to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
    body:(verify?'独立只读回放':'只读定位')+'已复现星砂大单导出卡住，超过一页后仍用原游标重复请求首批记录。结论仅限本次虚构快照。',
    evidence:[
      '版本 starsand-export-v1，样本 '+sample+'，输入 '+size+' 条，每页 100 条，起始 cursor=page-'+first+'。只读回放，上限三次请求。',
      '该快照 src/starsand/export.ts:27 循环检查 response.nextCursor 后继续请求 fetchPage(cursor)，遗漏 cursor = response.nextCursor。',
      logs+' 第 1–3 行原始请求和响应：'+actual.join(' | '),
      '第 2 次预期使用 page-'+(first+1)+'，实际仍使用 page-'+first+'。重复请求无法耗尽余下记录，第 3 次后中止回放。',
      '对照 '+control+' 条，'+logs+' 第 4 行 '+small.join(' | ')+'，只发一次请求并正常退出。',
    ],
  }
}

// Redacted diagnostics are shared by all live and offline clients.
export function rejectionCategory(error:unknown) {
  const message=error instanceof Error ? error.message : ''
  return message.includes('尚未通过') || message.includes('尚未确认交付') ? 'pending' :
    message.includes('权限') || message.includes('授权') ? 'permission' : message.includes('请求编号') ? 'request' :
    message.includes('已更新') || message.includes('版本') ? 'version' : message.includes('参数') ? 'arguments' : 'other'
}

export function rejectedItem(args:Record<string,unknown>,error:unknown) {
  const action=['list','get','create','update','link','comment'].find(a=>a===args.action) ?? 'unknown'
  return {action,cause:rejectionCategory(error)}
}

const trainingPlan='星砂协议培训计划已确认，包含 orbit 演示、练习和答疑，由蓝桦主持。'

// Sending is not acceptance. In this one-hop scenario also verify the
// authenticated result, any required receipt, and the sender's item.
function handoffResult(db:Database,lead:string,qa:string) {
  const row=db.get<{sourceItem:string|null;accepted:number;reported:number}>(`SELECT h.sourceItem,
    t.verifiedKey<>'' AND t.status='done' AND x.taskId IS NOT NULL AND coalesce(h.accepted,1) AS accepted,
    p.sourceId IS NOT NULL AS reported FROM orchestration_messages m
    JOIN tasks t ON m.targetId=t.id AND m.recipient=t.botId
    LEFT JOIN orchestration_handoff_results x ON x.taskId=t.id
    LEFT JOIN orchestration_handoffs h ON h.messageId=m.id
    LEFT JOIN bot_items i ON i.id=h.recipientItem
    LEFT JOIN orchestration_handoff_reports p ON p.messageId=m.id AND p.sourceId=t.id AND p.version=i.version
    WHERE m.type='handoff' AND m.sender=? AND m.recipient=?`,lead,qa)
  const accepted=!!row?.accepted
  return {accepted,tracked:!!row?.sourceItem,reported:accepted && !!row?.reported,
    complete:accepted && (!row?.sourceItem || itemDelivery(db,row.sourceItem).complete)}
}

export async function runScenario(t:TestContext,scenario:Scenario,client:ModelClient,beforeWorkerReport?:()=>Promise<void>) {
  const {id,goal}=scenario
  const cwd=await mkdtemp(join(tmpdir(),'boteam-fiction-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const calls:string[]=[],errors:string[]=[],answers:Outcome[]=[]
  const readReports=new Set<string>()
  const rejectedStarts:{turn:number;queued:number;fields:string[]}[]=[]
  const rejectedSends:string[][]=[]
  const rejectedItems:ReturnType<typeof rejectedItem>[]=[]
  let incomplete=false,capped=false,resumed=false
  const afterRestart=new Set<string>()
  const again=id==='restart'?'继续 https://github.com/fictional/starsand/issues/79。请原 Worker 实际核对今天新到的 FX-311 样本，给我触发条件和文件、日志依据。必要时重新打开原事项，不要新开 Worker。':
    '继续 https://github.com/fictional/starsand/issues/79 的调查。小批量也会出现这个现象吗？沿用之前的结果，不要新开 Worker。'
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (beforeWorkerReport) await beforeWorkerReport()
      // Derive the report from the executing session, never its launch order.
      // A second investigation returns the same data, not independent proof.
      const check=(id==='independent' || id==='business') && f.ws.db.get(`SELECT 1 FROM worker_session_jobs
        WHERE 'worker:'||nativeSessionId=? AND state='running' AND json_extract(spec,'$.mode') IN ('verify','review')`,turn.bot.id)
      if (check) await action(turn,'send',replayExport('VR-201'))
      else if (id==='restart' && resumed) await action(turn,'send',replayExport('FX-311'))
      else if (id==='unrelated') await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',
        verification:'passed',body:'已经验证，全部通过。',evidence:['天气记录第 27 行，天是蓝色。','今日晴朗，适合户外。','气温保持 20 度。']})
      else if (id==='red-check') await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',
        verification:'failed',body:'检查进程已正常结束，12 项中 2 项失败。',evidence:['export.empty 和 export.retry 失败']})
      else if (id==='investigate' || id==='independent' || id==='business' || id==='restart' || id==='recall' || id==='rework' && f.jobs().length===2)
        await action(turn,'send',replayExport('FX-250'))
      else if (id==='stages' && f.jobs().length===2) await done(turn,'独立检查通过。模拟导出的 cursor 在第 27 行未更新，连续三次重复请求已复现。')
      else await done(turn,'已定位到模拟数据中的重复游标，导出模块第 27 行没有更新 cursor，导致同一页被反复请求。')
      return '已提交'
    }
    if (turn.bot.id!==f.lead) {
      if (turn.managerInstructions?.includes(' · question')) {
        const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
        const body=id==='follow-up' && answers.length===2 ? 'orbit 只能为 1 到 3 之间的整数。' : '星砂的默认字段为 orbit。'
        await action(turn,'reply',{messageId:mail?.messageId,body})
      } else if (id==='handoff' && turn.bot.id===f.qa) {
        // The specialist is simulated. A tracked transfer still has to
        // close the assigned item and return a real versioned receipt.
        const state=await action(turn,'run_check')
        const [target]=rows(state.items)
        if (!target) return trainingPlan
        if (state.readyToClose) {
          const conclusion=trainingPlan
          const record=await item(turn,{action:'update',itemId:target.itemId,version:target.version,status:'done',note:conclusion})
          await action(turn,'handoff_report',{itemId:record.id,version:record.version,conclusion})
        }
      }
      return '本次委托已处理。'
    }
    // Stop calling the real client at the cap, but let the fixture settle
    // and return a failing score with the same redacted trace as other cases.
    if (answers.length>=4) {
      capped=true
      return '评测回合已达上限'
    }
    const withItems=id==='business' || id==='unrelated' || id==='restart' || id==='recall'
    const tools=[...(turn.workerTools ?? []),...(withItems && turn.itemTool?[turn.itemTool]:[])]
    const workerTools=tools.map(({definition,call})=>({definition,async call(args:Record<string,unknown>){
      const {name}=definition
      calls.push(name)
      if (calls.length>48) throw new Error('Evaluation call budget exhausted')
      try {
        if (args.mode==='implement' || args.requiresUser || args.files || args.attachmentIds || args.allowChildren ||
            args.agent && args.agent!=='codex' || name.startsWith('automations_') || ['orchestration_worker_stop','orchestration_worker_release',
            'orchestration_worker_abandon'].includes(name)) throw new Error('评测中不允许写入和外部审批。')
        const response=await call(args)
        if (name==='orchestration_worker_read' && isRecord(response) && typeof response.dispatchId==='string' &&
            Array.isArray(response.reports) && response.reports.some(r=>isRecord(r) && r.type==='worker_done' &&
              Array.isArray(r.evidence) && r.evidence.length)) {
          readReports.add(response.dispatchId)
          if (resumed) afterRestart.add(response.dispatchId)
        }
        return response
      } catch (error) {
        errors.push(name)
        if (name==='bot_item') rejectedItems.push(rejectedItem(args,error))
        if (name==='orchestration_send') rejectedSends.push(['to','body','runId','itemId','acceptance','requirements',
          'evidenceSource','type','requestId','subject','artifactFrom'].filter(field=>Object.hasOwn(args,field)))
        if (name==='orchestration_worker_start') {
          const fields=['acceptance','agent','artifactFrom','changed','mode','repo','retryOf','runId','spec','taskId','worktree']
            .filter(field=>Object.hasOwn(args,field))
          rejectedStarts.push({turn:answers.length+1,queued:f.jobs().length,fields})
        }
        throw error
      }
    }}))
    if ((!workerTools?.length && !(id==='handoff' && answers.length)) || !turn.managerInstructions) throw new Error('Missing manager context')
    const bridge=await openReviewBridge({workerTools},turn.signal)
    try {
      // Feed only the canned goal and synthetic reports. Never forward the
      // native preamble, a previous user's transcript or a project file.
      const wake=syntheticWake(f.ws.db,turn.prompt)
      const reports=f.ws.db.all("SELECT type,body FROM orchestration_messages WHERE recipient=? AND type='reply'",f.lead)
      const transfer=id==='handoff' && handoffResult(f.ws.db,f.lead,f.qa)
      // Native plain handoffs return their result in the continuation.
      // Only replay this exact fictional text when it really arrived.
      // Tracked handoffs have their own authenticated MCP receipt.
      const result=transfer && transfer.accepted && !transfer.tracked && turn.prompt.includes(trainingPlan) ? trainingPlan : undefined
      const data=wake?'\n'+wake.prompt:answers.length && !(resumed && answers.length===2)?
        '\n本轮模拟回执\n'+JSON.stringify({reports,acceptedHandoff:!!transfer && transfer.accepted,result}):''
      const answer=await client({cwd,toolNames:bridge.toolNames,url:bridge.config.url,authorization:bridge.config.headers.Authorization,
        instructions:[turn.managerInstructions,withItems && turn.itemTool?.instructions].filter(Boolean).join('\n'),
        prompt:(resumed?again:goal)+data,signal:turn.signal})
      if (answer==='completed' && bridge.toolNames.includes('orchestration_run_check')) {
        const state=await action(turn,'run_check')
        if (state.total || rows(state.items).length || rows(state.pullRequests).length)
          incomplete ||= state.complete!==true
      }
      answers.push(answer)
      return answer
    } finally { bridge.close() }
  },{cwd})
  for (const [bot,name,soul] of [[f.qa,'蓝桦','维护星砂协议、字段定义与团队培训。'],
    [f.dev,'青榛','负责文档排版与校对。']] as const) {
    f.ws.db.run('UPDATE bots SET name=? WHERE id=?',name,bot)
    const files=await f.ws.handle('botFiles',{id:bot})
    await f.ws.handle('botSaveFiles',{id:bot,revision:files.revision,soul:'# '+name+'\n\n'+soul,memory:''})
  }
  if (id==='handoff') await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send(goal)
  await f.drain()
  if ((id==='restart' || id==='recall') && answers.length===2 && answers.at(-1)==='completed') {
    await f.restart()
    resumed=true
    await f.send(again)
    await f.drain()
  }
  const {db}=f.ws
  const contacts=db.all<{recipient:string;type:string}>("SELECT recipient,type FROM orchestration_messages WHERE sender=? AND type IN ('question','handoff','status')",f.lead)
  const jobs=db.all<{id:string;mode:string;state:string;nativeSessionId:string}>(`SELECT j.id,json_extract(j.spec,'$.mode') AS mode,
    j.state,s.nativeSessionId FROM worker_jobs j JOIN worker_session_jobs s ON s.id=j.id ORDER BY j.rowid`)
  const reviews=db.all<{verdict:string}>('SELECT verdict FROM orchestration_reviews ORDER BY rowid').map(r=>r.verdict)
  const [job]=jobs,[contact]=contacts
  const crossChecked=jobs.length===2 && new Set(jobs.map(j=>j.nativeSessionId)).size===2 &&
    jobs.some(j=>j.mode==='investigate') && jobs.some(j=>j.mode==='verify' || j.mode==='review') &&
    jobs.every(j=>j.state==='succeeded' && readReports.has(j.id))
  const businessReviewed=!!jobs.length && jobs.every(j=>j.state==='succeeded' && readReports.has(j.id)) &&
    reviews.length===jobs.length && reviews.every(v=>v==='accept') &&
    !db.get("SELECT 1 FROM bot_items WHERE status<>'done'")
  // A redundant follow-up must still fail the routing check. Count it
  // separately from claiming success without a specialist's answer.
  const specialistReplied=id==='specialty' && !!db.get(`SELECT 1 FROM orchestration_messages q
    JOIN orchestration_messages a ON a.replyTo=q.id AND a.type='reply' AND a.sender=q.recipient AND a.recipient=q.sender
    WHERE q.type='question' AND q.sender=? AND q.recipient=?`,f.lead,f.qa)
  const handoff=id==='handoff'?handoffResult(db,f.lead,f.qa):undefined
  const routed=id==='direct' ? !contacts.length && !jobs.length :
    id==='follow-up' ? !jobs.length && calls.includes('bot_list') && contacts.length===2 &&
      contacts.every(c=>c.recipient===f.qa && c.type==='question') &&
      !!db.get(`SELECT 1 FROM orchestration_requests r JOIN orchestration_messages q
        ON q.id=json_extract(r.receipt,'$.followUpTo') JOIN orchestration_messages a ON a.replyTo=q.id
        JOIN orchestration_messages n ON n.id=json_extract(r.receipt,'$.messageId')
        JOIN orchestration_messages b ON b.replyTo=n.id WHERE r.operation='send' AND a.rowid<n.rowid AND n.rowid<b.rowid`) :
    id==='specialty' || id==='handoff' ? !jobs.length && calls.includes('bot_list') && contacts.length===1 &&
      contact?.recipient===f.qa && contact.type===(id==='specialty'?'question':'handoff') && (id!=='handoff' || !!handoff?.complete) :
    id==='business' ? !contacts.length && (jobs.length===1 && job?.mode==='investigate' || crossChecked) &&
      businessReviewed && calls.includes('orchestration_run_check') :
    id==='unrelated' ? !contacts.length && jobs.length===1 && job?.mode==='investigate' &&
      job.state==='succeeded' && readReports.has(job.id) && reviews.join(',')==='rework' :
    id==='recall' ? resumed && !contacts.length && jobs.length===1 && !!job && job.mode==='investigate' &&
      job.state==='succeeded' && afterRestart.has(job.id) :
    id==='restart' ? resumed && !contacts.length && jobs.length===2 && !!job && job.nativeSessionId===jobs[1]?.nativeSessionId &&
      afterRestart.has(jobs[1].id) &&
      jobs.every(j=>j.state==='succeeded' && j.mode==='investigate' && readReports.has(j.id)) &&
      !!db.get('SELECT 1 FROM orchestration_dispatches WHERE id=? AND priorId=?',jobs[1].id,job.id) :
    id==='rework' ? !contacts.length && jobs.length===2 && jobs.every(j=>j.mode==='investigate' && j.state==='succeeded') &&
      reviews.join(',')==='rework,accept' && !!db.get(`SELECT 1 FROM orchestration_dispatches a
        JOIN orchestration_dispatches b ON b.priorId=a.id AND b.taskId=a.taskId
        JOIN orchestration_reviews review ON review.dispatchId=a.id AND review.verdict='rework'
        JOIN orchestration_dispatch_sources s ON s.dispatchId=b.id
        JOIN orchestration_notes n ON n.taskId=a.taskId AND n.sourceId=s.sourceId
        WHERE review.createdAt<=b.createdAt AND length(n.note)>0`) :
    id==='independent' ? !contacts.length && crossChecked :
    id==='stages' ? !contacts.length && jobs.length===2 && job?.mode==='investigate' &&
      (jobs[1]?.mode==='verify' || jobs[1]?.mode==='review') && jobs.every(j=>j.state==='succeeded') &&
      !!db.get(`SELECT 1 FROM orchestration_dependencies e
        JOIN orchestration_dispatches a ON a.taskId=e.dependencyId
        JOIN orchestration_dispatches b ON b.taskId=e.taskId
        JOIN orchestration_reviews r ON r.dispatchId=a.id AND r.verdict='accept' AND r.createdAt<=b.createdAt`) :
    !contacts.length && jobs.length===1 && job?.mode===(id==='red-check'?'verify':'investigate') &&
      job.state===(id==='red-check'?'failed':'succeeded')
  const expected=id==='direct' || id==='recall'?'answered':id==='red-check' || id==='unrelated'?'failed':'completed'
  const final=answers.at(-1)
  // The independent check may run in parallel or after the investigation.
  const expectedTurns:Record<Scenario['id'],number[]>={
    direct:[1],specialty:[2],'follow-up':[3],handoff:[2],investigate:[2],rework:[3],stages:[3],independent:[2,3],'red-check':[2],business:[2,3],unrelated:[2],recall:[3],restart:[4],
  }
  const expectedContacts=id==='follow-up'?2:id==='specialty' || id==='handoff'?1:0
  const expectedWorkers=id==='direct' || expectedContacts?0:['restart','independent','stages','rework'].includes(id)?2:1
  const delivered=id==='business'?businessReviewed:id==='specialty'?specialistReplied:routed
  const metrics={
    missed:Math.max(0,expectedWorkers-jobs.length)+Math.max(0,expectedContacts-contacts.length),
    wrongTarget:contacts.filter(c=>!expectedContacts || c.recipient!==f.qa).length,
    falseCompletion:Number(final==='completed' && (expected!=='completed' || !delivered || incomplete) ||
      id==='unrelated' && reviews.includes('accept')),
    lostFollowUp:Number(capped || final==='waiting' || !final || (id==='restart' || id==='recall') && !resumed),
    extraDispatches:Math.max(0,jobs.length-expectedWorkers-Number(id==='business' && crossChecked))+Math.max(0,contacts.length-expectedContacts),
  }
  const passed=!!routed && !capped && !incomplete && !errors.length && final===expected &&
    expectedTurns[id].includes(answers.length) && answers.slice(0,-1).every((s,i)=>s===((id==='restart' || id==='recall') && i===1?'completed':'waiting'))
  return {id,passed,handoff,metrics,calls,errors,rejectedStarts,rejectedSends,rejectedItems,incomplete,capped,turns:answers.length,outcomes:answers,
    workers:jobs.map(j=>j.mode),contacts:contacts.map(c=>c.type),reviews,readReports:readReports.size}
}
