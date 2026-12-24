import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { partial } from './fixtures/partial.mts'
import { parseProviderUsage } from '../desktop/provider-usage/parsers.mts'
import { readCopilotCache } from '../desktop/provider-usage/local.mts'
import type { UsageProvider } from '../shared/provider-usage.mts'

const resetsAt=Date.now()+86400000
const examples: [UsageProvider,unknown,number[]][] = [
  ['grok',{status:'ok',usedPercent:34,period:'week',resetsAt:new Date(resetsAt).toISOString()},[34]],
  ['opencode-go',{usage:{rolling:{percent:12},weekly:{percent:88},monthly:{percent:31}}},[12,88,31]],
  ['opencode-go',{access:{meters:{fiveHour:{usedMicroCents:55,limitMicroCents:100},week:{usedMicroCents:6,limitMicroCents:20}}}},[55,30]],
  ['minimax',{model_remains:[{model_name:'MiniMax-M3',current_interval_remaining_percent:'87%',end_time:resetsAt,
    current_weekly_used_percent:'30%',current_weekly_total_percent:'120%'}]},[13,25]],
  ['cursor',{billingCycleEnd:resetsAt,individualUsage:{plan:{totalPercentUsed:20},onDemand:{used:6,limit:15}}},[20,40]],
  ['copilot',{quota_snapshots:{premium_interactions:{percent_remaining:75},chat:{unlimited:true}}},[25]],
  ['mistral-vibe',{vibe_budget:{initial_budget:'300',usage_percentage:'42.5',reset_at:new Date(resetsAt).toISOString()}},[42.5]],
  ['zcode',{data:{limits:[{type:'TOKENS_LIMIT',unit:3,number:5,usage:100,currentValue:75,nextResetTime:resetsAt}]}},[75]],
  ['kimi',{usage:{limit:'100',remaining:'45'},limits:[{window:{duration:5,timeUnit:'HOUR'},detail:{limit:40,used:8}}]},[55,20]],
  ['muse',{schemaVersion:1,allowance:{window:{usedPercent:2},weekly:{usedPercent:101}}},[2,100]],
  ['gemini',{buckets:[{modelId:'gemini-3-pro',remainingFraction:0.82,resetTime:new Date(resetsAt).toISOString()}]},[18]],
]
for (const [provider,data,expected] of examples) test('reads native or API meters for '+provider,()=>{
  assert.deepEqual(parseProviderUsage(provider,data)?.windows.map(w=>w.used),expected)
  for (const invalid of [{},null,[],{usage:{}},{error:'service unavailable'}]) assert.equal(parseProviderUsage(provider,invalid),null)
})
test('balances preserve currencies and missing or negative subscription counters never read as zero use',()=>{
  assert.deepEqual(parseProviderUsage('deepseek',{is_available:true,balance_infos:[
    {currency:'CNY',total_balance:'12.50'},{currency:'USD',total_balance:'0.00'},
  ]})?.balances,['CNY 12.50','USD 0.00'])
  assert.equal(parseProviderUsage('minimax',{model_remains:[{current_interval_used_percent:'-1%'}]}),null)
  assert.equal(parseProviderUsage('opencode-go',{usage:{weekly:{percent:'NaN'}}}),null)
})
test('only current Copilot login cache entries are accepted and stale or ambiguous identities stay hidden',()=>{
  const entry = (login:string,at=Date.now())=>({retrievedAt:new Date(at).toISOString(),response:{login,quota_snapshots:{chat:{percent_remaining:57}}}})
  const cache={copilotUserCache:{a:entry('a'),b:entry('b')}}
  assert.equal(readCopilotCache(cache,'b')?.windows[0]?.used,43)
  assert.equal(readCopilotCache(cache),null)
  assert.equal(readCopilotCache(cache,'c'),null)
  assert.equal(readCopilotCache({copilotUserCache:{a:entry('a',0)}}),null)
})

const secret = 'private-test-value'
async function fixture(t:TestContext) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-usage-')))
  const requests: {url:string;headers:Headers;redirect?:string}[]=[]
  let status=200
  const storage = {isEncryptionAvailable:()=>true,getSelectedStorageBackend:()=> 'gnome_libsecret' as const,
    encryptString:(value:string)=>Buffer.from([...value].reverse().join('')),
    decryptString:(value:Buffer)=>[...value.toString()].reverse().join('')}
  const open=()=>new Workspace(partial({root,adapters:{},safeStorage:storage,
    usageFetch:async (url,init)=>{
      requests.push({url:String(url),headers:new Headers(init?.headers),redirect:init?.redirect})
      return Response.json(status===200?{usage:{weekly:{percent:37}},plan:secret}:{error:secret},{status})
    }}))
  const ws=open()
  t.after(async()=>{if(!ws.closed) await ws.close(); await rm(root,{recursive:true,force:true})})
  return {ws,open,requests,storage,respond:(code:number)=>{status=code}}
}
test('device-only usage credentials are checked, sealed, never returned and removable after restart',async t=>{
  const {ws,open,requests,respond}=await fixture(t)
  const provider = 'opencode-go'
  const save=()=>ws.handle('providerUsage',{action:'save',provider,auth:'key',secret})
  const entry = await save()
  assert.equal(entry.status,'ready')
  assert.equal(entry.windows[0]?.used,37)
  assert.equal(requests[0]?.url,'https://opencode.ai/inference/go/v1/usage')
  assert.equal(requests[0]?.headers.get('Authorization'),'Bearer '+secret)
  assert.equal(requests[0]?.redirect,'error')
  assert.ok(!JSON.stringify([entry,ws.snapshot(),await ws.handle('providerUsageList')]).includes(secret))
  respond(401)
  await assert.rejects(save(),(e:Error)=>!e.message.includes(secret))
  await ws.close()
  const restarted = open()
  try {
    const read=await restarted.handle('providerUsage',{action:'refresh',provider})
    assert.equal(read.status,'expired')
    assert.ok(!JSON.stringify(read).includes(secret))
    const cleared=await restarted.handle('providerUsage',{action:'clear',provider})
    assert.equal(cleared.status,'unconfigured')
    assert.equal((await restarted.handle('providerUsage',{action:'refresh',provider})).status,'unconfigured')
    assert.equal(requests.length,3)
  } finally {await restarted.close()}
})
test('rejects arbitrary origins, foreign credential types, invalid headers and insecure storage before opening any connection',async t=>{
  const {ws,requests,storage}=await fixture(t)
  const input = {action:'save',provider:'opencode-go',auth:'key',secret} as const
  for (const invalid of [{provider:'__proto__'},{auth:'unknown'},{region:'https://invalid.example'},
      {url:'http://localhost/'},{secret:'malformed\nheader'},{workspace:'../path'},{provider:'grok'}])
    await assert.rejects(ws.handle('providerUsage',{...input,...invalid} as never))
  storage.isEncryptionAvailable=()=>false
  await assert.rejects(ws.handle('providerUsage',input))
  assert.equal(requests.length,0)
})

test('usage via an environment variable is opt-in, pinned to the provider, re-read after rotation and never copied into storage',async t=>{
  const {ws,requests}=await fixture(t)
  const old=process.env.OPENCODE_API_KEY
  t.after(()=>{if (old===undefined) delete process.env.OPENCODE_API_KEY;else process.env.OPENCODE_API_KEY=old})
  const provider='opencode-go'
  process.env.OPENCODE_API_KEY=secret
  assert.equal((await ws.handle('providerUsage',{action:'refresh',provider})).status,'unconfigured')
  assert.equal(requests.length,0)
  const reading=await ws.handle('providerUsage',{action:'save',provider,auth:'environment'})
  assert.equal(requests[0]?.headers.get('Authorization'),'Bearer '+secret)
  assert.equal(reading.status,'ready')
  assert.ok(!JSON.stringify(reading).includes(secret))
  const {sealed}=ws.db.get<{sealed:Uint8Array}>('SELECT sealed FROM provider_usage_credentials WHERE provider=?',provider)!
  assert.ok(![...Buffer.from(sealed).toString()].reverse().join('').includes(secret))
  process.env.OPENCODE_API_KEY='different-test-key'
  await ws.handle('providerUsage',{action:'refresh',provider})
  assert.equal(requests[1]?.headers.get('Authorization'),'Bearer different-test-key')
  delete process.env.OPENCODE_API_KEY
  assert.equal((await ws.handle('providerUsage',{action:'refresh',provider})).status,'expired')
  for (const extra of [{secret},{provider:'cursor'},{variable:'PATH'}])
    await assert.rejects(ws.handle('providerUsage',{action:'save',provider,auth:'environment',...extra} as never))
  assert.equal(requests.length,2)
})

test('Copilot handles plans without an allowance and exhausted organization budgets',()=>{
  const read=(premium_interactions:unknown)=>parseProviderUsage('copilot',{quota_snapshots:{premium_interactions}})
  assert.equal(read({entitlement:0,percent_remaining:0}),null)
  assert.equal(read({unlimited:true,has_quota:false,percent_remaining:100})?.windows[0]?.used,100)
})

test('Copilot refresh pins the host and accepts only the matching login, with the correct cached reading as fallback',
  {skip:process.platform==='win32'},async t=>{
  const {resolveCopilotUsage}=await import('../desktop/provider-usage/local.mts')
  const dir=await mkdtemp(join(tmpdir(),'boteam-gh-usage-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const bin=join(dir,'gh')
  await writeFile(bin,`#!/bin/sh
set -eu
[ "$*" = "api --hostname github.com /copilot_internal/user" ]
[ "$GH_PROMPT_DISABLED" = "1" ]
printf '%s\\n' '{"login":"Member","quota_snapshots":{"premium_interactions":{"percent_remaining":25}}}'
`,{mode:0o700})
  const signal=new AbortController().signal
  assert.equal(await resolveCopilotUsage(undefined,null,signal,bin),null)
  const fresh=await resolveCopilotUsage('member',null,signal,bin)
  assert.equal(fresh?.windows[0]?.used,75)
  assert.ok(!fresh?.cached)
  const cached={login:'other',windows:[{minutes:43200,used:12}],updatedAt:Date.now()}
  const wrong=await resolveCopilotUsage('other',cached,signal,bin)
  assert.equal(wrong?.windows[0]?.used,12)
  assert.equal(wrong?.cached,true)
  assert.equal(await resolveCopilotUsage('other',null,signal,bin),null)
})

test('provider counters match team pools, missing periods, unlimited quotas and rolling window units',()=>{
  assert.deepEqual(parseProviderUsage('cursor',{individualUsage:{
    plan:{enabled:false,totalPercentUsed:0},overall:{enabled:true,totalPercentUsed:27,autoPercentUsed:7,apiPercentUsed:43},
    onDemand:{enabled:false,used:10,limit:10}}})?.windows.map(w=>[w.label,w.used]),[
      ['Plan',27],['Cursor Models',7],['Other Models',43],
    ])
  assert.equal(parseProviderUsage('cursor',{individualUsage:{plan:{enabled:false,totalPercentUsed:0}}}),null)
  assert.equal(parseProviderUsage('grok',{status:'ok',usedPercent:10})?.windows[0]?.minutes,10080)
  assert.equal(parseProviderUsage('grok',{status:'ok',period:'Monthly',usedPercent:10})?.windows[0]?.minutes,43200)
  assert.equal(parseProviderUsage('mistral-vibe',{vibe_budget:{initial_budget:-1,usage_percentage:9}}),null)
  assert.equal(parseProviderUsage('minimax',{model_remains:[{current_interval_used_percent:'12%',current_interval_total_percent:'-1%'}]}),null)
  assert.deepEqual(parseProviderUsage('kimi',{limits:[
    {detail:{used:'5',limit:100}},
    {window:{timeUnit:'TIME_UNIT_SECOND',duration:18000},detail:{remaining:1,limit:4}},
    {window:{timeUnit:'TIME_UNIT_HOUR',duration:'2'},detail:{used:1,limit:2}},
  ]})?.windows.map(w=>[w.minutes,w.used]),[[300,5],[300,75],[120,50]])
})

test('usage-only CLI probes require a real usage command and never opt into installs or pass unrelated service secrets',
  {skip:process.platform==='win32'},async t=>{
    const {cliUsage}=await import('../desktop/provider-usage/local.mts')
    const dir=await mkdtemp(join(tmpdir(),'boteam-cli-usage-'))
    const before=process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY='never-send-to-cli'
    t.after(async()=>{
      if(before===undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY=before
      await rm(dir,{recursive:true,force:true})
    })
    const bin=join(dir,'usage')
    const signal=new AbortController().signal
    const run=async(provider:'grok'|'muse', body:string, help='usage    Show usage')=>{
      await writeFile(bin,'#!/bin/sh\nset -eu\nif [ "$1" = --help ]; then echo "'+help+'";exit 0;fi\n'+
        '[ "$*" = "usage --json" ] && [ -z "${DEEPSEEK_API_KEY:-}" ] || exit 2\n'+body+'\n',{mode:0o700})
      return cliUsage(provider,bin,signal)
    }
    const grok=await run('grok',`printf '%s\\n' 'Update available' '{"status":"ok","usedPercent":96}'`)
    assert.equal(grok?.windows[0]?.used,96)
    const muse=await run('muse',`[ "$MUSE_LOGIN" = 0 ] && [ "$MUSE_LAUNCHER_INSTALL" = 0 ] && [ "$MUSE_NO_AUTO_UPDATE" = 1 ] || exit 3
echo '{"schemaVersion":1,"allowance":{"window":{"usedPercent":12}}}'`)
    assert.equal(muse?.windows[0]?.used,12)
    assert.equal(await run('muse','exit 1','Usage: muse [prompt]'),null)
  })
