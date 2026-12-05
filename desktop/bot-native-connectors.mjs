import { randomUUID } from 'node:crypto'
import { linearUser } from './bot-linear-user.mjs'
import { authorizeTool, renewTool, revokeTool } from './bot-service-oauth.mjs'
import { serviceFetch } from './bot-service-network.mjs'
import { githubInstallations, refreshGitHub, registerGitHubApp, revokeGitHub, signInGitHub } from './bot-github-signin.mjs'

const endpoints = {github:'https://api.githubcopilot.com/mcp/',linear:'https://mcp.linear.app/mcp'}
const visible = row => ({id:row.account,label:row.label,state:row.state,installations:JSON.parse(row.installations)})

export class BotNativeConnectors {
  constructor(host) {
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
  seal(data) { return this.host.secrets.seal(JSON.stringify(data)) }
  open(bytes) { return JSON.parse(this.host.secrets.unseal(bytes)) }
  registration(id) {
    const row=this.db.get('SELECT secret FROM bot_github_registration WHERE botId=?',id)
    return row && this.open(row.secret)
  }
  rows(id,provider) {
    return this.db.all('SELECT account,label,state,installations FROM bot_native_grants WHERE botId=? AND provider=? ORDER BY label',id,provider).map(visible)
  }
  status(id) {
    const active = provider=>this.rows(id,provider).filter(row=>row.state!=='install')
    return {github:active('github'),linear:active('linear')}
  }
  entries(id) {
    return this.db.all("SELECT botId,provider,account,revision FROM bot_native_grants WHERE botId=? AND state='connected' ORDER BY provider,account",id)
      .map(row=>({...row,kind:'nativeConnector',url:endpoints[row.provider],name:row.provider}))
  }
  async action(params) {
    const {id,provider,operation,accountId,installationId,organization}=params
    if (!Object.hasOwn(endpoints,provider)) throw new Error('未知的连接器。')
    if (['eventStatus','eventSettingsPage','configureEvents','enableEvents','disableEvents','syncEventLabel','toggleEventReplies'].includes(operation))
      return this.host.webhooks.providerEvents.action(params)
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
      if (provider==='github' && !this.registration(id)) await this.action({id,provider,operation:'register',organization})
      const result=await this.action({id,provider,operation:'login'})
      if (provider==='github' && result.accounts.some(account=>account.state==='install'))
        return this.action({id,provider,operation:'install'})
      return result
    }
    const records=this.rows(id,provider)
    const account=accountId || (records.length===1 ? records[0].id : null)
    const row=account && this.db.get('SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND account=?',id,provider,account)
    if (operation==='disconnect') {
      this.pending.get(scope)?.controller.abort()
      if (!row) return view()
      this.db.transaction(()=>{
        this.host.webhooks.providerEvents.forget(id,provider,account)
        this.db.run('DELETE FROM bot_native_grants WHERE revision=?',row.revision)
      })
      if(row.secret) {
        const record=this.open(row.secret)
        const revoke=provider==='github' ? revokeGitHub(this.host.send,this.registration(id),record) : revokeTool(endpoints.linear,record,this.host.send)
        await revoke.catch(()=>{})
      }
      return view()
    }
    this.host.checkBot(id)
    if(this.pending.has(scope)) throw new Error('请先完成或取消当前授权。')
    const controller=new AbortController()
    const signal=AbortSignal.any([controller.signal,this.host.controller.signal,AbortSignal.timeout(5*60_000)])
    const trip={controller,operation,url:null}
    this.pending.set(scope,trip)
    const signIn=['register','login'].includes(operation)
    if(signIn)this.failed.delete(scope)
    const browser={
      send:this.host.send,
      open:url=>{signal.throwIfAborted();trip.url=url;return this.host.open(url)},
      onAnswered:()=>{trip.url=null},
    }
    try {
      this.host.secrets.requireStorage()
      const registration=provider==='github' && this.registration(id)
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
        let result
        if(provider==='github') result=await signInGitHub(browser,registration,signal)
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
        await this.host.open('https://github.com/apps/'+registration.slug+'/installations/new')
      } else if(provider==='github' && operation==='manageInstall' && row) {
        const install=JSON.parse(row.installations).find(item=>item.id===installationId)
        if(!install || !/^\d+$/.test(install.id))throw new Error('找不到此账号的 GitHub 安装。')
        const owner=install.org ? '/organizations/'+encodeURIComponent(install.login) : ''
        await this.host.open('https://github.com'+owner+'/settings/installations/'+install.id)
      } else if(provider==='github' && operation==='check' && row?.secret) {
        const token=await this.token(row,signal)
        let installs
        try {installs=await githubInstallations(this.host.send,{tokens:{access_token:token}},signal)}
        catch(error) {
          if(error.status===401) this.db.run("UPDATE bot_native_grants SET state='expired' WHERE revision=?",row.revision)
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
  async token(row,signal,rejected) {
    const record=this.open(row.secret)
    if ((!record.expiresAt || record.expiresAt>Date.now()+30000) && record.tokens.access_token!==rejected) return record.tokens.access_token
    const {revision}=row
    if(this.refreshing.has(revision)) return this.refreshing.get(revision)
    const renew = async()=>{
      try {
        const fresh=row.provider==='github' ? await refreshGitHub(this.host.send,this.registration(row.botId),record,signal)
          : await renewTool(endpoints.linear,record,this.host.send,signal)
        if(!this.db.run('UPDATE bot_native_grants SET secret=? WHERE revision=?',this.seal(fresh),revision).changes)
          throw new Error('连接器账号已移除。')
        return fresh.tokens.access_token
      } catch(error) {
        if(error.refused || error.error==='invalid_grant' || !record.tokens.refresh_token)
          this.db.run("UPDATE bot_native_grants SET state='expired' WHERE revision=?",revision)
        throw error
      }
    }
    this.refreshing.set(revision,renew())
    try {return await this.refreshing.get(revision)} finally {this.refreshing.delete(revision)}
  }
  async forward(entry,init) {
    const current=()=>{
      const row=this.db.get("SELECT * FROM bot_native_grants WHERE botId=? AND provider=? AND revision=? AND state='connected'",entry.botId,entry.provider,entry.revision)
      if(!row) throw new Error('请重新连接此账号。')
      return row
    }
    const url=endpoints[entry.provider], request=serviceFetch(url,this.host.send,0)
    const call=token=>{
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
