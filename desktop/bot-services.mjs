import { BotNativePeople } from './bot-native-people.mjs'
import { BotWebhooks } from './bot-webhooks.mjs'
import { BotNativeConnectors } from './bot-native-connectors.mjs'
import { ManagedSlack } from './bot-managed-slack.mjs'
import { initSharedServices, selectShareServices, installSharedTool, sharedSetup, normalizeToolHeaders } from './bot-shared-services.mjs'
import { BotServiceCards } from './bot-service-cards.mjs'
import { BotGoogle } from './bot-google.mjs'
import { discoverToolAuth, probeTool } from './bot-service-discovery.mjs'
import { normalizeOwnTool } from './bot-own-tools.mjs'
import { randomUUID } from 'node:crypto'
import { authorizeTool, renewTool, revokeTool } from './bot-service-oauth.mjs'
import { Composio, composioAuthConfigsUrl, toolkitSignIn } from './bot-service-composio.mjs'
import { openServiceRelay } from './bot-service-relay.mjs'
import { serviceFetch } from './bot-service-network.mjs'
import { readBotServicePatrol } from './bot-service-patrol.mjs'

export class BotServices {
  constructor(workspace,{openServiceUrl,serviceRequest}={}) {
    this.workspace=workspace
    this.db=workspace.db
    this.secrets=workspace.channels
    this.open=openServiceUrl
    this.send=serviceRequest
    this.attempts=new Map()
    this.refreshes=new Map()
    this.sessions=new Map()
    this.controller=new AbortController()
    this.db.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_oauth_tools(botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        name TEXT NOT NULL,url TEXT NOT NULL,grant TEXT NOT NULL,secret BLOB,state TEXT NOT NULL,PRIMARY KEY(botId,name));
      CREATE TABLE IF NOT EXISTS bot_composio_key(slot INTEGER PRIMARY KEY CHECK(slot=1),revision TEXT NOT NULL,secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_composio_sessions(botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
        id TEXT NOT NULL,url TEXT NOT NULL,pending TEXT);
      CREATE TABLE IF NOT EXISTS bot_composio_waits(botId TEXT NOT NULL REFERENCES bot_composio_sessions(botId) ON DELETE CASCADE,
        app TEXT NOT NULL,accountId TEXT NOT NULL,startedAt INTEGER NOT NULL,PRIMARY KEY(botId,app));
      INSERT OR IGNORE INTO bot_composio_waits(botId,app,accountId,startedAt) SELECT botId,json_extract(pending,'$.app'),json_extract(pending,'$.id'),json_extract(pending,'$.at')
        FROM bot_composio_sessions WHERE pending IS NOT NULL AND json_valid(pending);
      UPDATE bot_composio_sessions SET pending=NULL WHERE pending IS NOT NULL;
    `)
    if (!this.db.all('PRAGMA table_info(bot_composio_waits)').some(c=>c.name==='link'))
      this.db.db.exec('ALTER TABLE bot_composio_waits ADD COLUMN link BLOB')
    initSharedServices(this.db)
    this.cards=new BotServiceCards(this)
    this.webhooks=new BotWebhooks(this)
    this.nativeConnectors=new BotNativeConnectors(this)
    this.nativePeople=new BotNativePeople(this)
    this.google=new BotGoogle(this)
    this.slack=new ManagedSlack(this)
  }
  close() {this.cards.close();this.slack.close();this.controller.abort();this.webhooks.close()}
  config(id) {
    this.workspace.botProfiles.row(id)
    return this.workspace.botOwnTools.read(id,this.workspace.botProfiles.home(id))
  }
  checkBot(id) {
    if (this.workspace.botProfiles.isPaused(id) || this.workspace.bot(id).archived) throw new Error('此 Bot 已暂停或归档。')
  }
  tool(id,name) {
    const config=this.config(id)
    const tool=config.active && config.servers.find(s=>s.name===name && s.url)
    if (!tool) throw new Error('请在此 Bot 的设置中确认 HTTP MCP 服务器。')
    return tool
  }
  connected(id) {return this.db.all('SELECT name,url,state FROM bot_oauth_tools WHERE botId=?',id)}
  status(id) {
    const config=this.config(id)
    const tools=this.connected(id).filter(a=>config.active && config.servers.some(b=>a.name===b.name && a.url===b.url))
    const session=this.db.get('SELECT 1 FROM bot_composio_sessions WHERE botId=?',id)
    const waits=this.db.all('SELECT app,accountId FROM bot_composio_waits WHERE botId=? ORDER BY startedAt,rowid',id)
    return {tools,hasKey:!!this.db.get('SELECT 1 FROM bot_composio_key'),hasSession:!!session,pending:waits[0]?.app || null,waits}
  }
  async addTool(id,{name,url,headers}) {
    this.checkBot(id)
    const tool=normalizeOwnTool({name,url})
    const initial=this.config(id)
    if (!initial.active) throw new Error('请先在 Bot 设置中核对工具文件。')
    const existing=initial.servers.find(row=>row.name.toLowerCase()===name.toLowerCase())
    if (existing && (existing.name!==name || existing.url!==tool.url)) throw new Error('该名称已用于其他地址。请先管理已添加的应用。')
    const binding=()=>this.db.get('SELECT state FROM bot_oauth_tools WHERE botId=? AND name=? AND url=?',id,name,tool.url)
    const previous=existing && binding()
    if (previous) {
      const knownAuth={connected:'connected',headers:'connected','key-required':'key',public:'none'}
      return {...tool,auth:knownAuth[previous.state] || 'browser'}
    }
    const sealed=headers===undefined ? null : await this.checkToolHeaders(tool.url,headers)
    const auth=sealed ? 'connected' : (await discoverToolAuth(tool.url,this.send,this.controller.signal)).auth
    this.checkBot(id)
    const current=this.config(id)
    if (current.revision!==initial.revision || !current.active) throw new Error('Bot 工具已更新，请刷新列表后重试。')
    this.db.transaction(()=>{
      if (!binding()) this.db.run('INSERT INTO bot_oauth_tools VALUES(?,?,?,?,?,?)',
        id,name,tool.url,randomUUID(),sealed,{browser:'disconnected',key:'key-required',none:'public',connected:'headers'}[auth])
      if (!existing) this.workspace.botOwnTools.save(id,this.workspace.botProfiles.home(id),{revision:current.revision,tool})
    })
    return {...tool,auth}
  }
  async checkToolHeaders(url,values) {
    this.secrets.requireStorage()
    const headers=normalizeToolHeaders(values)
    const {open}=await probeTool(url,this.send,this.controller.signal,headers)
    if (!open) throw new Error('MCP 服务器没有接受认证信息，请核对后重试。')
    return this.secrets.seal(JSON.stringify({headers}))
  }
  async toolKey(id,name,key,headers) {
    this.checkBot(id)
    const {url}=this.tool(id,name)
    const before=this.db.get('SELECT grant,state FROM bot_oauth_tools WHERE botId=? AND name=? AND url=?',id,name,url)
    if (!before || !['key-required','headers'].includes(before.state)) throw new Error('此应用没有请求密钥。')
    if (!headers && (typeof key!=='string' || !key.trim())) throw new Error('请填写有效的应用密钥。')
    const sealed=await this.checkToolHeaders(url,headers ?? {authorization:'Bearer '+key.trim()})
    this.checkBot(id)
    if (this.tool(id,name).url!==url || !this.db.run("UPDATE bot_oauth_tools SET state='headers',grant=?,secret=? WHERE grant=?",
      randomUUID(),sealed,before.grant).changes) throw new Error('此应用的绑定已更改。')
    return this.status(id)
  }
  async signIn(id,name) {
    this.checkBot(id)
    const {url}=this.tool(id,name)
    const scope=JSON.stringify([id,name])
    this.attempts.get(scope)?.controller.abort()
    const ctl=new AbortController()
    const signal=AbortSignal.any([ctl.signal,this.controller.signal,AbortSignal.timeout(5*60_000)])
    const attempt={controller:ctl,signal,id,name,url,awaiting:null}
    this.attempts.set(scope,attempt)
    attempt.done=this.authorizeToolAttempt(attempt)
    try {return await attempt.done}
    finally {if (this.attempts.get(scope)===attempt) this.attempts.delete(scope)}
  }
  async authorizeToolAttempt(attempt) {
    const {id,name,url,signal}=attempt
    try {
      this.secrets.requireStorage()
      const record=await authorizeTool({url,open:this.open,send:this.send,signal,
        onAwaiting:awaiting=>{attempt.awaiting=awaiting},onAnswered:()=>{attempt.awaiting=null}})
      this.checkBot(id)
      if (this.tool(id,name).url!==url) throw new Error('登录期间 MCP 服务器地址已变更。')
      signal.throwIfAborted()
      this.db.run(`INSERT INTO bot_oauth_tools VALUES(?,?,?,?,?,'connected') ON CONFLICT(botId,name)
        DO UPDATE SET url=excluded.url,grant=excluded.grant,secret=excluded.secret,state=excluded.state`,id,name,url,randomUUID(),this.secrets.seal(JSON.stringify(record)))
    } catch(error) {
      if (error.code || error.constructor.name!=='Error') throw new Error('服务授权未完成，请检查服务设置后重新登录。')
      throw error
    } finally {attempt.awaiting=null}
    return this.status(id)
  }
  async toolLoginAction(id,name,action,address) {
    const attempt=this.attempts.get(JSON.stringify([id,name]))
    const active=!!attempt && !attempt.signal.aborted
    if (action==='toolLoginStatus') return {active,awaiting:active && !!attempt.awaiting}
    if (action==='waitToolLogin') return active ? attempt.done : this.status(id)
    this.checkBot(id)
    if (!active || !attempt.awaiting || this.tool(id,name).url!==attempt.url)
      throw new Error('当前没有可完成的登录，请稍候或重新登录。')
    if (action==='toolLoginPage') return attempt.awaiting.page
    attempt.awaiting.finish(address)
    return attempt.done
  }
  async signOut(id,name,remove=false) {
    this.attempts.get(JSON.stringify([id,name]))?.controller.abort()
    const row=this.db.get('SELECT * FROM bot_oauth_tools WHERE botId=? AND name=?',id,name)
    if (!row) return
    if (remove) this.db.run('DELETE FROM bot_oauth_tools WHERE botId=? AND name=?',id,name)
    else this.db.run("UPDATE bot_oauth_tools SET grant=?,secret=NULL,state=? WHERE botId=? AND name=?",randomUUID(),['key-required','headers'].includes(row.state) ? 'key-required' : 'disconnected',id,name)
    if (row.secret && row.state!=='headers') {
      try {await revokeTool(row.url,JSON.parse(this.secrets.unseal(row.secret)),this.send)} catch { /* Local access is removed even when the issuer cannot revoke. */ }
    }
  }
  reconcile(id,config) {
    for (const attempt of this.attempts.values())
      if (attempt.id===id && !config.servers.some(s=>s.name===attempt.name && s.url===attempt.url)) attempt.controller.abort()
    for (const row of this.connected(id))
      if (!config.servers.some(s=>s.name===row.name && s.url===row.url)) void this.signOut(id,row.name,true)
  }
  async header(entry,rejected) {
    const row=this.db.get("SELECT * FROM bot_oauth_tools WHERE botId=? AND name=? AND url=? AND grant=? AND state='connected'",entry.botId,entry.name,entry.url,entry.grant)
    if (!row) throw new Error('此 Bot 的授权已更改。')
    const record=JSON.parse(this.secrets.unseal(row.secret))
    if ((!record.expiresAt || record.expiresAt>Date.now()+30_000) && record.tokens.access_token!==rejected) return record.tokens.access_token
    if (this.refreshes.has(row.grant)) return this.refreshes.get(row.grant)
    const work=(async()=>{
      let next
      try {next=await renewTool(row.url,record,this.send,this.controller.signal)}
      catch(error) {
        if (error.error==='invalid_grant' || error.constructor.name==='InvalidGrantError' || !record.tokens.refresh_token)
          this.db.run("UPDATE bot_oauth_tools SET state='expired',secret=NULL WHERE grant=?",row.grant)
        throw new Error('MCP 服务登录暂不可用，请检查连接或重新登录。')
      }
      if (!this.db.run('UPDATE bot_oauth_tools SET secret=? WHERE grant=? AND secret IS NOT NULL',this.secrets.seal(JSON.stringify(next)),row.grant).changes)
        throw new Error('此授权已断开。')
      return next.tokens.access_token
    })()
    this.refreshes.set(row.grant,work)
    try {return await work} finally {this.refreshes.delete(row.grant)}
  }
  api(signal) {
    const row=this.db.get('SELECT * FROM bot_composio_key')
    if (!row) throw new Error('请先添加你的 Composio 项目密钥。')
    return {api:new Composio(this.secrets.unseal(row.secret),this.send,signal),revision:row.revision}
  }
  async setKey(key) {
    if (this.workspace.composioEvents)
      return this.workspace.composioEvents.exclusive(()=>this.replaceKey(key))
    return this.replaceKey(key)
  }
  async replaceKey(key) {
    if (typeof key!=='string' || key.length>4096 || /[\r\n]/.test(key)) throw new Error('项目密钥格式无效。')
    key=key.trim()
    let nextApi
    if (key) {
      this.secrets.requireStorage()
      nextApi=new Composio(key,this.send,this.controller.signal)
      await nextApi.catalog('')
      const old=this.db.get('SELECT secret FROM bot_composio_key')
      if (old && this.secrets.unseal(old.secret)===key) return
    }
    const nextRevision=randomUUID(), events=this.workspace.composioEvents
    const sameEvents=events && await events.sameProject(nextApi)
    this.db.transaction(()=>{
      events?.changeKey(nextRevision,sameEvents)
      this.db.run('DELETE FROM bot_composio_sessions')
      this.db.run('DELETE FROM bot_composio_key')
      if (key) this.db.run('INSERT INTO bot_composio_key VALUES(1,?,?)',nextRevision,this.secrets.seal(key))
    })
    if(events && !sameEvents) await events.closeServer()
  }
  async ensureSession(id,api,revision) {
    const saved=this.db.get('SELECT id,url FROM bot_composio_sessions WHERE botId=?',id)
    const session=await api.session(id,saved)
    if (this.db.get('SELECT revision FROM bot_composio_key')?.revision!==revision) throw new Error('项目密钥已更改。')
    this.db.run(`INSERT INTO bot_composio_sessions(botId,id,url) VALUES(?,?,?) ON CONFLICT(botId)
      DO UPDATE SET id=excluded.id,url=excluded.url`,id,session.id,session.url)
    return session
  }
  async updateSession(id,update) {
    // Session auth_configs are patched as a whole. Order concurrent per-app changes and removal for this Bot.
    const key='session:'+id
    const work=(this.sessions.get(key) || Promise.resolve()).catch(()=>{}).then(update)
    this.sessions.set(key,work)
    try {return await work} finally {if (this.sessions.get(key)===work) this.sessions.delete(key)}
  }
  async removeSession(id) {
    return this.updateSession(id,async()=>{
      const state=this.status(id)
      if (!state.hasSession) return state
      if (state.pending) throw new Error('请先完成或取消此 Bot 的待处理登录。')
      const {api,revision}=this.api(this.controller.signal)
      if ((await api.accounts(id)).length) throw new Error('请先断开此 Bot 的 Composio 应用账号。')
      this.db.run('DELETE FROM bot_composio_sessions WHERE botId=? AND EXISTS (SELECT 1 FROM bot_composio_key WHERE revision=?)',id,revision)
      return this.status(id)
    })
  }
  async connect(id,slug) {
    this.checkBot(id)
    if (typeof slug!=='string' || !/^[a-z0-9_-]{1,100}$/.test(slug)) throw new Error('无效的 Composio 应用。')
    const wait=this.db.get('SELECT accountId,startedAt,link FROM bot_composio_waits WHERE botId=? AND app=?',id,slug)
    if (wait?.link && Date.now()-wait.startedAt<10*60_000) {
      await this.reopenConnection(id,wait.accountId)
      return {pending:slug,accountId:wait.accountId}
    }
    const pendingKey='link:'+JSON.stringify([id,slug])
    if (this.sessions.has(pendingKey)) return this.sessions.get(pendingKey)
    const attempt=this.updateSession(id,()=>this.startConnection(id,slug))
    this.sessions.set(pendingKey,attempt)
    try {return await attempt} finally {this.sessions.delete(pendingKey)}
  }
  async startConnection(id,slug) {
    const {api,revision}=this.api(this.controller.signal)
    const app=await api.request('/toolkits/'+encodeURIComponent(slug))
    if (app.slug!==slug) throw new Error('找不到该 Composio 应用。')
    const signIn=toolkitSignIn(app)
    const ownerConfig=async()=>(await api.authConfigs().catch(()=>new Map())).get(slug)
    const setup=async()=>{await this.open(composioAuthConfigsUrl);return {setup:true}}
    const configId=signIn==='own' ? await ownerConfig() : undefined
    if (signIn==='own' && !configId) return setup()
    const session=await this.ensureSession(id,api,revision)
    if (signIn==='none') return {ready:true}
    let link
    try {link=await api.link(session,slug,configId)}
    catch (error) {
      if (error.slug!=='ToolRouterV2_NoManagedAuth' || configId) throw error
      const fallback=await ownerConfig()
      if (!fallback) return setup()
      link=await api.link(session,slug,fallback)
    }
    if (!this.db.run(`INSERT OR REPLACE INTO bot_composio_waits(botId,app,accountId,startedAt,link) SELECT botId,?,?,?,? FROM bot_composio_sessions
        WHERE botId=? AND id=?`,slug,link.id,Date.now(),this.secrets.seal(link.url),id,session.id).changes)
      throw new Error('Composio 会话已更改。')
    try {await this.open(link.url)}
    catch(error) {
      await this.cancelConnection(id,link.id).catch(()=>{})
      throw error
    }
    return {pending:slug,accountId:link.id}
  }
  async reopenConnection(id,accountId) {
    this.checkBot(id)
    const wait=this.db.get('SELECT link,startedAt FROM bot_composio_waits WHERE botId=? AND accountId=?',id,accountId)
    if (!wait?.link || Date.now()-wait.startedAt>=10*60_000) throw new Error('此登录链接已失效，请重新连接。')
    await this.open(this.secrets.unseal(wait.link))
  }
  async cancelConnection(id,accountId) {
    const {api}=this.api(this.controller.signal)
    if (!this.db.get('SELECT 1 FROM bot_composio_waits WHERE botId=? AND accountId=?',id,accountId)) return
    if ((await api.accounts(id)).some(account=>account.id===accountId)) await api.disconnect(accountId)
    this.db.run('DELETE FROM bot_composio_waits WHERE botId=? AND accountId=?',id,accountId)
  }
  async accounts(id) {
    const {api}=this.api(this.controller.signal)
    let rows=await api.accounts(id)
    for (const attempt of this.db.all('SELECT * FROM bot_composio_waits WHERE botId=?',id)) {
      const found=rows.find(a=>a.id===attempt.accountId && a.app===attempt.app)
      if (found?.status==='active') {
        for (const duplicate of rows.filter(a=>a.app===found.app && a.id!==found.id)) {
          await api.disconnect(duplicate.id)
          rows=rows.filter(a=>a.id!==duplicate.id)
        }
      }
      if (found && ['active','failed','expired'].includes(found.status) || Date.now()-attempt.startedAt>10*60_000)
        this.db.run('DELETE FROM bot_composio_waits WHERE botId=? AND accountId=?',id,attempt.accountId)
    }
    return rows
  }
  async action(params) {
    const {id,action,name,slug,accountId,search,cursor,key,setupId,headers,clientFile,choices,email,enabled}=params
    this.workspace.botProfiles.row(id)
    switch(action) {
      case 'slackManaged': return this.slack.action(params)
      case 'webhooks': return this.webhooks.action(params)
      case 'nativePeople': return this.nativePeople.action(params)
      case 'nativeStatus': return this.nativeConnectors.status(id)
      case 'nativeConnector': return this.nativeConnectors.action(params)
      case 'googleClientPage': return this.google.clientPage(params.step,choices)
      case 'googleStatus': return this.google.status(id)
      case 'googleClient': return this.google.setClient(clientFile)
      case 'googleLogin': return this.google.signIn(id,choices,email)
      case 'googleReopen': return this.google.reopen(id)
      case 'googleCancel': return this.google.pending.get(id)?.controller.abort()
      case 'googleBind': return this.google.bind(id,email,enabled===true)
      case 'googleLogout': return this.google.signOut(email)
      case 'status': return this.status(id)
      case 'shareChoices': return selectShareServices(this.workspace,id)
      case 'sharedSetup': return sharedSetup(this,id)
      case 'installShared': return installSharedTool(this,id,setupId,headers)
      case 'dismissShared': this.db.run('DELETE FROM bot_shared_services WHERE botId=? AND id=?',id,setupId);return
      case 'addTool': return this.addTool(id,params)
      case 'toolKey': return this.toolKey(id,name,key,headers)
      case 'login': return this.signIn(id,name)
      case 'toolLoginStatus': case 'waitToolLogin': case 'toolLoginPage': case 'finishToolLogin':
        return this.toolLoginAction(id,name,action,params.address)
      case 'cancel': this.attempts.get(JSON.stringify([id,name]))?.controller.abort(); return
      case 'logout': await this.signOut(id,name);return this.status(id)
      case 'projectKey': await this.setKey(key);return this.status(id)
      case 'removeSession': return this.removeSession(id)
      case 'apps': return this.api(this.controller.signal).api.catalog(search,cursor)
      case 'accounts': return this.accounts(id)
      case 'connect': return this.connect(id,slug)
      case 'reopenConnect': return this.reopenConnection(id,accountId)
      case 'cancelConnect': return this.cancelConnection(id,accountId)
      case 'disconnect': {
        const {api}=this.api(this.controller.signal)
        if (!(await api.accounts(id)).some(row=>row.id===accountId)) throw new Error('此账号不属于所选 Bot。')
        await api.disconnect(accountId)
        return
      }
      default: throw new Error('未知的服务连接操作。')
    }
  }
  async native(id,servers,signal) {
    const rows=this.db.all('SELECT name,url,state,grant FROM bot_oauth_tools WHERE botId=?',id)
    const direct=[]
    const protectedEntries=[]
    for (const server of servers) {
      const row=rows.find(r=>r.name===server.name && r.url===server.url)
      if (!row || row.state==='public') direct.push(server)
      else if (['connected','headers'].includes(row.state)) protectedEntries.push({...row,botId:id})
    }
    const session=this.db.get('SELECT s.id,s.url,k.revision FROM bot_composio_sessions s CROSS JOIN bot_composio_key k WHERE s.botId=?',id)
    if (session) {
      let name='composio', counter=1
      while (servers.some(server=>server.name.toLowerCase()===name)) name='composio_'+(++counter)
      protectedEntries.push({...session,name,botId:id,kind:'composio'})
    }
    const names=new Set([...servers,...protectedEntries].map(server=>server.name.toLowerCase()))
    for(const entry of this.nativeConnectors.entries(id)) {
      let suffix=1
      while(names.has(entry.name.toLowerCase())) entry.name=entry.provider+'_'+(++suffix)
      names.add(entry.name.toLowerCase())
      protectedEntries.push(entry)
    }
    if (!protectedEntries.length) return {servers:direct}
    const relay=await openServiceRelay(protectedEntries,(entry,init)=>this.forward(entry,init),signal)
    return {servers:[...direct,...relay.servers],close:relay.close}
  }
  async forward(entry,init) {
    this.checkBot(entry.botId)
    if (entry.kind==='nativeConnector') return this.nativeConnectors.forward(entry,init)
    const request=serviceFetch(entry.url,this.send,0)
    if (entry.kind==='composio') {
      const session=this.db.get('SELECT s.url,k.secret FROM bot_composio_sessions s CROSS JOIN bot_composio_key k WHERE s.botId=? AND s.id=? AND k.revision=?',entry.botId,entry.id,entry.revision)
      if (!session || session.url!==entry.url) throw new Error('Composio 会话已变更。')
      return request(entry.url,{...init,headers:{...init.headers,'x-api-key':this.secrets.unseal(session.secret)}})
    }
    if (this.tool(entry.botId,entry.name).url!==entry.url) throw new Error('MCP 地址已变更。')
    if (entry.state==='headers') {
      const saved=this.db.get("SELECT secret FROM bot_oauth_tools WHERE botId=? AND url=? AND grant=? AND state='headers'",entry.botId,entry.url,entry.grant)
      if (!saved) throw new Error('工具认证字段已失效。')
      return request(entry.url,{...init,headers:{...init.headers,...JSON.parse(this.secrets.unseal(saved.secret)).headers}})
    }
    const call=token=>request(entry.url,{...init,headers:{...init.headers,authorization:'Bearer '+token}})
    const token=await this.header(entry)
    const response=await call(token)
    if (response.status!==401) return response
    await response.body?.cancel()
    return call(await this.header(entry,token))
  }
  readPatrol(id,options) {return readBotServicePatrol(this,id,options)}
}
