import assert from 'node:assert/strict'
import test from 'node:test'
import { registerWindowIpc } from '../desktop/window-ipc.mts'

function fixture() {
  const page = 'file:///fixture/index.html'
  const sender = {mainFrame:{url:page}}
  const event = {sender, senderFrame:sender.mainFrame}
  const context = {window:{webContents:sender}}
  const handlers = new Map()
  const workspace = {
    accountOperation: promise => promise,
    attachments: {pick: async (scope, choose) => ({scope, paths:await choose()})},
  }
  const commands = {
    restoring:false,
    async invoke(owner, method) {
      assert.equal(owner, context)
      return method
    },
  }
  registerWindowIpc({
    ipcMain:{handle:(channel, handler) => handlers.set(channel, handler)},
    windows:new Map([[sender, context]]), page, workspace, commands,
  })
  assert.deepEqual([...handlers.keys()].sort(), ['workspace:dropAttachments', 'workspace:invoke'])
  return {event, workspace, commands, invoke:handlers.get('workspace:invoke'), drop:handlers.get('workspace:dropAttachments')}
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
    who => invoke(who, 'snapshot'),
    who => drop(who, 'draft', ['/one']),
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
