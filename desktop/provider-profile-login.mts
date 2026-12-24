import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import type { CommandArgs } from '../shared/ipc.mts'
import { isProfileProvider, orderedAccounts, type ProfileProvider } from '../shared/provider-accounts.mts'
import { rememberProviderAccount } from './provider-accounts.mts'
import { checkProfile, profileEnvironment } from './provider-profiles.mts'
import type { Accounts } from './accounts.mts'
import type { PanelTerminals } from './panel-terminals.mts'
import type { WorkspaceResources } from './workspace-resources.mts'

type Context=Pick<WorkspaceResources,'db'|'notify'|'lifetime'> & {
  accounts:Pick<Accounts,'privateDir'|'locateSystem'|'serialize'>
}
export const profileLoginScope=(provider:string)=>JSON.stringify(['profile-login',provider])

async function program(ws:Context,provider:ProfileProvider,source:string) {
  const signal=ws.lifetime.signal
  for (const tool of provider==='opencode'?['opencode2','opencode']:['devin']) {
    const {bin}=await ws.accounts.locateSystem(tool)
    if (!bin) continue
    const env=profileEnvironment(provider,source,bin)
    if (provider==='devin') return {command:bin,args:['auth','login','--force-manual-token-flow'],env}
    // Older OpenCode versions may log into a shared server unless standalone is supported.
    const help=await promisify(execFile)(bin,['auth','login','--help'],{
      cwd:source,env,signal,windowsHide:true,timeout:8000,maxBuffer:256*1024,
    }).catch(()=>null)
    signal.throwIfAborted()
    if (help && /--standalone\b/.test(stripVTControlCharacters(help.stdout+help.stderr)))
      return {command:bin,args:['auth','login','--standalone'],env}
  }
  throw new Error(provider==='opencode'?'请先安装支持 --standalone 的 OpenCode 2。':'请先安装 Devin CLI。')
}

export async function startProfileLogin(ws:Context,terminals:PanelTerminals,p:CommandArgs<'startProfileLogin'>) {
  const {provider,label}=p
  if (!isProfileProvider(provider) || typeof label!=='string' || !label.trim() || label.length>80 ||
      /[\x00-\x1f]/.test(label)) throw new Error('请填写有效的账户名称。')
  const generation=terminals.generation
  const scope=profileLoginScope(provider)
  const signal=ws.lifetime.signal
  const profileId=randomUUID()
  const source=await ws.accounts.privateDir()
  const valid=()=>!signal.aborted && terminals.generation===generation
  const cleanup=()=>rm(source,{recursive:true,force:true})
  try {
    await Promise.all(['data','state','config','cache'].map(dir=>mkdir(join(source,dir),{mode:0o700})))
    const cmd=await program(ws,provider,source)
    if (!valid()) throw new Error('登录窗口已关闭。')
    const opened=terminals.start(scope,source,p,{
      ...cmd,
      async onExit(code) {
        let saved=false
        try {
          if (code!==0 || !valid()) return
          const integrations=await checkProfile(provider,source,true)
          await ws.accounts.serialize(()=>{
            if (!valid() || !terminals.sessions.has(opened.id)) return
            ws.db.transaction(()=>{
              if (orderedAccounts(ws.db.accounts(),provider).length>=64) throw new Error('账户数量已达上限。')
              const info=JSON.stringify({managed:true,source,bin:cmd.command,status:'ready',loginState:'signed-in',
                organization:integrations.join(', '),sourceKind:'profile'})
              ws.db.run('INSERT INTO accounts(id,provider,identity,info,note) VALUES(?,?,?,?,?)',
                profileId,provider,'profile:'+profileId,info,label.trim())
              rememberProviderAccount(ws.db,provider,profileId)
            })
            saved=true
            ws.notify()
          })
        } catch {
          // The view checks for the new ID after exit. A CLI or parser error may
          // contain credentials, so never send its message to logs or over IPC.
        } finally {if (!saved) await cleanup()}
      },
    })
    return {...opened,profileId}
  } catch(error) {
    await cleanup()
    throw error
  }
}
