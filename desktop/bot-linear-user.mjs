import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { serviceFetch } from './bot-service-network.mjs'

async function linearTool(send,record,signal,name,args) {
  const url = 'https://mcp.linear.app/mcp'
  const client = new Client({name:'BoTeam',version:'1'},{capabilities:{}})
  const request = serviceFetch(url,send)
  const transport = new StreamableHTTPClientTransport(new URL(url),{fetch:(input,init={})=>{
    if(new URL(input).href!==url) throw new Error('Linear 服务地址已更改。')
    const headers=new Headers(init.headers)
    headers.set('authorization','Bearer '+record.tokens.access_token)
    return request(input,{...init,headers,signal:AbortSignal.any([signal,init.signal].filter(Boolean))})
  }})
  try {
    await client.connect(transport,{signal})
    const result=await client.callTool({name,arguments:args},undefined,{signal})
    if(result.isError)throw new Error('Linear 无法读取此工作区的信息。')
    return result.structuredContent || JSON.parse(result.content?.find(part=>part.type==='text')?.text || '{}')
  } finally {await client.close().catch(()=>{})}
}

export async function linearUser(send,record,signal,query='me') {
  const who=await linearTool(send,record,signal,'get_user',{query})
  if (!who.id || who.active===false || who.isBot===true) throw new Error('Linear 未找到此工作区中的有效成员。')
  return {account:String(who.id),label:String(who.displayName || who.name || who.email || who.id)}
}
