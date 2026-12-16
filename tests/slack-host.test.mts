import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {randomBytes,createHmac} from 'node:crypto'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createSlackHost} from '../services/slack-host.mts'
import {slackBotScopes} from '../services/slack-platform.mts'

async function fixture(t: TestContext) {
  const dir=await mkdtemp(join(tmpdir(),'boteam-hosted-slack-')),file=join(dir,'host.sqlite')
  const alice=randomBytes(32).toString('hex'),bob=randomBytes(32).toString('hex'),encryptionKey=randomBytes(32)
  const credentials={client_id:'1111.2222',client_secret:'fake-client-secret',signing_secret:'unit-signing-secret'}
  const posts: Record<string, string>[]=[],apiCalls: string[]=[]
  const clock={time:Date.now()}
  let host: ReturnType<typeof createSlackHost>,port=0,installer='UADMIN',serial=0,origin: string,loseCreateResponse=false
  const signed=(data: unknown)=>{const raw=JSON.stringify(data),ts=Math.floor(clock.time/1000).toString()
    return {'x-slack-request-timestamp':ts,'x-slack-signature':'v0='+createHmac('sha256',credentials.signing_secret).update('v0:'+ts+':'+raw).digest('hex')}}
  const slackFetch: typeof fetch = async(raw,init={})=>{
    const url=String(raw)
    assert.equal(new URL(url).origin,'https://slack.com')
    const method=new URL(url).pathname.slice(5),fields=Object.fromEntries(init.body as URLSearchParams);apiCalls.push(method)
    let data
    if(method==='tooling.tokens.rotate') data={token:'config-token',refresh_token:'rotated-test-refresh',exp:Math.floor(clock.time/1000)+80000,team_id:'T1',user_id:'UADMIN'}
    else if(method==='apps.manifest.create'){assert.equal((init.headers as Record<string, string>).authorization,'Bearer config-token');const m=JSON.parse(fields.manifest!);assert.equal(m.settings.event_subscriptions,undefined);data={app_id:'A'+(++serial),credentials}
      if(loseCreateResponse){loseCreateResponse=false;throw Error('response lost after creation')}}
    else if(method==='apps.manifest.update'){
      const m=JSON.parse(fields.manifest!),evt=new URL(m.settings.event_subscriptions.request_url)
      const challenge={type:'url_verification',challenge:'local-challenge'}
      const res=await fetch(origin+evt.pathname,{method:'POST',headers:signed(challenge),body:JSON.stringify(challenge)})
      assert.deepEqual(await res.json(),{challenge:'local-challenge'})
      data={}
    }else if(method==='oauth.v2.access'){
      assert.equal(fields.client_secret,credentials.client_secret)
      data={app_id:'A'+serial,authed_user:{id:installer},team:{id:'T1',name:'Test team'},bot_user_id:'UBOT',access_token:'xoxb-fake-install',scope:slackBotScopes.join(',')}
    }else if(method==='users.info')data={user:{id:installer,name:'admin',profile:{display_name:'Workspace Admin',image_72:'https://avatars.slack-edge.com/example.png'}}}
    else if(method==='users.list'){
      assert.equal(fields.limit,'200')
      if(fields.cursor){assert.equal(fields.cursor,'page/2=');data={members:[{id:'UB',name:'Fin'}]}}
      else data={members:[{id:'UA',profile:{display_name:'Sam'}},{id:'UBOT',is_bot:true}],response_metadata:{next_cursor:'page/2='}}
    }
    else if(method==='chat.postMessage'){posts.push(fields);data={ts:'1234567890.'+String(posts.length).padStart(6,'0')}}
    else if(method==='apps.uninstall')data={}
    else throw Error('Unexpected Slack method '+method)
    return Response.json({ok:true,...data})
  }
  const start=()=>{host=createSlackHost({databasePath:file,publicOrigin:'https://isolated.example',accessToken:alice,additionalOwners:{other:bob},encryptionKey,slackFetch,now:()=>clock.time})}
  start()
  const server=createServer((req,res)=>host.handler(req,res))
  server.listen(0,'127.0.0.1');await once(server,'listening');port=(server.address()! as import('node:net').AddressInfo).port;origin='http://127.0.0.1:'+port
  t.after(async()=>{await new Promise(done=>server.close(done));host.close();await rm(dir,{recursive:true,force:true})})
  async function request(path: string,body?: unknown,token=alice,method=body?'POST':'GET'){
    const res=await fetch(origin+path,{method,headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body ? JSON.stringify(body) : undefined})
    return {status:res.status,...await res.json()}
  }
  const apps='/v1/bots/my-bot/slack'
  const install=(extras={})=>request(apps+'/apps',{v:1,teamId:'T1',name:'BoTeam reviewer',computerName:'My Mac',...extras})
  const callback=async (link: {authorizeUrl: string})=>{
    const u=new URL(link.authorizeUrl)
    assert.equal(u.origin,'https://slack.com')
    return (await fetch(origin+'/slack/oauth/callback?'+new URLSearchParams({state:u.searchParams.get('state')!,code:'mock-code'}))).status
  }
  const events=async(id='Ev1',good=true)=>{
    const e={type:'event_callback',api_app_id:'A'+serial,team_id:'T1',event_id:id,
      event:{type:'message',channel:'D123',ts:'1234567890.100000',user:'UADMIN',text:'Hello'}}
    return (await fetch(origin+'/slack/events/A'+serial,{method:'POST',headers:good?signed(e):{},body:JSON.stringify(e)})).status
  }
  return {apps,posts,apiCalls,clock,request,install,callback,events,alice,bob,file,
    grant:(token=alice)=>request('/v1/slack/grants',{refreshToken:'xoxe-test-rotating-token'},token),
    setInstaller(id: string){installer=id},loseNextCreateResponse(){loseCreateResponse=true},restart(){host.close();start()}}
}

test('hosted Slack installation verifies events, keeps the old desktop identity until approved and always posts agent replies as the app',async t=>{
  const f=await fixture(t)
  assert.equal((await f.request('/v1/slack/grants',null,'wrong')).status,401)
  await f.grant()
  const old=await f.install(),link=await f.install()
  assert.equal(await f.callback(old),410)
  f.setInstaller('UOTHER');assert.equal(await f.callback(link),403)
  assert.equal((await f.request(f.apps)).teams[0].oauthFailure,'other_user')
  f.setInstaller('UADMIN')
  const approved=await f.install()
  assert.equal(await f.callback(approved),200);assert.equal(await f.callback(approved),410)
  assert.equal((await f.request(f.apps)).teams[0].state,'installed')
  const directory=await f.request(f.apps+'/members?team=T1')
  assert.deepEqual(directory.members,[{id:'UA',name:'Sam'}])
  assert.equal(directory.complete,false)
  const end=await f.request(f.apps+'/members?team=T1&cursor='+encodeURIComponent(directory.nextCursor))
  assert.deepEqual(end.members,[{id:'UB',name:'Fin'}]);assert.equal(end.complete,true)
  assert.equal(await f.events('bad',false),401)
  assert.equal(await f.events(),200);assert.equal(await f.events('mention_duplicate'),200)
  const events=(await f.request(f.apps+'/inbox')).events
  assert.equal(events.length,1)
  await f.request(f.apps+'/ack',{teamId:'T1',id:events[0].id})
  const post=(author: string,id: string,channel='D123')=>f.request(f.apps+'/posts',{author,teamId:'T1',channel,text:'Hello',clientMessageId:id})
  assert.equal((await post('bot','bad-address','CUNSEEN')).status,403)
  const setupState=new URL(approved.authorizeUrl).searchParams.get('state')
  const choose=(postAs: string,extras={})=>f.request(f.apps+'/post-as',{teamId:'T1',postAs,...extras})
  assert.equal((await choose('person',{setupState})).applied,true)
  await post('host','post1');await post('host','post1')
  assert.equal(f.posts.length,1);assert.equal(f.posts[0]!.username,'Workspace Admin');assert.ok(f.posts[0]!.icon_url)
  await post('bot','post2');assert.equal(f.posts[1]!.username,undefined);assert.equal(f.posts[1]!.icon_url,undefined)
  const pending=await choose('computer',{setupState})
  assert.equal((await f.request(f.apps)).teams[0].postAsPending,'computer')
  f.restart();await post('host','post3');assert.equal(f.posts[2]!.username,'Workspace Admin')
  f.setInstaller('UOTHER');assert.equal(await f.callback(pending),403)
  assert.equal((await f.request(f.apps)).teams[0].postAs,'person')
  f.setInstaller('UADMIN')
  const cancel=await choose('computer');await choose('person',{cancel:true});assert.equal(await f.callback(cancel),410)
  const newLink=await choose('computer');assert.equal(await f.callback(newLink),200)
  await post('host','post4');assert.equal(f.posts[3]!.username,'My Mac')
  await f.request(f.apps+'?team=T1',null,f.alice,'DELETE');assert.equal((await f.request(f.apps)).teams.length,0)
  assert.ok(f.apiCalls.includes('apps.uninstall'))
  const contents=await readFile(f.file)
  assert.ok(!contents.includes('fake-client-secret'));assert.ok(!contents.includes('xoxb-fake-install'))
})

test('a workspace administrator can redeem a five-minute setup handoff without access to the owner’s chat, tokens or post identity',async t=>{
  const f=await fixture(t),args={teamId:'T1',name:'My bot',computerName:'Local Mac'}
  await f.grant(f.bob)
  assert.deepEqual((await f.request('/v1/slack/grants')).teams,[])
  const give=()=>f.request(f.apps+'/handoffs',args)
  const redeem=(code: string,token=f.bob)=>f.request('/v1/slack/handoffs/redeem',{code},token)
  const cancelled=await give()
  assert.equal((await f.request(f.apps+'/handoffs?team=T1',null,f.alice,'DELETE')).status,200)
  assert.equal((await redeem(cancelled.code)).status,410)
  const first=await give(),next=await give()
  assert.equal((await redeem(first.code)).status,410)
  assert.equal((await redeem(next.code,f.alice)).status,409)
  f.clock.time+=5*60000
  assert.equal((await redeem(next.code)).status,410)
  const {code}=await give()
  const both=await Promise.all([redeem(code),redeem(code)])
  assert.deepEqual(both.map(r=>r.status).sort(),[200,410])
  assert.equal(await f.callback(both.find(r=>r.status===200)),200)
  assert.equal((await f.request(f.apps)).teams[0].installerUserId,'UADMIN')
  assert.deepEqual((await f.request(f.apps,null,f.bob)).teams,[])
  assert.deepEqual((await f.request(f.apps+'/inbox',null,f.bob)).events,[])
  assert.equal((await f.request(f.apps+'/post-as',{postAs:'person',teamId:'T1'},f.bob)).status,404)
  const expired=await f.install()
  f.clock.time+=30*60000
  assert.equal(await f.callback(expired),410)
})

test('a lost Slack manifest acknowledgement requires confirmation before creating another app',async t=>{
  const f=await fixture(t)
  await f.grant()
  f.loseNextCreateResponse()
  assert.equal((await f.install()).status,502)
  f.restart()
  assert.equal((await f.request(f.apps)).state,'uncertain')
  assert.equal((await f.install()).error,'confirm_recreate')
  assert.equal(f.apiCalls.filter(m=>m==='apps.manifest.create').length,1)
  assert.equal((await f.install({confirmRecreate:true})).status,200)
  assert.equal(f.apiCalls.filter(m=>m==='apps.manifest.create').length,2)
})
