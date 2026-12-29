import type { Bot, Chat } from '../src/model.ts'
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

test('group home starts with this group only, retaining explicit source and member filters for the full list',()=>{
  const group=partial<Chat>({id:'room',members:['a','b']})
  const chats=partial<Chat[]>([{id:'room'},{id:'other'}])
  const bots=partial<Bot[]>([{id:'a',items:[
    {id:'ask',chatId:'room',botId:'a',status:'needs_you'},
    {id:'private',chatId:'other',botId:'a',status:'needs_you'},
    {id:'later',chatId:'room',botId:'a',status:'needs_you',snoozedUntil:200},
  ]},{id:'b',items:[
    {id:'check',chatId:'room',botId:'b',status:'done',delivery:{needsReview:true}},
  ]}])
  const read=(p:Partial<GroupFilter>)=>groupItemView(group,bots,chats,{scope:'group',botIds:[],chatIds:[],needsYou:false,...p},100)
  assert.deepEqual(read({}).items.map(i=>i.id),['ask','later','check'])
  assert.deepEqual(read({needsYou:true}).items.map(i=>i.id),['ask','check'])
  assert.deepEqual(read({botIds:['b']}).requestMembers,['b'])
  const privateOnly=read({scope:'all',chatIds:['other'],needsYou:true})
  assert.deepEqual(privateOnly.items.map(i=>i.id),['private'])
  assert.deepEqual(privateOnly.requestMembers,[])
  assert.deepEqual(read({scope:'all'}).items.map(i=>i.id),['ask','private','later','check'])
})
