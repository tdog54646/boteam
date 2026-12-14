import type { ServiceAccess, ToolConfigAccess, ComposioAccess } from './bot-service-access.mts'
import type { BotNativeConnectors } from './bot-native-connectors.mts'
import type { Composio, ComposioAccount } from './bot-service-composio.mts'
import type { NativeRelay, ProtectedTool, ServiceRequest, ToolBinding, RelayRequest, ServiceRelay } from './bot-service-types.mts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

interface PatrolHost extends Pick<ServiceAccess,'db'|'checkBot'|'controller'>, ToolConfigAccess, ComposioAccess {
  connected(id:string): ToolBinding[]
  nativeConnectors: Pick<BotNativeConnectors,'entries'>
  forward(entry: ServiceRelay, init: RelayRequest): Promise<Response>
}

interface PatrolRow {
  title?: string
  identifier?: string
  text?: string
  channel?: { name?: string }
  state?: { name?: string, type?: string }
  status?: string
  url?: string
  permalink?: string
  html_url?: string
}
interface PatrolData {
  user_id?: string
  messages?: { matches?: PatrolRow[] }
  viewer?: { assignedIssues?: { nodes?: PatrolRow[] } }
  issues?: PatrolRow[]
  items?: PatrolRow[]
  results?: PatrolRow[]
}
type PatrolObservation = ReturnType<typeof observation>

function asObject(value: unknown): unknown {
  if (typeof value!=='string') return value
  try {return JSON.parse(value)} catch {return null}
}
function unwrap(value: unknown): PatrolData | null {
  let data=asObject(value)
  for (let i=0;i<4 && data && typeof data==='object' && 'data' in data && data.data;i++) data=asObject(data.data)
  return data && typeof data === 'object' ? data as PatrolData : null
}
function observation(source: string, title: unknown, text: unknown, url?: string) {
  if (!title) return null
  let link
  try {const parsed=new URL(url || '');if(parsed.protocol==='https:' && !parsed.username && !parsed.password) link=parsed.href} catch { /* Some records have no link. */ }
  return {source,title:String(title).slice(0,160),text:String(text || '').slice(0,500),...(link && {url:link})}
}
const since=()=>new Date(Date.now()-7*24*60*60*1000).toISOString().slice(0,10)

async function composioFacts(api: Composio, id: string, account: ComposioAccount) {
  const run=async(tool: string, args: object)=>unwrap(await api.observe(id,account,tool,args))
  if (account.app==='slack') {
    const me=await run('SLACK_TEST_AUTH',{})
    if (!me || !/^\w+$/.test(me.user_id || '')) throw new Error('Slack 未能确认当前用户。')
    const result=await run('SLACK_SEARCH_MESSAGES',{query:'<@'+me.user_id+'> after:'+since(),sort:'timestamp',sort_dir:'desc',count:8})
    return (result?.messages?.matches || []).map(row=>observation('Slack',row.text,row.channel?.name,row.permalink))
  }
  if (account.app==='linear') {
    // The entire query is host-owned and contains only a bounded selection on the authenticated viewer.
    const query='query { viewer { assignedIssues(first: 8, orderBy: updatedAt, filter: { updatedAt: { gte: "'+since()+'" }, state: { type: { nin: ["completed","canceled"] } } }) { nodes { identifier title url state { name } } } } }'
    const result=await run('LINEAR_RUN_QUERY_OR_MUTATION',{query_or_mutation:query})
    return (result?.viewer?.assignedIssues?.nodes || []).map(row=>observation('Linear',row.identifier+' '+row.title,row.state?.name,row.url))
  }
  const result=await run('GITHUB_SEARCH_ISSUES',{q:'is:pr is:open review-requested:@me updated:>='+since(),per_page:8})
  return (result?.items || []).map(row=>observation('GitHub',row.title,'等待你的审查',row.html_url))
}
const nativeSources=new Map([['mcp.linear.app','Linear'],['mcp.slack.com','Slack'],['api.githubcopilot.com','GitHub']])

async function nativeFacts(services: PatrolHost, entry: NativeRelay | ProtectedTool, source: string, signal: AbortSignal) {
  const client=new Client({name:'BoTeam patrol',version:'1'},{capabilities:{}})
  const forward: ServiceRequest=async(input,init={})=>{
    if (new URL(input).href!==entry.url) throw new Error('巡视工具地址已更改。')
    return services.forward(entry,{...init,headers:Object.fromEntries(new Headers(init.headers)),signal:AbortSignal.any([signal,init.signal].filter((value): value is AbortSignal => !!value))})
  }
  const transport=new StreamableHTTPClientTransport(new URL(entry.url),{fetch:forward})
  try {
    await client.connect(transport,{signal})
    const {tools}=await client.listTools({},{signal})
    const candidates=source==='Slack' ? ['slack_search','slack_search_messages','search_messages'] :
      source==='Linear' ? ['list_issues'] : ['search_pull_requests','search_issues']
    const tool=tools.find(t=>candidates.includes(t.name) && t.annotations?.readOnlyHint===true && t.annotations?.destructiveHint!==true)
    if (!tool) return []
    const args=source==='Linear' ? {assignee:'me',updatedAt:'-P7D',limit:8} :
      source==='Slack' ? {query:'to:me after:'+since()} : {query:'is:open is:pr review-requested:@me updated:>='+since(),perPage:8}
    const result=await client.callTool({name:tool.name,arguments:args},undefined,{signal})
    if (result.isError) throw new Error('只读查询失败。')
    const raw=result.structuredContent ?? (Array.isArray(result.content) && result.content.find(row=>row.type==='text')?.text)
    const data=unwrap(raw)
    const rows: PatrolRow[] | undefined=Array.isArray(data) ? data : data?.issues || data?.items || data?.messages?.matches || data?.results
    if (!Array.isArray(rows)) return []
    return rows.filter(row=>source!=='Linear' || !['completed','canceled','done','cancelled'].includes(String(row.status || row.state?.type || '').toLowerCase()))
      .slice(0,8).map(row=>observation(source,row.title || row.text,row.identifier || row.channel?.name || '',row.url || row.html_url || row.permalink))
  } finally {await client.close().catch(()=>{})}
}
export async function readBotServicePatrol(services: PatrolHost, id: string, {signal=services.controller.signal}={}) {
  services.checkBot(id)
  const rows: PatrolObservation[]=[]
  const jobs: Promise<number | void>[]=[]
  const failures: { source: string, message: string }[]=[]
  const bounded=()=>AbortSignal.any([signal,services.controller.signal,AbortSignal.timeout(12000)])
  const add=(source: string, read: () => Promise<PatrolObservation[]>)=>jobs.push(Promise.resolve().then(read).then(found=>rows.push(...found)).catch(()=>{
    if (!signal.aborted) failures.push({source,message:'该来源的巡视查询未完成。'})
  }))
  const own=services.connected(id).filter(x=>x.state==='connected')
  for (const entry of services.nativeConnectors.entries(id)) {
    const source=nativeSources.get(new URL(entry.url).hostname)
    if (source) add(source,()=>nativeFacts(services,entry,source,bounded()))
  }
  if (own.length) {
    const config=services.config(id)
    for (const row of own.slice(0,12)) {
      const source=nativeSources.get(new URL(row.url).hostname)
      if (!source || !config.active || !config.servers.some(s=>s.name===row.name && s.url===row.url)) continue
      const {grant}=services.db.get<{ grant: string }>('SELECT grant FROM bot_oauth_tools WHERE botId=? AND name=?',id,row.name)!
      add(source,()=>nativeFacts(services,{...row,grant,botId:id},source,bounded()))
    }
  }
  if (services.db.get('SELECT 1 FROM bot_composio_sessions WHERE botId=?',id)) {
    try {
      const {api}=services.api(bounded())
      for (const account of (await api.accounts(id)).filter(a=>a.status==='active' && ['slack','linear','github'].includes(a.app)).slice(0,12))
        add(account.app,()=>composioFacts(api,id,account))
    } catch {failures.push({source:'Composio',message:'无法读取此 Bot 已连接的账号。'})}
  }
  await Promise.all(jobs)
  signal.throwIfAborted()
  return {observations:[...new Map(rows.filter(row=>row!==null).map(r=>[r.url || r.source+' '+r.title,r])).values()].slice(0,30),failures}
}
