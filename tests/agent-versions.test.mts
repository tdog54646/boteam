import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { agentCatalog, agentUpdater } from '../shared/agent-catalog.mts'
import { probeAgentVersion } from '../desktop/agent-versions.mts'

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(),'boteam-versions-')))
  t.after(() => rm(dir,{recursive:true,force:true}))
  async function cli(output: unknown, file = join(dir,'agent'), legacyVersion = '') {
    await writeFile(file, '#!' + process.execPath + '\n' + [
      'const key=process.argv.slice(2).join(" ");',
      'const allowed=' + JSON.stringify({'--version':output,version:legacyVersion}) + ';',
      'if (!Object.hasOwn(allowed,key)) process.exit(46);',
      'console.log(allowed[key]);',
    ].join('\n'),{mode:0o700})
    return file
  }
  return {dir,cli}
}
const json = (data: unknown) => Response.json(data)

test('uses the release feed for every catalog updater and both OpenCode major versions', async t => {
  const {cli,dir} = await fixture(t)
  const feeds = {
    grok:'@xai-official/grok', copilot:'@github/copilot', opencode:'opencode-ai', opencode2:'@opencode/cli',
    'mimo-code':'@mimo-ai/cli', omp:'@oh-my-pi/pi-coding-agent', aug:'@augmentcode/auggie',
    kilo:'@kilocode/cli', kimi:'@moonshot-ai/kimi-code', 'qwen-code':'@qwen-code/qwen-code', codebuddy:'@tencent-ai/codebuddy-code',
  }
  const covered = new Set(['hermes','claude','claude-agent-teams'])
  await Promise.all(Object.entries(feeds).map(async ([id,pkg])=>{
    const bin = await cli('1.2.3',join(dir,id))
    let url
    const check = await probeAgentVersion(id,bin,{fetch:async u => {url=u; return json({version:'2.0.1'})}})
    assert.equal(url,'https://registry.npmjs.org/'+pkg.replace('/','%2f')+'/latest')
    assert.deepEqual(check,{installed:'1.2.3',latest:'2.0.1',available:true})
    covered.add(id)
  }))
  const bin = await cli('2.0.2')
  const openCode = await probeAgentVersion('opencode',bin,{fetch:async url=>{
    assert.ok(typeof url === 'string')
    assert.match(url,/@opencode%2fcli\/latest$/); return json({version:'2.0.1'})
  }})
  assert.equal(openCode.available,false)
  for(const [id,repo,prefix] of [['codex','openai/codex','rust-v'],['goose','aaif-goose/goose','v']]){
    const check = await probeAgentVersion(id!,bin,{fetch:async url=>{
      assert.equal(url,'https://api.github.com/repos/'+repo+'/releases/latest')
      return json({tag_name:prefix+'2.1.0'})
    }})
    assert.equal(check.latest,'2.1.0')
    covered.add(id!)
  }
  for(const id of ['devin','cursor']){
    const installed = id==='cursor'?'2026.02.28-abc1234':'2.0.2'
    const latest = id==='cursor'?'2026.02.28':'2.0.3'
    const check=await probeAgentVersion(id,await cli(installed),{fetch:async url=>{
      assert.equal(url,'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json')
      return json({agents:[{id:'irrelevant',version:'5.0.0'},{id,version:latest}]})
    }})
    assert.deepEqual(check,{installed,latest,available:id==='devin'})
    covered.add(id)
  }
  const agy = await probeAgentVersion('antigravity',await cli('Antigravity CLI 1.2.0'),{fetch:async url=>{
    assert.ok(typeof url === 'string')
    assert.match(url,/^https:\/\/antigravity-cli-auto-updater-974169037036\.us-central1\.run\.app\/manifests\/(darwin|linux|windows)_(amd64|arm64)(_musl)?\.json$/)
    return json({version:'1.2.1'})
  }})
  assert.equal(agy.available,true)
  covered.add('antigravity')
  assert.deepEqual(covered,new Set(agentCatalog.filter(a=>agentUpdater(a.id)).map(a=>a.id)))
})

test('Claude and Teams share the configured channel, package-managed stable casks use stable',async t=>{
  const {cli,dir}=await fixture(t)
  const key=process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR=dir
  t.after(()=>{if (key===undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR=key})
  const bin=await cli('2.1.3 (Claude Code)')
  const check=(id: string,bin: string,channel: string)=>probeAgentVersion(id,bin,{fetch:async url=>{
    assert.equal(url,'https://downloads.claude.ai/claude-code-releases/'+channel)
    return new Response('2.1.3\n')
  }})
  await writeFile(join(dir,'settings.json'),'{"autoUpdatesChannel":"stable"}')
  assert.equal((await check('claude',bin,'stable')).available,false)
  await writeFile(join(dir,'settings.json'),'{"autoUpdatesChannel":"latest"}')
  assert.equal((await check('claude-agent-teams',bin,'latest')).available,false)
  const cask=join(dir,'Caskroom','claude-code','2.1.3')
  await mkdir(cask,{recursive:true})
  assert.equal((await check('claude',await cli('2.1.3',join(cask,'claude')),'stable')).available,false)
})

test('GitHub rate limits fall back only to official stable release redirects; bundled Codex is excluded',async t=>{
  const {cli,dir}=await fixture(t)
  const bin=await cli('codex-cli 1.2.2')
  const check=(location: string)=>probeAgentVersion('codex',bin,{fetch:async (url,opts)=>{
    assert.ok(typeof url === 'string')
    if (url.includes('api.github.com')) return new Response(null,{status:403})
    assert.equal(opts!.redirect,'manual')
    return new Response(null,{status:302,headers:{location}})
  }})
  assert.equal((await check('/openai/codex/releases/tag/rust-v1.2.3')).available,true)
  for(const url of ['https://invalid.test/openai/codex/releases/tag/rust-v1.2.3','/other/codex/releases/tag/rust-v1.2.3','/openai/codex/releases/tag/changelog','/openai/codex/releases/tag/rust-v1.2.3-alpha.1']){
    assert.equal((await check(url)).available,null)
  }
  const app=join(dir,'Codex.app','Contents','Resources')
  await mkdir(app,{recursive:true})
  let calls=0
  assert.deepEqual(await probeAgentVersion('codex',await cli('1.2.2',join(app,'codex')),{fetch:async()=>{calls++; return new Response()}}),
    {installed:'1.2.2',latest:null,available:null})
  assert.equal(calls,0)
})

test('prereleases compare numerically, build metadata is ignored and uncertain values stay unknown',async t=>{
  const {cli}=await fixture(t)
  for (const [output,latest,available] of [
    ['1.2.3-rc.9','1.2.3-rc.10',true],['1.2.3-rc.1','1.2.3',true],['1.2.3','1.2.3-rc.1',false],
    ['1.0.0+build.99','1.0.0+build.1',false],['999.0.0','1.20.0',false],['1.0.0','invalid',null],
    ['underlying node 20.0.0','2.0.0',null],['1.2.3\n1.3.4','2.0.0',null],
  ]){
    assert.equal((await probeAgentVersion('grok',await cli(output),{fetch:async()=>json({version:latest})})).available,available)
  }
  const bin=await cli('Grok 1.2.3')
  assert.deepEqual(await probeAgentVersion('grok',bin,{fetch:async()=>{throw new Error('offline')}}),{installed:'1.2.3',latest:null,available:null})
  assert.deepEqual(await probeAgentVersion('grok',bin,{signal:AbortSignal.abort()}),{installed:null,latest:null,available:null})
  assert.equal((await probeAgentVersion('openclaw',bin)).available,null)
})

test('Hermes uses its own version status and compares stable tags only for confirmed official installs',async t=>{
  const {dir,cli}=await fixture(t)
  const previous=process.env.HERMES_HOME
  process.env.HERMES_HOME=dir
  t.after(()=>{if(previous===undefined) delete process.env.HERMES_HOME;else process.env.HERMES_HOME=previous})
  const git=(...args: string[])=>execFileSync('git',args,{cwd:dir,stdio:'ignore'})
  git('init','-q')
  git('-c','user.name=fixture','-c','user.email=tests@example.invalid','commit','--allow-empty','-m','fixture')
  git('tag','v0.20.0')
  git('remote','add','origin','https://github.com/NousResearch/hermes-agent.git')
  await mkdir(join(dir,'hermes_cli'))
  await writeFile(join(dir,'hermes_cli','update_channel.py'),'')
  const header='Hermes Agent v0.20.0 (2026.10.12)\nInstall directory: '+dir+'\nPython: 3.11.4'
  const fetch=async()=>json({tag_name:'v0.23.5'})
  const check=async(output: string,sub?: string)=>probeAgentVersion('hermes',await cli(output,join(dir,'hermes'),sub),{fetch})
  assert.deepEqual(await check(header),{installed:'0.20.0',latest:'0.23.5',available:true})
  await writeFile(join(dir,'config.yaml'),'update:\n  installs: {}\n')
  assert.equal((await check(header)).available,null)
  assert.equal((await check(header+'\nUp to date')).available,false)
  assert.equal((await check(header+"\nRun 'hermes version' for update status.","Update available: 5 commits behind — run 'hermes update'")).available,true)
  git('remote','set-url','origin','https://github.com/another/fork')
  assert.equal((await check(header)).available,null)
  assert.equal((await check(header.replace('Hermes Agent','SupperAgent'))).available,null)
})
