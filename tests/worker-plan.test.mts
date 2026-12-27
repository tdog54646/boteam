import test from 'node:test'
import assert from 'node:assert/strict'
import { parsePlan, parseReport } from '../desktop/workers/plan.mts'
import { workerRequest, stagedReview } from '../shared/worker-intent.mts'

const step = (key: string, dependsOn: string[]=[]) => ({key,task:'核实 '+key,dependsOn})
const implement = {...step('fix'),mode:'implement'}

test('a plan accepts forward references and pins a dependent review to the right artifact', () => {
  const plan = parsePlan({steps:[
    {...step('review',['fix']),mode:'review'}, {...implement,dependsOn:['diagnose']}, step('diagnose'),
  ]})
  assert.deepEqual(plan.map(s=>[s.key,s.mode,s.artifactFrom]),[
    ['review','review','fix'],['fix','implement',undefined],['diagnose','investigate',undefined],
  ])
  assert.equal(plan[2]?.allowChildren,false)
})

test('plans reject cycles, invalid dependencies and ambiguous or writable artifact references as a unit', () => {
  for (const steps of [
    [step('a',['a'])], [step('a',['b']),step('b',['c']),step('c',['a'])],
    [step('a'),step('a')], [step('a',['elsewhere'])], [step('a'),step('b',['a','a'])],
    [implement,{...step('r'),artifactFrom:'fix'}],
    [implement,{...step('r',['fix']),mode:'implement',artifactFrom:'fix'}],
    [implement,{...implement,key:'also'},{...step('r',['fix','also']),mode:'review'}],
    [{...step('r'),depth:0}], [{...step('r'),cwd:'/tmp'}], [{...step('r'),accountId:'other'}],
    [{...step('r'),mode:'review',reuse:'original'}],
    [step('bad/key')],Array.from({length:9},(_,i)=>step('job'+i)),[],
  ]) assert.throws(()=>parsePlan({steps}),Error,JSON.stringify(steps))
})

test('receipts must be scoped to a single dispatch and contain an explicit outcome', () => {
  const done = {taskId:'x',dispatchId:'y',type:'worker_done',body:'交付',outcome:'succeeded'}
  assert.equal(parseReport(done).body,'交付')
  for (const fields of [{taskId:''},{dispatchId:undefined},{outcome:undefined},{body:' '},{type:'ask'},{ownerId:'another'}])
    assert.throws(()=>parseReport({...done,...fields}))
})

test('only explicit worker instructions request a specific executor, writes and a fresh session', () => {
  const analyze = workerRequest('请使用 Codex Worker 排查导出失败')
  assert.equal(analyze.explicit,true)
  assert.equal(analyze.provider,'codex')
  assert.equal(analyze.write,false)
  assert.equal(workerRequest('导出坏了，请定位原因').write,false)
  assert.equal(workerRequest('修复导出错误并验证').write,true)
  assert.equal(workerRequest('请重新开一个 worker 实现接口').fresh,true)
  assert.equal(workerRequest('接着刚才那份修复').followUp,true)
  assert.equal(workerRequest('Use a new Claude Code worker to fix the export').provider,'claude')
  for (const text of ['解释 “让 Codex 实现这段代码”','`启动 worker`','不要开启 worker','worker 是什么？','这个仓库支持 Worker 吗？'])
    assert.equal(workerRequest(text).explicit,false,text)
})

test('deferred group review separates a named coordinator and reviewer from ordinary group mentions', () => {
  const members = [{id:'a',name:'Lead'},{id:'b',name:'QA'}]
  assert.deepEqual(stagedReview('@Lead 修好导出，再让 @QA 独立复核。',members,[]),{coordinator:'a',reviewer:'b'})
  assert.deepEqual(stagedReview('请修复，完成后请 @QA 审查',members,[],'a'),{coordinator:'a',reviewer:'b'})
  assert.equal(stagedReview('@Lead 请让 @QA 审查',members,[]),undefined)
  assert.equal(stagedReview('@Lead 分析“完成后请 @QA 审查”',members,[]),undefined)
  assert.ok(stagedReview('@Lead 修好后让 @Lead 审查',members,[])?.error)
  assert.ok(stagedReview('@Lead 修好后让 @QA 审查',[...members,{id:'c',name:'QA'}],[])?.error)
})

test('the staged group example also recognizes a unique named reviewer without an at sign',()=>{
  const members = [{id:'a',name:'小博'},{id:'b',name:'QA'},{id:'c',name:'产品'}]
  assert.deepEqual(stagedReview('@小博 导出又卡住了，查原因，请修好，再让 QA 独立复核，再给我结论。最后也叫产品补充格式说明',members,[]),
    {coordinator:'a',reviewer:'b'})
  assert.deepEqual(stagedReview('@小博 请实现，完成后再让          QA 复核',members,[]),
    {coordinator:'a',reviewer:'b'})
  assert.equal(stagedReview('说明 再让 QA 复核 的含义',members,[]),undefined)
  assert.equal(stagedReview('先分析再让 QA2 复核',members,[],'a'),undefined)
  assert.ok(stagedReview('先修好再请 QA 复核',[...members,{id:'d',name:'QA'}],[],'a')?.error)
  for (const text of ['不要启用 Worker','禁止启动任何子代理','不要委派给 worker','never use a worker','without a subagent'])
    assert.equal(workerRequest(text).disabled,true,text)
})

test('an artifact stays bound through chained verification stages',()=>{
  const stages=parsePlan({steps:[
    {...step('qa',['test']),mode:'review'}, {...step('test',['patch']),mode:'verify'},
    {...step('patch'),mode:'implement'},
  ]})
  assert.equal(stages[0]?.artifactFrom,'test')
  assert.equal(stages[1]?.artifactFrom,'patch')
  assert.throws(()=>parsePlan({steps:[{...step('qa'),mode:'review',reuse:'u',reviewOf:'old'}]}))
  assert.throws(()=>parsePlan({steps:[{...step('edit'),mode:'implement',reviewOf:'old'}]}))
  for (const text of ['怎么修复错误？','Explain how to fix it','我要一套修改方案','先讨论怎么实现','修复思路是什么','分析上次的改动','只给方案，暂不修改'])
    assert.equal(workerRequest(text).write,false,text)
})

test('only unambiguous work references and clear action verbs can affect worker selection or write authority',()=>{
  assert.equal(workerRequest('核对 PR #123 的失败记录').workRef,'pr:123')
  assert.equal(workerRequest('检查 Issue #123').workRef,'issue:123')
  assert.equal(workerRequest('看看事项 #42 和 “PR #456”').workRef,'item:42')
  assert.equal(workerRequest('看 pr#123 的讨论').followUp,true)
  assert.equal(workerRequest('继续上次的 PR #123 和 PR #124').followUp,false)
  assert.equal(workerRequest('开启全新会话核对 PR #123').followUp,false)
  for (const text of ['按这个方案开始实现导出','按方案修好导出，完成后解释改动','按上面的方案重构入口','Implement the approved plan'])
    assert.equal(workerRequest(text).write,true,text)
  for (const text of ['按方案怎么实现导出','解释修复方案','帮我看看这个修复是否正确','请审查修复补丁','不要改代码，只给出实现方案','What does this fix do?','Review the patch'])
    assert.equal(workerRequest(text).write,false,text)
  const members=[{name:'Lead',id:'a'},{name:'QA',id:'b'},{name:'Dev',id:'c'}]
  assert.ok(stagedReview('@Lead 修复，再让 @QA 复核，随后 @Dev 检查',members,[])?.error)
})

test('questions about worker commands and negations do not require a plan or select an executor',()=>{
  for (const text of ['如何使用 Codex Worker？','请解释怎么启动 Worker','How do I launch a worker?', '不要并行调查','不要用 Codex 帮我实现'])
    assert.equal(workerRequest(text).explicit,false,text)
  assert.equal(workerRequest('如何使用 Codex Worker？').provider,undefined)
  assert.equal(workerRequest('不要并行调查').disabled,true)
  for (const text of ['使用 Codex Worker 分析如何修复','请启动 Worker 查清为什么超时','Use a worker to explain the bug'])
    assert.equal(workerRequest(text).explicit,true,text)
})

test('manager isolation is about the worker or session, not the age of the input',()=>{
  for (const text of ['Continue the same worker with the new logs.', 'Check fresh evidence in the same thread.',
    '沿用原线程，查看全新的日志','继续原来的 Worker，检查新建的文件'])
    assert.equal(workerRequest(text,true).fresh,false,text)
  for (const text of ['Start a fresh session.', 'Use a new Claude Code worker.', 'Ask another worker.',
    'Use a different agent.', 'Perform a blind review.', '请重新开一个 worker', '另开会话', '用全新线程',
    '换个人处理', '换一个执行者', '请盲审'])
    assert.equal(workerRequest(text,true).fresh,true,text)
  assert.equal(workerRequest('Continue the same worker with the new logs.').fresh,true)
})

test('a read-only qualifier preserves an explicit request to start a fresh worker',()=>{
  for (const text of ['新开一个只读 Worker 复核','请另开只读的原生会话','换一个线程执行','让其他执行者继续',
    'Start a fresh read-only worker.', 'Use a new read only Claude Code worker.', 'Switch to a different thread.',
    'Run in a fresh session.', '在新的只读会话核对','启用全新会话'])
    assert.equal(workerRequest(text,true).fresh,true,text)
})

test('references to a different thread do not force a switch',()=>{
  for (const text of ['继续这个 Worker，检查其他线程的日志','沿用原会话，检查另一个线程的报错',
    'Continue this worker and inspect the logs from another thread.', 'Read the output of a different agent.',
    '继续当前会话，检查新线程的日志', 'Continue and inspect the new worker logs.'])
    assert.equal(workerRequest(text,true).fresh,false,text)
})
