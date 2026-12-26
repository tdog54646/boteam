import { sign, type KeyObject } from 'node:crypto'
import { basicInfo, type ParsedPlugin } from '../desktop/plugins/manifest.mts'
import { indexMagic, indexSchema, signedBytes, type SignedCatalog } from '../desktop/plugins/signed-index.mts'

export function release(file:ParsedPlugin,notes:string,inline:boolean) {
  const {manifest,bytes,digest}=file
  return {summary:basicInfo(manifest),minimum:manifest.engines.boteam,notes,size:bytes.length,digest,
    ...(inline && {data:bytes.toString('base64')})}
}
export function signIndex(key:KeyObject,index:SignedCatalog) {
  if(key.asymmetricKeyType!=='ed25519' || key.type!=='private')throw new Error('仅接受 Ed25519 发行密钥。')
  const payload=Buffer.from(JSON.stringify(indexSchema.parse(index))+'\n')
  const signature=sign(null,signedBytes(payload),key).toString('base64')
  return Buffer.concat([Buffer.from(indexMagic+' '+signature+'\n'),payload])
}
