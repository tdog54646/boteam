import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { openAuthCallback } from '../desktop/bot-service-oauth.mts'

test('closing a pending local callback rejects the waiter exactly once and prevents reopening it', async t => {
  const controller = new AbortController()
  const callback = await openAuthCallback(controller.signal)
  t.after(() => { controller.abort(); callback.close() })
  const result = callback.read('state', 'https://login.example.test').catch(error => error)
  callback.close()
  callback.close()
  const settled = await Promise.race([result, new Promise(resolve => { setImmediate(resolve, 'pending') })])
  assert.match(settled?.message || '', /结束|取消/)
  await assert.rejects(callback.read('state', 'https://login.example.test'), /结束/)
})

test('a second reader cannot replace the original callback or duplicate the HTTP handler', async t => {
  const controller = new AbortController()
  const callback = await openAuthCallback(controller.signal)
  t.after(() => { controller.abort(); callback.close() })
  const first = callback.read('one', 'https://login.example.test')
  first.catch(() => {})
  const second = callback.read('two', 'https://login.example.test').catch(error => error)
  const settled = await Promise.race([second, new Promise(resolve => { setImmediate(resolve, 'pending') })])
  assert.match(settled?.message || '', /等待|结束/)
  callback.finish(callback.redirectUri + '?state=one&code=sample')
  assert.equal(await first, 'sample')
})

test('pasted and HTTP MCP callbacks share the original redirect URI, state, issuer and single consumption',async t=>{
  const abort=new AbortController(), callback=await openAuthCallback(abort.signal)
  t.after(()=>{abort.abort();callback.close()})
  const expected=callback.redirectUri, issuer='https://login.example.test'
  const answer=callback.read('right-state',issuer)
  const accepted=expected+'?state=right-state&code=accepted&iss='+encodeURIComponent(issuer)
  for(const raw of [
    'https://unknown.example.test/path?state=right-state&code=x', accepted.replace('/oauth/','/wrong/'),
    accepted.replace('127.0.0.1','user@127.0.0.1'),accepted.replace('127.0.0.1','127.1'),accepted+'#fragment',
    accepted.replace('right-state','foreign'), accepted.replace('login.example.test','other.example.test'),
    accepted+'&state=right-state', accepted+'&error=denied', expected+'?state=right-state', 'not an address',
  ]) assert.throws(()=>callback.finish(raw),/回调地址/)
  callback.finish(accepted)
  assert.equal(await answer,'accepted')
  assert.throws(()=>callback.finish(accepted),/回调地址|结束/)
  assert.equal((await fetch(accepted)).status,400)
})

test('an expired MCP login refuses a pasted callback as well as the browser',async t=>{
  const stop=new AbortController(), callback=await openAuthCallback(stop.signal)
  t.after(callback.close)
  const answer=callback.read('stale','https://login.example.test')
  const rejected=assert.rejects(answer,/超时/)
  stop.abort(new DOMException('expired','TimeoutError'))
  await rejected
  const address=callback.redirectUri+'?state=stale&code=old'
  assert.throws(()=>callback.finish(address),/结束/)
  assert.equal((await fetch(address)).status,400)
})

test('only the current bot and tool can paste into a live grant, with no request to pasted addresses',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-remote-signin-'))
  const site='https://mcp.example.test', endpoint=site+'/mcp'
  let opened=Promise.withResolvers<string>(), exchanges=0
  const ws=new Workspace(partial({root,adapters:{codex:fixtureAdapter({})},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:t=>Buffer.from(t),decryptString:b=>b.toString()},
    openServiceUrl:href=>opened.resolve(href),
    serviceRequest:async(raw,init)=>{
      const u=new URL(raw)
      assert.equal(u.origin,site)
      if (u.pathname==='/mcp') return new Response(null,{status:401,headers:{'www-authenticate':'Bearer'}})
      if(u.pathname.startsWith('/.well-known/oauth-protected-resource'))return Response.json({resource:endpoint,authorization_servers:[site],scopes_supported:['read']})
      if(u.pathname==='/.well-known/oauth-authorization-server')return Response.json({issuer:site,authorization_endpoint:site+'/authorize',token_endpoint:site+'/token',registration_endpoint:site+'/register',response_types_supported:['code'],code_challenge_methods_supported:['S256'],authorization_response_iss_parameter_supported:true})
      if(u.pathname==='/register'){
        const registration=JSON.parse(init!.body as string)
        assert.equal(Object.hasOwn(registration,'scope'),false)
        return Response.json({...registration,client_id:'desktop'})
      }
      if(u.pathname==='/token'){exchanges++;return Response.json({access_token:'fixture',token_type:'bearer'})}
      throw Error('Unexpected service request')
    }}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const make=(name: string)=>ws.handle('createBot',{name,accountId:'a'})
  const a=await make('Alpha'), b=await make('Beta')
  const invoke=<K extends Payload<'botServices'>['action']>(id: string,name: string,action: K,extra={}) => ws.handle('botServices', {id,name,action,...extra} as Payload<'botServices'> & { action: K })
  for(const [id,name] of [[a,'books'],[a,'notes'],[b,'books']]) {
    const cfg=await ws.handle('botOwnTools',{id} as Payload<'botOwnTools'>)
    await ws.handle('botSetOwnTool',{id,revision:cfg.revision,tool:{name,url:endpoint}} as Payload<'botSetOwnTool'>)
  }
  const start=async()=>{
    opened=Promise.withResolvers()
    const done=invoke(a,'books','login').then(()=>true,e=>e)
    const page=new URL(await Promise.race([opened.promise,done.then(v=>{throw v})]))
    const address=new URL(page.searchParams.get('redirect_uri')!)
    address.search=new URLSearchParams({state:page.searchParams.get('state')!,code:'returned',iss:site}).toString()
    return {done,address:address.href,page:page.href}
  }
  const first=await start()
  assert.equal(new URL(first.page).searchParams.get('scope'),'read')
  assert.deepEqual(await invoke(a,'books','toolLoginStatus'),{active:true,awaiting:true})
  const unsignedIssuer=new URL(first.address)
  unsignedIssuer.searchParams.delete('iss')
  assert.equal((await fetch(unsignedIssuer)).status,400)
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:unsignedIssuer.href}),/回调地址/)
  assert.equal(await invoke(a,'books','toolLoginPage'),first.page)
  await assert.rejects(invoke(b,'books','finishToolLogin',{address:first.address}),/登录/)
  await assert.rejects(invoke(a,'notes','toolLoginPage'),/登录/)
  await invoke(a,'books','cancel')
  assert.ok(await first.done instanceof Error)
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:first.address}),/登录/)
  const second=await start()
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:first.address}),/回调地址/)
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:'https://unrelated.example.test'}),/回调地址/)
  const denied=second.address.replace('code=returned','error=access_denied')
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:denied}),/未授予/)
  assert.match((await second.done).message,/未授予/)
  assert.equal(exchanges,0)
  const third=await start()
  await invoke(a,'books','finishToolLogin',{address:third.address})
  await assert.rejects(invoke(a,'books','finishToolLogin',{address:third.address}),/登录/)
  assert.equal(await third.done,true)
  assert.deepEqual(await invoke(a,'books','toolLoginStatus'),{active:false,awaiting:false})
  assert.equal(exchanges,1)
  assert.equal((await invoke(a,'books','status')).tools[0]!.state,'connected')
})
