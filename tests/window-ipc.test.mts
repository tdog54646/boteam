import { partial } from './fixtures/partial.mts'
import type { WindowContext } from '../desktop/workspace-types.mts'
import type { Workspace } from '../desktop/workspace.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { registerWindowIpc } from '../desktop/window-ipc.mts'

type Options = Parameters<typeof registerWindowIpc>[0]

function fixture(overrides: {revision?: number; invoke?: (owner: unknown, method: string, payload: unknown) => Promise<unknown>} = {}) {
  const page = 'file:///fixture/index.html'
  const sender = {mainFrame:{url:page}}
  const event = {sender, senderFrame:sender.mainFrame}
  const context: {window: {webContents: typeof sender}; documentRevision?: number} = {window:{webContents:sender}}
  type Handler = (...args: unknown[]) => Promise<unknown>
  const handlers = new Map<string, Handler>()
  const workspace: {
    closed?: boolean
    startup?: Promise<void>
    accountOperation<T>(promise: Promise<T>): Promise<T>
    attachments: {pick(scope: string, choose: () => Promise<string[]>): Promise<{scope: string; paths: string[]}>}
  } = {
    accountOperation: promise => promise,
    attachments: {pick: async (scope, choose) => ({scope, paths:await choose()})},
  }
  const commands = {
    restoring:false,
    async invoke(owner: unknown, method: string) {
      assert.equal(owner, context)
      return method
    },
    ...overrides,
  }
  registerWindowIpc({
    ipcMain:{handle:(channel, handler) => handlers.set(channel, handler as Handler)},
    windows:new Map([[partial<Electron.WebContents>(sender), partial<WindowContext>(context)]]), page,
    workspace: workspace as unknown as Workspace, commands: commands as unknown as Options['commands'],
  })
  assert.deepEqual([...handlers.keys()].sort(), ['workspace:dropAttachments', 'workspace:invoke'])
  return {event, context, workspace, commands, invoke:handlers.get('workspace:invoke')!, drop:handlers.get('workspace:dropAttachments')!}
}

test('restore permits only command cancellations, never a dropped file with a matching scope', async () => {
  const {event, commands, invoke, drop} = fixture()
  assert.deepEqual(await drop(event, 'draft', ['/one']), {scope:'draft', paths:['/one']})
  commands.restoring = true
  for (const cancel of ['data:cancel', 'data:cancel-storage']) {
    assert.equal(await invoke(event, cancel, {}), cancel)
    await assert.rejects(drop(event, cancel, ['/one']), /恢复/)
  }
  await assert.rejects(invoke(event, 'snapshot'), /恢复/)
  await assert.rejects(drop(event, 'draft', ['/one']), /恢复/)
})

test('only an active local main frame can send commands or dropped files', async () => {
  const {event, invoke, drop, workspace} = fixture()
  for (const request of [
    (who: unknown) => invoke(who, 'snapshot'),
    (who: unknown) => drop(who, 'draft', ['/one']),
  ]) {
    await assert.rejects(request({...event, sender:{mainFrame:event.senderFrame}}), /本地工作台/)
    await assert.rejects(request({...event, senderFrame:{...event.senderFrame}}), /本地工作台/)
    await assert.rejects(request({...event, senderFrame:null}), /本地工作台/)
    const page = event.senderFrame.url
    event.senderFrame.url = 'file:///fixture/different.html'
    await assert.rejects(request(event), /本地工作台/)
    event.senderFrame.url = page
    workspace.closed = true
    await assert.rejects(request(event), /关闭/)
    workspace.closed = false
  }
})

test('the preload can request a revision acknowledgement without changing old callers or repeating writes', async () => {
  let writes=0
  const {event,commands,invoke}=fixture({revision:7, async invoke(_owner: unknown,method: string,payload: unknown) {
    if (method==='send') throw Error('offline')
    if(method==='renameChat'){
      assert.deepEqual(payload,{chatId:'c',name:'new'})
      commands.revision!++
      writes++
      return true
    }
    return method
  }})
  const request={chatId:'c',name:'new'}
  assert.equal(await invoke(event,'renameChat',request),true)
  assert.deepEqual(await invoke(event,'renameChat',request,'revision-v1'),
    {kind:'revision-v1',revision:9,result:true})
  assert.equal(await invoke(event,'readViews',{},'revision-v1'),'readViews')
  assert.equal(writes,2)
  await assert.rejects(invoke(event,'send',{},'revision-v1'),/offline/)
})

test('during startup only local reads bypass the wait and an old document cannot submit a delayed write', async () => {
  const active: string[] = []
  const { event, workspace, invoke, drop } = fixture({
    async invoke(_context: unknown, method: string) { active.push(method); return method }
  })
  const ready = Promise.withResolvers<void>()
  workspace.startup = ready.promise
  for (const method of ['snapshot', 'readViews', 'readHistory', 'readPanel', 'findMessages'])
    assert.equal(await invoke(event, method, {}), method)
  const send = invoke(event, 'send', {})
  const file = drop(event, 'draft', ['/file'])
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!active.includes('send'))
  event.sender.mainFrame = { url: event.senderFrame.url }
  ready.resolve()
  await assert.rejects(send, /工作台/)
  await assert.rejects(file, /工作台/)
  assert.ok(!active.includes('send'))
})

test('queued startup writes are checked against the current document, recovery status and workspace lifetime', async () => {
  for (const action of ['same-url reload', 'restore', 'closed', 'ready']) {
    const calls: string[] = []
    const { context, event, workspace, commands, invoke } = fixture({
      async invoke(_owner: unknown, method: string) { calls.push(method); return true },
    })
    const ready = Promise.withResolvers<void>()
    workspace.startup = ready.promise
    const result = invoke(event, 'send', {})
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [])
    if (action === 'same-url reload') context.documentRevision = 1
    if (action === 'closed') workspace.closed = true
    if (action === 'restore') commands.restoring = true
    ready.resolve()
    if (action === 'ready') assert.equal(await result, true)
    else await assert.rejects(result, /工作台|恢复/)
    assert.deepEqual(calls, action === 'ready' ? ['send'] : [])
  }
})
