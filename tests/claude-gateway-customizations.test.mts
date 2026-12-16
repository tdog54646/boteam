import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { composerActions, run, terminal } from '../desktop/adapters/claude.mts'
import { startDualNative } from './fixtures/claude-gateway-model.mts'

const exec = promisify(execFile)
const bin = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE!, model = 'claude-sonnet-4-6'

async function json(file: string, data: unknown) {
  await mkdir(path.dirname(file),{recursive:true})
  await writeFile(file,JSON.stringify(data))
}
async function skill(base: string, name: string, body: string) {
  const folder=path.join(base,'skills',name)
  await mkdir(folder,{recursive:true})
  await writeFile(path.join(folder,'SKILL.md'),`---\nname: ${name}\ndescription: Verify the installation\n---\n${body}`)
}

test('the gateway runs installed personal and plugin skills with native scope and isolated credentials', {skip:!bin,timeout:90000}, async t => {
  const dir=await mkdtemp(path.join(tmpdir(),'bt-installed-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const personal=path.join(dir,'local-claude'), privateDir=path.join(dir,'gateway-profile'), cwd=path.join(dir,'project')
  await Promise.all([mkdir(privateDir),mkdir(cwd)])
  const receipt=()=>randomBytes(16).toString('hex')
  const userMarker=receipt(), pluginMarker=receipt(), otherMarker=receipt()
  await skill(personal,'user-check',userMarker)
  await skill(cwd+'/.claude','user-check',otherMarker)
  const market=path.join(dir,'market')
  const plugins=['enabled-kit','off-kit','scoped-kit']
  await json(path.join(market,'.claude-plugin','marketplace.json'),{name:'bt-mkt',owner:{name:'fixture'},
    plugins:plugins.map(name=>({name,source:'./'+name}))})
  for (const name of plugins) {
    await json(path.join(market,name,'.claude-plugin','plugin.json'),{name,description:'Fixture',version:'1.0.0'})
    await skill(path.join(market,name),'check','Original installed version')
  }
  const env={HOME:dir,PATH:process.env.PATH,CLAUDE_CONFIG_DIR:personal,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'}
  const install=(...args: string[])=>exec(bin,['plugin',...args],{env,cwd,timeout:15000})
  await install('marketplace','add',market)
  for (const name of plugins) await install('install',name+'@bt-mkt','--scope',name==='scoped-kit'?'local':'user')
  await install('disable','off-kit@bt-mkt','--scope','user')
  // A directory marketplace runs from its live checkout after installation.
  await skill(path.join(market,'enabled-kit'),'check',pluginMarker)
  const settingsFile=path.join(personal,'settings.json')
  const guard=receipt(), original=JSON.parse(await readFile(settingsFile,'utf8'))
  await json(settingsFile,{...original,env:{PRIVATE_USER_SETTING:guard,ANTHROPIC_BASE_URL:'http://127.0.0.1:1'}})
  const savedSettings=await readFile(settingsFile,'utf8')
  const key=receipt(), hits: string[]=[]
  const gateway=await startDualNative({bin,key,model,respond(body){
    const input=JSON.stringify(body.messages)
    for (const marker of [userMarker,pluginMarker,guard]) if (input.includes(marker)) hits.push(marker)
    return {type:'text',text:'Done'}
  }})
  t.after(gateway.stop)
  const account={id:"fixture",bin,source:privateDir,status:'ready' as const,identity:'gateway:fixture',provider:'claude',name:'Fixture',model,
    gateway:{url:gateway.url,key,models:[{id:model,label:model}],nativeSource:personal}}
  const signal=AbortSignal.timeout(80000)
  const actions=await composerActions(partial({account,cwd,signal}))
  assert.deepEqual(actions.activePlugins?.map(p=>p.id).sort(),['enabled-kit@bt-mkt','scoped-kit@bt-mkt'])
  for (const label of ['/user-check','/enabled-kit:check','/scoped-kit:check']) {
    assert.ok(actions.extensions.some(e=>e.label===label),label)
  }
  assert.ok(!actions.slashCommands.some(c=>c.name==='off-kit:check'))
  const itemTool={definition:{name:'bot_item',description:'Read local items',inputSchema:{type:'object'}},
    instructions:'Use the local Bot item tool for project tasks.',call:async ()=>'No items'}
  for (const name of ['user-check','enabled-kit:check']) await run(partial({account,cwd,bot:{model},signal,
    prompt:'Confirm the skill',itemTool,...(name==='user-check' ? {slashCommand:name} : {extensionIds:['claude:/'+name]}),emit:()=>{},approve:async()=>false}))
  assert.ok(hits.includes(userMarker) && hits.includes(pluginMarker) && !hits.includes(guard))
  const program=await terminal({account,bot:{model},cwd,args:[],signal})
  try {
    assert.equal(program.env.CLAUDE_CONFIG_DIR,privateDir)
    assert.ok(!JSON.stringify(program).includes(guard))
    const frame=JSON.stringify({type:'control_request',request_id:'test',request:{subtype:'initialize'}})
    const p=exec(bin,[...program.args,'-p','--input-format','stream-json','--output-format','stream-json','--verbose'],{env:program.env,cwd,timeout:15000})
    p.child.stdin!.end(frame+'\n')
    const {stdout}=await p
    const init=stdout.trim().split('\n').map(l=>JSON.parse(l)).find(m=>m.type==='control_response').response.response
    for(const name of ['user-check','enabled-kit:check','scoped-kit:check']) assert.ok(init.commands.some((c: {name: string})=>c.name===name),name)
  } finally {await program.close!()}
  const elsewhere=await composerActions(partial({account,cwd:dir,signal}))
  assert.deepEqual(elsewhere.activePlugins!.map(p=>p.id),['enabled-kit@bt-mkt'])
  await install('disable','enabled-kit@bt-mkt','--scope','local')
  const disabled=await composerActions(partial({account,cwd,signal}))
  assert.ok(!disabled.slashCommands.some(c=>c.name==='enabled-kit:check'))
  assert.equal(await readFile(settingsFile,'utf8'),savedSettings)
})
