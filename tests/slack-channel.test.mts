import { mutable, partial } from './fixtures/partial.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import {Workspace} from '../desktop/workspace.mts'
import {slack,revokeSlackInstallation} from '../desktop/channels/slack.mts'
import {jsonRequest,socketConnection} from '../desktop/channels/transport.mts'

async function waitFor(read: () => boolean) {
  for (let i=0;i<240;i++) {
    const result=read()
    if (result) return result
    await delay(20)
  }
  throw new Error('Timed out waiting for the local Slack fixture')
}

async function fixture(t: TestContext) {
  const posts: Record<string, string>[]=[], revoked=new Set(), sockets=new Map(), acknowledgements=new Set()
  const server=createServer(async (req,res)=>{
    const url=new URL(req.url!,'http://localhost')
    const method=url.pathname.split('/').pop()
    const token=req.headers.authorization?.split(' ')[1] || ''
    const who=token.split('-').at(-1)
    const team='T'+who, bot='B'+who, app='A'+who, user='UBOT'+who
    let data={}
    if (revoked.has(token)) data={ok:false,error:'token_revoked'}
    else if (method==='auth.test') data={team:'Workspace '+who,team_id:team,bot_id:bot,user_id:user}
    else if (method==='bots.info') data={bot:{id:bot,user_id:user,app_id:app,name:'Helper'}}
    else if (method==='users.info') data={user:{id:url.searchParams.get('user'),team_id:team}}
    else if (method==='apps.connections.open') data={url:'wss://wss.slack.com/link/'+app}
    else if (method==='chat.postMessage') {
      const bytes=[]
      for await(const part of req) bytes.push(part)
      posts.push({who,...JSON.parse(Buffer.concat(bytes).toString())})
    } else if (method==='auth.revoke') {revoked.add(token);data={revoked:true}}
    else throw new Error('Unhandled local Slack method ' + method)
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true,...data}))
  })
  const wss=new WebSocketServer({server})
  wss.on('connection',(socket,req)=>{
    const id=req.url!.split('/').at(-1)
    sockets.set(id,socket)
    socket.on('message',bytes=>acknowledgements.add(JSON.parse(bytes.toString()).envelope_id))
    socket.send(JSON.stringify({type:'hello',connection_info:{app_id:id}}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=(server.address()! as import('node:net').AddressInfo).port
  const request: typeof jsonRequest = (raw, opts) => {
    const url = new URL(raw)
    assert.equal(url.hostname,'slack.com')
    return jsonRequest('http://127.0.0.1:'+port+url.pathname+url.search,opts)
  }
  const connect: typeof socketConnection = (raw, ctx, onFrame, onOpen) => {
    const url = new URL(raw)
    assert.equal(url.hostname,'wss.slack.com')
    return socketConnection('ws://127.0.0.1:'+port+url.pathname, ctx, onFrame, onOpen)
  }
  const root=await mkdtemp(join(tmpdir(),'boteam-slack-'))
  const native={run:async ({prompt,account,emit}: AgentTask)=>{
    emit({type:'identity',key:account.identity,value:account.identity})
    emit({type:'text',value:'Answer '+prompt})
  }}
  const options={root,safeStorage:{isEncryptionAvailable:()=>true,encryptString:(x: string)=>Buffer.from(x).reverse(),decryptString:(x: Buffer)=>Buffer.from(x).reverse().toString()},
    adapters:{codex:native},channelConnectors:{slack:(ctx: Parameters<typeof slack>[0],creds: Parameters<typeof slack>[1])=>slack(ctx,creds,{request,connect})}}
  function open() {
    const ws = new Workspace(partial(options))
    mutable(ws.channels).revokeSlack=(token,app,signal)=>revokeSlackInstallation(token,app,signal,request)
    return ws
  }
  let ws = open()
  t.after(async()=>{
    await ws.close()
    for(const socket of wss.clients)socket.terminate()
    wss.close()
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    await rm(root,{recursive:true,force:true})
  })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','fixture','codex','fixture','{"status":"ready"}')
  const botId=await ws.handle('createBot',{name:'Slack Bot',accountId:'fixture'})
  const config=(id: string)=>ws.channels.snapshot().find(c=>c.id===id)
  const save=async (id: string,who: string,fields={})=>ws.handle('channelSave',{id,botId,fields:{token:'xoxb-'+who,secret:'xapp-'+who,owner:'UOWNER',...fields}})
  const send=async(who: string,m: object,override={})=>{
    const app='A'+who, envelope=randomUUID()
    sockets.get(app).send(JSON.stringify({type:'events_api',envelope_id:envelope,payload:{event_id:'Ev'+randomUUID(),api_app_id:app,team_id:'T'+who,
      type:'event_callback',event:m,...override}}))
    await waitFor(()=>acknowledgements.has(envelope))
  }
  return {get ws(){return ws},botId,config,save,send,posts,revoked,sockets,restart:async()=>{await ws.close();ws = open()}}
}

test('Slack Socket Mode binds the verified workspace, owner and app, pairs guests, and returns one reply per originating thread',async t=>{
  const f=await fixture(t), id='slack:'+randomUUID(), other='slack:'+randomUUID()
  await f.ws.handle('botConfigure',{id:f.botId,access:{mode:'owner',members:[]}})
  await f.save(id,'ONE')
  await waitFor(()=>f.config(id)?.status==='connected')
  assert.equal(f.config(id)!.slack!.botUserId,'UBOTONE')
  assert.doesNotMatch(JSON.stringify(f.config(id)),/xoxb-|xapp-/)
  const dm={type:'message',user:'UOWNER',channel:'DDM',text:'hello',ts:'123.000001'}
  await f.send('ONE',dm)
  await waitFor(()=>f.posts.some(p=>p.text==='Answer hello'))
  assert.equal(f.posts.at(-1)!.thread_ts,undefined)
  await f.send('ONE',dm)
  await f.send('ONE',{...dm,ts:'124.000001'},{team_id:'TOTHER'})
  await f.send('ONE',{...dm,ts:'125.000001',user:'UBOTONE'})
  assert.equal(f.posts.length,1)
  await f.send('ONE',{...dm,ts:'126.000001',channel:'DGUEST',user:'UGUEST'})
  await waitFor(()=>f.posts.length===2)
  assert.match(f.posts.at(-1)!.text!,/配对码/)
  const before=f.config(id)
  await f.ws.handle('channelPair',{id,requestId:before!.pending[0]!.id,grantBotId:f.botId,expectedAccessMode:'owner',expectedRevision:before!.permissionRevision})
  await f.send('ONE',{...dm,ts:'127.000001',channel:'DGUEST',user:'UGUEST',text:'guest approved'})
  await waitFor(()=>f.posts.some(p=>p.text==='Answer guest approved'))
  await f.ws.handle('channelSetAccess',{id,access:{...f.config(id)!.access,groups:[{room:'CROOM',requireMention:true,allowFrom:[]}]}})
  const group={type:'app_mention',user:'UGUEST',channel:'CROOM',text:'<@UBOTONE> first',ts:'130.000001'}
  await f.send('ONE',group)
  await f.send('ONE',{...group,type:'message',thread_ts:group.ts,ts:'131.000001',text:'second'})
  await waitFor(()=>f.posts.some(p=>p.text!.endsWith('second')))
  assert.equal(f.posts.filter(p=>p.channel==='CROOM').length,2)
  assert.ok(f.posts.filter(p=>p.channel==='CROOM').every(p=>p.thread_ts===group.ts))
  await f.send('ONE',{...group,type:'message',thread_ts:'199.000001',ts:'201.000001',text:'unrelated'})
  assert.equal(f.posts.filter(p=>p.channel==='CROOM').length,2)
  assert.equal(f.config(id)!.chats.length,3)
  await f.save(other,'TWO')
  await waitFor(()=>f.config(other)?.status==='connected')
  await f.send('TWO',{...dm,channel:'DGUEST',user:'UGUEST'})
  await waitFor(()=>f.posts.at(-1)!.who==='TWO')
  assert.match(f.posts.at(-1)!.text!,/配对码/)
  await f.restart()
  await waitFor(()=>f.config(id)?.status==='connected' && f.config(other)?.status==='connected')
  await f.send('ONE',group)
  assert.equal(f.posts.filter(p=>p.channel==='CROOM').length,2)
  const revision=f.config(id)!.fields.slackRevision
  await f.ws.handle('channelSave',{id,fields:{owner:''}})
  await waitFor(()=>f.config(id)?.status==='connected')
  await f.send('ONE',{...dm,ts:'202.000001'})
  await waitFor(()=>f.posts.at(-1)!.who==='ONE' && f.posts.at(-1)!.channel==='DDM')
  assert.match(f.posts.at(-1)!.text!,/配对码/)
  await assert.rejects(f.ws.handle('channelRemove',{id,revokeSlack:true,expectedSlackRevision:revision}),/已更改/)
  await f.ws.handle('channelRemove',{id,revokeSlack:true,expectedSlackRevision:f.config(id)!.fields.slackRevision})
  assert.ok(f.revoked.has('xoxb-ONE'))
  assert.equal(f.config(id)?.configured,false)
  assert.equal(f.config(other)!.status,'connected')
})

test('Slack refuses mismatched tokens and duplicate apps before accepting events',async t=>{
  const f=await fixture(t), id='slack:'+randomUUID(), other='slack:'+randomUUID()
  await f.save(id,'ONE',{secret:'xapp-TWO'})
  await waitFor(()=>f.config(id)?.status==='error')
  assert.match(f.config(id)!.detail,/不同应用/)
  assert.equal(f.config(id)!.slack,undefined)
  await f.save(id,'ONE')
  await waitFor(()=>f.config(id)?.status==='connected')
  await f.save(other,'ONE')
  await waitFor(()=>f.config(other)?.status==='error')
  assert.match(f.config(other)!.detail,/已绑定/)
  await f.ws.handle('channelDisconnect',{id:other})
  await f.send('ONE',{type:'app_uninstalled'})
  await waitFor(()=>!f.config(id)?.configured)
  assert.equal(f.config(other)!.configured,true)
})
