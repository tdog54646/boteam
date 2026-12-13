import assert from 'node:assert/strict'
import test from 'node:test'
import { chatSearch } from '../src/chatSearch.ts'

const chats = [
  {id: 'p', name: 'Alpha', projectId: 'folder'},
  {id: 'archived', name: 'MATCH', archived: true},
  {id: 'silent', name: 'Other'},
  {id: 'm', name: 'Progress'},
  {id: 't', name: 'MaTCh here'},
]
const projects = [{id: 'folder', name: 'Notes', folders: ['/tmp/mAtCh']}]
const messages = [
  {id: 'skip', chatId: 'silent', text: 'Match internal'},
  {id: 'old', chatId: 'm', text: 'Match earlier'},
  {id: 'latest', chatId: 'm', text: 'match latest'},
]

test('search preserves chat order, ignores archived and internal messages, and matches project titles and folders', () => {
  const search = chatSearch(chats, projects, new Set(['skip']))
  assert.deepEqual(search('  match ', messages).map(c => c.id), ['p', 'm', 't'])
  assert.deepEqual(search('notes', messages), [chats[0]])
  assert.deepEqual(search('   ', messages), chats.filter(c => !c.archived))
  assert.deepEqual(search('internal', messages), [])
  assert.deepEqual(search('latest', messages.slice(0,2)), [])
})

test('search skips older matches and reads a replaced streaming row on the next query', () => {
  const search = chatSearch([chats[3]], [], new Set())
  const history = [{ chatId: 'm', get text() { assert.fail('read past the most recent match') } }, messages[2]]
  assert.deepEqual(search('latest', history), [chats[3]])
  history[1] = { ...history[1], text: 'updated' }
  assert.deepEqual(search('updated', history), [chats[3]])
  assert.deepEqual(search('latest', history.slice(1)), [])
})
