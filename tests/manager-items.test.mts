import assert from 'node:assert/strict'
import test from 'node:test'
import { isRecord } from '../shared/guards.mts'
import { action, done, id, invoke, managerFixture, rows, worker, type Turn } from './fixtures/project-manager.mts'

async function item(turn:Turn,args:Record<string,unknown>) {
  assert.ok(turn.itemTool)
  const value=await turn.itemTool.call(args)
  assert.ok(isRecord(value))
  return value
}

for (const route of ['run','dispatch','link']) test(route+' connects an item, work and PR, then allows the verified owner to conclude',async t=>{
  let itemId='',dispatchId='',taskId='',runId=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.ok(!turn.itemTool)
      await done(turn,'复现记录在测试日志第 27 行')
    } else if (!dispatchId) {
      const initial=await item(turn,{action:'create',title:'导出卡顿',doneMeans:'复现记录',
        commitments:[{criterion:'复现记录',source:'report',reviewer:'manager'}],status:'planned'})
      itemId=id(initial.id)
      const run=await action(turn,'run_create',{objective:'检查复现',...(route==='run' && {itemId:'#'+initial.number})})
      runId=id(run.runId)
      const args={runId,spec:'复现',acceptance:'复现记录',evidenceSource:'report',requestId:'start',...(route==='dispatch' && {itemId})}
      const start=await action(turn,'worker_start',args)
      dispatchId=id(start.dispatchId)
      taskId=id(start.taskId)
      assert.deepEqual(await action(turn,'worker_start',args),start)
      if (route!=='link') {
        assert.equal(start.itemId,itemId)
        assert.equal((await item(turn,{action:'get',itemId})).status,'working')
      }
      const link={action:'link',itemId,purpose:'reference',refs:['dispatch:'+dispatchId,'https://github.com/example/demo/pull/79']}
      const linked=await item(turn,link)
      assert.equal((await item(turn,link)).version,linked.version)
      await assert.rejects(item(turn,{action:'update',itemId,version:linked.version,status:'done',note:'too early'}))
    } else {
      const current=await item(turn,{action:'get',itemId})
      assert.deepEqual(rows(current.links).map(l=>l.ref),[dispatchId,'example/demo#79'])
      const [row]=rows((await invoke(turn,'bot_work_list')).work)
      assert.equal(row?.itemId,itemId)
      assert.deepEqual(row?.references,['example/demo#79'])
      assert.deepEqual(row?.pullRequests,[])
      assert.equal(row?.runId,runId)
      await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'还没验收'}))
      await action(turn,'worker_read',{dispatchId})
      await action(turn,'task_review',{taskId,dispatchId,checks:[{criterion:1,evidenceIndex:1,quote:'line 27',reason:'已核对第 27 行'}],reason:'第 27 行与复现记录一致',verdict:'accept'})
      const pending=await action(turn,'run_check')
      assert.equal(pending.readyToClose,false)
      assert.deepEqual(rows(pending.candidates).map(p=>p.pr),['pr:79'])
      await action(turn,'pr_decide',{itemId,pr:'pr:79',resolvedPr:'example/demo#79',purpose:'reference',reason:'已核对完整仓库，只以复现记录作为交付'})
      assert.equal((await action(turn,'run_check')).readyToClose,true)
      assert.equal((await action(turn,'run_check')).complete,false)
      const verified=await item(turn,{action:'get',itemId})
      await item(turn,{action:'update',itemId,version:verified.version,status:'done',note:'已核查复现日志'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return '已处理'
  })
  await f.send('跟进 PR #79')
  await f.drain()
  await f.restart()
  const saved=f.ws.botProfiles.items.get(f.lead,itemId)
  assert.equal(saved.status,'done')
  assert.equal(saved.links.length,2)
  assert.ok(saved.links.some(l=>l.kind==='dispatch' && l.ref===dispatchId && l.chatId===f.home && l.state==='succeeded'))
  assert.equal(f.jobs().length,1)
})

test('follow-ups keep their item, reject rebinding and roll back partial starts',async t=>{
  let itemId='',other='',original='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++phase===1) {
      itemId=id((await item(turn,{action:'create',title:'一'})).id)
      other=id((await item(turn,{action:'create',title:'二'})).id)
      original=id((await action(turn,'worker_start',{itemId,spec:'核实记录'})).dispatchId)
    } else if (phase===3) {
      const send={to:'dispatch:'+original,body:'补充复现'}
      await assert.rejects(action(turn,'send',{...send,itemId:other}),/事项/)
      assert.equal(f.jobs().length,1)
      assert.equal(f.used(),0)
      const follow=await action(turn,'send',send)
      assert.equal(follow.itemId,itemId)
      await assert.rejects(item(turn,{action:'link',itemId:other,refs:['dispatch:'+follow.dispatchId]}))
    } else if (phase===5) {
      await assert.rejects(action(turn,'worker_start',{itemId,spec:'错误的聊天'}))
      assert.equal(f.used(),0)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  await f.send('继续工作')
  await f.drain()
  await f.send('@Lead 处理',f.group)
  await f.drain()
  assert.equal(phase,5)
  assert.equal(f.jobs().length,2)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).links.length,2)
  assert.equal(f.ws.botProfiles.items.get(f.lead,other).links.length,0)
})

test('an implicit Run inherits its first item and every dependent delivery without prematurely closing it',async t=>{
  let itemId='',dispatchId='',step='',stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      itemId=id((await item(turn,{action:'create',title:'有依赖的交付'})).id)
      const a=await action(turn,'worker_start',{itemId,spec:'调查'})
      assert.equal((await action(turn,'run_current')).itemId,itemId)
      dispatchId=id(a.dispatchId)
      step=id((await action(turn,'task_create',{spec:'复核',deps:[a.taskId]})).taskId)
    } else if (stage===2) {
      const current=await item(turn,{action:'get',itemId})
      await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'漏掉后续步骤'}),/关联工作/)
      assert.equal((await action(turn,'worker_start',{taskId:step,mode:'verify'})).itemId,itemId)
    } else {
      const current=await item(turn,{action:'get',itemId})
      const refs=rows(current.links).map(r=>r.ref)
      assert.equal(refs.length,2)
      assert.ok(refs.includes(dispatchId))
      await item(turn,{action:'update',itemId,version:current.version,status:'done',note:'全部完成'})
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
})

test('resume one worker by a linked PR or item number, excluding unrelated references',async t=>{
  let first='',latest='',stage=0,num=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) await done(turn)
    else if (++stage===1) {
      const entry=await item(turn,{action:'create',title:'修复导出'})
      num=Number(entry.number)
      first=id((await action(turn,'worker_start',{spec:'排查',itemId:entry.id})).dispatchId)
      await item(turn,{action:'link',itemId:entry.id,refs:['example/demo#91']})
    } else if (stage===3 || stage===5) {
      const ref=stage===3?'pr:91':'item:'+num
      const target=stage===3?first:latest
      assert.ok(turn.managerInstructions?.includes('dispatch:'+target))
      const matching=rows((await invoke(turn,'bot_work_list',{workRef:ref})).work).filter(r=>r.canContinue)
      assert.deepEqual(matching.map(r=>r.dispatchId),[target])
      latest=id((await action(turn,'send',{to:'dispatch:'+target,body:'补充 '+ref})).dispatchId)
    } else if (stage===7) {
      assert.ok(!turn.managerInstructions?.includes('dispatch:'+latest))
      await assert.rejects(action(turn,'send',{to:'dispatch:'+latest,body:'不相干'}))
    }
    return 'ok'
  })
  for (const text of ['检查 issue #79','继续 PR #91','继续事项 #','看看 PR #92']) {
    await f.send(text.endsWith('#')?text+num:text)
    await f.drain()
  }
  assert.equal(stage,7)
  assert.equal(f.jobs().length,3)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
})
