import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import { createHmac, type BinaryToTextEncoding } from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {Workspace} from '../desktop/workspace.mts'

test('an owner-created webhook can filter, deduplicate, pause, rotate and deliver only to its assigned bot', async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-webhook-'))
  const ws=new Workspace(partial({root,adapters:{codex:fixtureAdapter({answerPeerQuestion:async()=> 'received'})},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:s=>Buffer.from(s).reverse().toString()}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('owner','codex','owner',?)",JSON.stringify({status:'ready'}))
  const botId=await ws.handle('createBot',{name:'Desk',accountId:'owner'})
  const other=await ws.handle('createBot',{name:'Second',accountId:'owner'})
  const tool=ws.botServices.webhooks.tool(botId,()=>{})
  const {id:hookId}=await tool.call({name:'Build',prompt:'Summarize the build result',textContains:'ready'}) as {id: string}
  const call=<K extends Extract<Payload<'botServices'>, { action: 'webhooks' }>['operation']>(operation: K,p={}) => ws.handle('botServices', {id:botId,action:'webhooks',operation,hookId,...p} as Extract<Payload<'botServices'>, { action: 'webhooks' }> & { operation: K })
  const {url}=await call('url')
  assert.deepEqual(await call('list',{id:other}),[])
  await assert.rejects(call('url',{id:other}),/Webhook/)
  const send=(address: string,event: string,payload: { status: string; })=>fetch(address,{method:'POST',headers:{'content-type':'application/json','idempotency-key':event},body:JSON.stringify(payload)})
  assert.equal((await send(url,'a',{status:'skip'})).status,202)
  assert.equal((await send(url,'b',{status:'ready'})).status,202)
  assert.equal((await send(url,'b',{status:'ready'})).status,202)
  let [hook]=await call('list')
  assert.equal(hook!.recent.length,2)
  assert.ok(hook!.recent.some(row=>row.taskId && row.matched))
  assert.ok(!JSON.stringify(hook).includes(new URL(url).pathname.split('/').at(-1)!))
  const previous=hook!.recent.find(row=>row.taskId)!.taskId
  assert.equal(ws.botServices.webhooks.receipt(previous!,botId)!.allowed,1)
  await call('toggle',{enabled:false})
  assert.equal(ws.botServices.webhooks.receipt(previous!,botId)!.allowed,0)
  assert.equal((await send(url,'c',{status:'ready'})).status,404)
  await call('rotate')
  await call('toggle',{enabled:true})
  assert.equal(ws.botServices.webhooks.receipt(previous!,botId)!.allowed,0)
  assert.equal((await send(url,'d',{status:'ready'})).status,404)
  const next=(await call('url')).url
  assert.notEqual(url,next)
  assert.equal((await send(next,'e',{status:'ready'})).status,202)
  await assert.rejects(async () => tool.call({hookId,name:'Build',prompt:'Summarize',pick:['body.__proto__']}),/path/)
  const update={hookId,name:'Build',prompt:'Report the final status',where:[{path:'body.run.exit',op:'=',values:['0']}],
    pick:['body.run.title','headers.X-Build-ID','body.api_key'],subjectFrom:'body.run.project',subject:'tools'}
  await assert.rejects(async () => ws.botServices.webhooks.tool(other,()=>{}).call(update),/Webhook/)
  await tool.call(update)
  assert.equal((await call('url')).url,next)
  const submit=(delivery: string,exit: number)=>fetch(next,{method:'POST',headers:{'content-type':'application/json','idempotency-key':delivery,'x-build-id':'42'},
    body:JSON.stringify({run:{exit,project:'Tools',title:'Completed'},api_key:'do-not-store',noise:'omit this'})})
  assert.equal((await submit('f',1)).status,202)
  assert.equal((await submit('g',0)).status,202)
  const selected=ws.db.get("SELECT payload FROM bot_webhook_calls WHERE hook=? AND delivery='g'",hookId)!
  assert.deepEqual(JSON.parse(selected.payload as string),[
    {path:'body.run.title',value:'Completed'},{path:'headers.X-Build-ID',value:'42'},{path:'body.api_key',value:'[redacted]'},
  ])
  assert.equal(ws.db.get("SELECT matched FROM bot_webhook_calls WHERE hook=? AND delivery='f'",hookId)!.matched,0)
  assert.ok((await call('sample'))[0]!.recent.some(row=>row.sample && row.taskId && row.chatId))
  await call('remove')
  assert.deepEqual(await call('list'),[])
})

test('Webhook signing binds each sender to its saved key, the raw body and one delivery',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-webhook-signing-'))
  const ws=new Workspace(partial({root,adapters:{codex:fixtureAdapter({})},safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s).reverse(),decryptString:(b: Buffer)=>Buffer.from(b).reverse().toString()}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('owner','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{name:'Signed',accountId:'owner'})
  const {id:hookId}=await ws.botServices.webhooks.tool(bot,()=>{}).call({name:'Signed only',prompt:'Inspect',textContains:'does-not-match'}) as {id: string}
  const call=<K extends Extract<Payload<'botServices'>, { action: 'webhooks' }>['operation']>(operation: K,args={}) => ws.handle('botServices', {id:bot,action:'webhooks',hookId,operation,...args} as Extract<Payload<'botServices'>, { action: 'webhooks' }> & { operation: K })
  const url=(await call('url')).url
  const send=(body: string,headers={})=>fetch(url,{method:'POST',headers:{'content-type':'application/json',...headers},body})
  let old
  for(const adapter of ['standard','github','sentry','linear','pagerduty','stripe']){
    const secret='test-key-from-sender-'+adapter
    const generate=['github','standard'].includes(adapter)
    const result=await call('secret',{adapter,...(generate?{generate:true}:{secret})})
    const key=generate?result.secret:secret
    assert.ok(key)
    assert.equal((await call('list'))[0]!.adapter,adapter)
    assert.ok(!JSON.stringify(await call('list')).includes(key))
    if(old)assert.equal((await send(old.body,old.headers)).status,401)
    const timestamp=Math.floor(Date.now()/1000)
    const body=JSON.stringify({id:'event-'+adapter,webhookTimestamp:Date.now(),type:'fixture'})
    const hmac=(text: string,format: BinaryToTextEncoding='hex')=>createHmac('sha256',adapter==='standard'?Buffer.from(key.slice(6),'base64'):key).update(text).digest(format)
    const headers=adapter==='standard'?{'webhook-id':'signed-1','webhook-timestamp':String(timestamp),'webhook-signature':'v1,'+hmac('signed-1.'+timestamp+'.'+body,'base64')}:
      adapter==='github'?{'x-hub-signature-256':'sha256='+hmac(body)}:
      adapter==='linear'?{'linear-signature':hmac(body)}:
      adapter==='stripe'?{'stripe-signature':'t='+timestamp+',v1='+'0'.repeat(64)+',v1='+hmac(timestamp+'.'+body)}:
      adapter==='pagerduty'?{'x-pagerduty-signature':'v1='+'0'.repeat(64)+',v1='+hmac(body)}:{'sentry-hook-signature':hmac(body)}
    const past=timestamp-600
    if(adapter==='standard')assert.equal((await send(body,{'webhook-id':'old','webhook-timestamp':String(past),
      'webhook-signature':'v1,'+hmac('old.'+past+'.'+body,'base64')})).status,401)
    if(adapter==='linear'){
      const expired=JSON.stringify({webhookTimestamp:past*1000})
      assert.equal((await send(expired,{'linear-signature':hmac(expired)})).status,401)
    }
    if(adapter==='stripe')assert.equal((await send(body,{'stripe-signature':'t='+past+',v1='+hmac(past+'.'+body)})).status,401)
    assert.equal((await send(body)).status,401,adapter)
    assert.equal((await send(body+' ',headers)).status,401,adapter)
    assert.equal((await send(body,headers)).status,202,adapter)
    assert.equal((await send(body,{...headers,'idempotency-key':'different','x-github-delivery':'another'})).status,202,adapter)
    old={body,headers}
  }
  assert.equal((await call('list'))[0]!.recent.length,6)
  await assert.rejects(call('secret',{adapter:'unknown',generate:true}),/签名/)
  await assert.rejects(call('secret',{adapter:'linear',generate:true}),/签名/)
  await assert.rejects(call('secret',{adapter:'standard',secret:'not base64!'}),/签名/)
  await assert.rejects(call('secret',{adapter:'sentry',secret:'X'.repeat(1100)}),/签名/)
  await assert.rejects(call('secret',{adapter:'github',generate:true,expectedGeneration:1}),/更新|更改/)
})

test('existing unsigned webhook addresses and receipts survive installation of signing support',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-webhook-migration-'))
  const options={root,adapters:{codex:{}},safeStorage:{isEncryptionAvailable:()=>true,
    encryptString:(s: string)=>Buffer.from(s).reverse(),decryptString:(b: Buffer)=>Buffer.from(b).reverse().toString()}}
  let ws=new Workspace(partial(options))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('owner','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{name:'Legacy',accountId:'owner'})
  const {id:hookId}=await ws.botServices.webhooks.tool(bot,()=>{}).call({name:'Older hook',prompt:'Review',textContains:'pending'}) as {id: string}
  const call=<K extends Extract<Payload<'botServices'>, { action: 'webhooks' }>['operation']>(operation: K,args={}) => ws.handle('botServices', {id:bot,action:'webhooks',hookId,operation,...args} as Extract<Payload<'botServices'>, { action: 'webhooks' }> & { operation: K })
  const {url}=await call('url')
  assert.equal((await fetch(url,{method:'POST',body:'older request'})).status,202)
  await ws.close()
  const older=new DatabaseSync(join(root,'workspace.sqlite3'))
  try{older.exec('ALTER TABLE bot_webhooks DROP COLUMN adapter; ALTER TABLE bot_webhooks DROP COLUMN signingSecret')}finally{older.close()}
  ws=new Workspace(partial(options))
  assert.equal((await call('url')).url,url)
  const [legacy]=await call('list')
  assert.equal(legacy!.adapter,null)
  assert.equal(legacy!.recent.length,1)
  assert.equal((await fetch(url,{method:'POST',body:'still works'})).status,202)
  await call('secret',{adapter:'sentry',secret:'new-key',expectedGeneration:legacy!.generation})
  assert.equal((await fetch(url,{method:'POST',body:'requires signing'})).status,401)
})
