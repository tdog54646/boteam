// The model client keeps its own profile and transcripts. Only native skills,
// commands and the enabled installations for this working directory are shared.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { nativeEnv } from '../native.mts'
import { isErrorCode, isRecord } from '../../shared/guards.mts'
import type { AgentAccount, AgentExtension, CatalogEntry } from './types.mts'
import type { ClaudeSettings } from './claude-types.mts'

interface DirectoryMarket {
  source: {source: 'directory'; path: string}
  installLocation: string
  lastUpdated?: string
  autoUpdate?: boolean
}
interface ClaudeCustomizations {args: string[]; activePlugins: AgentExtension[]}

const exec = promisify(execFile)
const missing = (error: unknown) => {
  if (!isErrorCode(error, 'ENOENT')) throw error
  return undefined
}
const syncing = new Map<string, Promise<void[]>>()

async function jsonFile(file: string): Promise<Record<string, unknown>> {
  const text = await readFile(file,'utf8').catch(missing)
  const value: unknown = text ? JSON.parse(text.replace(/^\uFEFF/,'')) : {}
  return isRecord(value) ? value : {}
}

async function shareEntries(profile: string, personal: string, kind: string) {
  const from = path.join(personal,kind), to = path.join(profile,kind)
  const entries = await readdir(from,{withFileTypes:true}).catch(missing) || []
  if (!entries.length && !(await lstat(to).catch(missing))) return
  await mkdir(to,{recursive:true,mode:0o700})
  // Existing private skills are also user-owned. Never replace them or follow
  // an existing destination directory symlink to mutate a different profile.
  if (!(await lstat(to)).isDirectory()) return
  const anchor = path.join(profile,'.boteam-personal-'+kind)
  const current = await readlink(anchor).catch(missing)
  if (current !== from) {
    const temp = anchor+'-'+randomUUID()
    await symlink(from,temp,'dir')
    try { await rename(temp,anchor) } finally { await unlink(temp).catch(missing) }
  }
  const target = (name: string) => path.relative(to,path.join(anchor,name))
  const shared = entries.filter(entry => !entry.name.startsWith('.') &&
    (kind === 'commands' || entry.name.toLowerCase() !== 'synced') &&
    (entry.isDirectory() || entry.isSymbolicLink() || (kind === 'commands' && entry.name.endsWith('.md'))))
  const names = new Set(shared.map(entry => entry.name))
  for (const entry of await readdir(to,{withFileTypes:true})) {
    if (!entry.isSymbolicLink() || names.has(entry.name)) continue
    const file = path.join(to,entry.name)
    if (await readlink(file) === target(entry.name)) await unlink(file)
  }
  for (const entry of shared) {
    const file = path.join(to,entry.name)
    if (await lstat(file).catch(missing)) continue
    await symlink(target(entry.name),file,entry.isFile() ? 'file' : 'dir')
  }
}

async function personalSkills(profile: string, personal: string) {
  // Several Bots can use one gateway connection concurrently.
  const pending = (syncing.get(profile) || Promise.resolve()).catch(()=>{}).then(() =>
    Promise.all(['skills','commands'].map(kind=>shareEntries(profile,personal,kind))))
  syncing.set(profile,pending)
  try { await pending } finally { if (syncing.get(profile) === pending) syncing.delete(profile) }
}

async function installedPlugins(account: AgentAccount, personal: string, cwd: string, signal: AbortSignal) {
  const root = account.gateway?.pluginCache || path.join(personal,'plugins')
  const registry = path.join(root,'installed_plugins.json')
  if (!(await stat(registry).catch(missing))?.isFile()) return []
  // Ask the official CLI to resolve user/project/local enablement and applicable
  // installations. Give the read-only query only installation metadata, never
  // the native account profile, auth helpers, env overrides or session history.
  const catalog = await mkdtemp(path.join(tmpdir(),'bt-plugins-'))
  try {
    const dir = path.join(catalog,'plugins')
    await mkdir(dir)
    await copyFile(registry,path.join(dir,'installed_plugins.json'))
    const local: ClaudeSettings = await jsonFile(path.join(personal,'settings.json'))
    const enabledPlugins = Object.fromEntries(Object.entries(local.enabledPlugins || {}).filter(([,v])=>typeof v === 'boolean'))
    const markets = await jsonFile(path.join(root,'known_marketplaces.json'))
    // Directory marketplaces run from their live checkout in the native CLI.
    const extraKnownMarketplaces: Record<string, Pick<DirectoryMarket, 'source'>> = {}
    const known: Record<string, DirectoryMarket> = {}
    for (const [name,m] of Object.entries(markets)) {
      if (name === '__proto__' || !isRecord(m) || !isRecord(m.source) || m.source.source !== 'directory' ||
          typeof m.source.path !== 'string' || !path.isAbsolute(m.source.path) ||
          typeof m.installLocation !== 'string' || !path.isAbsolute(m.installLocation)) continue
      const source: DirectoryMarket['source'] = {source:'directory',path:m.source.path}
      const lastUpdated = typeof m.lastUpdated === 'string' ? m.lastUpdated : undefined
      known[name] = {source,installLocation:m.installLocation,lastUpdated,autoUpdate:false}
      extraKnownMarketplaces[name] = {source}
    }
    await writeFile(path.join(dir,'known_marketplaces.json'),JSON.stringify(known),{mode:0o600})
    await writeFile(path.join(catalog,'settings.json'),JSON.stringify({enabledPlugins,extraKnownMarketplaces}),{mode:0o600})
    const {stdout} = await exec(account.bin,['--bare','--setting-sources','user,project,local',
      '--settings','{"disableAllHooks":true}','plugin','list','--json'],{cwd,signal,timeout:10000,maxBuffer:8*1024*1024,
      env:nativeEnv({HOME:catalog,USERPROFILE:catalog,CLAUDE_CONFIG_DIR:catalog,CLAUDE_CODE_PLUGIN_CACHE_DIR:dir,
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'})})
    const plugins = new Map<string, CatalogEntry & {path: string}>()
    const listing: unknown = JSON.parse(stdout)
    if (!Array.isArray(listing)) throw new Error('Invalid plugin catalog')
    for (const item of listing) {
      if (!isRecord(item)) continue
      const folder = item.readFromFolder || item.installPath
      if (!item.enabled || typeof item.id !== 'string' || item.id.endsWith('@builtin') ||
          typeof folder !== 'string' || !path.isAbsolute(folder) || plugins.has(item.id)) continue
      if ((await stat(folder).catch(missing))?.isDirectory())
        plugins.set(item.id,{id:item.id,label:typeof item.displayName === 'string' && item.displayName || item.id.replace(/@.*/s, ''),path:folder})
    }
    return [...plugins.values()]
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error('无法读取本机 Claude Code 的插件目录，请检查本机的 claude plugin list --json。',{cause:error})
  } finally { await rm(catalog,{recursive:true,force:true}) }
}

export async function claudeCustomizations(account: AgentAccount,cwd: string,signal: AbortSignal): Promise<ClaudeCustomizations> {
  const source = account.gateway?.nativeSource
  if (!source) return {args:[],activePlugins:[]}
  const personal = await realpath(source).catch(missing) || path.resolve(source)
  const profile = await realpath(account.source)
  if (profile === personal) throw new Error('远程 Claude 连接需要独立于本机账号的配置目录。')
  await personalSkills(profile,personal)
  const plugins = await installedPlugins(account,personal,cwd,signal)
  return {args:plugins.flatMap(plugin=>['--plugin-dir',plugin.path]),
    activePlugins:plugins.map(({id,label})=>({id,label,kind:'plugin'}))}
}
