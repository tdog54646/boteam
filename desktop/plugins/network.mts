import { serviceFetch, serviceUrl, limitedBytes } from '../bot-service-network.mts'
import type { ServiceRequest } from '../bot-service-types.mts'

// Only user-entered HTTPS endpoints. Reuse the desktop's DNS-pinned dispatcher.
export function pluginUrl(value:string) {
  const url=serviceUrl(value)
  if (url.protocol!=='https:' || /[?#\\\x00-\x20]/.test(value) || url.href.length>1024 ||
      !/^https:\/\/[^/@]+(?:\/|$)/i.test(value)) throw new Error('请填写不含凭据、参数和片段的 HTTPS 地址。')
  return url.href
}

export function pluginFetch(send?:ServiceRequest) {
  const request=serviceFetch(null,send,15000)
  return async (href:string,init:RequestInit)=>{
    try {
      const url=pluginUrl(href)
      const response=await request(url,{...init,cache:'no-store',referrerPolicy:'no-referrer'})
      if (!response.ok || response.redirected || (response.url && response.url!==url)) {
        await response.body?.cancel()
        throw new Error()
      }
      return response
    } catch {
      throw new Error('无法连接指定的 HTTPS 来源，请检查网络、地址和认证。')
    }
  }
}
export async function pluginBytes(response:Response,limit:number) {
  if (Number(response.headers.get('content-length'))>limit) {
    await response.body?.cancel()
    throw new Error('下载内容太大。')
  }
  return limitedBytes(response.body,limit)
}
