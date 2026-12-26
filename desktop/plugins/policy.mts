import { z } from 'zod'
import { storedJson } from '../../shared/guards.mts'
import type { PluginGrant, PluginManifest, PluginResult, PluginScope } from '../../shared/contracts/plugins.mts'
import type { WorkspaceOptions } from '../workspace-types.mts'
import type { Database } from '../database.mts'
import type { BotOwnTools } from '../bot-own-tools.mts'
import type { BotProfiles } from '../bot-profiles.mts'
import { capability, digest, digestString, identifier } from './manifest.mts'

export const entityId=z.string().min(1).max(120)
export const scopeSchema=z.strictObject({botId:entityId,chatId:entityId.nullable()})
export const serviceBinding=z.strictObject({ref:identifier,name:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),revision:digestString})
export const capabilities=z.array(capability).max(10)
export interface PluginContext extends Pick<WorkspaceOptions,'safeStorage'|'serviceRequest'> {
  db: Database
  profiles: Pick<BotProfiles,'home'|'isPaused'|'workspaceKind'>
  tools: Pick<BotOwnTools,'read'>
  bindingRevision(accountId:string): number
  supportsTurnTool?(provider:string,scope:PluginScope):boolean
  notify(): void
  safeMode: boolean
  lifetime: AbortSignal
}

type Subject = {name:string; accountId:string; provider:string; identity:string; identityRevision:number}
function principal(ctx: PluginContext, botId:string) {
  const row=ctx.db.get<Subject>(`SELECT b.name,b.accountId,a.provider,a.identity,
    (SELECT identityRevision FROM plugin_state WHERE id=1) AS identityRevision FROM bots b
    JOIN bot_profiles p ON p.botId=b.id JOIN account_details a ON a.id=b.accountId
    WHERE b.id=? AND b.archived=0 AND a.status='ready'`,botId)
  if (!row || !row.identity || row.identity.startsWith('source:') || !Number.isSafeInteger(row.identityRevision) || ctx.profiles.isPaused(botId))
    throw new Error('此 Bot 不可用，请检查是否已暂停或需要重新登录账号。')
  return {...row,generation:ctx.bindingRevision(row.accountId),binding:digest(JSON.stringify([row.accountId,row.provider,row.identity]))}
}

export function pluginSubject(ctx: PluginContext, scope: PluginScope) {
  const {botId,chatId}=scope
  const owner=principal(ctx,botId)
  if (chatId===null) return {...owner,kind:'draft' as const,title:''}
  const row=ctx.db.get<{kind:string; name:string; members:number}>(`SELECT c.kind,c.name,
    (SELECT COUNT(*) FROM members WHERE chatId=c.id) AS members FROM chats c
    JOIN members m ON m.chatId=c.id AND m.botId=?
    WHERE c.id=? AND NOT EXISTS(SELECT 1 FROM chat_organization WHERE chatId=c.id AND archived)
    AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats WHERE chatId=c.id)
    AND NOT EXISTS(SELECT 1 FROM agent_sessions WHERE chatId=c.id)
    AND NOT EXISTS(SELECT 1 FROM agent_terminal_chats WHERE chatId=c.id)`,botId,chatId)
  if (row?.kind==='direct' && row.members===1 && ctx.profiles.workspaceKind(chatId,botId)==='private')
    return {...owner,kind:'private' as const,title:row.name}
  if (row?.kind==='group') return {...owner,kind:'group' as const,title:row.name}
  throw new Error('此会话或成员不支持工作台插件。')
}

function tools(ctx: PluginContext, botId: string) {
  const current=ctx.tools.read(botId,ctx.profiles.home(botId))
  if (!current.active) throw new Error('请先在 Bot 工具设置中确认当前配置。')
  // The same URL can acquire a new local OAuth grant without changing bot-tools.json.
  // Only bind to the generation. Never read the encrypted secret or expose the grant ID.
  const auth=ctx.db.all<{name:string; url:string; grant:string; state:string}>(
    'SELECT name,url,grant,state FROM bot_oauth_tools WHERE botId=? ORDER BY name',botId)
    .filter(row=>current.servers.some(server=>server.name===row.name && server.url===row.url))
  const revision=auth.length ? digest(JSON.stringify([current.revision,auth.map(row=>[row.name,row.grant,row.state])])) : current.revision
  return {...current,auth,revision}
}

export function pluginServices(ctx: PluginContext, botId: string) {
  principal(ctx,botId)
  const config=tools(ctx,botId)
  return {names:config.servers.map(item=>item.name),revision:config.revision}
}

export function checkGrant(ctx: PluginContext, manifest: PluginManifest, requested: PluginGrant) {
  const {scope,capabilities:allowed,bindings}=requested
  const subject=pluginSubject(ctx,scope)
  if (!allowed.length || new Set(allowed).size!==allowed.length ||
      allowed.some(id=>!manifest.capabilities.some(cap=>cap.id===id) || (subject.kind!=='private' && id!=='draft.insert')) ||
      manifest.capabilities.some(cap=>cap.required && !allowed.includes(cap.id)))
    throw new Error('请选择适用于此会话的权限，并确认所有必需项。')
  if (bindings.length) {
    if (!allowed.includes('service.check') || new Set(bindings.map(b=>b.ref)).size!==bindings.length)
      throw new Error('请先批准工具状态检查。')
    const config=pluginServices(ctx,scope.botId)
    for (const binding of bindings) {
      if (!manifest.contributes.serviceRefs.some(s=>s.id===binding.ref) || !config.names.includes(binding.name) ||
          binding.revision!==config.revision) throw new Error('工具已更改，请重新选择。')
    }
  }
  return subject
}

type GrantRecord = {id:string; botId:string; chatId:string; binding:string; capabilities:string}
export function readGrants(ctx:PluginContext, id:string, hash:string, scope?:PluginScope) {
  const rows=ctx.db.all<GrantRecord>(`SELECT id,botId,chatId,binding,capabilities FROM plugin_grants
    WHERE installId=? AND digest=? AND (? IS NULL OR (botId=? AND chatId=?))`,
    id,hash,scope?.botId??null,scope?.botId??null,scope?.chatId??'')
  const result:PluginGrant[]=[]
  for (const row of rows) {
    const target=scopeSchema.safeParse({botId:row.botId,chatId:row.chatId===''?null:row.chatId})
    const parsed=capabilities.safeParse(storedJson(row.capabilities))
    if (!target.success || !parsed.success) continue
    try {
      const verified=pluginSubject(ctx,target.data)
      if (row.binding!==verified.binding || (verified.kind!=='private' && parsed.data.some(c=>c!=='draft.insert'))) continue
      const found=ctx.db.all('SELECT ref,name,revision FROM plugin_bindings WHERE grantId=?',row.id)
      const bindings=z.array(serviceBinding).max(64).safeParse(found)
      if (bindings.success) result.push({scope:target.data,capabilities:parsed.data,bindings:bindings.data})
    } catch { /* A removed or unavailable actor conveys no authority. */ }
  }
  return result
}

export function serviceStatus(ctx:PluginContext, grant:PluginGrant, ref:string):PluginResult['status'] {
  const binding=grant.bindings.find(b=>b.ref===ref)
  if (!binding) return 'unbound'
  const {botId}=grant.scope
  const subject=pluginSubject(ctx,grant.scope)
  if (!['codex','claude','antigravity'].includes(subject.provider)) return 'unsupported'
  try {
    const config=tools(ctx,botId)
    const service=config.servers.find(s=>s.name===binding.name)
    if (!service) return 'changed'
    const row=config.auth.find(item=>item.name===service.name)
    if (row && !['public','headers','connected'].includes(row.state)) return 'login'
    return binding.revision===config.revision ? 'configured' : 'changed'
  } catch {return 'changed'}
}
