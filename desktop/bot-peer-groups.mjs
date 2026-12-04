import { randomUUID } from 'node:crypto'
import { peerMemberKey } from '../shared/bot-peer-member.mjs'
import { validId } from './bot-peer-transport.mjs'
import { redact } from './native.mjs'

function publicText(text) {
  return redact(text)
    .replace(/!\[[^\]]*\]\((?!https?:\/\/)[^)]*\)/giu,'[image]')
    .replace(/(?:file:\/\/|(?:~|\/Users|\/home|\/private|\/var|\/tmp|\/Volumes|\/mnt)\/|\b[A-Za-z]:\\)[^\s"'`<>，。；）)\]]+/gu,'[file]')
}

export class BotPeerGroups {
  constructor(ws) {
    this.ws=ws
    this.db=ws.db
    this.active=new Map()
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_peer_group_members (
      chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, id TEXT NOT NULL,hostId TEXT NOT NULL,botId TEXT NOT NULL,
      name TEXT NOT NULL,computer TEXT NOT NULL,provider TEXT NOT NULL,joinedAfter INTEGER NOT NULL,PRIMARY KEY(chatId,id));
      CREATE TABLE IF NOT EXISTS bot_peer_group_posts(messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS bot_peer_group_asks(
        requestId TEXT PRIMARY KEY,messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        hostId TEXT NOT NULL,botId TEXT NOT NULL,name TEXT NOT NULL,computer TEXT NOT NULL,
        groupName TEXT NOT NULL,question TEXT NOT NULL,context TEXT NOT NULL,state TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',nextAt INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0,
        UNIQUE(messageId,hostId,botId));
      CREATE TABLE IF NOT EXISTS bot_peer_group_answers (
        replyId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
        requestId TEXT UNIQUE NOT NULL REFERENCES bot_peer_group_asks(requestId) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS bot_peer_rooms (hostId TEXT NOT NULL,roomId TEXT NOT NULL,botId TEXT NOT NULL,
        chatId TEXT UNIQUE NOT NULL REFERENCES chats(id) ON DELETE CASCADE,PRIMARY KEY(hostId,roomId,botId));
      CREATE INDEX IF NOT EXISTS peer_group_due ON bot_peer_group_asks(state,nextAt);
      CREATE TABLE IF NOT EXISTS bot_peer_inbox(hostId TEXT NOT NULL,requestId TEXT NOT NULL,fingerprint TEXT NOT NULL,
        groupName TEXT NOT NULL,context TEXT NOT NULL,taskId TEXT UNIQUE, PRIMARY KEY(hostId,requestId));`)
    // A crash after handing the request to HTTPS cannot tell us whether the peer accepted it.
    // The mailbox may still answer. A replay of the owner’s post must never send a second ask.
    this.db.run("UPDATE bot_peer_group_asks SET state='unknown' WHERE state='sending'")
    queueMicrotask(()=>this.wake())
  }
  members(chatId) {
    return this.db.all('SELECT * FROM bot_peer_group_members WHERE chatId=? ORDER BY rowid',chatId)
  }
  async resolve(chatId,requested,localIds) {
    const previous=chatId ? this.members(chatId) : []
    if (requested===undefined) requested=previous
    if (!Array.isArray(requested) || !Array.isArray(localIds) || localIds.length+requested.length>32)
      throw new Error('每组最多 32 个 Bot。')
    if (!requested.length) return []
    if (!localIds.length) throw new Error('跨电脑群聊至少需要一个本机 Bot。')
    if (requested.some(m=>!validId(m?.hostId)||!validId(m?.botId)) || new Set(requested.map(peerMemberKey)).size!==requested.length)
      throw new Error('远端成员标识重复或无效。')
    const kept=new Map(previous.map(m=>[m.id,m]))
    const hosts=new Map(this.ws.peers.list().hosts.map(h=>[h.id,h.name]))
    const newHosts=[...new Set(requested.filter(m=>!kept.has(peerMemberKey(m))).map(m=>m.hostId))]
    const rosters=new Map(await Promise.all(newHosts.map(async id=>{
      if (!hosts.has(id)) throw new Error('请先配对该电脑。')
      return [id,(await this.ws.peers.roster(id)).bots]
    })))
    const remotes=requested.map(({hostId,botId})=>{
      const id=peerMemberKey({hostId,botId})
      if (kept.has(id)) return kept.get(id)
      const bot=rosters.get(hostId)?.find(b=>b.id===botId && !b.paused && b.canAnswer!==false)
      if (!bot) throw new Error('这台电脑上的 Bot 已不可用。')
      return {id,hostId,botId,name:bot.name,computer:hosts.get(hostId),provider:bot.provider}
    })
    const priorLocal=new Set(chatId ? this.db.all('SELECT botId FROM members WHERE chatId=?',chatId).map(m=>m.botId) : [])
    const roster=[...this.ws.members(localIds).map(b=>({name:b.name,joining:!priorLocal.has(b.id)})),
      ...remotes.map(m=>({name:m.name,joining:!kept.has(m.id)}))]
    if (roster.some((b,i)=>b.joining && roster.some((x,j)=>i!==j && x.name.toLocaleLowerCase()===b.name.toLocaleLowerCase())))
      throw new Error('群成员不能重名，请先调整 Bot 名称。')
    return remotes
  }
  save(chatId,members) {
    this.db.run('DELETE FROM bot_peer_group_members WHERE chatId=?',chatId)
    const boundary=this.db.groupBoundary(chatId)
    for (const m of members) this.db.run('INSERT INTO bot_peer_group_members VALUES(?,?,?,?,?,?,?,?)',
      chatId,m.id,m.hostId,m.botId,m.name,m.computer,m.provider,m.joinedAfter??boundary)
  }
  targets(chatId,recipients,mode) {
    if (!Array.isArray(recipients)) return []
    const members=this.members(chatId)
    const explicit=recipients.filter(id=>typeof id==='string' && id.startsWith('peer:'))
    if (explicit.some(id=>!members.some(m=>m.id===id))) throw new Error('该远端 Bot 不是本群成员。')
    return explicit.length ? members.filter(m=>explicit.includes(m.id)) : !recipients.length && mode?.kind==='all' ? members : []
  }
  record(chatId,messageId,targets,text,attachmentCount) {
    if (!this.db.get('SELECT 1 FROM bot_peer_group_members WHERE chatId=? LIMIT 1',chatId)) return
    this.db.run('INSERT INTO bot_peer_group_posts VALUES(?)',messageId)
    const groupName=this.db.get('SELECT name FROM chats WHERE id=?',chatId).name
    const question=[publicText(text),attachmentCount ? `（本条消息的 ${attachmentCount} 个附件未传至远端。）` : ''].filter(Boolean).join('\n')
    if (targets.length && question.length>100000) throw new Error('发送到另一台电脑的群消息最多 100000 个字符。')
    for (const m of targets) {
      const previous=this.db.get(`SELECT max(p.publishSeq) AS seq FROM bot_peer_group_asks a JOIN messages p ON p.id=a.messageId
        WHERE p.chatId=? AND a.hostId=? AND a.botId=? AND a.state IN ('sent','done')`,chatId,m.hostId,m.botId)?.seq || 0
      const rows=this.db.all(`SELECT p.name,substr(p.text,-16000) AS text FROM messages p LEFT JOIN tasks t ON t.id=p.taskId
        WHERE p.chatId=? AND p.publishSeq>? AND p.id!=? AND p.botId IS NOT ? AND
        (p.publishSeq<=? OR EXISTS(SELECT 1 FROM bot_peer_group_posts v WHERE v.messageId IN(p.id,t.messageId,p.replyToMessageId)))
        ORDER BY p.publishSeq DESC LIMIT 64`,chatId,previous,messageId,m.id,m.joinedAfter)
      let context=''
      for (const row of rows) {
        const line=JSON.stringify({author:row.name,text:publicText(row.text)})+'\n'
        if (line.length+context.length>64000) break
        context=line+context
      }
      this.db.run(`INSERT INTO bot_peer_group_asks
        (requestId,messageId,hostId,botId,name,computer,groupName,question,context,state) VALUES(?,?,?,?,?,?,?,?,?,'sending')`,
        randomUUID(),messageId,m.hostId,m.botId,m.name,m.computer,groupName,question,context)
    }
  }
  snapshot(state) {
    const chats=new Map(state.chats.map(c=>[c.id,c]))
    for (const m of this.db.all('SELECT * FROM bot_peer_group_members ORDER BY rowid')) {
      const chat=chats.get(m.chatId)
      if (chat) (chat.peerMembers??=[]).push(m)
    }
    const messages=new Map(state.messages.map(m=>[m.id,m]))
    for (const {replyId} of this.db.all('SELECT replyId FROM bot_peer_group_answers')) {
      if (messages.has(replyId)) messages.get(replyId).peerAnswer=true
    }
    for (const row of this.db.all('SELECT messageId,hostId,botId,name,computer,state,error FROM bot_peer_group_asks ORDER BY rowid')) {
      const m=messages.get(row.messageId)
      if (m) (m.peerAsks??=[]).push({...row,id:peerMemberKey(row)})
    }
  }
  wake() {
    if (this.ws.closed) return
    clearTimeout(this.timer)
    const rows=this.db.all("SELECT * FROM bot_peer_group_asks WHERE state IN('sending','sent','unknown') AND nextAt<=? ORDER BY nextAt,rowid LIMIT 64",Date.now())
    for (const row of rows) {
      if (this.active.has(row.requestId) || this.active.size>=8) continue
      const op=this.deliver(row).finally(()=>{this.active.delete(row.requestId);this.wake()})
      this.active.set(row.requestId,op)
    }
    if (this.active.size>=8) return
    const next=this.db.get(`SELECT min(nextAt) AS at FROM bot_peer_group_asks WHERE state IN('sending','sent','unknown')
      AND requestId NOT IN (SELECT value FROM json_each(?))`,JSON.stringify([...this.active.keys()])).at
    if (next!=null) this.timer=setTimeout(()=>this.wake(),Math.max(10,next-Date.now())).unref()
  }
  async deliver(row) {
    const {requestId,hostId,botId,groupName,question:text,context}=row
    try {
      if (row.state==='sending') {
        const roomId=this.db.get('SELECT chatId FROM messages WHERE id=?',row.messageId)?.chatId
        if (!roomId) return
        await this.ws.peers.ask({hostId,botId,requestId,roomId,groupName,text,context})
        if (this.ws.closed) return
        this.db.run("UPDATE bot_peer_group_asks SET state='sent',error='',attempts=0,nextAt=0 WHERE requestId=?",requestId)
        this.ws.notify()
        return
      }
      const reply=await this.ws.peers.answer({hostId,requestId})
      if (this.ws.closed) return
      if (reply.state==='working') {
        this.db.run('UPDATE bot_peer_group_asks SET nextAt=?,attempts=0,error=? WHERE requestId=?',Date.now()+1800,'',requestId)
        return
      }
      if (reply.state!=='completed' || typeof reply.answer!=='string' || !reply.answer.trim())
        throw Object.assign(new Error(reply.error || '远端 Bot 没有回答。'),{status:400})
      this.db.transaction(()=>{
        const source=this.db.get('SELECT chatId FROM messages WHERE id=?',row.messageId)
        if (!source) return
        const id=randomUUID(),now=new Date().toISOString()
        this.db.run(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,replyToMessageId)
          VALUES(?,?,?,'bot',?,?,?,'[]',?)`,id,source.chatId,peerMemberKey(row),row.name+' ('+row.computer+')',redact(reply.answer).slice(0,64000),now,row.messageId)
        this.db.publishGroupMessage(source.chatId,id)
        this.db.run('INSERT INTO bot_peer_group_answers VALUES(?,?)',id,requestId)
        this.db.run("UPDATE bot_peer_group_asks SET state='done',context='',question='',error='' WHERE requestId=?",requestId)
        this.db.run('UPDATE chats SET updatedAt=? WHERE id=?',now,source.chatId)
      })
    } catch (error) {
      if (this.ws.closed) return
      const missing=error.status===404 && row.state==='unknown'
      const refusedConnection=row.state==='sending' && ['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH'].some(code=>error.message?.includes(code))
      const terminal=!missing && error.status>=400 && error.status<500 || refusedConnection
      const state=terminal ? 'failed' : row.state==='sent' ? 'sent' : 'unknown'
      const delay=Math.min(60000,2000 * 2**Math.min(row.attempts,5))
      this.db.run('UPDATE bot_peer_group_asks SET state=?,error=?,attempts=attempts+1,nextAt=? WHERE requestId=?',
        state,redact(error.message || '无法连接已配对的电脑。').slice(0,300),Date.now()+delay,requestId)
    }
    if (!this.ws.closed) this.ws.notify()
  }
  close() {
    clearTimeout(this.timer)
    return [...this.active.values()]
  }
}
