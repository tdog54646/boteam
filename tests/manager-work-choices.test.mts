import assert from 'node:assert/strict'
import test from 'node:test'
import { readBotConfig, changeBotConfig } from '../desktop/bot-config.mts'
import { action, done, managerFixture, names, worker } from './fixtures/project-manager.mts'

test('an owner can change code and question preferences independently and retain them over restart',async t=>{
  const f=await managerFixture(t,()=>'收到')
  const turn=async()=>{
    await f.send('本次工作按照我的偏好安排')
    await f.drain()
    return f.turns.at(-1)!
  }
  const first=await turn()
  assert.match(first.managerInstructions ?? '',/交给 Worker/)
  assert.match(first.itemTool?.instructions ?? '',/用 needs_you/)
  await f.ws.handle('botConfigure',{id:f.lead,codeWork:'self',questions:'chat'})
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:2})
  await f.restart()
  const current=await turn()
  assert.match(current.managerInstructions ?? '',/亲自处理仓库/)
  assert.doesNotMatch(current.managerInstructions ?? '',/交给 Worker|避免先自己翻查仓库/)
  assert.match(current.itemTool?.instructions ?? '',/聊天里直接提问/)
  assert.doesNotMatch(current.itemTool?.instructions ?? '',/用 needs_you，并通过/)
  assert.ok(names(current).includes('orchestration_worker_start'))
  const get=(id:string)=>f.ws.snapshot().bots.find(b=>b.id===id)
  assert.equal(get(f.lead)?.questions,'chat')
  assert.equal(get(f.lead)?.codeWork,'self')
  assert.notEqual(get(f.qa)?.questions,'chat')
  assert.notEqual(get(f.qa)?.codeWork,'self')
  await f.ws.handle('botConfigure',{id:f.lead,codeWork:'workers'})
  const next=await turn()
  assert.match(next.managerInstructions ?? '',/交给 Worker/)
  assert.match(next.itemTool?.instructions ?? '',/聊天里直接提问/)
})

test('a requested Worker still reports to the right owner with their own question preference',async t=>{
  let stages=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.doesNotMatch(turn.managerInstructions ?? '',/亲自处理仓库/)
      await done(turn)
    } else {
      assert.match(turn.managerInstructions ?? '',/亲自处理仓库/)
      assert.match(turn.itemTool?.instructions ?? '',/聊天里直接提问/)
      if (!stages++) await action(turn,'worker_start',{spec:'检查导出'})
    }
    return '已核对'
  })
  await f.ws.handle('botConfigure',{id:f.lead,codeWork:'self',questions:'chat'})
  await f.send('这一次请用 Worker 查看导出仓库')
  await f.drain()
  assert.equal(stages,2)
})

test('invalid work preferences fail closed and cannot override collaboration flags',()=>{
  const config=readBotConfig('{"proactiveDelegation":false}')
  const changed=changeBotConfig(config,{id:'bot',codeWork:'workers',questions:'chat'})
  assert.equal(changed.proactiveDelegation,false)
  assert.equal(readBotConfig('{"codeWork":"always"}').paused,true)
  assert.equal(readBotConfig('{"questions":"external"}').proactiveDelegation,false)
  for (const key of ['codeWork','questions'])
    assert.throws(()=>changeBotConfig(config,{id:'bot',[key]:'invalid'}))
})
