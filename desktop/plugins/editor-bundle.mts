import { readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve, sep } from 'node:path'
import type { EditorId } from '../../shared/contracts/plugins.mts'
import { editorHashes } from './editor-hashes.mts'
import { digest } from './manifest.mts'

const build=resolve(import.meta.dirname,'../..')
const root=basename(build)==='dist'?dirname(build):build
const loaded=new Map<EditorId,ReadonlyMap<string,Buffer>>()

// Only read a packaged editor when first opened. Use the verified in-memory
// snapshot for every subresource, never a URL-derived path on the filesystem.
export function editorBundle(id:EditorId):ReadonlyMap<string,Buffer> {
  const cached=loaded.get(id)
  if(cached)return cached
  const folder=join(root,'vendor','orca-editors',id)
  const files=new Map<string,Buffer>()
  const names=readdirSync(folder,{recursive:true,withFileTypes:true}).filter(file=>file.isFile())
    .map(file=>join(file.parentPath,file.name).slice(folder.length+1).split(sep).join('/')).sort()
  let index=''
  for(const name of names) {
    const data=readFileSync(join(folder,name))
    files.set(name,data)
    index+=name+'\t'+digest(data)+'\n'
  }
  if(digest(index)!==editorHashes[id])throw new Error('系统编辑器资源校验失败，请重新安装 BoTeam。')
  loaded.set(id,files)
  return files
}

export const sampleImage=()=>readFileSync(join(build===root?join(root,'public'):build,'plugin-covers','excalidraw','cover.png'))
