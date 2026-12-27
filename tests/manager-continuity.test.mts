import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, managerFixture, worker } from './fixtures/project-manager.mts'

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
