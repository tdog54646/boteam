import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { action, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

for (const source of ['workers','mixed','consultants']) test('partial '+source+' wake can start new work before the straggler, without duplicating final delivery',async t=>{
  const release=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  const calls:string[]=[]
  let dependent='',early=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (turn.bot.name.endsWith('slow')) {
        await Promise.race([release.promise,delay(6000,undefined,{ref:false})])
        await done(turn,'慢任务已完成')
      } else if (turn.bot.name.endsWith('follow')) {
        early=!calls.includes('slow finished')
        started.resolve()
        await done(turn,'已按调查结果验证')
      } else await done(turn,'发现版本问题')
      if (turn.bot.name.endsWith('slow')) calls.push('slow finished')
      return '内部输出不能被当成回报'
    }
    if (turn.bot.id!==f.lead) {
      const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
      if (turn.bot.id===f.dev) await Promise.race([release.promise,delay(6000,undefined,{ref:false})])
      await action(turn,'reply',{messageId:mail?.messageId,body:turn.bot.id===f.qa?'发现版本问题':'慢任务已完成'})
      if (turn.bot.id===f.dev) calls.push('slow finished')
      return '仅供本地'
    }
    if (!turn.threadId) {
      if (source==='workers') {
        const first=await action(turn,'worker_start',{name:'fast',spec:'定位问题'})
        dependent=id((await action(turn,'task_create',{spec:'验证结论',deps:[first.taskId]})).taskId)
      } else await action(turn,'send',{to:'bot:QA',type:'question',body:'快速评估'})
      if (source==='consultants') await action(turn,'send',{to:'bot:Dev',type:'question',body:'慢速评估'})
      else await action(turn,'worker_start',{name:'slow',spec:'查所有文件'})
      return '已启动'
    }
    if (turn.prompt.includes('慢任务已完成')) {
      calls.push('final')
      assert.match(turn.prompt,/已按调查结果验证/)
      return '最终交付'
    }
    assert.equal(turn.permission,'read-only')
    assert.doesNotMatch(turn.prompt,/内部输出不能|仅供本地/)
    assert.match(turn.prompt,/发现版本问题|已按调查结果验证/)
    if (calls.length===0) {
      calls.push('progress')
      await action(turn,'worker_start',{name:'follow',...(dependent?{taskId:dependent}:{spec:'验证结论'})})
    }
    return '内部协调 @QA'
  })
  await f.send('协调独立核查',source==='mixed'?f.group:f.home)
  try {
    const stop=new AbortController()
    try { await Promise.race([started.promise,delay(4000,undefined,{signal:stop.signal})]) }
    finally { stop.abort() }
    f.ws.workers.advance()
    f.ws.workers.advance()
  } finally { release.resolve() }
  await f.drain()
  assert.equal(early,true)
  assert.deepEqual(calls,['progress','slow finished','final'])
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('内部协调 @QA')))
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM messages WHERE text='内部协调 @QA'").n,0)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
  assert.equal(f.used(),3)
  const count=f.turns.length
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,count)
})

test('a failed partial wake cannot leak queued work into an otherwise successful batch',async t=>{
  const release=Promise.withResolvers<void>()
  const ran:string[]=[]
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      ran.push(turn.bot.name)
      if (turn.bot.name.endsWith('slow')) await Promise.race([release.promise,delay(3500,undefined,{ref:false})])
      await done(turn)
    } else if (!turn.threadId) {
      await action(turn,'worker_start',{name:'fast',spec:'读取状态'})
      await action(turn,'worker_start',{name:'slow',spec:'读取索引'})
    } else if (turn.managerInstructions?.includes('"wake":"progress"')) {
      await action(turn,'worker_start',{name:'revoked',spec:'不能执行'})
      release.resolve()
      throw new Error('simulated coordinator failure')
    }
    return 'done'
  })
  await f.send()
  await assert.rejects(f.drain(false),/simulated coordinator failure/)
  assert.ok(!ran.some(name=>name.endsWith('revoked')))
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded','cancelled'])
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
})
