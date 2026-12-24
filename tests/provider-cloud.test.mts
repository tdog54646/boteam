import { test,type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,realpath,rm,writeFile,readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as agy from '../desktop/adapters/antigravity.mts'
import { exportWorkspaceBackup, stageWorkspaceRestore, applyWorkspaceRestore } from '../desktop/settings-data.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { partial } from './fixtures/partial.mts'
import { nextAccount } from '../desktop/account-switch.mts'
import type { AntigravityAccess } from '../shared/provider-accounts.mts'

const key='test-gemini-example-secret'
async function fixture(t:TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-cloud-')))
  const logins: (AntigravityAccess|undefined)[]=[]
  const storage={isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'gnome_libsecret' as const,
    encryptString:(value:string)=>Buffer.from([...value].reverse().join('')),
    decryptString:(value:Buffer)=>[...value.toString()].reverse().join('')}
  let accepted=true
  const adapter=fixtureAdapter({
    async login({cloud}) {logins.push(cloud);if (!accepted) throw new Error('rejected '+key)},
    async terminal({account}) {return {env:{GEMINI_API_KEY:account.cloud?.key},command:account.bin,args:[]}},
  })
  const open=()=>new Workspace(partial({root,safeStorage:storage,adapters:{antigravity:adapter},
    locate:async (_provider,source)=>({bin:'/test/agy',source:source || root})}))
  const ws=open()
  t.after(async()=>{if (!ws.closed) await ws.close();await rm(root,{recursive:true,force:true})})
  return {root,ws,open,logins,storage,reject:()=>{accepted=false}}
}
const cloud={method:'gemini-api-key',key,label:'Billing'} as const
const provider='antigravity'
test('an explicit Gemini API connection is protected at rest, available only to its own launches, never a subscription backup',async t=>{
  const {ws,open,logins}=await fixture(t)
  const id=await ws.handle('login',{provider,cloud})
  const api=ws.db.account(id)
  assert.equal(logins[0]?.key,key)
  assert.equal(api.note,'Billing')
  assert.ok(!JSON.stringify([ws.snapshot(),api,ws.db.accounts()]).includes(key))
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:id})
  assert.equal(await ws.handle('agentLaunchAccount',{provider}),id)
  const sys=ws.db.account(await ws.handle('agentLaunchAccount',{provider,systemDefault:true}))
  assert.equal(nextAccount(ws.db,{account:sys,model:'gemini'}),undefined)
  await ws.close()
  const reopened=open()
  try {
    const call=(account:typeof api)=>reopened.adapters[provider]!.terminal!(partial({account,signal:reopened.lifetime.signal}))
    assert.equal((await call(api)).env.GEMINI_API_KEY,key)
    assert.equal((await call(sys)).env.GEMINI_API_KEY,undefined)
    await reopened.handle('removeAccount',{id,onlyUnbound:true})
    await assert.rejects(async()=>call(api))
    assert.equal(reopened.db.get('SELECT 1 FROM antigravity_connections WHERE accountId=?',id),undefined)
  } finally {await reopened.close()}
})
test('enterprise sign-in requires project and location and does not inherit a Gemini API key',async t=>{
  const {ws,logins}=await fixture(t)
  const enterprise={method:'oauth-business',label:'Company',project:'sample-project',location:'us-central1'} as const
  await assert.rejects(ws.handle('login',{provider,cloud:{...enterprise,location:''}}))
  await assert.rejects(ws.handle('login',{provider,cloud:{...enterprise,project:'http://localhost'}}))
  await assert.rejects(ws.handle('login',{provider,cloud:{...enterprise,key}}))
  await assert.rejects(ws.handle('login',{provider:'codex',cloud}))
  assert.equal(logins.length,0)
  const id=await ws.handle('login',{provider,cloud:enterprise})
  assert.equal(ws.db.account(id).sourceKind,'oauth-business')
  assert.equal(logins[0]?.project,enterprise.project)
  assert.equal(logins[0]?.key,undefined)
})
test('failed authorization and unavailable protected storage leave no billing profile behind',async t=>{
  const {ws,logins,storage,reject}=await fixture(t)
  storage.isEncryptionAvailable=()=>false
  await assert.rejects(ws.handle('login',{provider,cloud}))
  assert.equal(logins.length,0)
  storage.isEncryptionAvailable=()=>true
  reject()
  await assert.rejects(ws.handle('login',{provider,cloud}),(e:Error)=>!e.message.includes(key))
  assert.equal(ws.db.accounts().length,0)
})

test('the isolated agy launch selects the intended billing provider and never writes the key into its native settings',
  {skip:process.platform!=='darwin'},async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-agy-key-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const bin=join(root,'agy')
  await writeFile(bin,`#!${process.execPath}
const readline=require('node:readline')
const fs=require('node:fs')
const settings=JSON.parse(fs.readFileSync(process.env.HOME+'/.gemini/antigravity-cli/settings.json','utf8'))
const auth=settings.auth.type
if(auth!=='gemini-api-key' || settings.modelProvider!=='gemini' || !process.env.GEMINI_API_KEY || process.argv.join(' ').includes(process.env.GEMINI_API_KEY)) process.exit(31)
readline.createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  let result={}
  if(method==='initialize') result={protocolVersion:1,agentInfo:{name:'Antigravity ACP Server'},authMethods:[{id:auth}],agentCapabilities:{}}
  if(method==='session/new') result={sessionId:'8643e28e-d42b-4bee-8316-e211e8555b16'}
  if(method==='session/prompt') process.exit(32)
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
})
`,{mode:0o700})
  const signal=new AbortController().signal
  const profiles=await mkdtemp(join(root,'profiles-'))
  const source=await mkdtemp(join(profiles,'profile-'))
  let accept=false
  const calls:{url:string;headers:Headers;body:unknown;redirect?:string}[]=[]
  t.mock.method(globalThis,'fetch',async(url:string,init:RequestInit)=>{
    calls.push({url,headers:new Headers(init.headers),body:init.body,redirect:init.redirect})
    return accept ? Response.json({models:[{name:'models/gemini-test'}]}) : Response.json({error:key},{status:403})
  })
  const rejected=await mkdtemp(join(profiles,'profile-'))
  await assert.rejects(agy.login({bin,source:rejected,cloud,openUrl:()=>assert.fail(),signal}),
    (error:Error)=>!error.message.includes(key))
  accept=true
  await agy.login({bin,source,cloud,openUrl:()=>assert.fail('no browser for API keys'),signal})
  assert.equal(calls.length,2)
  for (const call of calls) {
    assert.equal(call.url,'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1')
    assert.equal(call.headers.get('x-goog-api-key'),key)
    assert.equal(call.redirect,'error')
    assert.equal(call.body,undefined)
  }
  const settingsPath=join(source,'.gemini','antigravity-cli','settings.json')
  const raw=await readFile(settingsPath,'utf8')
  assert.ok(!raw.includes(key))
  assert.equal(JSON.parse(raw).auth.type,cloud.method)
  const account={id:'a',identity:'agy-cloud:a',bin,provider,source,managed:true,status:'ready',sourceKind:cloud.method,cloud} as const
  const terminal=()=>agy.terminal(partial({account,args:[],signal}))
  assert.equal((await terminal()).env.GEMINI_API_KEY,key)
  await writeFile(settingsPath,JSON.stringify({auth:{type:'oauth-personal'}}))
  await assert.rejects(terminal())
})

test('backups exclude account settings and sealed bytes, only the same device can retain its own connection',async t=>{
  const {ws,root,open}=await fixture(t)
  const target=await fixture(t)
  const id=await ws.handle('login',{provider,cloud})
  const saved=ws.db.get<{sealed:Uint8Array}>('SELECT sealed FROM antigravity_connections WHERE accountId=?',id)!
  await ws.handle('configureProviderAccounts',{action:'select',provider,accountId:id})
  await ws.handle('configureProviderAccounts',{action:'automatic',enabled:true})
  const folder=await realpath(await mkdtemp(join(tmpdir(),'boteam-protected-export-')))
  t.after(()=>rm(folder,{recursive:true,force:true}))
  const file=join(folder,'workspace.boteam')
  const marker='fixture-usage-credential'
  ws.db.run('INSERT INTO provider_usage_credentials(provider,auth,sealed) VALUES(?,?,?)','deepseek','key',Buffer.from(marker))
  await ws.close()
  await target.ws.close()
  await exportWorkspaceBackup(root,file)
  const archive=await readFile(file)
  assert.ok(!archive.includes(marker) && !archive.includes(Buffer.from(saved.sealed)) && !archive.includes(key))
  assert.ok(!archive.includes('provider-accounts'))
  for (const path of [root,target.root]) {
    await stageWorkspaceRestore(path,file)
    await applyWorkspaceRestore(path)
  }
  const local=open(),remote=target.open()
  try {
    const api=local.db.account(id)
    const call=await local.adapters[provider]!.terminal!(partial({account:api,signal:local.lifetime.signal}))
    assert.equal(call.env.GEMINI_API_KEY,key)
    assert.equal(Buffer.from(local.db.get<{sealed:Uint8Array}>('SELECT sealed FROM provider_usage_credentials WHERE provider=?','deepseek')!.sealed).toString(),marker)
    assert.equal(remote.db.account(id).status,'login')
    assert.equal(remote.db.account(id).sourceKind,cloud.method)
    assert.equal(remote.db.get('SELECT 1 FROM antigravity_connections'),undefined)
    assert.equal(remote.db.get('SELECT 1 FROM provider_usage_credentials'),undefined)
    assert.equal(remote.snapshot().agentSettings.providerAccounts?.automatic,false)
    assert.equal(await remote.handle('login',{provider,accountId:id,cloud}),id)
  } finally {await local.close();await remote.close()}
})
