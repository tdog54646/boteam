import type { Database } from './database.mts'
import type { ServiceAccess } from './bot-service-access.mts'
import type { NativeAction, NativeProvider, NativeRelay, RelayRequest, LoginHost } from './bot-service-types.mts'
import { errorStatus } from './errors.mts'
import { randomUUID } from 'node:crypto'
import { linearUser } from './bot-linear-user.mts'
import { authorizeTool, renewTool, revokeTool, type OAuthRecord } from './bot-service-oauth.mts'
import { serviceFetch } from './bot-service-network.mts'
import { findWorkerPr, readPullRequest, type WorkspaceHead } from './github-pr-state.mts'
import {
  githubInstallations, refreshGitHub, registerGitHubApp, revokeGitHub, signInGitHub, type GitHubClient,
  type GitHubGrant, type GitHubInstallation,
} from './bot-github-signin.mts'

import type { NativeAccount, NativeView, NativeEventView } from '../shared/contracts/native-connectors.mts'
export type { NativeView }

interface ConnectorHost extends ServiceAccess {
  webhooks: {providerEvents: {
    action(params: NativeAction): Promise<NativeEventView>
    endpoint(botId: string, provider: NativeProvider, account: string): Promise<{url:string; port:number}|null>
    forget(botId: string, provider: NativeProvider, account: string): void
    setGitHubSecret(botId: string, secret: string): void
  }}
}

interface GrantSummary {
  account: string
  label: string
  state: NativeAccount['state']
  installations: string
}
export interface NativeGrant extends GrantSummary {
  botId: string
  provider: NativeProvider
  revision: string
  secret: Uint8Array | null
}
interface PendingLogin {
  controller: AbortController
  operation: NativeAction['operation']
  url: string | null
}
interface NativeLogin {
  account: string
  label: string
  record: GitHubGrant | OAuthRecord
  installs?: GitHubInstallation[]
}

export function gitHubInstalls(row: Pick<GrantSummary, 'installations'>): GitHubInstallation[] {
  return JSON.parse(row.installations)
}

const endpoints = {github:'https://api.githubcopilot.com/mcp/',linear:'https://mcp.linear.app/mcp'}
const visible = (row: GrantSummary) => ({id:row.account,label:row.label,state:row.state,installations:gitHubInstalls(row)})

export class BotNativeConnectors {
  readonly host: ConnectorHost
  readonly db: Database
  readonly pending: Map<string, PendingLogin>
  readonly failed: Set<string>
  readonly refreshing: Map<string, Promise<string>>

  constructor(host: ConnectorHost) {
    this.host=host
    this.db=host.db
    this.pending=new Map()
    this.failed=new Set()
    this.refreshing=new Map()
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_github_registration(botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_native_grants(botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,account TEXT NOT NULL,label TEXT NOT NULL,state TEXT NOT NULL,installations TEXT NOT NULL,
        revision TEXT NOT NULL,secret BLOB,PRIMARY KEY(botId,provider,account));
    `)
  }
  seal(data: object) { return this.host.secrets.seal(JSON.stringify(data)) }
  open<T extends object>(bytes: Uint8Array): T { return JSON.parse(this.host.secrets.unseal(bytes)) }
  registration(id: string) {
    const row=this.db.get<{ secret: Uint8Array }>('SELECT secret FROM bot_github_registration WHERE botId=?',id)
    return row && this.open<GitHubClient>(row.secret)
  }
  credentials(row: NativeGrant) {
    if (!row.secret) throw new Error('请重新连接此账号。')
    return row.provider==='github'
      ? {provider:row.provider, record:this.open<GitHubGrant>(row.secret)}
      : {provider:row.provider, record:this.open<OAuthRecord>(row.secret)}
  }
  rows(id: string, provider: NativeProvider) {
    return this.db.all<GrantSummary>('SELECT account,label,state,installations FROM bot_native_grants WHERE botId=? AND provider=? ORDER BY label',id,provider).map(visible)
  }
  status(id: string) {
    const active = (provider: NativeProvider)=>this.rows(id,provider).filter(row=>row.state!=='install')
    return {github:active('github'),linear:active('linear')}
  }
  entries(id: string): NativeRelay[] {
    return this.db.all<Pick<NativeGrant, 'botId' | 'provider' | 'account' | 'revision'>>("SELECT botId,provider,account,revision FROM bot_native_grants WHERE botId=? AND state='connected' ORDER BY provider,account",id)
      .map(row=>({...row,kind:'nativeConnector',url:endpoints[row.provider],name:row.provider}))
  }
  async action(params: NativeAction) {
    const {provider,operation}=params
    if (!Object.hasOwn(endpoints,provider)) throw new Error('未知的连接器。')
    if (['eventStatus','eventSettingsPage','configureEvents','enableEvents','disableEvents','syncEventLabel','toggleEventReplies'].includes(operation))
      return this.host.webhooks.providerEvents.action(params)
    return this.accountAction(params)
  }
  private async accountAction({id,provider,operation,accountId,installationId,organization}: NativeAction): Promise<NativeView> {
    const scope=id+':'+provider
    const view=()=>({eventsAvailable:!!process.env.BOTEAM_WEBHOOK_ORIGIN,accounts:this.rows(id,provider),registered:provider==='github' && !!this.db.get('SELECT 1 FROM bot_github_registration WHERE botId=?',id),
      pending:this.pending.get(scope)?.operation || null,canReopen:!!this.pending.get(scope)?.url,failed:this.failed.has(scope)})
    if (operation==='status') return view()
    if (operation==='cancel') {
      const trip=this.pending.get(scope)
      if(trip){trip.url=null;trip.controller.abort()}
      return view()
    }
    if (operation==='reopen') {
      this.host.checkBot(id)
      const trip=this.pending.get(scope)
      if (!trip?.url || trip.controller.signal.aborted) throw new Error('没有可重新打开的授权页。')
      await this.host.open(trip.url)
      return view()
    }
    if (operation==='connect') {
      // Keep the sequence on the host when the owner closes or leaves the dialog.
      if (provider==='github' && !this.registration(id)) await this.accountAction({id,provider,operation:'register',organization})
      const result=await this.accountAction({id,provider,operation:'login'})
      if (provider==='github' && result.accounts.some(account=>account.state==='install'))
        return this.accountAction({id,provider,operation:'install'})
      return result
    }
    const records=this.rows(id,provider)
    const account=accountId || (records.length===1 ? records[0]?.id : null)
    const row=account ? this.db.get<NativeGrant>('SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND account=?',id,provider,account) : undefined
    if (operation==='disconnect') {
      this.pending.get(scope)?.controller.abort()
      if (!row) return view()
      this.db.transaction(()=>{
        this.host.webhooks.providerEvents.forget(id,provider,row.account)
        this.db.run('DELETE FROM bot_native_grants WHERE revision=?',row.revision)
      })
      if(row.secret) {
        const {provider:kind,record}=this.credentials(row)
        const revoke=kind==='github' ? revokeGitHub(this.host.send,this.registration(id)!,record) : revokeTool(endpoints.linear,record,this.host.send)
        await revoke.catch(()=>{})
      }
      return view()
    }
    this.host.checkBot(id)
    if(this.pending.has(scope)) throw new Error('请先完成或取消当前授权。')
    const controller=new AbortController()
    const signal=AbortSignal.any([controller.signal,this.host.controller.signal,AbortSignal.timeout(5*60_000)])
    const trip: PendingLogin={controller,operation,url:null}
    this.pending.set(scope,trip)
    const signIn=['register','login'].includes(operation)
    if(signIn)this.failed.delete(scope)
    const browser: LoginHost={
      send:this.host.send,
      open:url=>{signal.throwIfAborted();trip.url=url;return this.host.open(url)},
      onAnswered:()=>{trip.url=null},
    }
    try {
      this.host.secrets.requireStorage()
      const registration=provider==='github' ? this.registration(id) : undefined
      if (provider==='github' && operation==='register' && !registration) {
        const endpoint=await this.host.webhooks.providerEvents.endpoint(id,provider,'')
        const {webhookSecret,...client}=await registerGitHubApp(browser,signal,{organization,eventUrl:endpoint?.url})
        signal.throwIfAborted()
        this.host.checkBot(id)
        this.db.transaction(()=>{
          this.db.run('INSERT INTO bot_github_registration VALUES(?,?)',id,this.seal(client))
          if(webhookSecret)this.host.webhooks.providerEvents.setGitHubSecret(id,webhookSecret)
        })
      } else if (provider==='github' && !registration) throw new Error('请先在 GitHub 创建此 Bot 的应用。')
      else if(operation==='login') {
        let result: NativeLogin
        if(provider==='github') result=await signInGitHub(browser,registration!,signal)
        else {
          const record=await authorizeTool({url:endpoints.linear,...browser,signal})
          result={record,...await linearUser(this.host.send,record,signal)}
        }
        signal.throwIfAborted()
        this.host.checkBot(id)
        const {account,label,record,installs}=result
        const state=installs && !installs.length ? 'install' : 'connected'
        this.db.run(`INSERT INTO bot_native_grants VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(botId,provider,account) DO UPDATE SET
          label=excluded.label,state=excluded.state,installations=excluded.installations,revision=excluded.revision,secret=excluded.secret`,
          id,provider,account,label,state,JSON.stringify(installs || []),randomUUID(),this.seal(record))
      } else if(provider==='github' && operation==='install') {
        await this.host.open('https://github.com/apps/'+registration!.slug+'/installations/new')
      } else if(provider==='github' && operation==='manageInstall' && row) {
        const install=gitHubInstalls(row).find(item=>item.id===installationId)
        if(!install || !/^\d+$/.test(install.id))throw new Error('找不到此账号的 GitHub 安装。')
        const owner=install.org ? '/organizations/'+encodeURIComponent(install.login) : ''
        await this.host.open('https://github.com'+owner+'/settings/installations/'+install.id)
      } else if(provider==='github' && operation==='check' && row?.secret) {
        const token=await this.token(row,signal)
        let installs
        try {installs=await githubInstallations(this.host.send,{tokens:{access_token:token}},signal)}
        catch(error) {
          if(errorStatus(error)===401) this.db.run("UPDATE bot_native_grants SET state='expired' WHERE revision=?",row.revision)
          throw error
        }
        signal.throwIfAborted()
        this.db.run('UPDATE bot_native_grants SET installations=?,state=? WHERE revision=?',JSON.stringify(installs),installs.length?'connected':'install',row.revision)
      } else throw new Error('当前状态不支持该连接器操作。')
    } catch(error) {
      if(signIn && !controller.signal.aborted && !this.host.controller.signal.aborted) this.failed.add(scope)
      throw error
    } finally {this.pending.delete(scope)}
    return view()
  }
  async token(row: NativeGrant, signal: AbortSignal, rejected?: string): Promise<string> {
    const {provider:kind,record}=this.credentials(row)
    if ((!record.expiresAt || record.expiresAt>Date.now()+30000) && record.tokens.access_token!==rejected) return record.tokens.access_token
    const {revision}=row
    if(this.refreshing.has(revision)) return this.refreshing.get(revision)!
    const renew = async()=>{
      try {
        const fresh=kind==='github' ? await refreshGitHub(this.host.send,this.registration(row.botId)!,record,signal)
          : await renewTool(endpoints.linear,record,this.host.send,signal)
        if(!this.db.run('UPDATE bot_native_grants SET secret=? WHERE revision=?',this.seal(fresh),revision).changes)
          throw new Error('连接器账号已移除。')
        return fresh.tokens.access_token
      } catch(error) {
        if(!record.tokens.refresh_token || (error && typeof error === 'object' &&
            (('refused' in error && error.refused) || ('error' in error && error.error==='invalid_grant'))))
          this.db.run("UPDATE bot_native_grants SET state='expired' WHERE revision=?",revision)
        throw error
      }
    }
    this.refreshing.set(revision,renew())
    try {return await this.refreshing.get(revision)!} finally {this.refreshing.delete(revision)}
  }
  pullRequest(botId:string,revision:string,ref:string,signal:AbortSignal) {
    return this.readGitHub(botId,revision,signal,token=>readPullRequest(ref,token,this.host.send,signal))
  }
  workerPr(botId:string,revision:string,local:WorkspaceHead,signal:AbortSignal) {
    return this.readGitHub(botId,revision,signal,token=>findWorkerPr(local,token,this.host.send,signal))
  }
  private async readGitHub<T>(botId:string,revision:string,signal:AbortSignal,read:(token:string)=>Promise<T>) {
    const current=()=>{
      signal.throwIfAborted()
      this.host.checkBot(botId)
      const grant=this.db.get<NativeGrant>(`SELECT * FROM bot_native_grants WHERE botId=? AND provider='github'
        AND revision=? AND state='connected'`,botId,revision)
      if (!grant) throw new Error('GitHub 连接已变更。')
      return grant
    }
    const token=await this.token(current(),signal)
    current()
    const snapshot=await read(token)
    current()
    return snapshot
  }
  async forward(entry: NativeRelay, init: RelayRequest) {
    const current=()=>{
      const row=this.db.get<NativeGrant>("SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND revision=? AND state='connected'",entry.botId,entry.provider,entry.revision)
      if(!row) throw new Error('请重新连接此账号。')
      return row
    }
    const url=endpoints[entry.provider], request=serviceFetch(url,this.host.send,0)
    const call=(token: string)=>{
      this.host.checkBot(entry.botId)
      current()
      return request(url,{...init,headers:{...init.headers,authorization:'Bearer '+token}})
    }
    const token=await this.token(current(),this.host.controller.signal)
    const response=await call(token)
    if(response.status!==401) return response
    await response.body?.cancel()
    const retry=await call(await this.token(current(),this.host.controller.signal,token))
    if(retry.status===401) this.db.run("UPDATE bot_native_grants SET state='expired' WHERE revision=?",entry.revision)
    return retry
  }
}
