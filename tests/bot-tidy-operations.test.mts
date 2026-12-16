import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryReviewInput, applyMemoryOperations, readMemoryContext, appendMemoryCopies } from '../desktop/bot-memory-operations.mts'

function home(t: TestContext) {
  const path=mkdtempSync(join(tmpdir(),'boteam-tidy-ops-'))
  t.after(()=>rmSync(path,{recursive:true,force:true}))
  mkdirSync(join(path,'memory'))
  return path
}

const old='- 2026-01-02 The API route is /draft'
const current='- 2026-03-04 The API route is /release'
const unrelated='- 2026-04-05 The design team works in Paris'
const notes=[old,current,unrelated,'- 手写偏好'].join('\n')+'\n'

test('stale snapshot cannot remove a different line or a newly added protected copy',()=>{
  const {facts}=memoryReviewInput(notes, [], {topics: [], archive: ''}, new Set())!
  const reply=JSON.stringify([{op:'retire',line:facts[0]!.ref,reason:'done'}])
  for (const memory of ['- Owner note\n'+notes,notes+'- The API route is /draft\n',notes.replace('/draft','/review')])
    assert.throws(()=>applyMemoryOperations(memory,facts,reply),/修改|过期/)
})

test('review protects all normalized owner copies, malformed dates, multiline bullets and fenced examples',()=>{
  const lines=[
    '- The API ROUTE is /draft.',old+' · from: Chat','- 2026-02-30 Invalid date',
    '- 2026-01-04 默认用简体中文回复。','- 2026-02-06 统一采用 pnpm。',
    '- 2026-02-04 A note with details','  Its continuation',
    '````js','````js','- 2026-03-04 Code example','````',
    '- 2026-02-02 我的密码是 private','- 2026-02-03 A dependent line',unrelated,
  ]
  const {facts,transcript}=memoryReviewInput(lines.join('\n'), [], {topics: [], archive: ''}, new Set())!
  assert.deepEqual(facts.filter(f=>!f.fixed).map(f=>f.line),[unrelated])
  assert.doesNotMatch(transcript,/Code example|private|A dependent line/)
})

test('one fenced or inline array may include prose and escaped brackets but ambiguous arrays never apply',()=>{
  const {facts}=memoryReviewInput(notes, [], {topics: [], archive: ''}, new Set())!
  const reply=JSON.stringify([{op:'retire',line:' '+facts[0]!.ref+' ',reason:'done',detail:'close ] " ['}])
  for (const text of ['Result\n```text\n'+reply+'\n```\nEnd','Result: '+reply+'\nEnd'])
    assert.deepEqual(applyMemoryOperations(notes,facts,text).copies.archive,[old])
  for (const text of [reply+' []','```json\n'+reply+'\n```\n```\n[]\n```',JSON.stringify({ops:JSON.parse(reply)}),'incomplete ['+reply])
    assert.throws(()=>applyMemoryOperations(notes,facts,text),/无效/)
})

test('operations reject cross-topic corrections, conflicting or repeated refs and mixed selectors independently',()=>{
  const {facts}=memoryReviewInput(notes, [], {topics: [], archive: ''}, new Set())!
  const [a,b,c,d]=facts.map(f=>f.ref)
  const ops=[
    {op:'replace',line:a,by:c},{op:'merge',lines:[a,c],keep:c},
    {op:'demote',range:[a,b],lines:[c],topic:'notes'},
    {op:'merge',lines:[a,' '+a],keep:a},{op:'replace',line:b,by:a},
    {op:'replace',line:a,by:b},{op:'retire',line:b,reason:'done'},
    {op:'retire',line:d,reason:'done'},{op:'retire',line:c,reason:'done'},
    {op:'demote',lines:[c],topic:'../escape'},{op:'demo-private-data',line:c},
    {op:'retire',line:'L99#bad0',reason:'done'},
  ]
  const result=applyMemoryOperations(notes,facts,JSON.stringify(ops))
  assert.deepEqual(result.replaced,[{before:old,after:current}])
  assert.deepEqual(result.copies,{archive:[old]})
  assert.deepEqual(result.skipped.map(item=>item.reason),[
    'unrelated','unrelated','invalid','duplicate','not-newer','used','protected','limit','topic','invalid','missing',
  ])
  assert.deepEqual(result.skipped[0],{index:1,op:'replace',reason:'unrelated'})
  assert.doesNotMatch(JSON.stringify(result.skipped),/private-data|escape|L99/)
  assert.throws(()=>applyMemoryOperations(notes,facts,JSON.stringify(ops.slice(0,2))),error=>
    /无效/.test((error as Error).message) && (error as Error & { skipped: unknown[] }).skipped.length===2)
  assert.equal(applyMemoryOperations(notes,facts,JSON.stringify([ops[7]])).memory,notes)
})

test('merge keeps one original line, prevents an opposite claim being folded into it and protects the survivor',()=>{
  const lines=['- 2026-03-01 缓存服务支持离线读取。','- 2026-03-10 缓存服务不支持离线读取。',
    '- 2026-03-12 离线读取由缓存服务支持。','- 手写行']
  const memory=lines.join('\r\n')
  const {facts}=memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  const [a,b,c]=facts.map(f=>f.ref)
  const result=applyMemoryOperations(memory,facts,JSON.stringify([
    {op:'merge',lines:[a,b],keep:a},{op:'merge',lines:[a,c],keep:c},
    {op:'demote',lines:[c],topic:'cache'},
  ]))
  assert.equal(result.memory,lines.slice(1).join('\r\n'))
  assert.deepEqual(result.mergedFacts,[{kept:lines[2],archived:[lines[0]]}])
  assert.deepEqual(result.skipped.map(item=>item.reason),['unrelated','used'])
})

test('only a real pointer outside of code counts and new pointers stay outside an unclosed fence',()=>{
  const memory=notes+'\n```md\n- [自动记忆] 专题笔记：memory/build.md\n'
  const {facts}=memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  const result=applyMemoryOperations(memory,facts,JSON.stringify([{op:'demote',lines:[facts[0]!.ref],topic:'build'}]))
  assert.match(result.memory.split('```')[0]!,/memory\/build\.md/)
  assert.ok(result.memory.endsWith('```md\n- [自动记忆] 专题笔记：memory/build.md\n'))
})

test('replayed copies preserve custom formatting and restored facts override stale topic and archive context',t=>{
  const path=home(t)
  const topic=join(path,'memory','api.md')
  writeFileSync(topic,'# 自订标题\r\n'+old+'  \r\n')
  const copies={api:[old,current,current],archive:[old,unrelated]}
  appendMemoryCopies(path,copies)
  appendMemoryCopies(path,copies)
  assert.equal(readFileSync(topic,'utf8'),'# 自订标题\r\n'+old+'  \r\n'+current+'\r\n')
  const context=readMemoryContext(path,old+'\n')
  assert.doesNotMatch(JSON.stringify(context),/draft/)
  assert.match(context.archive,/Paris/)
  assert.match(context.topics[0]!.text,/release/)
})

test('unsafe destinations fail preflight before any other copies can be published',t=>{
  const path=home(t)
  const secretFile=join(path,'other.md')
  writeFileSync(secretFile,'owner-private')
  const dir=join(path,'memory')
  symlinkSync(secretFile,join(dir,'alias.md'))
  linkSync(secretFile,join(dir,'shared.md'))
  writeFileSync(join(dir,'binary.md'),Buffer.from([0xff,0x61,0x62]))
  writeFileSync(join(dir,'large.md'),'a'.repeat(128*1024))
  for (const name of ['alias','shared','binary','large','../private']) {
    assert.throws(()=>appendMemoryCopies(path,{archive:[old],[name]:[current]}))
    assert.ok(!existsSync(join(dir,'archive.md')))
  }
  assert.equal(readFileSync(secretFile,'utf8'),'owner-private')
  assert.deepEqual(readMemoryContext(path),{topics:[],archive:''})
})

test('optional notes tolerate a missing memory folder and refuse a symlinked home',t=>{
  const path=home(t)
  rmSync(join(path,'memory'),{recursive:true})
  assert.deepEqual(readMemoryContext(path),{topics:[],archive:''})
  mkdirSync(join(path,'memory'))
  const linked=join(home(t),'alias')
  symlinkSync(path,linked)
  appendMemoryCopies(path,{api:[old]})
  assert.deepEqual(readMemoryContext(linked),{topics:[],archive:''})
  assert.throws(()=>appendMemoryCopies(linked,{api:[current]}))
  assert.doesNotMatch(readFileSync(join(path,'memory','api.md'),'utf8'),/release/)
})

test('project scope or distinct issue numbers prevent a false merge even when other words overlap',()=>{
  const memory=[
    '- 2026-03-03 Fact (Atlas): deployment uses EU servers',
    '- 2026-03-04 Fact (River): deployment uses EU servers',
    '- 2026-03-05 Review 17 finished successfully',
    '- 2026-03-06 Review 18 finished successfully',
    unrelated,
  ].join('\n')
  const {facts}=memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  const [a,b,c,d,e]=facts.map(f=>f.ref)
  const result=applyMemoryOperations(memory,facts,JSON.stringify([
    {op:'replace',line:a,by:b},{op:'merge',lines:[c,d],keep:d},
    {op:'demote',lines:[e],topic:'team'},
  ]))
  assert.deepEqual(result.skipped.map(item=>item.reason),['unrelated','unrelated'])
  assert.deepEqual(result.copies,{team:[unrelated]})
})

test('filing the only mention of a topic still leaves a usable link in the index',()=>{
  const memory='- 2026-03-01 Read memory/build.md for details\n'+notes
  const {facts}=memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  const result=applyMemoryOperations(memory,facts,JSON.stringify([{op:'demote',lines:[facts[0]!.ref],topic:'build'}]))
  assert.match(result.memory,/专题笔记：memory\/build\.md/)
})

test('an archived example in a fence cannot swallow a real copy or supply private context',t=>{
  const path=home(t)
  const topic=join(path,'memory','api.md')
  writeFileSync(topic,'# Notes\n```md\n'+old+'\n'+unrelated+'\n```\n')
  appendMemoryCopies(path,{api:[old]})
  const text=readFileSync(topic,'utf8')
  assert.ok(text.endsWith('```\n'+old+'\n'))
  const context=readMemoryContext(path)
  assert.doesNotMatch(JSON.stringify(context),/Paris/)
  assert.match(context.topics[0]!.text,/draft/)
  writeFileSync(topic,'# Notes\n```md\n')
  assert.throws(()=>appendMemoryCopies(path,{api:[current]}))
  assert.equal(readFileSync(topic,'utf8'),'# Notes\n```md\n')
})

test('a replacement while another topic is being planned cannot absorb private lines',t=>{
  const path=home(t), archive=join(path,'memory','archive.md')
  writeFileSync(archive,'# Old\n')
  const later=[current]
  Object.defineProperty(later,'0',{get(){
    writeFileSync(archive,'# Owner edit\n')
    return current
  }})
  assert.throws(()=>appendMemoryCopies(path,{archive:[old],later}))
  assert.equal(readFileSync(archive,'utf8'),'# Owner edit\n')
  assert.ok(!existsSync(join(path,'memory','later.md')))
})

test('multi-line secrets are never passed through archive context or recognized as index facts',t=>{
  const path=home(t)
  const hidden=['-----BEGIN PRIVATE KEY-----','- 2026-02-10 confidential-note','private-fragment','-----END PRIVATE KEY-----'].join('\n')
  writeFileSync(join(path,'memory','archive.md'),hidden+'\n'+current)
  const context=readMemoryContext(path)
  assert.match(context.archive,/release/)
  assert.doesNotMatch(JSON.stringify(context),/confidential-note|private-fragment/)
  const review=memoryReviewInput(hidden+'\n'+notes, [], {topics: [], archive: ''}, new Set())!
  assert.doesNotMatch(review.transcript,/confidential-note|private-fragment/)
})

test('explicitly forgotten entries are withheld without hiding unrelated retired and filed facts',t=>{
  const path=home(t)
  appendMemoryCopies(path,{api:[old,current],archive:[old,unrelated]})
  const context=readMemoryContext(path,'',new Set(['the api route is /draft']))
  assert.doesNotMatch(JSON.stringify(context),/draft/)
  assert.match(context.archive,/Paris/)
  assert.match(context.topics[0]!.text,/release/)
})

test('unsafe content from a persisted copy batch is rejected before publication',t=>{
  const path=home(t)
  for (const unsafe of ['- 2026-02-03\n- Injected row','- 2026-02-03 我的密码是 PRIVATE','- [自动记忆] Authorization: Bearer short','- 2026-03-03 不要记录这句话']) {
    assert.throws(()=>appendMemoryCopies(path,{api:[old],archive:[unsafe]}))
    assert.ok(!existsSync(join(path,'memory','api.md')))
  }
})

test('merging three versions of one fact is counted as one merge and archives both alternatives',()=>{
  const memory=[
    '- 2026-01-01 Offline reads supported by cache','- 2026-01-02 Cache supports offline reads',
    '- 2026-01-03 Offline reads are supported by cache',...Array.from({length:5},(_,i)=>'- Owner note '+i),
  ].join('\n')
  const {facts}=memoryReviewInput(memory, [], {topics: [], archive: ''}, new Set())!
  const refs=facts.slice(0,3).map(fact=>fact.ref)
  const result=applyMemoryOperations(memory,facts,JSON.stringify([{op:'merge',lines:refs,keep:refs[1]}]))
  assert.equal(result.merged,1)
  assert.deepEqual(result.copies.archive,[facts[0]!.line,facts[2]!.line])
})

test('archival stamps never change a fact’s identity or revive withdrawn text',t=>{
  const path=home(t)
  appendMemoryCopies(path,{archive:[
    '- 2026-01-02 ~~The API route is /draft~~ · replaced 2026-12-11',
    unrelated+' · retired (wrong) 2026-12-11',
    current+' · merged 2026-12-11',
  ]})
  const {archive}=readMemoryContext(path,current,new Set(['the api route is /draft']))
  assert.match(archive,/Paris/)
  assert.doesNotMatch(archive,/draft|release|2026-12-11/)
})
