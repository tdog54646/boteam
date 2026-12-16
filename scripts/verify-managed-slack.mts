// Only the Slack OAuth browser and transport are replaced. The packaged desktop talks to
// an actual Slack host backed by its own SQLite database. All external posts stay local.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import {createHmac,randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {resolve,join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import {createSlackHost} from '../services/slack-host.mts'
import {slackBotScopes} from '../services/slack-platform.mts'

declare global {
  var slackTestLinks: string[]
  var handoffGate: PromiseWithResolvers<void> | undefined
}

const dir=await realpath(await mkdtemp(join(tmpdir(),'boteam-managed-slack-')))
const profile=join(dir,'desktop'),access=randomBytes(32).toString('hex'),secret=randomBytes(32).toString('hex')
const adminAccess=randomBytes(32).toString('hex')
const posted: Record<string, string>[]=[], credentials={client_id:'1111.2222',client_secret:'fixture-client-secret',signing_secret:secret}
let installer='UOWNER',app!: ElectronApplication | null,page!: Page | undefined,host: ReturnType<typeof createSlackHost>,links=0
const server=createServer((req,res)=>host.handler(req,res))
server.listen(0,'127.0.0.1');await once(server,'listening')
const origin='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port,site=origin.replace('http:','https:')
async function event(body: unknown) {
  const ts=String(Math.floor(Date.now()/1000)),raw=JSON.stringify(body)
  return fetch(origin+'/slack/events/ATEST',{method:'POST',body:raw,headers:{
    'x-slack-request-timestamp':ts,'x-slack-signature':'v0='+createHmac('sha256',secret).update('v0:'+ts+':'+raw).digest('hex'),
  }})
}
const slackFetch: typeof fetch = async (input,init) => {
  const url = input instanceof Request ? input.url : input
  assert.ok(init?.body instanceof URLSearchParams)
  assert.equal(new URL(url).origin,'https://slack.com')
  const method=new URL(url).pathname.slice(5),fields=Object.fromEntries(init.body)
  let result
  switch(method){
    case 'tooling.tokens.rotate': result={token:'config-fixture',refresh_token:'xoxe-rotated',exp:Math.floor(Date.now()/1000)+7200,team_id:'TTEST',user_id:fields.refresh_token==='xoxe-workspace-admin'?'UADMIN':'UOWNER'};break
    case 'apps.manifest.create': result={app_id:'ATEST',credentials};break
    case 'apps.manifest.update': assert.deepEqual(await (await event({type:'url_verification',challenge:'echo'})).json(),{challenge:'echo'});result={};break
    case 'oauth.v2.access': result={app_id:'ATEST',authed_user:{id:installer},team:{id:'TTEST',name:'Isolated workspace'},bot_user_id:'UBOT',
      access_token:'xoxb-fixture',scope:slackBotScopes.join(',')};break
    case 'users.info': result={user:{id:installer,profile:{display_name:installer==='UADMIN'?'Workspace Admin':'Isolated Owner'}}};break
    case 'users.list': result=fields.cursor ? {members:[{id:'UFRIEND',name:'Guest Friend'}],response_metadata:{}} :
      {members:[{id:'UOWNER',name:'Isolated Owner'}],response_metadata:{next_cursor:'fixture-next'}};break
    case 'chat.postMessage': posted.push(fields);result={ts:'1800000000.'+String(posted.length).padStart(6,'0')};break
    case 'apps.uninstall': result={};break
    default:throw Error('Unexpected local fixture call '+method)
  }
  return Response.json({ok:true,...result})
}
host=createSlackHost({databasePath:join(dir,'host.sqlite'),publicOrigin:site,accessToken:access,additionalOwners:{assistingAdmin:adminAccess},encryptionKey:randomBytes(32),slackFetch})
async function waitFor<T>(read: () => T | Promise<T>,label: string,timeout=30000) {
  const end=Date.now()+timeout
  do{const v=await read();if(v)return v;await delay(150)}while(Date.now()<end)
  throw Error('Timed out: '+label)
}
async function oauth() {
  const url=await waitFor(()=>app!.evaluate((_,i)=>globalThis.slackTestLinks[i],links),'Slack authorization link')
  links++
  const parsed=new URL(url)
  assert.equal(parsed.origin,'https://slack.com')
  assert.equal(parsed.pathname,'/oauth/v2/authorize')
  return (await fetch(origin+'/slack/oauth/callback?'+new URLSearchParams({state:parsed.searchParams.get('state')!,code:'fixture'}))).status
}
const opt=process.argv.slice(2).find(arg=>!arg.startsWith('--')) || process.env.BOTEAM_TEST_EXECUTABLE
const executable=opt?.endsWith('.app')?join(opt,'Contents/MacOS/BoTeam'):opt
const invoke=fixtureInvoke(() => page!)
async function launch(profile: string){
  page=undefined;links=0
  app=await launchCredentialFixture(profile, {...(executable && {executablePath:resolve(executable)}),timeout:150000})
  assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),profile)
  page=await app.firstWindow({timeout:180000});page.setDefaultTimeout(45000)
  await app.evaluate(({shell},{origin,site})=>{
    const read=globalThis.fetch.bind(globalThis)
    globalThis.slackTestLinks=[]
    globalThis.fetch=(target,init)=>{
      const url=new URL(target instanceof Request?target.url:target)
      if(url.origin===site)return read(origin+url.pathname+url.search,init)
      if(url.hostname==='slack.com')throw Error('Slack network must remain isolated')
      return read(target,init)
    }
    shell.openExternal=async url=>{
      const link=new URL(url)
      if(link.origin!=='https://slack.com')throw Error('Unexpected external launch in isolated Slack test')
      globalThis.slackTestLinks.push(url)
      await globalThis.handoffGate?.promise
    }
  },{origin,site})
  await page.waitForFunction(()=>!!window.boteam)
}
async function openConfiguration(name: string){
  await invoke('finishOnboarding')
  const bot=await invoke('createBot',{name,provider:'codex'})
  await invoke('botHome',{id:bot});await page!.reload()
  await page!.getByRole('button',{name:new RegExp(name)}).first().click()
  await page!.getByRole('tab',{name:/^连接器$|^Connectors$/}).click()
  await page!.getByRole('button',{name:/^添加连接器$|^Add a connector$/i}).click()
  await page!.getByRole('button',{name:/^(添加|Add) Slack$/}).click()
  return {panel:page!.locator('[data-managed-slack]'),bot}
}
async function configure(panel: Locator,bearer: string){
  await panel.locator('summary').filter({hasText:/使用托管服务安装|Install through a Slack host/}).click()
  await panel.getByLabel(/托管服务地址|host URL/i).fill(site)
  await panel.getByLabel(/服务访问令牌|host access token/i).fill(bearer)
  await panel.getByRole('button',{name:/连接托管服务|connect host/i}).click()
  await expect(panel.getByLabel(/工作区配置刷新令牌|configuration refresh token/i)).toBeVisible()
}
async function verifyAdminHandoff(){
  await launch(profile)
  const {panel,bot}=await openConfiguration('Slack owner')
  await configure(panel,access)
  await panel.locator('summary').filter({hasText:/请工作区管理员协助安装|Get help from a workspace admin/i}).click()
  await panel.getByLabel(/Slack 工作区 ID|Slack workspace ID/i).fill('TTEST')
  const create=panel.getByRole('button',{name:/生成安装协助码|Create setup code/i})
  const codeText=panel.locator('.slack-handoff code')
  await create.click();const cancelled=await codeText.innerText()
  await panel.getByRole('button',{name:/撤回协助码|Cancel setup code/i}).click()
  await expect(codeText).toHaveCount(0)
  await create.click();const code=await codeText.innerText()
  assert.notEqual(code,cancelled)
  await app!.close();app=null
  await launch(join(dir,'admin'))
  const admin=await openConfiguration('Slack admin')
  await configure(admin.panel,adminAccess)
  await admin.panel.getByLabel(/工作区配置刷新令牌|configuration refresh token/i).fill('xoxe-workspace-admin')
  await admin.panel.getByRole('button',{name:/连接工作区|connect workspace/i}).click()
  await admin.panel.locator('summary').filter({hasText:/请工作区管理员协助安装|Get help from a workspace admin/i}).click()
  const field=admin.panel.getByLabel(/收到的安装协助码|Setup code from another owner/i)
  const redeem=admin.panel.getByRole('button',{name:/兑换并在 Slack 中批准|Redeem and approve in Slack/i})
  await field.fill(cancelled);await redeem.click()
  await expect(admin.panel.getByRole('alert')).toContainText('expired_handoff')
  installer='UADMIN'
  // The browser can complete authorization before the original IPC reply.
  await app!.evaluate(()=>{globalThis.handoffGate=Promise.withResolvers<void>()})
  try {
    await field.fill(code);await redeem.click();assert.equal(await oauth(),200)
    await field.fill('next setup code')
  } finally {
    await app!.evaluate(()=>{globalThis.handoffGate!.resolve();globalThis.handoffGate=undefined})
  }
  await expect(admin.panel).toHaveAttribute('aria-busy','false')
  await expect(field).toHaveValue('next setup code')
  await field.fill(code);await redeem.click()
  await expect(admin.panel.getByRole('alert')).toContainText('expired_handoff')
  assert.deepEqual((await invoke('botServices',{id:admin.bot,action:'slackManaged',operation:'status'})).teams,[])
  await app!.close();app=null
  await launch(profile)
  const status=()=>invoke('botServices',{id:bot,action:'slackManaged',operation:'status'})
  const owner=await status()
  assert.deepEqual(owner.grants,[]);assert.equal(owner.teams[0]!.installerUserId,'UADMIN')
  assert.equal(owner.teams[0]!.installerName,'Workspace Admin')
  assert.equal(owner.teams[0]!.state,'installed')
  await invoke('botServices',{id:bot,action:'slackManaged',operation:'remove',teamId:'TTEST'})
  assert.deepEqual((await status()).teams,[])
  console.log('PASS two isolated signed desktop profiles: requester generated and withdrew a code, a separate workspace admin redeemed the replacement and approved in Slack, consumed and withdrawn codes were refused, and only the requesting bot received the installation')
}
async function verifyMessages(){
  await launch(profile)
  const {panel,bot}=await openConfiguration('HostedSlackQA')
  await configure(panel,access)
  await panel.getByLabel(/工作区配置刷新令牌|configuration refresh token/i).fill('xoxe-isolated')
  await panel.getByRole('button',{name:/连接工作区|connect workspace/i}).click()
  await panel.getByRole('button',{name:/添加到 Slack|Add to Slack/i}).click()
  assert.equal(await oauth(),200)
  await expect(panel.getByRole('button',{name:/在 Slack 中打开|open in Slack/i})).toBeVisible({timeout:20000})
  await panel.locator('.slack-picker-button').click()
  await panel.getByRole('button',{name:/Isolated Owner.*BoTeam/}).click()
  await expect(panel.locator('.slack-picker-button')).toHaveText(/Isolated Owner/)
  await panel.getByRole('button',{name:/添加成员|Add people/i}).click()
  await panel.getByRole('searchbox',{name:/搜索工作区成员|Search workspace members/i}).fill('Guest Friend')
  await panel.getByRole('button',{name:/载入更多成员|Load more people/i}).click()
  await panel.getByRole('button',{name:/Guest Friend.*UFRIEND/}).click()
  await expect(panel.getByRole('button',{name:/移除 Guest Friend|Remove Guest Friend/i})).toBeVisible()
  const status=()=>invoke('botServices',{id:bot,action:'slackManaged',operation:'status'})
  let team=(await status()).teams[0]!
  assert.equal(team.postAs,'person')
  await panel.locator('.slack-picker-button').click()
  await panel.getByRole('button',{name:new RegExp(team.computerName.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'.*BoTeam')}).click()
  await panel.getByRole('button',{name:/在 Slack 中批准|Approve in Slack/i}).click()
  installer='UOTHER'
  assert.equal(await oauth(),403)
  team=(await status()).teams[0]!
  assert.equal(team.postAs,'person');assert.equal(team.oauthFailure,'other_user')
  installer='UOWNER'
  await panel.getByRole('button',{name:/在 Slack 中批准|Approve in Slack/i}).click()
  assert.equal(await oauth(),200)
  await expect(panel.locator('.slack-picker-button')).toHaveText(new RegExp(team.computerName),{timeout:10000})
  // Pick the original installer again. A host reply must use their identity, and
  // Slack posts triggered by incoming messages must always use the app identity.
  await panel.locator('.slack-picker-button').click()
  await panel.getByRole('button',{name:/Isolated Owner.*BoTeam/}).click()
  await panel.getByRole('button',{name:/在 Slack 中批准|Approve in Slack/i}).click()
  assert.equal(await oauth(),200)
  await expect(panel.locator('.slack-picker-button')).toHaveText(/Isolated Owner/,{timeout:10000})
  async function dm(user: string,channel: string,ts: string,text: string){
    const body={type:'event_callback',team_id:'TTEST',api_app_id:'ATEST',event_id:'Ev'+ts.replace('.',''),
      event:{type:'message',channel,user,ts,text}}
    assert.equal((await event(body)).status,200)
  }
  await dm('UGUEST','DGUEST','1800000000.000011','Hello')
  const guest=await waitFor(()=>posted.find(p=>p.channel==='DGUEST'&&/配对码/.test(p.text!)),'guest pairing')
  assert.equal(guest.username,undefined)
  if(process.argv.includes('--live')){
    async function waitForNative<T>(read: () => T,label: string) {
      let checked=0
      return waitFor(async()=>{
        const value=read()
        if(value)return value
        if(Date.now()-checked>=1500){
          checked=Date.now()
          const failed=(await invoke('snapshot')).tasks.find(task=>task.botId===bot && task.status==='failed')
          assert.ok(!failed,label+' — native agent: '+(failed?.error||''))
        }
        return undefined
      },label,240000)
    }
    await dm('UOWNER','DDIRECT','1800000000.000012','Calculate 37 × 7 and respond with just the number.')
    const first=await waitForNative(()=>posted.find(p=>p.channel==='DDIRECT' && /259/.test(p.text!)),'Codex answered an incoming Slack DM')
    assert.equal(first.username,undefined)
    const chat=(await invoke('snapshot')).chats.find(c=>c.slackMirror?.room==='DDIRECT')
    assert.ok(chat?.slackMirror?.enabled)
    const mine='Calculate 19 × 7 and respond with just the number.'
    await page!.getByRole('dialog').getByRole('button',{name:/^关闭$|^Close$/i}).click()
    await page!.getByRole('tab',{name:/^聊天$|^Chats$/i}).click()
    await page!.locator('[data-bot-tab]').getByRole('button',{name:new RegExp(chat.name)}).first().click()
    const mirrorButton=page!.locator('.slack-mirror-control > button')
    await mirrorButton.click()
    await expect(page!.locator('.slack-mirror-menu').getByRole('switch')).toBeChecked()
    await page!.keyboard.press('Escape')
    await page!.getByRole('textbox',{name:/^消息内容$|^Message content$/i}).fill(mine)
    await page!.getByRole('button',{name:/^发送消息$|^Send message$/i}).click()
    const mirrored=await waitFor(()=>posted.find(p=>p.channel==='DDIRECT' && p.text===mine),'owner mirror')
    assert.equal(mirrored.username,'Isolated Owner')
    const answer=await waitForNative(()=>posted.find(p=>p.channel==='DDIRECT' && /133/.test(p.text!)),'Codex replied to the local owner')
    assert.equal(answer.username,undefined)
    async function mention(user: string,room: string,suffix: string){
      const payload={type:'event_callback',team_id:'TTEST',api_app_id:'ATEST',event_id:'EvMention'+suffix,is_ext_shared_channel:false,
        event:{type:'app_mention',channel:room,user,ts:'1800000000.'+suffix,text:'<@UBOT> Calculate 31 × 3 and answer with just the number.'}}
      assert.equal((await event(payload)).status,200)
    }
    await mention('UOWNER','CLOCAL','000021')
    await mention('UFRIEND','CFRIEND','000022')
    await waitForNative(()=>['CLOCAL','CFRIEND'].every(room=>posted.some(p=>p.channel===room && /93/.test(p.text!))),'owner and selected person can mention the bot')
    const threads=(await invoke('snapshot')).chats.filter(c=>c.slackMirror)
    assert.equal(threads.find(c=>c.slackMirror!.room.startsWith('CLOCAL/'))!.slackMirror!.enabled,1)
    assert.equal(threads.find(c=>c.slackMirror!.room.startsWith('CFRIEND/'))!.slackMirror!.enabled,0)
    console.log('PASS first channel mention by the owner and a selected directory member, with owner and guest mirror defaults')
    console.log('PASS current Codex returned 259 and 133 as the bot, and the typed desktop message used the approved installer identity')
  }
  const snap=await invoke('snapshot');assert.ok(!JSON.stringify(snap).includes(access))
  assert.equal(snap.channels.filter(c=>c.slack?.teamId==='TTEST').length,1)
  await invoke('botServices',{id:bot,action:'slackManaged',operation:'remove',teamId:'TTEST'})
  assert.equal((await status()).teams.length,0)
  console.log('PASS desktop connector catalog, hosted Slack installation, initial and installer-approved identity changes, guest pairing, bot-identity reply, and uninstall through an isolated host and Slack API')
}
try{
  if(process.argv.includes('--admin'))await verifyAdminHandoff()
  else await verifyMessages()
} catch(error){
  if(app && !page)console.error('Electron startup:',await app.evaluate(({app,BrowserWindow})=>({ready:app.isReady(),windows:BrowserWindow.getAllWindows().length})).catch(()=>({exited:true})))
  throw error
} finally{
  await app?.close().catch(()=>{})
  server.closeAllConnections();await new Promise(done=>server.close(done));host.close()
  await rm(dir,{recursive:true,force:true})
}
