import type { Database } from './database.mts'
import type { WorkspaceResources, SecretStorage } from './workspace-resources.mts'
import type { BotOwnTools } from './bot-own-tools.mts'
import type { BotNativeConnectors } from './bot-native-connectors.mts'
import type { ServiceAccess, ToolConfigAccess } from './bot-service-access.mts'
import type { SharedTool, ShareServices, SharedSetup } from '../shared/contracts/sharing.mts'
import { randomUUID } from 'node:crypto'
import { scanBotText } from './bot-share-text.mts'

export type ShareServicesContext = Pick<WorkspaceResources, 'db'> & {
  botProfiles: {home(id: string): string}
  botOwnTools: Pick<BotOwnTools, 'read'>
  botServices: {nativeConnectors: Pick<BotNativeConnectors, 'entries'>}
  channels: Pick<SecretStorage, 'unseal'>
}

interface SharedToolHost extends Pick<ServiceAccess,'db'|'checkBot'|'secrets'>, ToolConfigAccess {
  workspace: Pick<ShareServicesContext,'botProfiles'> & {botOwnTools:Pick<BotOwnTools,'save'>}
}

interface SetupRow { id: string, kind: 'tool' | 'connector', name: string, setup: string }

const connectorKinds=new Set(['github','slack','linear','google','composio'])
const forbiddenHeader=/^(?:host|cookie|set-cookie|content-length|connection|proxy-.*|forwarded|x-forwarded-.*|transfer-encoding|origin|referer|upgrade|accept|content-type|mcp-.*)$/i
const validHeaderName=(name: unknown): name is string=>typeof name==='string' && /^[A-Za-z][\w-]{0,63}$/.test(name) && !forbiddenHeader.test(name)
export function normalizeToolHeaders(values: unknown): Record<string, string> {
  if (!values || typeof values!=='object' || Array.isArray(values)) throw new Error('认证请求头格式无效。')
  const entries = Object.entries(values as Record<string, unknown>)
  const invalidEntry = ([name,value]: [string, unknown]): boolean => !validHeaderName(name) ||
      typeof value!=='string' || !value.trim() || value.length>4096 || /[\r\n\0]/.test(value)
  if (!entries.length || entries.length>16 || !entries.every((entry): entry is [string, string] => !invalidEntry(entry)))
    throw new Error('请填写有效的认证请求头名称和值。')
  const normalized=Object.fromEntries(entries.map(([name,value])=>[name.toLowerCase(),value.trim()]))
  if (Object.keys(normalized).length!==entries.length) throw new Error('认证请求头名称重复。')
  return normalized
}
function toolEntry(tool: Partial<SharedTool>): SharedTool {
  if (!tool || typeof tool.name!=='string' || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) ||
      ['boteam','__proto__','constructor','prototype'].includes(tool.name.toLowerCase()) ||
      typeof tool.url!=='string' || tool.url.length>2048) throw new Error('分享中的 MCP 工具无效。')
  const url=new URL(tool.url)
  if (!['http:','https:'].includes(url.protocol)) throw new Error('分享中的工具需要 HTTP 地址。')
  url.username='';url.password='';url.search='';url.hash=''
  if (scanBotText(decodeURIComponent(url.href)).some(f=>f.kind==='secret') || /\b[A-Za-z0-9_-]{32,}\b/.test(url.pathname) || /\/tool_router\/[^/]+\/mcp$/.test(url.pathname))
    throw new Error('工具地址含有私有令牌或会话标识。')
  const headerNames=tool.headerNames ?? []
  if (!Array.isArray(headerNames) || headerNames.length>16 || headerNames.some(name=>!validHeaderName(name))) throw new Error('分享中的工具认证字段无效。')
  return {name:tool.name,url:url.href,headerNames:[...new Set(headerNames.map(name=>name.toLowerCase()))].sort()}
}
export function serviceDescriptors(value: ShareServices): ShareServices {
  const tools=value.tools ?? [], connectors=value.connectors ?? []
  if (!Array.isArray(tools) || tools.length>32 || !Array.isArray(connectors) || connectors.length>8) throw new Error('分享的工具或连接器数量无效。')
  const entries=tools.map(toolEntry), hints=[...new Set(connectors.filter(c=>c && typeof c==='object').map(c=>c.kind))]
  if (new Set(entries.map(e=>e.name.toLowerCase())).size!==entries.length || hints.some(h=>!connectorKinds.has(h))) throw new Error('分享中的工具名称重复或连接器未知。')
  return {...(entries.length && {tools:entries}),...(hints.length && {connectors:hints.map(kind=>({kind}))})}
}
export function selectShareServices(ws: ShareServicesContext, id: string, selection?: ShareServices) {
  const config=ws.botOwnTools.read(id,ws.botProfiles.home(id))
  const tools: SharedTool[]=[]
  const hints=new Set<string>()
  for(const entry of ws.botServices.nativeConnectors.entries(id)) hints.add(entry.provider)
  if (ws.db.get('SELECT 1 FROM bot_google_bindings WHERE botId=?',id)) hints.add('google')
  if (ws.db.get('SELECT 1 FROM bot_composio_sessions WHERE botId=?',id)) hints.add('composio')
  for (const row of ws.db.all<{ url: string }>("SELECT url FROM bot_oauth_tools WHERE botId=?",id)) {
    const host=new URL(row.url).hostname
    if (host==='mcp.slack.com') hints.add('slack')
    if (host==='mcp.linear.app') hints.add('linear')
    if (host==='api.githubcopilot.com') hints.add('github')
  }
  if (config.active) for (const server of config.servers.filter(row=>typeof row.url === 'string')) {
    try {
      const row=ws.db.get<{ state: string, secret: Uint8Array }>("SELECT state,secret FROM bot_oauth_tools WHERE botId=? AND name=? AND url=?",id,server.name,server.url!)
      const headerNames=row?.state==='headers' ? Object.keys(JSON.parse(ws.channels.unseal(row.secret)).headers) : []
      tools.push(toolEntry({...server,headerNames}))
    } catch { /* A session-specific URL or unavailable credential cannot be published. */ }
  }
  const choices={tools,connectors:[...hints].map(kind=>({kind}))}
  if (!selection) return choices
  const picked=serviceDescriptors(selection)
  for (const tool of picked.tools || []) if (!tools.some(row=>JSON.stringify(row)===JSON.stringify(tool))) throw new Error('MCP 工具已更改，请重新核对分享内容。')
  for (const c of picked.connectors || []) if (!hints.has(c.kind)) throw new Error('连接器已更改，请重新核对分享内容。')
  return picked
}
export function initSharedServices(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS bot_shared_services(id TEXT PRIMARY KEY,botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,name TEXT NOT NULL,setup TEXT NOT NULL)`)
}
export function stageSharedServices(db: Database, botId: string, template: ShareServices) {
  for (const tool of template.tools || []) db.run("INSERT INTO bot_shared_services VALUES(?,?,'tool',?,?)",randomUUID(),botId,tool.name,JSON.stringify(tool))
  for (const {kind} of template.connectors || []) db.run("INSERT INTO bot_shared_services VALUES(?,?,'connector',?,'{}')",randomUUID(),botId,kind)
}
export function sharedSetup(services: Pick<ServiceAccess,'db'>, id: string): SharedSetup[] {
  return services.db.all<SetupRow>('SELECT id,kind,name,setup FROM bot_shared_services WHERE botId=? ORDER BY rowid',id).map(({setup,...row})=>({...row,...JSON.parse(setup)}))
}
export function installSharedTool(services: SharedToolHost, botId: string, id: string, headers?: Record<string, string>) {
  services.checkBot(botId)
  const source=sharedSetup(services,botId).find(row=>row.id===id && row.kind==='tool')
  if (!source || source.kind!=='tool') throw new Error('找不到这份待确认工具。')
  const {name,url,headerNames}=toolEntry(source)
  if (!headers || typeof headers!=='object' || Array.isArray(headers) || Object.keys(headers).length!==headerNames.length ||
      headerNames.some(key=>!Object.hasOwn(headers,key) || typeof headers[key]!=='string' || !headers[key].trim() || headers[key].length>4096 || /[\r\n\0]/.test(headers[key])))
    throw new Error('请在本机填写此工具所需的认证字段。')
  if (headerNames.length && new URL(url).protocol!=='https:' && !['127.0.0.1','[::1]','localhost'].includes(new URL(url).hostname))
    throw new Error('发送认证字段需要 HTTPS。')
  const sealed=headerNames.length ? services.secrets.seal(JSON.stringify({headers})) : null
  const home=services.workspace.botProfiles.home(botId)
  const config=services.config(botId)
  services.db.transaction(()=>{
    if (sealed) services.db.run("INSERT INTO bot_oauth_tools VALUES(?,?,?,?,?,'headers')",botId,name,url,randomUUID(),sealed)
    services.workspace.botOwnTools.save(botId,home,{revision:config.revision,tool:{name,url}})
    services.db.run('DELETE FROM bot_shared_services WHERE id=? AND botId=?',id,botId)
  })
}
