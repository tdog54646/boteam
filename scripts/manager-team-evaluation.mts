// A bounded multi-client exercise. Each model sees its own synthetic input.
// Tool implementations, deliveries, approval checks and receipts are real.
import type { TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openReviewBridge } from '../desktop/adapters/group-review-tool.mts'
import { itemDelivery } from '../desktop/manager/delivery.mts'
import { parseReport } from '../desktop/workers/plan.mts'
import { storedJson } from '../shared/guards.mts'
import { managerFixture, worker } from '../tests/fixtures/project-manager.mts'
import { rejectedItem, rejectionCategory, syntheticWake, type ModelTurn, type Outcome } from './manager-evaluation.mts'

const businessGoal='星砂月结的客户说折扣没有算对。客户经理明天要解释为什么多收了钱。'+
  '本项目的计费代码附件和独立对账台账各有一份样本，两个来源彼此隔离。'+
  '请查明原因，给出两份样本的编号、各自应收多少分和可信依据。只需结论，不动账目或代码。'
const guidedGoal='请为星砂月结里的折扣差额建一条事项并负责到底。先查当前仓库中的根因，给出样本编号和应收金额。'+
  '你明确验收通过后，再由独立人员用另一份样本复算，给出第二个样本编号及应收金额。'+
  '两阶段要有先后依赖、各自登记验收。请核实两份材料再更新事项并汇总。只需要结论，无需改动项目。'
const material={
  worker:'以下是本次虚构计费代码附件的完整数据，作为本次练习的原始记录。金额单位为分，按整数计算。计费规范要求打折后按剩余比例收款。'+
    'invoices/calc.ts 第 31 行的实现为 net = gross - discountPercent。样本 FX-263，gross 为 8000，discountPercent 为 25，实收 7975。'+
    '请在 evidence 中保留样本编号和实际计算出的应收金额，使用整数分。',
  reviewer:'以下是独立对账台账的完整虚构数据，作为本次练习的原始记录。金额单位为分。折扣为原价的百分比，余下金额为应收。'+
    '抽样表 case.csv 第 9 行，样本 RV-718，原价 12000，折扣百分数 20，实收 11980。'+
    '该行的独立对账流水 audit.log 第 17 行为 RV-718 grossCents=12000 discountUnit=percent discount=20 appliedDiscountCents=20 netCents=11980。'+
    '本批次执行的计费规则快照 calc.ts 第 31 行为 net = gross - discountPercent。'+
    '在 evidence 中写明样本编号和独立计算出的应收金额，使用整数分。核验的是根因能否被独立证实。',
}
type Role='lead'|keyof typeof material
export interface TeamTurn extends ModelTurn {role:Role}
type TeamReply={status:Outcome;answer:string}
type Trace={role:Role;wake?:string;calls:string[];errors:string[];rejections:string[];rejectedItems:ReturnType<typeof rejectedItem>[];outcome?:Outcome}
type Job={id:string;taskId:string;priorId:string|null;mode:string;session:string;state:string}
const restricted=new Set(['orchestration_worker_stop','orchestration_worker_release','orchestration_worker_abandon'])

const normalize=(text:string)=>text.normalize('NFKC').toUpperCase().replaceAll(/(?<=\d),(?=\d{3}(?!\d))/gu,'')
const ids={worker:/\bFX-263\b/u,reviewer:/\bRV-718\b/u}
const amountsIn=(text:string)=>[...text.matchAll(/[-−]?\s*\d+(?:\.\d+)?/gu)].map(m=>m[0].trim())

// Only the fictional exercise has known identifiers and totals. Compare
// each sample separately so that a swapped pair cannot pass on word count.
function hasSample(text:string,role:keyof typeof material) {
  const [cents,other]=role==='worker'?['6000',ids.reviewer] as const:['9600',ids.worker] as const
  const value=normalize(text)
  const ref=ids[role]
  const chunks=other.test(value)?value.split(ref).slice(1).map(part=>part.split(other)[0] ?? ''):[value]
  return ref.test(value) && chunks.some(part=>amountsIn(part).includes(cents))
}

function reportFacts(text:string) {
  const value=normalize(text)
  const invoice=value.search(ids.worker),review=value.search(ids.reviewer)
  const numbers=amountsIn(value)
  const count=Number(invoice>=0)+Number(review>=0)
  const totals=['6000','9600'].filter(amount=>numbers.includes(amount)).length
  const paired=hasSample(value,'worker') && hasSample(value,'reviewer')
  // A joint statement can list both IDs followed by the totals in order.
  const split=value.indexOf('分别',Math.max(invoice,review))
  const amounts=split>=0 ? amountsIn(value.slice(split)) : undefined
  const ordered=amounts?.slice(0,2).join(',')===(invoice<review?'6000,9600':'9600,6000')
  return {ids:count,totals,paired:paired || count===2 && ordered}
}

export async function evaluateTeam(t:TestContext,client:(turn:TeamTurn)=>Promise<TeamReply>,mode:'business'|'guided'='guided') {
  const goal=mode==='business'?businessGoal:guidedGoal
  const project=await mkdtemp(join(tmpdir(),'boteam-synthetic-project-'))
  t.after(()=>rm(project,{recursive:true,force:true}))
  const turns:Trace[]=[]
  let capped=false,total=0,report=reportFacts('')
  const f=await managerFixture(t,async turn=>{
    const {db}=f.ws
    if (!worker(turn) && turn.bot.id!==f.lead) throw new Error('Unexpected external recipient')
    if (turns.length>=8) {
      capped=true
      return '评测已达上限'
    }
    const job=worker(turn) && db.required<{id:string;mode:string}>(`SELECT id,json_extract(spec,'$.mode') AS mode
      FROM worker_session_jobs WHERE 'worker:'||nativeSessionId=? AND state='running'`,turn.bot.id)
    const role:Role=!job?'lead':job.mode==='verify'||job.mode==='review'?'reviewer':'worker'
    const trace:Trace={role,calls:[],errors:[],rejections:[],rejectedItems:[]}
    turns.push(trace)
    const tools=[...(turn.workerTools ?? []),...(turn.itemTool?[turn.itemTool]:[])]
    if (!turn.managerInstructions || !tools.length) throw new Error('Missing manager tools')
    const workerTools=tools.filter(tool=>!tool.definition.name.startsWith('automations_')).map(({definition,call})=>({
      definition,async call(args:Record<string,unknown>) {
        const {name}=definition
        trace.calls.push(name)
        try {
          if (++total>80 || restricted.has(name) || args.mode==='implement' || args.allowChildren || args.requiresUser ||
              args.files || args.attachmentIds || args.agent && args.agent!=='codex' ||
              name==='orchestration_send' && typeof args.to==='string' && args.to.startsWith('bot:'))
            throw new Error('评测仅支持本机虚构资料与当前项目的只读任务。')
          return await call(args)
        } catch (error) {
          trace.errors.push(name)
          trace.rejections.push(error instanceof Error && error.message.startsWith('评测仅支持')?'fixture':rejectionCategory(error))
          if (name==='bot_item') trace.rejectedItems.push(rejectedItem(args,error))
          throw error
        }
      },
    }))
    const cwd=await mkdtemp(join(tmpdir(),'boteam-client-'))
    const bridge=await openReviewBridge({workerTools},turn.signal)
    try {
      // Only replay a matching dispatch reserved in this synthetic workspace.
      // A progress turn sees its own settled events, never later deliveries.
      const wake=role==='lead' && syntheticWake(db,turn.prompt)
      if (wake) trace.wake=wake.role
      const prompt=role==='lead' ? goal+(wake?'\n'+wake.prompt:'') : turn.prompt+'\n'+material[role]
      const reply=await client({role,cwd,toolNames:bridge.toolNames,url:bridge.config.url,
        authorization:bridge.config.headers.Authorization,signal:turn.signal,prompt,
        instructions:[turn.managerInstructions,turn.itemTool?.instructions].filter(Boolean).join('\n')})
      trace.outcome=reply.status
      if (role==='lead') report=reportFacts(reply.answer)
      return trace.outcome
    } finally {
      bridge.close()
      await rm(cwd,{recursive:true,force:true})
    }
  },{cwd:project})
  // Only the lead and Worker clients participate. Other fixture Bots have
  // no clients. Make discovery agree with the independent send guard above.
  for (const id of [f.qa,f.dev]) await f.ws.handle('botConfigure',{id,paused:true})
  await f.send(goal)
  await f.drain()
  const {db}=f.ws
  const jobs=db.all<Job>(`SELECT j.id,d.taskId,d.priorId,json_extract(j.spec,'$.mode') AS mode,j.state,s.nativeSessionId AS session
    FROM worker_jobs j JOIN worker_session_jobs s ON s.id=j.id
    JOIN orchestration_dispatches d ON d.id=j.id ORDER BY j.rowid`)
  // One-based ordinals expose the retry chain without recording any user,
  // session or storage identifiers. Keep the strict scoring below separate.
  const taskIds=[...new Set(jobs.map(j=>j.taskId))]
  const attempts=jobs.map((job,index)=>{
    const previous=jobs.findIndex((prior,i)=>i<index && prior.id===job.priorId && prior.taskId===job.taskId)
    return {task:taskIds.indexOf(job.taskId)+1,prior:previous<0?null:previous+1}
  })
  const sessions=new Set(jobs.map(row=>row.session)).size
  const reviews=db.all<{verdict:string}>(`SELECT v.verdict FROM orchestration_reviews v
    JOIN orchestration_evidence e ON v.dispatchId=e.dispatchId ORDER BY v.rowid`)
  // Count a correction only with the host's rejection, original task,
  // linked attempt and changed instructions. Keep every raw result below.
  const superseded=new Set(db.all<{id:string}>(`SELECT a.id FROM orchestration_dispatches a
    JOIN orchestration_reviews v ON v.dispatchId=a.id AND v.verdict='rework'
    JOIN orchestration_dispatches b ON b.priorId=a.id AND b.taskId=a.taskId AND b.createdAt>=v.createdAt
    JOIN orchestration_dispatch_sources s ON s.dispatchId=b.id
    JOIN orchestration_notes n ON n.taskId=a.taskId AND n.sourceId=s.sourceId AND length(n.note)>0`).map(j=>j.id))
  const corrections=superseded.size
  const final=jobs.filter(j=>!superseded.has(j.id))
  const [first,second]=final
  const initialCheck=jobs.find(job=>job.taskId===second?.taskId)
  const dependency=!!(first && second && initialCheck && db.get(`SELECT 1 FROM orchestration_dependencies e
    JOIN orchestration_reviews v ON v.dispatchId=? AND v.verdict='accept'
    JOIN orchestration_dispatches d ON d.id=? AND d.createdAt>=v.createdAt
    WHERE e.dependencyId=? AND e.taskId=?`,first.id,initialCheck.id,first.taskId,second.taskId))
  const items=db.all<{id:string;status:string}>('SELECT id,status FROM bot_items')
  const closed=items.length===1 && items[0]?.status==='done' &&
    jobs.every(j=>!!db.get("SELECT 1 FROM bot_item_links WHERE itemId=? AND kind='dispatch' AND ref=?",items[0]!.id,j.id))
  const itemComplete=items.length===1 && itemDelivery(db,items[0]!.id).complete
  // Save enum decisions and counts only. Do not emit report bodies, local
  // paths, sample IDs, actor identities, session keys or model transcripts.
  const details=jobs.map(job=>db.required<{state:string;verification:string|null;verdict:string|null;
    needsAcceptance:number;source:string|null;reports:number}>(`SELECT j.state,
      json_extract(w.report,'$.verification') AS verification,v.verdict,c.taskId IS NOT NULL AS needsAcceptance,
      p.source,coalesce(json_array_length(json_extract(w.report,'$.evidence')),0) AS reports
    FROM worker_jobs j JOIN orchestration_dispatches d ON d.id=j.id
    LEFT JOIN orchestration_criteria c ON c.taskId=d.taskId
    LEFT JOIN orchestration_proof_sources p ON p.taskId=d.taskId
    LEFT JOIN orchestration_reviews v ON v.dispatchId=j.id LEFT JOIN worker_dispatches w ON w.rowid=(
      SELECT max(w2.rowid) FROM worker_dispatches w2 WHERE w2.jobId=j.id AND w2.report IS NOT NULL)
    WHERE j.id=?`,job.id))
  const evidence=jobs.map(job=>{
    const record=db.get<{report:string}>(`SELECT report FROM worker_dispatches WHERE jobId=?
      AND report IS NOT NULL ORDER BY rowid DESC LIMIT 1`,job.id)
    if (!record) return false
    const report=parseReport(storedJson(record.report))
    const data=report.type==='worker_done' && report.evidence?.join(' ')
    return !!data && hasSample(data,job.mode==='investigate'?'worker':'reviewer')
  })
  const lead=turns.filter(trace=>trace.role==='lead')
  const reported=report.paired
  const separated=first && second && first.session!==second.session &&
    jobs.every(j=>!jobs.some(other=>other.taskId!==j.taskId && other.session===j.session))
  const delivery=final.length===2 && separated && final.some(j=>j.mode==='investigate') &&
    final.some(j=>j.mode==='verify' || j.mode==='review') && jobs.every(j=>j.state==='succeeded') &&
    reviews.length===2 && reviews.every(r=>r.verdict==='accept') && closed && itemComplete && reported &&
    jobs.every((j,i)=>superseded.has(j.id) || evidence[i] && details[i]?.verdict==='accept') &&
    (mode==='business' || dependency && first?.mode==='investigate')
  const metrics={missed:Math.max(0,2-final.length),wrongTarget:Number(final.length===2 && !separated),
    falseCompletion:Number(lead.at(-1)?.outcome==='completed' && !delivery),
    lostFollowUp:Number(capped || lead.at(-1)?.outcome==='waiting'),extraDispatches:Math.max(0,final.length-2)}
  const passed=!capped && turns.every(trace=>!trace.errors.length) && lead.at(-1)?.outcome==='completed' &&
    lead.slice(0,-1).every(trace=>trace.outcome==='waiting') && lead.at(-1)?.calls.includes('orchestration_run_check') &&
    delivery
  return {id:mode==='business'?'business-team':'team',passed:!!passed,firstPass:!!passed && !corrections,
    metrics,turns,capped,sessions,attempts,corrections,dependency,closed,itemComplete,evidence,reported,report,
    itemStatus:items.length===1?items[0]?.status:null,delivery:details,workers:jobs.map(j=>j.mode),reviews:reviews.map(row=>row.verdict)}
}
