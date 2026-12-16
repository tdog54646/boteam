import type { DelegationView } from '../src/botDelegationViews.ts'
import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { sidebarBotChats } from '../src/sidebarBotChats.ts'

const chat = (id: string, day: number, unread = false, creationOrder = day) => ({
  id, updatedAt: `2026-12-${String(day).padStart(2, '0')}T00:00:00.000Z`, creationOrder, unread,
})
const work = (childChatId: string) => ({scope: 'direct' as const, childChatId})
const rowIds = (list: ReturnType<typeof sidebarBotChats>) => list.rows.map(row => row.chat ? row.chat.id : row.work.childTaskId)

test('the five most recently active chats keep their slots alongside every unread assignment', () => {
  const chats = [
    chat('old-unread-assignment', 1, true), chat('regular-2', 8), chat('regular-4', 6),
    chat('regular-1', 9), chat('read-assignment', 7), chat('regular-5', 5),
    chat('old-unread-chat', 3, true), chat('new-unread-assignment', 10, true),
  ]
  const assignments = [work('old-unread-assignment'), work('new-unread-assignment'), work('read-assignment')]
  const compact = sidebarBotChats(partial(chats), partial<DelegationView[]>(assignments))
  assert.equal(compact.hasMore, true)
  assert.deepEqual(rowIds(compact), [
    'new-unread-assignment', 'regular-1', 'regular-2', 'read-assignment', 'regular-4',
    'regular-5', 'old-unread-assignment',
  ])
  const afterReading = chats.map(c => c.id === 'old-unread-assignment' ? {...c, unread: false} : c)
  assert.deepEqual(rowIds(sidebarBotChats(partial(afterReading), partial<DelegationView[]>(assignments))), [
    'new-unread-assignment', 'regular-1', 'regular-2', 'read-assignment', 'regular-4', 'regular-5',
  ])
})

test('creation order breaks ties at the five chat boundary for a bot without assignments', () => {
  const chats = [2, 1, 4, 6, 5, 3].map(i => chat(String(i), 1, false, i))
  assert.deepEqual(rowIds(sidebarBotChats(partial(chats))), ['6', '5', '4', '3', '2'])
  assert.deepEqual(chats.map(c => c.id), ['2', '1', '4', '6', '5', '3'])
})

test('group assignments share the quota and keep separate unread state in the same group', () => {
  const group = {id: 'team', unread: true}
  const groupWork = (childTaskId: string, day: number, unread: boolean) => ({
    scope: 'group' as const, childTaskId, targetChat: group, createdAt: chat('', day).updatedAt, unread: Number(unread),
  })
  const chats = [chat('one', 10), chat('two', 9), chat('three', 6), chat('four', 5), chat('five', 4)]
  const assignments = [
    work('one'), work('one'), groupWork('old-read', 1, false), groupWork('old-unread', 2, true),
    groupWork('new-read', 8, false), groupWork('new-unread', 7, true),
    {...groupWork('archived', 12, true), targetChat: {archived: true}},
    {...groupWork('deleted', 13, true), targetChat: undefined},
  ]
  const compact = sidebarBotChats(partial(chats), partial<DelegationView[]>(assignments))
  assert.equal(compact.hasMore, true)
  assert.deepEqual(rowIds(compact), ['one', 'two', 'new-read', 'new-unread', 'three', 'four', 'old-unread'])
  const expanded = sidebarBotChats(partial(chats), partial<DelegationView[]>(assignments), true)
  assert.equal(expanded.hasMore, true)
  assert.deepEqual(rowIds(expanded), ['one', 'two', 'new-read', 'new-unread', 'three', 'four', 'five', 'old-unread', 'old-read'])
  const exact = sidebarBotChats(partial(chats.slice(0, 4)), partial<DelegationView[]>(assignments.filter(row => !('childTaskId' in row) || row.childTaskId !== 'old-read')))
  assert.equal(exact.hasMore, false)
  assert.equal(exact.rows.length, 7)
})
