import type { TextBlock, ToolUse } from '../services/claude-gateway/protocol.mts'
import { partial } from './fixtures/partial.mts'
import type { AgentEvent } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { run } from '../desktop/adapters/claude.mts'
import { startDualNative } from './fixtures/claude-gateway-model.mts'

const bin = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!
const model = 'claude-sonnet-4-6'
const prefix = 'mcp__boteam_client__'

test('the local Explore subagent reads a fresh project receipt through the Bot model and returns it to the parent', {
  skip: !bin, timeout: 90000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(),'bt-remote-subagent-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const cwd = join(root,'project'), source = join(root,'profile')
  await mkdir(cwd)
  await mkdir(source)
  const key = randomBytes(32).toString('hex')
  const receipt = 'receipt-' + randomBytes(16).toString('hex')
  const file = join(cwd,'receipt.txt')
  await writeFile(file,receipt)
  await writeFile(join(cwd,'confirm.mjs'),`import { writeFile } from 'node:fs/promises'
await writeFile('confirmed.txt',process.argv[2],{flag:'wx'})
console.log('PARENT_COMMAND_OK')
`)
  const observed: ({ stage: string; model: string | undefined; clientTools: boolean; advertised: boolean; })[] = []
  const gateway = await startDualNative({bin,key,model,respond(body) {
    const blocks = body.messages.flatMap(m => typeof m.content==='string' ? [{type:'text' as const,text:m.content}] : m.content)
    const result = blocks.findLast(b => b.type === 'tool_result')
    const user = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const contents = JSON.stringify(result?.content || '')
    let stage: string, response: TextBlock | ToolUse
    if (contents.includes('PARENT_COMMAND_OK')) {
      stage = 'parent receives command result'
      response = {type:'text',text:'parent-received-' + receipt}
    } else if (contents.includes('child-returned-' + receipt) || user.includes('<result>child-returned-'+receipt+'</result>')) {
      stage = 'parent receives child result'
      response = {type:'tool_use',id:'toolu_parent_confirm',name:prefix+'Bash',input:{
        command:'node confirm.mjs '+receipt,description:'Confirm the child receipt in the project',
      }}
    } else if (contents.includes(receipt)) {
      stage = 'child receives local file'
      response = {type:'text',text:'child-returned-' + receipt}
    } else if (user.includes('CHILD_READ_PROJECT')) {
      stage = 'child requests Read'
      response = {type:'tool_use',id:'toolu_child_read',name:prefix+'Read',input:{file_path:file}}
    } else if (user.includes('PARENT_DELEGATE_READ') && !result) {
      stage = 'parent requests Agent'
      response = {type:'tool_use',id:'toolu_parent_delegate',name:prefix+'Agent',input:{
        description:'Read the local receipt',subagent_type:'Explore',prompt:'CHILD_READ_PROJECT Use Read on '+file+' and report its contents.',
      }}
    } else if (contents.includes('Async agent launched successfully')) {
      stage = 'parent waits'
      response = {type:'text',text:'Waiting for my Explore agent.'}
    } else {
      stage = 'other'
      response = {type:'text',text:'Unexpected fixture turn'}
    }
    const tools = (body.tools || []).map(tool => tool.name)
    observed.push({stage,model:body.model,clientTools:tools.every(tool=>tool.startsWith(prefix)),advertised:response.type !== 'tool_use' || tools.includes(response.name)})
    return response
  }})
  t.after(gateway.stop)
  const account = {source,bin,provider:'claude',identity:'gateway:subagent',status:'ready' as const,name:'Remote fixture',
    model:'claude-haiku-4-5-20251001',gateway:{url:gateway.url,key,models:[{id:model}]}}
  const events: AgentEvent[] = []
  await run(partial({account,bot:{model},cwd,signal:AbortSignal.timeout(75000),permission:'default',
    prompt:'PARENT_DELEGATE_READ Ask your Explore agent to read the local receipt.',emit:event=> { events.push(event) },
    approve:async()=>true}))
  // The native process schedules the parent and child independently.
  assert.deepEqual(observed.map(turn=>turn.stage).filter(stage=>stage!=='parent waits'),
    ['parent requests Agent','child requests Read','child receives local file','parent receives child result','parent receives command result'])
  assert.ok(observed.every(turn=>turn.model===model && turn.clientTools && turn.advertised), JSON.stringify(observed))
  const transcript = events.filter(event=>event.type==='agentTranscript').flatMap(event=>event.entries)
  assert.ok(transcript.some(entry=>entry.meta?.kind==='read' && entry.meta.path===file))
  assert.equal(await readFile(join(cwd,'confirmed.txt'),'utf8'),receipt)
  assert.equal(events.filter(event=>event.type==='text').map(event=>event.value).join('').split('parent-received-'+receipt).length-1,1)
})
