import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteSearch } from './fixtures/plugins/remote-search.mts'
import { Workspace } from '../desktop/workspace.mts'
import { pluginWindowCommands } from '../desktop/plugins/window.mts'
import type {WindowContext} from '../desktop/workspace-types.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'

const endpoint='https://docs.example.test/search'
const token='fixture-private-data'
async function fixture(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-service-'))
  const calls:string[]=[],prompts:string[]=[]
  let allow=true,description='Search public documentation',additionalProperties=false
  const ws=new Workspace({root,adapters:{codex:fixtureAdapter({pluginTools:true})},safeStorage:partial<Electron.SafeStorage>({
    isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=>'gnome_libsecret',
    encryptString:plain=>Buffer.from(plain).reverse(),decryptString:sealed=>Buffer.from(sealed).reverse().toString(),
  }),async serviceRequest(url,options) {
    assert.equal(String(url),endpoint)
    assert.equal(options?.credentials,'omit')
    assert.equal(options?.redirect,'error')
    const headers=new Headers(options?.headers)
    assert.equal(headers.get('Authorization'),'Bearer '+token)
    if(options?.method==='DELETE')return new Response(null,{status:204})
    const {method,id,params}=JSON.parse(String(options?.body))
    calls.push(method)
    if(method==='initialize')return Response.json({jsonrpc:'2.0',id,result:{
      protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0'}}},{headers:{'mcp-session-id':'test-session'}})
    assert.equal(headers.get('mcp-session-id'),'test-session')
    if(method==='notifications/initialized')return new Response(null,{status:202})
    if(method==='tools/list'){
      const result={tools:[{name:'other'},{name:'search',description,
        inputSchema:{type:'object',properties:{query:{type:'string'}},required:['query'],additionalProperties}}]}
      return new Response('data: '+JSON.stringify({jsonrpc:'2.0',id,result})+'\r\n\r\n',{headers:{'content-type':'text/event-stream'}})
    }
    assert.equal(method,'tools/call')
    assert.deepEqual(params,{name:'search',arguments:{query:'manual'}})
    return Response.json({jsonrpc:'2.0',id,result:{content:[{type:'text',text:'Guide'}]}})
  }})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','user',?)",JSON.stringify({status:'ready'}))
  const botId=await ws.handle('createBot',{name:'Nova',accountId:'a'})
  const chatId=await ws.handle('botHome',{id:botId})
  const page=partial<WindowContext>({window:{isDestroyed:()=>false},documentRevision:1,viewedChatId:chatId})
  const api=pluginWindowCommands(ws,partial({async showMessageBox(first:Electron.MessageBoxOptions,second?:Electron.MessageBoxOptions){
    const opts=second??first
    prompts.push([opts.message,opts.detail].join(' '))
    return {response:allow?1:0,checkboxChecked:false}
  }}),()=>false)
  const scope={botId,chatId}
  const {previewId,digest,manifest}=await ws.plugins.pick(page,{},Buffer.from(JSON.stringify(remoteSearch)))
  const installed=ws.plugins.install(page,{previewId,digest,operationId:randomUUID()})
  const {id,revision}=ws.plugins.prepareReview({id:installed.id,revision:installed.revision,digest,scope,operationId:randomUUID(),
    capabilities:manifest.capabilities.map(c=>c.id)}).commit()
  const launch={id,revision,scope}
  const connect=(url=endpoint)=>api.pluginServiceAccess(page,{...launch,operation:'connect',url,token,expected:null})
  const disconnect=(expected:string)=>api.pluginServiceAccess(page,{...launch,operation:'disconnect',expected})
  const access=ws.plugins.runtime.authorize(page,launch)
  return {ws,connect,disconnect,launch,access,calls,prompts,page,setAllow:(value:boolean)=>{allow=value},
    change:()=>{description='Replaced'},unsafe:()=>{additionalProperties=true}}
}
test('registration is explicit and credentials stay under the exact approved HTTPS grant',async t=>{
  const {ws,connect,disconnect,launch,access,calls,prompts,page,setAllow,change}=await fixture(t)
  const offer=async()=>(await ws.handle('pluginContributions',launch.scope,page))[0]?.tool
  assert.equal(await offer(),undefined)
  for(const url of ['http://example.org','https://localhost/x','https://192.168.1.2/','https://me:pass@example.org','https://example.org/?key=x'])
    await assert.rejects(async()=>connect(url))
  setAllow(false)
  assert.equal(await connect(),null)
  assert.deepEqual(calls,[])
  setAllow(true)
  const saved=await connect()
  assert.ok(saved)
  assert.equal(saved.destination,endpoint)
  assert.equal(prompts.length,3)
  assert.match(prompts[2]!,/Search public documentation/)
  assert.ok(prompts.every(prompt=>prompt.includes(endpoint)&&!prompt.includes(token)))
  assert.equal((await offer())?.destination,endpoint)
  assert.ok(!JSON.stringify([saved,ws.snapshot(),await offer(),ws.db.all('SELECT * FROM plugin_services')]).includes(token))
  await assert.rejects(async()=>connect())
  const remote=ws.plugins.runtime.remote!
  const run=()=>remote.search(access,saved.revision,'manual',AbortSignal.timeout(2000))
  assert.deepEqual(await run(),['Guide'])
  change()
  await assert.rejects(run(),/变化|更改/)
  assert.equal(calls.filter(op=>op==='tools/call').length,1)
  await disconnect(saved.revision)
  await assert.rejects(run())
  assert.equal(await offer(),undefined)
  assert.equal(ws.db.get('SELECT 1 FROM plugin_services'),undefined)
})
test('a changed or overly broad tool cannot become a permitted server',async t=>{
  const {ws,connect,unsafe,calls}=await fixture(t)
  unsafe()
  await assert.rejects(async()=>connect())
  assert.ok(!calls.includes('tools/call'))
  assert.equal(ws.db.get('SELECT 1 FROM plugin_services'),undefined)
})

test('a remote search sends only after approval and disconnect invalidates a pending call',async t=>{
  const {ws,launch,page,connect,disconnect,calls}=await fixture(t)
  const saved=await connect()
  assert.ok(saved)
  const answers:unknown[]=[]
  const session=randomUUID()
  ws.adapters.codex!.run=async task=>{
    task.emit({type:'identity',key:task.account.identity,value:'local'})
    task.emit({type:'session',value:session})
    const result=await task.pluginTool!.call({query:'manual'})
    answers.push(result)
    task.emit({type:'text',value:JSON.stringify(result)})
  }
  const drain=async()=>{while(ws.lanes.size)await Promise.all(ws.lanes.values())}
  const pending=async()=>{
    const offer=(await ws.handle('pluginContributions',launch.scope,page))[0]?.tool
    assert.ok(offer)
    const {chatId,botId}=launch.scope
    const count=calls.length
    await ws.handle('send',{chatId,recipients:[botId],text:'Find documentation',pluginSelections:[offer.selection]},page)
    for(let i=0;i<200;i++){
      const task=ws.snapshot().tasks.find(item=>item.status==='approval')
      if(task?.approval && task.approval.kind!=='questions'){
        const detail=task.approval.detail!
        assert.ok(detail.includes(endpoint) && detail.includes('manual') && !detail.includes(token))
        assert.equal(calls.length,count)
        return {taskId:task.id,approvalId:task.approval.id,allow:true}
      }
      await delay(10)
    }
    assert.fail(JSON.stringify(ws.db.all('SELECT status,error FROM tasks')))
  }
  await ws.handle('approve',await pending())
  await drain()
  assert.deepEqual(answers,[['Guide']])
  assert.equal(calls.filter(op=>op==='tools/call').length,1)
  const late=await pending()
  const count=calls.length
  await disconnect(saved.revision)
  await drain()
  await assert.rejects(ws.handle('approve',late))
  assert.equal(calls.length,count)
  assert.deepEqual(answers,[['Guide']])
})
