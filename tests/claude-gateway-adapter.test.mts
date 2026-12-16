import { partial } from './fixtures/partial.mts'
import type { AgentEvent, AgentAccount, AgentTask, AgentApprove } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdtemp,rm,writeFile,readFile,unlink,access} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import {openClaudeGatewayRelay} from '../desktop/adapters/claude-gateway-relay.mts'
import {run,quota,options} from '../desktop/adapters/claude.mts'

const model='claude-sonnet-4-6'
const key='long-lived-gateway-secret-xxxxxxxxxxxxxxxx'
async function upstream(t: TestContext, handle: import('node:http').RequestListener) {
  const server=createServer(handle)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return 'http://127.0.0.1:'+(server.address()! as import('node:net').AddressInfo).port+'/gateway'
}
const messageRequest=(token: string,selected=model)=>({method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({model:selected,messages:[]})})

test('per-run relay scopes the ephemeral credential to model requests and revokes it on close',async t=>{
  const seen: {url?: string, key?: string | string[], incomingAuth?: string, custom?: string | string[]}[] = []
  const url=await upstream(t,async(req, res)=>{
    seen.push({url:req.url,key:req.headers['x-api-key'], incomingAuth:req.headers.authorization,custom:req.headers['x-accidental-secret']})
    res.writeHead(200,{'content-type':'application/json'}).end('{"ok":true}')
  })
  const relay=await openClaudeGatewayRelay({url,key},model)
  t.after(relay.close)
  assert.notEqual(relay.token,key)
  const addr=relay.url+'/v1/messages'
  assert.equal((await fetch(addr,messageRequest(key))).status,401)
  assert.equal((await fetch(relay.url+'/admin',messageRequest(relay.token))).status,404)
  assert.equal((await fetch(addr,messageRequest(relay.token,'other'))).status,400)
  assert.equal((await fetch(addr,{...messageRequest(relay.token),headers:{...messageRequest(relay.token).headers,origin:'https://outside.example'}})).status,403)
  const req=messageRequest(relay.token)
  Object.assign(req.headers, {'x-accidental-secret': 'not-for-upstream'})
  assert.deepEqual(await (await fetch(addr+'?beta=true',req)).json(),{ok:true})
  assert.deepEqual(seen,[{url:'/gateway/v1/messages?beta=true',key,incomingAuth:undefined,custom:undefined}])
  await relay.close()
  await assert.rejects(fetch(addr,req))
})

test('remote relay does not follow redirects or relay upstream secrets in errors',async t=>{
  let requests=0
  const url=await upstream(t,(_req, res)=>{
    requests++
    res.writeHead(307,{location:'/'+key,'x-secret':key}).end(key)
  })
  const relay=await openClaudeGatewayRelay({url,key},model)
  t.after(relay.close)
  const res=await fetch(relay.url+'/v1/messages',messageRequest(relay.token))
  assert.ok(res.status>=400)
  assert.equal(requests,1)
  assert.ok(!(await res.text()).includes(key))
  assert.equal(res.headers.get('location'),null)
})

async function makeAccount(t: TestContext): Promise<AgentAccount> {
  const source=await mkdtemp(path.join(tmpdir(),'bt-gateway-profile-'))
  t.after(()=>rm(source,{recursive:true,force:true}))
  const bin=path.join(source,'client.mjs')
  await writeFile(bin, '#!'+process.execPath+'\n'+String.raw`
import {createInterface} from 'node:readline'
import {writeFile,readFile} from 'node:fs/promises'
const args=process.argv.slice(2)
const session=args[args.indexOf(args.includes('--resume')?'--resume':'--session-id')+1]
const send=frame=>console.log(JSON.stringify(frame))
const dir=process.env.CLAUDE_CONFIG_DIR
let selected=args[args.indexOf('--model')+1],prompt
for await(const line of createInterface({input:process.stdin})) {
  const frame=JSON.parse(line)
  if(frame.type==='control_request'){
    const req=frame.request
    if(req.subtype==='set_model') throw Error('Gateway must not run an extra native model probe')
    let response={}
    if(req.subtype==='initialize') response={account:{apiKeySource:'ANTHROPIC_AUTH_TOKEN'},models:[{value:'other',resolvedModel:'other'}],commands:[]}
    if(req.subtype==='get_settings') response={applied:{model:selected}}
    send({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response}})
  }
  if(frame.type==='user'){
    prompt=frame.message.content
    await writeFile(dir+'/runtime.json',JSON.stringify({env:process.env,selected,args}))
    if(prompt==='wrong-route') {send({type:'result',session_id:session,subtype:'success',result:'not a remote reply'});continue}
    const response=await fetch(process.env.ANTHROPIC_BASE_URL+'/v1/messages',{method:'POST',headers:{authorization:'Bearer '+process.env.ANTHROPIC_AUTH_TOKEN,'content-type':'application/json'},body:JSON.stringify({model:selected,messages:[]})})
    if(!response.ok){send({type:'result',session_id:session,subtype:'error_during_execution',is_error:true,result:await response.text()});continue}
    send({type:'control_request',request_id:'approval',request:{subtype:'can_use_tool',tool_name:'Edit',input:{file_path:process.cwd()+'/note.md'}}})
  }
  if(frame.type==='control_response' && frame.response.request_id==='approval'){
    if(frame.response.response.behavior==='allow') await writeFile('note.md','approved on the Mac')
    send({type:'result',session_id:session,subtype:'success',result:'done'})
  }
}
`,{mode:0o700})
  return {id:'abc',bin,source,status:'ready',provider:'claude',identity:'gateway:abc',name:'My gateway',model}
}

test('remote runs confirm the model and bind the native approval to the Mac project',async t=>{
  const account=await makeAccount(t)
  const hits: (string | string[] | undefined)[] = []
  const url=await upstream(t,async(req, res)=>{hits.push(req.headers['x-api-key']);res.end('{}')})
  account.gateway={url,key,models:[{id:model,label:model}]}
  const events: AgentEvent[]=[],decisions: Parameters<AgentApprove>[0][]=[]
  const task: AgentTask={account,bot:{},cwd:account.source,signal:AbortSignal.timeout(20000),prompt:'work',
    emit:v=> { events.push(v) },approve:async v=>{decisions.push(v);return true}}
  assert.equal((await options(partial({account}))).defaultModel,model)
  const stale = await options(partial({account:{...account,model:'removed-model'}}))
  assert.equal(stale.defaultModel,undefined)
  assert.deepEqual(stale.models.map(entry => entry.id),[model])
  assert.equal(await quota(partial({account})),null)
  await run(task)
  assert.equal(await readFile(path.join(account.source,'note.md'),'utf8'),'approved on the Mac')
  assert.equal(decisions.length,1)
  assert.ok(events.some(e=>e.type==='identity' && e.value.includes('My gateway')))
  const audit=JSON.parse(await readFile(path.join(account.source,'runtime.json'),'utf8'))
  assert.equal(audit.selected,model)
  assert.equal(audit.env.CLAUDE_CONFIG_DIR,account.source)
  assert.equal(audit.env.CLAUDE_CODE_THINKING_DISPLAY_UPDATES,'0')
  assert.notEqual(audit.env.ANTHROPIC_AUTH_TOKEN,key)
  assert.ok(!JSON.stringify(audit).includes(key))
  assert.deepEqual(hits,[key])
  const session = events.flatMap(event => event.type === 'session' ? [event.value] : [])[0]!
  await unlink(path.join(account.source,'note.md'))
  await run({...task,threadId:session,approve:async () => false})
  const resumed = JSON.parse(await readFile(path.join(account.source,'runtime.json'),'utf8'))
  assert.notEqual(audit.env.ANTHROPIC_AUTH_TOKEN,resumed.env.ANTHROPIC_AUTH_TOKEN)
  assert.ok(resumed.args.includes('--resume') && resumed.args.includes(session))
  await assert.rejects(access(path.join(account.source,'note.md')),{code:'ENOENT'})
  await assert.rejects(run({...task,bot:{model:'not-advertised'}}),/模型/)
  await assert.rejects(run({...task,prompt:'wrong-route'}),/网关/)
  assert.ok(!events.some(e=>e.type==='text' && e.value==='not a remote reply'))
})
