import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { messageInput } from '../desktop/turns/message-input.mts'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { item } from './fixtures/manager-github.mts'

test('session constraints are vetoes and do not turn a question, an example or an alternative into an election',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const route=(text:string)=>messageInput(f.ws,{chatId:f.group,text},{})
  for (const text of ['不要新开 Worker','不需要开新的 Worker，继续 issue #79','没必要另开一个 Worker',
    '请用同一个 Worker 继续处理 issue #79','请复用原来的 Worker','Use the same worker for issue #79',
    'No need to start a new worker','Continue the same worker on this issue','请继续用原来的 Worker 处理',
    '继续处理，不需要新开一个只读 Worker']) {
    const input=route(text)
    assert.equal(input.limits?.worker?.reuseOnly,true,text)
    assert.equal(input.limits?.worker?.fresh,false,text)
    assert.equal(input.limits?.worker?.disabled,false,text)
    assert.equal(input.dispatchIntent,undefined)
  }
  for (const text of ['比较一下用同一个 Worker 和另开一个 Worker 的区别','你判断是否需要用同一个 Worker',
    '请解释“新开 Worker”','开新的 Worker 还是沿用原来的？','Should I use the same worker?',
    '请判断需不需要开新的 Worker','请你决定要不要改代码']) {
    const caps=route(text).limits
    assert.ok(!caps?.worker?.reuseOnly && !caps?.worker?.disabled && !caps?.worker?.fresh && !caps?.readOnly,text)
  }
  for (const text of ['暂时别碰代码','不需要修改代码','只做分析，先不要碰仓库','Don’t touch the code'])
    assert.equal(route(text).limits?.readOnly,true,text)
  assert.equal(route('请用同一个 Worker，但不允许使用 Worker').limits?.worker?.disabled,true)
  assert.equal(route('不用新开 Worker，也不要复用原来的 Worker').limits?.worker?.disabled,true)
  for (const text of ['不要新开 Worker，另开一个 Worker 作盲审','不要新开 Worker，但也不要复用原来的 Worker',
    'Do not start a new worker. Do not reuse the original worker.',"Don't start a fresh worker, use a new worker instead"]) {
    const restriction=route(text).limits?.worker
    assert.ok(restriction?.disabled && !restriction.fresh,text)
  }
  assert.deepEqual(route('@Lead 不需要联系 @QA，只看 @Dev 的结论').limits?.excluded,[f.qa])
})

test('a same-session directive cannot be overridden by freshReason or a new plan',async t=>{
  let stage=0,dispatch=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) dispatch=id((await action(turn,'worker_start',{spec:'调查 Issue'})).dispatchId)
    else if (stage===3 || stage===5) {
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      assert.ok(!names(turn).includes('orchestration_run_start'))
      assert.ok(turn.managerInstructions?.includes('dispatch:'+dispatch))
      dispatch=id((await action(turn,'send',{to:'dispatch:'+dispatch,body:'核对补充材料 '+stage})).dispatchId)
    }
    return '核对中'
  })
  for (const text of ['调查 issue #79','不需要开新的 Worker，继续 issue #79','请用同一个 Worker 继续处理 issue #79']) {
    await f.send(text)
    await f.drain()
    await f.restart()
  }
  assert.equal(stage,6)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})

test('successful execution with a pending PR and an owner decision remain discoverable without exposing task content',async t=>{
  let stage=0,itemId='',attention='',dispatchId='',quiet=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn,'PRIVATE_RESULT')
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'PRIVATE_TITLE',status:'working'})).id)
      await item(turn,{action:'link',itemId,refs:['example/demo#79'],purpose:'merge'})
      await item(turn,{action:'link',itemId,refs:['other/reference#20'],purpose:'reference'})
      dispatchId=id((await action(turn,'worker_start',{itemId,spec:'PRIVATE_TASK'})).dispatchId)
    } else if (stage===2) {
      const pending=await item(turn,{action:'create',title:'PRIVATE_ENQUIRY',status:'working'})
      attention=id(pending.id)
      await item(turn,{action:'update',itemId:attention,version:pending.version,status:'needs_you',ask:'PRIVATE_QUESTION'})
      quiet=id((await item(turn,{action:'create',title:'PRIVATE_QUIET',status:'planned'})).id)
    } else {
      const prompt=turn.managerInstructions ?? ''
      const result=await invoke(turn,'bot_work_list',{active:true})
      assert.doesNotMatch(prompt,/PRIVATE_|owner-private-id|other\/reference#20/)
      if (stage===3) {
        const [work]=rows(result.work)
        assert.equal(work?.dispatchId,dispatchId)
        assert.equal(work?.status,'succeeded')
        assert.deepEqual(work?.openPullRequests,[])
        assert.deepEqual(work?.pendingPullRequests,['example/demo#79'])
        assert.equal(work?.active,true)
        const active=rows(result.items)
        assert.equal(active[0]?.itemId,attention)
        assert.equal(active[0]?.status,'needs_you')
        assert.ok(active.some(i=>i.itemId===itemId && i.stale))
        assert.ok(active.some(i=>i.itemId===quiet && i.status==='planned' && !i.active))
        assert.ok(prompt.includes(attention) && prompt.includes('example/demo#79'))
        const check=await action(turn,'run_check')
        assert.equal(check.total,0)
        assert.equal(check.needsSelection,true)
        assert.equal(check.complete,false)
        assert.deepEqual(new Set(rows(check.items).map(i=>i.itemId)),new Set([attention,itemId,quiet]))
      } else {
        assert.deepEqual(result.items,[])
        assert.deepEqual(result.work,[])
        assert.ok(!prompt.includes(attention) && !prompt.includes(dispatchId))
      }
    }
    return '核对中'
  })
  await f.send()
  await f.drain()
  f.ws.db.run('UPDATE bot_items SET updatedAt=1 WHERE id=?',itemId)
  await f.restart()
  await f.send('哪些交付还要跟进')
  await f.drain()
  await f.send('@Lead 请概括',f.group)
  await f.drain()
  assert.equal(stage,4)
})

test('multiple first responders see a scoped participant mandate without a second delivery or relay loop',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.match(turn.managerInstructions ?? '',/"responsibility":"own_part"/)
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    assert.ok(!rows((await invoke(turn,'bot_list')).bots).some(b=>b.id===f.dev))
    return turn.bot.id===f.lead?'@QA 请补充，@Dev 请检查':'@Lead 请核对'
  })
  await f.send('@Lead 和 @QA 各自回答，不需要联系 @Dev',f.group)
  await f.drain()
  assert.deepEqual(f.turns.map(x=>x.bot.id).sort(),[f.lead,f.qa].sort())
  assert.equal(f.used(),0)
})

test('active and qualified filters precede pagination and an ambiguous lookup never selects a repository',async t=>{
  let phase=0,first='',other=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) {
      const {itemId}=await action(turn,'run_create',{objective:'核对两个仓库'})
      assert.ok(!itemId)
      const target=id((await item(turn,{action:'create',title:'须交付',status:'working'})).id)
      await item(turn,{action:'link',itemId:target,refs:['a/server#20'],purpose:'merge'})
      first=id((await action(turn,'worker_start',{spec:'调查接口',workRef:'issue:a/server#1',itemId:target})).dispatchId)
      await action(turn,'run_create',{objective:'核查另一仓库',itemId:id((await item(turn,{action:'create',title:'客户端'})).id)})
      other=id((await action(turn,'worker_start',{spec:'调查客户端',workRef:'issue:b/client#1'})).dispatchId)
    } else if (phase===3) {
      const page=await invoke(turn,'bot_work_list')
      assert.equal(rows(page.work).length,50)
      assert.deepEqual(rows((await invoke(turn,'bot_work_list',{after:id(page.next)})).work).map(r=>r.dispatchId),[other,first])
      assert.deepEqual(rows((await invoke(turn,'bot_work_list',{active:true})).work).map(r=>r.dispatchId),[first])
      const both=rows((await invoke(turn,'bot_work_list',{workRef:'issue:1'})).work)
      assert.deepEqual(both.map(r=>r.canContinue),[false,false])
      const exact=rows((await invoke(turn,'bot_work_list',{workRef:'issue:a/server#1'})).work)
      assert.equal(exact[0]?.dispatchId,first)
      assert.equal(exact[0]?.canContinue,true)
      await assert.rejects(invoke(turn,'bot_work_list',{after:randomUUID()}))
    }
    return '核查完毕'
  })
  await f.send()
  await f.drain()
  // A page of completed, unrelated native sessions from a legacy archive.
  for (let n=0;n<50;n++) {
    const session=randomUUID()
    f.ws.db.run(`INSERT INTO worker_sessions(id,chatId,ownerId,source,sourceIdentity,accountId,binding,settings,writable)
      SELECT ?,chatId,ownerId,source,sourceIdentity,accountId,binding,settings,writable FROM worker_sessions
      WHERE id=(SELECT sessionId FROM worker_jobs WHERE id=?)`,session,other)
    f.ws.db.run(`INSERT INTO worker_jobs(id,rootId,batchId,sessionId,key,spec,depth,state)
      SELECT ?,rootId,batchId,?,?,spec,depth,state FROM worker_jobs WHERE id=?`,randomUUID(),session,'archive-'+n,other)
  }
  await f.send('检查历史交付')
  await f.drain()
  assert.equal(phase,3)
})
