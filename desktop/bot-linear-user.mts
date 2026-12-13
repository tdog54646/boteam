import type { NamedEntity } from '../shared/renderer-models.mts'
import type { ServiceRequest } from './bot-service-types.mts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { serviceFetch } from './bot-service-network.mts'

interface LinearGrant { tokens: { access_token: string } }
interface LinearUser { id: string, active?: boolean, isBot?: boolean, displayName?: string, name?: string, email?: string }

async function linearTool(send: ServiceRequest | undefined, record: LinearGrant, signal: AbortSignal, name: string | null, args: Record<string, unknown>, {comment,before}: { comment?: boolean, before?: () => void }={}): Promise<unknown> {
  const url = 'https://mcp.linear.app/mcp'
  const client = new Client({name:'BoTeam',version:'1'},{capabilities:{}})
  const request = serviceFetch(url,send)
  const transport = new StreamableHTTPClientTransport(new URL(url),{fetch:(input,init={})=>{
    if(new URL(input).href!==url) throw new Error('Linear 服务地址已更改。')
    const headers=new Headers(init.headers)
    headers.set('authorization','Bearer '+record.tokens.access_token)
    return request(input,{...init,headers,signal:AbortSignal.any([signal,init.signal].filter((value): value is AbortSignal => !!value))})
  }})
  try {
    await client.connect(transport,{signal})
    if(comment) {
      const {tools}=await client.listTools(undefined,{signal})
      const tool=tools.find(item=>['create_comment','save_comment'].includes(item.name) && item.inputSchema?.properties?.issueId && item.inputSchema?.properties?.body &&
        (!args.parentId || item.inputSchema.properties.parentId))
      if(!tool)throw new Error('Linear 未提供原议题的回帖工具。')
      name=tool.name
      before!()
    }
    const result=await client.callTool({name:name!,arguments:args},undefined,{signal})
    if(result.isError)throw new Error('Linear 无法读取此工作区的信息。')
    if(comment)return
    return result.structuredContent || JSON.parse((Array.isArray(result.content) && result.content.find(part=>part.type==='text')?.text) || '{}')
  } finally {await client.close().catch(()=>{})}
}

export async function linearUser(send: ServiceRequest | undefined, record: LinearGrant, signal: AbortSignal, query='me') {
  const who=await linearTool(send,record,signal,'get_user',{query}) as LinearUser
  if (!who.id || who.active===false || who.isBot===true) throw new Error('Linear 未找到此工作区中的有效成员。')
  return {account:String(who.id),label:String(who.displayName || who.name || who.email || who.id)}
}

export async function linearBotLabel(send: ServiceRequest | undefined, token: string, signal: AbortSignal, name: string) {
  const result=await linearTool(send,{tokens:{access_token:token}},signal,'list_issue_labels',{name,limit:100}) as NamedEntity[] | { labels?: NamedEntity[], nodes?: NamedEntity[] }
  const labels=Array.isArray(result) ? result : result.labels || result.nodes || []
  return labels.find(label=>label?.name===name)?.id || ''
}

export function postLinearComment(send: ServiceRequest | undefined, token: string, signal: AbortSignal, args: Record<string, unknown>, before: () => void) {
  return linearTool(send,{tokens:{access_token:token}},signal,null,args,{comment:true,before})
}
