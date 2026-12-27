import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isRecord } from '../shared/guards.mts'
import { scenarios, runScenario, type ModelTurn } from '../scripts/manager-evaluation.mts'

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
