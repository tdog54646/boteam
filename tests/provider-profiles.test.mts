import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile, mkdir, access, symlink } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mts'
import { agentTerminalCommand } from '../desktop/agent-terminal.mts'
import { profileUsageStop } from '../desktop/adapters/usage-limit-stop.mts'
import { PanelTerminals, releaseTerminalProgram } from '../desktop/panel-terminals.mts'
import { structuredCliLaunch } from '../desktop/adapters/structured-cli.mts'
import { localAgentAdapters } from '../desktop/adapters/local-agents.mts'
import { startProfileLogin, profileLoginScope } from '../desktop/provider-profile-login.mts'
import { checkProfile, profileEnvironment } from '../desktop/provider-profiles.mts'
import { partial } from './fixtures/partial.mts'

async function fixture(t:TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'bt-test-profiles-')))
  const terminals=new PanelTerminals()
  const bin=join(root,'fake-devin')
  await writeFile(bin,`#!/bin/sh
set -eu
[ "$*" = 'auth login --force-manual-token-flow' ]
[ -n "$XDG_STATE_HOME" ]
[ -n "$XDG_DATA_HOME" ]
mkdir -p "$XDG_DATA_HOME/devin"
printf '%s\\n' 'windsurf_api_key = "fake-private-token"' > "$XDG_DATA_HOME/devin/credentials.toml"
`,{mode:0o700})
  const ws=new Workspace(partial({
    root,adapters:{...localAgentAdapters},locate:async provider=>({source:root,bin:provider==='devin'?bin:null}),
  }))
  t.after(async()=>{terminals.close();await ws.close();await rm(root,{recursive:true,force:true})})
  async function login(label:string) {
    const {id,profileId}=await startProfileLogin(ws,terminals,{provider:'devin',label})
    const read=()=>terminals.handle('panelTerminalRead',profileLoginScope('devin'),{id})
    for(let i=0;i<200 && !read()?.exited;i++) await delay(10)
    assert.equal(read()?.code,0)
    terminals.handle('panelTerminalClose',profileLoginScope('devin'),{id})
    return ws.db.account(profileId)
  }
  return {root,terminals,ws,bin,login}
}

test('a successful CLI login gets its own data and state and does not change existing chat storage',async t=>{
  const {login,ws}=await fixture(t)
  const a=await login('A'), b=await login('B')
  assert.notEqual(a.id,b.id)
  assert.notEqual(a.source,b.source)
  assert.equal(a.note,'A')
  assert.equal(a.managed,true)
  assert.ok(!JSON.stringify(ws.snapshot()).includes('fake-private-token'))
  const env=structuredCliLaunch('devin','ask',{account:a}).env
  assert.equal(env.XDG_DATA_HOME,join(a.source,'data'))
  assert.equal(env.XDG_STATE_HOME,join(a.source,'state'))
  const pick=(accountId:string)=>ws.handle('configureProviderAccounts',{action:'select',provider:'devin',accountId})
  await pick(a.id)
  const chatId=await ws.handle('createAgentChat',{provider:'devin'})
  ws.db.run('INSERT INTO threads(chatId,botId,accountId,threadId,cwd) VALUES(?,?,?,?,?)',chatId,'agent:devin',a.id,'thread',a.source)
  await pick(b.id)
  assert.equal(ws.scopeActor({chatId}).accountId,a.id)
  assert.equal(ws.snapshot().chats.find(c=>c.id===chatId)?.accountId,a.id)
  assert.equal(await ws.handle('agentLaunchAccount',{provider:'devin'}),b.id)
  await ws.handle('removeAccount',{id:a.id,onlyUnbound:true})
  await assert.rejects(access(a.source))
  assert.equal(ws.scopeActor({chatId}).accountId,b.id)
})

test('a failed sign in, missing CLI, unknown command or bad credential file never registers an account',async t=>{
  const {ws,terminals,bin}=await fixture(t)
  await assert.rejects(startProfileLogin(ws,terminals,{provider:'opencode',label:'x'}))
  await assert.rejects(startProfileLogin(ws,terminals,{provider:'arbitrary',label:'x'} as never))
  await writeFile(bin,'#!/bin/sh\nexit 0\n')
  const {id}=await startProfileLogin(ws,terminals,{provider:'devin',label:'empty'})
  const read=()=>terminals.handle('panelTerminalRead',profileLoginScope('devin'),{id})
  for(let i=0;i<200 && !read()?.exited;i++) await delay(10)
  assert.ok(read()?.exited)
  assert.equal(ws.db.accounts().length,0)
})

test('OpenCode profiles clear inherited auth overrides and validate integration IDs without exporting any credentials',async t=>{
  const {ws,root}=await fixture(t)
  const source=await ws.accounts.privateDir()
  const overrides=profileEnvironment('opencode',source)
  assert.equal(overrides.OPENCODE_DB,'opencode.db')
  assert.equal(overrides.OPENCODE_AUTH_CONTENT,'')
  const dir=join(source,'data','opencode')
  await mkdir(dir,{recursive:true})
  const file=join(dir,'opencode.db')
  const db=new DatabaseSync(file)
  db.exec('CREATE TABLE credential(integration_id TEXT,value TEXT);CREATE TABLE session(id TEXT);')
  db.prepare('INSERT INTO credential VALUES(?,?)').run('anthropic',JSON.stringify({type:'key',key:'fake-private-token'}))
  db.close()
  assert.deepEqual(await checkProfile('opencode',source,true),['anthropic'])
  const db2=new DatabaseSync(file)
  db2.exec("INSERT INTO session VALUES('someone-elses-conversation')")
  db2.close()
  await assert.rejects(checkProfile('opencode',source,true))
  const target=join(root,'external')
  await writeFile(target,'windsurf_api_key="x"')
  await mkdir(join(source,'data','devin'))
  await symlink(target,join(source,'data','devin','credentials.toml'))
  await assert.rejects(checkProfile('devin',source,true))
})

test('terminals launch against the private profile and hold it until closed',async t=>{
  const {ws,login,root}=await fixture(t)
  const a=await login('one')
  await ws.handle('configureProviderAccounts',{action:'select',provider:'devin',accountId:a.id})
  const chatId=await ws.handle('createLocalAgentTerminal',{provider:'devin'})
  const program=await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
  assert.ok('env' in program)
  try {
    assert.equal(program.env.XDG_DATA_HOME,join(a.source,'data'))
    await assert.rejects(ws.handle('removeAccount',{id:a.id,onlyUnbound:true}))
  } finally {await releaseTerminalProgram(program)}
})

test('model provider cutoffs are distinct from billing errors, prompt text and generic transport errors',()=>{
  const now=Date.UTC(2026,10,10,12)
  assert.equal(profileUsageStop('devin',{message:'Your weekly usage quota has been exhausted. Resets in 1h 2m 5s'},now)?.resetsAt,now+3725000)
  assert.equal(profileUsageStop('devin',{message:'Reached free model rate limit, resets at 12:05 UTC'},now)?.resetsAt,now+360000)
  assert.equal(profileUsageStop('devin',{message:'HTTP 429 Too Many Requests'},now),null)
  assert.equal(profileUsageStop('opencode',{message:'quota exhausted'},now),null)
  assert.equal(profileUsageStop('opencode',{message:'Payment required',data:{errorName:'provider.quota',status:402}},now),null)
  assert.equal(profileUsageStop('opencode',{message:'Insufficient balance',data:{errorName:'provider.rate-limit'}},now),null)
  assert.equal(profileUsageStop('opencode',{message:'Busy',data:{errorName:'provider.transport',status:429}},now),null)
  assert.equal(profileUsageStop('opencode',{message:'Limit',data:{errorName:'provider.quota',retryAfterMs:2000}},now)?.resetsAt,now+2000)
})

test('a private profile limit moves new chats only, leaving the current thread and reply on their original store',async t=>{
  const {login,ws}=await fixture(t)
  const a=await login('A'), b=await login('B')
  const provider='devin'
  const adapter=ws.accounts.adapter(provider)
  let attempts=0
  // Override only the isolated workspace, never the process-wide local adapter.
  const run:typeof adapter.run=async task=>{
    attempts++
    await task.emit({type:'identity',key:task.account.identity,value:'Test login'})
    await task.emit({type:'session',value:'test-thread'})
    throw profileUsageStop(provider,{message:'Reached free model rate limit, resets in 10m'})
  }
  const original=ws.adapters[provider]!
  ws.adapters[provider]={...original,run}
  t.after(()=>{ws.adapters[provider]=original})
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:a.id})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const chatId=await ws.handle('createAgentChat',{provider})
  await ws.handle('send',{chatId,text:'Do not replay'})
  for (let i=0;i<150 && (ws.running.size || !ws.snapshot().tasks.some(row=>row.status==='quota'));i++) await delay(10)
  const task=ws.snapshot().tasks.find(t=>t.chatId===chatId)
  assert.equal(task?.status,'quota')
  assert.equal(attempts,1)
  assert.equal(task.accountId,a.id)
  assert.equal(task.usageLimit?.next,undefined)
  assert.equal(ws.scopeActor({chatId}).accountId,a.id)
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),b.id)
})

test('isolated profile launches cannot be redirected by inherited credentials, shared daemons or configuration',async t=>{
  const {ws,login,root}=await fixture(t)
  const variables=['DEVIN_API_KEY','WINDSURF_API_KEY','OPENAI_API_KEY','OPENCODE_CONFIG_CONTENT','OPENCODE_SERVER_PASSWORD','OPENCODE_AUTH_CONTENT']
  for (const name of variables) {
    const previous=process.env[name]
    t.after(()=>{if (previous===undefined) delete process.env[name];else process.env[name]=previous})
    process.env[name]='ambient-credential'
  }
  const account=await login('Developer')
  const acp=structuredCliLaunch('devin','ask',partial({account,bot:{}}))
  const opencode=structuredCliLaunch('opencode','ask',partial({account:{...account,provider:'opencode'},bot:{}}))
  await ws.handle('configureProviderAccounts',{action:'select',provider:'devin',accountId:account.id})
  const chatId=await ws.handle('createLocalAgentTerminal',{provider:'devin'})
  const program=await agentTerminalCommand(ws,chatId,null,()=>undefined,root)
  assert.ok('env' in program)
  try {
    for (const env of [acp.env,opencode.env,program.env]) {
      for (const name of variables) assert.notEqual(env[name],'ambient-credential',name)
      assert.equal(env.XDG_CONFIG_HOME,join(account.source,'config'))
      assert.equal(env.XDG_CACHE_HOME,join(account.source,'cache'))
    }
    assert.equal(opencode.env.OPENCODE_CONFIG_DIR,join(account.source,'config','opencode'))
  } finally {await releaseTerminalProgram(program)}
})
