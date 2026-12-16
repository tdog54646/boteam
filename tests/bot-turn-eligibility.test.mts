import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { turnStatements } from '../desktop/bot-turn-statements.mts'
import { readTurnAdditions } from '../desktop/bot-turn-merge.mts'
import { explicitMemory } from '../desktop/bot-auto-memory.mts'

function selections(query: string, proposal=query, memory='', blocked=new Set<string>()) {
  const turn={query,initialMemory:memory,record:{memory}}
  return {
    mcp:turnStatements(memory,query,blocked),
    file:readTurnAdditions(partial(turn),memory+'- '+proposal+'\n',explicitMemory.exec(query)?.[1]!.trim(),blocked)
      .map(({text})=>text),
  }
}

test('one-time commands and whole-Bot role settings cannot enter either memory write path',()=>{
  for (const [query,proposal] of [
    ['请你以后抽空看一眼这份报告。','这份报告等待查看。'],
    ['请你以后有空看一下我发的附件。','主人希望阅读我发的附件。'],
    ['Please always use landscape for the attached report.','Use landscape for the attached report.'],
    ['Please from now on read the attached report.','The owner wants the attached report read.'],
    ['Summarize the attached report.','The attached report should be summarized.'],
    ['Please list all future meetings.','The owner wants all future meetings listed.'],
    ['Please explain why all future reports need tables.','Future reports require tables.'],
    ['请你以后担任我的代码审阅员。','主人要求 Bot 担任我的代码审阅员。'],
    ['你是一名资深代码审阅员。','Bot 是资深代码审阅员。'],
    ['Please always answer as my reviewer.','The Bot should answer as my reviewer.'],
    ['请记住：请你担任我的代码审阅员。','担任我的代码审阅员。'],
  ] as const) assert.deepEqual(selections(query,proposal),{mcp:[],file:[]},query)
})

test('only eligible owner sentences can support native file proposals',()=>{
  const preference='我的偏好是列表。'
  const reported='同事昨天说过他每次汇报都用表格。'
  assert.deepEqual(selections(reported+preference,'同事每次汇报使用表格。'),{mcp:[preference],file:[]})
  const temporary='这份报告用中文。'
  const longTerm='我偏好蓝色。'
  assert.deepEqual(selections(temporary+longTerm,'报告统一用中文。'),{mcp:[longTerm],file:[]})
  assert.deepEqual(selections(temporary+longTerm,'我偏好蓝色，报告用中文。'),{mcp:[longTerm],file:[]})
  assert.deepEqual(selections('My colleague said she prefers PDF. I prefer Markdown.','The colleague favors PDF.'),
    {mcp:['I prefer Markdown.'],file:[]})
  assert.deepEqual(turnStatements('','把代码评审偏好和周报偏好两条移除。'+preference,new Set()),[preference])
})

test('standing preferences and verified native paraphrases remain eligible',()=>{
  const fact='请你以后帮我把汇报写成表格。'
  const paraphrase='向我汇报时用表格。'
  assert.deepEqual(selections(fact,paraphrase),{mcp:[fact],file:[paraphrase]})
  const turn={query:fact+'我用深色主题。',record:{memory:''},initialMemory:''}
  assert.equal(readTurnAdditions(partial(turn),'- '+paraphrase+'\n',undefined,new Set())[0]!.evidence,fact)
  for (const text of ['我在工作中担任代码审阅员。','作为项目负责人，我偏好短报告。','我习惯使用简体中文。','这个项目统一使用 pnpm。']) {
    assert.deepEqual(selections(text),{mcp:[text],file:[text]})
  }
  const request='你记住如果我让你写前端，你就派哈吉米去写'
  const summary='前端开发默认派给哈吉米，由 codex 跟进和验收。'
  assert.deepEqual(selections(request,summary),{mcp:[request.slice(3)],file:[summary]})
})

test('reporting paraphrases and punctuation variants deduplicate without merging other scopes',()=>{
  const paraphrase='向我汇报时用表格。'
  const fact='你以后为我汇报都要使用表格'
  for (const known of [paraphrase,'主人要求：cc 以后向主人汇报时都要使用表格格式。']) {
    assert.deepEqual(selections(fact,fact,'- '+known+'\n'),{mcp:[],file:[]})
  }
  assert.deepEqual(selections(fact,fact,'',new Set([paraphrase])),{mcp:[],file:[]})
  assert.deepEqual(turnStatements('','我偏好蓝色。 我偏好蓝色！',new Set()),['我偏好蓝色。'])
  assert.deepEqual(turnStatements('',fact+'。'+paraphrase,new Set()),[fact+'。'])
  for (const distinct of ['周报用表格。','汇报用列表。','向我汇报时不要用表格。','汇报用表格并附原文。']) {
    assert.deepEqual(selections(fact,fact,'- '+distinct+'\n'),{mcp:[fact],file:[fact]})
  }
})
