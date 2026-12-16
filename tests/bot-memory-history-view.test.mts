import type { MemoryHistoryRow } from '../src/model.ts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { memoryHistoryItem, groupMemoryHistory, memoryDateLabel } from '../src/bot-memory-history-view.mts'

const t = (zh: string) => zh
const item = (source: MemoryHistoryRow['source'], added: string[]=[], removed: string[]=[], extra: Partial<MemoryHistoryRow>={}) =>
  memoryHistoryItem(partial({source,change:{added,removed},...extra}), t)

test('memory history distinguishes owner edits, private chats, maintenance, removal and undo', () => {
  assert.equal(item('manual',['11']).title,'已添加：11')
  assert.equal(item('manual',['11']).by,'你，在设置中')
  assert.equal(item('manual',['更新'],['原文']).kind,'edit')
  assert.equal(item('turn',[],['已过期']).title,'已忘记：已过期')
  assert.match(item('turn',['事实'],[],{chatTitle:'每周安排'}).by,/每周安排/)
  assert.equal(item('tidy',['A'],['B','C']).title,'整理了 3 行')
  assert.equal(item('undo',[],['A']).kind,'undo')
  assert.equal(item('turn',['A','B']).title,'添加了 2 行')
  assert.match(item('manual',[],[],{undoable:false}).by,/无法撤销/)
})

test('legacy history shows stored evidence and avoids counting an edit twice as a new fact',()=>{
  const older=memoryHistoryItem(partial({source:'turn',automatic:['A'],removed:['B']}), t)
  assert.equal(older.kind,'edit')
  assert.deepEqual(older.removed,['B'])
  assert.deepEqual(older.added,['A'])
  assert.equal(memoryHistoryItem(partial({source:'tidy',merged:1}),t).title,'整理了 1 行')
})

test('grouping uses local dates across years and date-only metadata never shifts timezone',()=>{
  const at = (d: number,h: number) => new Date(2026,0,d,h).getTime()
  const groups=groupMemoryHistory([at(1,23),at(1,3),at(0,8),at(-4,4)].map(at=>partial<MemoryHistoryRow>({at})),t,new Date(at(1,23)))
  assert.deepEqual(groups.map(g=>g.label),['今天','昨天','12月27日'])
  assert.equal(groups[0]!.rows.length,2)
  assert.equal(memoryDateLabel('2026-12-11',t),'12月11日')
  assert.equal(Reflect.apply(memoryDateLabel,undefined,[null,t]),'')
})
