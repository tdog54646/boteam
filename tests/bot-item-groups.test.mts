import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { changeItemSelection, defaultFolds, groupOrder, isClosed, itemGroups, visibleGroupRows } from '../src/botItemGroups.ts'

test('closed and snoozed override stale; snoozed return soonest and unseen activity goes first', () => {
  const items = [
    {id:'closed',status:'done',stale:true,snoozedUntil:200,updatedAt:1},
    {id:'later',status:'needs_you',stale:true,snoozedUntil:300,updatedAt:2},
    {id:'earlier',status:'working',snoozedUntil:200,updatedAt:3},
    {id:'stale',status:'needs_you',stale:true,updatedAt:4},
    {id:'woken',status:'planned',snoozedUntil:90,updatedAt:5},
    {id:'owner',status:'planned',updatedAt:80,activity:[{actor:'user',createdAt:80}]},
    {id:'bot',status:'planned',updatedAt:50,activity:[{actor:'bot',createdAt:50}]},
  ] as const
  const groups = itemGroups(partial(items),100,40)
  for (const [key,ids] of Object.entries({closed:['closed'],snoozed:['earlier','later'],stale:['stale'],planned:['bot','woken','owner']}))
    assert.deepEqual(groups.get(key)!.map(item=>item.id),ids)
  assert.deepEqual(Object.keys(defaultFolds).sort(), ['closed','planned','snoozed','stale'])
})

test('group preview never hides a single row; range selection follows the displayed order', () => {
  const rows = Array.from({length:8}, (_,index)=>({id:String(index+1)}))
  assert.equal(visibleGroupRows(partial(rows),false).length,5)
  assert.equal(visibleGroupRows(partial(rows.slice(0,6)),false).length,6)
  assert.equal(visibleGroupRows(partial(rows),true).length,8)
  const range = changeItemSelection(new Set(['7']),partial(rows),'2','4',true,true)
  assert.deepEqual([...range].sort(),['2','3','4','7'])
  assert.deepEqual([...changeItemSelection(range,partial(rows),'3','2',true,false)].sort(),['4','7'])
  assert.deepEqual([...changeItemSelection(new Set(),partial(rows),'4','missing',true,true)],['4'])
})

test('missing handoff receipts and stale approvals are visible without reopening a closed item',()=>{
  const groups=itemGroups(partial([
    {id:'accepted',status:'done',delivery:{localComplete:true,complete:true,goalComplete:true},updatedAt:5},
    {id:'awaiting-lead',status:'done',delivery:{localComplete:true,complete:false,goalComplete:false},updatedAt:4},
    {id:'revoked',status:'done',delivery:{needsReview:true},updatedAt:3},
    {id:'missing',status:'done',delivery:{reportDue:true},updatedAt:2},
    {id:'canceled',status:'canceled',updatedAt:1},
  ]),100)
  const pending=groups.get('followup')
  assert.deepEqual(pending?.map(i=>i.id),['revoked','missing'])
  assert.ok(pending?.every(isClosed))
  assert.ok(!defaultFolds.followup)
  assert.ok(groupOrder.indexOf('followup')>groupOrder.indexOf('needs_you'))
  assert.ok(groupOrder.indexOf('followup')<groupOrder.indexOf('working'))
  assert.deepEqual(groups.get('closed')?.map(i=>i.id),['accepted','awaiting-lead','canceled'])
})
