import type { ModelRequest } from './fixtures/claude-gateway-model.mts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const target = '/tmp/isolated project/task.txt'
const before = 'before-0123456789abcdef'
const after = 'after-0123456789abcdef'
const command = 'node verify.mjs'

test('gateway smoke verifies the native tool sequence and successful results', async () => {
  const { verifyTranscript, allowedInput } = await import('../scripts/verify-claude-gateway.mts')
  type Action = [name: string, input: Record<string, string>, result: string]
  type Frame = Parameters<typeof verifyTranscript>[0][number]
  const actions: [Action, Action, Action] = [
    ['Read', {file_path:target}, before],
    ['Edit', {file_path:target, old_string:before, new_string:after}, 'updated'],
    ['Bash', {command}, 'SMOKE_CHECK_OK'],
  ]
  const makeFrames = (actions: Action[]) => actions.flatMap<Frame>(([name,input,result], i) => [
    {type:'assistant', message:{content:[{type:'tool_use', id:'t'+i, name, input}]}},
    {type:'user', message:{content:[{type:'tool_result', tool_use_id:'t'+i, content:result}]}},
  ]).concat({type:'result', subtype:'success', is_error:false})
  assert.doesNotThrow(() => verifyTranscript(makeFrames(actions), {target,before,after}))
  assert.throws(() => verifyTranscript(makeFrames([actions[1],actions[0],actions[2]]), {target,before,after}))
  const error = makeFrames(actions)
  const result = error[3]!.message!.content![0]!
  assert.equal(result.type, 'tool_result')
  result.is_error = true
  assert.throws(() => verifyTranscript(error, {target,before,after}))
  assert.throws(() => verifyTranscript(makeFrames(actions).slice(0,2), {target,before,after}))
  assert.equal(allowedInput('Bash',{command:command+' && ls'},target),false)
  assert.equal(allowedInput('Bash',{command,run_in_background:true},target),false)
  assert.equal(allowedInput('Read',{file_path:'/etc/hosts'},target),false)
  assert.equal(allowedInput('Edit',{file_path:target,old_string:before,new_string:after},target),true)
})

test('remote test double identifies itself for the launch preflight', async () => {
  const bin = fileURLToPath(new URL('./fixtures/gateway-claude-double.mts', import.meta.url))
  const {stdout} = await promisify(execFile)(process.execPath,[bin,'--setting-sources','','auth','status','--json'])
  assert.deepEqual(JSON.parse(stdout),{loggedIn:true,apiProvider:'firstParty',authMethod:'claude.ai'})
})

test('dual-native model requests only client MCP tools and needs their actual results', async () => {
  const { nextBlock } = await import('./fixtures/claude-gateway-model.mts')
  const prefix = 'mcp__boteam_client__'
  const body: ModelRequest = {
    tools:['Edit','Read','Bash'].map(name => ({name:prefix+name})),
    messages:[{role:'user', content:'SMOKE_TARGET='+target+'\n'}],
  }
  const read = nextBlock(body)
  assert.equal(read.type,'tool_use')
  assert.equal(read.name,prefix+'Read')
  assert.deepEqual(read.input,{file_path:target})
  body.messages.push({role:'assistant',content:[read]})
  assert.throws(() => nextBlock(body))
  const line = 'before-'+'a'.repeat(32)
  body.messages.push({role:'user',content:[{type:'tool_result',tool_use_id:read.id,content:'1 | '+line}]})
  const edit = nextBlock(body)
  assert.equal(edit.type,'tool_use')
  assert.deepEqual(edit.input,{file_path:target,old_string:line,new_string:line.replace('before-','after-')})
  assert.throws(() => nextBlock({...body,tools:[...body.tools,{name:'Bash'}]}))
})
