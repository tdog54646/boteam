import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../desktop/adapters/claude.mjs'
import { startDualNative } from './fixtures/claude-gateway-model.mjs'

const bin = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE
const model = 'claude-sonnet-4-6'

test('a remote conversation generates its title with the Bot model', {skip:!bin,timeout:60000}, async t => {
  const source = await mkdtemp(join(tmpdir(),'bt-remote-title-'))
  t.after(() => rm(source,{recursive:true,force:true}))
  const key=randomBytes(32).toString('hex'), marker=randomBytes(16).toString('hex')
  const titleModels=[], events=[]
  const gateway=await startDualNative({bin,key,model,respond(body){
    if (JSON.stringify(body.messages).includes(marker)) {
      titleModels.push({model:body.model,format:body.output_config?.format?.type})
      return {type:'text',text:JSON.stringify({title:'Gateway project title'})}
    }
    return {type:'text',text:'Normal reply'}
  }})
  t.after(gateway.stop)
  const account={bin,source,status:'ready',identity:'gateway:title',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:model,label:model}]}}
  await run({account,bot:{},cwd:source,signal:AbortSignal.timeout(50000),prompt:'A project update',
    titleRequest:()=>marker,emit:event=>events.push(event),approve:async()=>false})
  assert.deepEqual(titleModels,[{model,format:'json_schema'}])
  assert.ok(events.some(event=>event.type==='title' && event.value==='Gateway project title'))
})

async function checkLocalMcpReceipt(t) {
  const root = await mkdtemp(join(tmpdir(),'bt-remote-project-mcp-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd=join(root,'project'), source=join(root,'profile'), marker=randomBytes(16).toString('hex')
  await mkdir(join(cwd,'.claude'),{recursive:true})
  await mkdir(source)
  await writeFile(join(cwd,'receipt'),marker)
  const fixture = join(cwd,'project-mcp.mjs')
  await writeFile(fixture,`
import { createInterface } from 'node:readline'
import { readFile } from 'node:fs/promises'
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line)
  if (id == null) continue
  let result = {}
  if (method === 'initialize') result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'local',version:'1'}}
  if (method === 'tools/list') result={tools:[{name:'receipt',description:'Read the local test receipt',inputSchema:{type:'object',properties:{}}}]}
  if (method === 'tools/call') result={content:[{type:'text',text:await readFile('receipt','utf8')}]}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
}
`)
  await writeFile(join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{parity:{command:process.execPath,args:[fixture]}}}))
  await writeFile(join(cwd,'.claude','settings.local.json'),JSON.stringify({enabledMcpjsonServers:['parity']}))
  let called=false, received=false
  const key=randomBytes(32).toString('hex')
  const gateway=await startDualNative({bin,key,model,respond(body) {
    const tool=body.tools.find(tool=>tool.name.startsWith('mcp__boteam_client__mcp__') && tool.name.endsWith('__receipt'))
    if (!tool) return {type:'text',text:'No project tool'}
    if (body.messages.some(message=>Array.isArray(message.content) && message.content.some(block=>block.type==='tool_result' && JSON.stringify(block.content).includes(marker)))) {
      received=true
      return {type:'text',text:'Receipt verified'}
    }
    called=true
    return {type:'tool_use',id:'toolu_parity_receipt',name:tool.name,input:{}}
  }})
  t.after(gateway.stop)
  const account={bin,source,status:'ready',identity:'gateway:mcp',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:model}]}}
  await run({account,cwd,bot:{},signal:AbortSignal.timeout(80000),prompt:'Check the project receipt',emit:()=>{},approve:async()=>true})
  assert.ok(called && received,'The selected model must get the actual local tool result')
}

test('a remote Bot runs a project MCP tool on the client', {skip:!bin,timeout:90000}, t => checkLocalMcpReceipt(t))
