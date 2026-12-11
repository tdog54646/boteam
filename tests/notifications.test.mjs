import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mjs'

test('desktop alerts observe each stored preference and scheduled runs emit one result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-alerts-'))
  const delivered = []
  let requestApproval
  const options = {
    root, showNotification: event => delivered.push(event),
    adapters: { codex: { async run({ emit, approve, prompt }) {
      emit({ type: 'identity', key: 'owner', value: 'owner' })
      if (prompt === 'approval') {
        const answer = approve({ kind: 'command', title: 'Test approval' })
        requestApproval()
        await answer
      }
      if (prompt === 'fail') throw new Error('Test failure')
    } } },
  }
  let ws = new Workspace(options)
  t.after(async () => { await ws.close(); await rm(root, { recursive: true, force: true }) })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', 'account', 'codex', 'owner', JSON.stringify({ status:'ready' }))
  const bot = await ws.handle('createBot', { name:'Test Bot', accountId:'account' })
  const chatId = await ws.handle('createChat', { kind:'direct', members:[bot] })
  const send = async text => {
    await ws.handle('send', { chatId, recipients:[bot], text })
    await Promise.all(ws.lanes.values())
  }
  const preference = (type, enabled) => ws.handle('setNotificationSetting', { type, enabled })
  await ws.handle('syncNotificationLanguage', { language:'en' })
  await send('quiet')
  assert.equal(delivered.length, 0)
  await assert.rejects(preference('unknown', true))
  for (const key of ['completed','failed','approval','schedule']) await preference(key,true)
  await ws.close()
  ws = new Workspace(options)
  assert.equal(ws.snapshot().notifications.schedule, true)
  const awaiting = new Promise(resolve => { requestApproval = resolve })
  const sent = send('approval')
  await awaiting
  const task = ws.snapshot().tasks.find(row => row.status === 'approval')
  ws.decide({ taskId:task.id, approvalId:task.approval.id, allow:false })
  await sent
  await send('fail')
  const id = await ws.handle('schedule:save', { name:'Job', prompt:'scheduled', botId:bot, rule:{ frequency:'daily', time:'13:21' } })
  await ws.handle('schedule:run', { id })
  await Promise.all(ws.lanes.values())
  assert.deepEqual(delivered.map(event => event.type), ['approval','completed','failed','schedule'])
  assert.equal(delivered.at(-1).name, 'Job')
  assert.equal(delivered[0].chatId, chatId)
  assert.equal(delivered[0].language, 'en')
  await preference('completed',false)
  await send('quiet again')
  assert.equal(delivered.length, 4)
})

test('Bot mute, event preferences and unread chat state are independent and survive reopening', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-bot-alerts-'))
  const delivered = []
  let visible = null
  const options = {
    root, showNotification: event => delivered.push(event),
    isChatVisible: id => visible === id,
    adapters: { codex: { async run({emit,prompt}) {
      emit({type:'identity',key:'owner',value:'owner'})
      // A new thread can include Soul and recent private context before this message.
      if (prompt.split('\n').at(-1) === 'fail') throw new Error('fixture')
      emit({type:'text',value:'ok'})
    } } },
  }
  let ws = new Workspace(options)
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const a = await ws.handle('createBot',{accountId:'a',name:'A'})
  const b = await ws.handle('createBot',{accountId:'a',name:'B'})
  const home = await ws.handle('botHome',{id:a})
  const side = await ws.handle('botSideChat',{id:a})
  const other = await ws.handle('botHome',{id:b})
  // A profile written before per-Bot notifications has all event types enabled.
  ws.db.run("UPDATE bot_profiles SET config='{}' WHERE botId=?",a)
  const settings = () => ws.snapshot().bots.find(bot=>bot.id===a).notifications
  const chatUnread = id => ws.snapshot().chats.find(chat=>chat.id===id).unread
  const configure = notifications => ws.handle('botConfigure',{id:a,notifications})
  const send = async (chatId,botId,text) => {
    await ws.handle('send',{chatId,recipients:[botId],text})
    await Promise.all(ws.lanes.values())
  }
  assert.deepEqual(settings(),{muted:false,approval:true,completed:true,failed:true})
  await assert.rejects(configure({approval:'on'}))
  await assert.rejects(configure({other:false}))
  for (const type of ['approval','completed','failed','schedule'])
    await ws.handle('setNotificationSetting',{type,enabled:true})
  await configure({muted:true})
  await send(home,a,'silent')
  assert.equal(chatUnread(home),true)
  assert.equal(delivered.length,0)
  await send(other,b,'audible')
  assert.equal(delivered.length,1)
  await configure({completed:false,approval:false})
  await ws.close()
  ws = new Workspace(options)
  assert.deepEqual(settings(),{muted:true,approval:false,completed:false,failed:true})
  assert.equal(chatUnread(home),true)
  await configure({muted:false})
  await send(side,a,'complete quietly')
  assert.equal(chatUnread(side),true)
  assert.equal(delivered.length,1)
  await ws.handle('botSetUnread',{id:a,unread:false})
  assert.equal(chatUnread(home),false)
  assert.equal(chatUnread(side),false)
  assert.equal(chatUnread(other),true)
  visible = side
  await send(side,a,'fail')
  assert.equal(delivered.at(-1).type,'failed')
  assert.equal(chatUnread(side),false)
  await ws.handle('botSetUnread',{id:a,unread:true})
  assert.equal(chatUnread(home),true)
  const context = {window:{isFocused:()=>true}}
  await ws.handle('setViewedChat',{chatId:home},context)
  assert.equal(context.viewedChatId,home)
  assert.equal(chatUnread(home),false)
})
