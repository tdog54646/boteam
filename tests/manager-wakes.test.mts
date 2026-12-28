import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { action, decide, done, id, managerFixture, rows, worker } from './fixtures/project-manager.mts'

for (const source of ['workers','mixed','consultants']) for (const last of ['slow','follow'])
test('partial '+source+' wake can start new work before the straggler, without duplicating final delivery, '+last+' finishes last',async t=>{
  const release=Promise.withResolvers<void>()
  const started=Promise.withResolvers<void>()
  // The straggler can return while the follow-up is still in flight.
  // Hold the last job until the other one's intermediate wake is observed.
  const second=Promise.withResolvers<void>()
  const waitSlow=()=>Promise.race([(last==='slow'?release:started).promise,delay(6000,undefined,{ref:false})])
  const calls:string[]=[]
  let dependent='',early=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (turn.bot.name.endsWith('slow')) {
        await waitSlow()
        await done(turn,'慢任务已完成')
      } else if (turn.bot.name.endsWith('follow')) {
        early=!calls.includes('slow finished')
        started.resolve()
        if (last==='follow') await Promise.race([release.promise,delay(6000,undefined,{ref:false})])
        await done(turn,'已按调查结果验证')
      } else await done(turn,'发现版本问题')
      if (turn.bot.name.endsWith('slow')) calls.push('slow finished')
      return '内部输出不能被当成回报'
    }
    if (turn.bot.id!==f.lead) {
      const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
      if (turn.bot.id===f.dev) await waitSlow()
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
    if (turn.managerInstructions?.includes('"wake":"summary"')) {
      assert.match(turn.prompt,/慢任务已完成/)
      assert.match(turn.prompt,/发现版本问题/)
      calls.push('final')
      assert.match(turn.prompt,/已按调查结果验证/)
      return '最终交付'
    }
    assert.equal(turn.permission,'read-only')
    assert.doesNotMatch(turn.prompt,/内部输出不能|仅供本地/)
    assert.match(turn.managerInstructions ?? '',/"wake":"progress"/)
    if (calls.length===0) {
      assert.match(turn.prompt,/发现版本问题/)
      calls.push('progress')
      await action(turn,'worker_start',{name:'follow',...(dependent?{taskId:dependent}:{spec:'验证结论'})})
    } else {
      assert.match(turn.prompt,last==='slow'?/已按调查结果验证/:/慢任务已完成/)
      assert.doesNotMatch(turn.prompt,last==='slow'?/慢任务已完成/:/已按调查结果验证/)
      second.resolve()
    }
    return '内部协调 @QA'
  })
  await f.send('协调独立核查',source==='mixed'?f.group:f.home)
  try {
    const stop=new AbortController()
    try { await Promise.race([second.promise,delay(4000,undefined,{signal:stop.signal})]) }
    finally { stop.abort() }
    f.ws.workers.advance()
    f.ws.workers.advance()
  } finally {
    started.resolve()
    release.resolve()
  }
  await f.drain()
  assert.equal(f.turns.filter(turn=>turn.managerInstructions?.includes('"wake":"progress"')).length,2)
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

test('switching off proactive delegation retracts a reserved intermediate wake before native execution',async t=>{
  const held=Promise.withResolvers<void>(),release=Promise.withResolvers<void>()
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (turn.bot.name.endsWith('slow')) await Promise.race([release.promise,delay(4500,undefined,{ref:false})])
      await done(turn)
    } else if (!turn.threadId) {
      for (const name of ['fast','slow']) await action(turn,'worker_start',{name,spec:'读取 '+name})
    }
    return '收到'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  let queued:Parameters<typeof queue>|undefined
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>{
    if (args[0].managed!=='progress') return queue(...args)
    queued=args
    held.resolve()
    return undefined
  })
  await f.send()
  try {
    await Promise.race([held.promise,f.drain(false)])
    assert.ok(queued)
    await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
    queue(...queued)
  } finally {release.resolve()}
  await f.drain(false)
  assert.equal(f.turns.filter(turn=>turn.managerInstructions?.includes('"wake":"progress"')).length,0)
  assert.equal(f.ws.db.required('SELECT status FROM tasks WHERE id=?',queued[0].id).status,'failed')
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
  assert.equal(f.used(),2)
})

test('a consultant returning from a helper must still submit a verified reply before a partial wake',async t=>{
  const release=Promise.withResolvers<void>()
  let writer='',question='',partial='',summary=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'内部检查完成')
      return '仅执行者可见'
    }
    if (turn.bot.id===f.dev) {
      const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
      await Promise.race([release.promise,delay(4000,undefined,{ref:false})])
      await action(turn,'reply',{messageId:mail?.messageId,body:'正式结论'})
      return '已答复'
    }
    if (turn.bot.id===f.qa) {
      if (!turn.threadId) {
        await action(turn,'worker_start',{name:'helper',spec:'只读检查',for:question,mode:'review'})
        return '已开始检查'
      }
      // The native text is not an answer to the original question.
      return '未投递的内部文字'
    }
    if (!writer) {
      const operation=action(turn,'worker_start',{spec:'创建交付',mode:'implement'})
      writer=id((await decide(f.ws,turn,operation,true)).dispatchId)
    } else if (!question) {
      const mail=await action(turn,'send',{type:'question',to:'bot:QA',body:'核对交付',artifactFrom:writer})
      question=id(mail.messageId)
      await action(turn,'send',{type:'question',to:'bot:Dev',body:'再次核对'})
    } else if (turn.managerInstructions?.includes('"wake":"progress"')) {
      partial=turn.prompt
      release.resolve()
    } else summary=turn.prompt
    return 'ok'
  })
  await f.send('@Lead 核对',f.group)
  await f.drain(false)
  assert.equal(f.jobs().length,2)
  assert.doesNotMatch(partial+summary,/未投递的内部文字|仅执行者可见/)
  assert.match(partial,/未取得有效答复/)
  assert.match(summary,/正式结论/)
  assert.equal(f.used(),4)
})
