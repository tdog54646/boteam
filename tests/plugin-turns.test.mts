import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { referenceDesk } from './fixtures/plugins/reference-desk.mts'
import { Workspace } from '../desktop/workspace.mts'
import type { AgentTask, HostTool } from '../desktop/adapters/types.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { WindowContext } from '../desktop/workspace-types.mts'
import { turnSettings } from '../desktop/turn-data.mts'

const operation=({id,revision}:{id:string;revision:number})=>({id,revision,operationId:randomUUID()})
async function fixture(t:TestContext,run:AgentTaskRun,provider='codex'){
  const root=await mkdtemp(join(tmpdir(),'boteam-turn-tool-'))
  const adapter=fixtureAdapter({run,pluginTools:true})
  const ws=new Workspace({root,adapters:{[provider]:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','a',provider,'owner',JSON.stringify({status:'ready'}))
  const botId=await ws.handle('createBot',{name:'Ava',accountId:'a'})
  const chatId=await ws.handle('botHome',{id:botId})
  const view=partial<WindowContext>({documentRevision:1,viewedChatId:chatId})
  const scope={botId,chatId}
  const {previewId,digest,manifest}=await ws.plugins.pick(view,{},Buffer.from(JSON.stringify(referenceDesk)))
  const installed=ws.plugins.install(view,{previewId,digest,operationId:randomUUID()})
  const active=ws.plugins.prepareReview({...operation(installed),digest,scope,
    capabilities:manifest.capabilities.map(c=>c.id),trustCode:true}).commit()
  const search:string[]=[]
  ws.plugins.runtime.workerTool=async(_,query)=>{search.push(query);return ['ok']}
  const menu=()=>ws.handle('pluginContributions',scope,view)
  const select=async()=>{
    const offer=(await menu())[0]?.tool
    assert.ok(offer)
    return {chatId,recipients:[botId],text:'Find a fact',pluginSelections:[offer.selection]}
  }
  const drain=async()=>{while(ws.lanes.size)await Promise.all(ws.lanes.values())}
  return {ws,active,menu,select,botId,chatId,view,drain,search}
}
type AgentTaskRun=(task:AgentTask)=>Promise<void>
async function answer(ws:Workspace,allow:boolean) {
  for(let n=0;n<200;n++){
    const pending=ws.snapshot().tasks.find(t=>t.status==='approval')
    if(pending?.approval && pending.approval.kind!=='questions'){
      assert.match(pending.approval.detail!,/search_library/)
      assert.match(pending.approval.detail!,/berries/)
      await ws.handle('approve',{taskId:pending.id,approvalId:pending.approval.id,allow})
      return
    }
    await delay(10)
  }
  assert.fail(JSON.stringify(ws.db.all('SELECT status,error FROM tasks')))
}
function identity({account,emit}:AgentTask) {
  emit({type:'identity',key:account.identity,value:'local'})
  emit({type:'session',value:randomUUID()})
}
test('a one-turn plugin is selected for one private task, verified and approved on every call',async t=>{
  const calls:(HostTool|undefined)[]=[]
  const results:unknown[]=[]
  const {ws,view,select,drain,chatId,botId,search}=await fixture(t,async task=>{
    const tool=task.pluginTool
    calls.push(tool)
    if(tool)await assert.rejects(async()=>tool.call({query:'berries'}))
    identity(task)
    if(tool){
      await assert.rejects(async()=>tool.call({query:'x',unapproved:'data'}))
      await assert.rejects(async()=>tool.call({query:'berries'}))
      results.push(await tool.call({query:'berries'}))
    }
    task.emit({type:'text',value:'answer'})
  })
  const submission=await select()
  const message=await ws.handle('send',submission,view)
  await answer(ws,false)
  await answer(ws,true)
  await drain()
  const task=ws.db.required<{id:string;runSettings:string;status:string}>('SELECT id,runSettings,status FROM tasks WHERE messageId=?',message)
  assert.equal(task.status,'done')
  assert.equal(turnSettings(task.runSettings).requiresPlugin,true)
  assert.ok(!task.runSettings.includes(submission.pluginSelections[0]!.ref))
  assert.deepEqual(search,['berries'])
  assert.deepEqual(results,[['ok']])
  assert.match(calls[0]!.definition.name,/^plugin_/)
  await assert.rejects(async()=>calls[0]!.call({query:'late'}))
  await assert.rejects(ws.handle('send',submission,view))
  await ws.handle('send',{chatId,recipients:[botId],text:'another turn'},view)
  await drain()
  assert.equal(calls.length,2)
  assert.equal(calls[1],undefined)
})
test('a selection cannot move to another document, window, chat, group or dispatch and a failed batch consumes nothing',async t=>{
  let calls=0
  const {ws,select,view,drain,chatId,botId}=await fixture(t,async task=>{calls++;identity(task);task.emit({type:'text',value:'ok'})})
  const input=await select()
  await assert.rejects(ws.handle('send',input,{...view}))
  view.documentRevision=2
  await assert.rejects(ws.handle('send',input,view))
  const current=await select()
  const other=await ws.handle('createBot',{name:'Other',accountId:'a'})
  const group=await ws.handle('createChat',{kind:'group',name:'Team',members:[botId,other]})
  for(const bad of [{chatId:group},{mentionedBotIds:[other]},{recipients:[other]},{pluginSelections:[]},
    {pluginSelections:[{...current.pluginSelections[0]!,version:'2.0.0'}]}])
    await assert.rejects(ws.handle('send',{...current,...bad},view))
  assert.throws(()=>ws.enqueueMessages([{submission:{chatId,recipients:[botId],text:'first'}},
    {submission:current,options:{pluginPage:view}},{submission:current,options:{pluginPage:view}}]))
  assert.equal(calls,0)
  assert.equal(ws.db.get('SELECT 1 FROM messages'),undefined)
  assert.equal(ws.db.get('SELECT 1 FROM plugin_task_requests'),undefined)
  await ws.handle('send',current,view)
  await drain()
  assert.equal(calls,1)
})
test('revoking a running tool cancels approval and refuses a queued second attempt',async t=>{
  let calls=0
  const {ws,select,view,active,drain,search}=await fixture(t,async task=>{
    calls++;identity(task)
    await task.pluginTool!.call({query:'berries'})
  },'claude')
  await ws.handle('send',await select(),view)
  await ws.handle('send',await select(),view)
  for(let i=0;i<200&&!ws.snapshot().tasks.some(t=>t.status==='approval');i++)await delay(10)
  const pending=ws.snapshot().tasks.find(t=>t.status==='approval')
  assert.ok(pending?.approval)
  await ws.handle('pluginDisable',operation(active))
  await assert.rejects(ws.handle('approve',{taskId:pending.id,approvalId:pending.approval.id,allow:true}))
  await drain()
  assert.equal(calls,1)
  assert.equal(search.length,0)
  assert.ok(ws.snapshot().tasks.every(t=>t.status==='failed'))
})
test('unverified clients still get the private panel without a one-turn tool',async t=>{
  const {menu}=await fixture(t,async()=>{},'opencode')
  const [entry]=await menu()
  assert.ok(entry?.panel)
  assert.equal(entry.tool,undefined)
})

test('pausing a Bot closes its private panel and worker at commit even without a subsequent call',async t=>{
  const {PluginWorkers}=await import('../desktop/plugins/workers.mts')
  const {ws,active,view,botId,chatId}=await fixture(t,async()=>{})
  const {runtime}=ws.plugins
  let mounted=false,stopped=false
  runtime.panels={async open(){mounted=true},close(){mounted=false},layout(){}}
  const args={id:active.id,revision:active.revision,scope:{botId,chatId}}
  await runtime.open(view,{...args,key:randomUUID(),language:'zh',scale:1,dark:false,bounds:{x:70,y:90,width:400,height:280}})
  const workers=new PluginWorkers(runtime,(_,exit)=>({send(){},stop(){stopped=true;exit()}}))
  const pending=assert.rejects(workers.call(runtime.authorize(view,args),'search',{}))
  assert.ok(mounted)
  ws.db.transaction(()=>{
    ws.db.run("UPDATE bot_profiles SET config=json_set(config,'$.paused',1) WHERE botId=?",botId)
    ws.notify()
    assert.ok(mounted)
    assert.ok(!stopped)
  })
  assert.ok(!mounted)
  assert.ok(stopped)
  await pending
})

test('a canceled tool is never dispatched after the worker handshake',async t=>{
  const {PluginWorkers}=await import('../desktop/plugins/workers.mts')
  const {ws,active,view,botId,chatId}=await fixture(t,async()=>{})
  const {runtime}=ws.plugins
  let reply:(wire:unknown)=>void=()=>{}
  const sent:string[]=[]
  new PluginWorkers(runtime,(receive,exit)=>{
    reply=receive
    return {send(wire){sent.push(JSON.parse(wire).kind)},stop:exit}
  })
  const authority=runtime.authorize(view,{id:active.id,revision:active.revision,scope:{botId,chatId}})
  const controller=new AbortController()
  const pending=assert.rejects(runtime.workerTool!(authority,'berries',controller.signal,()=>{}))
  controller.abort()
  reply(JSON.stringify({kind:'ready',protocol:2,digest:active.digest}))
  assert.deepEqual(sent,['start'])
  await pending
})

test('a future plugin schema with no current grant table leaves ordinary native turns working',async t=>{
  const {ws,chatId,botId,view}=await fixture(t,async()=>{})
  const root=ws.root
  ws.db.run('UPDATE plugin_state SET schemaVersion=888')
  ws.db.db.exec('DROP TABLE plugin_task_requests')
  await ws.close()
  const next=new Workspace({root,adapters:{codex:fixtureAdapter({async run(task){identity(task);task.emit({type:'text',value:'normal'})}})}})
  try {
    await next.handle('send',{chatId,recipients:[botId],text:'send a message'},view)
    while(next.lanes.size)await Promise.all(next.lanes.values())
    assert.equal(next.db.get('SELECT status FROM tasks')?.status,'done')
  }finally{await next.close()}
})

test('a private library is not offered to the native model after a guest has been invited',async t=>{
  const {ws,menu,botId,chatId,view,drain}=await fixture(t,async task=>{identity(task);task.emit({type:'text',value:'ok'})})
  const guest=await ws.handle('createBot',{name:'Visitor',accountId:'a'})
  await ws.handle('send',{chatId,recipients:[botId],mentionedBotIds:[guest],text:'@Visitor help me'},view)
  await drain()
  // Modern private mentions stay with the owner. Older databases also
  // contain turns originally shared with a visiting Bot.
  assert.ok((await menu())[0]?.tool)
  ws.db.run("UPDATE tasks SET botId=?,runSettings=json_set(runSettings,'$.guestMention',1) WHERE chatId=?",guest,chatId)
  assert.equal((await menu())[0]?.tool,undefined)
})
