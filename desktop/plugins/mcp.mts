import { z } from 'zod'
import type { ServiceRequest } from '../bot-service-types.mts'
import { digest } from './manifest.mts'
import { pluginBytes, pluginFetch } from './network.mts'

const maxResponse=256*1024
const protocol='2025-11-25'
const invalid=()=>new Error('不支持此 MCP 服务响应。只接受提供单个 query 参数的文本检索工具。')
const description=z.string().max(2000).refine(text=>!/[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text))
const compatible=z.object({
  name:z.string(),description:description.optional(),
  inputSchema:z.strictObject({
    type:z.literal('object'),additionalProperties:z.literal(false).optional(),required:z.tuple([z.literal('query')]),
    properties:z.strictObject({query:z.strictObject({type:z.literal('string'),description:description.optional(),title:description.optional()})}),
    $schema:z.string().optional(),title:description.optional(),description:description.optional(),
  }),
  annotations:z.object({destructiveHint:z.literal(false).optional(),readOnlyHint:z.literal(true).optional()}).optional(),
})
const discovery=z.object({tools:z.array(z.looseObject({name:z.string().max(128)})).max(256),nextCursor:z.string().max(2048).optional()})
const initialized=z.object({protocolVersion:z.enum([protocol,'2025-06-18','2025-03-26']),capabilities:z.object({tools:z.object({})})})
const content=z.object({isError:z.literal(false).optional(),content:z.array(z.object({
  type:z.literal('text'),text:z.string().max(16000),
})).max(32)})
function responseData(text:string,id:number) {
  try {
    const msg=z.strictObject({jsonrpc:z.literal('2.0'),id:z.literal(id),result:z.unknown()}).parse(JSON.parse(text))
    if(!msg.result)throw invalid()
    return msg.result
  }catch{throw invalid()}
}
async function readResult(response:Response,id:number) {
  const type=response.headers.get('content-type')??''
  if(/^application\/json\b/i.test(type))return responseData((await pluginBytes(response,maxResponse)).toString('utf8'),id)
  if(!/^text\/event-stream\b/i.test(type) || !response.body) {
    await response.body?.cancel()
    throw invalid()
  }
  const decoder=new TextDecoder('utf-8',{fatal:true})
  let size=0,text=''
  // Stop after the matching response. No server-initiated requests, GET stream, or replay.
  for await(const chunk of response.body) {
    size+=chunk.length
    if(size>maxResponse)throw invalid()
    text+=decoder.decode(chunk,{stream:true})
    const parts=text.split(/\r?\n\r?\n/)
    text=parts.pop()!
    for(const part of parts) {
      const data=part.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n')
      if(data)return responseData(data,id)
    }
  }
  throw invalid()
}

interface Options {
  url:string;token:string;name:string;send?:ServiceRequest;signal:AbortSignal;verify:()=>void
}
export async function withSearchTool<T>(options:Options,callback:(tool:{hash:string;description:string;search:(q:string)=>Promise<string[]>})=>Promise<T>) {
  const {url,token,name,verify}=options
  const request=pluginFetch(options.send)
  const signal=AbortSignal.any([options.signal,AbortSignal.timeout(18000)])
  let version:string='',session='',counter=0
  const headers=()=>({'Content-Type':'application/json',Accept:'application/json, text/event-stream',
    ...(token && {Authorization:'Bearer '+token}),...(session && {'Mcp-Session-Id':session}),
    ...(version && {'MCP-Protocol-Version':version})})
  async function rpc(method:string,params?:unknown){
    const id=method==='notifications/initialized'?undefined:++counter
    verify()
    signal.throwIfAborted()
    const res=await request(url,{method:'POST',headers:headers(),signal,body:JSON.stringify({jsonrpc:'2.0',id,method,params})})
    if(method==='initialize'){
      session=res.headers.get('mcp-session-id')??''
      if(!/^[\x21-\x7e]{0,512}$/.test(session)){session='';await res.body?.cancel();throw invalid()}
    }
    if(!id){
      await res.body?.cancel()
      if(res.status!==202 && res.status!==204)throw invalid()
      return
    }
    let result:unknown
    try{result=await readResult(res,id)}catch{throw invalid()}
    if(token && JSON.stringify(result).includes(token))throw invalid()
    verify()
    return result
  }
  try{
    const init=initialized.safeParse(await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'BoTeam',version:'1'}}))
    if(!init.success)throw invalid()
    version=init.data.protocolVersion
    await rpc('notifications/initialized')
    let cursor:string|undefined
    let found:unknown
    for(let page=0;page<4;page++){
      const list=discovery.safeParse(await rpc('tools/list',cursor?{cursor}:{}))
      if(!list.success)throw invalid()
      for(const candidate of list.data.tools)if(candidate.name===name){
        if(found)throw invalid()
        found=candidate
      }
      cursor=list.data.nextCursor
      if(!cursor)break
    }
    const tool=compatible.safeParse(found)
    if(!tool.success || cursor)throw invalid()
    const hash=digest(JSON.stringify([version,found]))
    return await callback({hash,description:tool.data.description??'',async search(query){
      const result=content.safeParse(await rpc('tools/call',{name,arguments:{query}}))
      if(!result.success)throw invalid()
      const texts=result.data.content.map(c=>c.text)
      if(Buffer.byteLength(JSON.stringify(texts))>32768)throw invalid()
      return texts
    }})
  }finally{
    if(session && !signal.aborted) {
      try {
        verify()
        const done=await request(url,{method:'DELETE',headers:headers(),signal:AbortSignal.any([signal,AbortSignal.timeout(1200)])})
        await done.body?.cancel()
      }catch{ /* Best effort session termination. No reconnection. */ }
    }
  }
}
