import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { Workspace } from '../desktop/workspace.mts'
import { action, done, id, invoke, managerFixture, names, rows, worker, type Turn } from './fixtures/project-manager.mts'

async function decide(ws: Workspace, turn: Turn, operation: Promise<unknown>, allow: boolean) {
  const until=Date.now()+5000
  for (;;) {
    const task=ws.snapshot().tasks.find(t=>t.status==='approval' && t.botId===turn.bot.id)
    if (task?.approval) {
      await ws.handle('approve',{taskId:task.id,approvalId:task.approval.id,allow})
      return operation
    }
    if (Date.now()>=until) throw new Error('Missing user approval')
    await Promise.race([delay(5),operation.then(()=>{throw new Error('operation bypassed user approval')})])
  }
}

test('stopping a pending dispatch requires consent, preserves its sibling, and release preserves the archived report',async t=>{
  let stopped='',kept=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.match(turn.bot.name,/kept/)
      await action(turn,'task_update',{note:'进度 1'})
      await done(turn,'核验通过')
      return '原生聊天不能泄露'
    }
    if (!turn.threadId) {
      stopped=id((await action(turn,'worker_start',{spec:'停止这项',name:'stopped'})).dispatchId)
      kept=id((await action(turn,'worker_start',{spec:'保留这项',name:'kept'})).dispatchId)
      assert.equal(rows((await action(turn,'worker_list')).workers).length,2)
      await assert.rejects(decide(f.ws,turn,action(turn,'worker_stop',{dispatchId:stopped}),false))
      assert.equal((await action(turn,'worker_show',{dispatchId:stopped})).state,'pending')
      await decide(f.ws,turn,action(turn,'worker_stop',{dispatchId:stopped}),true)
      await assert.rejects(action(turn,'worker_release',{dispatchId:kept}))
      return '等待保留项'
    }
    assert.equal((await action(turn,'worker_show',{dispatchId:stopped})).state,'cancelled')
    const read=await action(turn,'worker_read',{dispatchId:kept})
    assert.match(JSON.stringify(read),/进度 1/)
    assert.match(JSON.stringify(read),/核验通过/)
    assert.ok(!JSON.stringify(read).includes('原生聊天不能泄露'))
    await decide(f.ws,turn,action(turn,'worker_release',{dispatchId:kept}),true)
    assert.match(JSON.stringify(await action(turn,'worker_read',{dispatchId:kept})),/核验通过/)
    return '已核实'
  })
  await f.send()
  await f.drain()
  assert.deepEqual(f.jobs().map(j=>j.state),['cancelled','succeeded'])
  assert.equal(f.used(),2)
})

test('a user-owned gate requires the real approval path and a newly closed preference blocks further admissions',async t=>{
  const f=await managerFixture(t,async turn=>{
    const run=await action(turn,'run_create',{objective:'产品决策'})
    const {taskId}=await action(turn,'task_create',{spec:'执行选项'})
    const {gateId}=await action(turn,'gate_create',{taskId,question:'是否授权？',requiresUser:true,options:['允许']})
    const resolve=()=>action(turn,'gate_resolve',{gateId,decision:'允许',evidence:'提议'})
    await assert.rejects(action(turn,'gate_resolve',{gateId,decision:'允许',evidence:'伪造',approvedBy:'user'}))
    await assert.rejects(decide(f.ws,turn,resolve(),false))
    assert.equal(rows((await action(turn,'task_list',{ready:true})).tasks).length,0)
    await decide(f.ws,turn,resolve(),true)
    assert.equal(rows((await action(turn,'gate_list')).gates)[0]?.resolvedBy,'user')
    assert.equal(rows((await action(turn,'task_list',{ready:true})).tasks).length,1)
    await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
    await assert.rejects(action(turn,'worker_start',{taskId}))
    await assert.rejects(action(turn,'run_use',{runId:run.runId}))
    await assert.rejects(action(turn,'send',{to:'bot:QA',type:'question',body:'禁止'}))
    return '未派出'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),0)
  assert.equal(f.turns.length,1)
})

test('partial success does not mint new slots, and only the final public response can relay',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'报告 @Dev')
      return '报告 @QA'
    }
    if (turn.bot.name==='Lead' && !turn.threadId) {
      const run=await action(turn,'run_create',{objective:'上限'})
      for (let i=0;i<8;i++) await action(turn,'worker_start',{spec:'检查 '+i,requestId:'w'+i})
      await assert.rejects(action(turn,'worker_start',{spec:'超限'}))
      const result=await action(turn,'request_show',{requestId:'w0'})
      assert.ok(result.receipt)
      assert.equal(rows((await action(turn,'worker_list',{runId:run.runId})).workers).length,8)
      return '已发出 @QA'
    }
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    return '已完成 @QA'
  })
  await f.send('@Lead 请核查',f.group)
  await f.drain()
  assert.equal(f.used(),8)
  assert.equal(f.turns.length,10)
  assert.ok(!f.turns.some(t=>t.bot.id===f.qa || t.bot.id===f.dev))
})

test('workers and runs are not addressable by an unrelated chat or a changed account binding',async t=>{
  let runId='',dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return ''
    }
    if (!runId) {
      const started=await action(turn,'worker_start',{spec:'私聊任务',requestId:'private'})
      runId=id(started.runId)
      dispatchId=id(started.dispatchId)
    } else if (turn.chatId===f.group) {
      await assert.rejects(action(turn,'run_show',{runId}))
      await assert.rejects(action(turn,'worker_read',{dispatchId}))
      await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatchId,body:'换聊天'}))
      assert.equal((await action(turn,'request_show',{requestId:'private'})).found,false)
      assert.deepEqual((await invoke(turn,'bot_work_list')).work,[])
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  await f.send('查一下进度',f.group)
  await f.drain()
  assert.equal(f.jobs().length,1)
})
