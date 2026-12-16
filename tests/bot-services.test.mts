import { partial } from './fixtures/partial.mts'
import type { WorkspaceTask } from './fixtures/task.mts'
import type { Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { composioUser } from '../desktop/bot-service-composio.mts'

async function fixture(t: TestContext,options: object) {
  const root=await mkdtemp(join(tmpdir(),'boteam-signed-services-'))
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:(value: string)=>Buffer.from(value).reverse(),decryptString:(value: Buffer)=>Buffer.from(value).reverse().toString()}
  const ws=new Workspace(partial({root,safeStorage,adapters:{codex:{}},...options}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const a=await ws.handle('createBot',{name:'Alpha',accountId:'a'})
  const b=await ws.handle('createBot',{name:'Beta',accountId:'a'})
  const call=<K extends Payload<'botServices'>['action']>(id: string,action: K,p={}) => ws.handle('botServices', {id,action,...p} as Payload<'botServices'> & { action: K })
  return {ws,a,b,call}
}
const json=(data: unknown,status=200)=>Response.json(data,{status})
test('OAuth discovery, PKCE loopback, refresh, sign-out and the native relay stay within one Bot and one grant',async t=>{
  const site='https://example.org'
  const url=site+'/mcp'
  const metadata={issuer:site,authorization_endpoint:site+'/authorize',token_endpoint:site+'/token',registration_endpoint:site+'/register',
    revocation_endpoint:site+'/revoke',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none'],scopes_supported:['read','offline_access']}
  let challenge: string | null,revocations=0,refreshes=0
  const {ws,a,b,call}=await fixture(t,{
    async openServiceUrl(href: string) {
      const auth=new URL(href)
      assert.equal(auth.searchParams.get('code_challenge_method'),'S256')
      assert.match(auth.searchParams.get('scope')!,/offline_access/)
      challenge=auth.searchParams.get('code_challenge')
      const returned=new URL(auth.searchParams.get('redirect_uri')!)
      returned.searchParams.set('code','the-code')
      returned.searchParams.set('state','foreign')
      assert.equal((await fetch(returned)).status,400)
      returned.searchParams.set('state',auth.searchParams.get('state')!)
      assert.equal((await fetch(returned)).status,200)
    },
    async serviceRequest(target: URL,init: RequestInit & { body?: string }) {
      const url=new URL(target)
      if (url.pathname==='/mcp') {
        const authorization=new Headers(init.headers).get('authorization')
        if (!authorization) return new Response(null,{status:401,headers:{'www-authenticate':'Bearer resource_metadata="'+site+'/.well-known/oauth-protected-resource", scope="read"'}})
        assert.equal(authorization,'Bearer new-token')
        assert.equal(new Headers(init.headers).has('cookie'),false)
        return json({received:true})
      }
      if (url.pathname==='/.well-known/oauth-protected-resource') return json({resource:site+'/mcp',authorization_servers:[site],scopes_supported:['read']})
      if (url.pathname==='/.well-known/oauth-authorization-server') return json(metadata)
      if (url.pathname==='/register') return json({...JSON.parse(init.body as string),client_id:'client'})
      if (url.pathname==='/revoke') {revocations++;return json({})}
      if (url.pathname==='/token') {
        const form=new URLSearchParams(init.body!)
        if (form.get('grant_type')==='refresh_token') {
          assert.equal(form.get('refresh_token'),'the-refresh')
          refreshes++;return json({access_token:'new-token',expires_in:3600,token_type:'Bearer'})
        }
        assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),challenge)
        return json({access_token:'old-token',expires_in:0,refresh_token:'the-refresh',token_type:'Bearer'})
      }
      throw new Error('unexpected '+url.href)
    }
  })
  const config=await ws.handle('botOwnTools',{id:a})
  await ws.handle('botSetOwnTool',{id:a,revision:config.revision,tool:{name:'mail',url}})
  await call(a,'login',{name:'mail'})
  assert.equal((await call(a,'status')).tools[0]!.state,'connected')
  assert.deepEqual((await call(b,'status')).tools,[])
  await assert.rejects(call(b,'login',{name:'mail'}))
  const ctl=new AbortController()
  const bridge=await ws.botServices.native(a,[{name:'mail',url}],ctl.signal)
  t.after(()=>bridge.close!())
  const address=bridge.servers[0]!.url
  assert.match(address!,/^http:\/\/127\.0\.0\.1:/)
  const requests=await Promise.all([fetch(address!,{method:'POST',body:'{}'}),fetch(address!,{method:'POST',body:'{}'})])
  assert.equal(refreshes,1)
  assert.deepEqual(await requests[0].json(),{received:true})
  await call(a,'logout',{name:'mail'})
  assert.equal(revocations,2)
  assert.equal((await fetch(address!)).status,502)
  assert.deepEqual((await ws.botServices.native(a,[{name:'mail',url}],ctl.signal)).servers,[])
})
test('Composio connects the owner in a browser, scopes accounts, routes native calls, and patrol only reads allowed sources',async t=>{
  let a: string,b: string,opened,ready=false,deleted=''
  const calls=[]
  const sessionId='test-session'
  const url='https://backend.composio.dev/tool_router/'+sessionId+'/mcp'
  const fixtureResult=await fixture(t,{
    async openServiceUrl(href: string) {opened=href;ready=true},
    async serviceRequest(target: URL,init: RequestInit) {
      const u=new URL(target)
      assert.equal(new Headers(init.headers).get('x-api-key'),'mock-project-key')
      const path=u.pathname.replace('/api/v3.1','')
      if (path==='/toolkits') return json({items:[{slug:'slack',name:'Slack'}]})
      if (path==='/toolkits/slack') return json({slug:'slack',composio_managed_auth_schemes:['OAUTH2']})
      if (path==='/auth_configs') return json({items:[]})
      if (path==='/tool_router/session') {
        const body=JSON.parse(init.body as string)
        assert.equal(body.user_id,composioUser(a))
        assert.equal(body.manage_connections.enable,false)
        assert.equal(body.workbench.enable,false)
        return json({session_id:sessionId,mcp:{url}})
      }
      if (path==='/tool_router/session/'+sessionId+'/link') return json({redirect_url:'https://connect.example.org/slack',connected_account_id:'sl-a'})
      if (path==='/connected_accounts') {
        const user=u.searchParams.get('user_ids')
        const rows=[{user_id:composioUser(a),toolkit:{slug:'slack'},id:'sl-a',status:'ACTIVE'},
          {user_id:composioUser(a),toolkit:{slug:'linear'},id:'ln-a',status:'ACTIVE'},
          {user_id:composioUser(b),toolkit:{slug:'slack'},id:'sl-b',status:'ACTIVE'}]
        return json({items:ready && user===composioUser(a) ? rows : []})
      }
      if (path.startsWith('/connected_accounts/')) {assert.equal(init.method,'DELETE');deleted=path;return json({})}
      if (path==='/tool_router/'+sessionId+'/mcp') return json({native:true})
      if (path.startsWith('/tools/execute/')) {
        const tool=path.split('/').at(-1), payload=JSON.parse(init.body as string)
        assert.equal(payload.user_id,composioUser(a))
        calls.push(tool)
        if (tool==='SLACK_TEST_AUTH') return json({data:{user_id:'U0001'}})
        if (tool==='SLACK_SEARCH_MESSAGES') {
          assert.match(payload.arguments.query,/<@U0001> after:/)
          return json({data:{messages:{matches:[{text:'please review',permalink:'https://example.slack.com/thread'}]}}})
        }
        if (tool==='LINEAR_RUN_QUERY_OR_MUTATION') {
          assert.match(payload.arguments.query_or_mutation,/^query /)
          return json({successful:false})
        }
      }
      throw new Error('Unexpected service '+path)
    }
  })
  const {ws,call}=fixtureResult
  a=fixtureResult.a;b=fixtureResult.b
  assert.deepEqual(await ws.botServices.readPatrol(b),{observations:[],failures:[]})
  await call(a,'projectKey',{key:'mock-project-key'})
  await call(a,'connect',{slug:'slack'})
  assert.equal(opened,'https://connect.example.org/slack')
  assert.deepEqual((await call(a,'accounts')).map(a=>a.id),['sl-a','ln-a'])
  await assert.rejects(call(a,'disconnect',{accountId:'sl-b'}),/不属于/)
  const patrol=await ws.botServices.readPatrol(a)
  assert.equal(patrol.observations[0]!.url,'https://example.slack.com/thread')
  assert.deepEqual(patrol.failures.map(f=>f.source),['linear'])
  assert.equal(calls.length,3)
  const ctl=new AbortController()
  const bridge=await ws.botServices.native(a,[],ctl.signal)
  t.after(()=>bridge.close!())
  assert.deepEqual(await (await fetch(bridge.servers[0]!.url!)).json(),{native:true})
  assert.deepEqual((await ws.botServices.native(b,[],ctl.signal)).servers,[])
  await call(a,'disconnect',{accountId:'sl-a'})
  assert.equal(deleted,'/connected_accounts/sl-a')
  await call(a,'projectKey',{key:''})
  assert.equal((await fetch(bridge.servers[0]!.url!)).status,502)
})
test('Slack reconnect and Google OAuth waits stay within their app and Bot until the owner finishes or cancels',async t=>{
  let owner: string
  const remote=new Map(),opened: string[]=[]
  const {a,b,call}=await fixture(t,{openServiceUrl:async (url: string)=>{opened.push(url)},serviceRequest:async(target: URL,init: RequestInit & { body?: string })=>{
    const url=new URL(target),method=init.method,path=url.pathname.replace('/api/v3.1','')
    if (path==='/toolkits') return json({items:[]})
    if (path.startsWith('/toolkits/')) return json({slug:path.split('/').at(-1),composio_managed_auth_schemes:['OAUTH2']})
    if (path==='/auth_configs') return json({items:[]})
    if (path==='/tool_router/session') return json({session_id:'s',mcp:{url:'https://backend.composio.dev/tool_router/s/mcp'}})
    if (path==='/tool_router/session/s' && method==='PATCH') return json({})
    if (path.endsWith('/link')) {
      const {toolkit}=JSON.parse(init.body as string)
      const id=toolkit+'-new'
      remote.set(id,{id,user_id:composioUser(owner),toolkit:{slug:toolkit},status:'INITIATED'})
      return json({redirect_url:'https://connect.example.org/owner',connected_account_id:id})
    }
    if (path==='/connected_accounts') return json({items:[...remote.values()].filter(row=>row.user_id===url.searchParams.get('user_ids'))})
    if (path.startsWith('/connected_accounts/') && method==='DELETE') {remote.delete(path.split('/').at(-1));return json({})}
    throw new Error('unexpected '+path)
  }})
  owner=a
  remote.set('slack-old',{id:'slack-old',user_id:composioUser(a),toolkit:{slug:'slack'},status:'EXPIRED',state:{val:{displayName:'Slack Workspace'}}})
  await call(a,'projectKey',{key:'self-hosted-key'})
  assert.equal((await call(a,'accounts'))[0]!.status,'expired')
  await call(a,'connect',{slug:'slack'})
  await call(a,'connect',{slug:'gmail'})
  assert.deepEqual((await call(a,'status')).waits.map(w=>w.app),['slack','gmail'])
  assert.deepEqual((await call(b,'status')).waits,[])
  await call(a,'reopenConnect',{accountId:'gmail-new'})
  assert.deepEqual(opened,Array(3).fill('https://connect.example.org/owner'))
  await assert.rejects(call(b,'reopenConnect',{accountId:'gmail-new'}))
  await call(b,'cancelConnect',{accountId:'gmail-new'})
  assert.ok(remote.has('gmail-new'))
  remote.get('slack-new').status='ACTIVE'
  assert.deepEqual((await call(a,'accounts')).map(row=>[row.id,row.status]),[['slack-new','active'],['gmail-new','pending']])
  assert.deepEqual((await call(a,'status')).waits.map(w=>w.app),['gmail'])
  await call(a,'cancelConnect',{accountId:'gmail-new'})
  assert.ok(!remote.has('gmail-new'))
  assert.deepEqual((await call(a,'status')).waits,[])
})
test('a verified private Bot requests a key card, a single owner decision returns to that same thread, with no keys in the transcript or backup',async t=>{
  let asked=false,verifiedFirst=false
  const {ws,a,b}=await fixture(t,{serviceRequest:async()=>json({items:[]}),adapters:{codex:{async run({account,bot,itemTool,emit}: WorkspaceTask) {
    const connector=itemTool?.companions?.find(x=>x.definition.name==='bot_connect_app')
    if (!asked) {
      assert.throws(()=>connector!.call({kind:'composio',target:'slack'}),/核验/)
      verifiedFirst=true
    }
    await emit({type:'identity',key:account.identity,value:bot.name})
    await emit({type:'session',value:bot.id+'-thread'})
    if (!asked) {
      asked=true
      assert.throws(()=>connector!.call({kind:'composio',target:'slack',key:'unexpected'}))
      const request = () => connector!.call({kind:'composio',target:'slack'}) as {id: string}
      const card=request()
      assert.equal(request().id,card.id)
    }
    await emit({type:'text',value:'OK'})
  }}}})
  const chatId=await ws.handle('botHome',{id:a})
  await ws.handle('send',{chatId,recipients:[a],text:'connect Slack'})
  while(ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.equal(verifiedFirst,true)
  const task=ws.snapshot().tasks.find(row=>row.serviceCards?.length)!
  assert.equal(task.serviceCards![0]!.needsKey,true)
  const cardId=task.serviceCards![0]!.id
  await assert.rejects(ws.handle('botServiceCard',{id:b,cardId,reply:'decline'}),/不属于/)
  const key='portable-backup-secret-sentinel'
  await ws.handle('botServiceCard',{id:a,cardId,reply:'key',key})
  assert.equal(ws.snapshot().tasks.find(row=>row.id===task.id)!.serviceCards![0]!.needsKey,false)
  await ws.handle('botServiceCard',{id:a,cardId,reply:'decline'})
  await ws.handle('botServiceCard',{id:a,cardId,reply:'decline'})
  while(ws.lanes.size) await Promise.all(ws.lanes.values())
  assert.equal(ws.db.get("SELECT count(*) AS n FROM messages WHERE chatId=? AND text LIKE '服务连接卡%暂不连接'",chatId)!.n,1)
  assert.ok(!JSON.stringify(ws.snapshot()).includes(key))
  const {exportWorkspaceBackup}=await import('../desktop/settings-data.mts')
  const {DatabaseSync}=await import('node:sqlite')
  const archivePath=ws.root+'.boteam'
  t.after(()=>rm(archivePath,{force:true}))
  await exportWorkspaceBackup(ws.root,archivePath)
  const archive=new DatabaseSync(archivePath,{readOnly:true})
  try {
    assert.deepEqual(archive.prepare("SELECT name FROM records WHERE name LIKE 'bot_composio%' OR name LIKE 'bot_oauth%'").all(),[])
    assert.equal(archive.prepare('SELECT count(*) AS n FROM records WHERE cells LIKE ?').get('%'+key+'%')!.n,0)
  } finally {archive.close()}
})
test('removing or changing an MCP binding invalidates its signed grant and cancels an in-flight login',async t=>{
  const {ws,a,call}=await fixture(t,{serviceRequest:async(url: string)=>{
    if (new URL(url).pathname==='/mcp') return new Response(null,{status:401})
    return json({})
  }})
  const get=()=>ws.handle('botOwnTools',{id:a})
  const url='https://one.example/mcp'
  let config=await get()
  config=await ws.handle('botSetOwnTool',{id:a,revision:config.revision,tool:{name:'mail',url}})
  const pending=call(a,'login',{name:'mail'})
  await call(a,'cancel',{name:'mail'})
  await assert.rejects(pending)
  assert.equal((await call(a,'status')).tools.length,0)
  ws.db.run("INSERT INTO bot_oauth_tools VALUES(?,?,?,'fake-grant',NULL,'expired')",a,'mail',url)
  config=await ws.handle('botSetOwnTool',{id:a,revision:config.revision,previous:'mail',tool:{name:'mail',url:'https://two.example/mcp'}})
  assert.equal(ws.db.get('SELECT count(*) AS n FROM bot_oauth_tools WHERE botId=?',a)!.n,0)
})
test('sharing publishes reviewed HTTP descriptors; the destination owner adds its own credentials before a tool runs',async t=>{
  const {buildShareArchive,readShareArchive,sha256}=await import('../desktop/bot-share-archive.mts')
  const {prepareBotShare}=await import('../desktop/bot-sharing.mts')
  const {ws,a,call}=await fixture(t,{serviceRequest:async(_url: string,init: RequestInit & { body?: string })=>{
    assert.equal(new Headers(init.headers).get('x-api-key'),'recipient-value')
    return json({ok:true})
  }})
  let config=await ws.handle('botOwnTools',{id:a})
  config=await ws.handle('botSetOwnTool',{id:a,revision:config.revision,tool:{name:'command',command:'local-helper',args:[]}})
  config=await ws.handle('botSetOwnTool',{id:a,revision:config.revision,tool:{name:'mail',url:'https://mcp.example.org/mcp?access_token=senderprivate'}})
  const choices=await call(a,'shareChoices')
  assert.deepEqual(choices.tools,[{name:'mail',url:'https://mcp.example.org/mcp',headerNames:[]}])
  const descriptor=prepareBotShare(ws,{id:a,revision:ws.botProfiles.files(a).revision,serviceSelection:choices})
  const {manifest,archive}=buildShareArchive({...descriptor,tools:[{...choices.tools[0]!,headerNames:['x-api-key']}],connectors:[{kind:'linear'}]},a)
  const template=readShareArchive(archive,{compressedBytes:archive.length,archiveSha256:sha256(archive),packageId:manifest.packageId,versionId:manifest.versionId,packageDigest:manifest.botDigest})
  assert.deepEqual(template.connectors,[{kind:'linear'}])
  assert.ok(!JSON.stringify(template).includes('senderprivate'))
  const recipient=await ws.handle('createBot',{name:'Imported',accountId:'a',template})
  assert.deepEqual((await ws.handle('botOwnTools',{id:recipient})).servers,[])
  const rows=await call(recipient,'sharedSetup')
  const tool=rows.find(r=>r.kind==='tool')
  await assert.rejects(call(a,'installShared',{setupId:tool!.id,headers:{'x-api-key':'recipient-value'}}),/待确认/)
  await assert.rejects(call(recipient,'installShared',{setupId:tool!.id,headers:{}}),/认证字段/)
  await call(recipient,'installShared',{setupId:tool!.id,headers:{'x-api-key':'recipient-value'}})
  config=await ws.handle('botOwnTools',{id:recipient})
  assert.deepEqual(config.servers,[{name:'mail',url:'https://mcp.example.org/mcp'}])
  const relay=await ws.botServices.native(recipient,config.servers,new AbortController().signal)
  try {assert.deepEqual(await (await fetch(relay.servers[0]!.url!)).json(),{ok:true})}
  finally {relay.close!()}
})

test('an owner desktop Google client signs in on loopback, grants only selected Bots, reconnects after provider revocation and signs out across Bots',async t=>{
  const email='fixture@example.test',clientId='fixture.apps.googleusercontent.com',scope='https://www.googleapis.com/auth/gmail.readonly'
  let phase='initial',challenge: string | null,reads=0,revocations=0,reopening: string | undefined
  const {ws,a,b,call}=await fixture(t,{
    openServiceUrl:async (raw: string)=>{
      if(reopening){assert.equal(raw,reopening);return}
      const login=new URL(raw)
      assert.equal(login.origin,'https://accounts.google.com')
      assert.equal(login.searchParams.get('client_id'),clientId)
      assert.ok(login.searchParams.get('scope')!.includes(scope))
      assert.equal(login.searchParams.get('code_challenge_method'),'S256')
      challenge=login.searchParams.get('code_challenge')
      const owner=phase==='reconnect' ? b : a
      assert.equal((await call(owner,'googleStatus')).canReopen,true)
      reopening=raw
      await call(owner,'googleReopen')
      reopening=undefined
      if(phase==='reconnect') assert.equal(login.searchParams.get('login_hint'),email)
      const callback=new URL(login.searchParams.get('redirect_uri')!)
      callback.search=new URLSearchParams({code:'local',state:'wrong'}).toString()
      assert.equal((await fetch(callback)).status,400)
      callback.searchParams.set('state',login.searchParams.get('state')!)
      assert.equal((await fetch(callback)).status,200)
      await assert.rejects(call(owner,'googleReopen'),/重新打开/)
    },
    serviceRequest:async(raw: string,init: RequestInit & { body?: string })=>{
      const url=new URL(raw)
      if(url.href==='https://oauth2.googleapis.com/token') {
        const body=new URLSearchParams(init.body!)
        assert.equal(body.get('client_secret'),'owner-client')
        if(body.get('grant_type')==='refresh_token')return Response.json({error:'invalid_grant'},{status:400})
        assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),challenge)
        return json({scope,access_token:'google-read',refresh_token:'google-refresh',expires_in:3600})
      }
      if(url.href==='https://oauth2.googleapis.com/revoke'){++revocations;return json({})}
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer google-read')
      if(url.href==='https://openidconnect.googleapis.com/v1/userinfo')return json({email,sub:'user-1',email_verified:true})
      assert.equal(url.host,'gmail.googleapis.com')
      reads++
      return phase==='ended' ? Response.json({error:{}},{status:401}) : json({messages:[{id:'self-owned-message'}]})
    }})
  await call(a,'googleClient',{clientFile:JSON.stringify({installed:{client_id:clientId,client_secret:'owner-client',project_id:'own-project',token_uri:'https://ignored.example'}})})
  await call(a,'googleLogin',{choices:['gmail','calendar']})
  assert.deepEqual((await call(a,'googleStatus')).accounts,[{email,state:'connected',choices:['gmail'],selected:true}])
  assert.equal((await call(b,'googleStatus')).accounts[0]!.selected,false)
  const google=ws.botServices.google,signal=new AbortController().signal,verify=()=>{}
  const raw={account:email,action:'gmail_list',query:'is:unread'}
  assert.deepEqual(google.tool(b,verify,signal),[])
  assert.deepEqual((await google.tool(a,verify,signal)[0]!.call(raw) as {messages: unknown[]}).messages,[{id:'self-owned-message'}])
  await call(b,'googleBind',{email,enabled:true})
  await assert.rejects(async () => google.tool(b,verify,signal)[0]!.call({...raw,action:'calendar_events'}),/未获准/)
  const active=google.tool(a,verify,signal)[0]!
  await call(a,'googleBind',{email,enabled:false})
  await assert.rejects(async () => active.call(raw),/未获准/)
  phase='ended'
  await assert.rejects(async () => google.tool(b,verify,signal)[0]!.call(raw),/已失效/)
  assert.equal((await call(b,'googleStatus')).accounts[0]!.state,'reconnect')
  phase='reconnect'
  await call(b,'googleLogin',{email,choices:['gmail']})
  assert.equal((await call(a,'googleStatus')).accounts[0]!.selected,false)
  await call(b,'googleLogout',{email})
  assert.deepEqual(google.tool(b,verify,signal),[])
  assert.equal(revocations,1)
  assert.equal(reads,2)
  assert.ok(!JSON.stringify(ws.snapshot()).includes('owner-client'))
})

test('Files consent exposes scoped Docs and Sheets tools and older Drive-only grants stay read-only',async t=>{
  const email='files@example.test',base='https://www.googleapis.com/auth/'
  let grant='drive documents spreadsheets',lastRequest
  const {ws,a,b,call}=await fixture(t,{
    async openServiceUrl(raw: string) {
      const auth=new URL(raw),callback=new URL(auth.searchParams.get('redirect_uri')!)
      const requested=auth.searchParams.get('scope')!.split(' ')
      for(const name of ['drive','documents','spreadsheets'])assert.ok(requested.includes(base+name))
      callback.search=new URLSearchParams({code:'files',state:auth.searchParams.get('state')!}).toString()
      assert.equal((await fetch(callback)).status,200)
    },
    async serviceRequest(url: URL,init: RequestInit & { body?: string }) {
      if(url.host==='oauth2.googleapis.com')return json({scope:grant.split(' ').map(s=>base+s).join(' '),access_token:'test-access',refresh_token:'test-refresh'})
      if(url.host==='openidconnect.googleapis.com')return json({email,sub:'files-sub',email_verified:true})
      lastRequest={path:url.pathname,method:init.method || 'GET',body:init.body}
      if(url.pathname==='/upload/drive/v3/files')return json({id:'file-1234567890',name:'Budget',mimeType:'application/vnd.google-apps.document'})
      if(url.pathname==='/v4/spreadsheets')return json({spreadsheetId:'sheet-1234567890',properties:{title:'Purchases'},sheets:[]})
      throw Error('Unexpected Google endpoint '+url.pathname)
    }
  })
  await call(a,'googleClient',{clientFile:JSON.stringify({installed:{client_id:'test.apps.googleusercontent.com',client_secret:'test-client',project_id:'unit'}})})
  const tools=(id: string,readOnly=false)=>ws.botServices.google.tool(id,()=>{},new AbortController().signal,{readOnly})
  await call(a,'googleLogin',{choices:['files']})
  const byName=(name: string)=>tools(a).find(t=>t.definition.name===name)
  const docs=byName('bot_google_docs_create'),sheets=byName('bot_google_sheets_create')
  assert.ok(docs && sheets)
  assert.equal((await docs.call({account:email,title:'Budget',markdown:'# Hello'}) as {title: string}).title,'Budget')
  assert.equal(lastRequest!.path,'/upload/drive/v3/files')
  assert.match(Buffer.from(lastRequest!.body).toString(),/text\/markdown/)
  assert.equal((await sheets.call({account:email,title:'Purchases'}) as {title: string}).title,'Purchases')
  assert.equal(lastRequest!.path,'/v4/spreadsheets')
  assert.ok(!tools(a,true).some(t=>t.definition.name.endsWith('_create')))
  assert.ok(!tools(b).length)
  assert.equal((await call(a,'googleStatus')).accounts[0]!.filesAccess,'write')
  await call(a,'googleBind',{email,enabled:false})
  await assert.rejects(async () => docs.call({account:email,title:'New',markdown:'Text'}),/未获准|更改/)
  await call(b,'googleBind',{email,enabled:true})
  ws.db.run('UPDATE bot_google_accounts SET grantedScopes=NULL WHERE email=?',email)
  assert.deepEqual(tools(b).map(x=>x.definition.name),['bot_google_read'])
  assert.equal((await call(b,'googleStatus')).accounts[0]!.filesAccess,'read')
  grant='drive.readonly documents'
  await call(b,'googleLogin',{email,choices:['files']})
  const partial=tools(b).map(t=>t.definition.name)
  assert.ok(partial.includes('bot_google_docs_replace'))
  assert.ok(!partial.includes('bot_google_sheets_write') && !partial.includes('bot_google_docs_create'))
})

const initialized = {jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'catalog',version:'1'}}}

test('a catalog app that initializes publicly still opens its advertised OAuth browser flow',async t=>{
  const issuer='https://login.catalog.example', url='https://tools.catalog.example/mcp'
  let opened
  const {ws,a,b,call}=await fixture(t,{
    openServiceUrl:async (href: string)=>{
      opened=new URL(href)
      const callback=new URL(opened.searchParams.get('redirect_uri')!)
      callback.search=new URLSearchParams({code:'accepted',state:opened.searchParams.get('state')!}).toString()
      assert.equal((await fetch(callback)).status,200)
    },
    serviceRequest:async(target: URL,init: RequestInit & { body?: string })=>{
      if(target.href===url)return json(initialized)
      if(target.pathname.startsWith('/.well-known/oauth-protected-resource'))
        return json({resource:url,authorization_servers:[issuer]})
      if(target.pathname==='/.well-known/oauth-authorization-server')return json({issuer,authorization_endpoint:issuer+'/approve',
        token_endpoint:issuer+'/token',registration_endpoint:issuer+'/register',response_types_supported:['code'],
        code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['client_secret_post']})
      if(target.pathname==='/register'){
        const meta=JSON.parse(init.body as string)
        assert.equal(meta.token_endpoint_auth_method,'client_secret_post')
        return json({...meta,client_id:'local-client',client_secret:'client-secret'})
      }
      if(target.pathname==='/token')return json({access_token:'authorized',token_type:'Bearer'})
      throw Error('Unexpected '+target)
    }
  })
  const tool={name:'provider',url}
  assert.deepEqual(await call(a,'addTool',tool),{...tool,auth:'browser'})
  assert.deepEqual(Array.from((await call(a,'status')).tools,row=>({...row})),[{...tool,state:'disconnected'}])
  assert.deepEqual((await ws.botServices.native(a,[tool],new AbortController().signal)).servers,[])
  await call(a,'login',{name:tool.name})
  assert.equal(opened!.origin+opened!.pathname,issuer+'/approve')
  assert.equal((await call(a,'addTool',tool)).auth,'connected')
  assert.deepEqual((await call(b,'status')).tools,[])
})

test('add by URL validates public MCP replies, refuses collisions and only exposes a keyed tool after verification',async t=>{
  const base='https://apps.example', stream=base+'/stream', locked=base+'/private'
  const {ws,a,call}=await fixture(t,{serviceRequest:async(url: URL,init: RequestInit & { body?: string })=>{
    if(url.href===stream)return new Response(new ReadableStream({start(c){
      c.enqueue(Buffer.from('event: message\r\ndata: '+JSON.stringify(initialized)+'\r\n\r\n'))
    }}),{headers:{'content-type':'text/event-stream'}})
    if(url.href===locked)return new Headers(init.headers).get('authorization')==='Bearer owner-key' ? json(initialized) : new Response(null,{status:401})
    if(url.pathname==='/broken')return new Response('Not a service')
    if(url.pathname==='/down')return new Response(null,{status:503})
    return new Response(null,{status:404})
  }})
  const read=()=>ws.handle('botOwnTools',{id:a})
  const name='custom'
  for(const suffix of ['/down','/broken'])await assert.rejects(call(a,'addTool',{name,url:base+suffix}))
  assert.deepEqual((await read()).servers,[])
  assert.equal((await call(a,'addTool',{name,url:stream})).auth,'none')
  await assert.rejects(call(a,'addTool',{name,url:locked}),/名称|地址/)
  const protectedTool={name:'keys',url:locked}
  assert.equal((await call(a,'addTool',protectedTool)).auth,'key')
  await assert.rejects(call(a,'toolKey',{name:'keys',key:'wrong'}))
  assert.deepEqual((await ws.botServices.native(a,[protectedTool],new AbortController().signal)).servers,[])
  await call(a,'toolKey',{name:'keys',key:'owner-key'})
  assert.deepEqual((await call(a,'status')).tools.map(row=>[row.name,row.state]),[['custom','public'],['keys','headers']])
  assert.deepEqual((await ws.botServices.native(a,[{name,url:stream}],new AbortController().signal)).servers,[{name,url:stream}])
  assert.ok(!JSON.stringify(await read()).includes('owner-key'))
  const native=await ws.botServices.native(a,[protectedTool],new AbortController().signal)
  try {assert.deepEqual(await (await fetch(native.servers[0]!.url!,{method:'POST',body:'{}'})).json(),initialized)}
  finally {native.close!()}
})

test('a desktop DNS proxy may resolve catalog HTTPS hosts to synthetic addresses without admitting private or custom targets',async()=>{
  const {allowedServiceAddress}=await import('../desktop/bot-service-network.mts')
  assert.equal(allowedServiceAddress('mcp.vercel.com','198.18.0.42'),true)
  assert.equal(allowedServiceAddress('app.datadoghq.eu','198.19.1.5'),true)
  assert.equal(allowedServiceAddress('mcp.vercel.com','127.0.0.1'),false)
  assert.equal(allowedServiceAddress('mcp.vercel.com','192.168.1.2'),false)
  assert.equal(allowedServiceAddress('custom.example','198.18.0.42'),false)
  assert.equal(allowedServiceAddress('mcp.vercel.com:8080','198.18.0.42'),false)
  assert.equal(allowedServiceAddress('custom.example','1.1.1.1'),true)
})

test('custom URL headers verify before save and are only available to the Bot relay',async t=>{
  const name='catalog-keyed', url='https://custom.example/mcp'
  const sent: (string | null)[]=[]
  const {ws,a,call}=await fixture(t,{serviceRequest:async(target: URL,init: RequestInit & { body?: string })=>{
    assert.equal(target.href,url)
    const key=new Headers(init.headers).get('x-api-key')
    sent.push(key)
    return key==='only-for-this-tool' ? json(initialized) : new Response(null,{status:401})
  }})
  const add=(headers: Record<string, string>)=>call(a,'addTool',{name,url,headers})
  await assert.rejects(add({host:'custom.example'}))
  assert.deepEqual(sent,[])
  await assert.rejects(add({'x-api-key':'wrong'}))
  assert.deepEqual((await ws.handle('botOwnTools',{id:a})).servers,[])
  assert.equal((await add({'X-Api-Key':'only-for-this-tool'})).auth,'connected')
  assert.deepEqual((await call(a,'shareChoices')).tools,[{name,url,headerNames:['x-api-key']}])
  await call(a,'logout',{name})
  assert.equal((await call(a,'status')).tools[0]!.state,'key-required')
  await call(a,'toolKey',{name,headers:{'x-api-key':'only-for-this-tool'}})
  const config=await ws.handle('botOwnTools',{id:a})
  assert.deepEqual(config.servers,[{name,url}])
  const relay=await ws.botServices.native(a,config.servers,new AbortController().signal)
  try {assert.deepEqual(await (await fetch(relay.servers[0]!.url!,{method:'POST',body:'{}'})).json(),initialized)}
  finally {relay.close!()}
})

test('first-time Slack and Google setup open official configuration pages before any account is connected',async t=>{
  const opened: URL[]=[]
  const {a,ws,call}=await fixture(t,{openServiceUrl:async (href: string)=>opened.push(new URL(href))})
  await call(a,'slackManaged',{operation:'socketAppPage'})
  await call(a,'googleClientPage')
  const [slack,google]=opened
  assert.equal(slack!.origin+slack!.pathname,'https://api.slack.com/apps')
  assert.equal(slack!.searchParams.get('new_app'),'1')
  const manifest=JSON.parse(slack!.searchParams.get('manifest_json')!)
  assert.equal(manifest.settings.socket_mode_enabled,true)
  assert.equal(manifest.display_information.name,ws.bot(a).name)
  assert.ok(manifest.settings.event_subscriptions.bot_events.includes('app_mention'))
  assert.ok(manifest.oauth_config.scopes.bot.includes('users:read'))
  assert.equal(google!.origin,'https://console.cloud.google.com')
  assert.equal(google!.pathname,'/auth/clients/create')
  await call(a,'googleClientPage',{step:'signIn'})
  assert.equal(opened.at(-1)!.origin+opened.at(-1)!.pathname,'https://accounts.google.com/AccountChooser')
  assert.equal(opened.at(-1)!.searchParams.get('continue'),google!.href)
  await call(a,'googleClientPage',{step:'apis',choices:['calendar','files']})
  assert.equal(opened.at(-1)!.pathname,'/apis/enableflow')
  assert.equal(opened.at(-1)!.searchParams.get('apiid'),'calendar-json.googleapis.com,drive.googleapis.com,docs.googleapis.com,sheets.googleapis.com')
  assert.equal((await call(a,'googleStatus')).project,'')
  assert.deepEqual((await ws.handle('botServices',{id:a,action:'slackManaged',operation:'status'})).teams,[])
})

test('Composio resolves managed, owner-configured, form and anonymous toolkits before creating a Bot session',async t=>{
  const toolkits=[
    {slug:'anonymous',auth_config_details:[{mode:'no_auth'}]},
    {slug:'public',auth_schemes:['NO_AUTH']},
    {slug:'manual',auth_schemes:['OAUTH2']},
    {slug:'api-key',auth_schemes:['API_KEY']},
    {slug:'managed',composio_managed_auth_schemes:['OAUTH2']},
  ]
  let configs: {id: string, status: string, toolkit: {slug: string}}[]=[], links=0, sessions=0, accountRows: {id: string, status: string, toolkit: {slug: string}}[]=[]
  const opened: string[]=[], configured: unknown[]=[]
  const {a,b,ws,call}=await fixture(t,{
    openServiceUrl:async (href: string)=>{opened.push(href)},
    serviceRequest:async (target: URL,init: RequestInit)=>{
      const path=new URL(target).pathname.replace('/api/v3.1','')
      if (path==='/toolkits') return json({items:toolkits})
      if (path.startsWith('/toolkits/')) return json(toolkits.find(row=>row.slug===path.slice(10)))
      if (path==='/auth_configs') return json({items:configs})
      if (path==='/tool_router/session') {sessions++;return json({session_id:'demo',mcp:{url:'https://backend.composio.dev/tool_router/demo/mcp'}})}
      if (path==='/tool_router/session/demo') {
        if(init.method==='PATCH' && JSON.parse(init.body as string).auth_configs) configured.push(JSON.parse(init.body as string).auth_configs)
        return json({config:{auth_configs:{existing:'keep'}}})
      }
      if (path.endsWith('/link')) {links++;return json({redirect_url:'https://connect.example.test/owner',connected_account_id:'owner-id'})}
      if (path==='/connected_accounts') return json({items:accountRows})
      throw Error('Unexpected '+path)
    },
  })
  await call(a,'projectKey',{key:'fixture'})
  assert.deepEqual((await call(a,'apps')).apps.map(row=>row.signIn),['none','none','own','key','composio'])
  assert.deepEqual(await call(a,'connect',{slug:'manual'}),{setup:true})
  assert.deepEqual(opened,['https://dashboard.composio.dev/~/project/auth-configs'])
  assert.equal(sessions,0)
  assert.deepEqual(await call(a,'connect',{slug:'anonymous'}),{ready:true})
  assert.equal(sessions,1)
  assert.equal(links,0)
  const bridge=await ws.botServices.native(a,[],new AbortController().signal)
  t.after(()=>bridge.close!())
  assert.deepEqual(bridge.servers.map(row=>row.name),['composio'])
  assert.equal((await call(b,'status')).hasSession,false)
  await call(a,'removeSession')
  assert.equal((await call(a,'status')).hasSession,false)
  assert.equal((await call(a,'status')).hasKey,true)
  configs=[{id:'own-config',status:'ENABLED',toolkit:{slug:'manual'}}]
  assert.equal((await call(a,'apps')).apps.find(row=>row.slug==='manual')!.signIn,'composio')
  await call(a,'connect',{slug:'manual'})
  assert.equal(opened.at(-1),'https://connect.example.test/owner')
  assert.equal(links,1)
  assert.deepEqual(configured,[{existing:'keep',manual:'own-config'}])
  await assert.rejects(call(a,'removeSession'),/登录|连接/)
  accountRows=[{id:'owner-id',toolkit:{slug:'manual'},status:'ACTIVE'}]
  await call(a,'accounts')
  await assert.rejects(call(a,'removeSession'),/账号/)
})

test('an app that needs owner configuration keeps its card ready until it has a pending account',async t=>{
  const pages: string[]=[]
  const {ws,a,call}=await fixture(t,{
    openServiceUrl:async (url: string)=>{pages.push(url)},
    serviceRequest:async (url: string)=>String(url).endsWith('/toolkits/manual')
      ? json({slug:'manual',auth_schemes:['OAUTH2']}) : json({items:[]}),
    adapters:{codex:{async run({account,bot,itemTool,emit}: WorkspaceTask) {
      await emit({type:'identity',key:account.identity,value:bot.name})
      await emit({type:'session',value:bot.id+'-thread'})
      const tool=itemTool!.companions!.find(row=>row.definition.name==='bot_connect_app')
      tool!.call({kind:'composio',target:'manual'})
      await emit({type:'text',value:'OK'})
    }}},
  })
  await call(a,'projectKey',{key:'fixture'})
  const chatId=await ws.handle('botHome',{id:a})
  await ws.handle('send',{chatId,recipients:[a],text:'connect app'})
  while(ws.lanes.size) await Promise.all(ws.lanes.values())
  const card=ws.snapshot().tasks.find(row=>row.serviceCards?.length)!.serviceCards![0]!
  await ws.handle('botServiceCard',{id:a,cardId:card.id,reply:'connect'})
  assert.deepEqual(pages,['https://dashboard.composio.dev/~/project/auth-configs'])
  const row=ws.db.get('SELECT state,pendingAccount FROM bot_service_cards WHERE id=?',card.id)!
  assert.equal(row.state,'ready')
  assert.equal(row.pendingAccount,null)
})
