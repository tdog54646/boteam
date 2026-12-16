import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { groupItemView, type GroupFilter } from '../src/botGroupItems.ts'

test('group items follow current owners across sources, with intersecting owner, chat and needs-you filters', () => {
  const group = {members:['pine','elm']}
  const item = (id: string,botId: string,chatId: string,status: import('../shared/contracts/bot-items.mts').ItemStatus) => ({id,botId,chatId,status})
  const pine = {id:'pine',items:[item('a','pine','home','needs_you'),item('b','pine','group','working')]}
  const elm = {id:'elm',items:[item('c','elm','elsewhere','done')]}
  const unrelated = {id:'other',items:[item('d','other','group','needs_you')]}
  const chats = ['home','group','elsewhere','not-owned'].map(id=>({id}))
  const all = {botIds:[],chatIds:[],needsYou:false}
  const read = (patch: Partial<GroupFilter>) => groupItemView(partial(group),partial([pine,elm,unrelated]),partial(chats),{...all,...patch})
  assert.deepEqual(read({}).items.map(i=>i.id),['a','b','c'])
  assert.deepEqual(read({}).sources.map(c=>c.id),['home','group','elsewhere'])
  assert.deepEqual(read({botIds:['pine'],chatIds:['home','elsewhere'],needsYou:true}).items.map(i=>i.id),['a'])
  assert.deepEqual(read({botIds:['elm'],needsYou:true}).items,[])
  group.members = ['pine']
  assert.deepEqual(read({botIds:['elm'],chatIds:['elsewhere']}).items.map(i=>i.id),['a','b'])
})
