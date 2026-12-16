import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { Database } from '../desktop/database.mts'
import { Workspace } from '../desktop/workspace.mts'
import { createWindowCommands } from '../desktop/window-commands.mts'
import { workspaceFeed } from '../shared/workspace-updates.mts'

async function boot(t: TestContext, bound = true, channelConnectors?: import('../desktop/workspace-types.mts').WorkspaceInit['channelConnectors']) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-startup-'))
  const db = new Database(root)
  const info = JSON.stringify({ status: 'ready', bin: '/old', model: 'old', credentialSource: '/bound' })
  if (bound) {
    db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local',?)", info)
    db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)", root)
    db.run("INSERT INTO chats VALUES('c','direct','conversation','2026-07-01')")
    db.run("INSERT INTO members VALUES('c','b')")
    db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('p','c','user','我','旧消息','2026-07-01','[]')")
  }
  db.db.close()
  if (channelConnectors) {
    const seed = new Workspace({ root, adapters: {} })
    seed.db.run("INSERT INTO channels VALUES('wechat', 'b', 1, ?, 'fixture-wechat')", Buffer.alloc(0))
    await seed.close()
  }
  const invoked: string[][] = [], probes: AbortSignal[] = []
  const pending = Promise.withResolvers<string | null>()
  const feed = workspaceFeed(() => ws.snapshot())
  const ws: Workspace = new Workspace(partial({
    root,
    notify: feed.changed,
    channelConnectors,
    discoverCodex(signal) {
      probes.push(signal)
      return pending.promise
    },
    adapters: {
      codex: fixtureAdapter({
        async subscription({ account }) {
          invoked.push(['subscription', account.bin])
          return null
        },
        async options({ account }) {
          invoked.push(['catalog', account.bin])
          return { models: [] }
        },
        async run({ account, emit }) {
          invoked.push(['run', account.bin])
          emit({ type: 'identity', value: 'local' })
          emit({ type: 'text', value: '完成' })
        },
      }),
    },
  }))
  t.after(async () => {
    pending.resolve(null)
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  const commands = createWindowCommands(partial({
    workspace: ws, feed, host: {}, updates: { snapshot: () => ({}), versionSnapshot: () => ({}) },
  }))
  const context = {}
  return { ws, probes, pending, invoked, read: () => commands.invoke(partial(context), 'readViews', { chatId: 'c' }) as Promise<import('../shared/contracts/workspace-views.mts').ViewReset> }
}
const post = { chatId: 'c', recipients: ['b'], text: '开始' }

test('startup reads local history while the installed CLI is being located, then sends exactly once on the verified binding', async t => {
  const { ws, probes, pending, invoked, read } = await boot(t)
  const view = await read()
  assert.equal(view.page!.messages[0]!.text, '旧消息')
  const catalog = ws.warmModelCatalogs()
  const send = ws.handle('send', post)
  await tick()
  assert.deepEqual(invoked, [])
  assert.equal(probes.length, 1)
  assert.equal(ws.db.get<{n: number}>('SELECT count(*) AS n FROM tasks')!.n, 0)
  assert.equal(ws.botProfiles.maintenance.timer, undefined)
  assert.equal(ws.composioEvents.upkeep, undefined)
  assert.equal(ws.botServices.slack.timer, undefined)
  pending.resolve('/verified')
  await Promise.all([catalog, send])
  await Promise.all(ws.lanes.values())
  assert.equal(ws.startup, undefined)
  assert.ok(ws.botProfiles.maintenance.timer && ws.composioEvents.upkeep && ws.botServices.slack.timer)
  assert.equal(ws.db.account('a').model, undefined)
  assert.equal(ws.db.account('a').credentialSource, '/bound')
  assert.equal(ws.db.get<{n: number}>('SELECT count(*) AS n FROM tasks')!.n, 1)
  assert.equal(ws.db.get<{tool: string}>('SELECT tool FROM tasks')!.tool, '/verified')
  const next = await read()
  assert.ok(next.version.revision > view.version.revision)
  assert.equal(next.page!.messages.at(-1)!.text, '完成')
  assert.deepEqual(invoked.filter(x => x[0] === 'run'), [['run','/verified']])
  assert.ok(invoked.some(x => x[0] === 'catalog') && invoked.some(x => x[0] === 'subscription'))
  assert.ok(invoked.every(x => x[1] === '/verified'))
})

test('a restored channel connects exactly once after startup and retains its live session across reads', async t => {
  const calls: import('../desktop/channels/types.mts').ChannelContext[] = []
  const { ws, pending, read } = await boot(t, true, {
    async wechat(ctx) {
      calls.push(ctx)
      ctx.ready('fixture-account')
      await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
    },
  })
  await read()
  assert.equal(calls.length, 0)
  assert.equal(ws.channels.sessions.size, 0)
  pending.resolve('/verified')
  await ws.startup
  const session = ws.channels.sessions.get('wechat')
  assert.equal(session?.status, 'connected')
  await read()
  await tick()
  assert.equal(ws.channels.sessions.get('wechat'), session)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.signal.aborted, false)
  await ws.close()
  assert.equal(calls[0]!.signal.aborted, true)
})

test('a late discovery cannot replace a changed account or touch a new binding', async t => {
  const { ws, pending } = await boot(t)
  assert.ok(ws.startup)
  ws.db.run("UPDATE accounts SET info=json_set(info,'$.bin','/new-user') WHERE id='a'")
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('second','codex','second',?)",
    JSON.stringify({ status: 'ready', bin: '/second' }))
  pending.resolve('/obsolete')
  await ws.startup
  assert.equal(ws.db.account('a').bin, '/new-user')
  assert.equal(ws.db.account('a').model, 'old')
  assert.equal(ws.db.account('second').bin, '/second')
})

test('without stored Codex accounts startup needs no discovery and services are available immediately', async t => {
  const { ws, probes } = await boot(t, false)
  assert.equal(ws.startup, undefined)
  assert.deepEqual(probes, [])
  assert.ok(ws.botProfiles.maintenance.timer)
})

test('closing during discovery cancels a queued send and ignores any result after database close', {timeout: 3000}, async t => {
  const { ws, probes, pending, invoked } = await boot(t)
  const stopped = assert.rejects(ws.handle('send', post), /关闭/)
  const catalog = ws.accountOperation(ws.warmModelCatalogs())
  await ws.close()
  await Promise.all([catalog, stopped])
  assert.equal(probes[0]!.aborted, true)
  pending.resolve('/stale')
  await tick()
  assert.deepEqual(invoked, [])
  assert.equal(ws.botProfiles.maintenance.timer, undefined)
})

test('a failed startup cannot release background jobs or run a command with the prior executable', async t => {
  const { ws, pending, invoked, read } = await boot(t)
  assert.ok(ws.startup)
  const stopped = assert.rejects(ws.handle('send', post), /discovery failed/)
  pending.reject(new Error('discovery failed'))
  await stopped
  assert.deepEqual(invoked, [])
  assert.equal(ws.db.get<{n: number}>('SELECT count(*) AS n FROM tasks')!.n, 0)
  assert.equal((await read()).page!.messages.at(-1)!.text, '旧消息')
  assert.equal(ws.composioEvents.upkeep, undefined)
})

test('an unchanged executable or an absent replacement keeps the stored account preferences', async t => {
  for (const bin of [null, '/old']) {
    const { ws, probes, pending } = await boot(t)
    assert.equal(probes.length, 1)
    pending.resolve(bin)
    await ws.startup
    assert.equal(ws.db.account('a').bin, '/old')
    assert.equal(ws.db.account('a').model, 'old')
    await ws.close()
  }
})

test('an aborted native lookup stops before falling through to a different executable', async () => {
  const { locate } = await import('../desktop/native.mts')
  const signal = AbortSignal.abort(new Error('stopped'))
  await assert.rejects(locate('codex', undefined, { signal }), /stopped/)
})
