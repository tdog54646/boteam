// Run against a packaged BoTeam in a new, empty profile. Browser and issuer traffic stays on loopback.
import type { ElectronApplication } from '@playwright/test'
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { Database } from '../desktop/database.mts'
import { setTimeout as sleep } from 'node:timers/promises'

export async function verifySignedService(appPath: string,tempDir: string) {
  const root=await realpath(tempDir)
  assert.deepEqual(await readdir(root),[],'OAuth verification requires an empty temporary profile')
  const db=new Database(root)
  db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('fixture','codex','service-fixture',?)",JSON.stringify({status:'ready'}))
  db.db.close()
  let origin: string,registration: URL,token!: string,exchange=0,revoked=0
  const grants=new Map()
  const service=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url!,origin)
      const chunks=[]
      for await(const chunk of req)chunks.push(chunk)
      const body=Buffer.concat(chunks).toString()
      function reply(data: unknown,code=200,headers={}) {res.writeHead(code,{'content-type':'application/json',...headers}).end(JSON.stringify(data))}
      if (url.pathname==='/mcp') return reply({},401,{'www-authenticate':'Bearer resource_metadata="'+origin+'/.well-known/oauth-protected-resource", scope="read"'})
      if (url.pathname==='/.well-known/oauth-protected-resource') return reply({resource:origin+'/mcp',authorization_servers:[origin]})
      if (url.pathname==='/.well-known/oauth-authorization-server') return reply({issuer:origin,authorization_endpoint:origin+'/authorize',
        token_endpoint:origin+'/token',registration_endpoint:origin+'/register',revocation_endpoint:origin+'/revoke',response_types_supported:['code'],
        code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none']})
      if (url.pathname==='/register') {
        const client=JSON.parse(body)
        registration=new URL(client.redirect_uris[0])
        assert.equal(registration.protocol,'http:');assert.equal(registration.hostname,'127.0.0.1')
        assert.equal(client.client_name,'BoTeam')
        return reply({...client,client_id:'test-client'},201)
      }
      if (url.pathname==='/authorize') {
        assert.equal(url.searchParams.get('redirect_uri'),registration.href)
        assert.equal(url.searchParams.get('code_challenge_method'),'S256')
        const code=randomUUID(),callback=new URL(registration)
        grants.set(code,url.searchParams.get('code_challenge'))
        callback.searchParams.set('code',code);callback.searchParams.set('state',url.searchParams.get('state')!)
        return res.writeHead(302,{location:callback.href,'cache-control':'no-store'}).end()
      }
      if (url.pathname==='/token') {
        const form=new URLSearchParams(body)
        assert.equal(grants.get(form.get('code')),createHash('sha256').update(form.get('code_verifier')!).digest('base64url'))
        grants.delete(form.get('code'));exchange++
        token=randomBytes(20).toString('hex')
        return reply({access_token:token,token_type:'Bearer',expires_in:3600,refresh_token:'refresh-fixture'})
      }
      if (url.pathname==='/revoke') {revoked++;return reply({})}
      return reply({},404)
    } catch {res.writeHead(400).end()}
  })
  service.listen(0,'127.0.0.1')
  await once(service,'listening')
  origin='http://127.0.0.1:'+(service.address() as import('node:net').AddressInfo).port
  let app!: ElectronApplication
  try {
    const executable=appPath.endsWith('.app') ? join(appPath,'Contents/MacOS/BoTeam') : appPath
    app=await launchCredentialFixture(root, {executablePath:resolve(executable),timeout:45000})
    assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),root)
    const page=await app.firstWindow()
    const invoke=fixtureInvoke(() => page)
    await page.waitForFunction(()=>Boolean(window.boteam))
    const a=await invoke('createBot',{name:'OAuth test A',accountId:'fixture'}),b=await invoke('createBot',{name:'OAuth test B',accountId:'fixture'})
    const url=origin+'/mcp',name='acceptance'
    let config=await invoke('botOwnTools',{id:a})
    await invoke('botSetOwnTool',{id:a,revision:config.revision,tool:{name,url}})
    const login=invoke('botServices',{id:a,action:'login',name})
    const clientDeadline=new AbortController()
    const timer=sleep(60000,null,{signal:clientDeadline.signal}).then(()=>{throw new Error('Signed browser authorization timed out')})
    try {await Promise.race([login,timer])} finally {clientDeadline.abort()}
    assert.equal(exchange,1)
    assert.equal((await invoke('botServices',{id:a,action:'status'})).tools[0]!.state,'connected')
    assert.deepEqual((await invoke('botServices',{id:b,action:'status'})).tools,[])
    const snapshot=await invoke('snapshot')
    assert.ok(!JSON.stringify(snapshot).includes(token))
    await invoke('botServices',{id:a,action:'logout',name})
    assert.equal((await invoke('botServices',{id:a,action:'status'})).tools[0]!.state,'disconnected')
    assert.equal(revoked,2)
    return {browserCodeExchanges:exchange,revocations:revoked,secondBotGrants:0}
  } finally {await app?.close();service.close();service.closeAllConnections()}
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Pass the signed BoTeam.app path')
  const root=await mkdtemp(join(tmpdir(),'boteam-signed-oauth-'))
  try {console.log(await verifySignedService(process.argv[2],root))}
  finally {await rm(root,{recursive:true,force:true})}
}
