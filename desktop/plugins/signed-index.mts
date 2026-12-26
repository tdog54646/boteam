import { createPublicKey, verify, type KeyObject } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { basicInfo, digest, digestString, identifier, maxBytes, parsePlugin, summary, validateKeys, versionNumber } from './manifest.mts'
import type { RegistrySource } from '../../shared/contracts/plugins.mts'

export const maxIndex=4*1024*1024
export const indexMagic='BoTeam-Registry-v1'
export const registryId=z.custom<RegistrySource>(v=>typeof v==='string' && /^registry:[0-9a-f]{64}$/.test(v))
export const registryPackage=z.strictObject({source:registryId,id:identifier})
const title=(max:number)=>z.string().min(1).max(max).refine(s=>s.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(s) && !!s.trim())
const release=z.strictObject({
  summary,minimum:versionNumber,digest:digestString,size:z.number().int().min(1).max(maxBytes),
  notes:title(500),data:z.string().max(Math.ceil(maxBytes/3)*4).optional(),
})
export const indexSchema=z.strictObject({
  format:z.literal(1),publisher:title(80),sequence:z.number().int().positive(),issuedAt:z.number().int().positive(),
  expires:z.number().int().positive(),plugins:z.array(release).max(96),
  revoked:z.array(z.strictObject({digest:digestString,reason:title(320)})).max(1024),
})
export type SignedCatalog=z.infer<typeof indexSchema>
export type ReleaseEntry=SignedCatalog['plugins'][number]
export function encodeKey(key:KeyObject) {
  if(key.type!=='public' || key.asymmetricKeyType!=='ed25519')throw new Error('请选择 Ed25519 发布公钥。')
  return 'ed25519:'+key.export({format:'der',type:'spki'}).toString('base64')
}
function readKey(key:string) {
  try {
    if(!/^ed25519:[a-zA-Z0-9+/]{59}=$/.test(key))throw new Error()
    const publicKey=createPublicKey({key:Buffer.from(key.slice(8),'base64'),format:'der',type:'spki'})
    if(encodeKey(publicKey)!==key)throw new Error()
    return publicKey
  }catch{throw new Error('发布公钥格式无效，请从可信渠道获取完整的 Ed25519 公钥。')}
}
export function registrySource(key:string):RegistrySource {
  const pub=readKey(key)
  return `registry:${digest(pub.export({format:'der',type:'spki'}))}`
}
export const signedBytes=(payload:Uint8Array)=>Buffer.concat([Buffer.from(indexMagic+'\n'),payload])
export function verifiedFile(entry:ReleaseEntry,bytes:Uint8Array) {
  if(bytes.byteLength!==entry.size || digest(bytes)!==entry.digest)throw new Error('插件大小或摘要与签名不符。')
  const file=parsePlugin(bytes)
  if(file.manifest.engines.boteam!==entry.minimum || !isDeepStrictEqual(basicInfo(file.manifest),entry.summary))
    throw new Error('插件清单与签名索引不一致。')
  return file
}
export function verifyIndex(key:string,input:Uint8Array) {
  const pub=readKey(key)
  if(input.byteLength>maxIndex)throw new Error('签名索引超过 4 MiB。')
  const bytes=Buffer.from(input)
  const offset=bytes.indexOf(10)
  const prefix=indexMagic+' '
  if(offset!==prefix.length+88 || !bytes.subarray(0,prefix.length).equals(Buffer.from(prefix)))throw new Error('不是有效的 BoTeam 签名索引。')
  const payload=bytes.subarray(offset+1)
  const signature=bytes.subarray(prefix.length,offset).toString('utf8')
  const sig=Buffer.from(signature,'base64')
  if(sig.length!==64 || signature!==sig.toString('base64') || !verify(null,signedBytes(payload),pub,sig))
    throw new Error('索引签名与公钥不符，未导入。')
  const text=new TextDecoder('utf-8',{fatal:true}).decode(payload)
  const data=indexSchema.safeParse(JSON.parse(text))
  if(!data.success)throw new Error('插件索引字段无效。')
  validateKeys(text)
  const catalog=data.data
  if(catalog.expires<=catalog.issuedAt || catalog.expires-catalog.issuedAt>366*86400000 ||
    /^boteam(?:\b|[-_])/i.test(catalog.publisher.trim()))throw new Error('发布名称或索引有效期无效。')
  const ids=new Set<string>()
  for(const entry of catalog.plugins){
    const {id}=entry.summary
    if(ids.has(id) || /^boteam(?:-|$)/.test(id))throw new Error('索引包含重复或保留的插件标识。')
    ids.add(id)
    if(entry.data!==undefined){
      const raw=Buffer.from(entry.data,'base64')
      if(raw.toString('base64')!==entry.data)throw new Error('内嵌包内容格式无效。')
      verifiedFile(entry,raw)
    }
  }
  return catalog
}
