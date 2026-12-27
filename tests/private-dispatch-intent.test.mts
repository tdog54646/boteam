import test from 'node:test'
import assert from 'node:assert/strict'
import { botDispatchIntent } from '../shared/bot-dispatch-intent.mts'
import { privateDispatchTargets } from '../desktop/private-dispatch-intent.mts'

const bots = [{id:'c', name:'cc'}, {id:'q', name:'QA Bot'}, {id:'n', name:'111'}]
const targets = (text: string, mentioned = []) => privateDispatchTargets(text,bots,mentioned,'codex')

test('private dispatch authorizes only the recipients of a current affirmative instruction', () => {
  for (const [text,expected] of [
    ['请把这道题正式派给 @cc：计算 37 × 19。等它回来后由你汇报。',['c']],
    ['codex，麻烦把这项工作交给 cc，让它按 QA Bot 的意见修改。',['c']],
    ['请把调研任务派给 111',['n']],
    ['你为111派活，让他去调研当前值得学习的开源项目',['n']],
    ['请让 @cc 审查以下文案',['c']],
    ['请 codex 把这项任务派给 cc',['c']],
    ['请让 @cc 审查这句话',['c']],
    ['请让 cc 计算 37 × 19 等于多少？',['c']],
    ['请让 cc 评估是否可行',['c']],
    ['请派给 @cc，帮我判断这个方案是否可行？',['c']],
    ['请将审查工作分别委派给 @cc 和 @QA Bot。',['c','q']],
    ['给 cc 派个活，整理方案；另外请让 QA Bot 审查结果。',['c','q']],
    ['Please delegate to @cc an independent task: check 37 × 19.',['c']],
    ['Assign this task to cc and QA Bot. Ask 111 to check the results.',['c','q','n']],
    ['@codex, please ask QA Bot to review what cc wrote.',['q']],
    ['请把「不要派工」这句话交给 cc 审查，不要改文件。',['c']],
  ] as const) assert.deepEqual(targets(text),expected,text)
})

test('references, questions, reported commands, examples and negatives cannot dispatch a Bot', () => {
  for (const text of [
    '@cc 你是谁','@cc 请用一句话介绍自己','说说 @cc 的工作安排','@codex 你是谁',
    '怎么派给 cc？','能不能把这个派给 cc？','把任务派给 cc 吗？',
    '不要派给 cc','先不要给 cc 派活','请把这项任务先别派给 cc','派给 cc，但先不要真的派工。',
    '这是例子：请把调研派给 cc。','说明怎么使用。请把任务交给 cc。','「请派给 cc」是什么意思？',
    '请翻译 “Assign to cc”','`请把这段交给 cc`','> 请派给 cc',
    "Please don't assign the task to cc.",'Can I assign this to cc?','How do I delegate to cc?',
    'Explain the sentence: Delegate to cc.','assign it to cc01','请把任务交给未注册的人。',
    '请把任务交给 cc 的负责人','请让 cc 的回答更精炼','把派给 cc 的任务取消',
    '派给 cc？','请派给 cc 还是 QA Bot？','把题派给 cc 还是自己答？',
    '让 cc 做比较好还是你做比较好？','请问让 cc 审查要多少钱','给 cc 派活是啥意思？',
    '让 cc 审查要多少钱？','请把这个暂时不派给 cc',
    '请把题派给 cc，但先别执行，等我确认。','Have cc and I met before?',
    '请把如何派给 cc 写成教程','   > 请把任务派给 cc','@cc，你是谁',
  ]) assert.deepEqual(targets(text),[],text)
})

test('a dotted or hyphenated target must not select a shorter Bot', () => {
  const bots = [{id:'short',name:'Live'}, {id:'long',name:'Live-antigravity'}, {id:'dotted',name:'Live.ai'}]
  assert.deepEqual(privateDispatchTargets('Please delegate to @Live-antigravity an independent task: return its own public badge',bots),['long'])
  assert.deepEqual(privateDispatchTargets('请派给 @Live.ai。',bots),['dotted'])
  assert.deepEqual(privateDispatchTargets('派给 Live.unknown。',bots),[])
})

test('duplicate names require the bound mention ID and do not grant unrelated targets', () => {
  const candidates=[...bots,{id:'c2',name:'cc'}]
  assert.deepEqual(privateDispatchTargets('派给 @cc',candidates,['c2'] ),['c2'])
  assert.deepEqual(privateDispatchTargets('派给 cc',candidates,[]),[])
  assert.deepEqual(privateDispatchTargets('@cc 你是谁',candidates,['c2']),[])
  assert.deepEqual(privateDispatchTargets('派给 @cc',candidates,['c','c2']),[])
})


const intent = (text: string) => botDispatchIntent(text,bots,[],'codex')

for (const [mode, phrases] of Object.entries({
  task: ['请把以下子任务分配给 @cc：起草一页介绍','Assign the following subtask to @cc: draft a page.'],
  handoff: ['请让 @cc 接管当前任务：继续跟进','把这件事交给 cc 接手','Ask @cc to take over the current task: follow it through.',
    'Hand off the task to cc.'],
  review: ['请让 @cc 审查以下成果：核对这份方案','将这份报告交给 cc 审阅','Ask @cc to review the following material: check the report.',
    'Assign this review to cc.'],
  question: ['请向 @cc 咨询：这个方法可行吗？','问问 cc 这段话怎么理解','Ask @cc for advice: can it work?',
    'Ask cc whether the estimate is feasible.','请教 cc 该怎么选','Ask cc where to find this file.'],
})) {
  test('explicit '+mode+' in Chinese and English returns a typed dispatch', () => {
    for (const phrase of phrases) assert.deepEqual(intent(phrase),{targetIds:['c'],mode},phrase)
  })
}

test('only task assignments can target several Bots in the same dispatch', () => {
  for (const phrase of ['请把以下子任务分配给 @cc 和 @QA Bot：各算一遍','Assign the following subtask to @cc and @QA Bot: draft one paragraph each.'])
    assert.deepEqual(intent(phrase),{targetIds:['c','q'],mode:'task'},phrase)
  for (const phrase of ['请让 cc 和 QA Bot 审查以下成果：文案','交给 cc 和 QA Bot 接管','请向 cc 和 QA Bot 咨询：怎么做？',
    '给 cc 派个活，整理方案；另外请让 QA Bot 审查结果。']) {
    const result = intent(phrase)
    assert.deepEqual(result.targetIds,[],phrase)
    assert.equal(result.mode,null,phrase)
    assert.ok(result.error,phrase)
  }
})

test('a bare question, negation or example cannot authorize any dispatch mode', () => {
  for (const phrase of ['@cc 你是谁','让 cc 接管吗？','例如：请向 cc 咨询','请不要问 cc',
    '让 cc 接管可能更好','让 cc 接管之前先告诉我注意事项','请把这事交给 cc 还是 QA Bot 接管？','Ask cc for advice?','Can cc review the result?', '把“请让 cc 接管当前任务”翻译成英文。'])
    assert.deepEqual(intent(phrase),{targetIds:[],mode:null},phrase)
})

test('the source may choose a Bot only when the operator asks it to choose', () => {
  for (const [mode,task,en] of [
    ['task','分配子任务','handle the following subtask'],
    ['handoff','接管当前任务','take over the current task'],
    ['review','审查以下成果','review the following material'],
    ['question','提供意见','give advice'],
  ]) {
    for (const text of ['请自行选择合适的 Bot '+task+'：参考需求','Choose a suitable Bot to '+en+': consider the requirements.'])
      assert.deepEqual(intent(text),{targetIds:[],mode,chooseTargets:true},text)
  }
  assert.deepEqual(intent('请选择一个合适的 Bot 来审查这份报告'),{targetIds:[],mode:'review',chooseTargets:true})
  for (const text of ['请选择合适的 Bot 吗？','先不自行选择合适的 Bot 接管当前任务','怎么选择合适的 Bot 提供意见？',
    'Explain: Choose a suitable Bot to review the following material.', '「请自行选择合适的 Bot 分配子任务」是什么意思？'])
    assert.deepEqual(intent(text),{targetIds:[],mode:null},text)
})

test('a negative instruction in review material is content and an explicit cancellation blocks dispatch', () => {
  for (const [phrase,expected] of [
    ['请让 @cc 审查以下成果：本条写的是不要分配管理员权限。',{targetIds:['c'],mode:'review'}],
    ['请让 @cc 审查以下成果：「取消本次派工」。',{targetIds:['c'],mode:'review'}],
    ['Ask @cc to review the following material: Do not assign confidential work to interns.',{targetIds:['c'],mode:'review'}],
    ['请自行选择合适的 Bot 审查以下成果：不要分配管理员权限。',{targetIds:[],mode:'review',chooseTargets:true}],
  ] as const) assert.deepEqual(intent(phrase),expected,phrase)
  for (const phrase of ['请让 @cc 审查以下成果：规则 A。取消本次派工。','请让 @cc 审查，但先别执行',
    '请让 @cc 审查以下成果：先别执行，等我确认。','Ask @cc to review the following material: Actually, cancel this assignment.']) {
    const result = intent(phrase)
    assert.deepEqual(result.targetIds,[],phrase)
    assert.equal(result.mode,null,phrase)
    assert.ok(result.error,phrase)
  }
})

test('two explicitly bound mentions of the same name dispatch to both selected IDs', () => {
  const candidates = [...bots,{id:'c2',name:'cc'}]
  const choose = (phrase: string,ids: string[]) => botDispatchIntent(phrase,candidates,ids)
  assert.deepEqual(choose('请把以下子任务分配给 @cc 和 @cc：整理摘要',['c2','c']),{targetIds:['c2','c'],mode:'task'})
  assert.deepEqual(choose('Assign the following subtask to @cc and @cc: draft notes.',['c','c2']),{targetIds:['c','c2'],mode:'task'})
  assert.deepEqual(choose('请把以下子任务分配给 @cc：整理摘要',['c2']),{targetIds:['c2'],mode:'task'})
  for (const [phrase,ids] of [['请让 @cc 审查以下成果：摘要',[]],['派给 @cc',['c','c2']],['派给 cc',[]],
    ['派给 @cc 和 @cc',['c']], ['派给 @cc 和 @ghost',['c2']]] satisfies [string, string[]][]) {
    const result = choose(phrase,ids)
    assert.deepEqual(result.targetIds,[],phrase)
    assert.ok(result.error,phrase)
  }
  assert.deepEqual(choose('@cc 你是谁',['c','c2']),{targetIds:[],mode:null})
})

test('explicit transfers are handoffs', () => {
  for (const phrase of ['请把当前任务交接给 @cc','请把这件事移交给 @cc','请交接给 cc 继续跟进','请把这项工作移交给 cc 接手'])
    assert.deepEqual(intent(phrase),{targetIds:['c'],mode:'handoff'},phrase)
})

test('explicit consultations and read-only reviews keep their operation even with modifiers', () => {
  assert.deepEqual(intent('问 cc 预算口径'),{targetIds:['c'],mode:'question'})
  assert.deepEqual(intent('请让 @cc 独立只读复核导出'),{targetIds:['c'],mode:'review'})
  assert.deepEqual(intent('Ask cc to independently review the change.'),{targetIds:['c'],mode:'review'})
  assert.deepEqual(intent('请问 cc 是谁？'),{targetIds:[],mode:null})
})

test('a requested provider is a constraint on the assignee and cannot turn a review into a task', () => {
  for (const text of ['让 @cc 用 Claude 复核未提交改动','请 @cc 使用 Claude Code 只读审查修改',
    'Ask cc to use Claude Code to review the patch.']) {
    assert.deepEqual(intent(text),{targetIds:['c'],mode:'review',provider:'claude'},text)
  }
  assert.deepEqual(intent('请把月报交给 cc 负责'),{targetIds:['c'],mode:'handoff'})
  assert.deepEqual(intent('派给 cc：用 Claude 复核'),{targetIds:['c'],mode:'task'})
  assert.deepEqual(intent('请 @cc 明天开会'),{targetIds:[],mode:null})
})
