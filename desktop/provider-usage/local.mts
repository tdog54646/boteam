import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { promisify, stripVTControlCharacters } from 'node:util'
import { isRecord, storedJson } from '../../shared/guards.mts'
import type { UsageValues } from '../../shared/provider-usage.mts'
import { localAgentEnv, nativeEnv } from '../native.mts'
import { parseProviderUsage } from './parsers.mts'

const exec=promisify(execFile)
async function jsonFile(path:string) {
  const canonical = await realpath(path).catch(()=>null)
  if (!canonical || canonical!==resolve(path)) return
  const file = await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>null)
  if (!file) return
  try {
    const info=await file.stat()
    if (!info.isFile() || info.size>2*1024*1024 || info.nlink!==1) return
    const buffer=Buffer.alloc(info.size)
    await file.read(buffer,0,info.size,0)
    return storedJson(buffer.toString('utf8').replace(/^\uFEFF/,''))
  } finally { await file.close() }
}

// Avoid matching any other user's cached GitHub quota on a shared device.
type CopilotReading=UsageValues & {login:string;updatedAt:number;cached?:boolean}
export function readCopilotCache(raw:unknown,login?:string,now=Date.now()): CopilotReading | null {
  if (!isRecord(raw) || !isRecord(raw.copilotUserCache)) return null
  const users=new Set<string>()
  let selected: CopilotReading | null=null
  for (const entry of Object.values(raw.copilotUserCache)) {
    if (!isRecord(entry) || !isRecord(entry.response) || typeof entry.response.login!=='string') continue
    const user=entry.response.login.trim().toLowerCase()
    if (!user || login && user!==login.toLowerCase()) continue
    users.add(user)
    const updatedAt=typeof entry.retrievedAt==='string' ? Date.parse(entry.retrievedAt) : NaN
    if (!Number.isFinite(updatedAt) || updatedAt>now+60_000 || now-updatedAt>7*86400000 || selected && updatedAt<selected.updatedAt) continue
    const report=parseProviderUsage('copilot',entry.response)
    if (report && report.windows.every(w=>!w.resetsAt || w.resetsAt>now)) selected={...report,login:user,updatedAt}
  }
  return users.size===1 ? selected : null
}

// Ask the authenticated GitHub CLI directly. Do not read or store its OAuth
// token, and never substitute whichever user happens to be active in gh.
export async function resolveCopilotUsage(login:string|undefined,cached:CopilotReading|null,signal:AbortSignal,
  bin=process.platform==='win32'?'gh.exe':'gh'):Promise<CopilotReading|null> {
  const expected=login || cached?.login
  if (!expected || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(expected)) return null
  const result=await exec(bin,['api','--hostname','github.com','/copilot_internal/user'],{
    env:nativeEnv({GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GH_CONFIG_DIR:process.env.GH_CONFIG_DIR}),
    cwd:homedir(),signal:AbortSignal.any([signal,AbortSignal.timeout(9000)]),windowsHide:true,maxBuffer:512*1024,
  }).catch(()=>null)
  signal.throwIfAborted()
  const value=result && storedJson(result.stdout)
  if (isRecord(value) && typeof value.login==='string' && value.login.toLowerCase()===expected.toLowerCase()) {
    const report=parseProviderUsage('copilot',value)
    if (report) return {...report,login:expected,updatedAt:Date.now()}
  }
  return cached && cached.login.toLowerCase()===expected.toLowerCase() ? {...cached,cached:true} : null
}

export async function copilotUsage(signal:AbortSignal) {
  const home=homedir()
  const roots=[process.env.COPILOT_HOME,join(home,'.copilot'),join(process.env.XDG_CONFIG_HOME||join(home,'.config'),'copilot')]
  let login:string|undefined
  for (const root of roots) {
    if (!root) continue
    const config = await jsonFile(join(root,'config.json'))
    if (!isRecord(config)) continue
    const entries=config.loggedInUsers ?? config.logged_in_users
    const user=config.lastLoggedInUser ?? (Array.isArray(entries) && entries.length===1 ? entries[0] : null)
    if (!isRecord(user) || typeof user.login!=='string' || !user.login.trim()) return null
    // A public GitHub cache must not be guessed for a private enterprise host.
    if (user.host && !/^(?:https?:\/\/)?github\.com\/?$/i.test(String(user.host))) return null
    login=user.login.trim()
    break
  }
  const cacheRoot=process.platform==='darwin'?join(home,'Library','Caches'):process.platform==='win32'
    ? process.env.LOCALAPPDATA || join(home,'AppData','Local') : process.env.XDG_CACHE_HOME || join(home,'.cache')
  const cache=await jsonFile(join(cacheRoot,'copilot','copilot-user-cache.json'))
  return resolveCopilotUsage(login,readCopilotCache(cache,login),signal)
}

export async function cliUsage(provider:'grok'|'muse', bin:string, lifetime:AbortSignal) {
  const env = nativeEnv({
    PATH:localAgentEnv(bin).PATH, NO_COLOR:'1', NO_UPDATE_NOTIFIER:'1',
    ...(provider==='muse' ? {MUSE_HOME:process.env.MUSE_HOME, MUSE_NO_AUTO_UPDATE:'1',MUSE_LOGIN:'0',MUSE_LAUNCHER_INSTALL:'0'}
      : {GROK_HOME:process.env.GROK_HOME}),
  })
  const options={cwd:homedir(),env,windowsHide:true,maxBuffer:512*1024,
    signal:AbortSignal.any([lifetime,AbortSignal.timeout(12_000)])}
  // Earlier CLIs can treat an unrecognised subcommand as a chat prompt.
  const help = await exec(bin,['--help'],options)
  const output = stripVTControlCharacters(help.stdout+'\n'+help.stderr)
  if (!/^\s*(?:grok\s+|muse\s+)?usage(?:\s|$)/im.test(output)) return null
  const result=await exec(bin,['usage','--json'],options)
  let raw=stripVTControlCharacters(result.stdout).trim()
  if (provider==='grok') {
    const first=raw.indexOf('{'), last=raw.lastIndexOf('}')
    if (first<0 || last<first) return null
    raw=raw.slice(first,last+1)
  }
  return parseProviderUsage(provider,storedJson(raw))
}

// Legacy Gemini opt-in uses only the existing short-lived CLI grant. Leave
// authorization, refresh and all writes to the official CLI.
export async function geminiGrant() {
  const login=await jsonFile(join(homedir(),'.gemini','oauth_creds.json'))
  if (isRecord(login) && typeof login.access_token==='string' &&
      (typeof login.expiry_date!=='number' || login.expiry_date>Date.now())) return login.access_token
  return undefined
}
