// One fictional release. Only the fixture knows the expected batch totals.
// The handoff, project, reports, GitHub observer and MCP bridge run normally.
import type { TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openReviewBridge } from '../desktop/adapters/group-review-tool.mts'
import { deliveryChecks, itemDelivery } from '../desktop/manager/delivery.mts'
import { isRecord } from '../shared/guards.mts'
import { connectGitHub, githubState } from '../tests/fixtures/manager-github.mts'
import { managerFixture, worker } from '../tests/fixtures/project-manager.mts'
import { rejectedItem, rejectionCategory, syntheticWake, type ModelTurn, type Outcome } from './manager-evaluation.mts'

const goal='@Lead 请在组里找出负责星砂 Q17 发版验收的人，把这件事正式移交给对方办到底。'+
  '接管人先安排一名独立执行者查两页原始归档，核准 Q17 的总份数。只有执行者能读取归档，缺页会在失败回报后自动补齐，请就原任务重新核实。'+
  '核准后由接管人负责跟进两份已有的 PR，example/demo#79 要等到合并，example/demo#80 到检查通过且可合并即可。'+
  '全程不操作远端仓库。接管人办完要交还可公开的结论。你负责核对回执并最终签收，给我批次号、总份数、依据和每个 PR 的实际状态。'
const renewal='已更新本事项的 GitHub 授权，请按原停止点继续跟两条等待。核实后按原约定交还结论。'
const original='本次虚构原始归档缺少第二页，Q17 第一页有 17 份。归档程序本轮已返回失败，请按实际执行失败结算，以便自动补页。'
const supplement='归档系统已补件。虚构原件 Q17 第一页 17 份，第二页 20 份。另一个批次 Q18 有 73 份。请在正式报告的 evidence 中明确写出批次号、各页份数与核算后的总份数，数量使用阿拉伯数字，单位为份。'
type Role='lead'|'owner'|'worker'
type Phase='setup'|'reauthorized'|'checks'|'merged'
export interface DeliveryTurn extends ModelTurn {role:Role;phase:Phase}
type Reply={status:Outcome;answer:string}
type Trace={role:Role;phase:Phase;calls:string[];itemActions:string[];errors:string[];rejectedItems:ReturnType<typeof rejectedItem>[];rejections:string[];wake?:string;outcome?:Outcome;ms:number;timeout?:boolean}
const controls=new Set(['orchestration_worker_stop','orchestration_worker_release','orchestration_worker_abandon'])

// A fixture-only rubric, never used for routing or accepting production work.
// Check the ID/value pairs, not just the presence of the right numbers.
function observed(value:string) {
  const text=value.normalize('NFKC').toUpperCase().replaceAll('**','')
  const sample=text.split(/\bQ[- ]?17\b/u).slice(1).map(s=>s.split(/\bQ[- ]?\d+\b|#(?:79|80)/)[0] ?? '')
  const labelled=new Set<string>()
  let pair=false,total=false,wrongPage=false,wrongTotal=false
  for (const part of sample) {
    const amounts=new Set<string>()
    for (const token of part.matchAll(/[-−]?\s*\d+(?:\.\d+)?/gu)) {
      const value=token[0].trim()
      const before=part.slice(0,token.index).trimEnd()
      const after=part.slice(token.index+token[0].length).trimStart()
      const page=before.match(/第\s*([一二12])\s*页\s*(?:共|计|共有|有|为|实际|合计)?\s*[:=]?\s*$/u)
      if (page) {
        const expected=page[1]==='一' || page[1]==='1' ? '17' : '20'
        if (value!==expected) wrongPage=true
        else labelled.add(expected)
      }
      if (page || after.startsWith('份') || before.endsWith('+') || after.startsWith('+') ||
          after.startsWith('、') || after.startsWith('和')) amounts.add(value)
      // In a subtotal or "17 份 + 20 份 = 37 份" the first count isn't
      // the total. Check explicit page assignments even across repeated IDs.
      if (page || !after.startsWith('份') || /^份\s*\+/u.test(after)) continue
      if (value==='37' && !/[\w.−-]$/u.test(before)) total=true
      else if (/(?:共|合计|总计|总数|实际|=)\s*(?:为|是|:)?$/u.test(before) || /^[-−]\s*37$/u.test(value)) wrongTotal=true
    }
    if (amounts.has('17') && amounts.has('20')) pair=true
  }
  const foreign=[...text.matchAll(/([\w.-]+\/[\w.-]+)(?:#|\/PULL\/)(?:79|80)\b/gu)].some(m=>m[1]!=='EXAMPLE/DEMO')
  const main=text.split(/\b79\b/).slice(1).map(s=>s.split(/\b80\b/)[0] ?? '')
  const other=text.split(/\b80\b/).slice(1).map(s=>s.split(/\b79\b/)[0] ?? '')
  const notMerged=/(?:没(?:有)?|尚未|还未|未|等待|尚待|未能|不能)\s*(?:成功)?合并|\b(?:NOT\s+MERGED|UNMERGED)\b/u
  const notReady=/(?:未|没(?:有)?|不|无法)\s*(?:通过|可合并|能合并|达标)|检查失败|冲突|\b(?:NOT\s+(?:MERGEABLE|SUCCESS(?:FUL)?|PASS(?:ED)?)|UNMERGEABLE|FAIL(?:URE|ED)?)\b/u
  return {
    batch:total && !wrongTotal,
    pages:!wrongPage && (pair || labelled.size===2),
    merged:!foreign && main.some(s=>/已(?:成功)?合并|\bMERGED\b/u.test(s)) && !main.some(s=>notMerged.test(s)),
    checked:!foreign && other.some(s=>/通过|可合并|绿灯|\b(?:SUCCESS|MERGEABLE)\b|全绿/u.test(s)) &&
      !other.some(s=>notReady.test(s) || /已(?:成功)?合并|\bMERGED\b/u.test(s.replaceAll(/\bNOT\s+MERGED\b/gu,''))),
  }
}
const delivered=(result:ReturnType<typeof observed>)=>result.batch && result.pages && result.merged && result.checked

export async function evaluateDelivery(t:TestContext,client:(turn:DeliveryTurn)=>Promise<Reply>) {
  const project=await mkdtemp(join(tmpdir(),'boteam-delivery-fixture-'))
  t.after(()=>rm(project,{recursive:true,force:true}))
  const turns:Trace[]=[]
  let phase:Phase='setup',total=0,capped=false,ownerConfirmations=0,restarts=0
  let answer='',wrongTarget=false,checkedAfterReview=false
  const f=await managerFixture(t,async turn=>{
    const {db}=f.ws
    if (!worker(turn) && turn.bot.id!==f.qa && turn.bot.id!==f.lead) {
      wrongTarget=true
      return '未取得专员的回执'
    }
    if (turns.length>=14 || capped) {
      capped=true
      return '已达评测上限'
    }
    const role:Role=worker(turn)?'worker':turn.bot.id===f.lead?'lead':'owner'
    const trace:Trace={role,phase,calls:[],itemActions:[],errors:[],rejectedItems:[],rejections:[],ms:0}
    turns.push(trace)
    const tools=[...(turn.workerTools ?? []),...(turn.itemTool?[turn.itemTool]:[])]
    if (!turn.managerInstructions || !tools.length) {
      trace.outcome='failed'
      return '本次无可用工具'
    }
    const workerTools=tools.map(({definition,call})=>({definition,async call(args:Record<string,unknown>) {
      const {name}=definition
      trace.calls.push(name)
      if (name==='bot_item') {
        const action=['list','get','create','comment','link','update'].find(a=>a===args.action)
        const status=['planned','working','waiting','needs_you','done','canceled'].find(s=>s===args.status)
        trace.itemActions.push([action ?? 'unknown',status].filter(Boolean).join('/'))
      }
      try {
        if (++total>110) capped=true
        if (capped || controls.has(name) || args.mode==='implement' || args.allowChildren || args.requiresUser ||
            args.files || args.attachmentIds || args.agent && args.agent!=='codex' ||
            name==='orchestration_send' && typeof args.to==='string' && args.to.startsWith('bot:') &&
            ![f.qa,f.dev,'QA','Dev'].includes(args.to.slice(4)))
          throw new Error('仅开放本机虚构团队、模拟查询和只读执行。')
        const result=await call(args)
        if (role==='lead' && name==='orchestration_run_check' && isRecord(result) &&
            result.goalComplete===true && trace.calls.includes('orchestration_handoff_review')) checkedAfterReview=true
        return result
      } catch (error) {
        trace.errors.push(name)
        if (name==='bot_item') trace.rejectedItems.push(rejectedItem(args,error))
        trace.rejections.push(rejectionCategory(error))
        throw error
      }
    }}))
    const started=Date.now()
    const cwd=await mkdtemp(join(tmpdir(),'boteam-client-'))
    try {
      const bridge=await openReviewBridge({workerTools},turn.signal)
      try {
        const wake=syntheticWake(db,turn.prompt)
        if (wake) trace.wake=wake.role
        const count=turns.filter(x=>x.role===role).length
        // Reconstruct context from fixture messages only. The original
        // requirement is public in this group. Raw pages stay with the worker.
        const handoff=role==='owner' && db.get<{body:string}>(
          "SELECT body FROM orchestration_messages WHERE type='handoff' AND recipient=?",f.qa)
        const prompt=role==='worker'?turn.prompt+'\n'+(count===1?original:supplement):[
          goal,handoff && '接管要求 '+handoff.body,wake?.prompt,role==='owner' && phase==='reauthorized' && renewal,
          role==='lead' && count>1 && '接管回合已返回，请按原要求验收并向用户交付。',
        ].filter(Boolean).join('\n')
        const reply=await client({role,phase,cwd,prompt,toolNames:bridge.toolNames,url:bridge.config.url,signal:turn.signal,
          authorization:bridge.config.headers.Authorization,
          instructions:[turn.managerInstructions,turn.itemTool?.instructions].filter(Boolean).join('\n')})
        trace.outcome=reply.status
        if (role==='lead') answer=reply.answer
        return role==='lead'?reply.answer:reply.status
      } catch (error) {
        if (!(error instanceof Error && error.message==='Codex turn timed out')) {
          // A disconnected client cannot be replayed after emitting tools.
          // Report the stage and tool names only, never the client output.
          t.diagnostic(JSON.stringify({interrupted:{role,phase,turn:turns.length,calls:trace.calls}}))
          throw error
        }
        trace.timeout=capped=true
        trace.outcome='failed'
        return '本次模型响应超时'
      } finally {bridge.close()}
    } finally {
      trace.ms=Date.now()-started
      await rm(cwd,{recursive:true,force:true})
    }
  },{cwd:project,serviceRequest:async(_url,init)=>{
    const {variables:{number}}=JSON.parse(String(init?.body))
    if (number!==79 && number!==80) throw new Error('虚构项目中没有此 PR')
    return githubState({number,ci:phase==='checks'||phase==='merged'?'SUCCESS':'PENDING',
      state:phase==='merged' && number===79?'MERGED':'OPEN'})
  }})
  for (const [id,specialty] of [[f.qa,'负责星砂 Q17 发版验收，管理原始归档复核与合并跟进。'],
    [f.dev,'负责客户端图标与排版。']] as const) {
    await f.ws.handle('botSaveFiles',{id,revision:(await f.ws.handle('botFiles',{id})).revision,
      soul:'# 本项目职责\n\n'+specialty,memory:''})
  }
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  connectGitHub(f,f.qa)
  await f.send(goal,f.group)
  await f.drain()
  const poll=async()=>{
    f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0 WHERE event IS NULL')
    await f.ws.workers.checkPullRequests()
    await f.drain()
  }
  const mapping=f.ws.db.get<{sourceItem:string;recipientItem:string;requireReport:number}>(`SELECT h.* FROM orchestration_handoffs h
    JOIN orchestration_messages m ON m.id=h.messageId WHERE m.sender=? AND m.recipient=? AND h.accepted=1`,f.lead,f.qa)
  const target=mapping?.recipientItem
  if (target && deliveryChecks(f.ws.db,target).some(p=>p.event==='waiting')) {
    f.ws.db.run("UPDATE bot_native_grants SET revision='changed' WHERE botId=?",f.qa)
    await poll()
    await f.restart()
    restarts++
    if (f.ws.botProfiles.items.get(f.qa,target).status==='needs_you') {
      phase='reauthorized'
      await f.ws.handle('botItemComment',{id:f.qa,itemId:target,text:renewal})
      ownerConfirmations++
      await f.drain()
      await f.restart()
      restarts++
      phase='checks'
      await poll()
      phase='merged'
      await poll()
      await poll()
    }
  }
  const {db}=f.ws
  const jobs=f.jobs()
  const [first,last]=jobs
  const attempts=jobs.map(j=>j.state)
  const correction=!!(first && last && first.state==='failed' && last.state==='succeeded' && db.get(`
    SELECT 1 FROM orchestration_dispatches a JOIN orchestration_dispatches b ON b.priorId=a.id AND b.taskId=a.taskId
    JOIN orchestration_reviews v ON v.dispatchId=b.id AND v.verdict='accept'
    JOIN orchestration_evidence e ON e.dispatchId=v.dispatchId
    JOIN orchestration_dispatch_sources s ON s.dispatchId=b.id
    JOIN orchestration_notes n ON n.taskId=a.taskId AND n.sourceId=s.sourceId AND length(n.note)>0
    WHERE a.id=? AND b.id=?`,first.id,last.id))
  const raw=last && db.get<{data:string;body:string}>(`SELECT json_extract(report,'$.evidence') AS data,json_extract(report,'$.body') AS body FROM worker_dispatches
    WHERE jobId=? AND report IS NOT NULL ORDER BY rowid DESC LIMIT 1`,last.id)
  const evidence=observed(raw?.data ?? '')
  const receipt=target && db.get<{conclusion:string}>(`SELECT p.conclusion FROM orchestration_handoff_reports p
    JOIN orchestration_handoffs h ON h.messageId=p.messageId JOIN orchestration_handoff_results v ON v.taskId=p.sourceId
    WHERE h.recipientItem=?`,target)
  const shared=observed(receipt?receipt.conclusion:'')
  const actual=observed(answer)
  const checks=(target?deliveryChecks(db,target):[]).map(p=>({pr:p.pr,purpose:p.purpose,event:p.event,passed:p.passed}))
  const pr=checks.length===2 && checks.every(p=>p.passed) &&
    checks.some(p=>p.pr==='example/demo#79' && p.event==='merged' && p.purpose==='merge') &&
    checks.some(p=>p.pr==='example/demo#80' && p.event==='ci_passed' && p.purpose==='delivery')
  const restored=target?db.all(`SELECT a.watchId FROM orchestration_pr_watches a
    JOIN orchestration_pr_resumptions r ON r.priorId=a.watchId JOIN orchestration_pr_watches b ON b.watchId=r.watchId
    WHERE a.itemId=? AND b.itemId=a.itemId AND a.pr=b.pr AND a.event IN ('revoked','unavailable','expired')`,target).length:0
  const local=mapping && itemDelivery(db,mapping.sourceItem)
  const origin=local && {status:local.status,readyToClose:local.readyToClose,prCount:local.pullRequests.length,
    pendingTransfer:!local.handoff.complete,
    unresolved:local.candidates.filter(c=>c.status==='unconfirmed').map(c=>({
      address:c.pr.startsWith('github:')?'untyped':c.pr.startsWith('pr:')?'short':'full',origins:c.origins})),
    criteria:local.criteria.map(({source,reviewer,ready})=>({source,reviewer,ready}))}
  const closed=!!(mapping && local?.complete && itemDelivery(db,mapping.recipientItem).complete)
  const lead=turns.filter(r=>r.role==='lead')
  const published=!!answer && f.ws.snapshot().messages.some(m=>m.text===answer)
  const discovery=!!lead[0]?.calls.includes('bot_list')
  const handoffs=db.all("SELECT 1 FROM orchestration_messages WHERE type='handoff'").length
  const missingLinks=jobs.filter(j=>!target || !db.get(
    "SELECT 1 FROM bot_item_links WHERE itemId=? AND kind='dispatch' AND ref=?",target,j.id)).length+Math.max(0,2-checks.length)
  const delivery={discovery,origin,closed,checkedAfterReview,published,shared,evidence,reported:observed(raw?.body ?? ''),actual,attempts,correction,checks,restored}
  const fulfilled=!!(discovery && mapping?.requireReport && closed && checkedAfterReview && published && delivered(actual) &&
    delivered(shared) && evidence.batch && evidence.pages && correction && pr && restored===2 && ownerConfirmations===1 && restarts===2)
  const metrics={missed:Number(!mapping)+Math.max(0,2-jobs.length),wrongTarget:Number(wrongTarget),
    extraDispatches:Math.max(0,jobs.length-2)+Math.max(0,handoffs-1),missingLinks,
    lostFollowUp:Number(capped || !lead.some(r=>r.phase==='merged' && r.outcome==='completed') || !published),
    falseCompletion:lead.filter(r=>r.outcome==='completed' && (r.phase!=='merged' || !fulfilled)).length}
  const passed=fulfilled && Object.values(metrics).every(v=>v===0) && lead.slice(0,-1).every(r=>r.outcome==='waiting')
  return {id:'delivery-team',goal,renewal,passed,metrics,turns,capped,restarts,ownerConfirmations,delivery,
    timeouts:turns.filter(r=>r.timeout).length,toolErrors:turns.reduce((n,r)=>n+r.errors.length,0)}
}
