import { lstat, readFile, realpath, chmod } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import { isProfileProvider, type ProfileProvider } from '../shared/provider-accounts.mts'
import { localAgentEnv, nativeEnv } from './native.mts'
import type { AgentAccount } from './adapters/types.mts'

const invalid = () => new Error('未找到可验证的独立登录，请在 AI 提供商账户中重新登录。')
export function privateProfile(account?:AgentAccount|null):account is AgentAccount & {provider:ProfileProvider;managed:true} {
  return !!account?.managed && isProfileProvider(account.provider) && account.identity==='profile:'+account.id &&
    isAbsolute(account.source) && basename(dirname(account.source))==='profiles' && /^profile-[\w-]{6}$/.test(basename(account.source))
}

// The CLI owns the credentials. Never copy auth files into the settings database,
// never overwrite a global login, and do not open an existing conversation store on sign-in.
export function profileEnvironment(provider:ProfileProvider,source:string,bin?:string):NodeJS.ProcessEnv {
  const data=join(source,'data'),config=join(source,'config')
  // Use the CLI's executable lookup path but not ambient API keys, inline
  // configuration, or server overrides that can redirect a managed login.
  return nativeEnv({
    PATH:localAgentEnv(bin).PATH,
    XDG_DATA_HOME:data,XDG_STATE_HOME:join(source,'state'),XDG_CONFIG_HOME:config,XDG_CACHE_HOME:join(source,'cache'),
    ...(provider==='opencode' && {OPENCODE_DB:'opencode.db',OPENCODE_AUTH_CONTENT:'',OPENCODE_CONFIG_DIR:join(config,'opencode')}),
    ...(provider==='devin' && process.platform==='win32' && {APPDATA:data}),
  })
}

const key=z.string().min(1)
const credential=z.discriminatedUnion('type',[
  z.object({type:z.literal('api'),key}),
  z.object({type:z.literal('key'),key}),
  z.object({type:z.literal('wellknown'),key,token:key}),
  z.object({type:z.literal('oauth'),access:key,refresh:z.string(),expires:z.number().nonnegative()}),
])

export async function checkProfile(provider:ProfileProvider,source:string,newLogin=false) {
  const file=join(source,'data',provider,provider==='devin'?'credentials.toml':'opencode.db')
  const stat=await lstat(file)
  if (!stat.isFile() || stat.nlink!==1 || (newLogin || provider==='devin') && stat.size>16*1024*1024 ||
      await realpath(file)!==resolve(file)) throw invalid()
  if (newLogin) await chmod(file,0o600)
  if (provider==='devin') {
    const raw=await readFile(file,'utf8')
    if (!/^[\t ]*windsurf_api_key[\t ]*=[\t ]*(?:"[^"\r\n\s]+"|'[^'\r\n\s]+')[\t ]*(?:#.*)?$/m.test(raw)) throw invalid()
    return ['devin']
  }

  const db=new DatabaseSync(file,{readOnly:true,allowExtension:false})
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 250;')
    if (newLogin) {
      const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name))
      if (!(tables.has('session') || tables.has('session_v2')) || !tables.has('credential')) throw invalid()
      for (const table of ['session','session_v2','message','part','todo','session_message','session_input','session_pending',
        'session_inbox','session_context_epoch','instruction_blob','instruction_entry','instruction_state','event']) {
        if (tables.has(table) && db.prepare('SELECT 1 FROM '+table+' LIMIT 1').get()) throw invalid()
      }
    }
    const rows=db.prepare('SELECT integration_id,value FROM credential LIMIT 65').all()
    if (rows.length<1 || rows.length>64) throw invalid()
    return rows.map(({integration_id,value})=>{
      if (typeof integration_id!=='string' || !/^[a-zA-Z0-9._/-]{1,100}$/.test(integration_id) ||
          typeof value!=='string' || !credential.safeParse(storedJson(value)).success) throw invalid()
      return integration_id
    })
  } finally {db.close()}
}
