// Local author tooling. No uploads, network requests or private key output.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { mkdir,writeFile } from 'node:fs/promises'
import { dirname,join } from 'node:path'
import { z } from 'zod'
import { parsePlugin,readPluginFile,readRegularFile,validateKeys } from '../desktop/plugins/manifest.mts'
import { encodeKey,indexSchema,maxIndex,registrySource,verifyIndex } from '../desktop/plugins/signed-index.mts'
import { release,signIndex } from './plugin-publisher.mts'

const write=(path:string,data:string|Uint8Array)=>writeFile(path,data,{flag:'wx',mode:0o600})
const config=indexSchema.omit({format:true,issuedAt:true,expires:true,plugins:true,revoked:true}).extend({
  validDays:z.number().int().min(1).max(366),inline:z.boolean(),
  plugins:z.array(z.strictObject({file:z.string().regex(/^[a-z0-9-]+\.boteam-plugin\.json$/),notes:z.string()})).max(96),
  revoked:indexSchema.shape.revoked.default([]),
})
const [op,...args]=process.argv.slice(2)
try{
  if(op==='keygen' && args.length===1){
    const folder=args[0]!
    await mkdir(folder,{mode:0o700})
    const pair=generateKeyPairSync('ed25519')
    const key=encodeKey(pair.publicKey)
    await write(join(folder,'private.pem'),pair.privateKey.export({type:'pkcs8',format:'pem'}))
    await write(join(folder,'public.txt'),key+'\n')
    console.log('已生成发布密钥对。请保护 private.pem，只分发 public.txt。公钥指纹 '+registrySource(key).slice(9))
  }else if(op==='build' && args.length===3){
    const input=args[1]!,output=args[2]!
    const text=readRegularFile(input,256*1024).toString('utf8')
    validateKeys(text)
    const options=config.parse(JSON.parse(text))
    const key=createPrivateKey(readRegularFile(args[0]!,8192))
    const pub=encodeKey(createPublicKey(key))
    const files=options.plugins.map(item=>parsePlugin(readPluginFile(join(dirname(input),item.file))))
    const now=Date.now()
    const index=signIndex(key,{format:1,publisher:options.publisher,sequence:options.sequence,issuedAt:now,
      expires:now+options.validDays*86400000,revoked:options.revoked,
      plugins:files.map((file,i)=>release(file,options.plugins[i]!.notes,options.inline))})
    verifyIndex(pub,index)
    await mkdir(output,{mode:0o700})
    if(!options.inline)for(const file of files)await write(join(output,file.digest+'.boteam-plugin.json'),file.bytes)
    await write(join(output,'catalog.boteam-registry'),index)
    console.log(options.publisher+' · '+files.length+' 个插件 · '+registrySource(pub))
  }else if(op==='check' && args.length===2){
    const key=readRegularFile(args[0]!,256).toString('utf8').trim()
    const index=verifyIndex(key,readRegularFile(args[1]!,maxIndex))
    if(index.expires<=Date.now())throw new Error('索引已过期。')
    console.log(index.publisher+' · '+index.sequence+' · '+registrySource(key))
    for(const entry of index.plugins)console.log(entry.summary.id+'@'+entry.summary.version,entry.digest)
  }else throw new Error('用法  node scripts/plugin-registry.mts keygen <新目录> | build <私钥> <配置> <新目录> | check <公钥> <签名索引>')
}catch(error){
  console.error(error instanceof Error && !(error instanceof z.ZodError)?error.message:'签名索引参数有误。')
  process.exitCode=1
}
