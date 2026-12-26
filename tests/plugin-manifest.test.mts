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
