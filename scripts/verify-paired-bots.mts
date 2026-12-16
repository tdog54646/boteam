// Two real desktop processes with independent profiles. --live sends one
// synthetic arithmetic question using the current native agents.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import {createHmac,randomBytes,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,mkdir,realpath,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-paired-desktops-')))
const executable=process.env.BOTEAM_TEST_EXECUTABLE
const apps: ElectronApplication[]=[]
async function launch(label: string) {
  const profile=join(root,label)
  await mkdir(profile,{mode:0o700})
  const app=await launchCredentialFixture(profile, {
    ...(executable && {executablePath:resolve(executable)}),timeout:60_000,
  })
  apps.push(app)
  assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),profile)
  const page=await app.firstWindow()
  await page.waitForFunction(()=>!!window.boteam)
  const invoke=fixtureInvoke(() => page)
  return {page,invoke}
}
async function waitFor<T>(work: () => Promise<T>,label: string) {
  const until=Date.now()+240_000
  do {
    const value=await work()
    if (value) return value
    await delay(600)
  } while (Date.now()<until)
  throw new Error('Timed out waiting for '+label)
}
async function openPairing(page: Page,invoke: import('../shared/ipc.mts').Invoke) {
  await invoke('finishOnboarding')
  await page.reload()
  await page.getByRole('button',{name:/^(添加 Bot 或群组|Add bot or group)$/i}).click()
  await page.getByRole('menuitem',{name:/^(新建 Bot|New bot)$/i}).click()
  const form=page.getByRole('dialog',{name:/^(创建 Bot|Create bot)$/i})
  await form.getByRole('button',{name:/^(高级|Advanced)$/i}).click()
  await form.getByRole('button',{name:/^(配对计算机|Pair computers)$/i}).click()
  return form
}
async function verifyEvents(recipient: import('../shared/ipc.mts').Invoke,botId: string) {
  // Supply a project identifier to the isolated profile without signing into or changing a live project.
  // All webhook delivery, signing secret storage, rule management and Bot work use the real desktop APIs.
  const db=new DatabaseSync(join(root,'recipient','workspace.sqlite3'))
  try {db.prepare('INSERT INTO bot_composio_key VALUES(1,?,?)').run(randomUUID(),Buffer.alloc(0))} finally{db.close()}
  const {receiver,userId}=await recipient('botComposioEvents',{id:botId,action:'prepare',origin:'https://fixture.invalid',port:0})
  assert.ok(receiver)
  const key=randomBytes(32)
  await recipient('botComposioEvents',{id:botId,action:'sign',secret:'whsec_'+key.toString('base64')})
  await recipient('botComposioEvents',{id:botId,action:'saveRule',name:'Webhook QA',prompt:'Reply with the product of the two numbers in the payload, as digits only.',trigger:'QA_NUMBERS',enabled:true})
  const url='http://127.0.0.1:'+receiver.port+new URL(receiver.url).pathname
  const requestId=randomUUID(), timestamp=String(Math.floor(Date.now()/1000))
  const body=JSON.stringify({type:'composio.trigger.message',metadata:{user_id:userId,trigger_slug:'QA_NUMBERS'},data:{a:32,b:11}})
  async function post(secret: Buffer) {
    const signature=createHmac('sha256',secret).update(requestId+'.'+timestamp+'.'+body).digest('base64')
    const response=await fetch(url,{method:'POST',body,headers:{'content-type':'application/json','webhook-id':requestId,
      'webhook-timestamp':timestamp,'webhook-signature':'v1,'+signature}})
    await response.arrayBuffer()
    return response.status
  }
  assert.equal(await post(randomBytes(32)),401)
  assert.deepEqual(await Promise.all([post(key),post(key)]),[204,204])
  await waitFor(async()=>{
    const state=await recipient('snapshot')
    const rooms=state.chats.filter(c=>c.sideBotId===botId && c.name==='Webhook QA')
    assert.equal(rooms.length,1)
    const reply=state.messages.find(m=>m.chatId===rooms[0]!.id && m.author==='bot' && /\b352\b/.test(m.text))
    const task=state.tasks.find(t=>t.chatId===rooms[0]!.id)
    if(task && ['failed','interrupted'].includes(task.status)) throw new Error('Event task failed in the receiving profile')
    return reply
  },'signed project event answer')
  await recipient('botComposioEvents',{id:botId,action:'stop'})
  console.log('PASS signed local webhook, invalid signature refused and concurrent duplicate processed once by native Bot')
}
try {
  const {page,invoke:owner}=await launch('owner')
  const {page:receiverPage,invoke:recipient}=await launch('recipient')
  assert.equal((await recipient('botPeerSettings')).sharing,false)
  const receiverForm=await openPairing(receiverPage,recipient)
  await receiverForm.locator('summary').filter({hasText:/共享这台电脑|Share this computer/i}).click()
  await receiverForm.getByRole('combobox',{name:/网络地址|Network address/i}).selectOption('127.0.0.1')
  const createLink=receiverForm.getByRole('button',{name:/^(创建访问链接|Create access link)$/i})
  await expect(createLink).toBeEnabled()
  console.log('Checking the receiver invitation in the isolated profile')
  await createLink.focus()
  await createLink.press('Enter')
  const invite=receiverForm.getByRole('textbox',{name:/^(访问链接|Access link)$/i})
  const link=await invite.inputValue()
  const form=await openPairing(page,owner)
  await form.getByRole('button',{name:/^(添加 BoTeam 计算机|Add BoTeam computer)$/i}).click()
  await form.getByLabel(/^(电脑名称|Computer name)$/i).fill('QA receiver')
  await form.getByLabel(/^(BoTeam 访问链接|BoTeam access link)$/i).fill(link)
  await form.getByRole('button',{name:/^(配对|Pair)$/i}).click()
  const computer=form.getByRole('combobox',{name:/^(计算机|Computer)$/i})
  await expect(computer.locator('option').filter({hasText:'QA receiver'})).toHaveCount(1)
  const {id:hostId}=(await owner('botPeerList')).hosts[0]!
  await expect(invite).toHaveCount(0)
  const revoke=receiverForm.getByRole('button',{name:/^(撤销访问|Revoke access)$/i})
  await expect(revoke).toBeVisible()
  await assert.rejects(owner('botPeerPair',{name:'reused',link}),/配对授权已失效/)
  const agent=process.env.BOTEAM_TEST_PEER_AGENT || 'claude'
  const before=await owner('botPeerRoster',{id:hostId})
  assert.ok(before.agents.some(row=>row.provider===agent),'receiver lacks '+agent)
  const name='Peer QA '+agent
  await computer.selectOption(hostId)
  await form.getByRole('textbox',{name:/^(Bot 名称|Bot name)$/i}).fill(name)
  await form.getByRole('combobox',{name:/^(远端智能体|Remote agent)$/i}).selectOption(agent)
  await form.getByRole('button',{name:/^(创建 Bot|Create bot)$/i}).click()
  await expect(form.getByRole('status')).toContainText('QA receiver')
  await expect(form.getByRole('status')).toContainText(name)
  await form.getByRole('button',{name:/^(完成|Done)$/i}).click()
  const remote=(await owner('botPeerRoster',{id:hostId})).bots.find(b=>b.name===name)
  assert.ok(remote,'Bot created on selected computer')
  assert.ok((await recipient('snapshot')).bots.some(bot=>bot.id===remote.id))
  assert.ok(!(await owner('snapshot')).bots.some(bot=>bot.name===name))
  console.log('PASS independent desktop profiles, pairing, roster and visible remote deployment through Create bot')

  if (process.argv.includes('--live')) {
    const local=await owner('createBot',{name:'QA host',provider:'codex'})
    const group=await owner('botCreateGroup',{name:'Cross-computer QA',members:[local],
      remoteBots:[{hostId,botId:remote.id}],replyMode:{kind:'mentions'}})
    const key='peer:'+hostId+':'+remote.id
    const text='Calculate 47 × 13 and reply with the numeric result only.'
    const messageId=await owner('send',{chatId:group,recipients:[key],mentionedBotIds:[key],text})
    const result=await waitFor(async()=>{
      const state=await owner('snapshot')
      const ask=state.messages.find(m=>m.id===messageId)?.peerAsks?.[0]
      if (ask && ['failed','interrupted'].includes(ask.state)) throw new Error('Remote group ask failed: '+ask.state)
      return state.messages.find(m=>m.author==='bot' && m.chatId===group && m.botId===key && m.replyToMessageId===messageId)
    },'native answer to reach the sending group')
    assert.match(result.text,/\b611\b/)
    const state=await recipient('snapshot')
    const side=state.chats.find(c=>c.sideBotId===remote.id && state.messages.some(m=>m.chatId===c.id && m.text.includes('47 × 13')))
    assert.ok(side,'question in recipient Bot chat')
    assert.ok(state.messages.some(m=>m.chatId===side.id && m.author==='bot' && /\b611\b/.test(m.text)))
    console.log('PASS real '+agent+' response in the recipient Bot chat and the originating group')
    await verifyEvents(recipient,remote.id)
  }
  const clients=(await recipient('botPeerSettings')).clients
  assert.equal(clients.length,1)
  await revoke.click()
  await expect(revoke).toHaveCount(0)
  await assert.rejects(owner('botPeerRoster',{id:hostId}),/配对授权已失效/)
  await receiverForm.getByRole('button',{name:/^(停止共享|Stop sharing)$/i}).click()
  await expect(receiverForm.getByRole('button',{name:/^(停止共享|Stop sharing)$/i})).toHaveCount(0)
  assert.equal((await recipient('botPeerSettings')).sharing,false)
  console.log('PASS recipient revocation and stop sharing')
} finally {
  for(const app of apps.reverse()) await app.close().catch(()=>{})
  await rm(root,{recursive:true,force:true})
}
