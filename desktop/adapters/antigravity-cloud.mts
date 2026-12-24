import { readBoundedJson } from '../bounded-json.mts'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { isRecord, storedJson } from '../../shared/guards.mts'
import type { AntigravityAccess } from '../../shared/provider-accounts.mts'
import { privateProfile } from './antigravity-profile.mts'
import { authenticatePersonal, withAcp } from './antigravity-acp.mts'
import type { LoginRequest } from './types.mts'

export async function cloudProfile(bin:string,source:string,cloud:AntigravityAccess,create=false) {
  const base=await privateProfile(bin,source)
  const profile={...base,method:cloud.method}
  const env=profile.env
  const directory=join(profile.home,'.gemini','antigravity-cli')
  const path=join(directory,'settings.json')
  const usesKey=cloud.method==='gemini-api-key'
  if (usesKey) {
    if (!cloud.key) throw new Error('请设置 Gemini API 密钥。')
    env.GEMINI_API_KEY=cloud.key
  }
  const gcp=usesKey?undefined:{project:cloud.project,location:cloud.location}
  if (cloud.method==='agent-platform') {
    const config=process.env.CLOUDSDK_CONFIG || join(homedir(),'.config','gcloud')
    const credentials=process.env.GOOGLE_APPLICATION_CREDENTIALS || join(config,'application_default_credentials.json')
    if (!isAbsolute(credentials) || !await lstat(credentials).then(info=>info.isFile(),()=>false))
      throw new Error('请先运行 gcloud auth application-default login。')
    env.GOOGLE_APPLICATION_CREDENTIALS=credentials
    env.GOOGLE_CLOUD_PROJECT=cloud.project
    env.GOOGLE_CLOUD_LOCATION=cloud.location
  }
  if (create) {
    await mkdir(directory,{recursive:true,mode:0o700})
    const settings={auth:{type:cloud.method},gcp,...(usesKey && {modelProvider:'gemini'}),toolPermission:'request-review'}
    await writeFile(path,JSON.stringify(settings),{flag:'wx',mode:0o600})
  }
  const info=await lstat(path)
  if (!info.isFile() || info.size>1024*1024 || info.nlink!==1 || await realpath(path)!==path)
    throw new Error('无法核实 Antigravity 云连接。')
  const data=storedJson(await readFile(path,'utf8'))
  if (!isRecord(data) || !isRecord(data.auth) || data.auth.type!==cloud.method ||
      (usesKey ? data.modelProvider!=='gemini' : !!data.modelProvider) ||
      (gcp && (!isRecord(data.gcp) || data.gcp.project!==gcp.project || data.gcp.location!==gcp.location)) ||
      (data.toolPermission && !['strict','request-review'].includes(String(data.toolPermission))))
    throw new Error('Antigravity 云连接配置已更改，请重新授权。')
  return profile
}

// agy 1.5 accepts any non-empty API key for authenticate and session/new.
// Check the provider itself before saving. Never put the key in the URL.
async function verifyGeminiKey(key:string,signal?:AbortSignal) {
  const deadline=AbortSignal.timeout(15_000)
  const options:RequestInit={
    headers:{'x-goog-api-key':key,Accept:'application/json'},credentials:'omit',redirect:'error',cache:'no-store',
    signal:signal ? AbortSignal.any([signal,deadline]) : deadline,
  }
  const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',options)
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('无法验证 Gemini API 密钥。')
  }
  const data=await readBoundedJson(response,256*1024)
  if (!isRecord(data) || !Array.isArray(data.models) || !data.models.some(model=>isRecord(model) &&
      typeof model.name==='string' && model.name.startsWith('models/'))) throw new Error('无法读取 Gemini 模型列表。')
}

export async function loginCloud({bin,source,signal,openUrl}:LoginRequest,cloud:AntigravityAccess) {
  const profile=await cloudProfile(bin,source,cloud,true)
  if (cloud.method==='gemini-api-key') await verifyGeminiKey(cloud.key!,signal)
  if (cloud.method==='oauth-business') await authenticatePersonal(profile,signal,openUrl)
  // Verify capability and authentication without sending a prompt.
  await withAcp(profile,signal,null,async(request,capabilities)=>{
    const {sessionId}=await request('session/new',{cwd:profile.home,mcpServers:[]})
    if (!sessionId) throw new Error('Antigravity 未返回有效会话。')
    if (capabilities?.sessionCapabilities?.close) await request('session/close',{sessionId})
  })
}
