import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {gunzipSync} from 'node:zlib'
import {Workspace} from '../desktop/workspace.mts'
import {BotCloudSettings} from '../desktop/bot-cloud-settings.mts'
import {BotShareCloud} from '../desktop/bot-share-cloud.mts'
import {buildShareArchive,readShareArchive,sha256} from '../desktop/bot-share-archive.mts'
import {selfHostedShareOrigin} from '../shared/bot-share-service.mts'

const safeStorage={isEncryptionAvailable:()=>true,encryptString:(text: string)=>Buffer.from(text),decryptString:(bytes: Uint8Array)=>bytes.toString()}
async function fixture(t: TestContext,root?: string) {
  if (!root) {
    root=await mkdtemp(join(tmpdir(),'boteam-peer-fixture-'))
    t.after(()=>rm(root!,{recursive:true,force:true}))
  }
  const ws=new Workspace(partial({root,safeStorage,adapters:{}}))
  t.after(()=>ws.close())
  ws.db.run('INSERT OR IGNORE INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','local-account','codex','native:codex',JSON.stringify({status:'ready'}))
  ws.botProfiles.accountFor=async provider=>{assert.equal(provider,'codex');return 'local-account'}
  ws.accounts.locateSystem=async p=>partial({bin:p==='codex'?'/bin/fixture':null})
  return ws
}
test('HTTPS pair with one invitation, deploy once across retries, restart host and revoke only its paired client',async t=>{
  const host=await fixture(t), sender=await fixture(t), stranger=await fixture(t)
  assert.equal(host.peers.view().sharing,false)
  const {link}=await host.peers.offer({address:'127.0.0.1'})
  assert.ok(host.peers.view().inviteExpiresAt!>Date.now())
  const {id}=await sender.peers.pair({name:'receiver',link})
  assert.equal(host.peers.view().inviteExpiresAt,null)
  await assert.rejects(stranger.peers.pair({name:'other',link}),/配对授权已失效/)
  const payload={id,requestId:randomUUID(),name:'Paired test',provider:'codex',
    template:{version:1 as const,format:'boteam.bot' as const,name:'Shared',provider:'codex',files:{soul:'An isolated fixture.'}}}
  const [first,second]=await Promise.all([sender.peers.create(partial(payload)),sender.peers.create(partial(payload))])
  assert.deepEqual(first,second)
  assert.equal(host.botProfiles.files(first.id).soul,payload.template.files.soul)
  assert.equal(host.bot(first.id).accountId,'local-account')
  assert.deepEqual((await sender.peers.roster(id)).bots.map(bot=>bot.id),[first.id])
  await assert.rejects(sender.peers.create(partial({...payload,name:'Changed'})),/其他部署/)
  await host.close()
  const reopened=await fixture(t,host.root)
  assert.deepEqual(await sender.peers.create(partial(payload)),first)
  reopened.peers.revoke(reopened.peers.view().clients[0]!.id)
  await assert.rejects(sender.peers.roster(id),/配对授权已失效/)
  await reopened.peers.stop()
  assert.equal(reopened.peers.config()!.enabled,0)
})
const template={format:'boteam.bot' as const,version:1 as const,name:'Cedar',provider:'codex',files:{soul:'A guide.',memory:'Two notes.'}}
test('BoTeam archives verify content hashes before importing and prevent publishing secret-bearing text',()=>{
  const {archive,manifest}=buildShareArchive(partial(template),randomUUID())
  assert.equal(gunzipSync(archive).subarray(0,100).toString().split('\0')[0],'boteam.bot-sharing/manifest.json')
  assert.ok(manifest.files.some(file=>file.path==='boteam.bot-sharing/bot.json'))
  const version={versionId:manifest.versionId,packageId:manifest.packageId,archiveSha256:sha256(archive),
    packageDigest:manifest.botDigest,compressedBytes:archive.length}
  assert.deepEqual(readShareArchive(archive,version),{...template,omitted:[]})
  assert.throws(()=>readShareArchive(archive,{...version,packageDigest:'changed'}))
  assert.throws(()=>buildShareArchive(partial({...template,files:{soul:'-----BEGIN PRIVATE KEY-----'}}),'bot'),/凭据/)
})
test('cloud owner writes canonical link, receives without credentials, moves pinned version, and revokes',async t=>{
  const ws=await fixture(t)
  const botId=await ws.saveBot({name:'share-test',provider:'codex',template}, false)
  const origin='https://cloud.example.test',storage='https://storage.googleapis.com'
  let owned: {canonical: boolean; name: string; packageId: string; id: string; url: string; pinnedVersionId: string} | null=null
  let archive: Buffer<ArrayBuffer>, manifest: {versionId: string; packageId: string; botDigest: string; name: string}, lastKey: string
  const versions=new Map(), json=(value: unknown)=>Response.json(value)
  const fetcher: typeof fetch=async (raw,init={})=>{
    assert.ok(!(raw instanceof Request))
    const headers = new Headers(init.headers)
    const url=new URL(raw), route=url.pathname, method=init.method||'GET'
    if(url.origin===storage){
      assert.ok(!headers.has('authorization'))
      if(method==='POST'){
        assert.ok(init.body instanceof FormData)
        const file = init.body.get('file')
        assert.ok(file instanceof Blob)
        assert.equal(file.type,'application/gzip')
        archive=Buffer.from(await file.arrayBuffer())
        assert.equal(sha256(archive),lastKey)
        const bytes=gunzipSync(archive)
        manifest=JSON.parse(bytes.subarray(512,512+parseInt(bytes.toString('ascii',124,135),8)).toString())
        return new Response(null,{status:201})
      }
      return new Response(archive)
    }
    assert.equal(url.origin,origin)
    if(route==='/v1/bot-shares' || route.includes('/by-name/') || route.includes('/skill-packages/') ||
       route.includes('/bot-packages/') || ['PATCH','DELETE'].includes(method)) assert.equal(headers.get('authorization'),'Bearer fixture')
    else assert.ok(!headers.get('authorization'))
    if(route==='/v1/bot-shares') return json({shares:owned?[owned]:[]})
    if(route.includes('/by-name/')) return new Response(null,{status:404})
    if(route==='/v1/skill-packages/uploads'){
      lastKey=JSON.parse(init.body as string).expectedArchiveSha256
      return json({upload:{id:'upload',policy:{url:storage+'/upload',fields:{}}}})
    }
    if(route.endsWith('/finalize')){
      const version={versionId:manifest.versionId,packageId:manifest.packageId,packageDigest:manifest.botDigest,
        archiveSha256:sha256(archive),compressedBytes:archive.length}
      versions.set(version.versionId,version)
      return json({version})
    }
    if(route.endsWith('/shares') || method==='PATCH'){
      const body=JSON.parse(init.body as string)
      if(method==='PATCH') assert.equal(body.expectedVersionId,owned!.pinnedVersionId)
      owned={canonical:true,name:manifest.name,packageId:manifest.packageId,id:'test-link',url:origin+'/bots/share/test-link',pinnedVersionId:manifest.versionId}
      return json({share:owned})
    }
    if(method==='DELETE'){owned=null;return new Response(null,{status:204})}
    if(!owned) return new Response(null,{status:404})
    const version=versions.get(owned.pinnedVersionId)
    if(route.endsWith('download-grants')) return json({grant:{url:storage+'/download',expiresAt:new Date(Date.now()+60000).toISOString()},version})
    return json({share:{version}})
  }
  const connection=new BotCloudSettings(ws,{fetcher,env:{BOTEAM_BOT_SHARE_API_URL:origin,BOTEAM_BOT_SHARE_TOKEN:'environment-account'}})
  assert.equal(connection.client({publicOnly:true}).token,null)
  await connection.connect({origin,token:'fixture'})
  const client=connection.client()
  const input={id:botId,revision:ws.botProfiles.files(botId).revision,includeSoul:true,includeMemory:true}
  const first=await client.publish(ws,input)
  const visitor=new BotShareCloud({env:{BOTEAM_BOT_SHARE_API_URL:origin},fetcher})
  const received=await visitor.receive(first.share.url)
  assert.deepEqual(received.files,template.files)
  const second=await client.publish(ws,{...input,expected:first.share})
  assert.equal(second.share.id,first.share.id)
  assert.notEqual(second.share.versionId,first.share.versionId)
  await assert.rejects(client.publish(ws,{...input,expected:first.share}),/版本已变更/)
  await client.stop(botId,second.share)
  await assert.rejects(visitor.receive(first.share.url),/已停止/)
  connection.disconnect()
  assert.equal((await connection.client().status(botId)).signedIn,false)
})
test('anonymous import chooses the explicitly linked service independently of the publishing account',async t=>{
  const ws=await fixture(t)
  const ownerOrigin='https://owner.example.test',external='https://visitor.example.test'
  const calls: string[]=[]
  const settings=new BotCloudSettings(ws,{env:{BOTEAM_BOT_SHARE_API_URL:ownerOrigin,BOTEAM_BOT_SHARE_TOKEN:'private'},
    fetcher:async (url,{headers}={})=>{assert.ok(!new Headers(headers).has('authorization'));calls.push(new URL(url instanceof Request ? url.url : url).origin);return new Response(null,{status:404})}})
  for (const link of ['demo','boteam://bots/share/demo'])
    await assert.rejects(settings.receive(link),/已停止/)
  for (const link of ['other://bots/share/demo',external+'/bots/share/demo',ownerOrigin+'/bots/share/demo?token=oops'])
    await assert.rejects(settings.receive(link),/当前服务/)
  await assert.rejects(settings.receive(external+'/bots/share/demo',external),/已停止/)
  assert.throws(()=>settings.receive(external+'/bots/share/demo',ownerOrigin),/不一致/)
  assert.deepEqual(calls,[ownerOrigin,ownerOrigin,external])
})
test('a fresh workspace has no default public sharing service and only previews confirmed HTTPS links',async t=>{
  const ws=await fixture(t), calls: (URL | RequestInfo)[]=[]
  const settings=new BotCloudSettings(ws,{env:{BOTEAM_BOT_SHARE_TOKEN:'orphan'},fetcher:async url=>{
    calls.push(url)
    return new Response(null,{status:404})
  }})
  const link='https://visitor.example.test/bots/share/demo'
  assert.deepEqual(await settings.client().status('bot'),{signedIn:false})
  for (const input of ['demo','boteam://bots/share/demo',link]) await assert.rejects(settings.receive(input),/分享服务/)
  assert.deepEqual(calls,[])
  await assert.rejects(settings.receive(link,selfHostedShareOrigin(link)),/已停止/)
  assert.deepEqual(calls,['https://visitor.example.test/v1/bot-shares/demo'])
})
