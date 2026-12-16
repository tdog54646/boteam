import type { RendererState } from '../src/model.ts'
import type { Invoke } from '../shared/ipc.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceSync, emptyWorkspace } from '../src/workspace/sync.ts'
import { reconcileTrail } from '../src/workspace/navigation.ts'

function fixture() {
  const full = { ...emptyWorkspace, revision: 5, chats: [{ id: 'c', unread: true, pinned: false }],
    messages: [{ id: 'r', chatId: 'c', author: 'bot', text: 'old' }] }
  const calls: unknown[][] = [], responses: unknown[] = [full], changes: { next: RendererState; previous: RendererState; complete: boolean; }[] = []
  const sync = createWorkspaceSync((async (...request: unknown[]) => {
    calls.push(request)
    assert.equal(request[0], 'snapshot')
    return responses.shift()
  }) as Invoke, (next, previous, complete) => changes.push({ next, previous, complete }))
  return { full, calls, responses, changes, sync }
}

test('a direct unversioned workspace remains readable without opting into a partial feed', async () => {
  const { full, calls, responses, sync } = fixture()
  const legacy: Partial<typeof full> = {...full}
  delete legacy.revision
  delete legacy.agentVersions
  delete legacy.agentUpdates
  responses.splice(0, 1, legacy, legacy)
  const first = await sync.refresh()
  assert.equal(first.revision, -1)
  assert.deepEqual(first.agentUpdates, {})
  assert.equal((await sync.refresh(true)).messages, full.messages)
  assert.deepEqual(calls, [['snapshot'], ['snapshot']])
})

test('only authoritative refreshes rebuild history, duplicate notices publish nothing', async () => {
  const { calls, responses, changes, sync } = fixture()
  const first = await sync.refresh()
  responses.push({ since: 5, revision: 5, replies: [] })
  assert.equal(await sync.refresh(true), first)
  assert.equal(changes.length, 1)
  responses.push({ since: 5, revision: 6, replies: [{ id: 'r', chatId: 'c', text: 'new', segments: null }] })
  const streamed = await sync.refresh(true)
  assert.equal(streamed.messages[0]!.text, 'new')
  assert.equal(streamed.delegation, first.delegation)
  responses.push({ since: 6, revision: 7, replies: [], sections: [{ section: 'chatFlags', chats: [], unreadReviews: [] }] })
  const cleared = await sync.refresh(true)
  assert.equal(cleared.chats[0]!.unread, false)
  assert.notEqual(cleared.delegation, first.delegation)
  assert.equal(cleared.timeline, first.timeline)
  assert.equal(cleared.messages, streamed.messages)
  assert.equal(cleared.taskTimeline, first.taskTimeline)
  assert.equal(sync.current, cleared)
  assert.deepEqual(calls.at(-1), ['snapshot', { since: 6, sections: true }])
  assert.deepEqual(changes.map(c => c.complete), [true, false, false])
})

test('the context bridge notification cannot return the workspace promise to preload', async () => {
  const { full, responses, changes, sync } = fixture()
  await sync.refresh()
  responses.push({ ...full, revision: 6 })
  const errors: unknown[] = []
  const changed = sync.listener(error => errors.push(error))
  assert.equal(changed(true), undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(changes.at(-1)!.next.revision, 6)
  assert.deepEqual([...errors], [])
  responses.push(Promise.reject(Error('disconnected')))
  assert.equal(changed(true), undefined)
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(errors[0] instanceof Error)
  assert.equal(errors[0].message, 'disconnected')
})

test('malformed patches and a bad fallback cannot publish an empty workspace', async () => {
  const { full, responses, changes, sync } = fixture()
  await sync.refresh()
  for (const replies of [false, [null], undefined, 1]) {
    responses.push({since: 5, revision: 6, replies}, full)
    assert.equal((await sync.refresh(true)).messages, full.messages)
  }
  responses.push(null, { revision: 6 })
  await assert.rejects(sync.refresh(true))
  assert.equal(sync.current.revision, 5)
  assert.equal(changes.length, 5)
})

test('a stale section and missing reply both retry a full read before publishing', async () => {
  const { full, calls, responses, changes, sync } = fixture()
  await sync.refresh()
  for (const batch of [
    { since: 3, revision: 7, replies: [], sections: [{ section: 'chatFlags', chats: [], unreadReviews: [] }] },
    { since: 7, revision: 8, replies: [{ id: 'stale', chatId: 'c', text: '', segments: null }] },
  ]) {
    responses.push(batch, { ...full, revision: batch.revision })
    const state = await sync.refresh(true)
    assert.equal(state.revision, batch.revision)
    assert.deepEqual(calls.at(-1), ['snapshot'])
    assert.equal(state.chats[0]!.unread, true)
  }
  assert.deepEqual(changes.map(c => c.complete), [true, true, true])
})

test('retired pages preserve the nearest valid back and forward destinations', () => {
  const allowed = new Set(['home', 'channels', 'schedules', 'b', 'c'])
  assert.deepEqual(reconcileTrail(['a', 'b', 'deleted', 'c'], 2, allowed), { pages: ['b', 'c'], index: 0 })
  assert.deepEqual(reconcileTrail(['a', 'b', 'channel-chat:1', 'c'], 2, allowed), { pages: ['b', 'channels', 'c'], index: 1 })
  assert.deepEqual(reconcileTrail(['schedule:1', 'c'], 0, allowed), { pages: ['schedules', 'c'], index: 0 })
  assert.deepEqual(reconcileTrail(['deleted', 'c'], 0, allowed), { pages: ['home', 'c'], index: 0 })
  const pages = ['b', 'c']
  assert.equal(reconcileTrail(pages, 1, allowed).pages, pages)
})
