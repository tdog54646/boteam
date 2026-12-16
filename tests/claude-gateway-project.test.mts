import { partial } from './fixtures/partial.mts'
import type { AgentEvent } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { composerActions, options, run } from '../desktop/adapters/claude.mts'
import { startDualNative } from './fixtures/claude-gateway-model.mts'

const bin = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!
const model = 'claude-sonnet-4-6'
const legacy = 'claude-haiku-4-5-20251001'
test('the official client loads local project instructions and skills and applies the advertised model effort through the gateway', {skip:!bin,timeout:90000}, async t => {
  const root = await mkdtemp(join(tmpdir(),'bt-local-project-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const cwd = join(root,'project'), source = join(root,'profile')
  const skill = join(cwd,'.claude','skills','project-parity')
  await mkdir(skill,{recursive:true})
  await mkdir(source)
  const marker = randomBytes(16).toString('hex'), skillMarker = randomBytes(16).toString('hex')
  await writeFile(join(cwd,'CLAUDE.md'),'Project rule '+marker)
  await writeFile(join(skill,'SKILL.md'),'---\nname: project-parity\ndescription: Verify this project\n---\nProject skill instruction '+skillMarker)
  // This project normally uses a different provider. Its rules should still load
  // when the Bot selects the gateway as its provider for this session.
  await writeFile(join(cwd,'.claude','settings.json'),JSON.stringify({
    env:{ANTHROPIC_BASE_URL:'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN:'fixture-local-only'},
  }))
  const key = randomBytes(32).toString('hex')
  const observed: ({ name: string | undefined; effort: string | undefined; skill: boolean; })[] = []
  const gateway = await startDualNative({bin,key,model,models:[legacy,model],respond(body) {
    const content = JSON.stringify(body.messages)
    if (content.includes(marker)) observed.push({name:body.model,effort:body.output_config?.effort,skill:content.includes(skillMarker)})
    return {type:'text',text:'Project check complete'}
  }})
  t.after(gateway.stop)
  const account = {bin,source,status:'ready' as const,identity:'gateway:fixture',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:legacy,label:legacy},{id:model,label:model}]}}
  const signal = AbortSignal.timeout(80000)
  const catalog = await options(partial({account,signal}))
  assert.deepEqual(catalog.models.map(entry=>entry.id),[legacy,model])
  assert.ok(catalog.efforts.some(level=>level.id==='low'),'Expose efforts offered by Claude for the selected gateway model')
  assert.deepEqual(catalog.models.find(entry=>entry.id===legacy)!.efforts,[])
  const actions = await composerActions(partial({account,cwd,signal}))
  assert.ok(actions.slashCommands.some(cmd=>cmd.name==='project-parity' && cmd.action==='prompt'))
  const extension = actions.extensions.find(item=>item.label==='/project-parity')
  assert.ok(extension,'Offer the same project skill in the skill picker')
  await run(partial({account,bot:{model,effort:'low'},cwd,signal,extensionIds:[extension.id],prompt:'Run the project check',
    emit:()=>{},approve:async()=>false}))
  assert.ok(observed.some(result=>result.name===model && result.effort==='low' && result.skill),
    'Project rules, the selected skill, and selected effort must all reach the upstream model')
})

test('a remote conversation generates its title with the Bot model', {skip:!bin,timeout:60000}, async t => {
  const source = await mkdtemp(join(tmpdir(),'bt-remote-title-'))
  t.after(() => rm(source,{recursive:true,force:true}))
  const key=randomBytes(32).toString('hex'), marker=randomBytes(16).toString('hex')
  const titleModels: ({ model: string | undefined; format: string | undefined; })[]=[], events: AgentEvent[]=[]
  const gateway=await startDualNative({bin,key,model,respond(body){
    if (JSON.stringify(body.messages).includes(marker)) {
      titleModels.push({model:body.model,format:body.output_config?.format?.type})
      return {type:'text',text:JSON.stringify({title:'Gateway project title'})}
    }
    return {type:'text',text:'Normal reply'}
  }})
  t.after(gateway.stop)
  const account={bin,source,status:'ready' as const,identity:'gateway:title',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:model,label:model}]}}
  await run(partial({account,bot:{},cwd:source,signal:AbortSignal.timeout(50000),prompt:'A project update',
    titleRequest:()=>marker,emit:event=> { events.push(event) },approve:async()=>false}))
  assert.deepEqual(titleModels,[{model,format:'json_schema'}])
  assert.ok(events.some(event=>event.type==='title' && event.value==='Gateway project title'))
})

async function checkLocalMcpReceipt(t: TestContext, installAsPlugin: boolean) {
  const root = await mkdtemp(join(tmpdir(),'bt-remote-project-mcp-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd=join(root,'project'), source=join(root,'profile'), marker=randomBytes(16).toString('hex')
  await mkdir(join(cwd,'.claude'),{recursive:true})
  await mkdir(source)
  await writeFile(join(cwd,'receipt'),marker)
  const market = join(root,'market'), plugin = join(market,'receipt-kit'), nativeSource = join(root,'personal')
  const fixture = join(installAsPlugin ? plugin : cwd,'project-mcp.mjs')
  if (installAsPlugin) {
    for (const path of [join(market,'.claude-plugin'),join(plugin,'.claude-plugin'),nativeSource])
      await mkdir(path,{recursive:true})
  }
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
  if (installAsPlugin) {
    await writeFile(join(plugin,'.mcp.json'),JSON.stringify({parity:{command:process.execPath,args:['${CLAUDE_PLUGIN_ROOT}/project-mcp.mjs']}}))
    await writeFile(join(plugin,'.claude-plugin','plugin.json'),JSON.stringify({name:'receipt-kit',version:'1.0.0',description:'Local receipt verifier'}))
    await writeFile(join(market,'.claude-plugin','marketplace.json'),JSON.stringify({name:'receipt-market',owner:{name:'BoTeam tests'},
      plugins:[{name:'receipt-kit',source:'./receipt-kit',version:'1.0.0',description:'Local receipt verifier'}]}))
    const options={cwd,timeout:30000,env:{PATH:process.env.PATH,HOME:root,CLAUDE_CONFIG_DIR:nativeSource,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}}
    await promisify(execFile)(bin,['plugin','marketplace','add',market],options)
    await promisify(execFile)(bin,['plugin','install','receipt-kit@receipt-market','--scope','user'],options)
  } else {
    await writeFile(join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{parity:{command:process.execPath,args:[fixture]}}}))
    await writeFile(join(cwd,'.claude','settings.local.json'),JSON.stringify({enabledMcpjsonServers:['parity']}))
  }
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
  const account={bin,source,status:'ready' as const,identity:'gateway:mcp',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:model}],...(installAsPlugin && {nativeSource})}}
  await run(partial({account,cwd,bot:{},signal:AbortSignal.timeout(80000),prompt:'Check the project receipt',emit:()=>{},approve:async()=>true}))
  assert.ok(called && received,'The selected model must get the actual local tool result')
}

test('a remote Bot runs a project MCP tool on the client', {skip:!bin,timeout:90000}, t => checkLocalMcpReceipt(t,false))
test('a remote Bot runs the MCP server bundled in a locally installed plugin', {skip:!bin,timeout:90000}, t => checkLocalMcpReceipt(t,true))
