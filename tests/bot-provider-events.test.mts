import type { FollowupRequest } from '../desktop/adapters/types.mts'
import { mutable, partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac,randomUUID } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const previous=process.env.BOTEAM_WEBHOOK_ORIGIN
  process.env.BOTEAM_WEBHOOK_ORIGIN='https://boteam.example'
  const root=await mkdtemp(join(tmpdir(),'boteam-provider-events-'))
  const answers: FollowupRequest[]=[],opened: string[]=[]
  const ws=new Workspace(partial({root,adapters:{codex:fixtureAdapter({answerPeerQuestion:async input=>{answers.push(input);return 'read event'}})},
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(v).reverse(),decryptString:v=>Buffer.from(v).reverse().toString()},
    openServiceUrl:async url=>{ opened.push(url) }}))
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true});if(previous===undefined)delete process.env.BOTEAM_WEBHOOK_ORIGIN;else process.env.BOTEAM_WEBHOOK_ORIGIN=previous})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('owner','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{name:'Alpha',accountId:'owner'}),other=await ws.handle('createBot',{name:'Bravo',accountId:'owner'})
  const connected=(bot: string,provider: string,account: string,installs: {id: string}[]=[])=>ws.db.run('INSERT INTO bot_native_grants VALUES(?,?,?,?,?,?,?,NULL)',bot,provider,account,'Owner','connected',JSON.stringify(installs),randomUUID())
  const action=<K extends Extract<Payload<'botServices'>, { action: 'nativeConnector' }>['operation']>(provider: string,accountId: string,operation: K,options={},id=bot) => ws.handle('botServices', {id,action:'nativeConnector',provider,accountId,operation,...options} as Extract<Payload<'botServices'>, { action: 'nativeConnector' }> & { operation: K })
  const calls=()=>ws.db.all<{taskId: string; chatId: string; payload: string; actor: string}>('SELECT * FROM bot_provider_deliveries ORDER BY rowid')
  const send=async(view: { url?: string; port?: number },secret: string,kind: string,payload: unknown,delivery: string=randomUUID())=>{
    const provider=new URL(view.url!).pathname.split('/')[2],bytes=JSON.stringify(payload)
    const mac=createHmac('sha256',secret).update(bytes).digest('hex')
    const headers: Record<string, string>=provider==='github'?{'x-github-delivery':delivery,'x-hub-signature-256':'sha256='+mac,'x-github-event':kind}
      :{'linear-delivery':delivery,'linear-signature':mac,'linear-event':kind}
    const response=await fetch('http://127.0.0.1:'+view.port+new URL(view.url!).pathname,{method:'POST',headers:{'content-type':'application/json',...headers},body:bytes})
    return response.status
  }
  return {ws,bot,other,answers,opened,connected,action,calls,send}
}

test('GitHub accepts signed permitted comments and assignments only on the connected installation and keeps one isolated conversation',async t=>{
  const {ws,bot,other,connected,action,calls,send,answers}=await fixture(t)
  connected(bot,'github','21',[{id:'37'}])
  connected(other,'github','52',[{id:'99'}])
  const key='github-test-signing-key',grant=ws.botServices.nativeConnectors
  ws.db.run('INSERT INTO bot_github_registration VALUES(?,?)',bot,grant.seal({slug:'alpha-test'}))
  const view=await action('github','21','configureEvents',{secret:key})
  assert.equal(view.mention,'@alpha-test')
  assert.ok(view.url!.startsWith('https://boteam.example/hooks/github/'))
  assert.ok(!JSON.stringify(view).includes(key))
  const outsider=await action('github','52','configureEvents',{secret:'other-bot-signing-secret'},other)
  assert.equal(outsider.mention,'@boteam-bots '+outsider.handle)
  const comment={action:'created',installation:{id:37},sender:{id:21,type:'User'},repository:{id:12},issue:{id:9,number:4,title:'Question'},
    comment:{id:41,user:{id:21},body:'@boteam-bots '+view.handle+' please read the question',html_url:'https://github.com/acme/repo/issues/4#issuecomment-41'}}
  const id=randomUUID()
  assert.equal(await send(view,'wrong-key','issue_comment',comment),401)
  assert.equal(await send(outsider,key,'issue_comment',comment),401)
  assert.equal(await send(view,key,'issue_comment',{...comment,installation:{id:99}}),202)
  assert.equal(await send(view,key,'issue_comment',{...comment,sender:{id:52,type:'User'},comment:{...comment.comment,user:{id:52}}}),202)
  assert.equal(await send(view,key,'issue_comment',{...comment,comment:{...comment.comment,body:'@boteam-bots '+view.handle+'Else'}}),202)
  assert.equal(calls().length,0)
  assert.equal(await send(view,key,'issue_comment',comment,id),202)
  assert.equal(await send(view,key,'issue_comment',comment,id),202)
  assert.equal(await send(view,key,'issue_comment',comment),202)
  assert.equal(calls().length,1)
  const first=calls()[0]!
  assert.equal(ws.botServices.webhooks.receipt(first.taskId,bot)!.allowed,1)
  assert.equal(ws.botServices.webhooks.receipt(first.taskId,other)!.allowed,0)
  const assigned={...comment,action:'assigned',assignee:{id:21},comment:undefined}
  assert.equal(await send(view,key,'issues',assigned),202)
  assert.equal(calls().length,2)
  assert.equal(calls()[1]!.chatId,first.chatId)
  // Granting the same user on a different installation cannot authorize this delivery.
  ws.db.run("INSERT INTO bot_native_people VALUES(?, 'github', '21','99','52','guest')",bot)
  const guest={...comment,sender:{id:52,type:'User'},comment:{...comment.comment,user:{id:52}}}
  assert.equal(await send(view,key,'issue_comment',guest),202)
  assert.equal(calls().length,2)
  ws.db.run("INSERT INTO bot_native_people VALUES(?, 'github', '21','37','52','guest')",bot)
  assert.equal(await send(view,key,'issue_comment',guest),202)
  const member=calls()[2]!
  assert.equal(member.actor,'52')
  ws.db.run("DELETE FROM bot_native_people WHERE userId='52' AND place='37'")
  assert.equal(ws.botServices.webhooks.receipt(member.taskId,bot)!.allowed,0)
  for(let i=0;i<100 && !answers.length;i++)await sleep(15)
  assert.ok(answers.some(answer=>answer.transcript.includes('please read the question')))
  assert.ok(answers.every(answer=>!('tools' in answer) && !('mcpServers' in answer)))
  // A delivery's event-name header is unsigned; a comment deletion cannot become an installation revocation.
  assert.equal(await send(view,key,'installation',{...comment,action:'deleted'}),202)
  assert.equal(ws.botServices.webhooks.receipt(first.taskId,bot)!.allowed,1)
  assert.equal(await send(view,key,'installation',{action:'suspend',installation:{id:37,app_id:42,account:{id:39}}}),202)
  assert.equal(ws.botServices.webhooks.receipt(first.taskId,bot)!.allowed,0)
  assert.equal((await action('github','21','status')).accounts[0]!.state,'install')
})

test('Linear checks its signed timestamp, workspace, account, mention, changed labels and assignment then invalidates queued work on disconnect',async t=>{
  const {ws,bot,other,connected,action,calls,send,opened}=await fixture(t)
  const owner=randomUUID(),issue=randomUUID(),org=randomUUID(),labelId=randomUUID(),key='linear-test-signing-key'
  connected(bot,'linear',owner)
  const view=await action('linear',owner,'configureEvents',{secret:key,labelId})
  assert.equal(view.mention,'@BoTeam '+view.handle)
  await action('linear',owner,'eventSettingsPage')
  assert.deepEqual(opened,['https://linear.app/settings/api'])
  const payload={type:'Issue',action:'update',actor:{type:'user',id:owner},data:{id:issue,title:'Release',labelIds:[labelId]},updatedFrom:{labelIds:[]},organizationId:org,webhookTimestamp:Date.now()}
  assert.equal(await send(view,key,'Issue',{...payload,webhookTimestamp:Date.now()-61000}),401)
  assert.equal(await send(view,'wrong-signer','Issue',payload),401)
  assert.equal(await send(view,key,'Issue',{...payload,actor:{type:'user',id:randomUUID()}}),202)
  assert.equal(await send(view,key,'Issue',{...payload,updatedFrom:{labelIds:[labelId]}}),202)
  assert.equal(calls().length,0)
  assert.equal(await send(view,key,'Issue',payload),202)
  assert.equal(await send(view,key,'Issue',payload),202)
  assert.equal(calls().length,1)
  const comment={...payload,type:'Comment',action:'create',data:{id:randomUUID(),issueId:issue,body:'@BoTeam '+view.handle+' review this'},updatedFrom:undefined}
  assert.equal(await send(view,key,'Comment',{...comment,organizationId:randomUUID()}),202)
  assert.equal(calls().length,1)
  assert.equal(await send(view,key,'Comment',comment),202)
  assert.equal(await send(view,key,'Issue',{...payload,updatedFrom:{assigneeId:null},data:{id:issue,assigneeId:owner}}),202)
  assert.deepEqual(calls().map(row=>JSON.parse(row.payload).reason),['label','mention','assigned'])
  assert.equal(new Set(calls().map(row=>row.chatId)).size,1)
  const {taskId}=calls()[0]!
  assert.equal(ws.botServices.webhooks.receipt(taskId,other)!.allowed,0)
  await action('linear',owner,'disableEvents')
  assert.equal(ws.botServices.webhooks.receipt(taskId,bot)!.allowed,0)
  assert.equal(await send(view,key,'Issue',payload),404)
  await action('linear',owner,'enableEvents')
  assert.equal(ws.botServices.webhooks.receipt(taskId,bot)!.allowed,0)
  await action('linear',owner,'disconnect')
  assert.equal(await send(view,key,'Issue',payload),404)
  assert.equal(ws.botServices.webhooks.receipt(taskId,bot)!.allowed,0)
})


test('GitHub organization registration posts a private manifest with public event subscriptions and stores the generated signing secret',async t=>{
  const {ws,bot,connected,action,calls,send}=await fixture(t)
  const secret='manifest-generated-webhook-key'
  let hook,app
  mutable(ws.botServices).open=async (raw: string)=>{
    const html=await (await fetch(raw)).text()
    assert.match(html,/action="https:\/\/github.com\/organizations\/acme\/settings\/apps\/new\?state=/)
    app=JSON.parse(html.match(/name="manifest" value="([^"]+)"/)![1]!.replaceAll('&quot;','"').replaceAll('&amp;','&'))
    hook=app.hook_attributes
    assert.equal(app.public,false)
    assert.equal(hook.active,true)
    assert.deepEqual(app.default_events,['issues','issue_comment','pull_request','pull_request_review_comment'])
    const callback=new URL(app.redirect_url)
    callback.search=new URLSearchParams({code:'manifest',state:html.match(/apps\/new\?state=([\w-]+)/)![1]!}).toString()
    assert.equal((await fetch(callback)).status,200)
  }
  mutable(ws.botServices).send=async raw=>{
    assert.ok(raw instanceof URL)
    assert.equal(raw.href,'https://api.github.com/app-manifests/manifest/conversions')
    return Response.json({client_id:'Iv.fixture',client_secret:'oauth-secret',slug:'org-bot',webhook_secret:secret})
  }
  await ws.handle('botServices',{id:bot,action:'nativeConnector',provider:'github',operation:'register',organization:'acme'})
  connected(bot,'github','11',[{id:'42'}])
  const view=await action('github','11','eventStatus')
  assert.equal(view.mention,'@org-bot')
  assert.equal(view.url,hook!.url)
  assert.equal(view.enabled,true)
  assert.ok(!JSON.stringify(view).includes(secret))
  assert.deepEqual(await send(view,secret,'issues',{action:'opened',sender:{type:'User',id:11},installation:{id:42},repository:{id:13},issue:{number:4,body:view.mention+' read me'}}),202)
  assert.equal(calls().length,1)
})

test('outbound GitHub replies use the signed subject with its own grant, ignore echoes and arbitrary payload URLs, and honor opt-out',async t=>{
  const {ws,bot,connected,action,calls,send}=await fixture(t)
  connected(bot,'github','21',[{id:'37'}])
  const key='github-test-signing-key',grant=ws.botServices.nativeConnectors
  ws.db.run('INSERT INTO bot_github_registration VALUES(?,?)',bot,grant.seal({slug:'alpha-test'}))
  ws.db.run('UPDATE bot_native_grants SET secret=? WHERE botId=?',grant.seal({tokens:{access_token:'fixture-owner'}}),bot)
  const view=await action('github','21','configureEvents',{secret:key})
  const posts: {path: string; variables?: {input: {subjectId: string; body: string}}}[]=[]
  mutable(ws.botServices).send=async(url,init={})=>{
    assert.ok(url instanceof URL)
    assert.equal(url.origin,'https://api.github.com')
    assert.equal((init.headers as Record<string, string>).authorization,'Bearer fixture-owner')
    posts.push({path:url.pathname,...JSON.parse(init.body as string)})
    return Response.json(url.pathname==='/graphql' ? {data:{addComment:{commentEdge:{node:{id:'test-comment'}}}}} : {id:102})
  }
  const event={action:'created',installation:{id:37},sender:{id:21,type:'User'},repository:{id:12,full_name:'acme/repo'},issue:{node_id:'I_kwFixture',number:4},
    comment:{id:41,user:{id:21},body:view.mention+'[bot] read',html_url:'https://example.org/untrusted-url'}}
  assert.equal(await send(view,key,'issue_comment',event),202)
  async function wait(count: number){for(let i=0;i<200 && posts.length<count;i++)await sleep(10);assert.equal(posts.length,count)}
  await wait(1)
  assert.ok(posts[0]?.variables)
  assert.equal(posts[0].path,'/graphql')
  assert.equal(posts[0].variables.input.subjectId,'I_kwFixture')
  assert.ok(posts[0].variables.input.body.startsWith('read event'))
  const marker=posts[0].variables.input.body.split('\n').at(-1)
  assert.equal(await send(view,key,'issue_comment',{...event,comment:{...event.comment,id:101,body:'@alpha-test echo\n\n'+marker}}),202)
  assert.equal(calls().length,1)
  const review={...event,issue:undefined,pull_request:{number:7,node_id:'PR_kwOther'},comment:{...event.comment,id:107,in_reply_to_id:104}}
  assert.equal(await send(view,key,'pull_request_review_comment',review),202)
  await wait(2)
  assert.equal(posts[1]!.path,'/repos/acme/repo/pulls/7/comments/104/replies')
  await action('github','21','toggleEventReplies',{enabled:false})
  assert.equal(await send(view,key,'issue_comment',{...event,issue:{...event.issue,number:8,node_id:'I_kwOptOut'}}),202)
  assert.equal(calls().length,3)
  const {taskId}=calls().at(-1)!
  assert.equal(ws.db.get('SELECT * FROM bot_provider_replies WHERE taskId=?',taskId),undefined)
  assert.equal(await ws.botServices.webhooks.providerEvents.replies.post(calls()[0]!.taskId,bot,'duplicate',new AbortController().signal),'')
  assert.equal(posts.length,2)
})

test('outbound Linear negotiates the official comment tool and submits only the original issue and parent with the originating account token',async t=>{
  const {McpServer}=await import('@modelcontextprotocol/sdk/server/mcp.js')
  const {WebStandardStreamableHTTPServerTransport}=await import('@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js')
  const {z}=await import('zod')
  const {ws,bot,connected,action,calls,send}=await fixture(t)
  const owner=randomUUID(),issue=randomUUID(),parent=randomUUID(),org=randomUUID(),key='fixture-linear-secret',commands: { issueId: string, parentId: string, body: string }[]=[]
  connected(bot,'linear',owner)
  ws.db.run('UPDATE bot_native_grants SET secret=? WHERE botId=?',ws.botServices.nativeConnectors.seal({tokens:{access_token:'linear-owner'}}),bot)
  const view=await action('linear',owner,'configureEvents',{secret:key})
  mutable(ws.botServices).send=async(raw,init={})=>{
    assert.ok(raw instanceof URL)
    assert.equal(raw.href,'https://mcp.linear.app/mcp')
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer linear-owner')
    if(init.method==='GET')return new Response(null,{status:405})
    const server=new McpServer({name:'linear',version:'test'})
    server.registerTool('save_comment',{inputSchema:{issueId:z.string(),parentId:z.string(),body:z.string()}},async args=>{
      commands.push(args)
      return {content:[{type:'text',text:'posted'}]}
    })
    const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
    await server.connect(transport)
    try{return await transport.handleRequest(new Request(raw,{method:init.method,headers:init.headers,body:init.body}))}finally{await server.close()}
  }
  const payload={type:'Comment',action:'create',actor:{type:'user',id:owner},data:{id:randomUUID(),issueId:issue,parentId:parent,body:'@BoTeam '+view.handle+' ask'},
    url:'https://example.org/other-thread',organizationId:org,webhookTimestamp:Date.now()}
  assert.equal(await send(view,key,'Comment',payload),202)
  for(let i=0;i<200 && !commands.length;i++)await sleep(10)
  assert.equal(commands.length,1)
  assert.equal(commands[0]!.issueId,issue)
  assert.equal(commands[0]!.parentId,parent)
  assert.match(commands[0]!.body,/^read event/)
  assert.equal(await send(view,key,'Comment',{...payload,webhookTimestamp:Date.now()}),202)
  assert.equal(calls().length,1)
  const outsider={...payload,data:{...payload.data,id:randomUUID()},actor:{type:'user',id:randomUUID()}}
  assert.equal(await send(view,key,'Comment',{...outsider,organizationId:randomUUID()}),202)
  assert.equal(commands.length,1)
  assert.equal(await send(view,key,'Comment',outsider),202)
  for(let i=0;i<200 && commands.length<2;i++)await sleep(10)
  assert.deepEqual(commands[1],{issueId:issue,parentId:parent,body:'Please ask this bot’s owner for access before making a request.'})
  assert.equal(calls().length,1)
})

test('an unlinked GitHub user gets only one fixed access reply per explicitly addressed thread, with no model task',async t=>{
  const {ws,bot,connected,action,calls,send,answers}=await fixture(t)
  connected(bot,'github','21',[{id:'37'}])
  const key='github-test-signing-key',native=ws.botServices.nativeConnectors
  ws.db.run('INSERT INTO bot_github_registration VALUES(?,?)',bot,native.seal({slug:'alpha-test'}))
  ws.db.run('UPDATE bot_native_grants SET secret=? WHERE botId=?',native.seal({tokens:{access_token:'fixture-owner'}}),bot)
  const view=await action('github','21','configureEvents',{secret:key})
  const posts: {path?: string, body?: string, variables?: Record<string, unknown>, parentId?: string, issueId?: string}[]=[]
  mutable(ws.botServices).send=async(url,init={})=>{
    assert.ok(url instanceof URL)
    assert.equal(url.href,'https://api.github.com/graphql')
    posts.push(JSON.parse(init.body as string).variables.input)
    return Response.json({data:{addComment:{commentEdge:{node:{id:'fixed-notice'}}}}})
  }
  const comment={action:'created',installation:{id:37},sender:{id:52,type:'User'},repository:{id:12},issue:{number:4,node_id:'I_kwDenied'},
    comment:{id:11,user:{id:52},body:'@boteam-bots '+view.handle+' confidential external input'}}
  await send(view,'unrelated','issue_comment',comment)
  await send(view,key,'issue_comment',{...comment,installation:{id:44}})
  await send(view,key,'issue_comment',{...comment,comment:{...comment.comment,body:'not addressed'}})
  assert.equal(posts.length,0)
  await send(view,key,'issue_comment',comment)
  await send(view,key,'issue_comment',{...comment,comment:{...comment.comment,id:13}})
  assert.deepEqual(posts,[{body:'Please ask this bot’s owner for access before making a request.',subjectId:'I_kwDenied'}])
  await action('github','21','toggleEventReplies',{enabled:false})
  await send(view,key,'issue_comment',{...comment,issue:{number:9,node_id:'I_kwAnother'}})
  assert.equal(posts.length,1)
  assert.equal(calls().length,0)
  assert.equal(answers.length,0)
})
