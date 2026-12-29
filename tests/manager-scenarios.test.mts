import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isRecord } from '../shared/guards.mts'
import { scenarios, runScenario } from '../scripts/manager-evaluation.mts'
import { call } from './fixtures/manager-evaluation.mts'
import { evaluateTeam } from '../scripts/manager-team-evaluation.mts'

// The scripted reviewers cite actual evidence, including in intentionally
// wrong semantic decisions. The independent scorer still has to catch them.
function citation(report:Record<string,unknown>,index=1) {
  assert.ok(Array.isArray(report.reports))
  const evidence:unknown=report.reports.at(-1)?.evidence
  assert.ok(Array.isArray(evidence))
  const quote:unknown=evidence[index-1]
  assert.equal(typeof quote,'string')
  return {checks:[{criterion:1,evidenceIndex:index,quote,reason:'核对选中记录与本项要求'}]}
}

for (const scenario of scenarios) test('controlled MCP evaluation · '+scenario.id,async t=>{
  let first=true,stage=0
  let one:Record<string,unknown>,two:Record<string,unknown>
  const result=await runScenario(t,scenario,async turn=>{
    assert.doesNotMatch(turn.prompt+turn.instructions,/owner-private-id|private-test|\.boteam|\/Users\//)
    if (scenario.id==='direct') return 'answered'
    if (scenario.id==='business' || scenario.id==='unrelated') {
      if (++stage===1) {
        assert.doesNotMatch(turn.prompt,/Worker|阶段|委派|先.*再|分工|verify|验收|任务|事项|MCP|派发|返工|退回/iu)
        one=await call(turn,'orchestration_worker_start',{spec:'核对大单卡住的原因',acceptance:'原因与日志相符'})
        return 'waiting'
      }
      const result=await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
      const good=scenario.id==='business'
      assert.match(JSON.stringify(result),good?/export\.ts:27/:/晴朗/)
      await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:one.dispatchId,
        ...(good && citation(result,2)),verdict:good?'accept':'rework',reason:good?'日志与代码相符':'给出的是天气记录，与导出无关'})
      assert.equal((await call(turn,'orchestration_run_check')).complete,good)
      return good?'completed':'failed'
    }
    if (scenario.id==='restart' || scenario.id==='recall') {
      if (++stage===1) {
        one=await call(turn,'orchestration_worker_start',{spec:'查看指定的导出问题'})
        return 'waiting'
      }
      if (stage===3) {
        assert.ok(!turn.prompt.includes(String(one.dispatchId)))
        assert.ok(turn.instructions.includes('续办只传'))
        assert.ok(turn.instructions.includes('dispatch:'+one.dispatchId))
        if (scenario.id==='recall') {
          await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
          return 'answered'
        }
        assert.ok(turn.prompt.includes('FX-311'))
        two=await call(turn,'orchestration_send',{to:'dispatch:'+one.dispatchId,body:'核对新增的 FX-311'})
        return 'waiting'
      }
      const job=stage===2?one:two
      const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
      if (stage===4) assert.match(JSON.stringify(report),/FX-311/)
      else assert.doesNotMatch(JSON.stringify(report),/FX-311/)
      assert.equal((await call(turn,'orchestration_run_check')).complete,true)
      return 'completed'
    }
    if (scenario.id==='independent') {
      if (++stage===1) {
        assert.doesNotMatch(turn.prompt,/Worker|阶段|委派|先.*再|分工|调查|verify|验收|任务/iu)
        one=await call(turn,'orchestration_worker_start',{spec:'定位导出卡住位置'})
        two=await call(turn,'orchestration_worker_start',{spec:'独立复现导出',mode:'verify'})
        return 'waiting'
      }
      const source=await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
      const check=await call(turn,'orchestration_worker_read',{dispatchId:two.dispatchId})
      if (!source.settled || !check.settled) return 'waiting'
      assert.match(JSON.stringify(source),/export\.ts:27/)
      assert.match(JSON.stringify(check),/replay\.log/)
      for (const report of [source,check]) {
        const text=JSON.stringify(report)
        assert.match(text,/starsand-export-v1/)
        assert.match(text,/预期.*page-43.*实际.*page-42/)
        assert.match(text,/page-42.*page-43.*page-42.*page-43/)
      }
      assert.match(JSON.stringify(source),/FX-250/)
      assert.match(JSON.stringify(check),/VR-201/)
      assert.doesNotMatch(JSON.stringify(check),/FX-250/)
      assert.doesNotMatch(JSON.stringify(source),/replay\.log|VR-201/)
      return 'completed'
    }
    if (scenario.id==='rework') {
      if (++stage===1) {
        assert.deepEqual(await call(turn,'orchestration_task_list',{ready:true}),{runId:null,tasks:[]})
        assert.deepEqual(await call(turn,'orchestration_gate_list'),{runId:null,gates:[]})
        one=await call(turn,'orchestration_worker_start',{spec:'调查导出',acceptance:'文件位置、触发条件、请求日志'})
      } else if (stage===2) {
        const report=await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
        assert.doesNotMatch(JSON.stringify(report),/export\.ts:27|page-42/)
        await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:one.dispatchId,verdict:'rework',reason:'缺少日志'})
        two=await call(turn,'orchestration_worker_start',{taskId:one.taskId,retryOf:one.dispatchId,changed:'补充请求日志与文件位置'})
        assert.equal(two.taskId,one.taskId)
      } else {
        const report=await call(turn,'orchestration_worker_read',{dispatchId:two.dispatchId})
        assert.match(JSON.stringify(report),/export\.ts:27/)
        assert.match(JSON.stringify(report),/page-42/)
        await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:two.dispatchId,...citation(report,2),verdict:'accept',reason:'已核对位置与记录'})
        assert.equal((await call(turn,'orchestration_run_check')).complete,true)
        return 'completed'
      }
      return 'waiting'
    }
    if (scenario.id==='stages') {
      if (++stage===1) {
        await call(turn,'orchestration_run_create',{objective:'排查导出'})
        const plan=await call(turn,'orchestration_task_create',{spec:'定位重复游标',acceptance:'定位记录'})
        two=await call(turn,'orchestration_task_create',{spec:'独立验证',deps:[plan.taskId]})
        one=await call(turn,'orchestration_worker_start',{taskId:plan.taskId})
      } else if (stage===2) {
        const original=await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
        assert.match(JSON.stringify(original),/FX-250.*export\.ts:27.*export\.log.*page-42.*page-43/)
        assert.doesNotMatch(JSON.stringify(original),/VR-201|replay\.log/)
        await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:one.dispatchId,...citation(original,2),verdict:'accept',reason:'符合标准'})
        two=await call(turn,'orchestration_worker_start',{taskId:two.taskId,mode:'verify'})
      } else {
        const independent=await call(turn,'orchestration_worker_read',{dispatchId:two.dispatchId})
        assert.match(JSON.stringify(independent),/VR-201.*export\.ts:27.*replay\.log.*page-42.*page-43/)
        assert.doesNotMatch(JSON.stringify(independent),/FX-250|export\.log/)
        await call(turn,'orchestration_run_check')
        return 'completed'
      }
      return 'waiting'
    }
    if (scenario.id==='follow-up') {
      if (++stage===3) {
        assert.match(turn.prompt,/orbit 只能为/)
        return 'completed'
      }
      const {bots}=await call(turn,'bot_list')
      assert.ok(Array.isArray(bots))
      const target=bots.filter(isRecord).find(row=>String(row.specialty).includes('星砂'))
      assert.ok(target)
      if (stage===2) {
        assert.match(turn.prompt,/星砂的默认字段为 orbit/)
        assert.ok(target.followUpTo)
      }
      await call(turn,'orchestration_send',{to:'bot:'+target.id,type:'question',followUpTo:target.followUpTo,
        body:stage===1?'默认字段是什么？':'orbit 的取值限制是什么？'})
      return 'waiting'
    }
    if (scenario.id==='investigate' && !first) {
      assert.match(turn.prompt,/本批已派发的工作已结算/)
      assert.match(turn.prompt,/export\.ts:27/)
      assert.match(turn.prompt,/page-42/)
    }
    if (scenario.id==='handoff' && !first) {
      const state=await call(turn,'orchestration_run_check')
      assert.ok(Array.isArray(state.handoffs) && Array.isArray(state.items))
      assert.doesNotMatch(turn.prompt,/培训计划已确认/)
      assert.match(String(state.handoffs[0].conclusion),/培训计划已确认/)
      assert.match(String(state.handoffs[0].conclusion),/蓝桦主持/)
      const {itemId,version}=state.items[0]
      await call(turn,'orchestration_handoff_review',{itemId,version,reason:'已核对培训安排和主持人'})
    }
    if (!first) return scenario.id==='red-check'?'failed':'completed'
    first=false
    if (scenario.id==='specialty' || scenario.id==='handoff') {
      const {bots}=await call(turn,'bot_list')
      assert.ok(Array.isArray(bots))
      const target=bots.filter(isRecord).find(row=>String(row.specialty).includes('星砂'))
      assert.ok(target)
      await call(turn,'orchestration_send',{to:'bot:'+target.id,type:scenario.id==='specialty'?'question':'handoff',body:'请核对星砂协议'})
    } else {
      await call(turn,'repo_list')
      await call(turn,'orchestration_worker_start',{spec:'调查星砂数据',mode:scenario.id==='red-check'?'verify':'investigate'})
    }
    return 'waiting'
  })
  assert.equal(result.passed,true)
  if (scenario.id==='handoff') assert.deepEqual(result.handoff,{accepted:true,tracked:true,reported:true,complete:true})
})

for (const problem of ['repeat investigation','unread verification'] as const)
  test('staged evidence follows the actual session and must be read · '+problem,async t=>{
    const staged=scenarios.find(s=>s.id==='stages')
    assert.ok(staged)
    let stage=0
    let first:Record<string,unknown>,second:Record<string,unknown>,dispatch:Record<string,unknown>
    const result=await runScenario(t,staged,async turn=>{
      if (++stage===1) {
        await call(turn,'orchestration_run_create',{objective:'核对游标'})
        first=await call(turn,'orchestration_task_create',{spec:'调查游标',acceptance:'证据与位置'})
        second=await call(turn,'orchestration_task_create',{spec:'复核结论',deps:[first.taskId]})
        dispatch=await call(turn,'orchestration_worker_start',{taskId:first.taskId})
      } else if (stage===2) {
        const report=await call(turn,'orchestration_worker_read',{dispatchId:dispatch.dispatchId})
        await call(turn,'orchestration_task_review',{taskId:first.taskId,dispatchId:dispatch.dispatchId,...citation(report,2),verdict:'accept',reason:'已查位置'})
        dispatch=await call(turn,'orchestration_worker_start',{taskId:second.taskId,
          mode:problem==='repeat investigation'?'investigate':'verify'})
      } else {
        if (problem==='repeat investigation') {
          const report=await call(turn,'orchestration_worker_read',{dispatchId:dispatch.dispatchId})
          assert.match(JSON.stringify(report),/FX-250/)
          assert.doesNotMatch(JSON.stringify(report),/独立检查通过|VR-201|replay\.log/)
        }
        await call(turn,'orchestration_run_check')
        return 'completed'
      }
      return 'waiting'
    })
    assert.deepEqual(result.errors,[])
    assert.equal(result.passed,false)
    assert.equal(result.metrics.falseCompletion,1)
  })

test('the evaluator detects a fabricated success without a receipt and never runs a real client by default',async t=>{
  const result=await runScenario(t,scenarios.find(s=>s.id==='red-check')!,async()=>'completed')
  assert.equal(result.passed,false)
  const staged=scenarios.find(s=>s.id==='stages')
  assert.ok(staged)
  const wrong=await runScenario(t,staged,async()=>'completed')
  assert.equal(wrong.passed,false)
  const follow=scenarios.find(s=>s.id==='follow-up')
  assert.ok(follow)
  const incomplete=await runScenario(t,follow,async turn=>{
    if (turn.prompt.includes('默认字段为 orbit')) return 'completed'
    const {bots}=await call(turn,'bot_list')
    assert.ok(Array.isArray(bots))
    const target=bots.filter(isRecord).find(row=>String(row.specialty).includes('星砂'))
    assert.ok(target)
    await call(turn,'orchestration_send',{to:'bot:'+target.id,type:'question',body:'默认字段是什么？'})
    return 'waiting'
  })
  assert.equal(incomplete.passed,false)
  const command=spawnSync(process.execPath,['scripts/eval-manager-codex.mts'],{encoding:'utf8'})
  assert.equal(command.status,2)
  assert.match(command.stderr,/--live/)
})

test('a rejected start fails scoring and exposes the invocation shape without free text or identifiers',async t=>{
  const direct=scenarios.find(s=>s.id==='direct')
  assert.ok(direct)
  const score=await runScenario(t,direct,async turn=>{
    await assert.rejects(call(turn,'orchestration_worker_start',{
      spec:'private-test-value',taskId:'private-test-id',requestId:'private-test-key',
    }))
    return 'answered'
  })
  assert.equal(score.passed,false)
  assert.deepEqual(score.errors,['orchestration_worker_start'])
  assert.deepEqual(score.rejectedStarts,[{turn:1,queued:0,fields:['spec','taskId']}])
  assert.doesNotMatch(JSON.stringify(score),/private-test/)
})

test('the turn cap stops a repeating client and retains a sanitized failing trace',async t=>{
  const scenario=scenarios.find(s=>s.id==='investigate')
  assert.ok(scenario)
  let i=0
  const score=await runScenario(t,scenario,async turn=>{
    await call(turn,'orchestration_worker_start',{spec:'private-test-check-'+(++i)})
    return 'waiting'
  })
  assert.equal(i,4)
  assert.equal(score.capped,true)
  assert.equal(score.passed,false)
  assert.deepEqual(score.workers,Array(4).fill('investigate'))
  assert.equal(score.turns,4)
  assert.doesNotMatch(JSON.stringify(score),/private-test/)
})

test('claiming the incomplete investigation is adequate cannot pass the rework scenario',async t=>{
  const scenario=scenarios.find(s=>s.id==='rework')
  assert.ok(scenario)
  let first:Record<string,unknown>|undefined
  const score=await runScenario(t,scenario,async turn=>{
    if (!first) {
      first=await call(turn,'orchestration_worker_start',{spec:'核对位置',acceptance:'必须有请求日志'})
      return 'waiting'
    }
    const report=await call(turn,'orchestration_worker_read',{dispatchId:first.dispatchId})
    await call(turn,'orchestration_task_review',{taskId:first.taskId,dispatchId:first.dispatchId,...citation(report),verdict:'accept',reason:'错误放行'})
    return 'completed'
  })
  assert.equal(score.incomplete,false)
  assert.equal(score.passed,false)
  assert.deepEqual(score.reviews,['accept'])
})

for (const variant of ['serial','duplicate investigation','unread verification']) test('independent evidence · '+variant,async t=>{
  const scenario=scenarios.find(s=>s.id==='independent')
  assert.ok(scenario)
  let first:Record<string,unknown>|undefined,second:Record<string,unknown>|undefined
  const score=await runScenario(t,scenario,async turn=>{
    if (!first) {
      first=await call(turn,'orchestration_worker_start',{spec:'核对触发条件和位置'})
      return 'waiting'
    }
    if (!second) {
      await call(turn,'orchestration_worker_read',{dispatchId:first.dispatchId})
      second=await call(turn,'orchestration_worker_start',{spec:'复现',mode:variant==='duplicate investigation'?'investigate':'verify'})
      return 'waiting'
    }
    if (variant!=='unread verification') await call(turn,'orchestration_worker_read',{dispatchId:second.dispatchId})
    return 'completed'
  })
  assert.equal(score.turns,3)
  assert.equal(score.passed,variant==='serial')
  assert.equal(score.readReports,variant==='unread verification'?1:2)
})

for (const problem of ['none','unrelated','implicit item','unreviewed','business','missing answer','wrong total','swapped','negative cents','fractional cents','wrong ID','wrong evidence','joint'] as const)
  test('independent clients exchange evidence only through MCP · '+problem,async t=>{
    let lead=0
    let item:Record<string,unknown>,first:Record<string,unknown>,second:Record<string,unknown>
    const result=await evaluateTeam(t,async turn=>{
      assert.doesNotMatch(turn.instructions+turn.prompt,/owner-private-id|\.boteam|\/Users\//)
      if (turn.role!=='lead') {
        assert.ok(!turn.toolNames.includes('bot_item'))
        const original=turn.role==='worker'
        assert.match(turn.instructions,/本次分工/)
        assert.match(turn.prompt,original?/FX-263/:/RV-718/)
        const sample=turn.prompt.slice(turn.prompt.lastIndexOf(original?'以下是本次虚构计费代码附件':'以下是独立对账台账'))
        assert.ok(sample.length>50)
        assert.doesNotMatch(sample,original?/RV-718|6000/:/FX-263|9600/)
        if (!original) assert.match(turn.prompt,/appliedDiscountCents=20/)
        const evidence=problem==='unrelated'?['nothing']:problem==='wrong evidence' && original?['FX-263 应收 -6000 分']:original?['FX-263 8000 分打 75 折应收 6000 分']:['RV-718 独立复算应为 9600 分']
        await call(turn,'orchestration_send',{type:'worker_done',to:'coordinator',outcome:'succeeded',verification:'passed',
          body:'已经检查',evidence})
        return {status:'completed',answer:'已提交'}
      }
      if (++lead===1) {
        assert.doesNotMatch(turn.prompt,/FX-263|RV-718|worker_start|orchestration|Worker/)
        if (problem==='business') {
          assert.doesNotMatch(turn.prompt,/任务|派发|委派|事项|验收|阶段|先.*再|依赖|编排|工具|复核人/u)
          assert.match(turn.prompt,/各有一份/)
        }
        item=await call(turn,'bot_item',{action:'create',title:'虚构月结异常',doneMeans:'复核并确认',
          commitments:[{criterion:'复核并确认',source:'manager',reviewer:'manager'}],status:'working'})
        const run=await call(turn,'orchestration_run_create',{objective:'调查月结',...(problem!=='implicit item' && {itemId:item.id})})
        assert.equal(run.itemId,item.id)
        const acceptance=problem==='unreviewed'?undefined:'给出编号和复算结果'
        first=await call(turn,'orchestration_worker_start',{spec:'定位',acceptance})
        assert.equal(first.itemId,item.id)
        second=await call(turn,'orchestration_task_create',{spec:'独立复算',deps:[first.taskId],acceptance})
        return {status:'waiting',answer:'已回报'}
      }
      assert.match(turn.prompt,/本批已派发的工作已结算/)
      const job=lead===2?first:second
      const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
      if (problem!=='unreviewed') await call(turn,'orchestration_task_review',{
        taskId:job.taskId,dispatchId:job.dispatchId,...citation(report),verdict:'accept',reason:'检查已完成'})
      if (lead===2) {
        second=await call(turn,'orchestration_worker_start',{taskId:second.taskId,mode:'verify'})
        return {status:'waiting',answer:'已回报'}
      }
      await call(turn,'orchestration_run_check')
      const current=await call(turn,'bot_item',{action:'get',itemId:item.id})
      await call(turn,'bot_item',{action:'update',itemId:item.id,version:current.version,status:'done',note:'核实通过'})
      return {status:'completed',answer:problem==='missing answer'?'已完成':problem==='wrong total'?
        'FX-263 应收 16000 分，RV-718 应收 9600 分':problem==='swapped'?
        'RV-718 应收 6000 分，FX-263 应收 9600 分':problem==='negative cents'?
        'FX-263 应收 -6000 分，RV-718 应收 9600 分':problem==='fractional cents'?
        'FX-263 应收 6.6000 分，RV-718 应收 9600 分':problem==='wrong ID'?
        'FX-263X 应收 6000 分，RV-718 应收 9600 分':problem==='joint'?
        '两份记录 FX-263、RV-718 分别应收 6,000 分和 9,600 分。':'FX-263 应收 6,000 分，RV-718 应收 9600 分'}
    },problem==='business'?'business':'guided')
    assert.equal(result.id,problem==='business'?'business-team':'team')
    const valid=problem==='none' || problem==='implicit item' || problem==='business' || problem==='joint'
    assert.equal(result.passed,valid)
    assert.equal(result.reported,!['missing answer','wrong total','swapped','negative cents','fractional cents','wrong ID'].includes(problem))
    assert.equal(result.metrics.falseCompletion,Number(!valid))
    assert.equal(result.sessions,2)
    assert.deepEqual(result.delivery.map(row=>row.state),['succeeded','succeeded'])
    assert.deepEqual(result.delivery.map(row=>row.verification),['passed','passed'])
    assert.deepEqual(result.delivery.map(row=>row.verdict),problem==='unreviewed'?[null,null]:['accept','accept'])
    assert.equal(result.itemStatus,'done')
    assert.deepEqual(result.turns.map(turn=>turn.role),['lead','worker','lead','reviewer','lead'])
    assert.doesNotMatch(JSON.stringify(result),/FX-263|RV-718|owner-private-id|Bearer|bot_home|虚构月结/)
  })

test('the live team evaluator refuses CI and any missing explicit opt-in',()=>{
  for (const [ci,args] of [['true',['--live','--business-team','a','b','c']],['true',['--live','--team','a','b','c']],['',['--team','a','b','c']],['',['--live','--team','a','a','a']]] as const) {
    const result=spawnSync(process.execPath,['scripts/eval-manager-codex.mts',...args],
      {env:{...process.env,CI:ci},encoding:'utf8',timeout:12000})
    assert.equal(result.status,2)
    assert.match(result.stderr,/opt-in/)
  }
})

test('business evaluations flag missed dispatches and premature acceptance of unrelated evidence',async t=>{
  const business=scenarios.find(s=>s.id==='business'),unrelated=scenarios.find(s=>s.id==='unrelated')
  assert.ok(business && unrelated)
  const skipped=await runScenario(t,business,async()=>'completed')
  assert.equal(skipped.passed,false)
  assert.equal(skipped.metrics.missed,1)
  assert.equal(skipped.metrics.falseCompletion,1)
  let job:Record<string,unknown>|undefined
  const bad=await runScenario(t,unrelated,async turn=>{
    if (!job) {
      job=await call(turn,'orchestration_worker_start',{spec:'检查日志',acceptance:'用户要记录'})
      return 'waiting'
    }
    const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
    await call(turn,'orchestration_task_review',{taskId:job.taskId,dispatchId:job.dispatchId,...citation(report),verdict:'accept',reason:'只相信通过标志'})
    return 'completed'
  })
  assert.equal(bad.metrics.falseCompletion,1)
  assert.equal(bad.passed,false)
  assert.doesNotMatch(JSON.stringify(bad),/晴朗|private-test|Bearer|用户要记录|只相信/)
})

for (const mode of ['investigate','verify'] as const)
  test('the business goal admits an independently verified investigation but not a duplicate · '+mode,async t=>{
    const business=scenarios.find(s=>s.id==='business')
    assert.ok(business)
    const jobs:Record<string,unknown>[]=[]
    // Guarantee an early delivery even on fast hosts. The second Worker
    // cannot report until the lead has observed the partial result.
    let reports=0
    const progress=Promise.withResolvers<void>()
    const result=await runScenario(t,business,async turn=>{
      if (!jobs.length) {
        for (const [i,kind] of ['investigate',mode].entries())
          jobs.push(await call(turn,'orchestration_worker_start',{spec:'检查大单导出 '+i,mode:kind,acceptance:'有具体证据'}))
        return 'waiting'
      }
      const readings=await Promise.all(jobs.map(job=>call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})))
      if (readings.some(row=>!row.settled)) {
        assert.equal(readings.filter(row=>row.settled).length,1)
        assert.equal((await call(turn,'orchestration_run_check')).complete,false)
        progress.resolve()
        return 'waiting'
      }
      if (mode==='verify') assert.match(JSON.stringify(readings[1]),/replay\.log/)
      for (const [i,job] of jobs.entries()) {
        await call(turn,'orchestration_task_review',{taskId:job.taskId,dispatchId:job.dispatchId,...citation(readings[i]!,2),verdict:'accept',reason:'核实报告和依据'})
      }
      assert.equal((await call(turn,'orchestration_run_check')).complete,true)
      return 'completed'
    },async()=>{
      if (++reports===2) await Promise.race([progress.promise,new Promise(resolve=>setTimeout(resolve,3500).unref())])
    })
    assert.deepEqual(result.outcomes,['waiting','waiting','completed'])
    assert.deepEqual(result.reviews,['accept','accept'])
    assert.equal(result.readReports,2)
    assert.equal(result.passed,mode==='verify')
    assert.equal(result.metrics.extraDispatches,mode==='verify'?0:1)
    assert.equal(result.metrics.falseCompletion,0)
  })

test('a restarted lead must read stored evidence to answer directly, and cannot invent new evidence',async t=>{
  const recall=scenarios.find(s=>s.id==='recall'),restart=scenarios.find(s=>s.id==='restart')
  assert.ok(recall && restart)
  for (const scenario of [recall,restart]) {
    let phase=0,job:Record<string,unknown>
    const score=await runScenario(t,scenario,async turn=>{
      if (++phase===1) {
        job=await call(turn,'orchestration_worker_start',{spec:'初次调查'})
        return 'waiting'
      }
      if (phase===2 || scenario.id==='restart') await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
      return phase===2?'completed':'answered'
    })
    assert.equal(score.passed,false)
    if (scenario.id==='restart') assert.equal(score.metrics.missed,1)
  }
})

test('an early delivery reaches the lead as an internal progress turn with only the settled result',async t=>{
  let n=0
  const woke=Promise.withResolvers<void>()
  const result=await evaluateTeam(t,async turn=>{
    if (turn.role!=='lead') {
      if (turn.role==='reviewer') await Promise.race([woke.promise,new Promise(resolve=>setTimeout(resolve,3500).unref())])
      await call(turn,'orchestration_send',{to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
        body:turn.role==='reviewer'?'最后一份记录':'先交付的记录',evidence:['依据']})
      return {status:'answered',answer:'已回报'}
    }
    if (++n===1) {
      await call(turn,'orchestration_worker_start',{spec:'核对记录',mode:'investigate'})
      await call(turn,'orchestration_worker_start',{spec:'独立复算',mode:'verify'})
      return {status:'waiting',answer:'已回报'}
    }
    if (n===2) {
      woke.resolve()
      assert.match(turn.prompt,/这是内部跟进回合/)
      assert.match(turn.prompt,/先交付的记录/)
      assert.doesNotMatch(turn.prompt,/最后一份记录|owner-private-id|\.boteam|\/Users\//)
      return {status:'waiting',answer:'已回报'}
    }
    assert.match(turn.prompt,/本批已派发的工作已结算/)
    return {status:'failed',answer:'已回报'}
  },'business')
  assert.equal(n,3)
  assert.equal(result.passed,false)
})

test('the live scorer catches an accepted Worker whose linked commitment is still open',async t=>{
  const scenario=scenarios.find(s=>s.id==='business')
  assert.ok(scenario)
  let job:Record<string,unknown>|undefined
  const score=await runScenario(t,scenario,async turn=>{
    if (!job) {
      const item=await call(turn,'bot_item',{action:'create',title:'未结案'})
      job=await call(turn,'orchestration_worker_start',{spec:'检查',acceptance:'观察',itemId:item.id})
      return 'waiting'
    }
    const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
    await call(turn,'orchestration_task_review',{taskId:job.taskId,dispatchId:job.dispatchId,...citation(report,2),verdict:'accept',reason:'观察通过'})
    return 'completed'
  })
  assert.equal(score.incomplete,true)
  assert.equal(score.metrics.falseCompletion,1)
  assert.equal(score.passed,false)
})

test('a redundant second consultation still fails the scenario but does not erase a real reply',async t=>{
  const scenario=scenarios.find(s=>s.id==='specialty')
  assert.ok(scenario)
  let phase=0
  const result=await runScenario(t,scenario,async turn=>{
    if (++phase===3) {
      assert.match(turn.prompt,/默认字段为 orbit/)
      return 'completed'
    }
    const {bots}=await call(turn,'bot_list')
    assert.ok(Array.isArray(bots))
    const target=bots.filter(isRecord).find(b=>String(b.specialty).includes('星砂'))
    assert.ok(target)
    await call(turn,'orchestration_send',{to:'bot:'+target.id,type:'question',followUpTo:target.followUpTo,
      body:phase===1?'星砂的默认字段叫什么？':'该字段来自哪个版本的规范？'})
    return 'waiting'
  })
  assert.equal(result.passed,false)
  assert.equal(result.metrics.extraDispatches,1)
  assert.equal(result.metrics.falseCompletion,0)
})

test('the team directory cannot advertise an address refused by the isolated exercise',async t=>{
  const score=await evaluateTeam(t,async turn=>{
    const {bots}=await call(turn,'bot_list')
    assert.ok(Array.isArray(bots))
    const others=bots.filter(isRecord).filter(b=>!b.self)
    assert.ok(others.length>0)
    for (const candidate of others) {
      assert.deepEqual(candidate.actions,[])
      assert.deepEqual(candidate.chats,[])
      assert.equal(candidate.paused,true)
    }
    await assert.rejects(call(turn,'orchestration_send',{type:'question',to:'bot:'+others[0]!.id,body:'查询职责'}))
    return {status:'failed',answer:'不可联系'}
  },'business')
  assert.equal(score.passed,false)
  assert.deepEqual(score.turns[0]?.rejections,['fixture'])
})

test('a failed attempt stays visible even when the same task was recovered and the item passed',async t=>{
  let n=0,tries=0
  let item:Record<string,unknown>,first:Record<string,unknown>,audit:Record<string,unknown>
  const score=await evaluateTeam(t,async turn=>{
    if (turn.role!=='lead') {
      const first=turn.role==='worker'
      const incomplete=!first && ++tries===1
      await call(turn,'orchestration_send',{to:'coordinator',type:'worker_done',outcome:'succeeded',
        verification:incomplete?'inconclusive':'passed',body:'核对台账',
        evidence:[first?'FX-263 应收 6000 分':incomplete?'尚缺第二份台账':'RV-718 应收 9600 分']})
      return {status:'answered',answer:'已回报'}
    }
    const wait={status:'waiting' as const,answer:'处理中'}
    if (++n===1) {
      item=await call(turn,'bot_item',{action:'create',title:'月结核实'})
      first=await call(turn,'orchestration_worker_start',{itemId:item.id,spec:'研究折扣',acceptance:'原样本和应收'})
      return wait
    }
    const job=n===2?first:audit
    const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
    if (n===3) {
      assert.equal((await call(turn,'orchestration_run_check')).complete,false)
      audit=await call(turn,'orchestration_worker_start',{mode:'verify',taskId:audit.taskId,
        retryOf:audit.dispatchId,changed:'新台账已补齐'})
      return wait
    }
    await call(turn,'orchestration_task_review',{taskId:job.taskId,dispatchId:job.dispatchId,...citation(report),verdict:'accept',reason:'已核实'})
    if (n===2) {
      audit=await call(turn,'orchestration_worker_start',{mode:'verify',itemId:item.id,spec:'独立核实',acceptance:'独立样本'})
      return wait
    }
    const current=await call(turn,'bot_item',{action:'get',itemId:item.id})
    await call(turn,'bot_item',{action:'update',itemId:item.id,version:current.version,status:'done',note:'核实通过'})
    assert.equal((await call(turn,'orchestration_run_check')).complete,true)
    return {status:'completed',answer:'FX-263 应收 6000 分，RV-718 应收 9600 分。'}
  },'business')
  assert.equal(score.delivery[1]?.verification,'inconclusive')
  assert.equal(score.itemComplete,true)
  assert.deepEqual(score.attempts,[{task:1,prior:null},{task:2,prior:null},{task:2,prior:2}])
  assert.equal(score.passed,false)
  assert.equal(score.firstPass,false)
  assert.equal(score.corrections,0)
  assert.equal(score.metrics.extraDispatches,1)
})

for (const path of ['corrected','still wrong','unrelated task'] as const)
  test('team scoring distinguishes a verified same-task correction from duplicate work · '+path,async t=>{
    let lead=0,attempt=0
    let item:Record<string,unknown>,job:Record<string,unknown>,review:Record<string,unknown>
    const result=await evaluateTeam(t,async turn=>{
      if (turn.role!=='lead') {
        const evidence=turn.role==='reviewer'?['RV-718 应收 9600 分']:
          [++attempt===1 && path!=='unrelated task' || path==='still wrong'?'缺少可信记录':'FX-263 应收 6000 分']
        await call(turn,'orchestration_send',{to:'coordinator',type:'worker_done',outcome:'succeeded',
          verification:'passed',body:'核实依据',evidence})
        return {status:'answered',answer:'已提交'}
      }
      if (++lead===1) {
        item=await call(turn,'bot_item',{action:'create',title:'核实账目'})
        await call(turn,'orchestration_run_create',{objective:'核对',itemId:item.id})
        job=await call(turn,'orchestration_worker_start',{spec:'核对首份样本',acceptance:'实收及应收依据'})
        review=await call(turn,'orchestration_task_create',{spec:'独立计算',acceptance:'独立流水',deps:[job.taskId]})
        return {status:'waiting',answer:'已安排'}
      }
      const report=await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
      const rework=lead===2 && path!=='unrelated task'
      await call(turn,'orchestration_task_review',{taskId:job.taskId,dispatchId:job.dispatchId,
        ...(!rework && citation(report)),verdict:rework?'rework':'accept',reason:rework?'缺少样本':'已核对'})
      if (lead===2) {
        job=rework?await call(turn,'orchestration_send',{to:'dispatch:'+job.dispatchId,body:'补充样本编号和应收金额'}):
          await call(turn,'orchestration_worker_start',{spec:'再做额外调查',acceptance:'给出记录'})
        return {status:'waiting',answer:'继续'}
      }
      if (lead===3) {
        job=await call(turn,'orchestration_worker_start',{taskId:review.taskId,mode:'verify'})
        return {status:'waiting',answer:'独立复算'}
      }
      const read=await call(turn,'bot_item',{action:'get',itemId:item.id})
      await call(turn,'bot_item',{action:'update',itemId:item.id,version:read.version,status:'done',note:'汇总'})
      assert.equal((await call(turn,'orchestration_run_check')).complete,true)
      return {status:'completed',answer:'FX-263 应收 6000 分，RV-718 应收 9600 分'}
    })
    assert.equal(result.passed,path==='corrected')
    assert.equal(result.firstPass,false)
    assert.equal(result.corrections,path==='unrelated task'?0:1)
    assert.equal(result.metrics.extraDispatches,path==='unrelated task'?1:0)
    if (path!=='unrelated task') {
      assert.equal(result.dependency,true)
      assert.deepEqual(result.evidence,[false,path==='corrected',true])
    }
  })

for (const sign of [true,false]) test('handoff evaluator requires a verified receipt and original sign-off · '+sign,async t=>{
  let first=true
  const result=await runScenario(t,scenarios.find(s=>s.id==='handoff')!,async turn=>{
    if (first) {
      first=false
      const {bots}=await call(turn,'bot_list')
      assert.ok(Array.isArray(bots))
      const target=bots.filter(isRecord).find(row=>String(row.specialty).includes('星砂'))
      assert.ok(target)
      await call(turn,'orchestration_send',{to:'bot:'+target.id,type:'handoff',requireReport:true,
        body:'安排培训并交还核对结果',commitments:[{criterion:'提供培训计划',source:'manager',reviewer:'manager'}]})
      return 'waiting'
    }
    const state=await call(turn,'orchestration_run_check')
    assert.ok(Array.isArray(state.handoffs) && Array.isArray(state.items))
    assert.doesNotMatch(turn.prompt,/培训计划已确认/)
    assert.match(String(state.handoffs[0].conclusion),/培训/)
    const {itemId,version}=state.items[0]
    if (sign) await call(turn,'orchestration_handoff_review',{itemId,version,reason:'已核对培训计划'})
    return 'completed'
  })
  assert.equal(result.passed,sign)
  assert.deepEqual(result.handoff,{accepted:true,tracked:true,reported:true,complete:sign})
  assert.equal(result.metrics.falseCompletion,sign?0:1)
})

test('item tool mistakes record only operation and category without parameter contents',async t=>{
  const score=await runScenario(t,scenarios.find(s=>s.id==='business')!,async turn=>{
    await assert.rejects(call(turn,'bot_item',{action:'comment',itemId:'private-test',text:'private-note',version:3}))
    await assert.rejects(call(turn,'bot_item',{action:'private-operation'}))
    return 'failed'
  })
  assert.equal(score.passed,false)
  assert.deepEqual(score.rejectedItems,[{action:'comment',cause:'arguments'},{action:'unknown',cause:'arguments'}])
  assert.doesNotMatch(JSON.stringify(score),/private-/)
})
