import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { draftSession, editorInput, routeInput } from '../src/composer/input.ts'
import { messageInput } from '../src/composer/submission.ts'
import { partial } from './fixtures/partial.mts'
import { action, invoke, managerFixture, names, rows } from './fixtures/project-manager.mts'

test('a new private Bot can use the manager tools before any configuration and can opt out',async t=>{
  const f=await managerFixture(t,()=> '收到')
  const bot=await f.create('Newcomer')
  const chatId=await f.ws.handle('botHome',{id:bot})
  const enabled=()=>f.ws.snapshot().bots.find(b=>b.id===bot)?.proactiveDelegation
  const ask=async()=>{
    await f.ws.handle('send',{chatId,recipients:[bot],text:'导出又卡住了'})
    await f.drain()
    return names(f.turns.at(-1)!).includes('bot_list')
  }
  assert.equal(enabled(),true)
  assert.equal(await ask(),true)
  await f.ws.handle('botConfigure',{id:bot,proactiveDelegation:false})
  await f.ws.handle('botConfigure',{id:bot,notifications:{muted:true}})
  await f.restart()
  assert.equal(enabled(),false)
  assert.equal(await ask(),false)
  await f.ws.handle('botConfigure',{id:bot,proactiveDelegation:true})
  assert.equal(await ask(),true)
})

for (const kind of ['private','group'] as const)
  test('a new coordinator can consult a teammate and resume without configuring either switch · '+kind,async t=>{
    let consulted=false
    const f=await managerFixture(t,async turn=>{
      if (turn.bot.id===f.qa) {
        assert.equal(turn.permission,'read-only')
        const mail=rows((await action(turn,'inbox',{pending:true})).messages)
        assert.equal(mail.length,1)
        assert.equal(mail[0]!.body,'核对导出的行数')
        await action(turn,'reply',{messageId:mail[0]!.messageId,body:'共 42 行'})
        return '已核对'
      }
      assert.equal(turn.bot.id,coordinator)
      if (!consulted) {
        consulted=true
        const target=rows((await invoke(turn,'bot_list')).bots).find(member=>member.id===f.qa)
        assert.ok(target)
        await action(turn,'send',{to:'bot:'+target.id,type:'question',body:'核对导出的行数'})
        return '等待核对'
      }
      assert.ok(turn.threadId)
      assert.deepEqual(rows((await action(turn,'check')).messages).map(m=>m.body),['共 42 行'])
      return '核对结果为 42 行'
    })
    const coordinator=await f.create('Coordinator')
    const chatId=kind==='private' ? await f.ws.handle('botHome',{id:coordinator}) :
      await f.ws.handle('botCreateGroup',{name:'Export',members:[coordinator,f.qa]})
    await f.send('导出结果如何？',chatId)
    await f.drain()
    assert.deepEqual(f.turns.map(turn=>turn.bot.id),[coordinator,f.qa,coordinator])
    assert.equal(f.used(),1)
    assert.ok(f.ws.snapshot().messages.some(m=>m.chatId===chatId && m.text==='核对结果为 42 行'))
  })

test('a default Bot group delegates and relays read-only without enabling a reply loop',async t=>{
  const f=await managerFixture(t,turn=>turn.bot.id===f.lead?'请 @QA 补充':'@Lead 已补充')
  await f.ws.handle('botConfigure',{id:f.lead,proactiveDelegation:false})
  const id=await f.ws.handle('botCreateGroup',{name:'Group',members:[f.lead,f.qa]})
  assert.deepEqual(f.ws.botProfiles.groupMode(id),{kind:'bot',botId:f.lead,proactiveDelegation:true,autoRelay:true})
  await f.send('这份结果如何？',id)
  await f.drain()
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),[f.lead,f.qa])
  assert.ok(names(f.turns[0]!).includes('bot_list'))
  assert.equal(f.turns[1]?.permission,'read-only')
})

for (const proactive of [false,true]) test('group opt-outs are independent and saved across restarts · proactive='+proactive,async t=>{
  const f=await managerFixture(t,turn=>turn.bot.id===f.lead?'请 @QA 补充':'收到')
  const mode={kind:'bot' as const,botId:f.lead}
  const members=[f.lead,f.qa]
  const id=await f.ws.handle('botCreateGroup',{name:'Mixed',members,replyMode:{
    ...mode,...(proactive?{autoRelay:false}:{proactiveDelegation:false}),
  }})
  await f.restart()
  assert.deepEqual(f.ws.botProfiles.groupMode(id),{...mode,proactiveDelegation:proactive,autoRelay:!proactive})
  await f.send('请看这份记录',id)
  await f.drain()
  assert.equal(names(f.turns[0]!).includes('bot_list'),proactive)
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),proactive?[f.lead]:[f.lead,f.qa])
  await f.ws.handle('editGroup',{id,members,replyMode:{...mode,proactiveDelegation:false,autoRelay:false}})
  await f.restart()
  await f.send('再看一下',id)
  await f.drain()
  assert.deepEqual(f.ws.botProfiles.groupMode(id),{...mode,proactiveDelegation:false,autoRelay:false})
  assert.equal(f.turns.at(-1)?.bot.id,f.lead)
  assert.ok(!names(f.turns.at(-1)!).includes('bot_list'))
})

test('project groups default to local collaboration without changing who receives an unaddressed message',async t=>{
  const f=await managerFixture(t,turn=>turn.bot.id===f.lead?'请 @QA 补充':'好')
  const chatId=await f.ws.handle('createChat',{kind:'group',name:'Project discussion',members:[f.lead,f.qa]})
  assert.deepEqual(f.ws.botProfiles.groupMode(chatId),{kind:'mentions',proactiveDelegation:true,autoRelay:true})
  assert.equal(f.ws.botProfiles.ownedDirectory(chatId,f.lead),null)
  await f.ws.handle('send',{chatId,recipients:[],text:'仅记笔记'})
  await f.drain()
  assert.equal(f.turns.length,0)
  await f.ws.handle('send',{chatId,recipients:[f.lead],text:'查一下'})
  await f.drain()
  assert.ok(names(f.turns[0]!).includes('bot_list'))
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),[f.lead,f.qa])
})

test('a local note can be saved without an installed adapter or a model call',async t=>{
  const f=await managerFixture(t,()=> 'unexpected')
  const chatId=await f.ws.handle('createChat',{kind:'group',members:[f.lead,f.qa],name:'Notes'})
  delete f.ws.adapters.codex
  const messageId=await f.ws.handle('send',{chatId,recipients:[],text:'记录会议时间'})
  await f.drain()
  assert.deepEqual(f.ws.snapshot().messages.find(m=>m.id===messageId)?.recipients,[])
  assert.equal(f.turns.length,0)
})

test('one upgrade backfills unconfigured local groups and respects existing and later opt-outs',async t=>{
  const f=await managerFixture(t,turn=>turn.bot.id===f.lead?'请 @QA 补充':'收到')
  const members=[f.lead,f.qa]
  const legacy=await f.ws.handle('createChat',{kind:'group',members,name:'Legacy'})
  const mode=()=>f.ws.botProfiles.groupMode(legacy)
  // Recreate a workspace saved before project groups had collaboration settings.
  f.ws.db.run("DELETE FROM settings WHERE key='group-collaboration-defaults'")
  f.ws.db.run('DELETE FROM bot_groups WHERE chatId=?',legacy)
  f.ws.db.run('UPDATE bot_groups SET replyMode=? WHERE chatId=?',JSON.stringify({kind:'all',autoRelay:false}),f.group)
  await f.restart()
  assert.deepEqual(mode(),{kind:'mentions',proactiveDelegation:true,autoRelay:true})
  assert.deepEqual(f.ws.botProfiles.groupMode(f.group),{kind:'all',proactiveDelegation:true,autoRelay:false})
  assert.equal(f.ws.botProfiles.ownedDirectory(legacy,f.lead),null)
  assert.equal(f.turns.length,0)
  await f.ws.handle('send',{chatId:legacy,recipients:[f.lead],text:'查看清单'})
  await f.drain()
  assert.ok(names(f.turns[0]!).includes('bot_list'))
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),[f.lead,f.qa])
  f.ws.db.run('DELETE FROM bot_groups WHERE chatId=?',legacy)
  await f.restart()
  assert.equal(mode(),null)
})

test('the first draft preview and delivery agree when the lead should consult QA later',async t=>{
  const f=await managerFixture(t,()=> 'ok')
  const draft={id:randomUUID(),kind:'group' as const,members:[f.lead,f.qa],name:'Draft'}
  const state=f.ws.snapshot()
  const bots=state.bots.filter(b=>draft.members.includes(b.id))
  const input={...editorInput(),text:'@Lead 先处理，再请 @QA 复核'}
  const route=routeInput(draftSession(draft),bots,partial(state),input)
  const message=messageInput(input,route)
  assert.deepEqual(message.expectedGroupRecipients,[f.lead])
  assert.deepEqual(message.mentionedBotIds,[f.lead,f.qa])
  await f.ws.handle('sendDraft',{draft,...message})
  await f.drain()
  assert.deepEqual(f.turns.map(turn=>turn.bot.id),[f.lead])
  assert.ok(names(f.turns[0]!).includes('bot_list'))
})

for (const change of ['archive','remove','respondent'] as const)
  test('changing the default respondent preserves both disabled switches · '+change,async t=>{
    const f=await managerFixture(t,()=> 'ok')
    const disabled={autoRelay:false,proactiveDelegation:false,workerConcurrency:2}
    await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.lead,...disabled}})
    if (change==='archive') await f.ws.handle('removeBot',{id:f.lead})
    if (change==='remove') await f.ws.handle('editGroup',{id:f.group,members:[f.qa,f.dev]})
    if (change==='respondent') await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'mentions'}})
    await f.restart()
    assert.deepEqual(f.ws.botProfiles.groupMode(f.group),{kind:'mentions',...disabled})
  })
