import assert from 'node:assert/strict'
import test from 'node:test'
import { homeItemGroups } from '../src/botItemGroups.ts'
import { partial } from './fixtures/partial.mts'
import { homeRequests, pendingEntries } from '../src/inbox.ts'
import type { BotItem, WorkspaceSnapshot } from '../shared/renderer-models.mts'

test('inbox counts requests once regardless of unread, includes stale questions, review and live pairings only',()=>{
  const directory=partial<WorkspaceSnapshot>({
    projects:[{id:'p',name:'Launch'}],
    chats:[{id:'c',name:'Room',members:['b'],projectId:'p',unread:false},{id:'home',name:'Home'}],
    bots:[{id:'b',name:'QA',homeChatId:'home',items:[
      {id:'i',chatId:'c',title:'Decision',ask:'Choose a branch',status:'needs_you',stale:true,updatedAt:50},
      {id:'w',chatId:'c',title:'Later',status:'needs_you',snoozedUntil:110,updatedAt:40},
      {id:'d',chatId:'c',title:'Review',status:'done',delivery:{needsReview:true},updatedAt:60},
      {id:'ok',chatId:'c',title:'Complete',status:'done',updatedAt:70},
      {id:'report',chatId:'c',title:'Bot owes its manager a report',status:'done',delivery:{reportDue:true,complete:true},updatedAt:75},
      {id:'auto',chatId:'c',title:'Waiting for Bot',status:'waiting',updatedAt:10},
    ]}],
    channels:[{id:'slack',botId:'b',pending:[
      {id:'1',name:'New sender',code:'private',expiresAt:120},
      {id:'2',name:'Old sender',code:'expired',expiresAt:99},
    ]}],
  })
  const request={id:'r',kind:'questions' as const,preview:'Where?',at:30}
  const task={id:'t',botId:'b',chatId:'c',status:'approval',request}
  const entries=pendingEntries(directory,[task,task,{...task,status:'running'},{...task,id:'gone',request:undefined}],100)
  assert.deepEqual(entries.map(e=>e.kind).sort(),['access','item','questions','review'])
  assert.equal(entries.find(e=>e.kind==='questions')?.project,'Launch')
  assert.equal(entries.find(e=>e.kind==='item')?.bot,'QA')
  assert.doesNotMatch(JSON.stringify(entries),/private|expired|Old sender/)
  assert.deepEqual(pendingEntries(directory,[],120).map(e=>e.kind).sort(),['item','item','review'])
})

test('a locally accepted item does not request owner review again while another signatory is pending',()=>{
  const review={chatId:'c',updatedAt:30,commitments:[{source:'report' as const,reviewer:'user' as const}]}
  const directory=partial<WorkspaceSnapshot>({projects:[],chats:[{id:'c',name:'Delivery'}],channels:[],
    bots:[{id:'lead',name:'Lead',items:[
      {...review,id:'accepted',title:'Already accepted',status:'done',
        delivery:{closedBy:'user',workComplete:true,complete:false,goalComplete:false,needsReview:false}},
      {...review,id:'open',title:'Ready for review',status:'waiting',
        delivery:{workComplete:true,complete:false}},
      {...review,id:'stale',title:'Evidence changed',status:'done',
        delivery:{workComplete:false,complete:false,needsReview:true}},
    ]}]})
  assert.deepEqual(pendingEntries(directory,[],100).map(e=>[e.key,e.kind]),[
    ['item:open','review'],['item:stale','review'],
  ])
})

test('legacy snapshots and projected views produce the same pending entries',()=>{
  const directory=partial<WorkspaceSnapshot>({projects:[],chats:[{id:'c',name:'Conversation'}],bots:[],channels:[]})
  const task={id:'t',botId:'b',chatId:'c',status:'approval'}
  const legacy={...task,approval:{id:'r',title:'Approve?',detail:'private',requestedAt:40}}
  const projected={...task,request:{id:'r',kind:'approval' as const,preview:'Approve?',at:40}}
  assert.deepEqual(pendingEntries(directory,[legacy],50),pendingEntries(directory,[projected],50))
  assert.equal(pendingEntries(directory,[legacy],50).length,1)
  assert.equal(pendingEntries(directory,[{...legacy,status:'done'}],50).length,0)
})

test('an attachment decision previews only the recipient and never the assignment, item or file list',()=>{
  const directory=partial<WorkspaceSnapshot>({projects:[],chats:[{id:'c',name:'Room'}],bots:[],channels:[]})
  const approval={id:'r',kind:'dispatchFiles' as const,recipientId:'qa',recipientName:'Quality',
    detail:'private assignment',item:'private item',files:[{id:'a',name:'private file',size:1024}]}
  const entries=pendingEntries(directory,[{id:'t',botId:'b',chatId:'c',status:'approval',approval}],5)
  assert.equal(entries[0]?.title,'Quality')
  assert.doesNotMatch(JSON.stringify(entries),/private/)
})

const homeDirectory=partial<WorkspaceSnapshot>({
  projects:[],bots:[{id:'a',name:'Atlas'},{id:'b',name:'Robin'}],
  chats:[{id:'room',name:'Group'},{id:'private',name:'Main'},{id:'other',name:'Other group'}],
  channels:[{id:'wechat',botId:'a',pending:[{id:'pair',name:'Jane',expiresAt:500}]}],
})
function prompt(id:string,chatId:string,botId:string,kind:'questions'|'approval'|'dispatchFiles'='questions') {
  return {id,chatId,botId,status:'approval',request:{id,kind,at:1,preview:id}}
}

test('home prompts identify their own main chat even when an unrelated conversation uses the same title',()=>{
  const directory=partial<WorkspaceSnapshot>({...homeDirectory,channels:[],
    chats:[{id:'room',name:'Atlas'},{id:'private',name:'Atlas',homeBotId:'a'}]})
  const entries=pendingEntries(directory,[prompt('own','private','a'),prompt('guest','private','b'),prompt('same','room','a')],100)
  assert.deepEqual(entries.filter(row=>row.home).map(row=>row.key),['request:own'])
})

test('a busy chat keeps independent prompts in its group items, including when there are no saved items',()=>{
  const tasks=[prompt('b','room','b'),prompt('a','room','a','approval'),{...prompt('c','room','c'),status:'running'}]
  for (const order of [tasks,tasks.toReversed()]) {
    const all=pendingEntries(homeDirectory,order,100)
    assert.deepEqual(homeRequests(all,{groupId:'room',members:['a','b','c']}).map(e=>e.kind),['approval','questions'])
    assert.deepEqual(homeRequests(all,{groupId:'room',members:['b']}).map(e=>e.kind),['questions'])
  }
})

test('one request appears once on Bot home even for a repeated side prompt, and never on an unrelated group',()=>{
  const side={...prompt('side','private','a'),side:true as const}
  const all=pendingEntries(homeDirectory,[side,{...side,id:'duplicate'},prompt('other','other','a','dispatchFiles'),
    prompt('someone','room','b')],100)
  assert.deepEqual(homeRequests(all,{botId:'a'}).map(e=>e.kind),['dispatchFiles','questions','access'])
  assert.deepEqual(homeRequests(all,{botId:'b'}).map(e=>e.key),['request:someone'])
  assert.deepEqual(homeRequests(all,{groupId:'room',members:['a','b']}).map(e=>e.key),['request:someone'])
  assert.deepEqual(homeRequests(all,{groupId:'room',members:['a']}).map(e=>e.key),[])
})

test('the home list merges approvals before questions, then items exactly once and never mixes in recent results',()=>{
  const dir=partial<WorkspaceSnapshot>({...homeDirectory,bots:[{id:'a',items:[{id:'i',title:'Pick a date',status:'needs_you',chatId:'room',updatedAt:10}]}]})
  const all=pendingEntries(dir,[prompt('a-first','room','a'),prompt('z-last','room','a','approval')],100)
  assert.equal(all.filter(e=>e.kind==='item').length,1)
  const recent={...all[0]!,kind:'done' as const}
  assert.deepEqual(homeRequests([...all,recent],{botId:'a'}).map(e=>e.kind),['approval','questions','access'])
})

test('Bot home shows each request for review once and keeps automatic follow-ups and snoozed items separate',()=>{
  const items=partial<BotItem[]>([
    {id:'recheck',status:'done',delivery:{needsReview:true},updatedAt:20},
    {id:'report',status:'done',delivery:{reportDue:true},updatedAt:30},
    {id:'awaiting',status:'waiting',delivery:{workComplete:true,complete:false},commitments:[{reviewer:'user'}],updatedAt:40},
    {id:'later',status:'needs_you',snoozedUntil:200,updatedAt:50},
    {id:'old',status:'needs_you',stale:true,updatedAt:10},
  ])
  const groups=homeItemGroups(items,100,0,false)
  assert.deepEqual(groups.get('needs_you')?.map(i=>i.id),['awaiting','recheck','old'])
  assert.deepEqual(groups.get('followup')?.map(i=>i.id),['report'])
  assert.deepEqual(groups.get('snoozed')?.map(i=>i.id),['later'])
  assert.equal([...groups.values()].flat().length,5)
  assert.deepEqual([...homeItemGroups(items,100,0,true).keys()],['needs_you'])
})
