// Two packaged app processes, two empty profiles and an HTTPS service with a temporary, process-scoped CA.
import type { ElectronApplication } from '@playwright/test'
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:https'
import { mkdir,mkdtemp,readFile,realpath,rm,writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { join,resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { Database } from '../desktop/database.mts'
import { sha256 } from '../desktop/bot-share-archive.mts'

async function certificate(dir: string) {
  const openssl=(...args: string[])=>execFileSync('/usr/bin/openssl',args,{cwd:dir,stdio:'ignore'})
  await writeFile(join(dir,'ca.cnf'),'[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n')
  await writeFile(join(dir,'server.cnf'),'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n')
  openssl('req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=BoTeam local acceptance CA','-config','ca.cnf','-keyout','ca.key','-out','ca.pem')
  openssl('req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=127.0.0.1','-keyout','server.key','-out','server.csr')
  openssl('x509','-req','-in','server.csr','-CA','ca.pem','-CAkey','ca.key','-CAcreateserial','-days','1','-sha256','-extfile','server.cnf','-out','server.pem')
  return {key:await readFile(join(dir,'server.key')),cert:await readFile(join(dir,'server.pem'))}
}
async function cloudFixture(dir: string) {
  const ownerToken=randomUUID(),signedVersions=new Map(),uploads=new Map(),grants=new Map()
  let origin: string, share: {pinnedVersionId: string; id: string; url: string; name: string; canonical: boolean; packageId: string} | null, anonymousDownloads=0, problem: unknown
  const server=createServer(await certificate(dir),async(req,res)=>{
    const answer=(value: unknown,code=200)=>res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(value))
    try {
      const path=new URL(req.url!,'https://127.0.0.1').pathname
      const owner=path==='/v1/bot-shares' || path.startsWith('/v1/skill-packages/') || path.startsWith('/v1/bot-packages/') || ['DELETE','PATCH'].includes(req.method!)
      assert.equal(req.headers.authorization,owner?'Bearer '+ownerToken:undefined)
      const chunks=[]
      for await (const chunk of req) chunks.push(chunk)
      const bytes=Buffer.concat(chunks),body=()=>JSON.parse(bytes.toString())
      if (path==='/v1/bot-shares') return answer({shares:share?[share]:[]})
      if (path.includes('/by-name/')) return answer({},404)
      if (path==='/v1/skill-packages/uploads') {
        const id=randomUUID()
        uploads.set(id,{archiveHash:body().expectedArchiveSha256})
        return answer({upload:{id,policy:{url:origin+'/uploads/'+id,fields:{}}}})
      }
      if (path.startsWith('/uploads/')) {
        const upload=uploads.get(path.split('/').pop())
        const data=await new Response(bytes,{headers:{'content-type':req.headers['content-type']!}}).formData()
        upload.archive=Buffer.from(await (data.get('file') as File).arrayBuffer())
        assert.equal(sha256(upload.archive),upload.archiveHash)
        const tar=gunzipSync(upload.archive)
        upload.manifest=JSON.parse(tar.subarray(512,512+parseInt(tar.toString('ascii',124,135),8)).toString())
        return answer({},201)
      }
      if (path.endsWith('/finalize')) {
        const upload=uploads.get(path.split('/').at(-2)),m=upload.manifest
        const version={packageId:m.packageId,versionId:m.versionId,packageDigest:m.botDigest,archiveSha256:upload.archiveHash,compressedBytes:upload.archive.length}
        signedVersions.set(m.versionId,{version,archive:upload.archive,name:m.name})
        return answer({version})
      }
      if (path.endsWith('/shares') || req.method==='PATCH') {
        const {pinnedVersionId,expectedVersionId}=body()
        if (req.method==='PATCH') assert.equal(expectedVersionId,share!.pinnedVersionId)
        const {version,name}=signedVersions.get(pinnedVersionId)
        share={canonical:true,id:'fixture',url:origin+'/bots/share/fixture',name,packageId:version.packageId,pinnedVersionId}
        return answer({share})
      }
      if (req.method==='DELETE') {assert.equal(path,'/v1/bot-shares/fixture');share=null;return res.writeHead(204).end()}
      if (!share) return answer({},404)
      const {version}=signedVersions.get(share.pinnedVersionId)
      if (path==='/v1/bot-shares/fixture') return answer({share:{version}})
      if (path==='/v1/bot-shares/fixture/download-grants') {
        assert.equal(body().versionId,share.pinnedVersionId)
        const grant=randomUUID()
        grants.set(grant,version.versionId)
        return answer({grant:{url:origin+'/downloads/'+grant,expiresAt:new Date(Date.now()+60000).toISOString()},version})
      }
      if (path.startsWith('/downloads/')) {
        const grant=path.split('/').pop()
        const {archive}=signedVersions.get(grants.get(grant));grants.delete(grant);anonymousDownloads++
        return res.writeHead(200,{'content-type':'application/gzip'}).end(archive)
      }
      return answer({},404)
    } catch(error){problem=error;return answer({},500)}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  origin='https://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port
  return {origin,ownerToken,totals(){assert.ifError(problem);return {versions:signedVersions.size,anonymousDownloads,revoked:share===null}},close(){server.close();server.closeAllConnections()}}
}
export async function verifySignedShare(appPath: string,{staging=false}={}) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-tls-share-')))
  const apps: ElectronApplication[]=[]
  let service!: Awaited<ReturnType<typeof cloudFixture>>
  try {
    service=await cloudFixture(root)
    const executable=appPath.endsWith('.app') ? join(appPath,'Contents/MacOS/BoTeam') : appPath
    async function launch(name: string) {
      const dir=join(root,name)
      await mkdir(dir)
      const seed=new Database(dir)
      seed.run("INSERT INTO accounts(id,provider,identity,info) VALUES('fixture','codex','cloud-fixture',?)",JSON.stringify({status:'ready'}))
      seed.db.close()
      const app=await launchCredentialFixture(dir, {executablePath:resolve(executable),timeout:45000,
        env:{...process.env,NODE_EXTRA_CA_CERTS:join(root,'ca.pem'),...(name==='reader' && staging && {BOTEAM_BOT_SHARE_API_URL:service.origin})}})
      apps.push(app)
      assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),dir)
      const page=await app.firstWindow()
      await page.waitForFunction(()=>Boolean(window.boteam))
      return fixtureInvoke(() => page)
    }
    await assert.rejects(fetch(service.origin)) // No system-wide trust was installed.
    const publisher=await launch('publisher'),reader=await launch('reader')
    const id=await publisher('createBot',{name:'TLS share acceptance',accountId:'fixture'})
    await publisher('botCloudConnect',{origin:service.origin,token:service.ownerToken})
    let files=await publisher('botFiles',{id})
    await publisher('botSaveFiles',{id,revision:files.revision,soul:'First signed version',memory:''})
    files=await publisher('botFiles',{id})
    const published=await publisher('botCloudPublish',{id,revision:files.revision,includeSoul:true})
    const receive=()=>reader('botCloudReceive',{link:published.share.url,serviceOrigin:service.origin})
    assert.equal((await receive()).files.soul!.trim(),'First signed version')
    await publisher('botSaveFiles',{id,revision:files.revision,soul:'Second signed version',memory:''})
    files=await publisher('botFiles',{id})
    const updated=await publisher('botCloudPublish',{id,revision:files.revision,includeSoul:true,expected:published.share})
    assert.notEqual(updated.share.versionId,published.share.versionId)
    assert.equal(updated.share.url,published.share.url)
    const template=await receive()
    assert.equal(template.files.soul!.trim(),'Second signed version')
    const copy=await reader('createBot',{accountId:'fixture',name:'Anonymous received copy',template})
    const saved=await reader('botFiles',{id:copy})
    assert.equal(saved.soul.trim(),'Second signed version')
    await publisher('botCloudStop',{id,expected:updated.share})
    await assert.rejects(receive(),/已停止|不存在/)
    assert.equal((await reader('botFiles',{id:copy})).soul.trim(),'Second signed version')
    const totals=service.totals()
    assert.deepEqual(totals,{versions:2,anonymousDownloads:2,revoked:true})
    return totals
  } finally {
    for (const app of apps.reverse()) await app.close()
    service?.close()
    await rm(root,{recursive:true,force:true})
  }
}
if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw new Error('Pass the signed application path.')
  console.log(await verifySignedShare(process.argv[2],{staging:process.argv.includes('--staging')}))
}
