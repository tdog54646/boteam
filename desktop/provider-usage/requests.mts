// This module is the complete allowlist of destinations for usage-only data.
// Selection is from enumerated service IDs, never a URL from IPC or a response.
import { readBoundedJson } from '../bounded-json.mts'
import { isRecord } from '../../shared/guards.mts'
import { usageEnvironment, type UsageInput } from '../../shared/provider-usage.mts'
import { parseProviderUsage } from './parsers.mts'
import { geminiGrant } from './local.mts'

export type Connection = Extract<UsageInput,{action:'save'}>
export const orgId = /^(?:org|wrk|wk)_[A-Za-z0-9]{1,100}$/
export const invalidConnection = () => new Error('请检查用量凭据、区域和工作区 ID。')
export class ExpiredGrant extends Error {}
class UnknownEndpoint extends Error {}

function cookiePairs(secret:string) {
  const values = new Map<string,string>()
  for (const part of secret.replace(/^Cookie:\s*/i,'').split(';')) {
    const index=part.indexOf('=')
    if (index<1) continue
    const value=part.slice(index+1).trim()
    if (value && !/\s/.test(value)) values.set(part.slice(0,index).trim(),value)
  }
  return values
}

export function connectionFor(input:Connection):Connection {
  const {provider,auth,workspace,region} = input
  if (region && provider!=='minimax' && provider!=='zcode' ||
      workspace && !(provider==='opencode-go' && orgId.test(workspace) ||
        provider==='minimax' && /^\d{1,40}$/.test(workspace))) throw invalidConnection()
  const secret=input.secret?.trim() || ''
  if (auth==='environment') {
    if (input.secret!==undefined || !usageEnvironment[provider]) throw invalidConnection()
    return input
  }
  if (auth==='local') {
    if (secret || provider!=='gemini') throw invalidConnection()
    return input
  }
  if (!secret || !/^[\x20-\x7e]+$/.test(secret)) throw invalidConnection()
  if (auth==='key') {
    const key=secret.replace(/^Bearer\s+/i,'')
    if (!key || /\s/.test(key)) throw invalidConnection()
    return {...input,secret:key}
  }
  // Never retain or forward the rest of a pasted browser cookie header.
  const pairs=cookiePairs(secret)
  if (provider==='minimax') {
    const token=pairs.get('_token')
    const group=workspace || pairs.get('minimax_group_id_v2')
    if (!token || group && !/^\d{1,40}$/.test(group)) throw invalidConnection()
    return {...input,workspace:group,secret:'_token='+token+(group?'; minimax_group_id_v2='+group:'')}
  }
  const names=provider==='cursor' ? ['WorkosCursorSessionToken'] : ['__Host-console_session','__Host-auth','auth']
  const selected = names.filter(name=>pairs.has(name)).map(name=>name+'='+pairs.get(name))
  if (!selected.length && !/[;\s=]/.test(secret)) selected.push(names[0]+'='+secret)
  if (!selected.length) throw invalidConnection()
  return {...input,secret:selected.join('; ')}
}

async function readJson(response:Response) {
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status===401 || response.status===403) throw new ExpiredGrant()
    if (response.status===404) throw new UnknownEndpoint()
    throw new Error('Usage unavailable')
  }
  return readBoundedJson(response,2*1024*1024)
}
export async function queryUsage(connection:Connection,request:typeof fetch,signal:AbortSignal) {
  const {provider,auth,region,workspace}=connection
  if (auth==='environment') {
    const name=usageEnvironment[provider]
    const key=name && process.env[name]
    if (!key) throw new ExpiredGrant()
    connection=connectionFor({...connection,auth:'key',secret:key})
  }
  const secret=auth==='local' ? await geminiGrant() : connection.secret
  if (!secret) throw new ExpiredGrant()
  const headers:Record<string,string>={Accept:'application/json'}
  if (auth==='cookie') headers.Cookie=secret
  else headers.Authorization=provider==='zcode'?secret:'Bearer '+secret
  const get=async(url:string,body?:object)=>{
    signal.throwIfAborted()
    const options:RequestInit={headers:{...headers},credentials:'omit',redirect:'error',signal,cache:'no-store'}
    if (body) {
      options.method='POST'
      options.headers={...headers,'Content-Type':'application/json'}
      options.body=JSON.stringify(body)
    }
    return readJson(await request(url,options))
  }
  let data:unknown
  switch(provider) {
    case 'opencode-go': {
      if (connection.auth==='key') {
        if (workspace) headers['x-opencode-org-id']=workspace
        try { data=await get('https://opencode.ai/inference/go/v1/usage') }
        catch(error) {
          if (!(error instanceof UnknownEndpoint)) throw error
          data=await get('https://opencode.ai/zen/go/v1/usage')
        }
      } else {
        let org=workspace
        if (!org) {
          const orgs=await get('https://opencode.ai/console/api/orgs')
          const entries=Array.isArray(orgs) ? orgs : isRecord(orgs) && Array.isArray(orgs.orgs) ? orgs.orgs : []
          if (entries.length===1 && isRecord(entries[0]) && typeof entries[0].id==='string') org=entries[0].id
        }
        if (!org || !orgId.test(org)) throw invalidConnection()
        headers['x-org-id']=org
        headers.Origin='https://opencode.ai'
        headers.Referer='https://opencode.ai/console/'+org+'/go'
        data=await get('https://opencode.ai/console/api/go/status')
      }
      break
    }
    case 'minimax':
      if (workspace) headers['X-Group-Id']=workspace
      if (auth==='cookie') {
        headers.Referer=region==='cn'?'https://platform.minimax.cn/':'https://platform.minimax.io/'
        data=await get(region==='cn'?'https://www.minimax.cn/backend/account/token_plan/remains_percent'
          :'https://platform.minimax.io/v1/api/openplatform/coding_plan/remains')
      } else data=await get(region==='cn'?'https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains'
        :'https://www.minimax.io/v1/token_plan/remains')
      break
    case 'cursor': data=await get('https://cursor.com/api/usage-summary'); break
    case 'mistral-vibe': data=await get('https://api.mistral.ai/v1/billing/budget'); break
    case 'zcode': data=await get(region==='cn'?'https://open.bigmodel.cn/api/monitor/usage/quota/limit'
      :'https://api.z.ai/api/monitor/usage/quota/limit'); break
    case 'deepseek': data=await get('https://api.deepseek.com/user/balance'); break
    case 'kimi': data=await get('https://api.kimi.com/coding/v1/usages'); break
    case 'gemini': {
      const info=await get('https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
        {metadata:{ideType:'GEMINI_CLI',pluginType:'GEMINI'}})
      const project=isRecord(info) && info.cloudaicompanionProject
      if (typeof project!=='string' || !project) return null
      data=await get('https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',{project})
      break
    }
    default: throw invalidConnection()
  }
  const report=parseProviderUsage(provider,data)
  if (!report) return null
  // Even a reflected secret must not reach the renderer, directly or in labels.
  const parts=auth==='cookie'?[...cookiePairs(secret).values()]:[secret]
  const redacted=(value?:string)=>parts.some(s=>value?.includes(s)) ? undefined : value
  report.plan=redacted(report.plan)
  for (const window of report.windows) window.label=redacted(window.label)
  return report
}
