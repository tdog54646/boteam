import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openClaudeTerminalTranscript, parseClaudeTerminalRecord } from '../desktop/adapters/claude-terminal-transcript.mts'

const session = randomUUID(), cwd = '/project'
const timestamp = '2026-06-23T04:30:41.000Z'
function frame(role: string, content: unknown, fields = {}) {
  return { type:role, entrypoint:'cli', sessionId:session, timestamp, cwd, isSidechain:false,
    uuid:randomUUID(), message:{role,content} as {role: string, content: unknown, id?: string}, ...fields }
}
const parse = (row: unknown, options = {}) => parseClaudeTerminalRecord(row,{session,cwd,...options})

test('only the bound interactive session and project contribute visible messages', () => {
  const row = frame('user','你好')
  assert.deepEqual(parse(row),{uuid:row.uuid,role:'user',text:'你好',timestamp})
  for (const patch of [{sessionId:randomUUID()},{uuid:'../../other'},{timestamp:'bad'},{cwd:'/project-other'},
    {entrypoint:'sdk-cli'},{entrypoint:'sdk-ts'},{entrypoint:undefined},{entrypoint:''},{isSidechain:true},
    {agentId:'subagent'},{isCompactSummary:true},{isMeta:true},{isSynthetic:true},{isReplay:true},
    {parent_tool_use_id:'toolu_1'},{parentToolUseId:'toolu_1'},{toolUseResult:'private output'},
    {sourceToolAssistantUUID:randomUUID()},{origin:{kind:'system'}},{turnOrigin:'sdk'},{type:'api-request-blob'}])
    assert.equal(parse({...row,...patch}),null,JSON.stringify(patch))
  assert.deepEqual(parse({...row,origin:{kind:'human'}}),parse(row))
  assert.deepEqual(parse({...row,cwd:'/legacy'},{legacyBotCwd:'/legacy'}),parse(row))
  assert.deepEqual(parse({...row,entrypoint:undefined},{allowUnmarked:true}),parse(row))
  assert.equal(parse({...row,entrypoint:'sdk-cli'},{allowUnmarked:true}),null)
  assert.equal(parse({...row,entrypoint:undefined,promptSource:'sdk'},{allowUnmarked:true}),null)
})

test('assistant text retains native identifiers across blocks without exposing tools or reasoning', () => {
  const blocks = [{type:'thinking',thinking:'internal'},{type:'text',text:'第一段'},
    {type:'tool_use',name:'Bash',input:{command:'private'}},{type:'text',text:'第二段'}]
  const row = frame('assistant',blocks,{apiBlockIndex:2})
  row.message.id = 'msg_01234a'
  const parsed = parse(row)
  assert.deepEqual(parsed,{uuid:row.uuid,role:'assistant',text:'第一段\n\n第二段',timestamp,messageId:row.message.id,blockIndex:2})
  const second = {...row,uuid:randomUUID(),apiBlockIndex:3}
  assert.notEqual(parse(second)!.uuid,parsed.uuid)
  assert.equal(parse(second)!.messageId,parsed.messageId)
  assert.equal(parse(second)!.blockIndex,3)
  assert.equal(parse(frame('assistant',[{type:'redacted_thinking',data:'secret'}])),null)
  assert.equal(parse(frame('assistant',[{type:'tool_use',id:'a',input:{command:'secret'}}])),null)
  assert.equal(parse(frame('user',[{type:'text',text:'synthetic tool annotation'},{type:'tool_result',content:'secret'}])),null)
})

test('records keep user text and attachment counts without returning data, URLs or metadata', () => {
  const content = [{type:'image',source:{type:'base64',media_type:'image/png',data:'SECRET_DATA'}},
    {type:'text',text:'比较两张图片'},{type:'image',source:{type:'url',url:'https://private.example'}},
    {type:'document',source:{type:'file',file_id:'secret'}}]
  assert.equal(parse(frame('user',content))!.text,'比较两张图片\n\n[图片 × 2] [文档]')
  assert.equal(parse(frame('user',[content[0]]))!.text,'[图片]')
  assert.equal(parse(frame('user','只有引用',{imagePasteIds:[2,4]}))!.text,'只有引用\n\n[图片 × 2]')
  assert.equal(parse(frame('user',content,{imagePasteIds:[2,4]}))!.text,'比较两张图片\n\n[图片 × 2] [文档]')
  const pasted=[{type:'text',text:'[Image #2] inspect attached'},content[0]]
  assert.equal(parse(frame('user',pasted,{imagePasteIds:[2]}))!.text,'[Image #2] inspect attached')
  assert.equal(parse(frame('user',[{type:'text',text:'<system-reminder>private instructions</system-reminder>'},{type:'text',text:'typed'}]))!.text,'typed')
})

test('native skill, slash and shell wrappers display only the user command', () => {
  const skill = '<command-message>tool:skill</command-message>\n<command-name>/tool:skill</command-name>\n<command-args>inspect src/a.vue</command-args>'
  assert.equal(parse(frame('user',skill,{origin:{kind:'human'}}))!.text,'/tool:skill inspect src/a.vue')
  const cost = '<command-name>/cost</command-name>\n    <command-message>cost</command-message>\n    <command-args></command-args>'
  assert.equal(parse(frame('user',cost))!.text,'/cost')
  assert.equal(parse(frame('system',null,{subtype:'local_command',content:cost}))!.text,'/cost')
  assert.equal(parse(frame('system',null,{subtype:'local_command',content:'<local-command-stdout>secret</local-command-stdout>'})),null)
  assert.equal(parse(frame('user','<bash-input>printf "OK"</bash-input>'))!.text,'!printf "OK"')
  for (const body of ['<bash-stdout>secret</bash-stdout><bash-stderr>secret</bash-stderr>',
    '<local-command-stdout>debug receipt</local-command-stdout>','<local-command-caveat>caveat</local-command-caveat>',
    '<task-notification>child output</task-notification>'])
    assert.equal(parse(frame('user',body)),null)
  assert.equal(parse(frame('user','guide: use <command-name> in XML'))!.text,'guide: use <command-name> in XML')
})

test('user image attachments expose only inline bytes of supported media types', () => {
  const data=Buffer.from('fixture bytes').toString('base64')
  const image=(media_type: string,bytes: string)=>({type:'image',source:{type:'base64',media_type,data:bytes}})
  const blocks=[image('image/png',data),image('image/svg+xml',data),image('image/gif','bad==='),
    {type:'image',source:{type:'url',url:'https://private.example/image'}}]
  assert.deepEqual(parse(frame('user',blocks))!.images,[{mediaType:'image/png',data}])
  assert.equal(parse(frame('user',blocks,{entrypoint:'sdk-cli'})),null)
  assert.equal(parse(frame('user',[{type:'tool_result'},...blocks])),null)
  assert.equal(parse(frame('assistant',[{type:'text',text:'visible'},...blocks]))!.images,undefined)
})

test('native PDFs retain their verified-source candidates independently of images and ignore external references', () => {
  const data=Buffer.from('%PDF-1.7\nfixture').toString('base64')
  const doc=(source: object)=>({type:'document',source})
  const rows=[doc({type:'base64',media_type:'application/pdf',data}),
    doc({type:'base64',media_type:'text/html',data}),doc({type:'base64',media_type:'application/pdf',data:'invalid:'}),
    doc({type:'url',url:'https://private.example/doc.pdf'}),doc({type:'file',file_id:'private'})]
  const parsed=parse(frame('user',rows))
  assert.deepEqual(parsed!.documents,[{mediaType:'application/pdf',data}])
  assert.equal(parsed!.text,'[文档 × 5]')
  assert.equal(parse(frame('user',rows,{isMeta:true})),null)
})

test('shown transcript removes terminal control codes and credentials', () => {
  const data='\x1b[31mreview\x1b[0m\u0000\nANTHROPIC_API_KEY=sk-ant-secretcredential\nGITHUB_TOKEN=fixture-secret\nAuthorization: Bearer long-test-only'
  const text=parse(frame('user',data))!.text
  assert.match(text,/^review\n/)
  assert.doesNotMatch(text,/secretcredential|fixture-secret|long-test-only|\x1b|\u0000/)
})

test('normal terminal text retains leading Markdown indentation, blank lines and long replies', () => {
  for (const role of ['user','assistant']) {
    const markdown = '\n    const value = 42\n\n```js\n  fn()\n```\n\n'
    assert.equal(parse(frame(role,markdown))!.text,markdown)
    const blocks=[{type:'text',text:'    sample'},{type:'text',text:'  output\n'}]
    assert.equal(parse(frame(role,blocks))!.text,'    sample\n\n  output\n')
    assert.equal(parse(frame(role,'   \n ')),null)
  }
  const longText = '段落'.repeat(70_000)+'\nlast visible character'
  assert.equal(parse(frame('assistant',longText))!.text,longText)
})

test('transcript lookup uses only the registered project or verified Bot symlink and rejects linked logs', async t => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'bt-terminal-log-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const source=join(root,'config'), project=join(root,'real'), alias=join(root,'bot'), other=join(root,'other')
  await Promise.all([mkdir(source),mkdir(project),mkdir(other),symlink(project,alias,'dir')])
  const key=(p: string)=>p.replace(/[^a-zA-Z0-9]/g,'-')
  const directory=(p: string)=>join(source,'projects',key(p))
  await Promise.all([mkdir(directory(alias),{recursive:true}),mkdir(directory(other),{recursive:true})])
  const actual=join(directory(alias),session+'.jsonl')
  await writeFile(actual,'bound')
  await writeFile(join(directory(other),session+'.jsonl'),'other')
  const options={source,cwd:project,legacyBotCwd:alias,session}
  assert.equal(await openClaudeTerminalTranscript({...options,session:'../../wrong'}),null)
  assert.equal(await openClaudeTerminalTranscript({...options,legacyBotCwd:other}),null)
  const handle=await openClaudeTerminalTranscript(options)
  assert.ok(handle)
  try { assert.equal(await handle.readFile('utf8'),'bound') } finally { await handle.close() }
  await rm(actual)
  const outside=join(root,'outside')
  await writeFile(outside,'should never open')
  await link(outside,actual)
  assert.equal(await openClaudeTerminalTranscript(options),null)
  await rm(actual)
  await symlink(outside,actual)
  assert.equal(await openClaudeTerminalTranscript(options),null)
  await rm(directory(alias),{recursive:true})
  await symlink(directory(other),directory(alias),'dir')
  assert.equal(await openClaudeTerminalTranscript(options),null)
})
