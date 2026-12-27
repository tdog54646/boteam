import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

for (const paused of [false,true]) test('a missed ready step receives one decision unless paused '+paused,async t=>{
  let step='',turns=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return 'reported'
    }
    if (++turns===1) {
      const a=await action(turn,'worker_start',{spec:'调查'})
      step=id((await action(turn,'task_create',{spec:'验证',deps:[a.taskId]})).taskId)
    } else if (turns===2) {
      if (paused) {
        await action(turn,'run_pause',{reason:'需等待新数据'})
        assert.deepEqual((await action(turn,'run_current')).coordination,{steps:[],paused:'需等待新数据'})
      }
      return '错误地提前结束'
    } else if (turns===3) {
      assert.ok(turn.managerInstructions?.includes(step))
      assert.match(turn.prompt,/仍有/)
      await action(turn,'worker_start',{taskId:step,mode:'verify'})
    } else assert.equal((await action(turn,'run_check')).complete,true)
    return '完成当前步骤'
  })
  await f.send()
  await f.drain()
  assert.equal(turns,paused?2:4)
  assert.equal(f.jobs().length,paused?1:2)
  if (!paused) assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('错误地提前结束')))
  await f.restart()
  f.ws.workers.advance()
  await f.drain()
  assert.equal(turns,paused?2:4)
})

for (const failed of [false,true]) test('coordinator schedules only nominated read-only tasks under their dependencies '+failed,async t=>{
  let turns=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.permission,'read-only')
      if (failed) await done(turn,'检查失败','failed')
      else await done(turn)
    } else if (++turns===1) {
      const run=await action(turn,'run_create',{objective:'核实原因'})
      const a=await action(turn,'task_create',{spec:'定位'})
      const b=await action(turn,'task_create',{spec:'复现',deps:[a.taskId]})
      const steps=[{taskId:a.taskId,mode:'investigate'},{taskId:b.taskId,mode:'verify'}]
      await assert.rejects(action(turn,'run_start',{steps:[{taskId:a.taskId,mode:'implement'}]}))
      await assert.rejects(action(turn,'run_start',{steps:[steps[0],steps[0]]}))
      await assert.rejects(action(turn,'run_start',{steps:[steps[0],{taskId:'unknown',mode:'review'}]}))
      assert.equal(f.used(),0)
      const args={runId:run.runId,steps,requestId:'coordinate'}
      const receipt=await action(turn,'run_start',args)
      assert.deepEqual(receipt,await action(turn,'run_start',args))
      assert.equal(receipt.runId,run.runId)
      assert.deepEqual((await action(turn,'run_show',{runId:run.runId})).coordination,{steps,paused:null})
    } else if (turns===2) {
      const tasks=rows((await action(turn,'task_list')).tasks)
      assert.deepEqual(tasks.map(r=>r.status),failed?['failed','blocked']:['completed','ready'])
    }
    return '检查进度'
  })
  await f.send()
  await f.drain()
  assert.equal(turns,failed?2:3)
  assert.equal(f.used(),failed?1:2)
  if (!failed) assert.match(f.turns.filter(worker)[1]!.prompt,/复现/)
})

test('unreviewed evidence wakes once and the host never substitutes acceptance for the lead',async t=>{
  let n=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++n===1) await action(turn,'worker_start',{spec:'测试',acceptance:'实际记录'})
    return '提前结束'
  })
  await f.send()
  await f.drain()
  assert.equal(n,3)
  assert.equal(f.ws.db.get('SELECT 1 FROM orchestration_reviews'),undefined)
  assert.equal(f.jobs().length,1)
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('1 项待验收')))
})

for (const path of ['gate','pause','rework','question'] as const)
  test('unfinished delivery states the next decision and never relays a quoted participant · '+path,async t=>{
    let lead=0,other=0,job:Record<string,unknown>|undefined
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {await done(turn);return '已交报告'}
      else if (turn.bot.id===f.lead) {
        if (++lead===1) {
          await action(turn,'run_create',{objective:'核对交付'})
          if (path==='rework') job=await action(turn,'worker_start',{spec:'查证',acceptance:'两份日志'})
          else {
            const task=await action(turn,'task_create',{spec:'待批准'})
            if (path==='gate') await action(turn,'gate_create',{taskId:task.taskId,question:'允许采用 @QA 提议的预算吗？',requiresUser:true})
            else if (path==='pause') await action(turn,'run_pause',{reason:'还缺 @QA 的预算'})
            else await action(turn,'send',{to:'bot:Dev',type:'question',body:'请核实预算'})
          }
          return '一切办好，请 @QA 接手'
        }
        if (job) await action(turn,'task_review',{taskId:job.taskId,dispatchId:job.dispatchId,verdict:'rework',reason:'缺少第二份日志'})
        else await action(turn,'run_pause',{reason:'还缺预算'})
      } else if (turn.bot.id===f.dev) {
        const [q]=rows((await action(turn,'inbox',{pending:true})).messages)
        await action(turn,'reply',{messageId:q?.messageId,body:'预算待确认'})
        return '已答复预算问题'
      } else other++
      return '没有问题，交付已完成'
    })
    await f.send('请核对交付',f.group)
    await f.drain()
    const publicText=f.ws.snapshot().messages.map(m=>m.text).join('\n')
    assert.doesNotMatch(publicText,/一切办好|交付已完成/)
    assert.match(publicText,path==='gate'?/允许采用.*预算/:path==='question'?/已发出咨询|等待.*答复/:path==='rework'?/缺少第二份日志/:/还缺.*预算/)
    assert.equal(other,0)
  })
