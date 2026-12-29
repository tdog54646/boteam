import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentTask, QuotaWindow } from '../desktop/adapters/types.mts'
import { codexUsageStop } from '../desktop/adapters/usage-limit-stop.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'

class Power {
  battery = false
  fail = false
  sensorFailure = false
  starts: string[] = []
  stops: number[] = []
  held = new Set<number>()
  listeners = new Set<() => void>()
  monitor(listener: () => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  change(battery: boolean) {
    this.battery = battery
    this.listeners.forEach(listener => listener())
  }
  isOnBatteryPower() {
    if (this.sensorFailure) throw new Error('sensor unavailable')
    return this.battery
  }
  isStarted(id: number) { return this.held.has(id) }
  start(type: string) {
    if (this.fail) throw new Error('unavailable')
    const id = this.starts.push(type) - 1
    this.held.add(id)
    return id
  }
  stop(id: number) {
    this.stops.push(id)
    return this.held.delete(id)
  }
}

async function setup(t: TestContext, run: (task: AgentTask) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-power-'))
  const power = new Power()
  const sections: string[] = []
  const adapter = fixtureAdapter({async run(task) {
    await task.emit({type:'identity',key:'one',value:'One'})
    await task.emit({type:'session',value:task.threadId || randomUUID()})
    await run(task)
    await task.emit({type:'text',value:'done'})
  }})
  const open = (supported = true) => new Workspace({root, adapters:{codex:adapter},
    power: supported ? power : undefined, notifySection: section => sections.push(section)})
  const ws = open()
  t.after(async () => { await ws.close(); await rm(root,{recursive:true,force:true}) })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','a','codex','one',JSON.stringify({status:'ready'}))
  async function direct(name: string) {
    const member = await ws.handle('createBot',{accountId:'a',name})
    const chatId = await ws.handle('createChat',{kind:'direct',members:[member]})
    return (text: string) => ws.handle('send',{chatId,recipients:[member],text})
  }
  return {ws, power, open, sections, direct, set: (enabled:boolean) => ws.handle('setTaskAwake',{enabled})}
}

test('task wake is off by default, validates IPC, persists on restart, and ignores unsupported hosts and invalid legacy settings',async t => {
  const {ws,power,open,sections,direct,set} = await setup(t,async () => {})
  assert.deepEqual(ws.snapshot().taskAwake,{enabled:false,state:'idle'})
  const send = await direct('Off')
  await send('test')
  await Promise.all(ws.lanes.values())
  assert.deepEqual(power.starts,[])
  await assert.rejects(ws.handle('setTaskAwake',JSON.parse('{"enabled":"on"}')))
  await set(true)
  assert.ok(sections.includes('taskAwake'))
  assert.equal(power.held.size,0)
  await ws.close()
  assert.equal(power.listeners.size,0)
  const restarted = open()
  try {
    assert.deepEqual(restarted.snapshot().taskAwake,{enabled:true,state:'idle'})
    restarted.db.run("UPDATE settings SET value='invalid' WHERE key='taskAwake'")
  } finally { await restarted.close() }
  const old = open()
  try { assert.equal(old.snapshot().taskAwake?.enabled,false) } finally { await old.close() }
  const unsupported = open(false)
  try {
    assert.equal(unsupported.snapshot().taskAwake,undefined)
    await assert.rejects(unsupported.handle('setTaskAwake',{enabled:true}))
  } finally { await unsupported.close() }
})

test('one sleep blocker serves overlapping native turns and responds to unplug, AC, lost assertion, opt out, cancellation and exit',async t => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>()
  const exit = Promise.withResolvers<void>()
  let calls = 0
  const {ws,power,direct,set} = await setup(t,async () => {
    if (++calls === 1) first.resolve()
    else second.resolve()
    await exit.promise
  })
  const send = await direct('First'), other = await direct('Second')
  try {
    await send('one')
    await first.promise
    assert.equal(power.held.size,0)
    await set(true)
    assert.deepEqual(power.starts,['prevent-app-suspension'])
    assert.equal(ws.snapshot().taskAwake?.state,'active')
    const messageId = await other('two')
    await second.promise
    assert.equal(power.starts.length,1)
    power.change(true)
    assert.deepEqual(power.stops,[0])
    assert.equal(ws.snapshot().taskAwake?.state,'battery')
    power.change(false)
    power.change(false)
    assert.equal(power.starts.length,2)
    power.held.clear()
    power.change(false)
    assert.equal(power.starts.length,3)
    power.sensorFailure = true
    power.change(false)
    assert.equal(power.held.size,0)
    assert.equal(ws.snapshot().taskAwake?.state,'error')
    power.sensorFailure = false
    power.change(false)
    assert.equal(power.held.size,1)
    await set(false)
    assert.equal(power.held.size,0)
    await set(true)
    const task = ws.snapshot().tasks.find(row => row.messageId === messageId)!
    await ws.handle('cancel',{taskId:task.id})
    assert.equal(power.held.size,1)
    const last = ws.snapshot().tasks.find(row => row.messageId !== messageId)!
    await ws.handle('cancel',{taskId:last.id})
    assert.equal(power.held.size,0)
  } finally { exit.resolve() }
  await ws.close()
  assert.equal(power.listeners.size,0)
  power.change(false)
  assert.equal(power.held.size,0)
})

test('queued work and pending approval cannot keep a Mac awake. A response reacquires until shutdown even with a slow adapter',async t => {
  const pending = Promise.withResolvers<void>(), resumed = Promise.withResolvers<void>(), exit = Promise.withResolvers<void>()
  const {ws,power,direct,set} = await setup(t,async task => {
    const answer = task.approve({title:'Test',detail:'Read only'})
    pending.resolve()
    await answer
    resumed.resolve()
    await exit.promise
  })
  try {
    await set(true)
    const send = await direct('Approval')
    await send('one')
    await pending.promise
    await send('queued')
    assert.deepEqual(power.starts,['prevent-app-suspension'])
    assert.deepEqual(power.stops,[0])
    power.change(true)
    power.change(false)
    assert.equal(power.held.size,0)
    const row = ws.snapshot().tasks.find(task => task.approval)!
    await ws.handle('approve',{taskId:row.id,approvalId:row.approval!.id,allow:true})
    await resumed.promise
    assert.equal(power.held.size,1)
    const closed = ws.close()
    assert.equal(power.held.size,0)
    assert.equal(power.listeners.size,0)
    exit.resolve()
    await closed
    assert.deepEqual(power.stops,[0,1])
  } finally { exit.resolve() }
})

test('power API failures do not fail a turn and an exhausted quota releases the blocker',async t => {
  let count = 0
  const {ws,power,direct,set} = await setup(t,async () => {
    if (++count === 1) assert.equal(ws.snapshot().taskAwake?.state,'error')
    else throw codexUsageStop('usageLimitExceeded','',[partial<QuotaWindow>({remainingPercent:0,resetsAt:Date.now()+3600_000})])
  })
  await set(true)
  const send = await direct('Quota')
  power.fail = true
  await send('works')
  await Promise.all(ws.lanes.values())
  assert.equal(ws.snapshot().tasks[0]!.status,'done')
  power.fail = false
  await send('quota')
  await Promise.all(ws.lanes.values())
  assert.ok(ws.snapshot().tasks.some(task => task.status === 'quota'))
  assert.deepEqual(power.stops,[0])
  assert.equal(power.held.size,0)
  assert.equal(ws.snapshot().taskAwake?.state,'idle')
})
