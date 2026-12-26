import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PluginListing } from '../shared/contracts/plugins.mts'
import { readShortcuts } from '../src/shortcuts.ts'
import { builtinPlugins } from './fixtures/plugins/catalog.mts'
import { filterPlugins, pluginText, permissionChanges } from '../src/plugins/catalog.ts'

const rows:PluginListing[] = builtinPlugins.map(entry=>({...entry,source:'builtin'}))
const local:PluginListing = {...rows[0]!, source:'local', install:{
  id:'local',version:'1.0.0',revision:1,enabled:false,digest:'x',quarantined:false,
}}
const all = [...rows, local]
const defaults = {tab:'all', query:'', order:'featured', language:'zh'} as const

test('the plugin browser combines localized search, categories, installation state and provenance',()=>{
  assert.deepEqual(filterPlugins(all,{...defaults,query:'  RECAP '}),[rows[0],local])
  assert.deepEqual(filterPlugins(all,{...defaults,query:'复盘',tab:'available'}),[rows[0]])
  assert.deepEqual(filterPlugins(all,{...defaults,category:'productivity',tab:'installed'}),[local])
  assert.deepEqual(filterPlugins(all,{...defaults,query:'Session-Review',source:'builtin'}),[rows[0]])
  assert.deepEqual(filterPlugins(all,{...defaults,category:'writing',source:'local'}),[])
  const en=filterPlugins(all,{...defaults,language:'en',order:'name'})
  assert.equal(pluginText(en[0]!.name,'en'),'Acceptance checklist')
  assert.equal(all[0],rows[0])
  const drawing:PluginListing={...rows[0]!,openWith:['excalidraw','excalidraw.json','excalidraw.md']}
  assert.deepEqual(filterPlugins([drawing,local],{...defaults,query:'.EXCALIDRAW.MD'}),[drawing])
})

test('retired built-ins stay manageable without reappearing in the catalog',()=>{
  const retained:PluginListing={...local,source:'builtin',retired:true}
  assert.deepEqual(filterPlugins([...rows,retained],defaults),rows)
  assert.deepEqual(filterPlugins([...rows,retained],{...defaults,tab:'installed'}),[retained])
  assert.deepEqual(filterPlugins([...rows,retained],{...defaults,tab:'available'}),rows)
})

test('an upgrade explains grants added, removed and changed from optional to required',()=>{
  const initial = builtinPlugins[0]!
  const next = {...initial, capabilities:[{...initial.capabilities[1]!,required:true},builtinPlugins[5]!.capabilities[1]!]}
  assert.deepEqual(permissionChanges(initial,next),[
    {id:'draft.insert',before:'required',after:'none'},
    {id:'items.readCounts',before:'optional',after:'required'},
    {id:'service.check',before:'none',after:'optional'},
  ])
  assert.deepEqual(permissionChanges(initial,initial),[])
})

test('opening the plugin browser never steals a shortcut assigned before upgrading',()=>{
  assert.equal(readShortcuts().openPlugins,'Mod+Alt+X')
  const custom = readShortcuts({newChat:'Mod+Alt+X',toggleSidebar:null})
  assert.equal(custom.newChat,'Mod+Alt+X')
  assert.equal(custom.openPlugins,null)
  assert.equal(custom.toggleSidebar,null)
})
