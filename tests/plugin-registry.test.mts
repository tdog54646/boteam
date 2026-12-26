import assert from 'node:assert/strict'
import test, {type TestContext} from 'node:test'
import {randomUUID,generateKeyPairSync} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { jsonLens } from './fixtures/plugins/json-lens.mts'
import { parsePlugin } from '../desktop/plugins/manifest.mts'
import { encodeKey,registrySource } from '../desktop/plugins/signed-index.mts'
import { release,signIndex } from '../scripts/plugin-publisher.mts'

const pair=generateKeyPairSync('ed25519')
const key=encodeKey(pair.publicKey)
const source=registrySource(key)
const operation=({id,revision}:{id:string;revision:number})=>({id,revision,operationId:randomUUID()})
async function fixture(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'boteam-market-'))
  const requests:string[]=[],network=new Map<string,Buffer>()
  const make=()=>new Workspace({root,adapters:{},async serviceRequest(address,init){
    assert.equal(init?.redirect,'error')
    const url=String(address)
    requests.push(url)
    const bytes=network.get(url)
    if(!bytes)throw new Error('offline')
    return new Response(new Uint8Array(bytes))
  }})
  const ws=make()
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  const base={...jsonLens,id:'excalidraw'}
  const file=(version='1.0.0',name='Test viewer')=>parsePlugin(Buffer.from(JSON.stringify({...base,version,name,author:'Independent'})))
  const now=Date.now()
  const makeIndex=(seq:number,content:ReturnType<typeof file>|null=file(),overrides:Record<string,unknown>={},inline=true)=>
    signIndex(pair.privateKey,{format:1,publisher:'Test Studio',sequence:seq,issuedAt:now,expires:now+86400000,
      plugins:content?[release(content,'Release '+seq,inline)]:[],revoked:[],...overrides})
  const page={documentRevision:1}
  const manager=ws.plugins.registries
  const add=(bytes:Buffer,publicKey=key)=>manager.apply({key:publicKey,bytes,location:null})
  const review=(target?:string)=>ws.plugins.pick(page,{registry:{source,id:base.id},target})
  const install=(p:Awaited<ReturnType<typeof review>>)=>ws.plugins.install(page,{previewId:p.previewId,digest:p.digest,operationId:randomUUID()})
  const enable=(row:ReturnType<typeof install>,digest=row.digest)=>ws.plugins.prepareReview({...operation(row),digest,
    capabilities:base.capabilities.map(c=>c.id)}).commit()
  return {ws,make,network,requests,manager,file,makeIndex,add,review,install,enable}
}
test('signed metadata requires an independent publisher key and immutable release sequence',async t=>{
  const {ws,makeIndex,file,add,manager,review}=await fixture(t)
  const good=makeIndex(1)
  const altered=Buffer.from(good)
  altered[35]=altered[35]===65?66:65
  assert.throws(()=>add(altered))
  assert.throws(()=>add(good,encodeKey(generateKeyPairSync('ed25519').publicKey)))
  assert.equal(manager.list().length,0)
  add(good)
  add(good)
  assert.throws(()=>add(makeIndex(1,file('1.1.0'))))
  assert.throws(()=>add(makeIndex(2,file('1.0.0','quiet replacement'))))
  assert.throws(()=>add(makeIndex(2,file('1.3.0'),{issuedAt:Date.now()-10000,expires:Date.now()-3000})))
  add(makeIndex(2,file('1.2.0')))
  assert.throws(()=>add(good))
  assert.throws(()=>add(makeIndex(3,file('1.1.0'))))
  const matches=(await ws.handle('pluginList',{})).entries.filter(row=>row.id==='excalidraw')
  assert.deepEqual(matches.map(m=>m.source),['builtin',source])
  const next=await review()
  assert.equal(next.manifest.version,'1.2.0')
  assert.equal(next.release?.publisher,'Test Studio')
})
test('a verified HTTPS catalog downloads only the selected digest, caches locally and rejects substitution',async t=>{
  const {ws,requests,network,manager,review,install,makeIndex,file,make}=await fixture(t)
  const url='https://plugins.example.test/offer/index.json'
  network.set(url,makeIndex(1,file(),{},false))
  const bytes=await manager.fetch(url)
  manager.apply({location:url,key,bytes})
  assert.deepEqual(requests,[url])
  const path='https://plugins.example.test/offer/'+file().digest+'.boteam-plugin.json'
  network.set(path,Buffer.from(file('1.0.0','Other').bytes))
  await assert.rejects(review())
  network.set(path,Buffer.from(file().bytes))
  const approved=install(await review())
  assert.equal(approved.enabled,false)
  assert.deepEqual(requests,[url,path,path])
  network.clear()
  await assert.rejects(manager.fetch(url))
  await ws.close()
  const restarted=make()
  try{
    const entry=(await restarted.handle('pluginList',{})).entries.find(r=>r.source===source)
    assert.equal(entry?.install?.id,approved.id)
    assert.equal(requests.length,4)
  }finally{await restarted.close()}
})
test('revocation stops the approved version and survives source removal, re-adding, and rollback',async t=>{
  const {ws,manager,makeIndex,file,add,review,install,enable}=await fixture(t)
  add(makeIndex(1))
  const old=enable(install(await review()))
  const late=await review()
  const revocation={digest:old.digest,reason:'Removed by publisher'}
  add(makeIndex(2,file('1.1.0'),{revoked:[revocation]}))
  assert.throws(()=>install(late))
  const current=ws.plugins.store.detail({id:old.id}).install
  assert.equal(current.enabled,false)
  assert.match(current.blockedReason!,/Removed/)
  assert.throws(()=>enable(current))
  const staged=install(await review(current.id))
  const next=enable(staged,staged.candidate!.digest)
  assert.ok(next.enabled)
  assert.throws(()=>enable(next,old.digest))
  manager.remove(source,2)
  assert.equal(manager.list().length,0)
  assert.ok(!ws.plugins.store.detail({id:old.id}).install.enabled)
  assert.throws(()=>add(makeIndex(1)))
  add(makeIndex(3,file('1.2.0')))
  assert.throws(()=>enable(ws.plugins.store.detail({id:old.id}).install,old.digest))
})
