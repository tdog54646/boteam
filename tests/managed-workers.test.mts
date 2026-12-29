import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test, { type TestContext } from 'node:test'
import type { HostTool } from '../desktop/adapters/types.mts'
import { isRecord } from '../shared/guards.mts'
import { applyWorkspaceRestore, exportWorkspaceBackup, stageWorkspaceRestore } from '../desktop/settings-data.mts'
import { directForkPrompt } from '../desktop/chat-fork.mts'
import { identity } from '../desktop/workers/directory.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { WorkspaceTask } from './fixtures/task.mts'

type Native = WorkspaceTask & {workerTools?: HostTool[]}
const find = (turn: Native, name: string) => turn.workerTools?.find(tool=>tool.definition.name===name)
function call(turn: Native, name: string, input: Record<string,unknown>) {
  const tool = find(turn,name)
  assert.ok(tool,'missing '+name)
  return Promise.resolve().then(()=>tool.call(input))
}
function field(turn: Native,name: string,key: string): string {
  const schema = find(turn,name)?.definition.inputSchema
  assert.ok(isRecord(schema) && isRecord(schema.properties))
  const property = schema.properties[key]
  assert.ok(isRecord(property) && Array.isArray(property.enum) && property.enum.length===1)
  const value: unknown = property.enum[0]
  assert.ok(typeof value==='string')
  return value
}
const plan = (turn: Native,steps: object[]) => call(turn,'worker_plan',{steps})
const step = (key: string, dependsOn: string[]=[]) => ({key,task:'检查 '+key,dependsOn})
const report = (turn: Native, data: object) => call(turn,'worker_report',{
  taskId:field(turn,'worker_report','taskId'),dispatchId:field(turn,'worker_report','dispatchId'),...data,
})
const done = (turn: Native,body: string) => report(turn,{type:'worker_done',outcome:'succeeded',body,evidence:['test ok']})
const label = (turn: Native) => turn.bot.name
const worker = (turn: Native) => turn.bot.id.startsWith('worker:')
async function setup(t: TestContext, respond: (turn:Native)=>Promise<string>|string, options: {cwd?:string;disabled?:boolean}={}) {
  const root = await mkdtemp(join(tmpdir(),'boteam-managed-workers-'))
  const turns: Native[] = []
  const adapter = fixtureAdapter({
    permissionModes:['default','ask','read-only','full'],
    async run(turn: Native) {
      turns.push(turn)
      if (turns.length>40) throw new Error('loop')
      turn.emit({type:'identity',key:turn.account.identity,value:'fixture'})
      turn.emit({type:'session',value:turn.threadId || randomUUID()})
      const text = await respond(turn)
      if (text) turn.emit({type:'text',value:text})
    },
  })
  const config = {root,adapters:{codex:adapter},locate:async()=>({bin:process.execPath,source:root,appInstalled:true})}
  let ws = new Workspace(config)
  t.after(async()=>{await ws.close(); await rm(root,{recursive:true,force:true})})
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','local','codex','fixture','{"status":"ready"}')
  const create = (name: string)=>ws.handle('createBot',{name,accountId:'local',cwd:options.cwd||''})
  const lead=await create('Lead'),qa=await create('QA'),other=await create('Dev')
  const home=await ws.handle('botHome',{id:lead})
  const group=await ws.handle('botCreateGroup',{name:'Workers',members:[lead,qa,other],
    replyMode:{kind:'bot',botId:lead,proactiveDelegation:true,autoRelay:true}})
  await ws.handle('botConfigure',{id:lead,proactiveDelegation:!options.disabled})
  return {
    root,turns,lead,qa,other,home,group,get ws(){return ws},
    send: (text='查一下导出模块',chatId=home)=>ws.handle('send',{chatId,text,recipients:chatId===group ? [] : [lead]}),
    async drain(check=true) {
      while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
      if (check) assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
    },
    jobs:()=>ws.db.all<{key:string;state:string;depth:number;sessionId:string}>('SELECT key,state,depth,sessionId FROM worker_jobs ORDER BY rowid'),
    async restart(){await ws.close(); ws = new Workspace(config)},
  }
}

test('a native coordinator atomically admits a dependency graph and consumes exactly one verified return',async t=>{
  const f = await setup(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.permission,'read-only')
      assert.equal(turn.reviewDelegation,undefined)
      assert.equal(turn.itemTool,undefined)
      assert.deepEqual(turn.ownServers,[])
      if (label(turn).includes('verify')) assert.match(turn.prompt,/原始证据/)
      await done(turn,label(turn).includes('verify')?'核验结论':'原始证据')
      return 'untrusted output @Dev'
    }
    if (!find(turn,'worker_plan')) return '最终汇总'
    const steps = [step('verify',['check']),step('check')]
    await assert.rejects(plan(turn,[step('x',['x'])]),/循环/)
    await assert.rejects(plan(turn,[{...step('x'),mode:'implement'}]),/写|授权/)
    const receipt = await plan(turn,steps)
    assert.deepEqual(await plan(turn,steps),receipt)
    await assert.rejects(plan(turn,[step('other')]),/已有|已经|已提交|已派/)
    await assert.rejects(async()=>turn.reviewDelegation!.request!({botId:f.qa,task:'再派一次'},'other'),/Worker|已派/)
    assert.equal(f.turns.length,1)
    return '已安排，请 @Dev 等待回执。'
  })
  await f.send('定位问题',f.group)
  await f.drain()
  assert.equal(f.turns.length,4)
  assert.match(label(f.turns[1]!),/check/)
  assert.match(label(f.turns[2]!),/verify/)
  assert.ok(f.turns[3]!.threadId)
  assert.match(f.turns[3]!.prompt,/核验结论/)
  assert.doesNotMatch(f.turns[3]!.prompt,/untrusted output/)
  assert.deepEqual(f.jobs().map(row=>row.state),['succeeded','succeeded'])
  assert.equal(f.ws.snapshot().bots.length,3)
  const details = f.ws.snapshot().tasks.find(t=>t.workers)?.workers
  assert.equal(details?.state,'closed')
  assert.deepEqual(details?.jobs.map(j=>[j.key,j.status,j.dependsOn]),[
    ['verify','succeeded',['check']],['check','succeeded',[]],
  ])
  assert.match(details!.jobs[0]!.result,/核验结论/)
  assert.ok(!JSON.stringify(details).includes('untrusted output'))
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,2)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM messages WHERE botId LIKE 'worker:%' AND publishSeq IS NOT NULL").n,0)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,4)
})

test('four levels can start nested workers without occupying waiting slots or admitting a fifth level',async t=>{
  let nested=0
  const f = await setup(t,async turn=>{
    const planner=find(turn,'worker_plan')
    if (planner) {
      await plan(turn,[{...step('layer'+(++nested)),allowChildren:true}])
      return '等待下级'
    }
    if (worker(turn)) {
      if (label(turn).includes('layer4')) assert.equal(find(turn,'worker_plan'),undefined)
      await done(turn,'本层完成 '+label(turn))
      return '完成'
    }
    return '结束'
  })
  await f.send()
  await f.drain()
  assert.deepEqual(f.jobs().map(row=>row.depth),[1,2,3,4])
  assert.deepEqual(f.jobs().map(row=>row.state),Array(4).fill('succeeded'))
  assert.equal(f.turns.length,9)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,4)
  for(let i=1;i<4;i++) assert.equal(f.turns[i]!.bot.id,f.turns[8-i]!.bot.id)
})

test('a failed prerequisite blocks its dependents but not an independent branch and empty exits do not count',async t=>{
  const f=await setup(t,async turn=>{
    if (worker(turn)) {
      if(label(turn).includes('missing')) return 'not a receipt'
      if(label(turn).includes('fail')) await report(turn,{type:'escalation',body:'无法访问源文件'})
      else await done(turn,'单独成功')
      return 'finished'
    }
    if(find(turn,'worker_plan')) await plan(turn,[step('fail'),step('skip',['fail']),step('solo'),step('missing')])
    return '汇总'
  })
  await f.send()
  await f.drain(false)
  assert.deepEqual(f.jobs().map(row=>row.state),['failed','blocked','succeeded','failed'])
  assert.equal(f.turns.length,5)
  assert.match(f.turns.at(-1)!.prompt,/无法访问源文件/)
  assert.match(f.turns.at(-1)!.prompt,/单独成功/)
  assert.match(f.turns.at(-1)!.prompt,/缺少.*报告|没有.*报告/)
  assert.match(f.turns.at(-1)!.prompt,/skip/)
})

test('ask is a bounded, addressed continuation and status is passive even with one slot',async t=>{
  let rounds=0,answers=0
  const f = await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[step('questions')])
      return '开始'
    }
    if (find(turn,'worker_answer')) {
      answers++
      assert.equal(turn.bot.id,f.lead)
      assert.equal(turn.permission,'read-only')
      assert.equal(turn.reviewDelegation,undefined)
      assert.equal(turn.itemTool,undefined)
      assert.match(turn.prompt,/请解释/)
      await assert.rejects(call(turn,'worker_answer',{questionId:'wrong',answer:'不能错投'}),/编号/)
      const answer = {questionId:field(turn,'worker_answer','questionId'),answer:'已确认 '+answers}
      await call(turn,'worker_answer',answer)
      await call(turn,'worker_answer',answer)
      return '答疑完成'
    }
    if (!worker(turn)) return '已汇总'
    if (rounds) {
      assert.match(turn.prompt,/已确认/)
      assert.ok(turn.threadId)
    }
    await assert.rejects(report(turn,{type:'escalation',taskId:'other',body:'伪造'}),/编号/)
    await assert.rejects(report(turn,{type:'escalation',dispatchId:'other',body:'伪造'}),/编号/)
    await report(turn,{type:'status',body:'处理中'})
    if (rounds++<2) {
      await report(turn,{type:'ask',body:'请解释 '+rounds})
      await assert.rejects(done(turn,'不能再写'),/已经/)
    } else {
      await assert.rejects(report(turn,{type:'ask',body:'第三次'}),/上限/)
      await done(turn,'完整交付')
      await done(turn,'完整交付')
      await assert.rejects(done(turn,'覆盖'),/已经/)
    }
    return '阶段结束'
  })
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:1})
  await f.send()
  await f.drain()
  assert.equal(rounds,3)
  assert.equal(answers,2)
  assert.equal(f.turns.length,7)
  assert.match(f.turns.at(-1)!.prompt,/完整交付/)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_events WHERE kind='status'").n,3)
  await assert.rejects(done(f.turns[1]!,'过期写回'))
  assert.equal(f.jobs()[0]?.state,'succeeded')
})

test('nested work inherits the same budget and cannot echo an ancestor or escape to Bot tools',async t=>{
  const f = await setup(t,async turn=>{
    if (find(turn,'worker_plan') && !worker(turn)) {
      await plan(turn,[{...step('deep'),allowChildren:true},step('sibling')])
    } else if (find(turn,'worker_plan')) {
      await assert.rejects(plan(turn,[{...step('back'),task:'检查 DEEP！'}]),/祖先|循环/)
      await assert.rejects(plan(turn,Array.from({length:7},(_,i)=>step('excess'+i))),/预算/)
      assert.equal(f.jobs().length,2)
      assert.equal(turn.reviewDelegation,undefined)
      await plan(turn,Array.from({length:6},(_,i)=>({...step('child'+i),allowChildren:true})))
      await assert.rejects(done(turn,'跳过子级'),/下级/)
    } else if (worker(turn)) {
      assert.equal(find(turn,'worker_plan'),undefined)
      assert.equal(turn.reviewDelegation,undefined)
      await done(turn,'本项完成')
    }
    return '结束'
  })
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:1})
  await f.send()
  await f.drain()
  assert.equal(f.jobs().length,8)
  assert.ok(f.jobs().every(j=>j.state==='succeeded'))
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,8)
  assert.equal(f.turns.length,11)
})

test('concurrency applies to ready jobs and a fan-in waits for all prerequisites',async t=>{
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let active=0,peak=0,finished=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[step('join',['a','b','c','d','e']),...['a','b','c','d','e'].map(key=>step(key))])
    } else if (worker(turn)) {
      if (label(turn).includes('join')) assert.equal(finished,5)
      peak=Math.max(peak,++active)
      if (active===2) started.resolve()
      await release.promise
      await done(turn,'成功')
      active--
      finished++
    }
    return '确认'
  })
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:2})
  await f.send()
  try {
    await Promise.race([started.promise,f.drain().then(()=>assert.fail('no concurrent workers'))])
    assert.equal(f.jobs().filter(j=>j.state==='running').length,2)
    assert.equal(f.jobs().filter(j=>j.state==='pending').length,4)
  } finally {release.resolve()}
  await f.drain()
  assert.equal(peak,2)
  assert.equal(finished,6)
  assert.equal(f.turns.filter(turn=>!worker(turn)).length,2)
})

for (const channel of ['private','group']) test(channel+' handoff waits for the new owner’s worker and routes only the summary back',async t=>{
  const f=await setup(t,async turn=>{
    if (worker(turn)) {
      assert.equal(turn.reviewDelegation,undefined)
      await done(turn,'受管执行完成')
      return '@Lead 不应接力'
    }
    if (turn.bot.id===f.lead && find(turn,'worker_plan')) {
      await turn.reviewDelegation!.request!({botId:f.qa,mode:'handoff',task:'请负责排查'},'owner')
      return '接管中'
    }
    if (turn.bot.id===f.qa && find(turn,'worker_plan')) {
      await plan(turn,[step('inner')])
      return '已登记计划'
    }
    return turn.bot.id===f.qa ? 'QA 已核实交付' : '转达完毕'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请交给合适的负责人',channel==='private' ? f.home : f.group)
  await f.drain()
  assert.deepEqual(f.turns.map(label),['Lead','QA','Worker · inner','QA','Lead'])
  assert.match(f.turns[3]!.prompt,/受管执行完成/)
  assert.match(f.turns[4]!.prompt,/QA 已核实交付/)
  assert.equal(f.ws.db.required('SELECT ownerId FROM collaboration_roots').ownerId,f.qa)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,2)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,5)
})

async function repository(t: TestContext) {
  const path = await realpath(await mkdtemp(join(tmpdir(),'boteam-verified-artifacts-')))
  t.after(()=>rm(path,{recursive:true,force:true}))
  const git = (...args: string[])=>execFileSync('git',['-C',path,...args],{stdio:'pipe'}).toString().trim()
  git('init','-q')
  await writeFile(join(path,'export.txt'),'original')
  git('add','export.txt')
  git('-c','user.name=Tests','-c','user.email=fixture@example.test','-c','commit.gpgSign=false','commit','-qm','base')
  return path
}

test('the named independent review sees staged, unstaged and untracked files, then the final answer can relay once',async t=>{
  const cwd = await repository(t)
  let writer = ''
  const f = await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      assert.equal(turn.bot.id,f.lead)
      assert.equal(turn.reviewDelegation,undefined)
      assert.ok(turn.prompt.includes(f.qa))
      await assert.rejects(plan(turn,[step('alone')]),/评审/)
      await assert.rejects(plan(turn,[{...step('qa',['scan']),mode:'review',artifactFrom:'scan'},
        step('scan'),{...step('actual'),mode:'implement'}]),/写入|产物/)
      await assert.rejects(plan(turn,[step('prepare'),{...step('review',['prepare']),mode:'review',reviewerId:f.other}]),/评审/)
      await plan(turn,[{...step('qa',['fix']),mode:'review'}, {...step('fix'),mode:'implement'}])
      return '安排完成'
    }
    if (label(turn).includes('fix')) {
      assert.equal(turn.permission,'ask')
      assert.notEqual(turn.cwd,cwd)
      writer=turn.cwd
      await writeFile(join(writer,'export.txt'),'index')
      execFileSync('git',['-C',writer,'add','export.txt'])
      await writeFile(join(writer,'export.txt'),'fix')
      await writeFile(join(writer,'extra.txt'),'added')
      await done(turn,'导出已修复')
      return '内部推理不能交给评审人'
    }
    if (worker(turn)) {
      assert.match(label(turn),/QA/)
      assert.equal(turn.permission,'read-only')
      assert.equal(turn.cwd,writer)
      assert.ok(!turn.threadId)
      assert.equal(find(turn,'worker_plan'),undefined)
      assert.match(turn.prompt,/导出已修复/)
      assert.doesNotMatch(turn.prompt,/内部推理/)
      assert.equal(execFileSync('git',['-C',turn.cwd,'show',':export.txt']).toString(),'index')
      assert.equal(await readFile(join(turn.cwd,'export.txt'),'utf8'),'fix')
      assert.equal(await readFile(join(turn.cwd,'extra.txt'),'utf8'),'added')
      await done(turn,'QA 核验通过')
      return '@Dev 不要接力这句话'
    }
    if (turn.bot.id===f.lead) {
      assert.match(turn.prompt,/QA 核验通过/)
      assert.ok(turn.prompt.includes(writer))
      return '工作已核验。@QA @Dev 请说明格式兼容范围'
    }
    assert.equal(turn.bot.id,f.other)
    assert.equal(turn.workerTools,undefined)
    return '@Lead 兼容'
  },{cwd})
  await f.ws.handle('send',{chatId:f.group,text:'@Lead 修好导出，再让 @QA 独立复核',recipients:[f.lead],mentionedBotIds:[f.lead,f.qa]})
  await f.drain()
  assert.ok(writer)
  assert.notEqual(writer,f.turns[0]!.cwd)
  assert.equal(await readFile(join(cwd,'export.txt'),'utf8'),'original')
  assert.deepEqual(f.turns.map(label),['Lead','Worker · fix','Worker · qa · QA','Lead','Dev'])
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,3)
  assert.equal(f.ws.db.required("SELECT length(artifact) AS n FROM worker_jobs WHERE key='fix'").n,64)
})

test('a changed dirty artifact invalidates a positive receipt and blocks dependent work',async t=>{
  const cwd = await repository(t)
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[{...step('write'),mode:'implement'},{...step('audit',['write']),mode:'review'},step('next',['audit'])])
    } else if (worker(turn)) {
      const text = label(turn).includes('write') ? 'one' : 'two'
      await writeFile(join(turn.cwd,'untracked'),text)
      await done(turn,'应当核对文件')
    }
    return '完成'
  },{cwd})
  await f.send('实现并验证导出')
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','failed','blocked'])
  assert.match(f.turns.at(-1)!.prompt,/产物版本/)
  assert.equal(f.turns.length,4)
})

test('only a follow-up in the same chat and work scope can attach an earlier worker, fresh work cannot',async t=>{
  let sessionId=''
  let index=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      const reuse = {...step('continue'),reuse:sessionId}
      if (index===1) {
        assert.ok(turn.prompt.includes(sessionId))
        await plan(turn,[reuse])
      } else {
        if (sessionId) {
          assert.ok(!turn.prompt.includes(sessionId))
          await assert.rejects(plan(turn,[reuse]),/历史/)
        }
        await plan(turn,[step('new')])
      }
      index++
    } else if (worker(turn)) {
      assert.ok(!turn.cwd.includes('/bots/'))
      await done(turn,'排查完成')
    }
    return '完成'
  })
  await f.send()
  await f.drain()
  sessionId=f.jobs()[0]!.sessionId
  await f.restart()
  for(const message of ['接着刚才的导出排查','接着刚才的问题，新开一个 worker','睡眠设置在哪']) {
    await f.send(message)
    await f.drain()
  }
  const workers=f.turns.filter(worker)
  assert.equal(workers.length,4)
  assert.ok(workers[1]?.threadId)
  assert.equal(f.jobs()[0]!.sessionId,f.jobs()[1]!.sessionId)
  assert.notEqual(f.jobs()[0]!.sessionId,f.jobs()[2]!.sessionId)
  assert.equal(workers[2]?.threadId,null)
  assert.equal(new Set(f.jobs().map(j=>j.sessionId)).size,3)
})

test('stopping the chain interrupts work, drops pending stages and rejects late reports and duplicate recovery',async t=>{
  const running=Promise.withResolvers<Native>()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('active'),step('pending',['active'])])
    else if (worker(turn)) {
      running.resolve(turn)
      await new Promise<void>(resolve=>turn.signal.addEventListener('abort',()=>resolve(),{once:true}))
    }
    return '已停止'
  })
  await f.send()
  const active = await running.promise
  const top=f.ws.db.required<{id:string}>('SELECT parentTaskId AS id FROM worker_batches').id
  f.ws.cancel(top)
  await f.drain(false)
  await assert.rejects(done(active,'过期回报'))
  assert.equal(f.ws.db.required('SELECT stopped FROM collaboration_roots').stopped,1)
  assert.equal(f.ws.snapshot().tasks.find(t=>t.id===top)?.workers?.state,'cancelled')
  assert.deepEqual(f.jobs().map(j=>j.state),['cancelled','cancelled'])
  assert.equal(f.ws.db.required('SELECT report FROM worker_dispatches').report,null)
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,2)
})

test('restart restores only a committed unstarted dispatch with the original identity, once',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('recover')])
    if (worker(turn)) await done(turn,'补投成功')
    return '完成'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>{
    return args[0].managed ? undefined : queue(...args)
  })
  await f.send()
  await f.drain(false)
  const dispatch=f.ws.db.required<{taskId:string}>('SELECT taskId FROM worker_dispatches')
  assert.equal(f.turns.length,1)
  await assert.rejects(f.ws.handle('setChatArchived',{chatId:f.home,archived:true}),/派工|Worker|聊天任务/)
  await assert.rejects(f.ws.handle('forkChat',{chatId:f.home}),/派工|Worker/)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,3)
  const resumed = f.turns[1]!
  assert.equal(field(resumed,'worker_report','dispatchId'),dispatch.taskId)
  assert.ok(resumed.prompt.includes('"dispatchId":"'+dispatch.taskId+'"'))
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,3)
  assert.match(f.turns.at(-1)!.prompt,/补投成功/)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,1)
})

test('an interrupted started worker is never replayed, even with a saved success report',async t=>{
  const active=Promise.withResolvers<void>()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('interrupted'),step('dependent',['interrupted'])])
    else if (worker(turn)) {
      await done(turn,'不可当作完成')
      active.resolve()
      await new Promise<void>(resolve=>turn.signal.addEventListener('abort',()=>resolve(),{once:true}))
    }
    return '原生回合'
  })
  await f.send()
  await active.promise
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,3)
  assert.deepEqual(f.jobs().map(j=>j.state),['failed','blocked'])
  assert.match(f.turns[2]!.prompt,/中断/)
  assert.doesNotMatch(f.turns[2]!.prompt,/不可当作完成/)
})

test('expiry cancels the running native attempt and does not start any dependent step',async t=>{
  const active=Promise.withResolvers<void>()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('deadline'),step('after',['deadline'])])
    else if (worker(turn)) {
      active.resolve()
      await new Promise<void>(resolve=>turn.signal.addEventListener('abort',()=>resolve(),{once:true}))
    }
    return '已处理'
  })
  await f.send()
  await active.promise
  f.ws.db.run('UPDATE worker_dispatches SET deadline=0')
  f.ws.workers.advance()
  await f.drain(false)
  assert.equal(f.turns.length,3)
  assert.match(f.turns.at(-1)!.prompt,/超时/)
  assert.deepEqual(f.jobs().map(j=>j.state),['failed','blocked'])
})

test('explicit worker mode for ordinary chats, opt-out, and a missing mandatory plan',async t=>{
  const f=await setup(t,async turn=>{
    if (worker(turn)) await done(turn,'完毕')
    else if (find(turn,'worker_plan') && !turn.prompt.includes('漏报')) await plan(turn,[step('agent')])
    return '完成'
  },{disabled:true})
  await f.send('只是查询')
  await f.drain()
  assert.equal(f.turns[0]!.workerTools,undefined)
  await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:true})
  await f.send('不要启用 Worker，自己排查')
  await f.drain()
  assert.equal(f.turns[1]!.workerTools,undefined)
  f.ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('system','codex','native:codex',?)",'{"status":"ready"}')
  const chatId=await f.ws.handle('createChat',{kind:'agent',provider:'codex'})
  for (const text of ['检查这个项目','使用 Worker 调查导出问题']) {
    await f.ws.handle('send',{chatId,text})
    await f.drain()
  }
  assert.equal(f.turns[2]!.workerTools,undefined)
  assert.ok(find(f.turns[3]!,'worker_plan'))
  assert.equal(f.turns[4]!.account.id,'system')
  assert.equal(f.turns[5]!.bot.id,'agent:codex')
  await f.ws.handle('send',{chatId,text:'使用 worker 排查漏报问题'})
  await f.drain(false)
  assert.match(f.ws.db.required<{error:string}>('SELECT error FROM tasks ORDER BY rowid DESC').error,/计划未提交/)
})

test('a follow-up blind review uses a fresh thread and the last matching dirty artifact, never HEAD or its transcript',async t=>{
  const cwd=await repository(t)
  let writer='',writerId='',round=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      if (!round++) {
        await plan(turn,[{...step('patch'),mode:'implement'}])
      } else {
        assert.ok(turn.prompt.includes(writerId))
        await assert.rejects(plan(turn,[{...step('wrong'),mode:'review',reviewOf:'unknown'}]),/历史|产物/)
        await assert.rejects(plan(turn,[step('notReview')]),/盲审|复核/)
        await plan(turn,[{...step('blind'),mode:'review',reviewOf:writerId}])
      }
    } else if (worker(turn)) {
      if (!writer) {
        writer=turn.cwd
        writerId=field(turn,'worker_report','taskId')
        await writeFile(join(writer,'export.txt'),'actual patch')
        await done(turn,'内部分析 A77')
      } else {
        assert.equal(turn.cwd,writer)
        assert.equal(turn.threadId,null)
        assert.equal(turn.permission,'read-only')
        assert.doesNotMatch(turn.prompt,/内部分析 A77/)
        assert.equal(await readFile(join(turn.cwd,'export.txt'),'utf8'),'actual patch')
        await done(turn,'盲审通过')
      }
    }
    return '完成'
  },{cwd})
  await f.send('请修复导出')
  await f.drain()
  await f.restart()
  await f.send('换个人做盲审')
  await f.drain()
  assert.equal(f.turns.length,6)
  assert.equal(f.jobs().at(-1)!.state,'succeeded')
  assert.notEqual(f.jobs()[0]!.sessionId,f.jobs()[1]!.sessionId)
  await writeFile(join(writer,'export.txt'),'external change')
  await f.send('独立复核刚才的修复')
  await f.drain(false)
  assert.equal(f.turns.filter(worker).length,2)
  assert.equal(f.jobs().at(-1)!.state,'failed')
  assert.match(f.turns.at(-1)!.prompt,/产物版本/)
})

test('revoking proactive delegation stops unstarted steps and an audit records late reports without accepting them',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('first'),step('second',['first'])])
    if (worker(turn)) {
      await done(turn,'通过')
      await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
    }
    return '完成'
  })
  await f.send()
  await f.drain(false)
  assert.equal(f.turns.filter(worker).length,1)
  await assert.rejects(done(f.turns[1]!,'不可信的过期报告'))
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_events WHERE kind='late'").n,1)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','failed'])
  assert.doesNotMatch(JSON.stringify(f.ws.snapshot().tasks),/不可信的过期报告/)
})

test('scope changes and invalid plans cannot open a writable worker on a how-to question',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await assert.rejects(plan(turn,[{...step('write'),mode:'implement'}]),/写入步骤/)
    return '解释'
  })
  await f.send('怎么修复导出错误？请先给方案')
  await f.drain()
  assert.equal(f.jobs().length,0)
})

test('portable backup preserves history and limits without exporting resumable workers, jobs or dispatch capability',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'worker-portable-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const f = await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('portable')])
    if (worker(turn)) await done(turn,'结果已核实')
    return '测试交付'
  })
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:2})
  await assert.rejects(f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:5}),/无效/)
  await f.send()
  await f.drain()
  const archive = join(dir,'history.boteam')
  await exportWorkspaceBackup(f.root,archive)
  await stageWorkspaceRestore(f.root,archive)
  await f.ws.close()
  await applyWorkspaceRestore(f.root)
  await f.restart()
  await f.drain()
  assert.equal(f.turns.length,3)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM tasks WHERE botId LIKE 'worker:%'").n,1)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM threads WHERE botId LIKE 'worker:%'").n,0)
  assert.equal(f.ws.db.required('SELECT count(*) AS n FROM worker_sessions').n,0)
  assert.equal(f.ws.db.required("SELECT json_extract(config,'$.workerConcurrency') AS n FROM bot_profiles WHERE botId=?",f.lead).n,2)
  assert.deepEqual(f.jobs(),[])
})

for (const failures of [1,2]) test('a transient resource failure before CLI startup consumes at most one retry, failures='+failures,async t=>{
  const cwd=await repository(t)
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[{...step('preflight'),mode:'implement'}])
    if (worker(turn)) await done(turn,'完成')
    return '已结算'
  },{cwd})
  const claim=f.ws.claimNativeTurn.bind(f.ws)
  let claims=0
  t.mock.method(f.ws,'claimNativeTurn',(...args:Parameters<typeof claim>)=>{
    if (args[1].startsWith('worker:') && ++claims<=failures) throw Object.assign(new Error('暂不可用'),{code:'EAGAIN'})
    return claim(...args)
  })
  await f.send('修复构建')
  await f.drain(false)
  assert.equal(claims,2)
  assert.equal(f.turns.filter(worker).length,failures===1 ? 1 : 0)
  assert.equal(f.ws.db.required('SELECT retries FROM worker_jobs').retries,1)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,2)
  assert.equal(f.jobs()[0]!.state,failures===1 ? 'succeeded' : 'failed')
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
})

test('no retry or account switch after a native launch even if the error looks transient',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('native')])
    if (worker(turn)) throw Object.assign(new Error('无法确认操作结果'),{code:'EAGAIN'})
    return '报告失败'
  })
  await f.send()
  await f.drain(false)
  assert.equal(f.jobs()[0]!.state,'failed')
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,1)
  assert.equal(f.turns.length,3)
  assert.match(f.turns.at(-1)!.prompt,/无法确认操作结果/)
})

test('explicitly named local provider is pinned, an unavailable provider is not silently substituted',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      if (turn.prompt.includes('缺失')) await assert.rejects(plan(turn,[step('bad-provider')]),/账号|不可用/)
      else await plan(turn,[step('pinned')])
    } else if (worker(turn)) {
      assert.equal(turn.account.id,'claude')
      assert.equal(turn.bot.provider,'claude')
      assert.equal(turn.permission,'plan')
      assert.equal(turn.planMode,true)
      await done(turn,'Claude 核验成功')
    }
    return '处理结束'
  })
  const {ws} = f
  const run=ws.adapters.codex!.run
  ws.adapters.claude=fixtureAdapter({run,permissionModes:['plan','default']})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('claude','claude','native:claude',?)",'{"status":"ready"}')
  await f.send('使用 Claude Code Worker 排查问题')
  await f.drain()
  assert.equal(f.turns[2]!.account.id,'local')
  await f.send('用 Antigravity Worker 排查缺失数据')
  await f.drain(false)
  assert.equal(f.jobs().length,1)
  assert.equal(f.turns.length,4)
  assert.match(f.ws.db.required<{error:string}>('SELECT error FROM tasks ORDER BY rowid DESC').error,/计划未提交/)
})

for (const succeeds of [true,false]) test('appended work waits for the previous session, success='+succeeds,{timeout:15_000},async t=>{
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const next = Promise.withResolvers<void>()
  let id='',started=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      if (id) {
        assert.ok(turn.prompt.includes(id))
        await plan(turn,[{...step('follow'),reuse:id}])
        next.resolve()
      } else await plan(turn,[step('first')])
    } else if (worker(turn)) {
      if (++started===1) {
        id=f.jobs()[0]!.sessionId
        ready.resolve()
        await release.promise
        if (!succeeds) throw new Error('原执行中断')
      } else assert.ok(turn.threadId)
      await done(turn,'已完成')
    }
    return '处理'
  })
  await f.send()
  await ready.promise
  try {
    await f.send('接着刚才的任务再检查一次')
    await next.promise
    assert.equal(started,1)
  } finally {release.resolve()}
  await f.drain(succeeds)
  assert.equal(started,succeeds ? 2 : 1)
  assert.deepEqual(f.jobs().map(j=>j.state),succeeds ? ['succeeded','succeeded'] : ['failed','blocked'])
  assert.deepEqual(f.jobs().map(j=>j.sessionId),[id,id])
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,2)
})

for (const detached of [false,true]) test('a nested question routes to the live creator or the same run owner, detached='+detached,async t=>{
  let parent='',answerer=''
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_answer')) {
      answerer=turn.bot.id
      await call(turn,'worker_answer',{questionId:field(turn,'worker_answer','questionId'),answer:'使用已批准的范围'})
    } else if (find(turn,'worker_plan') && !worker(turn)) await plan(turn,[{...step('creator'),allowChildren:true}])
    else if (find(turn,'worker_plan')) {
      parent=turn.bot.id
      await plan(turn,[step('helper')])
    } else if (worker(turn) && turn.bot.id!==parent && !turn.threadId) {
      if (detached) f.ws.db.run('DELETE FROM threads WHERE chatId=? AND botId=?',f.home,parent)
      await report(turn,{type:'ask',body:'范围如何确定'})
    } else if (worker(turn)) {
      assert.match(turn.prompt,turn.bot.id===parent ? /下级已核对/ : /使用已批准的范围/)
      await done(turn,turn.bot.id===parent ? '上级已核对' : '下级已核对')
    }
    return '回合结束'
  })
  await f.ws.handle('botConfigure',{id:f.lead,workerConcurrency:1})
  await f.send()
  await f.drain(!detached)
  assert.equal(answerer,detached ? f.lead : parent)
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,2)
  assert.equal(f.jobs()[1]?.state,'succeeded')
  assert.equal(f.jobs()[0]?.state,detached ? 'failed' : 'succeeded')
  assert.match(f.turns.at(-1)!.prompt,detached ? /下级已核对/ : /上级已核对/)
  assert.equal(f.ws.db.required("SELECT count(*) AS n FROM worker_dispatches WHERE role='summary'").n,1)
})

test('pending registration has a deadline even while its creator is still speaking, and a second branch cannot be injected',async t=>{
  const ready=Promise.withResolvers<void>()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[step('unsent')])
      ready.resolve()
      await new Promise<void>(resolve=>turn.signal.addEventListener('abort',()=>resolve(),{once:true}))
    }
    return '不应发送'
  })
  await f.send()
  await ready.promise
  f.ws.db.run('UPDATE worker_batches SET deadline=0')
  f.ws.workers.advance()
  await f.drain(false)
  assert.equal(f.turns.length,1)
  assert.equal(f.jobs()[0]?.state,'cancelled')
  assert.equal(f.ws.db.required('SELECT status FROM tasks').status,'interrupted')
})

for (const replaced of ['thread','binding','policy']) test('a replaced '+replaced+' prevents worker reuse in the same project',async t=>{
  let prior=''
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      if (!prior) await plan(turn,[step('known')])
      else {
        assert.ok(!turn.prompt.includes(prior))
        await assert.rejects(plan(turn,[{...step('follow'),reuse:prior}]),/历史/)
      }
    } else if (worker(turn)) await done(turn,'已核对')
    return '完成'
  })
  await f.send()
  await f.drain()
  prior = f.jobs()[0]!.sessionId
  if (replaced==='thread') f.ws.db.run("UPDATE threads SET threadId='not-the-original' WHERE botId=?",'worker:'+prior)
  else if (replaced==='binding') f.ws.db.run("UPDATE worker_batches SET binding='different-account'")
  else f.ws.db.run("UPDATE collaboration_roots SET policy='malformed'")
  await f.restart()
  await f.send('继续刚才的排查')
  await f.drain()
  assert.equal(f.turns.filter(worker).length,1)
})

for (const field of ['graph','prompt','identity']) test('a recovered reservation with a changed '+field+' cannot enter a native adapter',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('locked')])
    else if (worker(turn)) await done(turn,'不应执行')
    return '完成'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed ? undefined : queue(...args))
  await f.send()
  await f.drain(false)
  if (field==='graph') f.ws.db.run("UPDATE worker_jobs SET spec=json_set(spec,'$.task','篡改的任务') WHERE key='locked'")
  else if (field==='prompt') f.ws.db.run("UPDATE worker_dispatches SET prompt='untrusted instructions'")
  else f.ws.db.run("UPDATE tasks SET runSettings=json_set(runSettings,'$.model','other') WHERE status='queued'")
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.filter(worker).length,0)
  assert.notEqual(f.jobs()[0]?.state,'succeeded')
})

test('stop while approval is pending resolves it negatively and fences late decisions',async t=>{
  const pending=Promise.withResolvers<void>()
  let approved:boolean|undefined
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('approval')])
    else if (worker(turn)) {
      const answer=turn.approve({title:'本机操作',detail:'test'})
      pending.resolve()
      approved=await answer
    }
    return '结束'
  })
  await f.send()
  await pending.promise
  const task=f.ws.snapshot().tasks.find(t=>t.status==='approval')!
  const owner=f.ws.snapshot().tasks.find(t=>t.workers)!
  assert.equal(owner.workers!.jobs[0]?.status,'approval')
  f.ws.cancel(owner.id)
  await f.drain(false)
  assert.equal(approved,false)
  await assert.rejects(f.ws.handle('approve',{taskId:task.id,approvalId:task.approval!.id,allow:true}),/已结束/)
  assert.equal(f.jobs().at(-1)!.state,'cancelled')
})

test('worker reuse matches an explicit PR even across an unnumbered follow-up and rejects another PR or issue',async t=>{
  let id='', request=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      if (++request===1) await plan(turn,[step('pr')])
      else if (request<=3) {
        assert.ok(turn.prompt.includes(id))
        await plan(turn,[{...step('more'),reuse:id}])
      } else {
        assert.ok(!turn.prompt.includes(id))
        await assert.rejects(plan(turn,[{...step('wrong'),reuse:id}]),/历史/)
      }
    } else if (worker(turn)) {
      id ||= f.jobs()[0]!.sessionId
      await done(turn,'已处理')
    }
    return '完成'
  })
  for (const text of ['排查 PR #123','继续刚才的排查','再检查 PR #123 的进度','接着刚才的 PR #456','继续上次的 Issue #123']) {
    await f.send(text)
    await f.drain()
  }
  assert.equal(request,5)
  assert.deepEqual(f.jobs().map(j=>j.sessionId),[id,id,id])
})

test('a staged request that explicitly forbids workers never partially addresses the group',async t=>{
  const f=await setup(t,()=> '不应执行')
  await assert.rejects(f.send('@Lead 先修好，再让 @QA 复核，不要启用 Worker',f.group),/冲突/)
  assert.equal(f.turns.length,0)
})

test('a changed checkout record and thread path cannot redirect a worker to an unrelated directory',async t=>{
  let prior=''
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,prior ? [{...step('second'),reuse:prior}] : [step('first')])
    if (worker(turn)) await done(turn,'完成')
    return '执行结束'
  })
  await f.send()
  await f.drain()
  prior=f.jobs()[0]!.sessionId
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-unrelated-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const inode=await identity(cwd)
  f.ws.db.run('UPDATE worker_sessions SET directory=? WHERE id=?',
    JSON.stringify({cwd,root:cwd,identity:inode,rootIdentity:inode}),prior)
  f.ws.db.run('UPDATE threads SET cwd=? WHERE botId=?',cwd,'worker:'+prior)
  await f.send('接着刚才的调查')
  await f.drain(false)
  assert.equal(f.turns.filter(worker).length,1)
  assert.equal(f.jobs()[1]?.state,'failed')
})

test('private worker exchanges never reappear in the history replayed to a later participant',async t=>{
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,[step('private')])
    else if (find(turn,'worker_answer')) {
      await call(turn,'worker_answer',{questionId:field(turn,'worker_answer','questionId'),answer:'已确认'})
      return 'answer-private-text'
    } else if (worker(turn)) {
      if (!turn.threadId) await report(turn,{type:'ask',body:'问一个问题'})
      else await done(turn,'已完成')
      return 'worker-private-text'
    }
    return '用户可见的结论'
  })
  await f.send()
  await f.drain()
  const last=f.ws.db.required<{id:string}>('SELECT id FROM messages WHERE chatId=? ORDER BY rowid DESC LIMIT 1',f.home)
  const replay=directForkPrompt(f.ws.db,f.root,f.home,last.id,'继续执行')
  assert.match(replay,/用户可见的结论/)
  assert.doesNotMatch(replay,/private-text/)
  f.ws.db.run("UPDATE tasks SET runSettings='malformed' WHERE botId LIKE 'worker:%'")
  const recovered=directForkPrompt(f.ws.db,f.root,f.home,last.id,'再次执行')
  assert.match(recovered,/用户可见的结论/)
  assert.doesNotMatch(recovered,/private-text/)
})

test('an expired summary that never reached the adapter releases a waiting handoff exactly once',async t=>{
  const f=await setup(t,async turn=>{
    if (worker(turn)) await done(turn,'已验证')
    else if (find(turn,'worker_plan')) {
      if (turn.bot.id===f.lead)
        await turn.reviewDelegation!.request!({botId:f.qa,mode:'handoff',task:'请接管调查'},'handoff')
      else await plan(turn,[step('investigate')])
    }
    return '已接单'
  })
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].managed==='summary' ? undefined : queue(...args))
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请交给合适的负责人')
  await f.drain(false)
  assert.deepEqual(f.turns.map(label),['Lead','QA','Worker · investigate'])
  f.ws.db.run("UPDATE worker_dispatches SET deadline=0 WHERE role='summary'")
  f.ws.workers.advance()
  await f.drain(false)
  assert.deepEqual(f.turns.map(label),['Lead','QA','Worker · investigate','Lead'])
  assert.match(f.turns.at(-1)!.prompt,/超时|中断|未完成|失败/)
  await f.restart()
  await f.drain(false)
  assert.equal(f.turns.length,4)
})

test('an expired attempt cannot authorize a new child before the next timer tick',async t=>{
  const f=await setup(t,async turn=>{
    if (!worker(turn) && find(turn,'worker_plan')) await plan(turn,[{...step('parent'),allowChildren:true}])
    else if (worker(turn)) {
      f.ws.db.run("UPDATE worker_dispatches SET deadline=0 WHERE role='work'")
      await assert.rejects(plan(turn,[step('expired')]),/失效|过期|超时/)
    }
    return '结束'
  })
  await f.send()
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.key),['parent'])
  assert.equal(f.ws.db.required('SELECT used FROM collaboration_roots').used,1)
})

test('two Git writers are isolated and test → QA keeps the selected uncommitted artifact through the chain',async t=>{
  const cwd=await repository(t)
  await writeFile(join(cwd,'export.txt'),'owner draft')
  const locations=new Map<string,string>()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[
        {...step('qa',['test']),mode:'review'},
        {...step('test',['selected']),mode:'verify'},
        {...step('other'),mode:'implement'},
        {...step('selected'),mode:'implement'},
      ])
    } else if (worker(turn)) {
      const key=label(turn).split(' · ')[1]!
      locations.set(key,turn.cwd)
      if (['selected','other'].includes(key)) {
        assert.equal(await readFile(join(turn.cwd,'export.txt'),'utf8'),'original')
        await writeFile(join(turn.cwd,'export.txt'),key)
      } else {
        assert.equal(turn.permission,'read-only')
        assert.equal(await readFile(join(turn.cwd,'export.txt'),'utf8'),'selected')
      }
      await done(turn,'交付 '+key)
    }
    return '已处理'
  },{cwd})
  await f.send('@Lead 修复导出，验证后再让 @QA 独立复核',f.group)
  await f.drain()
  assert.equal(locations.size,4)
  const selected=locations.get('selected')
  assert.notEqual(selected,cwd)
  assert.notEqual(selected,locations.get('other'))
  assert.equal(locations.get('test'),selected)
  assert.equal(locations.get('qa'),selected)
  const writers=f.ws.db.all<{key:string}>('SELECT j.key FROM delivery_ranges d JOIN worker_jobs j ON d.jobId=j.id ORDER BY j.key')
  assert.deepEqual(writers.map(row=>row.key),['other','selected'])
  assert.equal(await readFile(join(cwd,'export.txt'),'utf8'),'owner draft')
  const versions=f.ws.db.all<{key:string;artifact:string}>('SELECT key,artifact FROM worker_jobs ORDER BY rowid')
  assert.ok(versions[0]?.artifact)
  assert.equal(versions[0]?.artifact,versions[1]?.artifact)
  assert.equal(versions[1]?.artifact,versions[3]?.artifact)
  assert.notEqual(versions[2]?.artifact,versions[3]?.artifact)
})

test('a changed patch between reservation and restart stops the dependent review before native launch',async t=>{
  const cwd=await repository(t)
  let path=''
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[{...step('patch'),mode:'implement'},{...step('review',['patch']),mode:'review'}])
    } else if (worker(turn)) {
      path=join(turn.cwd,'untracked')
      await writeFile(path,'verified-patch')
      await done(turn,'补丁就绪')
    }
    return '结束'
  },{cwd})
  const queue=f.ws.queueTask.bind(f.ws)
  t.mock.method(f.ws,'queueTask',(...args:Parameters<typeof queue>)=>args[0].bot.name.endsWith(' · review') ? undefined : queue(...args))
  await f.send('修复导出后独立复核')
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','running'])
  await writeFile(path,'modified-patch')
  await f.restart()
  await f.drain(false)
  assert.deepEqual(f.jobs().map(j=>j.state),['succeeded','failed'])
  assert.equal(f.turns.filter(worker).length,1)
  assert.match(f.turns.at(-1)!.prompt,/产物版本/)
})

test('overlapping non-Git writes are serialized and release their directory lease on failure',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-worker-direct-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  let active=0,peak=0,started=0
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) await plan(turn,['one','two'].map(key=>({...step(key),mode:'implement'})))
    if (worker(turn)) {
      assert.equal(turn.cwd,cwd)
      peak=Math.max(peak,++active)
      try {
        if (++started===1) {
          const stop=Date.now()+5000
          while (Date.now()<stop && f.ws.db.required('SELECT count(*) AS n FROM worker_sessions WHERE directory IS NOT NULL').n!==2)
            await new Promise(resolve=>setTimeout(resolve,10))
          assert.equal(f.ws.db.required('SELECT count(*) AS n FROM worker_sessions WHERE directory IS NOT NULL').n,2)
          throw new Error('模拟写入失败')
        }
        await done(turn,'后一项已完成')
      } finally {active--}
    }
    return '结束'
  },{cwd})
  await f.send('修复两个独立问题')
  await f.drain(false)
  assert.equal(started,2)
  assert.equal(peak,1)
  assert.deepEqual(f.jobs().map(j=>j.state).sort(),['failed','succeeded'])
  assert.match(f.turns.at(-1)!.prompt,/模拟写入失败/)
})

test('each writable dispatch retains its own base and delivered commit after session reuse',async t=>{
  const cwd=await repository(t)
  let sessionId='',directory=''
  const git=(...args:string[])=>execFileSync('git',['-C',directory,...args],{encoding:'utf8'}).trim()
  const f=await setup(t,async turn=>{
    if (find(turn,'worker_plan')) {
      await plan(turn,[{...step(sessionId?'again':'first'),mode:'implement',...(sessionId&&{reuse:sessionId})}])
    } else if (worker(turn)) {
      directory=turn.cwd
      const file=sessionId?'second.txt':'first.txt'
      await writeFile(join(directory,file),file+'\n')
      git('add','.')
      git('-c','user.name=Test','-c','user.email=test@example.test','-c','commit.gpgSign=false','commit','-qm',file)
      await done(turn,'完成 '+file)
    }
    return '完成'
  },{cwd})
  const job=(key:string)=>f.ws.db.required<{jobId:string;parentTaskId:string}>(`SELECT j.id AS jobId,b.parentTaskId
    FROM worker_jobs j JOIN worker_batches b ON b.id=j.batchId WHERE j.key=?`,key)
  await f.send('修复导出模块')
  await f.drain()
  const first={kind:'worker' as const,...job('first')}
  const scope={chatId:f.home,botId:f.lead}
  const list=await f.ws.handle('panelChanges',{...scope,delivery:first})
  assert.deepEqual(list.files,[])
  assert.deepEqual(list.comparison?.files?.map(r=>r.path),['first.txt'])
  assert.equal(list.comparison?.changed,false)
  const head=git('rev-parse','HEAD')
  assert.equal(list.comparison?.head,head)
  sessionId=f.jobs()[0]!.sessionId
  await f.restart()
  await f.send('接着刚才的导出模块继续修复')
  await f.drain()
  assert.equal(f.jobs()[1]?.sessionId,sessionId)
  const again={kind:'worker' as const,...job('again')}
  const next=await f.ws.handle('panelChanges',{...scope,delivery:again})
  assert.equal(next.comparison?.base,head)
  assert.deepEqual(next.comparison?.files?.map(r=>r.path),['second.txt'])
  const original=await f.ws.handle('panelChanges',{...scope,delivery:first})
  assert.equal(original.comparison?.changed,true)
  assert.equal(original.comparison?.head,head)
  assert.deepEqual(original.comparison?.files?.map(r=>r.path),['first.txt'])
  assert.match((await f.ws.handle('panelDiff',{...scope,delivery:first,range:'committed',
    revision:original.comparison!.revision,path:'first.txt'})).diff,/\+first\.txt/)
  await writeFile(join(directory,'dirty.txt'),'later\n')
  const dirty=await f.ws.handle('panelChanges',{...scope,delivery:again})
  assert.equal(dirty.comparison?.changed,true)
  assert.deepEqual(dirty.files.map(r=>r.path),['dirty.txt'])
  assert.match((await f.ws.handle('panelDiff',{...scope,delivery:again,path:'dirty.txt'})).diff,/\+later/)
  for (const fake of [{...scope,chatId:f.group},{...scope,botId:f.qa},{...scope,fileTaskId:'unrelated'}])
    await assert.rejects(f.ws.handle('panelChanges',{...fake,delivery:first}))
  await assert.rejects(f.ws.handle('panelChanges',{...scope,delivery:{...again,parentTaskId:first.parentTaskId}}))
  const account=f.ws.db.required<{id:string;identity:string}>('SELECT a.id,a.identity FROM worker_sessions s JOIN accounts a ON a.id=s.accountId WHERE s.id=?',sessionId)
  f.ws.db.run("UPDATE accounts SET identity='other-login' WHERE id=?",account.id)
  await assert.rejects(f.ws.handle('panelChanges',{...scope,delivery:first}),/失效|账号/)
  f.ws.db.run('UPDATE accounts SET identity=? WHERE id=?',account.identity,account.id)
  f.ws.db.run('DELETE FROM delivery_ranges WHERE jobId=?',again.jobId)
  assert.equal((await f.ws.handle('panelChanges',{...scope,delivery:again})).comparison?.files,null)
})
