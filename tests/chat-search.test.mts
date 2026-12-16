import { partial } from './fixtures/partial.mts'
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
  const search = chatSearch(partial(chats), partial(projects), new Set(['skip']))
  assert.deepEqual(search('  match ', partial(messages)).map(c => c.id), ['p', 'm', 't'])
  assert.deepEqual(search('notes', partial(messages)), [chats[0]])
  assert.deepEqual(search('   ', partial(messages)), chats.filter(c => !c.archived))
  assert.deepEqual(search('internal', partial(messages)), [])
  assert.deepEqual(search('latest', partial(messages.slice(0,2))), [])
})

test('search skips older matches and reads a replaced streaming row on the next query', () => {
  const search = chatSearch(partial([chats[3]!]), [], new Set())
  const history = [{ chatId: 'm', get text(): string { return assert.fail('read past the most recent match') } }, messages[2]!]
  assert.deepEqual(search('latest', partial(history)), [chats[3]])
  history[1] = { ...history[1]!, text: 'updated' }
  assert.deepEqual(search('updated', partial(history)), [chats[3]])
  assert.deepEqual(search('latest', partial(history.slice(1))), [])
})

test('a content-only match identifies the latest visible message, even across Markdown spans', () => {
  const search = chatSearch(partial(chats), partial(projects), new Set(['skip']))
  const hits = new Map<string, string>()
  const stream = [
    ...messages, { id: 'known', chatId:'m', author:'bot', text:'**检查结果** 23\n\n- 完成 `build`' },
    { id:'skip', chatId:'m', text:'检查结果 23' },
    { id:'user', chatId:'silent', author:'user', text:'**检查结果** 23' },
  ]
  assert.deepEqual(search('检查结果 23', partial(stream), hits).map(c=>c.id), ['m'])
  assert.equal(hits.get('m'), 'known')
  assert.deepEqual(search('完成 build',partial(stream),hits).map(c=>c.id), ['m'])
  assert.deepEqual(search('match',partial(stream),hits).map(c=>c.id), ['p','m','t'])
  assert.deepEqual([...hits], [['m','latest']])
  assert.ok(search('', partial(stream), hits).length)
  assert.equal(hits.size,0)
})

test('search within one chat uses filtered positions, case folding, links and live replacements', async () => {
  const { messageMatches } = await import('../src/chatSearch.ts')
  const match = messageMatches()
  const rows = [
    {text:'internal',chatId:'a'},
    {text:'**Go** to [BoTeam](https://example.test)',author:'bot',chatId:'a'},
    {text:'another chat',chatId:'b'},
    {text:'go to BoTeam',author:'user',chatId:'a'},
  ]
  const find = (term: string) => [1,3].filter(i=>match(partial(rows[i]!),term))
  assert.deepEqual(find('go to boteam'),[1,3])
  assert.deepEqual(find('https://example.test'),[1])
  assert.deepEqual(find('internal'),[])
  rows[1]={...rows[1]!,text:'**updated**'}
  assert.deepEqual(find('go to boteam'),[3])
})
