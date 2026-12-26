import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { stripTypeScriptTypes } from 'node:module'
import { z } from 'zod'
import { parsePlugin,readPluginFile,validateKeys } from '../desktop/plugins/manifest.mts'

const source=z.looseObject({
  runtime:z.looseObject({panel:z.never().optional(),worker:z.looseObject({script:z.never().optional()}).optional()}),
})
// No package manager, build scripts, arbitrary asset paths or recursive extraction.
// Only the files below are combined. Parsed bytes face the ordinary installation checks.
export async function packPanel(directory:string,target:string) {
  if(!(await lstat(directory)).isDirectory())throw new Error('请选择独立插件目录。')
  const entries=new Set(await readdir(directory))
  function file(path:string){
    if(!entries.delete(path))throw new Error('缺少文件 '+path)
    return new TextDecoder('utf-8',{fatal:true}).decode(readPluginFile(join(directory,path)))
  }
  function script(name:string){
    if(entries.has(name+'.ts'))return stripTypeScriptTypes(file(name+'.ts'))
    return file(name+'.js')
  }
  const text=file('manifest.json')
  validateKeys(text)
  const fields=source.parse(JSON.parse(text))
  const panel={html:file('panel.html'),css:file('panel.css'),script:script('panel')}
  const worker=fields.runtime.worker && {...fields.runtime.worker,script:script('worker')}
  if(entries.size)throw new Error('插件目录包含不支持或重复的文件。')
  const data={...fields,runtime:{...fields.runtime,panel,worker}}
  const parsed=parsePlugin(Buffer.from(JSON.stringify(data,null,2)+'\n'))
  await writeFile(target,parsed.bytes,{flag:'wx',mode:0o600})
  return parsed
}
export async function unpackPanel(path:string,directory:string) {
  const {manifest}=parsePlugin(readPluginFile(path))
  if(!manifest.runtime)throw new Error('只可展开 v2 应用。')
  const {panel,worker,...features}=manifest.runtime
  if ('editor' in panel) throw new Error('系统编辑器的资源随 BoTeam 提供。请参考其上游源代码。')
  const header={...manifest,runtime:{...features,...(worker && {worker:{events:worker.events}})}}
  await mkdir(directory,{mode:0o700})
  const write=(name:string,data:string)=>writeFile(join(directory,name),data,{flag:'wx',mode:0o600})
  await write('manifest.json',JSON.stringify(header,null,2)+'\n')
  await write('panel.html',panel.html)
  await write('panel.css',panel.css)
  await write('panel.js',panel.script)
  if(worker)await write('worker.js',worker.script)
}
