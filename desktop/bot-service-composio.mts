import type { ServiceRequest, ComposioSession } from './bot-service-types.mts'
import { errorStatus } from './errors.mts'
import { limitedBytes, serviceFetch } from './bot-service-network.mts'

export interface ComposioToolkit {
  slug: string
  name: string
  no_auth?: boolean
  auth_schemes?: string[]
  auth_config_details?: { mode: string }[]
  composio_managed_auth_schemes?: string[]
  meta?: { description?: string }
}
interface Page<T> { items: T[], next_cursor?: string | null }
interface AuthConfig { id: string, status: string, toolkit: { slug: string } }
export interface ConnectedAccount extends AuthConfig {
  user_id?: string
  status_reason?: string
  state?: { val?: { displayName?: string } }
}
export type ComposioAccount = Awaited<ReturnType<Composio['accounts']>>[number]

const base='https://backend.composio.dev/api/v3.1'
export const composioAuthConfigsUrl='https://dashboard.composio.dev/~/project/auth-configs'
const settings={manage_connections:{enable:false},workbench:{enable:false}}
export const composioUser=(botId: string)=>'boteam-bot-'+botId
export function toolkitSignIn(toolkit: ComposioToolkit): 'none' | 'composio' | 'key' | 'own' {
  // A toolkit list describes schemes in upper case; the detail endpoint can return lower-case modes.
  const listed=toolkit.auth_schemes?.length ? toolkit.auth_schemes : (toolkit.auth_config_details || []).map(row=>row.mode)
  const schemes=listed.map(value=>String(value).toUpperCase())
  if (toolkit.no_auth || schemes.length && schemes.every(value=>value==='NO_AUTH')) return 'none'
  if (toolkit.composio_managed_auth_schemes?.length) return 'composio'
  if (schemes.some(value=>['API_KEY','BEARER_TOKEN','BASIC','BASIC_WITH_JWT'].includes(value))) return 'key'
  return 'own'
}
export function accountState(status: unknown, reason?: string) {
  if (/before authorization/i.test(reason || '')) return 'failed'
  switch (String(status).toUpperCase()) {
    case 'ACTIVE': return 'active'
    case 'INITIALIZING':
    case 'INITIATED': return 'pending'
    case 'FAILED': return 'failed'
    default: return 'expired'
  }
}
export class Composio {
  readonly key: string
  readonly send: ServiceRequest
  readonly signal: AbortSignal

  constructor(key: string, send: ServiceRequest | undefined, signal: AbortSignal) {this.key=key;this.send=serviceFetch(null,send);this.signal=signal}
  async request<T extends object = Record<string, unknown>>(path: string, method='GET', body?: object): Promise<T> {
    const response=await this.send(base+path,{method,headers:{'x-api-key':this.key,...(body && {'content-type':'application/json'})},
      ...(body && {body:JSON.stringify(body)}),signal:this.signal})
    if (!response.ok) {
      const bytes=await limitedBytes(response.body,64*1024)
      let slug: string | undefined
      try {slug=JSON.parse(bytes.toString('utf8')).error?.slug} catch { /* Some service errors have no JSON body. */ }
      const message=slug==='ToolRouterV2_NoManagedAuth' ? '此应用需要你在自己 Composio 项目的 Auth Configs 中添加该应用的 OAuth 客户端，然后重新连接。' :
        ({401:'Composio 拒绝了项目密钥。请在项目设置中更新。',403:'项目密钥缺少此操作的权限。',429:'Composio 项目达到使用上限，请稍后重试。'} as Record<number, string>)[response.status]
      const error=new Error(message || 'Composio 请求失败（HTTP '+response.status+'）。')
      throw Object.assign(error,{status:response.status,slug})
    }
    const bytes=await limitedBytes(response.body,2*1024*1024)
    return JSON.parse(bytes.toString('utf8') || '{}')
  }
  async page<T extends object>(path: string, params: Record<string, string>={}): Promise<T[]> {
    let cursor: string | undefined
    const items: T[]=[]
    for (let i=0;i<20;i++) {
      const query=new URLSearchParams({...params,limit:'100',...(cursor && {cursor})})
      const data=await this.request<Page<T>>(path+'?'+query)
      if (!Array.isArray(data.items)) throw new Error('Composio 返回了无效列表。')
      items.push(...data.items)
      if (!data.next_cursor) return items
      cursor=data.next_cursor
    }
    throw new Error('Composio 列表分页超出范围。')
  }
  async catalog(search?: string, cursor?: string | null) {
    const query=new URLSearchParams({sort_by:'usage',limit:'30'})
    if (search?.trim()) query.set('search',search.trim().slice(0,150))
    if (cursor) query.set('cursor',cursor)
    const data=await this.request<Page<ComposioToolkit>>('/toolkits?'+query)
    const apps=data.items.filter(a=>a.slug!=='composio').map(a=>{
      const signIn=toolkitSignIn(a)
      return {slug:a.slug,name:a.name,description:a.meta?.description?.split('\n')[0]?.slice(0,160),signIn,noAuth:signIn==='none'}
    })
    if (apps.some(row=>row.signIn==='own')) {
      const configs=await this.authConfigs().catch(()=>new Map<string, string>())
      for (const row of apps) if (row.signIn==='own' && configs.has(row.slug)) row.signIn='composio'
    }
    return {apps,cursor:data.next_cursor || null}
  }
  async accounts(botId: string) {
    const user=composioUser(botId)
    return (await this.page<ConnectedAccount>('/connected_accounts',{user_ids:user})).filter(row=>!row.user_id || row.user_id===user)
      .map(row=>({id:row.id,app:row.toolkit.slug,status:accountState(row.status,row.status_reason),label:row.state?.val?.displayName?.trim() || ''}))
  }
  async session(botId: string, saved?: ComposioSession) {
    if (saved) {
      try {await this.request('/tool_router/session/'+encodeURIComponent(saved.id),'PATCH',settings);return saved}
      catch(error) {if (errorStatus(error)!==404) throw error}
    }
    const result=await this.request<{ session_id: string, mcp?: { url: string } }>('/tool_router/session','POST',{user_id:composioUser(botId),...settings})
    const id=result.session_id
    if (typeof id!=='string' || !/^[\w-]+$/.test(id) || result.mcp?.url!=='https://backend.composio.dev/tool_router/'+id+'/mcp')
      throw new Error('Composio 会话返回了不可验证的工具地址。')
    return {id,url:result.mcp.url}
  }
  async authConfigs() {
    const byApp=new Map<string, string>()
    for (const row of await this.page<AuthConfig>('/auth_configs')) {
      if (row.toolkit?.slug && row.id && row.status!=='DISABLED' && !byApp.has(row.toolkit.slug)) byApp.set(row.toolkit.slug,row.id)
    }
    return byApp
  }
  async link(session: ComposioSession, slug: string, configId?: string) {
    const path='/tool_router/session/'+encodeURIComponent(session.id)
    if (configId) {
      const previous=await this.request<{ config?: { auth_configs?: Record<string, string> } }>(path)
      await this.request(path,'PATCH',{auth_configs:{...previous.config?.auth_configs,[slug]:configId}})
    }
    const data=await this.request<{ redirect_url: string, connected_account_id: string }>(path+'/link','POST',{toolkit:slug})
    const url=new URL(data.redirect_url)
    if (url.protocol!=='https:' || url.username || url.password || !data.connected_account_id)
      throw new Error('Composio 登录地址无效。')
    return {url:url.href,id:data.connected_account_id}
  }
  disconnect(account: string) { return this.request('/connected_accounts/'+encodeURIComponent(account),'DELETE') }
  async observe(botId: string, account: { id: string }, tool: string, args: object): Promise<unknown> {
    const result=await this.request('/tools/execute/'+tool,'POST',{user_id:composioUser(botId),connected_account_id:account.id,arguments:args,version:'latest'})
    if (result.successful===false || result.error) throw new Error('Composio 没有返回此应用的巡视数据。')
    return result.data
  }
}
