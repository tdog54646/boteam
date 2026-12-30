import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, mkdtemp, writeFile, symlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPluginFile, parsePlugin } from '../desktop/plugins/manifest.mts'
import { allBuiltins as builtinPlugins } from '../desktop/plugins/bundles.mts'

const basic = {manifestVersion:1,apiVersion:1,engines:{boteam:'1.0.0'},id:'test',name:'Test',author:'Anonymous',
  category:'reference',version:'1.0.0',description:'Local reference',execution:'data',capabilities:[],
  contributes:{templates:[{id:'hello',title:'Hello',text:'Hello World'}]}}
const parse = (p:object) => parsePlugin(Buffer.from(JSON.stringify(p)))
test('plugins requiring the current BoTeam release can be installed', async () => {
  const {version}: {version:string} = JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  const plugin = parse({...basic,engines:{boteam:version}})
  assert.equal(plugin.manifest.engines.boteam,version)
})
test('only small, unambiguous, non-executable manifests load, including the bundled downloads', () => {
  assert.equal(parse(basic).manifest.id,'test')
  assert.equal(builtinPlugins.filter(plugin=>plugin.manifestVersion===1).length,0)
  assert.equal(builtinPlugins.filter(plugin=>plugin.manifestVersion===2).length,2)
  assert.equal(new Set(builtinPlugins.map(x=>x.id)).size,builtinPlugins.length)
  for(const file of builtinPlugins) assert.equal(parse(file).manifest.id,file.id)
  for(const patch of [
    {version:'1.1'}, {engines:{boteam:'3.0.0'}}, {apiVersion:3}, {execution:'trusted-worker'}, {main:'evil.mjs'},
    {id:'../untrusted'}, {name:'hidden\u202e'}, {capabilities:[{id:'draft.insert',required:true,reason:'test'}]},
    {contributes:{templates:[...basic.contributes.templates,...basic.contributes.templates]}},
    {contributes:{...basic.contributes,hooks:[{}]}}, {settings:[{id:'constructor',type:'boolean',label:'Switch',default:false}]},
  ]) assert.throws(()=>parse({...basic,...patch}))
  const bytes = JSON.stringify(basic)
  assert.throws(()=>parsePlugin(Buffer.from(bytes.replace('"id":','"\\u0069d":"another","id":'))))
  assert.throws(()=>parsePlugin(Buffer.concat([Buffer.from([0xff]),Buffer.from(bytes)])))
  assert.throws(()=>parsePlugin(Buffer.from(bytes+' '.repeat(262144))))
})
test('a command must reference a local template and declare the capability it will use', () => {
  const command = {id:'insert',title:'Insert',action:'draft.insert',template:'hello'}
  const p = {...basic,execution:'declarative',contributes:{...basic.contributes,commands:[command]}}
  assert.throws(()=>parse(p))
  const valid = {...p,capabilities:[{id:'draft.insert',required:true,reason:'Insert text'}]}
  assert.equal(parse(valid).manifest.contributes.commands.length,1)
  assert.throws(()=>parse({...valid,execution:'data'}))
  assert.throws(()=>parse({...valid,contributes:{...p.contributes,commands:[{...command,template:'absent'}]}}))
})
test('the file picker reads only regular files, never a link or oversized file', async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-read-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const path=join(root,'plugin.json')
  await writeFile(path,JSON.stringify(basic))
  await symlink(path,path+'.link')
  assert.deepEqual(readPluginFile(path),await readFile(path))
  assert.throws(()=>readPluginFile(path+'.link'))
  assert.throws(()=>readPluginFile(root))
  await writeFile(path,' '.repeat(262145))
  assert.throws(()=>readPluginFile(path))
})

test('the authoring CLI exports the same manifests as the desktop and validates without installing',async t=>{
  const {execFileSync}=await import('node:child_process')
  const {builtinFile}=await import('../desktop/plugins/store.mts')
  const root=await mkdtemp(join(tmpdir(),'boteam-plugin-author-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const directory=join(root,'examples')
  const cli=(...args:string[])=>execFileSync(process.execPath,['scripts/plugin-manifests.mts',...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe']})
  cli('export',directory)
  assert.throws(()=>cli('export',directory))
  const schema=JSON.parse(await readFile(join(directory,'manifest.schema.json'),'utf8'))
  assert.equal(schema.additionalProperties,false)
  assert.deepEqual(schema.properties.manifestVersion.enum,[1,2])
  const files=[]
  for(const builtin of builtinPlugins) {
    const path=join(directory,builtin.id+'.boteam-plugin.json')
    files.push(path)
    const file=await builtinFile(builtin.id)
    assert.deepEqual(await readFile(path),file.bytes)
  }
  const report=cli('check',...files)
  for(const entry of builtinPlugins) assert.ok(report.includes(entry.id+'@'+entry.version))
  const bad=join(root,'bad.json')
  await writeFile(bad,JSON.stringify({...basic,main:'private'}))
  assert.throws(()=>cli('check',bad),/清单/)
})

test('the external author kit packs an independent panel, unpacks deterministic sources, and signs a portable catalog',async t=>{
  const {execFileSync}=await import('node:child_process')
  const {readdir,copyFile}=await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'boteam-app-kit-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cli=(name:string,...args:string[])=>execFileSync(process.execPath,['scripts/plugin-'+name+'.mts',...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe']})
  const pkg=join(root,'clock.boteam-plugin.json')
  const source=join(root,'code')
  cli('manifests','pack','examples/plugins/focus-clock',pkg)
  cli('manifests','unpack',pkg,source)
  const copy=join(root,'copy.json')
  cli('manifests','pack',source,copy)
  assert.deepEqual(parsePlugin(readPluginFile(pkg)).manifest,parsePlugin(readPluginFile(copy)).manifest)
  await copyFile(pkg,join(source,'other.txt'))
  assert.throws(()=>cli('manifests','pack',source,join(root,'bad.json')))
  const keys=join(root,'keys'),config=join(root,'spec.json'),out=join(root,'out')
  cli('registry','keygen',keys)
  const task={publisher:'Test Studio',sequence:1,validDays:1,inline:true,plugins:[{file:'clock.boteam-plugin.json',notes:'First version'}]}
  await writeFile(config,JSON.stringify(task))
  cli('registry','build',join(keys,'private.pem'),config,out)
  assert.deepEqual(await readdir(out),['catalog.boteam-registry'])
  assert.match(cli('registry','check',join(keys,'public.txt'),join(out,'catalog.boteam-registry')),/focus-clock/)
  await writeFile(config,JSON.stringify({...task,inline:false,sequence:2}))
  const online=join(root,'online')
  cli('registry','build',join(keys,'private.pem'),config,online)
  const digest=parsePlugin(readPluginFile(pkg)).digest
  assert.deepEqual(await readFile(join(online,digest+'.boteam-plugin.json')),await readFile(pkg))
})
