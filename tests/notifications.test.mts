import type { WindowContext } from '../desktop/workspace-types.mts'
import type { Payload } from '../shared/ipc.mts'
import { partial } from './fixtures/partial.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

test('desktop alerts observe each stored preference and scheduled runs emit one result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-alerts-'))
  const delivered: import('../desktop/workspace-types.mts').DesktopNotification[] = []
  let requestApproval: () => void
  const options = {
    root, showNotification: (event: import('../desktop/workspace-types.mts').DesktopNotification) => delivered.push(event),
    adapters: { codex: { async run({ emit, approve, prompt }: AgentTask) {
      emit({ type: 'identity', key: 'owner', value: 'owner' })
      const message = prompt.split('\n').at(-1)
      if (message === 'approval') {
        const request = { kind: 'command', title: 'Test approval' }
        const answer = approve(partial(request))
        requestApproval()
        await answer
      }
      if (message === 'fail') throw new Error('Test failure')
    } } },
  }
  let ws = new Workspace(partial(options))
  t.after(async () => { await ws.close(); await rm(root, { recursive: true, force: true }) })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', 'account', 'codex', 'owner', JSON.stringify({ status:'ready' }))
  const bot = await ws.handle('createBot', { name:'Test Bot', accountId:'account' })
  const chatId = await ws.handle('createChat', { kind:'direct', members:[bot] })
  const send = async (text: string) => {
    await ws.handle('send', { chatId, recipients:[bot], text })
    await Promise.all(ws.lanes.values())
  }
  const preference = (type: string, enabled: boolean) => ws.handle('setNotificationSetting', { type, enabled } as Payload<'setNotificationSetting'>)
  await ws.handle('syncNotificationLanguage', { language:'en' })
  await send('quiet')
  assert.equal(delivered.length, 0)
  await assert.rejects(preference('unknown', true))
  for (const key of ['completed','failed','approval','schedule']) await preference(key,true)
  await ws.close()
  ws = new Workspace(partial(options))
  assert.equal(ws.snapshot().notifications.schedule, true)
  const awaiting = new Promise<void>(resolve => { requestApproval = resolve })
  const sent = send('approval')
  await awaiting
  const task = ws.snapshot().tasks.find(row => row.status === 'approval')!
  ws.decide({ taskId:task.id, approvalId:task.approval!.id, allow:false })
  await sent
  await send('fail')
  const id = await ws.handle('schedule:save', { name:'Job', prompt:'scheduled', botId:bot, rule:{ frequency:'daily', time:'13:21' } })
  await ws.handle('schedule:run', { id })
  await Promise.all(ws.lanes.values())
  assert.deepEqual(delivered.map(event => event.type), ['approval','completed','failed','schedule'] as const)
  assert.equal(delivered.at(-1)!.name, 'Job')
  assert.equal(delivered[0]!.chatId, chatId)
  assert.equal(delivered[0]!.language, 'en')
  await preference('completed',false)
  await send('quiet again')
  assert.equal(delivered.length, 4)
})

test('Bot mute, event preferences and unread chat state are independent and survive reopening', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-bot-alerts-'))
  const delivered: import('../desktop/workspace-types.mts').DesktopNotification[] = []
  let visible: string | null = null
  const options = {
    root, showNotification: (event: import('../desktop/workspace-types.mts').DesktopNotification) => delivered.push(event),
    isChatVisible: (id: string) => visible === id,
    adapters: { codex: { async run({emit,prompt}: AgentTask) {
      emit({type:'identity',key:'owner',value:'owner'})
      // A new thread can include Soul and recent private context before this message.
      if (prompt.split('\n').at(-1) === 'fail') throw new Error('fixture')
      emit({type:'text',value:'ok'})
    } } },
  }
  let ws = new Workspace(partial(options))
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const a = await ws.handle('createBot',{accountId:'a',name:'A'})
  const b = await ws.handle('createBot',{accountId:'a',name:'B'})
  const home = await ws.handle('botHome',{id:a})
  const side = await ws.handle('botSideChat',{id:a})
  const other = await ws.handle('botHome',{id:b})
  // A profile written before per-Bot notifications has all event types enabled.
  ws.db.run("UPDATE bot_profiles SET config='{}' WHERE botId=?",a)
  const settings = () => ws.snapshot().bots.find(bot=>bot.id===a)!.notifications
  const chatUnread = (id: string) => ws.snapshot().chats.find(chat=>chat.id===id)!.unread
  const configure = (notifications: Record<string, unknown>) => ws.handle('botConfigure',{id:a,notifications} as Payload<'botConfigure'>)
  const send = async (chatId: string,botId: string,text: string) => {
    await ws.handle('send',{chatId,recipients:[botId],text})
    await Promise.all(ws.lanes.values())
  }
  assert.deepEqual(settings(),{muted:false,approval:true,completed:true,failed:true})
  await assert.rejects(configure({approval:'on'}))
  await assert.rejects(configure({other:false}))
  for (const type of ['approval','completed','failed','schedule'] as const)
    await ws.handle('setNotificationSetting',{type,enabled:true})
  await configure({muted:true})
  await send(home,a,'silent')
  assert.equal(chatUnread(home),true)
  assert.equal(delivered.length,0)
  await send(other,b,'audible')
  assert.equal(delivered.length,1)
  await configure({completed:false,approval:false})
  await ws.close()
  ws = new Workspace(partial(options))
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
  assert.equal(delivered.at(-1)!.type,'failed')
  assert.equal(chatUnread(side),false)
  await ws.handle('botSetUnread',{id:a,unread:true})
  assert.equal(chatUnread(home),true)
  const context: Partial<WindowContext> = {window:partial<Electron.BrowserWindow>({isFocused:()=>true})}
  await ws.handle('setViewedChat',{chatId:home},context)
  assert.equal(context.viewedChatId,home)
  assert.equal(chatUnread(home),false)
})

test('native questions have a separate opt-in notification, still honoring Bot mute',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-question-alert-'))
  const events:string[]=[]
  let waiting=Promise.withResolvers<void>()
  const ws=new Workspace({root,showNotification:notice=>events.push(notice.type),adapters:{codex:partial({
    async run({emit,ask}:AgentTask) {
      emit({type:'identity',key:'owner',value:'owner'})
      const answer=ask!([{id:'one',question:'Which one?'}])
      waiting.resolve()
      await answer
    },
  })}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{name:'Tester',accountId:'a'})
  const chatId=await ws.handle('botHome',{id:bot})
  async function send() {
    waiting=Promise.withResolvers<void>()
    await ws.handle('send',{chatId,text:'ask',recipients:[bot]})
    await waiting.promise
    const task=ws.snapshot().tasks.find(row=>row.status==='approval')!
    assert.ok(task.approval?.requestedAt)
    await ws.handle('answerQuestions',{taskId:task.id,requestId:task.approval.id,answers:{one:'First'}})
    await Promise.all(ws.lanes.values())
  }
  await ws.handle('setNotificationSetting',{type:'approval',enabled:true})
  await send()
  assert.deepEqual(events,[])
  await ws.handle('setNotificationSetting',{type:'question',enabled:true})
  await ws.handle('setNotificationSetting',{type:'approval',enabled:false})
  await send()
  assert.deepEqual(events,['question'])
  await ws.handle('botConfigure',{id:bot,notifications:{muted:true}})
  await send()
  assert.deepEqual(events,['question'])
})
