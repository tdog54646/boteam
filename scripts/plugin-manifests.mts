// Offline author tools. Share the exact desktop validator and package bytes.
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { allBuiltins as builtinPlugins } from '../desktop/plugins/bundles.mts'
import { manifestSchema, parsePlugin, readPluginFile } from '../desktop/plugins/manifest.mts'
import { packPanel, unpackPanel } from './plugin-sources.mts'
import { builtinFile } from '../desktop/plugins/store.mts'

async function exportExamples(directory:string) {
  const schema=z.toJSONSchema(manifestSchema,{io:'input',target:'draft-2020-12'})
  const files=await Promise.all(builtinPlugins.map(item=>builtinFile(item.id)))
  await mkdir(directory,{mode:0o700})
  const write=(name:string,bytes:Uint8Array|string)=>writeFile(join(directory,name),bytes,{flag:'wx',mode:0o600})
  await write('manifest.schema.json',JSON.stringify({...schema,title:'BoTeam plugin manifest v1 / v2',additionalProperties:false},null,2)+'\n')
  for (const file of files) await write(file.manifest.id+'.boteam-plugin.json',file.bytes)
  console.log('已导出 '+files.length+' 个插件和一份 JSON Schema。')
}

const [command,...args]=process.argv.slice(2)
try {
  if (command==='export' && args.length===1) await exportExamples(args[0]!)
  else if (command==='pack' && args.length===2) {
    const parsed=await packPanel(args[0]!,args[1]!)
    console.log(parsed.manifest.id,parsed.bytes.length+' B',parsed.digest)
  } else if (command==='unpack' && args.length===2)await unpackPanel(args[0]!,args[1]!)
  else if (command==='check' && args.length) {
    for (const path of args) {
      const {manifest,digest,bytes}=parsePlugin(readPluginFile(path))
      console.log(manifest.id+'@'+manifest.version,bytes.length+' B',digest)
    }
  } else throw new Error('用法  node scripts/plugin-manifests.mts export <新目录> | check <文件...> | pack <目录> <新文件> | unpack <文件> <新目录>')
} catch (error) {
  console.error(error instanceof Error ? error.message : '插件清单操作失败。')
  process.exitCode=1
}
