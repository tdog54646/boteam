import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { deliveryVersion, verifyFiles } from '../scripts/ci-mac.mts'

const manifest = {version:'1.2.3'}
const lock = {...manifest,packages:{'':manifest}}

test('macOS delivery requires the manifest, both lockfile versions and a version tag to agree',()=>{
  assert.equal(deliveryVersion(manifest,lock),'1.2.3')
  assert.equal(deliveryVersion(manifest,lock,'v1.2.3'),'1.2.3')
  const rc = {version:'1.2.3-rc.2'}
  assert.equal(deliveryVersion(rc,{...rc,packages:{'':rc}},'v1.2.3-rc.2'),rc.version)
  for (const tag of ['v1.2.4','1.2.3','v1.2.3/other','v1.2.3\nextra',''])
    assert.throws(()=>deliveryVersion(manifest,lock,tag))
  for (const damaged of [null,{},manifest,{...lock,version:'1.2.4'},{...lock,packages:{'':{version:'1.0.0'}}}])
    assert.throws(()=>deliveryVersion(manifest,damaged))
  for (const version of ['../bad','1.2','v1.2.3','1.2.3-','1.2.3\nother']) {
    const bad = {version}
    assert.throws(()=>deliveryVersion(bad,{...bad,packages:{'':bad}}))
  }
})

test('delivery only accepts the expected DMG, ZIP and matching checksums as regular files',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'boteam-delivery-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const base = 'BoTeam-1.2.3-macOS-arm64'
  const files = [base+'.dmg',base+'.zip']
  const verify = ()=>verifyFiles(dir,manifest.version)
  const checksums = files.map(name=>createHash('sha256').update(name).digest('hex')+'  '+name+'\n').join('')
  for (const name of files) await writeFile(join(dir,name),name)
  await assert.rejects(verify())
  await writeFile(join(dir,'SHA256SUMS'),checksums)
  await verify()
  await writeFile(join(dir,'unexpected.pem'),'fixture')
  await assert.rejects(verify())
  await unlink(join(dir,'unexpected.pem'))
  const zip = join(dir,base+'.zip')
  await writeFile(zip,'modified')
  await assert.rejects(verify())
  await unlink(zip)
  await symlink(join(dir,base+'.dmg'),zip)
  await assert.rejects(verify())
})
