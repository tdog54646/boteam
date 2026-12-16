import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, initialView, mockInvoke } from './fixtures/workspace-views.mts'
import { createWorkspaceSync } from '../src/workspace/sync.ts'
import { workspaceFeed } from '../shared/workspace-updates.mts'
import type { Invoke, CommandRequest } from '../shared/ipc.mts'
import type { ViewVersion, ViewResult } from '../shared/contracts/workspace-views.mts'
import type { RendererState } from '../src/model.ts'

type Read = Extract<CommandRequest, ['readViews' | 'snapshot', ...unknown[]]>
function mockRead(read: (...args: Read) => Promise<unknown>) {
  return mockInvoke((...request) => {
    assert.ok(request[0] === 'readViews' || request[0] === 'snapshot')
    return read(...request)
  })
}

test('readers with different interests advance independently and only receive their own reply payloads', async (t) => {
  const { ws, db, window } = await fixture(t)
  db.run("UPDATE tasks SET status='running' WHERE id IN ('t0-1','t0-299','t1-49')")
  const open = (invoke: Invoke, chatId: string, since?: ViewVersion, generation = 1) => invoke('readViews', { chatId, since, generation })
  const a = window(),
    b = window()
  const first = await open(a, 'c0'),
    second = await open(b, 'c1')
  assert.equal((await open(window(), 'c0', first.version)).kind, 'reset')
  const text = (chatId: string, id: string, text: string) => ws.notify({ chatId, id, text, segments: null })
  text('c0', 'r0-299', 'A1')
  ws.notify({ chatId: 'c0', id: 'r0-299', taskId: 't0-299', events: '[{"text":"run"}]' })
  text('c0', 'r0-299', 'A2')
  text('c0', 'r0-1', 'pinned')
  text('c1', 'r1-49', 'other')
  const next = await open(a, 'c0', first.version)
  assert.equal(next.kind, 'delta')
  assert.equal(next.replies.length, 3)
  assert.ok(next.replies.find((r) => r.text === 'pinned'))
  assert.ok(next.replies.find((r) => r.text === 'A2'))
  assert.equal(JSON.stringify(next).includes('other'), false)
  const late = await open(b, 'c1', second.version)
  assert.equal(late.kind, 'delta')
  assert.deepEqual(
    late.replies.map((r) => r.text),
    ['other']
  )
  const unchanged = await open(a, 'c0', next.version)
  assert.equal(unchanged.kind, 'delta')
  assert.deepEqual(unchanged.replies, [])
  assert.equal((await open(a, 'c0', next.version, 2)).kind, 'reset')
  assert.equal((await open(a, 'c1', next.version)).kind, 'reset')
})

test('structural invalidation outside the selected chat replaces summaries only. Scope changes and a journal gap rebuild a bounded view', async (t) => {
  const { db, feed, invoke } = await fixture(t, [300, 60])
  const pull = (since?: ViewVersion) => invoke('readViews', { chatId: 'c0', since })
  const a = await pull()
  db.run("UPDATE tasks SET status='approval' WHERE id='t1-5'")
  feed.changed({ chatIds: ['c1'] })
  const b = await pull(a.version)
  assert.equal(b.kind, 'summary')
  assert.equal(b.activity.tasks[0]!.id, 't1-5')
  assert.equal('page' in b, false)
  assert.equal(JSON.stringify(b).includes('回答'), false)
  feed.changed({ chatIds: ['c0'] })
  const c = await pull(b.version)
  assert.equal(c.kind, 'reset')
  assert.equal(c.reason, 'structure')
  feed.changed()
  const d = await pull(c.version)
  assert.equal(d.kind, 'reset')
  assert.equal(d.reason, 'unknown')
  for (let i = 0; i < 1200; i++) feed.changed({ chatId: 'elsewhere', id: 'e' + i, text: 'new', segments: null })
  const e = await pull(d.version)
  assert.equal(e.kind, 'reset')
  assert.equal(e.reason, 'gap')
  assert.ok(e.page && e.page.messages.length <= 256)
  const f = await pull({ ...e.version, epoch: 'replaced' })
  assert.equal(f.kind, 'reset')
  assert.notEqual(f.version.epoch, 'replaced')
})

test('a scoped journal expires by age or bytes, tolerates long streams and keeps the V1 time fallback', () => {
  let time = 0
  const feed = workspaceFeed(
    () => ({ full: true }),
    undefined,
    () => time
  )
  const change = (text: string) => feed.changed({ id: 'm', chatId: 'chat', text, segments: null })
  change('1')
  time = 6000
  change('2')
  const full = feed.read(1), scoped = feed.scoped(1)
  assert.ok('full' in full && full.full)
  assert.ok(typeof scoped !== 'string')
  assert.equal(scoped.replies[0]!.text, '2')
  time = 600000
  assert.equal(feed.scoped(1), 'gap')
  change('3')
  change('x'.repeat(3000000))
  assert.equal(feed.scoped(3), 'gap')
  const expired = feed.read(3)
  assert.ok('full' in expired && expired.full)
})

test('a rollback publishes no events, versions and changes become visible only after commit', async (t) => {
  const { ws, db, feed } = await fixture(t)
  const begin = feed.revision
  assert.throws(
    () =>
      db.transaction(() => {
        ws.notify()
        ws.notifySection('notifications')
        throw Error('abort')
      }),
    /abort/
  )
  assert.equal(feed.revision, begin)
  db.transaction(() => {
    ws.notifySection('notifications')
    assert.equal(feed.revision, begin)
  })
  assert.equal(feed.revision, begin + 1)
  const committed = feed.scoped(begin)
  assert.ok(typeof committed !== 'string')
  assert.equal(committed.sections[0]!.section, 'notifications')
})

test('a renderer rejects late A → B → A completions and keeps at most one trailing read', async (t) => {
  const { invoke } = await fixture(t)
  const gate = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>()
  const calls: Read[] = [],
    published: RendererState[] = []
  let inFlight = 0,
    peak = 0
  const sync = createWorkspaceSync(
    mockRead(async (...args) => {
      peak = Math.max(peak, ++inFlight)
      calls.push(args)
      const result = await invoke(...args)
      if (calls.length === 1) {
        entered.resolve()
        await gate.promise
      }
      inFlight--
      return result
    }),
    (state) => published.push(state),
    { mode: 'scoped', chatId: 'c0' }
  )
  const first = sync.refresh()
  await entered.promise
  const rest = [sync.select('c1'), sync.select('c0'), sync.refresh(true)]
  gate.resolve()
  await Promise.all([first, ...rest])
  assert.equal(peak, 1)
  assert.deepEqual(
    calls.map(([method, p]) => method === 'readViews' && p.chatId),
    ['c0', 'c0']
  )
  assert.equal(published.length, 1)
  assert.equal(sync.current.view!.version.generation, 2)
  assert.ok(sync.current.messages.every((m) => m.chatId === 'c0'))
})

test('scoped windows retain interactions and merge body, events, summaries and flags without replacing stable history', async (t) => {
  const { ws, db, invoke, feed } = await fixture(t)
  db.run("UPDATE tasks SET status='running' WHERE id IN ('t0-2','t0-299')")
  const calls: string[] = []
  const sync = createWorkspaceSync(
    mockRead((...args) => {
      calls.push(args[0])
      return invoke(...args)
    }),
    () => {},
    { mode: 'scoped', chatId: 'c0', draftChatIds: () => ['c0'] }
  )
  const first = await sync.refresh()
  const receipt = first.view?.receipts[0]
  assert.ok(receipt && 'text' in receipt)
  assert.equal(receipt.text, '提问 0-0')
  assert.equal(first.messages.filter((m) => m.id === 'r0-299').length, 1)
  assert.ok(first.messages.length < 260)
  ws.notify({ id: 'r0-2', chatId: 'c0', text: 'new', segments: null })
  ws.notify({ id: 'r0-299', chatId: 'c0', taskId: 't0-299', events: '[{"text":"progress"}]' })
  const second = await sync.refresh(true)
  assert.equal(second.timeline, first.timeline)
  assert.equal(second.messages.find((m) => m.id === 'r0-2')!.text, 'new')
  assert.equal(second.tasks.find((t) => t.id === 't0-299')!.events[0]!.text, 'progress')
  db.run("INSERT INTO chat_organization(chatId,unread) VALUES('c1',1)")
  ws.notifySection('chatFlags')
  assert.equal((await sync.refresh(true)).chats.find((c) => c.id === 'c1')!.unread, true)
  feed.changed({ chatIds: ['c1'] })
  const third = await sync.refresh(true)
  assert.equal(third.timeline, first.timeline)
  assert.equal(third.messages, second.messages)
  assert.equal(await sync.refresh(true), third)
  assert.deepEqual(new Set(calls), new Set(['readViews']))
})

test('untrusted responses never retire drafts. Lost signals, missing targets and epoch changes recover by reading, never writing', async (t) => {
  const { invoke, window, ws } = await fixture(t)
  let send = invoke,
    fault = '',
    count = 0
  const calls: Read[] = []
  const lastReason = () => {
    const call = calls.at(-1)
    return call?.[0] === 'readViews' ? call[1].reason : undefined
  }
  const sync = createWorkspaceSync(
    mockRead(async (...args) => {
      calls.push(args)
      if (fault === 'offline') throw Error(fault)
      const value = await send(...args)
      assert.ok(value && typeof value === 'object')
      if (fault === 'invalid') return { ...value, directory: undefined, chats: null }
      if (fault === 'mismatch' && args[1]?.since) return { ...value, requestId: 0 }
      if (fault === 'missing' && args[1]?.since)
        return { ...value, replies: [{ id: 'missing', chatId: 'c0', text: 'x', segments: null }] }
      return value
    }),
    () => count++,
    { mode: 'scoped', chatId: 'c0' }
  )
  const first = await sync.refresh()
  for (const type of ['offline', 'invalid']) {
    fault = type
    await assert.rejects(sync.refresh())
    assert.equal(count, 1)
    assert.equal(sync.current, first)
  }
  fault = 'mismatch'
  ws.notify({ id: 'r0-299', chatId: 'c0', text: 'late', segments: null })
  await sync.refresh(true)
  assert.equal(lastReason(), 'merge')
  assert.equal(sync.current.messages.at(-1)!.text, '回答 0-299')
  fault = 'missing'
  ws.notify({ id: 'r0-299', chatId: 'c0', text: 'never shown', segments: null })
  await sync.refresh(true)
  assert.equal(lastReason(), 'merge')
  fault = ''
  send = window()
  assert.equal((await sync.refresh(true)).view!.page!.chatId, 'c0')
  assert.ok(calls.every(([method]) => ['readViews', 'snapshot'].includes(method)))
})

test('projection-only, offline comparison and verified legacy modes work with the same data', async (t) => {
  const { invoke } = await fixture(t)
  for (const mode of ['views', 'compare', 'v1'] as const) {
    const calls: Read[] = []
    const sync = createWorkspaceSync(
      mockRead((...args) => {
        calls.push(args)
        return invoke(...args)
      }),
      () => {},
      { mode, chatId: 'c0' }
    )
    await sync.refresh()
    const state = await sync.refresh(true)
    if (mode === 'v1') {
      assert.equal(state.messages.length, 700)
      assert.ok(calls.every((c) => c[0] === 'snapshot'))
    } else {
      assert.ok(state.messages.length <= 256)
      assert.equal(calls[0]![0], 'readViews')
      assert.equal(
        calls.some((c) => c[0] === 'snapshot'),
        mode === 'compare'
      )
      if (mode === 'views') assert.ok(calls.every((c) => !c[1]?.since))
    }
  }
})

test('a broken observer cannot turn a committed send into a failure or discard other observers', async (t) => {
  const { db } = await fixture(t, [1])
  const observed: string[] = []
  const warn = t.mock.method(console, 'warn', () => {})
  const result = db.transaction(() => {
    db.run("UPDATE chats SET name='done' WHERE id='c0'")
    db.afterCommit(() => {
      throw new Error('private payload')
    })
    db.afterCommit(() => observed.push(db.get<{ name: string }>("SELECT name FROM chats WHERE id='c0'")!.name))
    return 'committed'
  })
  assert.equal(result, 'committed')
  assert.deepEqual(observed, ['done'])
  assert.equal(warn.mock.calls.length, 1)
  assert.ok(!JSON.stringify(warn.mock.calls[0]!.arguments).includes('private payload'))
})

test('broken directories, duplicate rows and mismatched response scopes are rejected atomically', async (t) => {
  const { invoke, ws } = await fixture(t, [4, 1])
  const { applyView } = await import('../src/workspace/viewState.ts')
  const { emptyWorkspace } = await import('../src/workspace/sync.ts')
  const request = { chatId: 'c0', requestId: 1, generation: 1 }
  const result = await initialView(invoke, request)
  assert.ok(result.page)
  for (const bad of [
    { directory: { ...result.directory, permissionModes: null } },
    { directory: { ...result.directory, chatAgentPermissions: undefined } },
    { directory: { ...result.directory, messages: [] } },
    { activity: { ...result.activity, usage: [null] } },
    { activity: { ...result.activity, previews: [{ id: 'x', text: 42 }] } },
    { activity: { ...result.activity, agents: [{ id: 'agent', chatId: 'c1' }] } },
    { page: { ...result.page, messages: [result.page.messages[0], result.page.messages[0]] } },
    { receipts: [{ chatId: 'c1', draftDigest: 'a'.repeat(64) }] },
    { sideChats: [{ parentId: 'c0' }] },
  ])
    assert.equal(applyView(emptyWorkspace, request, { ...result, ...bad } as ViewResult) === null, true, Object.keys(bad).join(','))
  const state = applyView(emptyWorkspace, request, result)
  assert.ok(state?.view)
  ws.notifySection('chatFlags')
  const patchRequest = { ...request, since: result.version }
  const patch = await invoke('readViews', patchRequest)
  assert.equal(patch.kind, 'delta')
  assert.equal(
    applyView(state, { ...patchRequest, chatId: 'c1' }, { ...patch, version: { ...patch.version, chatId: 'c1' } }),
    null
  )
  assert.equal(
    applyView(state, { ...patchRequest, generation: 3 }, { ...patch, version: { ...patch.version, generation: 3 } }),
    null
  )
})

test('selection failures are retryable on another visit. Delayed responses never switch a newer window to V1', async (t) => {
  const { invoke } = await fixture(t, [3, 3])
  let broken = false
  const sync = createWorkspaceSync(
    mockRead(async (...args) => {
      if (broken) throw Error('offline')
      return invoke(...args)
    }),
    () => {},
    { mode: 'scoped', chatId: 'c0' }
  )
  const first = await sync.refresh()
  broken = true
  await assert.rejects(sync.select('c1'), /offline/)
  assert.equal(sync.current, first)
  broken = false
  await sync.select('c1')
  assert.equal(sync.current.view!.version.chatId, 'c1')
  const events: string[] = []
  const blocked = Promise.withResolvers<void>()
  const inFallback = Promise.withResolvers<void>()
  const second = createWorkspaceSync(
    mockRead(async (...[method, p]) => {
      if (method === 'snapshot') {
        inFallback.resolve()
        await blocked.promise
        return { chats: null }
      }
      if (p.chatId === 'c0') return { schema: 0 }
      return invoke(method, p)
    }),
    () => {},
    { mode: 'scoped', chatId: 'c0', report: (reason) => events.push(reason) }
  )
  const old = second.refresh()
  await inFallback.promise
  const current = second.select('c1')
  blocked.resolve()
  await Promise.all([old, current])
  assert.ok(events.includes('stale') && !events.includes('fallback'))
  assert.equal(second.current.view!.version.chatId, 'c1')
})

test('only the side panel that received a change needs to refetch its conversation', async (t) => {
  const { db, invoke, ws } = await fixture(t, [300, 330, 1])
  db.run("INSERT INTO panel_side_chats VALUES('c1','c0','b','a','snapshot')")
  const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0' })
  const initial = await sync.refresh()
  const side = { kind: 'side', chatId: 'c1', parentId: 'c0', botId: 'b', accountId: 'a' } as const
  const { loadPanel } = await import('../src/workspace/queries.ts')
  const tail = await loadPanel(invoke, side, new AbortController().signal, 1)
  assert.equal(tail.kind, 'side')
  assert.ok(tail.next && tail.thread.messages.length <= 256)
  const update = async (chatId: string, id: string) => {
    ws.notify({ id, chatId, text: 'new', segments: null })
    return sync.refresh(true)
  }
  const unrelated = await update('c2', 'r2-0')
  assert.equal(unrelated.view!.sideVersion, initial.view!.sideVersion)
  const sideChange = await update('c1', 'r1-329')
  assert.ok(sideChange.view!.sideVersion > initial.view!.sideVersion)
  assert.equal(sideChange.view!.historyVersion, initial.view!.historyVersion)
  assert.equal(sideChange.messages, unrelated.messages)
})

test('V1 fallback verifies every saved draft even when the receipt batch is too large or corrupt', async (t) => {
  const { invoke } = await fixture(t, [2])
  for (const ids of [Array.from({ length: 4097 }, (_, i) => (i === 4096 ? 'c0' : 'missing' + i)), ['c0', 'bad\0id']]) {
    const calls: string[] = []
    const sync = createWorkspaceSync(
      mockRead((...args) => {
        calls.push(args[0])
        return invoke(...args)
      }),
      () => {},
      { mode: 'scoped', chatId: null, draftChatIds: () => ids }
    )
    const state = await sync.refresh()
    assert.equal(sync.mode, 'v1')
    assert.equal(state.messages[0]!.id, 'c0')
    assert.deepEqual(calls, ['snapshot'])
  }
})

test('a malformed or stale V1 fallback cannot replace a valid projection', async (t) => {
  const { invoke, ws } = await fixture(t, [2])
  ws.notify()
  let fault: object | undefined
  const sync = createWorkspaceSync(
    mockRead(async (...args) => {
      if (!fault) return invoke(...args)
      if (args[0] === 'readViews') return null
      return { ...(await invoke(...args)), ...fault }
    }),
    () => {},
    { mode: 'scoped', chatId: 'c0' }
  )
  const current = await sync.refresh()
  for (const value of [
    { revision: 0 },
    { view: current.view },
    { messages: [null] },
    { chats: [{ id: null }] },
    { quotas: null },
    { tasks: [{}, {}] },
  ]) {
    fault = value
    await assert.rejects(sync.refresh())
    assert.equal(sync.mode, 'scoped')
    assert.equal(sync.current, current)
  }
})

test('compare mode checks the whole visible projection, saved receipts and summary at a matching revision', async (t) => {
  const { invoke, db } = await fixture(t)
  db.run("UPDATE tasks SET status='running' WHERE id='t0-2'")
  db.run("UPDATE tasks SET status='approval' WHERE id='t1-2'")
  db.run("UPDATE tasks SET totalTokens=440,createdAt=? WHERE id='t1-3'", new Date().toISOString())
  for (const fault of ['none', 'project', 'receipt', 'preview', 'task', 'usage', 'pin', 'tail', 'interleaved']) {
    const events: string[] = []
    const sync = createWorkspaceSync(
      mockRead(async (...[method, p]) => {
        if (method === 'snapshot') {
          const value = await invoke(method, p)
          return fault === 'interleaved' ? { ...value, revision: value.revision + 1 } : value
        }
        const value = await initialView(invoke, p)
        if (fault === 'project' || fault === 'interleaved') value.directory.onboarded = !value.directory.onboarded
        if (fault === 'receipt') value.receipts = []
        if (fault === 'preview') value.activity.previews = [{ id: 'x', text: 'hidden', chatId: 'c1', botId: 'b' }]
        if (fault === 'task') value.activity.tasks = value.activity.tasks.filter((t) => t.chatId === 'c0')
        if (fault === 'usage') value.activity.usage = []
        if (fault === 'pin') value.activity.live = { messages: [], tasks: [] }
        if (fault === 'tail') value.page!.messages.pop()
        return value
      }),
      () => {},
      { mode: 'compare', chatId: 'c0', draftChatIds: () => ['c0'], report: (r) => events.push(r) }
    )
    const state = await sync.refresh()
    if (fault === 'none' || fault === 'interleaved') {
      assert.equal(sync.mode, 'compare', fault)
      assert.deepEqual(events, [])
    } else {
      assert.equal(sync.mode, 'v1', fault)
      assert.equal(state.messages.length, 700)
      assert.ok(events.includes('mismatch') || events.includes('merge'), fault)
    }
  }
})

test('a real rename in another chat refreshes navigation without reloading the open history', async (t) => {
  const { invoke } = await fixture(t, [400, 2])
  const current = await invoke('readViews', { chatId: 'c0' })
  await invoke('renameChat', { chatId: 'c1', name: 'changed' })
  const next = await invoke('readViews', { chatId: 'c0', since: current.version })
  assert.equal(next.kind, 'summary')
  assert.equal(next.directory.chats.find((c) => c.id === 'c1')!.name, 'changed')
  assert.equal('page' in next, false)
})

test('two scoped windows converge with committed SQLite data despite dropped, duplicate and re-ordered notifications', async (t) => {
  const { db, ws, window } = await fixture(t, [133, 17, 2])
  const { matchesSnapshot } = await import('../src/workspace/compare.ts')
  db.run("INSERT INTO bot_profiles(botId,homeChatId,patrolSince,tidySince) VALUES('b','c0',0,0)")
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  for (const id of ['t0-1', 't0-132', 't1-16']) db.run("UPDATE tasks SET status='running' WHERE id=?", id)
  const windows = ['c0', 'c1'].map((chatId) => {
    const invoke = window(),
      events: string[] = []
    const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId, report: (e) => events.push(e) })
    return { invoke, sync, events }
  })
  let seed = 31037
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % n
  }
  async function check({ sync, invoke, events }: typeof windows[number], step: number) {
    const state = await sync.refresh(true)
    const snapshot = await invoke('snapshot')
    assert.equal(state.revision, snapshot.revision)
    assert.equal(matchesSnapshot(state, snapshot), true, 'diverged at step ' + step)
    assert.equal(await sync.refresh(true), state, 'a duplicate signal must not republish')
    assert.deepEqual(events, [])
  }
  for (const win of windows) await check(win, -1)
  for (let i = 0; i < 180; i++) {
    const suffix = ['0-132', '0-1', '1-16'][random(3)]!
    const chatId = 'c' + suffix[0]
    const id = 'r' + suffix
    const taskId = 't' + suffix
    const win = windows[random(2)]!
    switch (random(7)) {
      case 0: {
        const events = JSON.stringify([{ kind: 'command', text: 'build ' + i }])
        db.run('UPDATE tasks SET events=? WHERE id=?', events, taskId)
        ws.notify({ chatId, id, taskId, events })
        break
      }
      case 1:
        db.run(
          'INSERT INTO chat_organization(chatId,pinned) VALUES(?,1) ON CONFLICT(chatId) DO UPDATE SET pinned=1-pinned',
          chatId
        )
        ws.notifySection('chatFlags')
        break
      case 2:
        db.run('UPDATE chats SET name=? WHERE id=?', 'renamed ' + i, chatId)
        ws.notifyChats([chatId])
        break
      case 3:
        await win.sync.select(random(3) ? chatId : null)
        break
      case 4:
        ws.notify()
        break
      default: {
        const text = '正文 ' + i
        db.run('UPDATE messages SET text=? WHERE id=?', text, id)
        ws.notify({ chatId, id, text, segments: null })
      }
    }
    if (!random(4)) await check(win, i)
  }
  for (const win of windows) await check(win, 180)
})

test('an incomplete live interaction or a malformed invalidation cannot be published as a successful refresh', async (t) => {
  const { invoke, db, ws } = await fixture(t)
  const { applyView } = await import('../src/workspace/viewState.ts')
  const { emptyWorkspace } = await import('../src/workspace/sync.ts')
  db.run("UPDATE tasks SET status='approval' WHERE id='t0-12'")
  const request = { chatId: 'c0', generation: 1, requestId: 1 }
  const initial = await initialView(invoke, request)
  assert.ok(initial.page)
  const state = applyView(emptyWorkspace, request, initial)
  assert.ok(state?.view)
  assert.equal(state.view.activity.tasks[0]!.id, 't0-12')
  for (const patch of [
    { activity: { ...initial.activity, live: { messages: [], tasks: [] } } },
    { activity: { ...initial.activity, tasks: [] } },
    {
      activity: {
        ...initial.activity,
        live: { ...initial.activity.live, tasks: initial.activity.live.tasks.map((t) => ({ ...t, status: 'done' })) },
      },
    },
    { page: { ...initial.page, messages: initial.page.messages.map((m) => ({ ...m, recipients: null })) } },
    { page: { ...initial.page, tasks: initial.page.tasks.map((t) => ({ ...t, messageId: null })) } },
  ])
    assert.equal(applyView(emptyWorkspace, request, { ...initial, ...patch } as ViewResult) === null, true)
  const update = { ...request, since: initial.version, requestId: 2 }
  ws.notifySection('notifications')
  const delta = await invoke('readViews', update)
  for (const patch of [{ invalidateHistory: 'yes' }, { invalidateSide: 1 }])
    assert.equal(applyView(state, update, { ...delta, ...patch } as ViewResult) === null, true)
  const valid = applyView(state, update, delta)
  assert.ok(valid)
  ws.notifyChats(['c1'])
  const next = { ...update, since: delta.version, requestId: 3 }
  const summary = await invoke('readViews', next)
  assert.equal(summary.kind, 'summary')
  for (const patch of [{ agents: [] }, { tasks: [] }, { live: { messages: [], tasks: [] } }])
    assert.equal(applyView(valid, next, { ...summary, activity: { ...summary.activity, ...patch } } as ViewResult) === null, true)
})

test('two windows drop revoked side threads and deleted history even after missing the changes', async (t) => {
  const { db, ws, window } = await fixture(t, [230, 16, 5])
  db.run("INSERT INTO panel_side_chats VALUES('c2','c0','b','a','snapshot')")
  const side = { kind: 'side', parentId: 'c0', botId: 'b', accountId: 'a', chatId: 'c2' } as const
  const readers = [window(), window()].map((invoke) => {
    const reports: string[] = []
    const sync = createWorkspaceSync(invoke, () => {}, { mode: 'scoped', chatId: 'c0', report: (e) => reports.push(e) })
    return { invoke, sync, reports }
  })
  const [first, delayed] = readers
  assert.ok(first && delayed)
  for (const { invoke, sync } of readers) {
    assert.equal((await sync.refresh()).sideChats[0]!.chatId, 'c2')
    assert.equal((await invoke('readPanel', side)).thread.messages.length, 10)
  }
  const cursor = delayed.sync.current.view?.page?.before
  assert.ok(cursor)
  db.transaction(() => {
    db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('x','codex','changed','{}')")
    db.run("UPDATE bots SET accountId='x' WHERE id='b'")
    ws.notify()
  })
  for (const { invoke } of readers) await assert.rejects(invoke('readPanel', side))
  assert.deepEqual((await first.sync.refresh(true)).sideChats, [])
  assert.equal(delayed.sync.current.sideChats.length, 1)
  await first.invoke('deleteChat', { chatId: 'c0' })
  for (const { sync, invoke, reports } of readers) {
    const state = await sync.check('resume')
    assert.deepEqual(state.sideChats, [])
    assert.deepEqual(state.messages, [])
    assert.deepEqual(state.tasks, [])
    assert.equal(state.view!.page, null)
    assert.deepEqual(
      state.chats.map((c) => c.id),
      ['c1']
    )
    assert.notEqual((await invoke('readHistory', { chatId: 'c0', anchor: { kind: 'before', cursor } })).kind, 'page')
    assert.equal((await sync.select('c1')).messages.length, 32)
    assert.deepEqual(reports, [])
  }
})
