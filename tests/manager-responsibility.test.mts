import assert from 'node:assert/strict'
import test from 'node:test'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'
import { itemDelivery } from '../desktop/manager/delivery.mts'
import { item } from './fixtures/manager-github.mts'

for (const group of [false,true]) for (const blocked of [false,true])
  test('two handoffs retain the original obligation and separate private sign-off · group='+group+' blocked='+blocked,async t=>{
    let lead=0,qa=0,dev=0,source='',middle='',last='',goal=''
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.lead && ++lead===1) {
        source=id((await item(turn,{action:'create',title:'仅发起人可见的代号',doneMeans:'私有验收说明',
          commitments:[{criterion:'私有验收说明',source:'manager',reviewer:'manager'}],status:'working'})).id)
        if (blocked) await item(turn,{action:'link',itemId:source,refs:['example/demo#79'],purpose:'merge'})
        const send={to:'bot:QA',type:'handoff',subject:'核对交付',body:'请负责后续交付',requestId:'offer-a',
          ...(!blocked && {itemId:source,acceptance:'核实两端',
            commitments:[{criterion:'核实两端',source:'manager',reviewer:'manager'}]})}
        const receipt=await action(turn,'send',send)
        goal=id(receipt.goalId)
        assert.equal(receipt.itemId,source)
        assert.deepEqual(await action(turn,'send',send),receipt)
        return '移交中'
      }
      if (turn.bot.id!==f.lead) {
        assert.ok(!turn.prompt.includes('仅发起人可见的代号') && !turn.prompt.includes('私有验收说明'))
        assert.ok(!turn.managerInstructions?.includes(source))
        await assert.rejects(item(turn,{action:'get',itemId:source}))
      }
      const check=await action(turn,'run_check')
      const [record]=rows(check.items)
      assert.equal(check.goalId,goal)
      assert.ok(record)
      const current=await item(turn,{action:'get',itemId:id(record.itemId)})
      if (turn.bot.id===f.qa && ++qa===1) {
        middle=id(current.id)
        assert.equal(current.title,'核对交付')
        if (!blocked) assert.equal(current.doneMeans,'核实两端')
        const next=await action(turn,'send',{to:'bot:Dev',type:'handoff',body:'核实发布包',acceptance:'核对签名',
          commitments:[{criterion:'核对签名',source:'manager',reviewer:'manager'}]})
        assert.equal(next.goalId,goal)
        assert.equal(next.itemId,middle)
        return '继续交接'
      }
      if (turn.bot.id===f.dev) {
        dev++
        last=id(current.id)
        await assert.rejects(action(turn,'send',{to:'bot:Lead',type:'handoff',body:'禁止回派'}))
        const signed=await item(turn,{action:'update',itemId:last,version:current.version,status:'done',note:'已核对签名'})
        await action(turn,'handoff_report',{itemId:last,version:signed.version,conclusion:'签名与发布包一致'})
        assert.equal((await action(turn,'run_check')).goalComplete,false)
        return '末端擅自宣布整件事完成 @Lead'
      }
      assert.equal(turn.permission,'read-only')
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      assert.ok(!names(turn).includes('automations_watch_pr'))
      const close={itemId:current.id,version:current.version,reason:'已核对接管回报及本地条件'}
      if (blocked && turn.bot.id===f.lead) {
        assert.equal(check.readyToClose,false)
        await assert.rejects(action(turn,'handoff_review',close),/PR|未通过/)
      } else {
        assert.equal(check.readyToClose,true)
        const signed=await action(turn,'handoff_review',close)
        if (turn.bot.id===f.qa) await action(turn,'handoff_report',{itemId:middle,version:signed.version,conclusion:'两端一致'})
      }
      return turn.bot.id===f.lead?'负责人确认全部交付':'中间人擅自宣布全部交付'
    })
    for (const bot of [f.qa,f.dev]) await f.ws.handle('botConfigure',{id:bot,proactiveDelegation:true})
    await f.send('请安排处理并跟进到验收',group?f.group:f.home)
    await f.drain()
    assert.deepEqual([lead,qa,dev],[2,2,1])
    assert.equal(new Set([source,middle,last]).size,3)
    await f.restart()
    const read=(actor:string,ref:string)=>f.ws.botProfiles.items.get(actor,ref).status
    assert.deepEqual([read(f.lead,source),read(f.qa,middle),read(f.dev,last)],[blocked?'working':'done','done','done'])
    const replies=f.ws.snapshot().messages.map(m=>m.text).join('\n')
    assert.doesNotMatch(replies,/擅自宣布/)
    assert.equal(replies.includes('负责人确认全部交付'),!blocked)
    if (blocked) assert.match(replies,/PR/)
  })

test('a handoff with multiple possible commitments asks for the intended item and keeps other work in scope',async t=>{
  let lead=0,qa=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        const one=await item(turn,{action:'create',title:'交付一'})
        await item(turn,{action:'create',title:'交付二'})
        const args={to:'bot:QA',type:'handoff',body:'请核对交付一'}
        await assert.rejects(action(turn,'send',args),/itemId/)
        await action(turn,'send',{...args,itemId:one.id})
      } else {
        const check=await action(turn,'run_check')
        assert.equal(rows(check.items).length,2)
        assert.equal(check.complete,false)
      }
    } else {
      qa++
      const [local]=rows((await action(turn,'run_check')).items)
      const record=await item(turn,{action:'get',itemId:local?.itemId})
      const closed=await item(turn,{action:'update',itemId:record.id,version:record.version,status:'done',note:'核对完毕'})
      await action(turn,'handoff_report',{itemId:record.id,version:closed.version,conclusion:'已复核第一份'})
    }
    return '所有承诺均已达成'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请安排处理并跟进到验收')
  await f.drain()
  assert.deepEqual([lead,qa],[2,1])
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('所有承诺均已达成')))
})

test('cancelling the source after acceptance fences later dispatch, and the edge survives restart',async t=>{
  let lead=0,qa=0,source='',target=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        const receipt=await action(turn,'send',{to:'bot:QA',type:'handoff',subject:'发布说明',
          body:'请负责交付发布说明',acceptance:'核实签名'})
        source=id(receipt.itemId)
      }
    } else {
      qa++
      const [local]=rows((await action(turn,'run_check')).items)
      target=id(local?.itemId)
      const origin=f.ws.botProfiles.items.get(f.lead,source)
      f.ws.botProfiles.items.update({botId:f.lead,itemId:source,actor:'user',version:origin.version,status:'canceled',reason:'暂停'})
      await assert.rejects(action(turn,'worker_start',{spec:'授权失效后不得执行'}),/取消|关闭|失效/)
    }
    return '已全部交付'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send()
  await f.drain(false)
  assert.equal(qa,1)
  assert.equal(f.jobs().length,0)
  await f.restart()
  assert.ok(f.ws.db.get('SELECT 1 FROM orchestration_handoffs WHERE sourceItem=? AND recipientItem=?',source,target))
  assert.equal(f.ws.botProfiles.items.get(f.lead,source).status,'canceled')
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('已全部交付')))
})

test('an unstarted plan still belongs to the sender when handing off',async t=>{
  let lead=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        await action(turn,'run_create',{objective:'交付包'})
        await action(turn,'task_create',{spec:'必须核对签名'})
        await action(turn,'send',{to:'bot:QA',type:'handoff',body:'请核对发布说明'})
      } else {
        const check=await action(turn,'run_check')
        assert.equal(check.readyToClose,false)
        assert.equal(rows(check.unfinished).length,1)
      }
    } else {
      const [local]=rows((await action(turn,'run_check')).items)
      if (local) await item(turn,{action:'update',itemId:local.itemId,version:local.version,status:'done',note:'核对说明通过'})
    }
    return '看起来全部达成'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send()
  await f.drain()
  assert.equal(lead,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('看起来全部达成')))
})

test('a private assignee without management rights can receive a message but cannot strand a tracked delivery',async t=>{
  let lead=0,qa=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      qa++
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      const [ask]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:ask?.messageId,body:'培训安排已核实'})
      return '收到单次咨询'
    }
    if (++lead===1) {
      const [target]=rows((await invoke(turn,'bot_list')).bots).filter(b=>b.id===f.qa)
      const msg={to:'bot:QA',type:'handoff',body:'核实培训安排'}
      await assert.rejects(action(turn,'send',{...msg,requireReport:true}),/接管|主动委派|验收/)
      assert.equal(target?.canTrackHandoff,false)
      assert.equal(f.ws.db.all('SELECT * FROM orchestration_messages').length,0)
      assert.equal(f.ws.db.all('SELECT * FROM bot_items').length,0)
      assert.equal(f.used(),0)
      await assert.rejects(action(turn,'send',msg),/接管|主动委派|验收/)
      assert.equal(f.used(),0)
      await action(turn,'send',{...msg,type:'question'})
    }
    return '处理培训'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:false})
  await f.send()
  await f.drain()
  assert.deepEqual([lead,qa],[2,1])
})

test('group handoff capability reflects item write permission before and during dispatch',async t=>{
  let lead=0
  const f=await managerFixture(t,async turn=>{
    assert.equal(turn.bot.id,f.lead)
    lead++
    const available=async()=>rows((await invoke(turn,'bot_list')).bots).find(row=>row.id===f.qa)?.canTrackHandoff
    assert.equal(await available(),true)
    await f.ws.handle('setComposerSettings',{chatId:f.group,botId:f.qa,permission:'read-only'})
    assert.equal(await available(),false)
    await assert.rejects(action(turn,'send',{to:'bot:QA',type:'handoff',requireReport:true,body:'核实培训安排'}),/接管|主动委派|验收/)
    assert.equal(f.ws.db.all('SELECT * FROM orchestration_messages').length,0)
    assert.equal(f.ws.db.all('SELECT * FROM bot_items').length,0)
    assert.equal(f.used(),0)
    return '请确认接管权限'
  })
  await f.send('@Lead 请安排培训',f.group)
  await f.drain()
  assert.equal(lead,1)
})

test('a named group participant can sign off only the work they transferred',async t=>{
  let lead=0,dev=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      assert.ok(!names(turn).includes('orchestration_handoff_review'))
      return '独立说明'
    }
    if (turn.bot.id===f.lead && ++lead===1) {
      await action(turn,'send',{to:'bot:Dev',type:'handoff',requireReport:true,body:'核实培训安排'})
      return '已安排'
    }
    const check=await action(turn,'run_check')
    const {itemId,version}=rows(check.items)[0]!
    if (turn.bot.id===f.dev) {
      dev++
      const result=await item(turn,{action:'update',itemId,version,status:'done',note:'已复核'})
      await action(turn,'handoff_report',{itemId,version:result.version,conclusion:'培训下周一举行'})
    } else {
      assert.equal(rows(check.handoffs)[0]?.conclusion,'培训下周一举行')
      await action(turn,'handoff_review',{itemId,version,reason:'接管方已提交日期'})
      assert.equal((await action(turn,'run_check')).goalComplete,true)
    }
    return '已核对培训日期'
  })
  await f.send('@Lead 和 @QA 分别核对培训',f.group)
  await f.drain()
  assert.deepEqual([lead,dev],[2,1])
})

for (const deliver of [false,true]) test('tracked handoff returns a private-safe conclusion even without the report flag · '+deliver,async t=>{
  let lead=0,qa=0,source='',target='',blocked=false
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        source=id((await item(turn,{action:'create',title:'复算数量',status:'working'})).id)
        await action(turn,'send',{type:'handoff',to:'bot:QA',itemId:source,body:'复算归档数量'})
      } else {
        const check=await action(turn,'run_check')
        const [edge]=rows(check.handoffs)
        const sign=()=>action(turn,'handoff_review',{itemId:source,version:rows(check.items)[0]?.version,reason:'已核实归档数量'})
        assert.equal(edge?.requireReport,true)
        assert.equal(edge?.conclusion,deliver?'共 37 份，按两页相加':undefined)
        if(deliver) await sign()
        else {
          await assert.rejects(sign())
          blocked=true
        }
        return '已正式签收'
      }
    } else {
      const check=await action(turn,'run_check')
      const [local]=rows(check.items)
      if (++qa===1) {
        target=id(local?.itemId)
        const row=await item(turn,{action:'update',itemId:target,status:'done',version:local?.version,note:'PRIVATE_NOTE'})
        if (deliver) await action(turn,'handoff_report',{itemId:target,version:row.version,conclusion:'共 37 份，按两页相加'})
      }
      return 'PRIVATE_DRAFT'
    }
    return '移交中'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send()
  await f.drain()
  assert.equal(lead,2)
  assert.equal(blocked,!deliver)
  assert.equal(itemDelivery(f.ws.db,source).complete,deliver)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('PRIVATE_')))
  assert.equal(f.ws.snapshot().messages.some(m=>m.text.includes('已正式签收')),deliver)
})

for (const group of [false,true]) test('sender can deliberately resume its unsent plan from the same item after a handoff · '+group,async t=>{
  let lead=0,runId='',taskId='',source='',checked=false
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'签名无误')
      return '已核对签名'
    }
    if (turn.bot.id===f.qa) {
      const local=rows((await action(turn,'run_check')).items)[0]!
      await assert.rejects(action(turn,'run_show',{runId}))
      const reviewed=await item(turn,{action:'update',itemId:local.itemId,version:local.version,status:'done',note:'发布说明已复核'})
      await action(turn,'handoff_report',{itemId:local.itemId,version:reviewed.version,conclusion:'发布说明已复核'})
      return '说明通过'
    }
    assert.equal(turn.bot.id,f.lead)
    if (++lead===1) {
      runId=id((await action(turn,'run_create',{objective:'核实签名并查发布说明'})).runId)
      taskId=id((await action(turn,'task_create',{spec:'核对签名'})).taskId)
      source=id((await action(turn,'send',{to:'bot:QA',type:'handoff',body:'请核实发布说明'})).itemId)
    } else if (lead===2) {
      assert.ok(!names(turn).includes('orchestration_run_use'))
      assert.equal((await action(turn,'run_check')).readyToClose,false)
    } else if (lead===3) {
      await assert.rejects(action(turn,'run_use',{runId}))
      return '无关答复'
    } else if (lead===4) {
      const previous=await action(turn,'run_show',{runId})
      assert.equal(previous.itemId,source)
      assert.equal(previous.resumable,true)
      assert.equal(f.jobs().length,0)
      await assert.rejects(action(turn,'worker_start',{taskId}))
      await action(turn,'run_use',{runId})
      assert.equal((await action(turn,'worker_start',{taskId})).itemId,source)
    } else {
      const actual=await item(turn,{action:'get',itemId:source})
      await item(turn,{action:'update',itemId:source,version:actual.version,status:'done',note:'已复核签名和接管结果'})
      assert.equal((await action(turn,'run_check')).goalComplete,true)
      checked=true
    }
    return '核对'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  const chat=group?f.group:f.home
  await f.send('请安排说明核验',chat)
  await f.drain()
  assert.equal(lead,2)
  await f.restart()
  await f.send('解释常见格式',chat)
  await f.drain()
  await f.ws.handle('botItemComment',{id:f.lead,itemId:source,text:'沿原计划继续核对签名并完成验收'})
  await f.drain()
  assert.equal(checked,true)
  assert.equal(f.jobs().length,1)
})
