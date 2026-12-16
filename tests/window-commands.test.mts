import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { createWindowCommands } from '../desktop/window-commands.mts'

type WindowCommands = Parameters<typeof createWindowCommands>[0]
interface Options {
  clipboard?: {writeText(text: string): unknown; readText?(): Promise<string>; clear?(): Promise<void>}
  workspace?: object
  host?: object
  feed?: {read(since?: number): unknown}
  terminals?: object
}

function fixture({clipboard, ...options}: Options = {}) {
  const window = {webContents: {session: {}}}
  const workspace = {
    handle: Workspace.prototype.handle,
    db: {db: {exec() {}}, get: () => ({id: 'one', name: 'First chat', kind: 'direct'})},
    peers: {ticket: {link: 'boteam://offer', expiresAt: Date.now() + 60_000}},
    bot: (id: string) => ({id}),
    botProfiles: {home: (id: string) => '/home/' + id},
    panel: {directory: async () => '/tmp/chat'},
    ...options.workspace,
  }
  const commands = createWindowCommands(partial({
    workspace: workspace as unknown as Workspace,
    host: {clipboard: clipboard as unknown as Electron.Clipboard, ...options.host},
    feed: options.feed as WindowCommands['feed'],
  }))
  const context = {window, botImport: {name: ' imported '}, terminals: options.terminals as import('../desktop/workspace-types.mts').WindowContext['terminals']}
  return {commands, context, invoke: (method: string, payload = {}) => commands.invoke(partial(context), ...[method, payload] as import('../shared/ipc.mts').CommandRequest)}
}

test('a copy reports completion only after Electron accepts the text, including path, profile and peer commands', async () => {
  const copied: string[] = []
  let pending!: PromiseWithResolvers<void>
  const {invoke} = fixture({clipboard: {writeText(text: string) {
    copied.push(text)
    pending = Promise.withResolvers<void>()
    return pending.promise
  }}})
  for (const [method, payload, value] of [
    ['copyChat', {chatId:'one', format:'cwd'}, '/tmp/chat'],
    ['copyChat', {chatId:'one', format:'id'}, 'one'],
    ['copyBotPath', {id:'bot'}, '/home/bot'],
    ['copyProfileSummary', {text:'a summary'}, 'a summary'],
    ['botPeerCopyOffer', {}, 'boteam://offer'],
  ] as const) {
    let done = false
    const writing = invoke(method, payload).finally(() => { done = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(copied.at(-1), value, method)
    assert.equal(done, false, method)
    pending.reject(new Error('clipboard busy'))
    await assert.rejects(writing, /clipboard busy/)
  }
})

test('a window claims its own bot import once and passes feed revisions through unchanged', async () => {
  const {invoke, commands, context} = fixture({feed:{read: since => ({since})}})
  assert.equal(await commands.invoke(partial({...context,botImport:null}), 'claimBotImport'), null)
  assert.deepEqual(await invoke('claimBotImport'), {name:' imported '})
  assert.equal(await invoke('claimBotImport'), null)
  assert.deepEqual(await commands.invoke(partial(context), 'snapshot'), {since: undefined})
  assert.deepEqual(await invoke('snapshot', {since: 42}), {since: 42})
})

test('installation commands share the terminal protocol and cannot stop retained chat sessions', async () => {
  const terminalCalls: unknown[][] = []
  const {invoke} = fixture({terminals: {handle(...args: unknown[]) {terminalCalls.push(args)}}})
  const request = {operation:'panelTerminalInput', provider:'codex', id:'test', input:'a'}
  await invoke('agentInstallationTerminal', request)
  assert.deepEqual(terminalCalls, [['panelTerminalInput', '["installation","codex"]', request]])
  await assert.rejects(invoke('agentInstallationTerminal', {...request, operation:'panelTerminalStop'}), /终端操作/)
  assert.equal(terminalCalls.length, 1)
})

test('unknown command names cannot dispatch inherited object methods', async () => {
  const {invoke} = fixture()
  for (const method of ['toString', 'constructor', '__proto__', 'data:unknown']) {
    await assert.rejects(invoke(method), /不支持|未知/)
  }
})

test('expiry of the previous secret cannot erase a pending replacement or later user content', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const gate = Promise.withResolvers<void>()
  const writing = Promise.withResolvers<void>()
  let value = ''
  const {invoke, commands} = fixture({clipboard:{
    readText: async () => value,
    clear: async () => { value = '' },
    async writeText(text: string) {
      if (text === 'second') { writing.resolve(); await gate.promise }
      if (text === 'failure') throw new Error('clipboard busy')
      value = text
    },
  }})
  await invoke('copyConnectorSecret', {text:'first'})
  const second = invoke('copyConnectorSecret', {text:'second'})
  await writing.promise
  t.mock.timers.tick(60_000)
  gate.resolve()
  await second
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(value, 'second')
  await assert.rejects(invoke('copyConnectorSecret', {text:'failure'}), /clipboard busy/)
  t.mock.timers.tick(60_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(value, '')
  await invoke('copyConnectorSecret', {text:'third'})
  value = 'user text'
  await commands.clearSecrets()
  assert.equal(value, 'user text')
})

test('only the window performing a restore can cancel the pending file dialog', async () => {
  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  let opens = 0, confirmations = 0
  const {invoke, commands, context} = fixture({
    workspace: {accountOperation: (action: unknown) => action},
    host: {dialog: {
      showOpenDialog: () => gates[opens++]!.promise,
      showMessageBox: async () => { confirmations++; return {response:0} },
    }},
  })
  const first = invoke('data:restore')
  await assert.rejects(invoke('data:export'), /备份操作/)
  await commands.invoke(partial({...context}), 'data:cancel', {})
  gates[0]!.resolve({filePaths:['never-read.boteam']})
  assert.equal(await first, null)
  assert.equal(confirmations, 1)
  const next = invoke('data:restore')
  await invoke('data:cancel', {language:'en'})
  gates[1]!.resolve({filePaths:['never-read.boteam']})
  await assert.rejects(next, /Operation canceled/)
  assert.equal(confirmations, 1)
  assert.equal(commands.restoring, false)
})

test('workspace operations retain the common handler and the calling window context', async () => {
  const calls: unknown[][] = []
  const {context, invoke} = fixture({workspace:{handle(...args: unknown[]){ calls.push(args); return 'queued' }}})
  const payload = {chatId:'one', text:'hello'}
  assert.equal(await invoke('send', payload), 'queued')
  assert.deepEqual(calls, [['send', payload, context]])
})
