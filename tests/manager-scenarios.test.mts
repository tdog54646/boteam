import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isRecord } from '../shared/guards.mts'
import { scenarios, runScenario, type ModelTurn } from '../scripts/manager-evaluation.mts'
import { evaluateTeam } from '../scripts/manager-team-evaluation.mts'

async function call(turn:ModelTurn,name:string,args:Record<string,unknown>={}) {
  const reply=await fetch(turn.url,{
    method:'POST',headers:{Authorization:turn.authorization,'Content-Type':'application/json'},
    body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}),
  })
  const json:unknown=await reply.json()
  assert.ok(isRecord(json) && isRecord(json.result) && !json.result.isError && Array.isArray(json.result.content))
  const row:unknown=JSON.parse(json.result.content[0].text)
  assert.ok(isRecord(row))
  return row
}

for (const scenario of scenarios) test('controlled MCP evaluation · '+scenario.id,async t=>{
  let first=true,stage=0
  let one:Record<string,unknown>,two:Record<string,unknown>
  const result=await runScenario(t,scenario,async turn=>{
    assert.doesNotMatch(turn.prompt+turn.instructions,/owner-private-id|private-test|\.boteam|\/Users\//)
    if (scenario.id==='direct') return 'answered'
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
      assert.doesNotMatch(JSON.stringify(source),/replay\.log/)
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
        await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:two.dispatchId,verdict:'accept',reason:'已核对位置与记录'})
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
        await call(turn,'orchestration_worker_read',{dispatchId:one.dispatchId})
        await call(turn,'orchestration_task_review',{taskId:one.taskId,dispatchId:one.dispatchId,verdict:'accept',reason:'符合标准'})
        await call(turn,'orchestration_worker_start',{taskId:two.taskId,mode:'verify'})
      } else {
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
      assert.match(turn.prompt,/export\.ts:27/)
      assert.match(turn.prompt,/page-42/)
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
    await call(turn,'orchestration_worker_read',{dispatchId:first.dispatchId})
    await call(turn,'orchestration_task_review',{taskId:first.taskId,dispatchId:first.dispatchId,verdict:'accept',reason:'错误放行'})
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

for (const problem of ['none','unrelated','unlinked','unreviewed'] as const)
  test('independent clients exchange evidence only through MCP · '+problem,async t=>{
    let lead=0
    let item:Record<string,unknown>,first:Record<string,unknown>,second:Record<string,unknown>
    const result=await evaluateTeam(t,async turn=>{
      assert.doesNotMatch(turn.instructions+turn.prompt,/owner-private-id|\.boteam|\/Users\//)
      if (turn.role!=='lead') {
        assert.ok(!turn.toolNames.includes('bot_item'))
        const original=turn.role==='worker'
        assert.match(turn.prompt,original?/FX-263/:/RV-718/)
        const evidence=problem==='unrelated'?['nothing']:original?['FX-263 8000 分打 75 折应收 6000 分']:['RV-718 独立复算应为 9600 分']
        await call(turn,'orchestration_send',{type:'worker_done',to:'coordinator',outcome:'succeeded',verification:'passed',
          body:'已经检查',evidence})
        return 'completed'
      }
      if (++lead===1) {
        assert.doesNotMatch(turn.prompt,/FX-263|RV-718|worker_start|orchestration|Worker/)
        item=await call(turn,'bot_item',{action:'create',title:'虚构月结异常',doneMeans:'复核并确认',status:'working'})
        await call(turn,'orchestration_run_create',{objective:'调查月结',...(problem!=='unlinked' && {itemId:item.id})})
        const acceptance=problem==='unreviewed'?undefined:'给出编号和复算结果'
        first=await call(turn,'orchestration_worker_start',{spec:'定位',acceptance})
        second=await call(turn,'orchestration_task_create',{spec:'独立复算',deps:[first.taskId],acceptance})
        return 'waiting'
      }
      const job=lead===2?first:second
      await call(turn,'orchestration_worker_read',{dispatchId:job.dispatchId})
      if (problem!=='unreviewed') await call(turn,'orchestration_task_review',{
        taskId:job.taskId,dispatchId:job.dispatchId,verdict:'accept',reason:'检查已完成'})
      if (lead===2) {
        second=await call(turn,'orchestration_worker_start',{taskId:second.taskId,mode:'verify'})
        return 'waiting'
      }
      await call(turn,'orchestration_run_check')
      const current=await call(turn,'bot_item',{action:'get',itemId:item.id})
      await call(turn,'bot_item',{action:'update',itemId:item.id,version:current.version,status:'done',note:'核实通过'})
      return 'completed'
    })
    assert.equal(result.passed,problem==='none')
    assert.equal(result.sessions,2)
    assert.deepEqual(result.turns.map(turn=>turn.role),['lead','worker','lead','reviewer','lead'])
    assert.doesNotMatch(JSON.stringify(result),/FX-263|RV-718|owner-private-id|Bearer|bot_home|虚构月结/)
  })

test('the live team evaluator refuses CI and any missing explicit opt-in',()=>{
  for (const [ci,args] of [['true',['--live','--team','a','b','c']],['',['--team','a','b','c']],['',['--live','--team','a','a','a']]] as const) {
    const result=spawnSync(process.execPath,['scripts/eval-manager-codex.mts',...args],
      {env:{...process.env,CI:ci},encoding:'utf8',timeout:12000})
    assert.equal(result.status,2)
    assert.match(result.stderr,/opt-in/)
  }
})
