import { partial } from './fixtures/partial.mts'

import assert from 'node:assert/strict'
import test from 'node:test'
import { historyPages } from '../src/history/pages.ts'
import { chatTimeline } from '../src/turnModel.ts'

type Row = { id: string; chatId: string; author: string; text?: string; taskId?: string }
function rows(turns: number): Row[] {
  return Array.from({length: turns},(_,i) => [
    { id:'p'+i, chatId:'chat', author:'user', text:'prompt '+i },
    { id:'r'+i, chatId:'chat', author:'bot', text:'reply '+i },
  ]).flat()
}
function index(messages: Row[]) {
  const {positions}=chatTimeline(partial(messages),partial({id:'chat',kind:'direct'}),[],new Set(['internal']))
  return historyPages(partial(messages),positions)
}

test('a short history renders intact, a 5,000 turn conversation starts with seven recent groups', () => {
  for (const turns of [0,1,15,16,19,64,109,120,600,5000]) {
    const book=index(rows(turns))
    const {start,end}=book.range(book.recent)
    assert.equal(end,book.groups.length)
    assert.equal(start,turns<=120?0:book.groups.length-7)
    assert.deepEqual(book.range({}),{start:0,end:book.groups.length})
    if (turns===5000) assert.equal(book.groups[start]!.first,'p4896')
  }
})

test('jumping inside and outside the current page, paging to both ends and pinning use stable message IDs', () => {
  const book=index(rows(5000))
  let window=book.recent
  assert.equal(book.reveal(window,'r4999'),window)
  assert.equal(book.reveal(window,'absent'),window)
  window=book.reveal(window,'p2501')
  assert.equal(book.range(window).end-book.range(window).start,7)
  assert.equal(book.reveal(window,'p2501'),window)
  assert.equal(book.reveal(window,'r2501'),window)
  const first=book.range(window).start
  const left=book.extend(window,-1)
  const right=book.extend(window,1)
  assert.deepEqual(book.range(left),{start:first-1,end:first+7})
  assert.deepEqual(book.range(right),{start:first,end:first+8})
  for(const delta of [-1,1] as const){
    const old=window
    for(let i=0;i<book.groups.length;i++)window=book.extend(window,delta)
    assert.equal(book.extend(window,delta),window)
    assert.equal(book.reveal(window,'r2501'),window)
    assert.notDeepEqual(book.range(window),book.range(old))
  }
  assert.deepEqual(book.range(window),book.range({}))
  const pinned=book.reveal(book.recent,'p0',true)
  assert.deepEqual(book.range(pinned),book.range({}))
})

test('late replies, insertions and deleted anchors cannot hide the browsed target or leave an empty range', () => {
  const history=rows(600), book=index(history)
  const browse=book.reveal(book.recent,'r30')
  const earlier=rows(1).map(r=>({...r,id:'x'+r.id}))
  const changed=index([...earlier,...rows(620)])
  assert.equal(changed.reveal(browse,'r30'),browse)
  assert.equal(changed.reveal(book.recent,'r619'),book.recent)
  const replaced=index(rows(10))
  assert.deepEqual(replaced.range(book.recent),{start:0,end:1})
  assert.deepEqual(index([]).range(browse),{start:0,end:0})
})

test('approval, unfinished replies and pending questions stay mounted outside a jump range', () => {
  const messages = rows(600)
  messages[19]!.taskId = 'reply'
  const tasks = [{id:'reply',messageId:'p9',status:'running'}, {id:'ask',messageId:'p290',status:'approval'}]
  const {positions,liveMessages}=chatTimeline(partial(messages),partial({id:'chat',kind:'direct'}),partial(tasks))
  const book=historyPages(partial(messages),positions,liveMessages)
  const {start,end}=book.range(book.recent)
  const mounted = book.mounted(start,end)
  assert.deepEqual(mounted.filter(group=>group.hidden).map(group=>group.first),['p0','p288'])
  assert.equal(mounted.filter(group=>!group.hidden).length,7)
  assert.ok(book.mounted(0,book.groups.length).every(group=>!group.hidden))
})

test('pages keep normal grouped replies together while capping uninterrupted server output', () => {
  const replies=Array.from({length:190},(_,i)=>({chatId:'chat',author:'bot',id:'long'+i}))
  const history=[...rows(16),{chatId:'chat',author:'bot',id:'extra'},
    {chatId:'chat',author:'user',id:'internal'}, {id:'cross',chatId:'different',author:'user'},
    ...rows(4).map(r=>({...r,id:'next'+r.id})),...replies]
  const {groups}=index(history)
  assert.equal(groups[0]!.end,33)
  assert.equal(groups[1]!.first,'nextp0')
  assert.equal(groups.at(-1)!.end,231)
  for (let i=0;i<groups.length;i++) {
    assert.equal(groups[i]!.start,groups[i-1]?.end??0)
    assert.ok(groups[i]!.end-groups[i]!.start<=64)
  }
})
