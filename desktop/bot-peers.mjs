import { createServer } from 'node:https'
import { createHash, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { agentsById } from './agent-catalog.mjs'
import { readAgentSettings } from './agent-settings.mjs'
import { botTemplate } from './bot-sharing.mjs'
import { scanBotText } from './bot-share-text.mjs'
import { addresses, invitation, newTlsIdentity, peerRequest, peerBodyLimit, readJsonBody, token, validId, validLabel, validToken } from './bot-peer-transport.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const forbidden = () => Object.assign(new Error('配对授权已失效，请重新配对。'),{status:403})

export class BotPeers {
  constructor(ws) {
    this.ws = ws
    this.db = ws.db
    this.pending = new Map()
    this.offerGeneration=0
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_peer_service (
      id INTEGER PRIMARY KEY CHECK(id=1), hostId TEXT NOT NULL, cert TEXT NOT NULL, secret BLOB NOT NULL,
      address TEXT NOT NULL, port INTEGER NOT NULL, enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_peer_hosts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT NOT NULL, port INTEGER NOT NULL, cert TEXT NOT NULL, secret BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_peer_clients (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, tokenHash TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS bot_peer_created (
        clientId TEXT NOT NULL, requestId TEXT NOT NULL, fingerprint TEXT NOT NULL, botId TEXT NOT NULL, PRIMARY KEY(clientId,requestId));`)
    const config = this.config()
    if (config?.enabled) this.start(config).catch(error => {this.startError=error.message})
  }
  config() {return this.db.get('SELECT * FROM bot_peer_service WHERE id=1')}
  list() {return {hosts:this.db.all('SELECT id,name FROM bot_peer_hosts ORDER BY name,id')}}
  view() {
    const config = this.config()
    return {...this.list(),clients:this.db.all('SELECT id,name FROM bot_peer_clients ORDER BY name,id'),addresses:addresses(),
      address:config?.address || null,sharing:Boolean(this.server?.listening),
      inviteExpiresAt:this.ticket?.expiresAt > Date.now() ? this.ticket.expiresAt : null,error:this.startError || ''}
  }
  async start(config) {
    if (this.starting) return this.starting
    if (this.server?.listening) return
    this.starting = (async () => {
      const server = createServer({key:this.ws.channels.unseal(config.secret),cert:config.cert,
        requestTimeout:20_000,headersTimeout:10_000,minVersion:'TLSv1.2'},(req,res) => {
        void this.serve(req,res)
      })
      this.server = server
      server.maxConnections = 32
      server.keepAliveTimeout = 1000
      await new Promise((resolve,reject) => {
        server.once('error',reject)
        server.listen(config.port,config.address,() => {server.removeListener('error',reject);resolve()})
      })
      this.startError=''
    })()
    try {await this.starting} finally {this.starting=null}
  }
  async offer({address}) {
    if (!addresses().includes(address)) throw new Error('请选择此电脑可用的网络地址。')
    if (this.offering || this.stopping) throw new Error('正在更新电脑共享，请稍后重试。')
    this.offering = true
    const generation=this.offerGeneration
    const checkActive=()=>{
      if (generation !== this.offerGeneration || this.ws.closed) throw new Error('已停止共享。')
    }
    try {
      let config = this.config()
      if (config && config.address !== address && (config.enabled || this.db.get('SELECT 1 FROM bot_peer_clients LIMIT 1'))) {
        throw new Error('要更换地址，请先停止共享并移除原有配对。')
      }
      if (!config) {
        this.ws.channels.requireStorage()
        const {key,cert} = await newTlsIdentity()
        checkActive()
        this.db.run('INSERT INTO bot_peer_service VALUES(1,?,?,?,?,0,0)',randomUUID(),cert,this.ws.channels.seal(key),address)
        config = this.config()
      }
      await this.start({...config,address})
      checkActive()
      const port = this.server.address().port
      this.db.run('UPDATE bot_peer_service SET enabled=1,address=?,port=? WHERE id=1',address,port)
      const ticket = token(), expiresAt = Date.now()+5*60_000
      const value = {v:1,id:config.hostId,address,port,cert:config.cert,ticket}
      const link='boteam://pair#'+Buffer.from(JSON.stringify(value)).toString('base64url')
      this.ticket = {hash:hash(ticket),expiresAt,link}
      return {link,expiresAt}
    } finally {this.offering=false}
  }
  async close() {
    this.offerGeneration++
    this.ticket=null
    if (this.starting) await this.starting.catch(()=>{})
    if (this.server?.listening) {
      const server=this.server
      const closing = new Promise(resolve=>server.close(resolve))
      server.closeAllConnections()
      await closing
    }
    this.server=null
    await Promise.allSettled([...this.pending.values()])
  }
  async stop() {
    this.stopping=true
    this.db.run('UPDATE bot_peer_service SET enabled=0 WHERE id=1')
    try {await this.close();return this.view()} finally {this.stopping=false}
  }
  revoke(id) {this.db.run('DELETE FROM bot_peer_clients WHERE id=?',id);return this.view()}
  remove(id) {this.db.run('DELETE FROM bot_peer_hosts WHERE id=?',id);return this.view()}

  async pair({name,link}) {
    if (!validLabel(name)) throw new Error('请输入电脑名称。')
    const host = invitation(link)
    if (this.config()?.hostId === host.id) throw new Error('请选择另一台电脑的配对邀请。')
    // Seal before consuming an invitation so a locked keychain cannot lose the new grant.
    const credential=token(), secret=this.ws.channels.seal(credential)
    const paired = await peerRequest(host,'/v1/pair',{ticket:host.ticket,credential,name:hostname().slice(0,120)})
    if (paired.hostId !== host.id) throw forbidden()
    this.db.run(`INSERT INTO bot_peer_hosts VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,address=excluded.address,port=excluded.port,cert=excluded.cert,secret=excluded.secret`,
      host.id,name.trim(),host.address,host.port,host.cert,secret)
    return {id:host.id,name:name.trim()}
  }
  outgoing(hostId,path,body) {
    const host = this.db.get('SELECT * FROM bot_peer_hosts WHERE id=?',hostId)
    if (!host) throw forbidden()
    return peerRequest(host,path,body,this.ws.channels.unseal(host.secret))
  }
  roster(hostId) {return this.outgoing(hostId,'/v1/roster',{})}
  create({id,...payload}) {return this.outgoing(id,'/v1/bots',payload)}
  async ask({hostId,...payload}) {
    if (!payload.images?.length) return this.outgoing(hostId,'/v1/questions',payload)
    let roster
    try {
      roster = await this.roster(hostId)
    } catch (error) {
      error.beforeQuestion = true
      throw error
    }
    if (!roster.groupCrops) {
      throw Object.assign(new Error('请更新配对电脑上的 BoTeam 以接收框选裁图。'),{status:400})
    }
    return this.outgoing(hostId,'/v2/questions',payload)
  }
  answer({hostId,requestId}) {return this.outgoing(hostId,'/v1/answers',{requestId})}

  async serve(req,res) {
    const finish = (status,value) => {
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'})
      res.end(JSON.stringify(value))
    }
    try {
      if (this.ws.closed || req.method !== 'POST' || req.headers.origin || req.headers['content-type'] !== 'application/json') throw forbidden()
      const path=req.url
      if (path === '/v1/pair') {
        const body=await readJsonBody(req)
        if (!this.ticket || this.ticket.expiresAt <= Date.now() || !validToken(body?.ticket) ||
            this.ticket.hash !== hash(body.ticket) || !validToken(body.credential) || !validLabel(body.name)) throw forbidden()
        this.db.run('INSERT INTO bot_peer_clients VALUES(?,?,?)',randomUUID(),body.name,hash(body.credential))
        this.ticket=null
        return finish(200,{hostId:this.config().hostId})
      }
      const credential=req.headers.authorization?.match(/^Bearer ([\w-]{43})$/)?.[1]
      const client=credential && this.db.get('SELECT id FROM bot_peer_clients WHERE tokenHash=?',hash(credential))
      if (!client) throw forbidden()
      const body=await readJsonBody(req,peerBodyLimit(path))
      if (!this.db.get('SELECT id FROM bot_peer_clients WHERE id=?',client.id)) throw forbidden()
      const work = this.handleIncoming(path,client.id,body)
      const op=Symbol()
      this.pending.set(op,work)
      try {finish(200,await work)} finally {this.pending.delete(op)}
    } catch (error) {
      if (!res.headersSent) finish(error.status || 400,{error:error.message?.slice(0,250) || '远端计算机拒绝了操作。'})
    }
  }
  async localRoster() {
    const settings=readAgentSettings(this.db)
    const installed=await this.ws.handle('detectAgents')
    const agents=installed.filter(({provider,bin})=>bin && agentsById[provider]?.chat && settings.agents[provider]?.enabled !== false)
      .map(({provider})=>({provider,name:agentsById[provider].label}))
    const bots=this.db.all(`SELECT b.id,b.name,a.provider,json_extract(p.config,'$.paused') AS paused FROM bots b JOIN accounts a ON b.accountId=a.id
      LEFT JOIN bot_profiles p ON b.id=p.botId WHERE b.archived=0 ORDER BY b.name,b.id`)
    return {agents,groupCrops:true,bots:bots.map(bot=>({...bot,paused:Boolean(bot.paused),canAnswer:['codex','claude'].includes(bot.provider)}))}
  }
  async handleIncoming(path,clientId,body) {
    if (path === '/v1/roster') return this.localRoster()
    if (!validId(body?.requestId)) throw new Error('请求标识无效。')
    if (path === '/v1/bots') return this.createReceived(clientId,body)
    const {receivePeerQuestion,readPeerAnswer}=await import('./bot-peer-inbox.mjs')
    if (path === '/v1/answers') return readPeerAnswer(this.ws,{hostId:clientId,requestId:body.requestId})
    if (path === '/v1/questions' || path === '/v2/questions') {
      if ((path === '/v2/questions' && !Array.isArray(body.images)) || !validId(body.botId) || (body.roomId != null && !validId(body.roomId)) ||
          !validLabel(body.groupName) || typeof body.text !== 'string' || !body.text.trim() ||
          body.text.length > 100000 || (body.context != null && (typeof body.context !== 'string' || body.context.length > 100000)))
        throw new Error('群聊提问格式无效。')
      return receivePeerQuestion(this.ws,{hostId:clientId,requestId:body.requestId,botId:body.botId,
        roomId:body.roomId,groupName:body.groupName,text:body.text,context:body.context || '',
        ...(path === '/v2/questions' && {images:body.images})})
    }
    throw forbidden()
  }
  async createReceived(clientId,{requestId,name,provider,template,picture,mascot}) {
    if (!validLabel(name) || !agentsById[provider]?.chat) throw new Error('请选择有效的 Bot 名称和聊天智能体。')
    const data={name:name.trim(),provider}
    if (template != null) {
      data.template=botTemplate(template)
      if (Object.values(data.template.files).some(text=>scanBotText(text).some(flag=>flag.kind==='secret')))
        throw new Error('分享内容可能包含凭据。')
    }
    if (picture != null) data.picture=picture
    else if (mascot != null) data.mascot=mascot
    const fingerprint=hash(JSON.stringify(data))
    const key=clientId+'/'+requestId
    if (this.pending.has(key)) await this.pending.get(key)
    const saved=this.db.get('SELECT * FROM bot_peer_created WHERE clientId=? AND requestId=?',clientId,requestId)
    if (saved) {
      if (saved.fingerprint !== fingerprint) throw new Error('请求标识已用于其他部署。')
      return {id:saved.botId,name:data.name,provider}
    }
    const work=this.ws.saveBot(data,false,botId=>{
      if (!this.db.get('SELECT 1 FROM bot_peer_clients WHERE id=?',clientId)) throw forbidden()
      this.db.run('INSERT INTO bot_peer_created VALUES(?,?,?,?)',clientId,requestId,fingerprint,botId)
    })
    this.pending.set(key,work)
    try {return {id:await work,name:data.name,provider}} finally {this.pending.delete(key)}
  }
}
