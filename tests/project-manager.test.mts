import test from 'node:test'
import { reportDelivery, signDelivery } from './fixtures/handoff.mts'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { action, done, id, invoke, managerFixture, names, rows, worker } from './fixtures/project-manager.mts'

test('a private manager can discover live capabilities without delegation phrases or leaking account details',async t=>{
  const f=await managerFixture(t,async turn=>{
    assert.equal(turn.bot.id,f.lead)
    assert.ok(turn.managerInstructions)
    assert.equal(turn.reviewDelegation,undefined)
    assert.ok(!names(turn).includes('worker_plan'))
    const {bots}=await invoke(turn,'bot_list')
    assert.equal(rows(bots).find(b=>b.self)?.id,f.lead)
    assert.equal(rows(bots).find(b=>b.id===f.qa)?.specialty,null)
    assert.equal(rows(bots).find(b=>b.id===f.qa)?.publicRole,'')
    assert.ok(!JSON.stringify(bots).includes('owner-private-id'))
    const docs=await f.create('Docs')
    assert.ok(rows((await invoke(turn,'bot_list')).bots).some(b=>b.id===docs))
    const addresses=rows((await invoke(turn,'bot_chats',{bot:docs})).chats)
    assert.equal(addresses[0]?.to,'bot:'+docs)
    assert.ok(!JSON.stringify(addresses).includes(f.home))
    await f.ws.handle('botConfigure',{id:docs,paused:true})
    await assert.rejects(action(turn,'send',{to:'bot:'+docs,type:'question',body:'check'}))
    assert.ok(rows((await invoke(turn,'bot_list')).bots).find(b=>b.id===docs)?.paused)
    for (const name of ['repo_list','worktree_ps','bot_work_list','skills_get']) {
      const result=await invoke(turn,name)
      assert.ok(!JSON.stringify(result).includes(f.root))
    }
    return '只需解释'
  })
  await f.send('这个报错是什么意思')
  await f.drain()
  assert.equal(f.turns.length,1)
  assert.equal(f.used(),0)
  await assert.rejects(invoke(f.turns[0]!,'bot_list'))
})

test('runs, receipts, dependencies, gates and blind review advance only on explicit MCP decisions',async t=>{
  let phase=0,runId='',a='',b='',c='',gate=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.permission,'read-only')
      assert.equal(turn.reviewDelegation,undefined)
      assert.ok(!names(turn).includes('orchestration_worker_start'))
      if (phase>1) {
        assert.ok(turn.prompt.includes('步骤已完成 '+(phase-1)))
        assert.ok(!turn.prompt.includes('步骤已完成 '+(phase-2)))
      }
      await done(turn,'步骤已完成 '+phase)
      return '私人原始输出 @QA'
    }
    assert.ok(!turn.prompt.includes('私人原始输出'))
    phase++
    if (phase===1) {
      const create={objective:'排查导出问题',requestId:'test-run'}
      const run=await action(turn,'run_create',create)
      runId=id(run.runId)
      assert.deepEqual(await action(turn,'run_create',create),run)
      await assert.rejects(action(turn,'run_create',{...create,objective:'其他任务'}))
      assert.deepEqual((await action(turn,'request_show',{requestId:create.requestId})).receipt,run)
      a=id((await action(turn,'task_create',{spec:'调查'})).taskId)
      b=id((await action(turn,'task_create',{spec:'验证',deps:[a]})).taskId)
      c=id((await action(turn,'task_create',{spec:'独立复核',deps:[b]})).taskId)
      gate=id((await action(turn,'gate_create',{taskId:c,question:'验证已经通过？'})).gateId)
      assert.deepEqual(rows((await action(turn,'task_list',{ready:true})).tasks).map(r=>r.taskId),[a])
      assert.equal(f.jobs().length,0)
      await assert.rejects(action(turn,'worker_start',{taskId:b}))
      const start=await action(turn,'worker_start',{taskId:a,requestId:'start-a',name:'diagnose'})
      assert.equal(start.runId,runId)
      assert.deepEqual(await action(turn,'worker_start',{requestId:'start-a',taskId:a,name:'diagnose'}),start)
      await assert.rejects(action(turn,'worker_start',{taskId:a,requestId:'duplicate'}))
      return '已安排调查'
    }
    assert.ok(turn.threadId)
    assert.equal(f.jobs().length,phase-1)
    assert.equal((await action(turn,'run_current')).runId,runId)
    if (phase===2) {
      assert.deepEqual(rows((await action(turn,'task_list',{ready:true})).tasks).map(r=>r.taskId),[b])
      await action(turn,'worker_start',{taskId:b,mode:'verify'})
      return '正在验证'
    }
    if (phase===3) {
      assert.deepEqual(rows((await action(turn,'task_list',{ready:true})).tasks),[])
      await assert.rejects(action(turn,'worker_start',{taskId:c}))
      await action(turn,'gate_resolve',{gateId:gate,decision:'通过',allow:true,evidence:'已检查测试报告'})
      await action(turn,'worker_start',{taskId:c,mode:'review'})
      return '正在复核'
    }
    assert.equal(phase,4)
    return '完成验收'
  })
  await f.send('先调查，再测试，最后独立复核',f.group)
  await f.drain()
  assert.equal(phase,4)
  assert.equal(f.used(),3)
  assert.equal(f.turns.length,7)
  const cards=f.ws.snapshot().tasks.flatMap(t=>t.workers?.jobs ?? [])
  assert.deepEqual(cards.find(job=>job.task==='验证')?.dependsOn,['diagnose'])
  assert.equal(new Set(f.jobs().map(r=>r.sessionId)).size,3)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,7)
})

test('a private mention can be semantic, paired questions use the original thread and status is passive',async t=>{
  const resume=Promise.withResolvers<void>()
  let asked=false,answered=0
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead) {
      assert.equal(turn.permission,'read-only')
      assert.ok(!names(turn).includes('bot_list'))
      const mail=rows((await action(turn,'inbox',{pending:true})).messages)
      assert.equal(mail.length,1)
      await assert.rejects(action(turn,'reply',{messageId:'forged',body:'no'}))
      if (turn.bot.id===f.dev) await Promise.race([resume.promise,delay(5000,undefined,{ref:false})])
      const args={messageId:mail[0]!.messageId,body:turn.bot.name+' 正式答复'}
      const reply=await action(turn,'reply',args)
      assert.deepEqual(await action(turn,'reply',args),reply)
      answered++
      return '无关原生输出'
    }
    if (!asked) {
      asked=true
      assert.ok(!turn.prompt.includes('本轮由你直接回答'))
      await invoke(turn,'bot_list')
      await assert.rejects(action(turn,'send',{type:'status',to:'bot:QA',body:'已收到'}),/事项/)
      assert.equal(f.ws.db.all("SELECT * FROM orchestration_messages WHERE type='status'").length,0)
      assert.equal(f.used(),0)
      const args={type:'question',to:'bot:QA',body:'请只给建议',requestId:'consult'}
      const [a,b]=await Promise.all([action(turn,'send',args),action(turn,'send',args)])
      assert.deepEqual(a,b)
      await assert.rejects(action(turn,'send',{...args,body:'改问其他问题'}))
      await assert.rejects(action(turn,'send',{...args,requestId:'another'}))
      await action(turn,'send',{type:'question',to:'bot:Dev',body:'你认为呢？'})
      return '已咨询'
    }
    if (turn.managerInstructions?.includes('"wake":"progress"')) {
      resume.resolve()
      assert.match(turn.prompt,/QA 正式答复/)
      assert.doesNotMatch(turn.prompt,/无关原生输出|Dev 正式答复/)
      return '只在内部跟进'
    }
    assert.equal(answered,2)
    assert.ok(turn.threadId)
    const peek=rows((await action(turn,'check',{peek:true})).messages)
    assert.deepEqual(peek.map(m=>m.body).sort(),['Dev 正式答复','QA 正式答复'])
    const batch=await action(turn,'check',{requestId:'read-replies'})
    assert.deepEqual(await action(turn,'check',{requestId:'read-replies'}),batch)
    assert.deepEqual((await action(turn,'check')).messages,[])
    assert.equal(rows((await action(turn,'inbox')).messages).length,2)
    return '综合答复'
  })
  await f.send('@QA 和 Dev 怎么看？')
  await f.drain()
  assert.equal(f.turns.length,5)
  assert.equal(f.turns.filter(t=>t.managerInstructions?.includes('"wake":"progress"')).length,1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,0)
  assert.equal(f.used(),2)
  assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.lead)
})

test('group handoff cannot return to an ancestor, old owners only relay, final @ only wakes fresh members',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead && !turn.threadId) {
      await action(turn,'send',{to:'bot:'+f.dev,type:'handoff',body:'接管交付'})
      await assert.rejects(action(turn,'worker_start',{spec:'不能并行执行'}))
      return '已请 @Dev 接管'
    }
    if (turn.bot.id===f.dev) {
      assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.dev)
      await assert.rejects(action(turn,'send',{to:'bot:'+f.lead,type:'handoff',body:'不能返派'}))
      await reportDelivery(turn,'核验通过')
      return '未经签收的草稿 @QA'
    }
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    assert.equal(turn.permission,'read-only')
    if (turn.bot.id===f.qa) return '好的 @Lead'
    assert.equal(await signDelivery(turn),'核验通过')
    return '做完了，请 @QA 补充'
  })
  await f.send('@Lead 请让开发负责',f.group)
  await f.drain()
  assert.deepEqual(f.turns.map(t=>t.bot.name).sort(),['Dev','Lead','Lead','QA'])
  assert.equal(f.used(),2)
})

test('independent starts, progress, asks and nested joins keep the same root with concurrency one',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (names(turn).includes('orchestration_reply')) {
      const asks=rows((await action(turn,'inbox',{pending:true})).messages)
      assert.equal(asks.length,1)
      await action(turn,'reply',{messageId:asks[0]!.messageId,body:'仅离线'})
      return '已回答'
    }
    if (worker(turn)) {
      const name=turn.bot.name
      if (name.includes('outer') && !turn.threadId) {
        await assert.rejects(action(turn,'worker_start',{spec:'调查导出',allowChildren:true}))
        await action(turn,'worker_start',{spec:'核对数据',name:'inner'})
        await assert.rejects(done(turn,'不能提前结束'))
        return '等下级'
      }
      if (name.includes('inner') && !turn.threadId) {
        await action(turn,'task_update',{note:'收集输入'})
        await action(turn,'ask',{question:'核验范围？',options:['仅离线','暂缓']})
        return '等答复'
      }
      if (name.includes('inner')) assert.match(turn.prompt,/仅离线/)
      if (name.includes('outer')) assert.match(turn.prompt,/inner 成功/)
      await assert.rejects(action(turn,'send',{to:'coordinator',type:'worker_done',dispatchId:'forged',body:'x',outcome:'succeeded'}))
      await done(turn,name+' 成功')
      return '未授权信息'
    }
    if (!turn.threadId) {
      await Promise.all([action(turn,'worker_start',{spec:'调查导出',allowChildren:true,name:'outer'}),
        action(turn,'worker_start',{spec:'独立核验',name:'peer'})])
      assert.equal(f.jobs().length,2)
      return '两项已提交'
    }
    if (turn.managerInstructions?.includes('"wake":"progress"')) {
      assert.match(turn.prompt,/peer 成功/)
      assert.doesNotMatch(turn.prompt,/outer 成功/)
      return '继续等待嵌套结果'
    }
    assert.match(turn.prompt,/outer 成功/)
    assert.match(turn.prompt,/peer 成功/)
    return '全部完成'
  },{concurrency:1})
  await f.send()
  await f.drain()
  assert.equal(f.used(),3)
  const progress=f.turns.filter(turn=>turn.managerInstructions?.includes('"wake":"progress"'))
  assert.ok(progress.length<=1)
  assert.equal(f.turns.length-progress.length,8)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','succeeded','succeeded'])
})

test('same-root corrections and a later user follow-up queue on one real thread, blind reviews always start fresh',async t=>{
  let phase=0,first='',second='',thread=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (thread && phase!==6) assert.equal(turn.threadId,thread)
      if (phase===6) assert.equal(turn.threadId,null)
      thread=f.ws.db.required<{threadId:string}>('SELECT threadId FROM threads WHERE botId=?',turn.bot.id).threadId
      await done(turn)
      return '完成'
    }
    phase++
    if (phase===1) first=id((await action(turn,'worker_start',{spec:'查根因'})).dispatchId)
    if (phase===2) {
      const next=await action(turn,'send',{to:'dispatch:'+first,type:'handoff',body:'也核对日志'})
      second=id(next.dispatchId)
      assert.equal(next.priorDispatchId,first)
    }
    if (phase===4) {
      const work=rows((await invoke(turn,'bot_work_list')).work)
      assert.equal(work.find(w=>w.dispatchId===second)?.canContinue,true)
      await action(turn,'send',{to:'dispatch:'+second,body:'跟进新的证据'})
    }
    if (phase===6) {
      await assert.rejects(action(turn,'send',{to:'dispatch:'+second,body:'不能复用'}))
      await action(turn,'worker_start',{spec:'独立看一下',mode:'review'})
    }
    return '已核实'
  })
  await f.send()
  await f.drain()
  assert.equal(phase,3)
  assert.equal(f.used(),2)
  await f.restart()
  await f.send('又卡住了')
  await f.drain()
  assert.equal(phase,5)
  assert.equal(f.used(),1)
  assert.equal(f.jobs().length,3)
  await f.send('请做独立盲审')
  await f.drain()
  assert.equal(phase,7)
})

for (const group of [false,true]) test((group?'group':'private')+' consultations and workers in one turn produce one summary with each report once',async t=>{
  let wakes=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn,'来自执行者的回执')
      return '底层消息'
    }
    if (turn.bot.id===f.qa) {
      const [question]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:question?.messageId,body:'真正的咨询证据'})
      return '无关说明'
    }
    if (!turn.threadId) {
      await action(turn,'worker_start',{spec:'只读核对'})
      await action(turn,'send',{to:'bot:'+f.qa,type:'question',body:'是否正常？'})
      return '正在核验'
    }
    if (turn.managerInstructions?.includes('"wake":"progress"')) {
      assert.doesNotMatch(turn.prompt,/无关说明|底层消息/)
      return '内部跟进'
    }
    wakes++
    assert.equal(turn.prompt.match(/真正的咨询证据/g)?.length,1)
    assert.equal(turn.prompt.match(/来自执行者的回执/g)?.length,1)
    assert.doesNotMatch(turn.prompt,/无关说明|底层消息/)
    const inbox=rows((await action(turn,'inbox')).messages)
    assert.ok(inbox.some(m=>m.body==='真正的咨询证据'))
    return '汇总一次'
  })
  await f.send('查一下',group?f.group:f.home)
  await f.drain()
  assert.equal(wakes,1)
  assert.equal(f.used(),2)
  const progress=f.turns.filter(t=>t.managerInstructions?.includes('"wake":"progress"'))
  assert.ok(progress.length<=1)
  assert.equal(f.turns.length-progress.length,4)
})

for (const group of [false,true]) test((group?'group':'private')+' handoff waits for the last verified result across multiple waves',async t=>{
  let stage=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
      return '内部'
    }
    if (turn.bot.id===f.lead) {
      if (!turn.threadId) {
        await action(turn,'send',{to:'bot:Dev',type:'handoff',body:'你负责交付'})
        return '移交'
      }
      assert.equal(stage,3)
      assert.equal(await signDelivery(turn),'最终核验')
      assert.ok(!names(turn).includes('orchestration_send'))
      return '转达'
    }
    stage++
    if (stage<3) {
      await action(turn,'worker_start',{spec:'阶段'+stage})
      return '阶段安排'+stage
    }
    await reportDelivery(turn,'最终核验')
    return '最终核验'
  })
  await f.ws.handle('botConfigure',{id:f.dev,proactiveDelegation:true})
  await f.send('帮忙跟进',group?f.group:f.home)
  await f.drain()
  assert.equal(f.turns.length,7)
  assert.equal(f.used(),3)
})

test('multiple public addressees answer directly without a manager and only invite a fresh relay once',async t=>{
  const f=await managerFixture(t,turn=>{
    assert.ok(!names(turn).includes('orchestration_worker_start'))
    assert.ok(!names(turn).includes('orchestration_run_create'))
    assert.ok(names(turn).includes('orchestration_send'))
    if (turn.bot.id===f.dev) {
      assert.match(turn.managerInstructions || '',/· relay/)
      assert.equal(turn.permission,'read-only')
      return '补充 @Lead'
    }
    assert.match(turn.managerInstructions || '',/· participant/)
    return '请 @Dev 补充'
  })
  await f.send('@Lead 和 @QA 各自回答',f.group)
  await f.drain()
  assert.equal(f.turns.filter(turn=>turn.bot.id===f.dev).length,1)
  assert.equal(f.turns.length,3)
  assert.equal(f.used(),1)
})

for (const scenario of ['single','parallel','partial']) test('group consultations deliver each typed answer once without a public quote · '+scenario,async t=>{
  const resume=Promise.withResolvers<void>()
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id!==f.lead) {
      const [question]=rows((await action(turn,'inbox',{pending:true})).messages)
      if (turn.bot.id===f.dev) await Promise.race([resume.promise,delay(5000,undefined,{ref:false})])
      if (turn.bot.id!==f.dev || scenario!=='partial')
        await action(turn,'reply',{messageId:question?.messageId,body:turn.bot.name+' 正式答复 @Dev'})
      return turn.bot.id===f.qa?'':'无关原生输出'
    }
    if (!turn.threadId) {
      await action(turn,'send',{to:'bot:QA',type:'question',body:'核查边界'})
      if (scenario!=='single') await action(turn,'send',{to:'bot:Dev',type:'question',body:'核查实现'})
      return '等候顾问意见'
    }
    if (turn.managerInstructions?.includes('"wake":"progress"')) {
      resume.resolve()
      assert.match(turn.prompt,/QA 正式答复 @Dev/)
      assert.doesNotMatch(turn.prompt,/无关原生输出|Dev 正式答复/)
      return '只在内部跟进'
    }
    assert.equal(turn.prompt.match(/QA 正式答复 @Dev/g)?.length,1)
    assert.equal(turn.prompt.match(/Dev 正式答复 @Dev/g)?.length ?? 0,scenario==='parallel'?1:0)
    assert.doesNotMatch(turn.prompt,/无关原生输出|咨询未完成/)
    if (scenario==='partial') assert.match(turn.prompt,/尚未按原消息编号答复/)
    return '综合结论'
  })
  await f.send('请给出建议',f.group)
  await f.drain(scenario!=='partial')
  assert.equal(f.turns.length,scenario==='single'?3:5)
  assert.equal(f.turns.filter(t=>t.managerInstructions?.includes('"wake":"progress"')).length,scenario==='single'?0:1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM messages WHERE text='只在内部跟进'").n,0)
  const summary=f.ws.db.required<{author:string;text:string;replyToMessageId:string|null}>(`SELECT m.* FROM group_reviews r
    JOIN tasks t ON t.id=r.resumeTaskId JOIN messages m ON m.id=t.messageId`)
  assert.equal(summary.author,'system')
  assert.equal(summary.replyToMessageId,null)
  assert.match(summary.text,scenario==='parallel'?/有效答复 2 份/:/有效答复 1 份/)
  assert.doesNotMatch(summary.text,/正式答复|无关原生输出/)
})

test('same-root aliases and later roots keep the original work reference through an unnumbered follow-up',async t=>{
  let phase=0,latest=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      if (phase>1) assert.ok(turn.threadId)
      await done(turn)
    } else if (++phase===1) latest=id((await action(turn,'worker_start',{spec:'调查',mode:'verify'})).dispatchId)
    else if ([3,4,6,8].includes(phase)) {
      const work=rows((await invoke(turn,'bot_work_list',{workRef:'pr:72'})).work)
      assert.equal(work[0]?.dispatchId,latest)
      assert.equal(work[0]?.canContinue,phase!==8)
      assert.ok(work.slice(1).every(row=>!row.canContinue))
      const follow=()=>action(turn,'send',{to:'dispatch:'+latest,body:'继续调查'})
      if (phase===8) await assert.rejects(follow(),/续办/)
      else latest=id((await follow()).dispatchId)
    }
    return '继续处理'
  })
  await f.send('调查 PR #72')
  await f.drain()
  await f.send('Continue the same worker with the new logs.')
  await f.drain()
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM orchestration_sessions').n,1)
  await f.restart()
  await f.send('请继续处理 PR #72')
  await f.drain()
  await f.send('请继续处理 PR #73')
  await f.drain()
  assert.equal(phase,8)
  assert.equal(new Set(f.turns.filter(worker).map(turn=>turn.bot.id)).size,1)
  assert.equal(f.jobs().length,4)
})

test('manager enforces fresh read-only sessions without blocking inspection of logs from another thread',async t=>{
  let dispatch='',expected:boolean|undefined,checks=0
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      await done(turn)
    } else if (!dispatch) dispatch=id((await action(turn,'worker_start',{spec:'检查日志',mode:'investigate'})).dispatchId)
    else if (expected!==undefined) {
      const canContinue=expected
      expected=undefined
      const work=rows((await invoke(turn,'bot_work_list',{})).work)
      assert.equal(work[0]?.canContinue,canContinue)
      const follow=()=>action(turn,'send',{to:'dispatch:'+dispatch,body:'继续'})
      if (canContinue) await follow()
      else await assert.rejects(follow(),/续办/)
      checks++
    }
    return '已检查'
  })
  await f.send('检查日志')
  await f.drain()
  expected=false
  await f.send('新开一个只读 Worker 复核')
  await f.drain()
  expected=true
  await f.send('继续这个 Worker，检查其他线程的日志')
  await f.drain()
  assert.equal(checks,2)
  assert.equal(f.jobs().length,2)
  const attempts=f.turns.filter(worker)
  assert.equal(attempts.length,2)
  assert.ok(attempts[1]?.threadId)
  assert.equal(attempts[0]?.bot.id,attempts[1].bot.id)
})
