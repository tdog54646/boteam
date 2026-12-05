import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { serviceFetch } from './bot-service-network.mjs'

async function linearTool(send,record,signal,name,args,{comment,before}={}) {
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
    if(comment) {
      const {tools}=await client.listTools(undefined,{signal})
      const tool=tools.find(item=>['create_comment','save_comment'].includes(item.name) && item.inputSchema?.properties?.issueId && item.inputSchema?.properties?.body &&
        (!args.parentId || item.inputSchema.properties.parentId))
      if(!tool)throw new Error('Linear 未提供原议题的回帖工具。')
      name=tool.name
      before()
    }
    const result=await client.callTool({name,arguments:args},undefined,{signal})
    if(result.isError)throw new Error('Linear 无法读取此工作区的信息。')
    if(comment)return
    return result.structuredContent || JSON.parse(result.content?.find(part=>part.type==='text')?.text || '{}')
  } finally {await client.close().catch(()=>{})}
}

export async function linearUser(send,record,signal,query='me') {
  const who=await linearTool(send,record,signal,'get_user',{query})
  if (!who.id || who.active===false || who.isBot===true) throw new Error('Linear 未找到此工作区中的有效成员。')
  return {account:String(who.id),label:String(who.displayName || who.name || who.email || who.id)}
}

export async function linearBotLabel(send,token,signal,name) {
  const result=await linearTool(send,{tokens:{access_token:token}},signal,'list_issue_labels',{name,limit:100})
  const labels=Array.isArray(result) ? result : result.labels || result.nodes || []
  return labels.find(label=>label?.name===name)?.id || ''
}

export function postLinearComment(send,token,signal,args,before) {
  return linearTool(send,{tokens:{access_token:token}},signal,null,args,{comment:true,before})
}
