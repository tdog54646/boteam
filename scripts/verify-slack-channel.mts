// Signed desktop smoke test. Both Slack HTTP and Socket Mode are routed to local fixtures.
// --live also lets a local Codex bot answer a synthetic arithmetic question.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'
import {WebSocketServer} from 'ws'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const profile=await realpath(await mkdtemp(join(tmpdir(),'boteam-qa-slack-')))
const posts: {channel: string; text: string}[]=[], acks=new Set(), revoked=new Set()
const server=createServer(async (req,res)=>{
  const method=new URL(req.url!,'http://localhost').pathname.split('/').pop()
  const token=req.headers.authorization
  const replies: Record<string, object>={
    'auth.test':{team_id:'TQA',team:'QA workspace',user_id:'UQA',bot_id:'BQA'},
    'bots.info':{bot:{id:'BQA',app_id:'AQA',user_id:'UQA',name:'QA Slack'}},
    'users.info':{user:{id:'UOWNER',team_id:'TQA'}},
    'apps.connections.open':{url:'wss://wss.slack.com/mock'},
  }
  let data=replies[method!]
  if (token!=='Bearer '+(method==='apps.connections.open'?'xapp-fixture':'xoxb-fixture') || revoked.has(token)) data={ok:false,error:'invalid_auth'}
  else if (method==='auth.revoke') {revoked.add(token);data={revoked:true}}
  else if (method==='chat.postMessage') {
    const bytes=[]
    for await (const chunk of req) bytes.push(chunk)
    posts.push(JSON.parse(Buffer.concat(bytes).toString()));data={}
  }
  res.setHeader('content-type','application/json')
  res.end(JSON.stringify(data ? {ok:true,...data} : {ok:false,error:'unknown_method'}))
})
const wss=new WebSocketServer({server})
let socket: import('ws').WebSocket,app!: ElectronApplication,page!: Page
wss.on('connection',s=>{
  socket=s
  s.on('message',bytes=>acks.add(JSON.parse(bytes.toString()).envelope_id))
  s.send(JSON.stringify({type:'hello',connection_info:{app_id:'AQA'}}))
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
const wait=async (read: () => unknown,timeout=15_000)=>{
  const until=Date.now()+timeout
  do {if(await read())return;await delay(100)} while(Date.now()<until)
  throw new Error('Local Slack verification timed out')
}
async function send(event: object) {
  const id=randomUUID()
  socket.send(JSON.stringify({type:'events_api',envelope_id:id,payload:{type:'event_callback',team_id:'TQA',api_app_id:'AQA',event_id:randomUUID(),event}}))
  await wait(()=>acks.has(id))
}
try {
  const executable=process.env.BOTEAM_TEST_EXECUTABLE
  app=await launchCredentialFixture(profile, {...(executable && {executablePath:resolve(executable)}),timeout:150_000})
  if (process.platform === 'darwin') {
    const usedMock = await app.evaluate(async ({app,safeStorage}) => {
      await app.whenReady()
      // Chromium's FakeKeychainV2 "mock_password" produces this v10 ciphertext for our marker.
      const marker = 'BoTeam fixture'
      const fixture = Buffer.from('76313098d7e633ca44b72c93ea947299fd5cff', 'hex')
      return safeStorage.encryptString(marker).equals(fixture) &&
        (await safeStorage.encryptStringAsync(marker)).equals(fixture) &&
        safeStorage.decryptString(fixture) === marker &&
        (await safeStorage.decryptStringAsync(fixture)).result === marker
    })
    assert.equal(usedMock, true, 'Synchronous and asynchronous credentials must use the native mock Keychain')
  }
  await app.evaluate((_,port)=>{
    const read=globalThis.fetch.bind(globalThis)
    globalThis.fetch=(target,...args)=>{
      const url=new URL(target instanceof Request ? target.url : target)
      if (url.hostname==='slack.com') {
        if (url.protocol!=='https:' || !url.pathname.startsWith('/api/'))throw new Error('unexpected Slack resource')
        return read('http://127.0.0.1:'+port+url.pathname+url.search,...args)
      }
      return read(target,...args)
    }
    const Client=globalThis.WebSocket
    globalThis.WebSocket=class extends Client {
      constructor(target: string | URL, protocols?: string | string[]) {
        const url=new URL(target)
        super(url.hostname==='wss.slack.com' ? 'ws://127.0.0.1:'+port+url.pathname : target,protocols)
      }
    }
  },(server.address() as import('node:net').AddressInfo).port)
  page=await app.firstWindow({timeout:90_000})
  page.setDefaultTimeout(30_000)
  await page.waitForFunction(()=>!!window.boteam)
  const invoke=fixtureInvoke(() => page)
  await invoke('finishOnboarding')
  const bot=await invoke('createBot',{provider:'codex',name:'SlackQA'})
  await invoke('botHome',{id:bot})
  await page.reload()
  await page.getByRole('button',{name:/SlackQA/}).first().click()
  await page.getByRole('tab',{name:/^连接器$|^Connectors$/}).click()
  const dialog=page.getByRole('dialog')
  await page.getByRole('button',{name:/^(添加连接器|Add a connector)$/}).click()
  await dialog.getByRole('button',{name:/^(添加|Add) Slack$/}).click()
  await dialog.locator('summary').filter({hasText:/使用自有 Slack 应用|Use your own Slack app/}).click()
  await dialog.getByRole('button',{name:/配置 Bot Token 和 App Token|Configure Bot Token and App Token/}).click()
  await dialog.getByLabel('Bot Token (xoxb-)',{exact:true}).fill('xoxb-fixture')
  await dialog.getByLabel('App Token (xapp-)',{exact:true}).fill('xapp-fixture')
  await dialog.getByLabel(/Slack 主人成员 ID|Slack owner member ID/i).fill('UOWNER')
  await dialog.getByRole('button',{name:/^连接$|^Connect$/i}).click()
  await expect(dialog).toContainText('QA workspace',{timeout:30_000})
  const config=(await invoke('snapshot')).channels.find(c=>c.slack?.teamId==='TQA')
  assert.equal(config!.botId,bot)
  assert.equal(config!.slack!.appId,'AQA')
  await send({type:'message',user:'UGUEST',channel:'DDM',ts:'1234.000001',text:'Hello'})
  await wait(()=>posts.some(p=>p.text.includes('配对码')))
  await expect(dialog).toContainText('UGUEST')
  if(process.argv.includes('--live')){
    await send({type:'message',user:'UOWNER',channel:'DOWNER',ts:'1235.000001',text:'Calculate 37 × 7 and respond with just the number.'})
    await wait(()=>posts.some(p=>p.channel==='DOWNER' && /259/.test(p.text)),240_000)
    console.log('PASS isolated signed desktop Codex returned 259 to the mock Slack DM')
  }
  await dialog.getByRole('button',{name:/移除配置|Remove configuration/i}).click()
  await dialog.getByRole('button',{name:/在 Slack 撤销|Revoke the bot token in Slack/i}).click()
  await wait(()=>revoked.has('Bearer xoxb-fixture'))
  await expect(dialog).toHaveCount(0)
  assert.ok(!(await invoke('snapshot')).channels.some(c=>c.id===config!.id && c.configured))
  console.log('PASS desktop Slack workspace setup, verified bot & owner, guest request over local WebSocket, reply via local Web API and token revocation')
} catch(error) {
  if(page)console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-2200))
  throw error
} finally {
  await app?.close().catch(()=>{})
  wss.clients.forEach(c=>c.terminate());wss.close()
  server.closeAllConnections()
  await new Promise(resolve=>server.close(resolve))
  await rm(profile,{recursive:true,force:true})
}
