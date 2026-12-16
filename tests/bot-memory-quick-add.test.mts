import test from 'node:test'
import assert from 'node:assert/strict'
import { quickAddMemory } from '../desktop/bot-turn-merge.mts'

const add=(text: string,fact: unknown)=>quickAddMemory(text,fact,'2026-12-11')
test('quick add writes one dated fact before the first list and keeps prose, whitespace and line endings',()=>{
  assert.equal(add('','前端默认派给哈吉米。'),'- 2026-12-11 前端默认派给哈吉米。\n')
  assert.equal(add('# Notes\r\n\r\nIntro\r\n\r\n- Old','  review\n code\t here '),
    '# Notes\r\n\r\nIntro\r\n- 2026-12-11 review code here\r\n\r\n- Old')
  assert.equal(add('# Notes','Old'),'# Notes\n- 2026-12-11 Old')
})

test('existing words are matched without the date, source or extra spacing',()=>{
  for (const prior of ['- 2026-09-15 Use  CI · from: Chat','* Use CI','Use CI','- [自动记忆] Use CI','- [自动记忆] [2026-12-11] Use CI','- 2026-02-01: Use CI']) {
    const text='# Notes\r\n'+prior+'\r\n'
    assert.equal(add(text,'  Use CI '),text)
  }
  assert.equal(add('- Older','new · from: me ·FROM:another'),'- 2026-12-11 new - from: me - FROM:another\n- Older')
  assert.equal(add('- Old','old'),'- 2026-12-11 old\n- Old')
})

test('examples neither consume the new fact nor become its destination',()=>{
  const fenced='# Memory\n```md\n- Existing\n```\n'
  assert.equal(add(fenced,'Existing'),fenced+'- 2026-12-11 Existing\n')
  assert.equal(add('# Memory\n\n~~~\n- Existing','Existing'),'# Memory\n- 2026-12-11 Existing\n\n~~~\n- Existing')
  assert.equal(add('-----BEGIN PRIVATE KEY-----\nbody','Fact'),'- 2026-12-11 Fact\n-----BEGIN PRIVATE KEY-----\nbody')
})

test('a separator, invalid date or NUL cannot produce a saved memory',()=>{
  for (const fact of ['','\n  ','-','–','—',':',null,12,'continuation\0']) assert.throws(()=>add('',fact),/记忆/)
  for (const date of ['2026-02-30','2026-01-02\n- injected',null]) assert.throws(()=>quickAddMemory('','fact',date!),/日期/)
})
