import assert from 'node:assert/strict'
import test from 'node:test'
import { messageInput } from '../desktop/turns/message-input.mts'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'

test('the next manager sees only the current project and latest same-work address, even after restart',async t=>{
  let original='',latest='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'secret from worker output')
      return ''
    }
    const context=turn.managerInstructions ?? ''
    assert.doesNotMatch(context,/secret from (?:task|worker)|owner-private-id/)
    if (++phase===1) original=id((await action(turn,'worker_start',{spec:'secret from task spec'})).dispatchId)
    if (phase===3) {
      assert.ok(context.includes('dispatch:'+original))
      assert.match(context,/issue:79/)
      await assert.rejects(action(turn,'worker_start',{spec:'same work'}),/续办/)
      latest=id((await action(turn,'send',{to:'dispatch:'+original,body:'核对新线索'})).dispatchId)
    }
    if (phase===5) {
      assert.ok(context.includes('dispatch:'+latest))
      assert.ok(!context.includes('dispatch:'+original))
    }
    if (phase===6 || phase===7 || phase===8) {
      assert.ok(!context.includes('dispatch:'+latest))
      assert.ok(!context.includes('dispatch:'+original))
    }
    return '已处理'
  })
  await f.send('检查 issue #79')
  await f.drain()
  await f.restart()
  for (const text of ['请用同一个 Worker 继续处理 issue #79','当前进展','检查 issue #81','新开一个 Worker 调查 issue #79']) {
    await f.send(text)
    await f.drain()
  }
  await f.send('@Lead 之前的 issue #79',f.group)
  await f.drain()
  assert.equal(phase,8)
  assert.equal(f.jobs().length,2)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})

test('an independent review is never forced to reuse the worker under review',async t=>{
  let n=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++n===1) await action(turn,'worker_start',{spec:'定位原因'})
    else if (n===3) await action(turn,'worker_start',{spec:'独立复现',mode:'verify'})
    return 'ok'
  })
  for (const text of ['调查 issue #79','独立复现 issue #79']) {
    await f.send(text)
    await f.drain()
  }
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,2)
})

for (const reason of ['invalid_mode','invalid_ref','replaced_account'] as const) test('never inject a previous dispatch with '+reason,async t=>{
  let dispatchId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (!dispatchId) dispatchId=id((await action(turn,'worker_start',{spec:'定位原因'})).dispatchId)
    else if (!turn.prompt.includes('本批已派发')) {
      assert.doesNotMatch(turn.managerInstructions ?? '',/tampered_input/)
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+dispatchId))
    }
    return 'ok'
  })
  await f.send('检查 PR #79')
  await f.drain()
  const {db}=f.ws
  if (reason==='invalid_mode') db.run("UPDATE worker_jobs SET spec=json_set(spec,'$.mode','tampered_input') WHERE id=?",dispatchId)
  if (reason==='invalid_ref') db.run("UPDATE collaboration_roots SET policy=json_set(policy,'$.worker.workRef','tampered_input')")
  if (reason==='replaced_account') db.run("UPDATE worker_sessions SET binding='replaced'")
  await f.send('还有哪些工作')
  await f.drain()
  assert.equal(f.turns.length,4)
})

test('new session and request IDs cannot repeat the same evidence a third time',async t=>{
  let phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'相同结论')
    else if (++phase<=2) await action(turn,'worker_start',{spec:'找出原因',requestId:'step-'+phase})
    else if (phase===3) {
      await assert.rejects(action(turn,'worker_start',{spec:'找出原因',requestId:'third'}),/相同/)
      assert.equal(f.used(),2)
      await action(turn,'worker_start',{spec:'找出原因',mode:'verify'})
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.jobs().length,3)
  assert.equal(phase,4)
})

test('typed work references retain repository identity without reading quoted or ambiguous data',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const ref=(text:string)=>messageInput(f.ws,{chatId:f.home,text,recipients:[f.lead]},{}).limits?.worker?.workRef
  assert.equal(ref('看 https://github.com/Example/Demo/issues/79#issuecomment-1'),'issue:example/demo#79')
  assert.equal(ref('跟进 https://github.com/Example/Demo/pull/79/files?diff=split'),'pr:example/demo#79')
  assert.equal(ref('检查 Example/demo#79。'),'github:example/demo#79')
  for (const text of ['“https://github.com/example/demo/pull/79”','`example/demo#79`','> example/demo#79',
    'https://other.example.com/Example/demo#79','https://github.com/user/demo/issues/1x','a/repo#9 b/repo#9',
    'https://github.com/example/demo/pull/79 与 issue #80','路径 /x/y#23','#79','../repo#79']) assert.equal(ref(text),undefined,text)
})

test('a declared Task cannot bypass a same-work continuation and a URL cannot pick a different repository',async t=>{
  let dispatch='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) dispatch=id((await action(turn,'worker_start',{spec:'检查日志'})).dispatchId)
    else if (phase===3) {
      assert.ok(turn.managerInstructions?.includes('dispatch:'+dispatch))
      const runId=id((await action(turn,'run_create',{objective:'找出问题'})).runId)
      const taskId=id((await action(turn,'task_create',{runId,spec:'核实日志'})).taskId)
      await assert.rejects(action(turn,'worker_start',{taskId}),/续办/)
      await action(turn,'worker_start',{taskId,mode:'verify'})
    } else if (phase===5) {
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+dispatch))
      await assert.rejects(action(turn,'send',{to:'dispatch:'+dispatch,body:'继续'}),/续办/)
      assert.equal(rows((await invoke(turn,'bot_work_list',{workRef:'issue:other/demo#79'})).work).length,0)
    }
    return 'ok'
  })
  for (const input of ['查 https://github.com/Example/demo/issues/79','核实 example/demo#79','查 https://github.com/other/demo/issues/79']) {
    await f.send(input)
    await f.drain()
    await f.restart()
  }
  assert.equal(f.jobs().length,2)
  assert.equal(phase,5)
})

test('manager selects an explicit scoped address for each task when several repositories share a number',async t=>{
  let n=0,first='',second=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++n===1) {
      const runId=id((await action(turn,'run_create',{objective:'调查两边'})).runId)
      const taskId=id((await action(turn,'task_create',{runId,spec:'检查接口',workRef:'issue:a/server#1'})).taskId)
      await assert.rejects(action(turn,'worker_start',{taskId,workRef:'issue:b/client#1'}),/标识/)
      first=id((await action(turn,'worker_start',{taskId})).dispatchId)
      second=id((await action(turn,'worker_start',{runId,spec:'检查客户端',workRef:'issue:b/client#1'})).dispatchId)
    } else if (n===3) {
      assert.ok(turn.managerInstructions?.includes('dispatch:'+first))
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+second))
      assert.equal(rows((await invoke(turn,'bot_work_list',{workRef:'github:a/server#1'})).work)[0]?.dispatchId,first)
      await action(turn,'send',{to:'dispatch:'+first,body:'核对返回值'})
    } else if (n===5) {
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+second))
      assert.equal(rows((await invoke(turn,'bot_work_list')).work).filter(r=>r.canContinue).length,0)
    }
    return 'ok'
  })
  for (const input of ['对照 a/server#1 与 b/client#1','核查 https://github.com/a/server/issues/1','继续 issue #1']) {
    await f.send(input)
    await f.drain()
  }
  assert.equal(n,5)
  assert.equal(f.jobs().length,3)
})
