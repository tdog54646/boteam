import type { WindowContext } from '../desktop/workspace-types.mts'
import { command } from './fixtures/commands.mts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-commands-'))
  const ws = new Workspace({ root, adapters: {} })
  t.after(async () => {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  return ws
}

test('commands awaiting an account do not start new operations during shutdown', async t => {
  const ws = await fixture(t)
  ws.db.db.exec("INSERT INTO chats VALUES('chat','agent','New','now'); INSERT INTO agent_sessions VALUES('chat','codex')")
  const ready = Promise.withResolvers<void>()
  t.mock.method(ws, 'agentLaunchAccount', () => ready.promise)
  const actions = t.mock.method(ws, 'composerActions', () => [])
  const request = ws.handle('composerActions', { chatId: 'chat' })
  assert.ok(ws.pendingAccounts.has(ready.promise))
  const closing = ws.close()
  ready.resolve()
  await assert.rejects(request, /关闭/)
  await closing
  assert.equal(actions.mock.callCount(), 0)
  assert.equal(ws.pendingAccounts.size, 0)
})

test('only declared commands are callable and a rejected operation always leaves the shutdown set', async t => {
  const ws = await fixture(t)
  const invokeUnchecked = ws.handle.bind(ws) as (method: unknown) => Promise<unknown>
  for (const method of ['close', 'constructor', 'toString', '__proto__', 'execute', null, ['snapshot']])
    await assert.rejects(invokeUnchecked(method), /不支持/)
  const gate = Promise.withResolvers()
  t.mock.method(ws.attachments, 'add', (scope: string, files: string[]) => {
    assert.equal(scope, 'chat')
    assert.deepEqual(files, [])
    return gate.promise
  })
  const request = ws.handle('addAttachments', { scope: 'chat', files: [] })
  assert.equal(ws.pendingAccounts.size, 1)
  gate.reject(new Error('cannot open'))
  await assert.rejects(request, /cannot open/)
  assert.equal(ws.pendingAccounts.size, 0)
  assert.deepEqual((await ws.handle('snapshot')).tasks, [])
})

test('login, approval and terminal commands keep the calling window and terminal pool', async t => {
  const ws = await fixture(t)
  const context = { window: {}, terminals: {} }
  const request = { id: 'fixture' }
  const trace: unknown[][] = []
  t.mock.method(ws.accounts, 'login', (payload: unknown, owner: unknown) => trace.push([payload, owner]))
  t.mock.method(ws.accounts, 'cancelLogin', (payload: unknown, owner: unknown) => trace.push([payload, owner]))
  t.mock.method(ws.channels, 'action', (method: string, payload: unknown, owner: unknown) => trace.push([method, payload, owner]))
  t.mock.method(ws.panel, 'handle', (method: string, payload: unknown, pool: unknown) => trace.push([method, payload, pool]))
  for (const method of ['login', 'cancelLogin', 'channelPair', 'panelTerminalRead'] as const)
    await command(ws, method, request, partial<WindowContext>(context))
  assert.deepEqual(trace, [
    [request, context.window], [request, context.window],
    ['channelPair', request, context.window], ['panelTerminalRead', request, context.terminals],
  ])
})

test('a group deleted during peer lookup cannot be edited by a stale request', async t => {
  const ws = await fixture(t)
  ws.db.run("INSERT INTO chats VALUES('group','group','Group','now')")
  const ready = Promise.withResolvers()
  t.mock.method(ws.peerGroups, 'resolve', () => ready.promise)
  const members = t.mock.method(ws, 'members', () => [])
  const request = ws.handle('editGroup', { id: 'group', members: ['bot'] })
  ws.db.run("DELETE FROM chats WHERE id='group'")
  ready.resolve([])
  await assert.rejects(request, /群聊/)
  assert.equal(members.mock.callCount(), 0)
})
