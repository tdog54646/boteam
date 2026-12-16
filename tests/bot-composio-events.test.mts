import type { FollowupRequest } from '../desktop/adapters/types.mts'
import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { BotOperationResult, Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createHmac,randomBytes,randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {Workspace} from '../desktop/workspace.mts'

interface Remote { id: string; webhook_url: string; secret?: string }

test('signed project ingress routes one call, preferring the bot’s oldest matching specific trigger; revoked and stale calls cannot start work',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-project-events-'))
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:(v: string)=>Buffer.from(v),decryptString:(v: Buffer)=>Buffer.from(v).toString()}
  const invocations: FollowupRequest[]=[]
  const ws=new Workspace(partial({root,safeStorage,adapters:{codex:fixtureAdapter({answerPeerQuestion:async v=>{invocations.push(v);return 'Event handled'}})}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('fixture','codex','local','{\"status\":\"ready\"}')")
  const id=await ws.handle('createBot',{name:'Events',accountId:'fixture'})
  const other=await ws.handle('createBot',{name:'Another bot',accountId:'fixture'})
  ws.db.run("INSERT INTO bot_composio_key VALUES(1,'fixture-project',?)",safeStorage.encryptString('fixture'))
  const action=<K extends Payload<'botComposioEvents'>['action']>(action: K,p={}) => ws.handle('botComposioEvents', {...p,action,id} as Payload<'botComposioEvents'> & { action: K }) as Promise<BotOperationResult<['botComposioEvents',{ action: K }]>>
  const {receiver,userId}=await action('prepare',{origin:'https://events.example.test',port:0})
  assert.ok(receiver)
  assert.equal(receiver.active,false)
  const endpoint='http://127.0.0.1:'+receiver.port+new URL(receiver.url).pathname
  const key=randomBytes(32), secret='whsec_'+key.toString('base64')
  const payload={type:'composio.trigger.message',metadata:{user_id:userId,trigger_slug:'GITHUB_TEST'},data:{title:'Documentation',sample:'文档'}}
  async function post({event=randomUUID(),time=String(Math.floor(Date.now()/1000)),body=payload,sign=key}: {event?: string; time?: string; body?: object; sign?: Buffer}={}) {
    const raw=JSON.stringify(body)
    const signature=createHmac('sha256',sign).update(event+'.'+time+'.'+raw).digest('base64')
    const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json','webhook-id':event,'webhook-timestamp':time,'webhook-signature':'v1,'+signature},body:raw})
    await r.arrayBuffer();return r.status
  }
  assert.equal(await post(),404)
  await action('sign',{secret})
  await action('saveRule',{name:'Broad',prompt:'Broad',allTriggers:true,enabled:true})
  await action('saveRule',{name:'Narrow',prompt:'First specific',trigger:'GITHUB_TEST',textContains:'documentation',enabled:true})
  await action('saveRule',{name:'Newer',prompt:'Second specific',trigger:'GITHUB_TEST',enabled:true})
  await action('saveRule',{name:'Disabled',prompt:'Disabled',trigger:'NOT_ENABLED',enabled:false})
  await ws.handle('botComposioEvents',{id:other,action:'saveRule',name:'Other',prompt:'Other',allTriggers:true,enabled:true})
  assert.equal(await post({sign:randomBytes(32)}),401)
  assert.equal(await post({time:'1500000000'}),401)
  assert.equal(await post({body:{...payload,metadata:{...payload.metadata,user_id:'nonexistent'}}}),204)
  const deliveryId=randomUUID()
  assert.deepEqual(await Promise.all([post({event:deliveryId}),post({event:deliveryId})]),[204,204])
  assert.equal(await post({event:deliveryId,body:{...payload,data:{changed:true}}}),409)
  for(let i=0;i<100&&!invocations.length;i++) await sleep(20)
  assert.equal(invocations.length,1)
  assert.ok(invocations[0]!.instructions.includes('First specific'))
  assert.ok(invocations[0]!.transcript.includes('文档'))
  assert.equal(ws.snapshot().chats.filter(c=>c.sideBotId===id).length,1)
  assert.equal(ws.snapshot().chats.filter(c=>c.sideBotId===other).length,0)
  assert.equal(ws.db.get('SELECT count(*) AS n FROM tasks WHERE status=\'done\'')!.n,1)

  let remote: Remote | null={id:'old',webhook_url:'https://previous.example.test/hooks/old'}
  const api={request:async(path: string,method: string,body: {webhook_url: string})=>{
    if(path==='/connected_accounts/expired'){return {id:'expired',user_id:userId,toolkit:{slug:'slack'},status:'EXPIRED'}}
    if(!method) return {items:remote?[remote]:[]}
    if(method==='PATCH'){assert.equal(path,'/webhook_subscriptions/old');remote={id:'old',...body,secret};return remote}
    if(method==='DELETE'){assert.equal(remote!.webhook_url,receiver.url);remote=null;return {}}
    throw new Error('Unexpected route')
  }}
  ws.botServices.api=()=>({api:api as ReturnType<typeof ws.botServices.api>['api'],revision:'fixture-project'})
  const expired={type:'composio.connected_account.expired',data:{id:'expired',toolkit:{slug:'slack'}}}
  const accountNotice=randomUUID()
  assert.deepEqual(await Promise.all([post({event:accountNotice,body:expired}),post({event:accountNotice,body:expired})]),[204,204])
  assert.equal(ws.snapshot().messages.filter(m=>m.text.includes('slack 的登录已过期')).length,1)
  assert.equal(invocations.length,1)
  const inspection=await action('inspect')
  assert.equal(inspection.place,'other')
  await assert.rejects(action('register',{expected:'obsolete'}),/已更改/)
  await assert.rejects(action('unregister',{expected:inspection.version}),/只能移除/)
  await action('register',{expected:inspection.version})
  assert.equal(remote.webhook_url,receiver.url)
  await action('unregister',{expected:(await action('inspect')).version})
  assert.equal((await action('state')).receiver!.active,false)
  assert.equal(remote,null)
})

test('last rule rechecks the project and removes only its own unused subscription, retaining failures for retry',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-event-upkeep-'))
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:(v: string)=>Buffer.from(v),decryptString:(v: Buffer)=>Buffer.from(v).toString()}
  const ws=new Workspace(partial({root,safeStorage,adapters:{codex:fixtureAdapter({answerPeerQuestion:async()=>''})}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('fixture','codex','local','{\"status\":\"ready\"}')")
  ws.db.run("INSERT INTO bot_composio_key VALUES(1,'project',?)",Buffer.from('fixture'))
  const a=await ws.handle('createBot',{name:'A',accountId:'fixture'}),b=await ws.handle('createBot',{name:'B',accountId:'fixture'})
  let remote: Remote | null = null,failNext=false,deletes=0
  const secret='whsec_'+randomBytes(32).toString('base64')
  const api={request:async(path: string,method: string,p: {webhook_url: string})=>{
    if (!method)return {items:remote?[remote]:[]}
    if (method==='POST')return remote={id:randomUUID(),...p,secret}
    if (method==='PATCH')return remote={...remote!,...p,secret}
    assert.equal(method,'DELETE')
    assert.equal(path,'/webhook_subscriptions/'+remote!.id)
    if (failNext){failNext=false;throw Error('network unavailable')}
    ++deletes;remote=null;return {}
  }}
  ws.botServices.api=()=>({api:api as ReturnType<typeof ws.botServices.api>['api'],revision:'project'})
  const call=<K extends Payload<'botComposioEvents'>['action']>(action: K,id=a,params={}) => ws.handle('botComposioEvents', {action,id,...params} as Payload<'botComposioEvents'> & { action: K }) as Promise<BotOperationResult<['botComposioEvents',{ action: K }]>>
  const rule=async(id: string)=>{const {rules}=await call('saveRule',id,{name:'repo',prompt:'Review',allTriggers:true,enabled:true});return rules[0]!.id}
  const register=async()=>{await call('register',a,{expected:(await call('inspect')).version})}
  await call('prepare',a,{origin:'https://owner.example.test',port:0})
  const first=await rule(a),second=await rule(b)
  await register()
  await call('removeRule',a,{ruleId:first});assert.equal(deletes,0)
  failNext=true
  await call('removeRule',b,{ruleId:second});assert.equal(deletes,0);assert.ok(remote)
  await ws.composioEvents.exclusive(()=>ws.composioEvents.cleanupUnused());assert.equal(deletes,1);assert.equal(remote,null)
  // Losing the remote response, or another host recreating a subscription at the same URL, never transfers its id.
  await register()
  const current = (): Remote | null => remote
  const third=await rule(a),url=current()!.webhook_url
  remote={id:'external-same-url',webhook_url:url,secret}
  await call('removeRule',a,{ruleId:third});assert.equal(remote.id,'external-same-url');assert.equal(deletes,1)
  remote={id:'thirdparty',webhook_url:'https://elsewhere.test/hook',secret}
  const fourth=await rule(a)
  await register();await call('removeRule',a,{ruleId:fourth})
  assert.equal(remote.id,'thirdparty');assert.equal(deletes,1)
  remote=null;await register();const fifth=await rule(a)
  ws.db.run("INSERT INTO bot_composio_sessions(botId,id,url) VALUES(?,'expiry-consumer','https://example.test')",b)
  await call('removeRule',a,{ruleId:fifth});assert.ok(remote);assert.equal(deletes,1)
  ws.db.run('DELETE FROM bot_composio_sessions WHERE botId=?',b)
  await ws.composioEvents.exclusive(()=>ws.composioEvents.cleanupUnused());assert.equal(deletes,2)
})
