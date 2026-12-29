import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mts'
import type { AgentTask } from '../desktop/adapters/types.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'

async function fixture(t:TestContext,run:(task:AgentTask)=>Promise<void>) {
  const root=await mkdtemp(join(tmpdir(),'boteam-queue-'))
  const ws=new Workspace({root,adapters:{codex:fixtureAdapter({run:async task=>{
    await task.emit({type:'identity',key:'one',value:'One'})
    await task.emit({type:'session',value:'native'})
    await run(task)
    await task.emit({type:'text',value:'ok'})
  }})}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','a','codex','one',JSON.stringify({status:'ready'}))
  const bot=await ws.handle('createBot',{accountId:'a',name:'Bot'})
  const chatId=await ws.handle('createChat',{kind:'direct',members:[bot]})
  const send=(text:string)=>ws.handle('send',{chatId,recipients:[bot],text})
  const task=(id:string)=>ws.snapshot().tasks.find(task=>task.messageId===id)!
  const queue=(id:string)=>{
    const row=task(id)
    assert.ok(row.queue)
    return {taskId:row.id,chatId,key:row.queue.key}
  }
  return {ws,task,send,queue,chatId,bot}
}

test('local queue keeps its timeline and native order on edit, invalidates stale controls and removes only the withdrawn turn',async t=>{
  const waiting=Promise.withResolvers<void>(),calls:string[]=[]
  const {ws,task,send,queue}=await fixture(t,async ({prompt,signal})=>{
    calls.push(prompt)
    if(calls.length===1)await Promise.race([waiting.promise,new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve()))])
  })
  const first=await send('first'),middle=await send('skip this'),last=await send('old note')
  const before=ws.snapshot().messages.map(m=>m.id)
  const expected=queue(last)
  await assert.rejects(ws.handle('controlQueue',{...expected,chatId:'other',action:'withdraw'}))
  await assert.rejects(ws.handle('controlQueue',{...expected,action:'edit',text:'   '}))
  await ws.handle('controlQueue',{...expected,action:'edit',text:'corrected note'})
  assert.deepEqual(ws.snapshot().messages.map(m=>m.id),before)
  assert.equal(ws.snapshot().messages.find(m=>m.id===last)?.text,'corrected note')
  await assert.rejects(ws.handle('controlQueue',{...expected,action:'withdraw'}))
  const withdrawn=queue(middle)
  await ws.handle('controlQueue',{...withdrawn,action:'withdraw'})
  assert.equal(ws.snapshot().messages.some(m=>m.id===middle || m.taskId===withdrawn.taskId),false)
  assert.equal(task(middle),undefined)
  const current=queue(last)
  waiting.resolve()
  await Promise.all(ws.lanes.values())
  assert.equal(task(first).status,'done')
  assert.equal(task(last).status,'done')
  assert.equal(calls.length,2)
  assert.match(calls[1]!,/corrected note/)
  assert.doesNotMatch(calls[1]!,/old note|skip this/)
  await assert.rejects(ws.handle('controlQueue',{...current,action:'withdraw'}))
})

test('failed interactive turn pauses only its own queue and withdrawing the head does not implicitly resume the next message',async t=>{
  const calls:string[]=[]
  const {ws,send,queue,task}=await fixture(t,async ({prompt})=>{
    calls.push(prompt)
    if (calls.length===1)throw Error('first run failed')
  })
  const first=await send('first'),second=await send('second'),third=await send('third')
  await ws.taskRuns.get(task(first).id)
  await delay(10)
  assert.equal(task(first).status,'failed')
  assert.equal(task(second).queue?.paused,true)
  assert.equal(calls.length,1)
  const head=queue(second)
  await ws.handle('controlQueue',{...head,action:'withdraw'})
  await delay(10)
  assert.equal(task(third).queue?.paused,true)
  await ws.handle('controlQueue',{...queue(third),action:'resume'})
  await Promise.all(ws.lanes.values())
  assert.equal(task(third).status,'done')
  assert.equal(calls.length,2)
})

test('Codex steering is bound to a live authenticated attempt, never becomes a follow-up and can be retried after rejection',async t=>{
  const waiting=Promise.withResolvers<void>(),ready=Promise.withResolvers<void>(),inputs:string[]=[]
  const {ws,task,chatId,send}=await fixture(t,async ({onSteer,signal})=>{
    onSteer?.(async text=>{
      if(text==='reject')throw Error('missed')
      inputs.push(text)
    })
    ready.resolve()
    await Promise.race([waiting.promise,new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve()))])
  })
  const first=await send('first')
  await ready.promise
  const row=task(first)
  assert.ok(row.steerKey)
  const p={taskId:row.id,chatId,key:row.steerKey,text:'exclude returns'}
  await assert.rejects(ws.handle('steerTurn',{...p,chatId:'other'}))
  await assert.rejects(ws.handle('steerTurn',{...p,key:'expired'}))
  await assert.rejects(ws.handle('steerTurn',{...p,text:'reject'}))
  await ws.handle('steerTurn',p)
  assert.deepEqual(inputs,['exclude returns'])
  assert.equal(ws.snapshot().tasks.length,1)
  assert.match(JSON.stringify(task(first).events),/exclude returns/)
  waiting.resolve()
  await Promise.all(ws.lanes.values())
  assert.equal(task(first).steerKey,undefined)
  await assert.rejects(ws.handle('steerTurn',p))
})

test('shutdown releases a paused queue without calling another adapter',async t=>{
  let calls=0
  const {ws,send,task}=await fixture(t,async()=>{calls++;throw Error('failed')})
  const first=await send('one'),next=await send('two')
  await ws.taskRuns.get(task(first).id)
  await delay(10)
  assert.ok(task(next).queue?.paused)
  await ws.close()
  assert.equal(calls,1)
  assert.equal(ws.queued.size,0)
})

test('cancelling a live attempt invalidates pending confirmations and previously issued steering keys',async t=>{
  const ready=Promise.withResolvers<void>(),ack=Promise.withResolvers<void>()
  const {ws,task,chatId,send}=await fixture(t,async ({onSteer,signal})=>{
    onSteer?.(()=>ack.promise)
    ready.resolve()
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve()))
  })
  const first=await send('active')
  await ready.promise
  const row=task(first)
  assert.ok(row.steerKey)
  const p={key:row.steerKey,taskId:row.id,chatId,text:'late-note'}
  const late=assert.rejects(ws.handle('steerTurn',p))
  await assert.rejects(ws.handle('steerTurn',p))
  await ws.handle('cancel',{taskId:row.id})
  ack.resolve()
  await late
  await Promise.all(ws.lanes.values())
  assert.equal(task(first).status,'interrupted')
  assert.doesNotMatch(JSON.stringify(task(first).events),/late-note/)
})
