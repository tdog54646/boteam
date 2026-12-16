import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

test('GitHub registration, consent, repository installation and runtime access are scoped to the selected bot', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-github-'))
  let stage = 'register', challenge: string | null, registeredCallback: string, installed = false
  const grants: (string | null)[] = []
  const ws = new Workspace(partial({root, adapters:{codex:fixtureAdapter({})},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:x=>Buffer.from(x),decryptString:x=>Buffer.from(x).toString()},
    async openServiceUrl(raw) {
      const url = new URL(raw)
      if (stage === 'register') {
        const html = await (await fetch(url)).text()
        assert.match(html,/https:\/\/github.com\/settings\/apps\/new/)
        const manifest = JSON.parse(html.match(/name="manifest" value="([^"]+)"/)![1]!.replaceAll('&quot;','"').replaceAll('&amp;','&'))
        if(!process.env.BOTEAM_WEBHOOK_ORIGIN)assert.equal(manifest.hook_attributes,undefined)
        registeredCallback = manifest.callback_urls[0]
        const callback = new URL(manifest.redirect_url)
        callback.searchParams.set('state', html.match(/apps\/new\?state=([\w-]+)/)![1]!)
        callback.searchParams.set('code','manifest-code')
        assert.equal((await fetch(callback)).status,200)
      } else if (stage === 'login') {
        assert.equal(url.origin+url.pathname,'https://github.com/login/oauth/authorize')
        assert.equal(url.searchParams.get('client_id'),'Iv1.fixture')
        assert.equal(url.searchParams.get('redirect_uri'),registeredCallback)
        challenge = url.searchParams.get('code_challenge')
        const callback = new URL(url.searchParams.get('redirect_uri')!)
        callback.searchParams.set('state',url.searchParams.get('state')!)
        callback.searchParams.set('code','authorization-code')
        callback.searchParams.set('iss','https://github.com/other')
        assert.equal((await fetch(callback)).status,400)
        callback.searchParams.set('iss','https://github.com/login/oauth')
        assert.equal((await fetch(callback)).status,200)
        const consuming=await action(a,'status')
        assert.equal(consuming.pending,'login')
        assert.equal(consuming.canReopen,false)
        await assert.rejects(action(a,'reopen'),/没有可重新打开/)
      } else assert.equal(url.href,'https://github.com/apps/boteam-example/installations/new')
    },
    async serviceRequest(raw,init) {
      const url = new URL(raw)
      if (url.pathname==='/app-manifests/manifest-code/conversions')
        return Response.json({client_id:'Iv1.fixture',client_secret:'test-client-secret',slug:'boteam-example'})
      if (url.pathname==='/login/oauth/access_token') {
        const params = new URLSearchParams(init!.body as string)
        assert.equal(createHash('sha256').update(params.get('code_verifier')!).digest('base64url'),challenge)
        return Response.json({access_token:'user-token',token_type:'bearer'})
      }
      if(url.pathname==='/users/member') return Response.json({id:33,login:'member',type:'User'})
      if(url.pathname==='/user') return Response.json({id:21,login:'example-owner'})
      if(url.pathname==='/user/installations') return Response.json({installations:installed?[{id:37,account:{login:'example-org'},repository_selection:'selected'}]:[]})
      if(url.hostname==='api.githubcopilot.com'){grants.push(new Headers(init!.headers).get('authorization'));return Response.json({ok:true})}
      if(init!.method==='DELETE')return new Response(null,{status:204})
      throw Error('Unexpected request '+url.pathname)
    }}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const make=(name: string)=>ws.handle('createBot',{name,accountId:'a'})
  const a=await make('Alpha'), b=await make('Beta')
  const action=<K extends Extract<Payload<'botServices'>, { action: 'nativeConnector' }>['operation']>(id: string,operation: K,extra={}) => ws.handle('botServices', {id,action:'nativeConnector',provider:'github',operation,...extra} as Extract<Payload<'botServices'>, { action: 'nativeConnector' }> & { operation: K })
  const status=(id: string)=>ws.handle('botServices',{id,action:'nativeStatus'})
  assert.deepEqual((await status(a)).github,[])
  await action(a,'register')
  stage='login'
  await action(a,'login')
  assert.deepEqual((await status(a)).github,[])
  stage='install'
  await action(a,'install')
  installed=true
  await action(a,'check')
  assert.equal((await status(a)).github[0]!.label,'example-owner')
  assert.deepEqual((await status(b)).github,[])
  const people=<K extends Extract<Payload<'botServices'>, { action: 'nativePeople' }>['operation']>(operation: K,extra={}) => ws.handle('botServices', {id:a,provider:'github',accountId:'21',installationId:'37',action:'nativePeople',operation,...extra} as Extract<Payload<'botServices'>, { action: 'nativePeople' }> & { operation: K })
  await people('add',{query:'member'})
  assert.deepEqual(await people('list'),[{id:'33',name:'member'}])
  assert.ok(ws.botServices.nativePeople.allows(a,'github','21','33','37'))
  assert.equal(ws.botServices.nativePeople.allows(a,'github','21','33','40'),false)
  assert.equal(ws.botServices.nativePeople.allows(b,'github','21','33','37'),false)
  await assert.rejects(people('remove'), /请选择要移除的成员/)
  assert.deepEqual(await people('list'),[{id:'33',name:'member'}])
  await people('remove',{userId:'33'})
  assert.equal(ws.botServices.nativePeople.allows(a,'github','21','33','37'),false)
  const relay=await ws.botServices.native(a,[],new AbortController().signal)
  t.after(()=>relay.close!())
  assert.equal(relay.servers[0]!.name,'github')
  assert.equal((await fetch(relay.servers[0]!.url!,{method:'POST',body:'{}'})).status,200)
  assert.deepEqual(grants,['Bearer user-token'])
  await action(a,'disconnect')
  assert.equal((await fetch(relay.servers[0]!.url!,{method:'POST',body:'{}'})).status,502)
  assert.deepEqual((await status(a)).github,[])
})

test('native registration can reopen only its current trip, recover denial on return, and retry with fresh state',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-native-wait-'))
  const opened: string[]=[]
  let signalOpen=Promise.withResolvers<string>()
  const ws=new Workspace(partial({root,adapters:{codex:fixtureAdapter({})},safeStorage:{isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(v),decryptString:v=>v.toString()},
    openServiceUrl:async raw=>{opened.push(raw);signalOpen.resolve(raw)}}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('local','codex','owner',?)",JSON.stringify({status:'ready'}))
  const a=await ws.handle('createBot',{name:'A',accountId:'local'}), b=await ws.handle('createBot',{name:'B',accountId:'local'})
  const action=<K extends Extract<Payload<'botServices'>, { action: 'nativeConnector' }>['operation']>(id: string,operation: K,provider='github') => ws.handle('botServices', {id,action:'nativeConnector',operation,provider} as Extract<Payload<'botServices'>, { action: 'nativeConnector' }> & { operation: K })
  async function start() {
    signalOpen=Promise.withResolvers()
    const result=action(a,'connect').then(() => assert.fail('Unexpected connection'), (error: Error)=>({error}))
    const url=await Promise.race([signalOpen.promise,result.then(({error})=>{throw error || Error('No browser trip')})])
    return {result,url}
  }
  const original=await start()
  const status=await action(a,'status')
  assert.equal(status.pending,'register')
  assert.equal(status.canReopen,true)
  assert.ok(!JSON.stringify(status).includes(original.url))
  await assert.rejects(action(b,'reopen'),/没有可重新打开/)
  await assert.rejects(action(a,'reopen','linear'),/没有可重新打开/)
  await assert.rejects(action(a,'connect'),/完成或取消/)
  await action(a,'reopen')
  assert.deepEqual(opened,[original.url,original.url])
  const form=await (await fetch(original.url)).text()
  const manifest=JSON.parse(form.match(/name="manifest" value="([^"]+)"/)![1]!.replaceAll('&quot;','"').replaceAll('&amp;','&'))
  const back=new URL(manifest.redirect_url)
  back.search=new URLSearchParams({state:form.match(/apps\/new\?state=([\w-]+)/)![1]!,error:'access_denied'}).toString()
  await fetch(back)
  assert.match((await original.result).error.message,/未授予/)
  assert.equal((await action(a,'status')).failed,true)
  assert.equal((await action(b,'status')).failed,false)
  await assert.rejects(action(a,'reopen'),/没有可重新打开/)
  const retry=await start()
  assert.notEqual(retry.url,original.url)
  assert.equal((await action(a,'status')).failed,false)
  await action(a,'cancel')
  assert.match((await retry.result).error.message,/取消|超时/)
  assert.equal((await action(a,'status')).canReopen,false)
})
