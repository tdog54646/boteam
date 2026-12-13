import type { IncomingHttpHeaders } from 'node:http'
import {createHash,createHmac,timingSafeEqual} from 'node:crypto'

export function signingKey(value: unknown) {
  if (typeof value!=='string' || value.length>1024) throw new Error('Webhook 签名密钥无效。')
  const encoded=value.trim().replace(/^whsec_/,'')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Webhook 签名密钥无效。')
  const key=Buffer.from(encoded,'base64')
  if (key.length<16 || key.toString('base64').replace(/=+$/,'')!==encoded.replace(/=+$/,'')) throw new Error('Webhook 签名密钥无效。')
  return key
}

export function verifyEvent(secret: string, headers: IncomingHttpHeaders, raw: Uint8Array, now=Date.now()) {
  const id=headers['webhook-id'], timestamp=headers['webhook-timestamp'], signatures=headers['webhook-signature']
  const invalid=()=>Object.assign(new Error('事件签名无效或已过期。'),{status:401})
  if (typeof id!=='string' || !/^[\w.-]{1,180}$/.test(id) || typeof timestamp!=='string' || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(now/1000)-Number(timestamp))>300 || typeof signatures!=='string' || signatures.length>4096) throw invalid()
  const expected=createHmac('sha256',signingKey(secret)).update(id+'.'+timestamp+'.').update(raw).digest()
  if (!signatures.split(/\s+/).some(part=>{
    const signature=/^v1,([A-Za-z0-9+/]{43}=)$/.exec(part)?.[1]
    return signature && timingSafeEqual(expected,Buffer.from(signature,'base64'))
  })) throw invalid()
  return {id,hash:createHash('sha256').update(raw).digest('hex')}
}

export function proxyOrigin(value: string) {
  const url=new URL(value)
  if (url.protocol!=='https:' || url.username || url.password || url.pathname!=='/' || url.hash || url.search)
    throw new Error('请填写 HTTPS 代理的来源地址。')
  return url.origin
}
