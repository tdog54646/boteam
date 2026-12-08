import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Workspace } from '../desktop/workspace.mjs'
import { exportWorkspaceBackup, stageWorkspaceRestore, applyWorkspaceRestore } from '../desktop/settings-data.mjs'

const url = 'http://127.0.0.1:3428'
const deviceKey = 'device-secret-only-for-test-123456789'
const model = 'claude-sonnet-test'
const safeStorage = { isEncryptionAvailable:() => true,
  encryptString:value => Buffer.from(value).reverse(), decryptString:value => Buffer.from(value).reverse().toString() }

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'boteam-device-'))
  const calls=[], seen=[]
  const fetch = async (path, options) => {
    calls.push({path, ...options})
    return Response.json({data:[{id:model,display_name:'Test Sonnet'}]})
  }
  const ws = new Workspace({root,safeStorage,gatewayFetch:fetch,locate:async()=>({bin:'/local/claude',source:'/local/profile'}),
    adapters:{claude:{run:async({account}) => seen.push(account),options:({account}) => {
        const models=account.gateway.models
        return {models,defaultModel:models.find(entry=>entry.id===account.model)?.id,efforts:[]}
      },
      subscription:() => assert.fail('native subscription used')}}})
  t.after(async () => { if (!ws.closed) await ws.close(); await rm(root,{recursive:true,force:true}) })
  return {ws,calls,seen}
}

test('the device key stays encrypted and remote model discovery and runs use one stable binding', async t => {
  const {ws,calls,seen} = await fixture(t)
  const input={name:'Home server',url:url+'/v1/',key:deviceKey,model}
  assert.equal((await ws.handle('claudeGatewayTest',input)).models[0].id,model)
  const {id}=await ws.handle('claudeGatewaySave',input)
  const account=ws.db.account(id)
  assert.equal(account.gatewayUrl,url)
  assert.equal(account.identity,'gateway:'+id)
  assert.equal(account.model,model)
  assert.equal((await stat(account.source)).isDirectory(),true)
  assert.equal(account.bin,'/local/claude')
  assert.ok(!JSON.stringify(ws.snapshot()).includes(deviceKey))
  const saved=ws.db.get('SELECT sealed FROM claude_gateway_credentials WHERE accountId=?',id).sealed
  assert.notEqual(Buffer.from(saved).toString(),deviceKey)
  assert.deepEqual((await ws.botOptions(id,true)).models,[{id:model,label:'Test Sonnet',efforts:[]}])
  assert.ok(calls.every(c => c.path===url+'/v1/models' && c.headers.Authorization==='Bearer '+deviceKey && c.redirect==='error'))
  await ws.adapters.claude.run({account})
  assert.equal(seen[0].gateway.key,deviceKey)
  assert.equal(seen[0].gateway.url,url)
  assert.equal(await ws.adapters.claude.subscription({account}),null)
  assert.deepEqual(await ws.handle('claudeGatewaySave',{id,name:'Renamed',url,model}),{id})
  assert.equal(ws.db.account(id).source,account.source)
  await assert.rejects(ws.handle('claudeGatewayTest',{id,url:'https://elsewhere.test'}),/地址/)
  await assert.rejects(ws.handle('claudeGatewaySave',{...input,id,model:'unknown'}),/模型/)
  await assert.rejects(ws.handle('login',{accountId:id}),/网关|远程/)
  const botId=await ws.saveBot({accountId:id,name:'Gateway bot'},false)
  await assert.rejects(ws.handle('claudeGatewayRemove',{id}),/Bot/)
  assert.equal(ws.bot(botId).archived,0)
  ws.db.run('UPDATE bots SET archived=1 WHERE id=?',botId)
  assert.equal(await ws.handle('claudeGatewayRemove',{id}),true)
  assert.equal(ws.db.get('SELECT accountId FROM claude_gateway_credentials WHERE accountId=?',id),undefined)
})

test('a portable backup carries the gateway address and label but only this device can restore its credential', async t => {
  const {ws}=await fixture(t)
  const {id}=await ws.handle('claudeGatewaySave',{name:'Home server',url,key:deviceKey,model})
  const backup=ws.root+'.boteam'
  t.after(()=>rm(backup,{force:true}))
  await exportWorkspaceBackup(ws.root,backup)
  const archive=new DatabaseSync(backup)
  try {
    assert.equal(archive.prepare("SELECT count(*) AS n FROM records WHERE name='claude_gateway_credentials'").get().n,0)
    const row=JSON.parse(archive.prepare("SELECT cells FROM records WHERE name='accounts'").get().cells)
    const info=JSON.parse(row.info)
    assert.equal(info.gatewayUrl,url)
    assert.equal(info.name,'Home server')
    assert.equal(info.status,'login')
    assert.ok(!('source' in info))
  } finally { archive.close() }
  await ws.close()
  await stageWorkspaceRestore(ws.root,backup)
  await applyWorkspaceRestore(ws.root)
  const restored=new DatabaseSync(join(ws.root,'workspace.sqlite3'))
  try {
    assert.ok(restored.prepare('SELECT sealed FROM claude_gateway_credentials WHERE accountId=?').get(id))
  } finally { restored.close() }
})

test('remote connection rejects unsafe endpoints or invalid authentication before saving', async t => {
  const {ws,calls}=await fixture(t)
  for (const endpoint of ['http://example.com','https://user:password@example.com','https://example.com?token=x'])
    await assert.rejects(ws.handle('claudeGatewayTest',{url:endpoint,key:deviceKey}),/地址|HTTPS/)
  assert.equal(calls.length,0)
  ws.claudeGateways.fetch=async () => new Response(deviceKey,{status:401})
  await assert.rejects(ws.handle('claudeGatewaySave',{name:'Test',url,key:deviceKey,model}),
    e=>/401|密钥/.test(e.message) && !e.message.includes(deviceKey))
  assert.equal(ws.db.all('SELECT id FROM accounts').length,0)
})

test('removing a route upstream does not silently select another default', async t => {
  const {ws}=await fixture(t)
  const {id}=await ws.handle('claudeGatewaySave',{name:'Home',url,key:deviceKey,model})
  ws.claudeGateways.fetch=async () => Response.json({data:[{id:'other'}]})
  const catalog=await ws.botOptions(id,true)
  assert.equal(catalog.defaultModel,undefined)
  assert.equal(catalog.models[0].id,'other')
  assert.equal(ws.db.account(id).model,model)
})

test('remote subscription quota reaches the same desktop refresh action and older gateways report unavailable', async t => {
  const {ws} = await fixture(t)
  const {id} = await ws.handle('claudeGatewaySave',{name:'Usage test',url,key:deviceKey,model})
  ws.adapters.claude.quota = () => assert.fail('A remote quota query must not use the local Claude account')
  const windows = [{minutes:300,remainingPercent:77.5,resetsAt:Date.now()+3600_000,shared:true},
    {minutes:10080,remainingPercent:50}]
  let response = () => Response.json({quota:{scope:'model',model,windows}})
  ws.claudeGateways.fetch = async (path, opts) => {
    const target = new URL(path)
    assert.equal(target.pathname, '/boteam/usage')
    assert.equal(target.searchParams.get('model'),model)
    assert.equal(opts.headers.Authorization,'Bearer '+deviceKey)
    assert.equal(opts.redirect,'error')
    return response()
  }
  const refresh = () => ws.composer.accountQuota({accountId:id,force:true})
  const quota = await refresh()
  assert.equal(quota.scope,'model')
  assert.deepEqual(quota.windows,windows)
  response = () => Response.json({quota:{scope:'model',model:'different-model',windows}})
  assert.equal(await refresh(),null)
  response = () => new Response('old gateway', {status:404})
  assert.equal(await refresh(),null)
  response = () => new Response('private rejection', {status:401})
  await assert.rejects(refresh(), error => /密钥/.test(error.message) && !error.message.includes('private'))
})
