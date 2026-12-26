import test, {type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { parsePlugin } from '../desktop/plugins/manifest.mts'

const caps=(...ids:string[])=>ids.map(id=>({id,required:true,reason:'Test'}))
const example={
  manifestVersion:2,apiVersion:2,id:'desk',name:'Work desk',version:'1.0.0',engines:{boteam:'1.0.0'},
  author:'Test',category:'productivity',description:'A custom desk',execution:'sandboxed-ui',
  contributes:{},capabilities:caps('panel.open','storage.local'),
  runtime:{scope:'workspace',panel:{html:'<p>OK</p>',css:'p{color:green}',script:'document.title="Ready"'},
    features:['storage.local']},
}
const bytes=(p:unknown)=>Buffer.from(JSON.stringify(p))
const operation=({id,revision}:{id:string;revision:number})=>({id,revision,operationId:randomUUID()})
test('v2 requires an isolated panel and an exact, reviewable set of features',()=>{
  assert.deepEqual(parsePlugin(bytes(example)).manifest.runtime?.panel,example.runtime.panel)
  for(const changes of [
    {manifestVersion:1},{apiVersion:1},{execution:'data'},{execution:'trusted-worker'},
    {runtime:{...example.runtime,worker:{script:'exports.call=()=>1',events:[]}}},
    {runtime:{...example.runtime,panel:{...example.runtime.panel,preload:'evil'}}},
    {runtime:{...example.runtime,features:['items.readCounts']},capabilities:caps('panel.open','items.readCounts')},
    {capabilities:caps('panel.open')},{capabilities:caps('panel.open','storage.local','worker.run')},
    {runtime:{...example.runtime,panel:{...example.runtime.panel,script:''}}},
  ])assert.throws(()=>parsePlugin(bytes({...example,...changes})))
})

async function fixture(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-apps-'))
  const ws=new Workspace({root,adapters:{}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const view={documentRevision:1}
  const install=async (input:object)=>{
    const {digest,previewId}=await ws.plugins.pick(view,{},bytes(input))
    return ws.plugins.install(view,{digest,previewId,operationId:randomUUID()})
  }
  return {ws,view,install}
}

test('standalone panels require approval, isolate local data, and expire on disable or replacement',async t=>{
  const {ws,view,install}=await fixture(t)
  const runtime=ws.plugins.runtime
  const a=await install(example)
  const b=await install({...example,id:'other'})
  const grant=(row:typeof a)=>ws.plugins.prepareReview({...operation(row),digest:row.digest,capabilities:['panel.open','storage.local']}).commit()
  const open=(row:typeof a)=>runtime.authorize(view,{id:row.id,revision:row.revision})
  assert.throws(()=>open(a))
  const active=grant(a)
  const first=open(active),second=open(grant(b))
  assert.deepEqual(runtime.read(first),{revision:0,value:null})
  assert.equal(runtime.write(first,0,'notes'),1)
  assert.throws(()=>runtime.write(first,0,'stale'))
  assert.deepEqual(runtime.read(second),{revision:0,value:null})
  assert.throws(()=>runtime.write(first,1,'x'.repeat(65537)))
  const paused=await ws.handle('pluginDisable',operation(active))
  assert.throws(()=>runtime.read(first))
  const again=grant(paused)
  assert.throws(()=>runtime.write(first,1,'late'))
  assert.deepEqual(runtime.read(open(again)),{revision:1,value:'notes'})
  ws.plugins.prepareRemoval(operation(again)).commit()
  assert.equal(ws.db.get('SELECT 1 FROM plugin_storage'),undefined)
})

test('only the host can assign panel bounds and serve package assets to a guest',async()=>{
  const {panelResources,panelBounds}=await import('../desktop/plugins/panel-assets.mts')
  const spec=parsePlugin(bytes(example)).manifest.runtime!
  const resources=panelResources(spec,'en',true,1.1)
  const html=resources.serve(resources.url)
  assert.equal(html.status,200)
  const csp=html.headers.get('Content-Security-Policy')!
  for(const rule of ["default-src 'none'","connect-src 'none'","frame-src 'none'","object-src 'none'","script-src 'self'"])
    assert.ok(csp.includes(rule))
  assert.ok(!csp.includes('unsafe-eval'))
  assert.equal(resources.serve('file:///tmp/test').status,404)
  const other=panelResources(spec,'en',true,1.1)
  assert.equal(other.serve(resources.url).status,404)
  assert.equal(resources.serve(resources.url+'?x').status,404)
  assert.equal(await resources.serve(new URL('/panel.js',resources.url).href).text(),example.runtime.panel.script)
  const rect=panelBounds({x:0,y:0,width:800,height:999},{width:640,height:520},1)
  assert.ok(rect.y>=70 && rect.x>=46 && rect.x+rect.width<=640 && rect.y+rect.height<=520)
})

test('external workers require a separate, digest-specific confirmation on every activation',async t=>{
  const {ws,install}=await fixture(t)
  const a=await install({...example,execution:'trusted-worker',capabilities:caps('panel.open','storage.local','worker.run'),
    runtime:{...example.runtime,worker:{script:'exports.call=()=>42',events:[]}}})
  const input={...operation(a),digest:a.digest,capabilities:['panel.open','storage.local','worker.run']}
  assert.throws(()=>ws.plugins.prepareReview(input))
  const enabled=ws.plugins.prepareReview({...input,trustCode:true}).commit()
  assert.equal(ws.db.get('SELECT digest FROM plugin_code_approvals')?.digest,a.digest)
  await ws.handle('pluginDisable',operation(enabled))
  assert.equal(ws.db.get('SELECT 1 FROM plugin_code_approvals'),undefined)
})

test('worker handshake, events, late results and repeated crashes respect revocation and recovery',async t=>{
  const {PluginWorkers}=await import('../desktop/plugins/workers.mts')
  const {ws,view,install}=await fixture(t)
  const store=ws.plugins.store
  const a=await install({...example,execution:'trusted-worker',capabilities:caps('panel.open','storage.local','worker.run'),
    runtime:{...example.runtime,worker:{script:'exports.call=()=>42',events:['settings.changed']}}})
  const enable=(row:typeof a)=>ws.plugins.prepareReview({...operation(row),digest:row.digest,
    capabilities:['panel.open','storage.local','worker.run'],trustCode:true}).commit()
  const runtime=ws.plugins.runtime
  let reply:(data:unknown)=>void=()=>{},crash:()=>void=()=>{}
  const messages:string[]=[]
  let stopped=0
  const workers=new PluginWorkers(runtime,(receive,end)=>{
    reply=receive
    crash=end
    return {send(wire){messages.push(wire)},stop(){stopped++;end()}}
  })
  let active=enable(a)
  const invoke=()=>workers.call(runtime.authorize(view,{id:active.id,revision:active.revision}),'sample',null)
  const first=invoke()
  assert.equal(messages.length,1)
  const start=JSON.parse(messages[0]!)
  assert.equal(start.kind,'start')
  reply(JSON.stringify({kind:'ready',protocol:2,digest:active.digest}))
  const request=JSON.parse(messages[1]!)
  reply(JSON.stringify({kind:'result',id:request.id,value:42}))
  assert.equal(await first,42)
  const pending=invoke()
  const paused=store.disable(operation(active))
  await assert.rejects(pending)
  assert.equal(stopped,1)
  active=enable(paused)
  for(let n=0;n<3;n++){
    const failed=invoke()
    crash()
    await assert.rejects(failed)
  }
  const blocked=store.row(active.id)
  assert.equal(blocked.quarantined,1)
  assert.equal(blocked.enabled,0)
  const reset=store.recover(operation(blocked))
  assert.equal(reset.quarantined,false)
  assert.equal(reset.enabled,false)
  assert.equal(ws.db.get('SELECT 1 FROM plugin_code_approvals'),undefined)
  await workers.shutdown()
})

test('guest file exports accept only bounded supported formats and suggested basenames',async()=>{
  const {panelFile}=await import('../desktop/plugins/panel-files.mts')
  assert.equal(panelFile('会议记录.txt','ok').toString(),'ok')
  for(const file of ['../s.txt','x/y.txt','x\\note.md','.hidden.json','x.app','x.png','x.csv.command'])
    assert.throws(()=>panelFile(file,'test'))
  assert.throws(()=>panelFile('data.csv','x'.repeat(2*1024*1024+1)))
})

test('a file menu grant exposes one chosen copy to just one panel, version, and document',async t=>{
  const {writeFile}=await import('node:fs/promises')
  const {ws,install}=await fixture(t)
  const {partial}=await import('./fixtures/partial.mts')
  const view=partial<import('../desktop/workspace-types.mts').WindowContext>({documentRevision:1,viewedChatId:'c'})
  const {runtime}=ws.plugins
  const app={...example,capabilities:caps('panel.open','file.open'),
    runtime:{...example.runtime,features:['file.open'],openWith:['md']}}
  for (const openWith of [['md','md'],['exe'],['/a'],[]])
    assert.throws(()=>parsePlugin(bytes({...app,runtime:{...app.runtime,openWith}})))
  assert.throws(()=>parsePlugin(bytes({...app,runtime:{...app.runtime,scope:'private'}})))
  const installed=await install(app)
  const file={absolute:join(ws.root,'sample.md'),size:8,isDirectory:false}
  await writeFile(file.absolute,'# sample')
  const menu=()=>runtime.fileTargets(view,file,'en')
  assert.deepEqual(menu(),[])
  const enabled=ws.plugins.prepareReview({...operation(installed),digest:installed.digest,capabilities:['panel.open','file.open']}).commit()
  for (const change of [{absolute:'other.json'},{isDirectory:true},{size:4000000}])
    assert.deepEqual(runtime.fileTargets(view,{...file,...change},'en'),[])
  let first:unknown
  runtime.panels={async open(_p,_input,access){
    first=runtime.initialFile(access)
    assert.equal(runtime.initialFile(access),null)
  },close(){},layout(){}}
  const [item]=menu()
  assert.match(item!.label,/Local.*Work desk/)
  const entry=item!.open()
  assert.ok(!JSON.stringify(entry).includes('sample'))
  const request={...entry.launch,fileRef:entry.fileRef,key:randomUUID(),language:'zh' as const,dark:false,scale:1,bounds:{x:70,y:90,width:350,height:270}}
  await writeFile(file.absolute,'# change')
  await assert.rejects(runtime.open({...view},request))
  await runtime.open(view,request)
  assert.deepEqual(first,{name:'sample.md',data:'# sample'})
  await assert.rejects(runtime.open(view,request))
  const stale=menu()[0]!
  view.documentRevision=2
  assert.throws(()=>stale.open())
  const target=menu()[0]!
  ws.plugins.store.disable(operation(enabled))
  assert.throws(()=>target.open())
  assert.deepEqual(menu(),[])
})

test('workers bound queued calls and reject every pending request on handshake and response timeouts',async t=>{
  const {PluginWorkers}=await import('../desktop/plugins/workers.mts')
  const {ws,view,install}=await fixture(t)
  const row=await install({...example,execution:'trusted-worker',capabilities:caps('panel.open','storage.local','worker.run'),
    runtime:{...example.runtime,worker:{script:'exports.call=()=>42',events:[]}}})
  const active=ws.plugins.prepareReview({...operation(row),digest:row.digest,
    capabilities:['panel.open','storage.local','worker.run'],trustCode:true}).commit()
  const runtime=ws.plugins.runtime
  const access=runtime.authorize(view,{id:active.id,revision:active.revision})
  const replies:Array<(wire:string)=>void>=[]
  const messages:string[]=[]
  let stopped=0
  const workers=new PluginWorkers(runtime,(receive,exit)=>{
    replies.push(receive)
    return {send(wire){messages.push(wire)},stop(){stopped++;exit()}}
  })
  t.mock.timers.enable({apis:['setTimeout']})
  const invoke=()=>workers.call(access,'sample',null)
  const handshake=assert.rejects(invoke(),/未就绪/)
  t.mock.timers.tick(5001)
  await handshake
  assert.equal(stopped,1)
  const ready=JSON.stringify({kind:'ready',protocol:2,digest:active.digest})
  const first=invoke()
  replies[0]!(ready)
  assert.equal(messages.length,2)
  replies[1]!(ready)
  const rest=Array.from({length:71},()=>assert.rejects(invoke(),/未就绪/))
  assert.equal(messages.length,2+8)
  await assert.rejects(invoke(),/忙/)
  replies[1]!(JSON.stringify({kind:'result',id:JSON.parse(messages[2]!).id,value:42}))
  assert.equal(await first,42)
  assert.equal(messages.length,2+9)
  t.mock.timers.tick(10001)
  await Promise.all(rest)
  assert.equal(stopped,2)
  t.mock.timers.reset()
  await workers.shutdown()
})
