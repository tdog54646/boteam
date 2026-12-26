import type { EditorId, PanelFeature, PluginManifest } from '../../shared/contracts/plugins.mts'
import { editorIds } from '../../shared/plugin-file-types.mts'
import { editors, editorTypes } from '../../shared/plugin-editors.mts'
import { editorHashes } from './editor-hashes.mts'

const reasons={
  'panel.open':{zh:'在独立的沙箱中显示编辑器。',en:'Show the editor in an isolated sandbox.'},
  'file.open':{zh:'读取你选择的文件。',en:'Read files you choose.'},
  'file.save':{zh:'按你的操作保存文件或导出副本。',en:'Save files or export copies on request.'},
  'storage.local':{zh:'在本机记住视图设置和个人素材。',en:'Remember view preferences and library items on this device.'},
}

function bundle(id:EditorId):PluginManifest {
  const {name,version,category,description,icon,storage,write,export:exports}=editors[id]
  const features: Exclude<PanelFeature,'items.readCounts'>[]=['file.open']
  if (write.length || exports.length) features.push('file.save')
  if (storage) features.push('storage.local')
  const permissions=['panel.open',...features] as const
  return {
    manifestVersion:2,apiVersion:2,engines:{boteam:'1.0.0'},id,name,version,author:'系统默认',category,description,
    execution:'sandboxed-ui',contributes:{templates:[],commands:[],cards:[],serviceRefs:[]},settings:[],
    capabilities:permissions.map(key=>({id:key,required:true,reason:reasons[key]})),
    runtime:{scope:'workspace',features,navigation:{icon},openWith:editorTypes(id),panel:{editor:id,integrity:editorHashes[id]}},
  }
}
export const allBuiltins=editorIds.map(bundle)
