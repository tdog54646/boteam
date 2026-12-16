import assert from 'node:assert/strict'
import test from 'node:test'
import {parseManagement,resolveChange} from '../desktop/bot-turn-management.mts'

const memory=(...facts: string[])=>facts.map(fact=>'- '+fact+'\n').join('')

test('a removal must name the saved value when two notes share a topic',()=>{
  const table='My reporting format preference is a table.'
  const bullet='My reporting format preference is bullet lists.'
  const plan=parseManagement('Please forget my reporting format preference for bullet lists.',memory(table,bullet))
  assert.deepEqual(plan!.changes,[{action:'forget',fact:bullet}])
  assert.equal(resolveChange(plan,{action:'forget',fact:table}),undefined)
  assert.deepEqual(plan!.requestedActions,['forget'])
  assert.equal(parseManagement('Forget my reporting format preference for bullet lists.',memory(table))!.status,'not_found')
  assert.equal(parseManagement('Forget my reporting format preference.',memory(table,bullet))!.status,'ambiguous')
})

test('a correction cannot replace a protected same-topic fact',()=>{
  const language='代码评审偏好使用中文。', checklist='代码评审偏好使用检查清单。'
  const plan=parseManagement('把代码评审偏好「用中文」改为「简短英文」。保留代码评审的检查清单偏好。',memory(language,checklist))
  assert.deepEqual(plan!.changes,[{action:'replace',fact:language,replacement:'代码评审偏好使用简短英文。'}])
  assert.equal(resolveChange(plan,{action:'replace',fact:checklist,replacement:'简短英文'}),undefined)
  assert.deepEqual(plan!.additions,[])
})

test('quoted and colon forms preserve exact punctuation, casing and metadata boundaries',()=>{
  const initial=memory('2026-12-01 API. · from: notes','API','api','把默认值改为「甲；乙」。')
  assert.deepEqual(parseManagement('请忘记：API',initial)!.changes,[{action:'forget',fact:'API'}])
  assert.deepEqual(parseManagement('请忘记：API.',initial)!.changes,[{action:'forget',fact:'API.'}])
  assert.deepEqual(parseManagement('请忘记：「把默认值改为「甲；乙」。」',initial)!.changes,[{action:'forget',fact:'把默认值改为「甲；乙」。'}])
  assert.equal(parseManagement('请忘记：Api',initial)!.status,'not_found')
  assert.equal(parseManagement('请忘记：API',memory('API','2026-12-01 API'))!.status,'ambiguous')
})

test('mixed requests separate an exact removal from separately requested new facts',()=>{
  const fact='代码评审偏好使用中文。'
  for (const query of ['请忘记：'+fact+'另请记录：我偏好短报告。','请记住：我偏好短报告。请忘记：'+fact]) {
    const plan=parseManagement(query,memory(fact))
    assert.deepEqual(plan!.changes,[{action:'forget',fact}])
    assert.deepEqual(plan!.additions,['我偏好短报告。'])
  }
})

test('old and new values authorize only the verified subject-preserving replacement',()=>{
  const fact='我的日常开发编辑器是 Vim。'
  const replacement='我的日常开发编辑器是 Zed。'
  const plan=parseManagement('我的日常开发编辑器换成了 Zed，先前记的 Vim 已经过时了。',memory(fact,'演示机器的终端编辑器是 Vim。'))
  const change={action:'replace',fact,replacement}
  assert.deepEqual(plan!.changes,[change])
  for (const permitted of ['Zed',replacement,'我的日常开发编辑器换成了 Zed'])
    assert.deepEqual(resolveChange(plan,{...change,replacement:permitted}),change)
  assert.equal(resolveChange(plan,{...change,replacement:'我的朋友的默认开发编辑器是 Zed。'}),undefined)
})

test('questions and opt-outs never authorize a mutation',()=>{
  for (const query of ['为什么要忘记我的周报偏好？','这段不要保存。请忘记：周报用表格。','翻译这句话：“请忘记：周报用表格。”',
    '我可能把周报偏好改成列表。','Maybe replace my reporting preference with bullet points.'])
    assert.equal(parseManagement(query,memory('周报用表格。')),undefined)
})

test('conjunctions in a single note do not select its individual parts',()=>{
  const fact='My deployment notes cover Linux and macOS.'
  const single='My deployment notes cover Linux.'
  const plan=parseManagement('Please forget my deployment notes about Linux and macOS.',memory(fact,single))
  assert.deepEqual(plan!.changes,[{action:'forget',fact}])
})

test('commas within unquoted exact facts remain part of the target',()=>{
  const fact='This project uses API, Inc.'
  const plan=parseManagement('Please forget: '+fact,memory(fact,'This project uses API'))
  assert.deepEqual(plan!.changes,[{action:'forget',fact}])
})

test('plain scoped corrections preserve the saved subject and its verb',()=>{
  const fact='周报默认语言是中文。'
  const plan=parseManagement('请把记忆里的周报默认语言改为英文。',memory(fact))
  assert.deepEqual(plan!.changes,[{action:'replace',fact,replacement:'周报默认语言是英文。'}])
})

test('an exact unquoted forget can omit terminal punctuation',()=>{
  for (const fact of ['我偏好蓝色。','你记住如果reviewer后端代码，你就要亲自去，你的后端能力很强']) {
    const plan=parseManagement('请忘记：'+fact.replace(/。$/u,''),memory(fact))
    assert.deepEqual(plan!.changes,[{action:'forget',fact}])
  }
})

test('scoped preservation takes precedence over a conflicting edit',()=>{
  const fact='代码评审偏好使用中文。'
  const plan=parseManagement('把代码评审偏好那条保留；把代码评审偏好改为英文。',memory(fact))
  assert.equal(plan!.status,'ambiguous')
  assert.deepEqual(plan!.changes,[])
})

test('a question mark inside an exact quoted target is literal text',()=>{
  const fact='FAQ 分类：兼容哪个 API？'
  assert.deepEqual(parseManagement('请忘记：「'+fact+'」',memory(fact))!.changes,[{action:'forget',fact}])
  assert.equal(parseManagement('请忘记：「'+fact+'」？',memory(fact)),undefined)
})

test('English scoped and fully quoted corrections support both ways of giving a new value',()=>{
  const fact='My reporting format preference is a table.'
  const initial=memory(fact)
  const replacement='My reporting format preference is bullet lists.'
  assert.deepEqual(parseManagement('Replace my saved reporting format preference with bullet lists.',initial)!.changes,
    [{action:'replace',fact,replacement}])
  assert.deepEqual(parseManagement('Replace the memory "'+fact+'" with "'+replacement+'".',initial)!.changes,
    [{action:'replace',fact,replacement}])
})

test('a named old value must be present independently of the subject',()=>{
  const fact='The Vim tutorial editor is Nano.'
  const plan=parseManagement('The Vim tutorial editor switched to Zed, the old Vim is obsolete.',memory(fact))
  assert.equal(plan!.status,'not_found')
  assert.deepEqual(plan!.changes,[])
})
