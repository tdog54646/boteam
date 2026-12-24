import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { PanelTerminals } from '../desktop/panel-terminals.mts'

const pty = createRequire(import.meta.url)('node-pty')

function fixture(t: TestContext, program = {}) {
  const terminals = new PanelTerminals()
  type DataHandler = (text: string) => void
  type ExitHandler = (event: { exitCode: number }) => Promise<void>
  let data: DataHandler, exit: ExitHandler
  const child = {
    get data() { return data },
    get exit() { return exit },
    onData(fn: DataHandler) { data = fn },
    onExit(fn: ExitHandler) { exit = fn },
    kill: t.mock.fn(),
    write: t.mock.fn(),
  }
  t.mock.method(pty, 'spawn', () => child)
  const scope = JSON.stringify(['chat', 'bot'])
  const { id } = terminals.start(scope, '/tmp', {}, { command: 'test', args: [], env: {}, ...program })
  function action(method: 'Read'): import('../shared/panel-commands.mts').TerminalOutput
  function action(method: 'Input', p: { input: string }): void
  function action(method: 'Close'): void
  function action(method: 'Read' | 'Input' | 'Close', p?: { input: string }) {
    if (method === 'Input') return terminals.handle('panelTerminalInput', scope, { id, ...p! })
    if (method === 'Close') return terminals.handle('panelTerminalClose', scope, { id })
    return terminals.handle('panelTerminalRead', scope, { id })
  }
  return { child, action, terminals }
}

test('a PTY that has exited rejects input and cannot be signalled while its transcript is being saved', async t => {
  const final = Promise.withResolvers<void>()
  const close = t.mock.fn()
  const { child, action, terminals } = fixture(t, { close, onExit: () => final.promise })
  child.data('saved output')
  const finished = child.exit({ exitCode: 0 })
  try {
    assert.equal(action('Read').exited, false, 'the transcript is not yet committed')
    assert.equal(action('Read').output, 'saved output')
    assert.throws(() => action('Input', { input: 'discard' }), /已退出/)
    assert.equal(child.write.mock.callCount(), 0)
    terminals.close()
    assert.equal(child.kill.mock.callCount(), 0)
    assert.equal(close.mock.callCount(), 1)
  } finally { final.resolve(); await finished }
})

test('closing a PTY once and then receiving its exit closes resources once and still releases its lock', async t => {
  const close = t.mock.fn(), onExit = t.mock.fn()
  const { child, action } = fixture(t, { close, onExit })
  action('Close')
  await child.exit({ exitCode: 0 })
  assert.equal(close.mock.callCount(), 1)
  assert.equal(child.kill.mock.callCount(), 1)
  assert.equal(onExit.mock.callCount(), 1)
})

test('terminal cleanup failures cannot prevent exit or leave an unhandled rejection', async t => {
  const warning = t.mock.method(console, 'warn', () => {})
  const onExit = t.mock.fn(async () => { throw new Error('private sync error') })
  const { child, action } = fixture(t, { close: () => { throw new Error('private relay error') }, onExit })
  await child.exit({ exitCode: 17 })
  assert.equal(onExit.mock.callCount(), 1)
  assert.equal(action('Read').exited, true)
  assert.equal(action('Read').code, 17)
  assert.ok(warning.mock.callCount())
  assert.doesNotMatch(JSON.stringify(warning.mock.calls.map(entry => entry.arguments)), /private/)
})

test('a requested account restart is visible to the terminal only after cleanup and does not stop twice',async t=>{
  let restart: (()=>void)|undefined
  const {child,action} = fixture(t,{retain:true,onReady:(stop:()=>void)=>{restart=stop}})
  assert.ok(restart)
  restart()
  restart()
  assert.equal(child.kill.mock.callCount(),1)
  assert.ok(!action('Read').restart)
  await child.exit({exitCode:0})
  assert.equal(action('Read').restart,true)
})

test('an obsolete automatic resume can be dismissed without replaying it on the next manual restart',async t=>{
  let restart: ((resume:import('../desktop/panel-terminals.mts').TerminalContinuation)=>void)|undefined
  const {child,action,terminals}=fixture(t,{retain:true,onReady:(fn:NonNullable<typeof restart>)=>{restart=fn}})
  const scope=JSON.stringify(['chat','bot'])
  const resume={provider:'codex',session:'old',accountId:'b',cwd:'/tmp',source:'/fixture',automatic:true}
  restart!(resume)
  await child.exit({exitCode:0})
  assert.equal(terminals.continuation(scope),resume)
  terminals.rejectContinuation(scope,{...resume})
  assert.equal(terminals.continuation(scope),resume)
  terminals.rejectContinuation(scope,resume)
  assert.equal(terminals.continuation(scope),undefined)
  assert.ok(!action('Read').restart)
})
