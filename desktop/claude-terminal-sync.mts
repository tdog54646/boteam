import type { WorkspaceResources } from './workspace-resources.mts'
import type { Database } from './database.mts'
import type { ThreadEdit } from './workspace-types.mts'

type TerminalSyncContext = Pick<WorkspaceResources, 'db' | 'root' | 'closed' | 'notify' | 'threadEdits'> & {
  attachments: {readonly dir: string}
}

interface TranscriptBinding {
  terminalChatId: string
  chatId: string
  botId: string
  accountId: string
  threadId: string
  cwd: string
  profile: string
}
interface SyncJob {
  closing: boolean
  pending: Promise<void> | null
  timer?: NodeJS.Timeout
}
export interface TranscriptCursor extends TranscriptBinding {
  device: string
  inode: string
  cursor: number
  skipLine: number
  backfill: number
  strictUntil: number
  anchor: string
}

import { realpath, type FileHandle } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { legacyBotFolder } from './bot-home-storage.mts'
import {
  openClaudeTerminalTranscript, parseClaudeTerminalRecord, type ClaudeTerminalRecord,
} from './adapters/claude-terminal-transcript.mts'
import { importClaudeTerminalMessages } from './claude-terminal-messages.mts'

const bindingQuery = `SELECT t.chatId AS terminalChatId,s.chatId,s.botId,s.accountId,s.threadId,s.cwd,
  a.source AS profile,a.identity FROM agent_terminal_chats t
  JOIN chats c ON c.id=t.sourceChatId AND c.kind='direct'
  JOIN members owner ON owner.chatId=c.id JOIN members tm ON tm.chatId=t.chatId AND tm.botId=owner.botId
  JOIN bots b ON b.id=owner.botId JOIN account_details a ON a.id=b.accountId AND a.provider='claude'
  JOIN threads s ON s.chatId=c.id AND s.botId=b.id AND s.accountId=b.accountId AND s.threadId=t.sourceThreadId
  WHERE t.chatId=?`
const bindingKeys=['chatId','botId','accountId','threadId','cwd','profile'] as const
const pollInterval=400, maxLine=64*1024*1024

// A rewrite can keep the inode and grow back past the old cursor between polls.
async function anchorAt(file: FileHandle,cursor: number) {
  if (!cursor) return ''
  const buf=Buffer.allocUnsafe(Math.min(128,cursor))
  const {bytesRead}=await file.read(buf,0,buf.length,cursor-buf.length)
  return createHash('sha256').update(buf.subarray(0,bytesRead)).digest('hex')
}

// Only complete newline-delimited records are checkpointed. Claude can split a UTF-8
// codepoint across writes or append a single large tool result/image to the log.
async function readWindow(file: FileHandle,row: TranscriptCursor,size: number,options: Parameters<typeof parseClaudeTerminalRecord>[1],commit: (cursor:number, skip:number, records: ClaudeTerminalRecord[]) => Promise<void>) {
  let position=row.cursor, lineStart=position, skip=Boolean(row.skipLine), parts=[], bytes=0
  const buf=Buffer.allocUnsafe(128*1024)
  while (position<size) {
    const {bytesRead}=await file.read(buf,0,Math.min(buf.length,size-position),position)
    if (!bytesRead) break
    const chunk=buf.subarray(0,bytesRead), records=[]
    let start=0, checkpoint=position
    while (start<chunk.length) {
      const nl=chunk.indexOf(10,start), end=nl<0 ? chunk.length : nl
      if (!skip) {
        bytes+=end-start
        if (bytes>maxLine) { skip=true; parts=[] }
        else if (end>start) parts.push(Buffer.from(chunk.subarray(start,end)))
      }
      if (nl<0) break
      if (!skip && bytes) {
        let value
        try { value=JSON.parse(Buffer.concat(parts,bytes).toString('utf8')) } catch { /* Non-message or damaged line. */ }
        const record=parseClaudeTerminalRecord(value,{...options,allowUnmarked:options.allowUnmarked && lineStart>=row.strictUntil})
        if (record) records.push(record)
      }
      skip=false
      parts=[]
      bytes=0
      start=nl+1
      checkpoint=position+start
      lineStart=checkpoint
    }
    position+=bytesRead
    if (skip) checkpoint=position
    if (checkpoint>row.cursor) await commit(checkpoint,Number(skip),records)
  }
}

export class ClaudeTerminalSync {
  readonly workspace: TerminalSyncContext
  readonly db: Database

  readonly jobs = new Map<string, SyncJob>()
  readonly preparing = new Set<Promise<unknown>>()
  closed=false

  constructor(workspace: TerminalSyncContext) { this.workspace=workspace; this.db=workspace.db }

  binding(id: string) {
    const row=this.db.get<TranscriptBinding & {identity: string}>(bindingQuery,id)
    if (row?.identity==='native:claude') row.profile=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
    return row?.profile ? row : null
  }

  async reader(row: TranscriptBinding) {
    const cwd=await realpath(row.cwd)
    const legacyBotCwd=row.cwd===legacyBotFolder(this.workspace.root,row.botId) ? row.cwd : undefined
    const options={source:row.profile,cwd,legacyBotCwd,session:row.threadId}
    return {file:await openClaudeTerminalTranscript(options),options}
  }

  sameBinding(row: TranscriptBinding) {
    const current=this.binding(row.terminalChatId)
    return current && bindingKeys.every(key=>current[key]===row[key])
  }

  async initial(row: TranscriptBinding,backfill: boolean) {
    const {file}=await this.reader(row)
    if (!file) return null
    try {
      const {dev,ino,size}=await file.stat({bigint:true})
      const cursor=backfill ? 0 : Number(size)
      const byte=Buffer.alloc(1)
      const skipLine=cursor>0 && (await file.read(byte,0,1,cursor-1)).bytesRead===1 && byte[0]!==10 ? 1 : 0
      const anchor=await anchorAt(file,cursor)
      if (this.closed || !this.sameBinding(row)) throw new Error('关联的 Claude 会话已变化。')
      this.db.run(`INSERT INTO claude_terminal_sync(terminalChatId,chatId,botId,accountId,threadId,cwd,profile,device,inode,cursor,skipLine,backfill,strictUntil,anchor)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0,?)`,row.terminalChatId,...bindingKeys.map(k=>row[k]),String(dev),String(ino),cursor,skipLine,Number(backfill),anchor)
      return {...row,device:String(dev),inode:String(ino),cursor,skipLine,backfill:Number(backfill),strictUntil:0,anchor}
    } finally { await file.close() }
  }

  async scan(row: TranscriptCursor,historical: boolean) {
    if (!this.sameBinding(row)) return false
    const {file,options}=await this.reader(row)
    if (!file) return false
    try {
      const info=await file.stat({bigint:true})
      const size=Number(info.size)
      if (String(info.dev)!==row.device || String(info.ino)!==row.inode || size<row.cursor || await anchorAt(file,row.cursor)!==row.anchor) {
        if (!this.sameBinding(row)) return false
        // The native CLI can compact or replace its main transcript. Previously
        // seen IDs are idempotent. Require an explicit TUI origin throughout
        // the replacement prefix, even for older CLIs during a live window.
        this.db.run(`UPDATE claude_terminal_sync SET device=?,inode=?,cursor=0,skipLine=0,strictUntil=?,anchor='' WHERE terminalChatId=?`,String(info.dev),String(info.ino),size,row.terminalChatId)
        Object.assign(row,{device:String(info.dev),inode:String(info.ino),cursor:0,skipLine:0,strictUntil:size,anchor:''})
      }
      await readWindow(file,row,size,{...options,allowUnmarked:!historical && !row.backfill},async(cursor,skipLine,records)=>{
        const anchor=await anchorAt(file,cursor)
        if (!this.sameBinding(row)) throw new Error('关联的 Claude 会话已变化。')
        let changes
        this.db.transaction(()=>{
          changes=importClaudeTerminalMessages(this.db,{...row,historical:historical || row.cursor<row.strictUntil,
            attachmentsDir:this.workspace.attachments?.dir},records)
          this.db.run('UPDATE claude_terminal_sync SET cursor=?,skipLine=?,anchor=? WHERE terminalChatId=?',cursor,skipLine,anchor,row.terminalChatId)
        })
        Object.assign(row,{cursor,skipLine,anchor})
        if (changes && !this.workspace.closed) this.workspace.notify()
      })
      return true
    } finally { await file.close() }
  }

  complete(id: string) {
    this.db.transaction(()=>{
      this.db.run('DELETE FROM claude_terminal_sync WHERE terminalChatId=?',id)
      this.db.run('UPDATE agent_terminal_chats SET transcriptChecked=1 WHERE chatId=?',id)
    })
  }

  track(row: TranscriptCursor,release: () => void,historical=false) {
    const id=row.terminalChatId
    const job: SyncJob = {closing:historical,pending:null}
    const poll=() => {
      if (this.closed || job.pending) return job.pending
      const last=job.closing
      job.pending=this.scan(row,historical).then(scanned=>{
        if (last && scanned && !this.closed) this.complete(id)
      }).catch(()=>{
        // While the PTY is running the next poll retries. After exit a durable
        // checkpoint outlives the writer lock and is retried on restart/reopen.
      }).finally(()=>{
        job.pending=null
        if (last) {
          clearInterval(job.timer)
          this.jobs.delete(id)
          release()
        }
      })
      return job.pending
    }
    job.timer=setInterval(poll,pollInterval).unref()
    this.jobs.set(id,job)
    if (historical) void poll()
    return async () => {
      job.closing=true
      await job.pending
      if (this.jobs.has(id)) await poll()
    }
  }

  async start(id: string,hold: ThreadEdit,release: () => void) {
    if (this.closed) throw new Error('工作台已关闭。')
    const scope=this.binding(id)
    if (!scope || scope.chatId!==hold.chatId || scope.botId!==hold.botId || scope.accountId!==hold.accountId)
      throw new Error('无法核对终端关联的 Claude 原生会话。')
    const prepare=async()=>{
      const previous=this.db.get<TranscriptCursor>('SELECT * FROM claude_terminal_sync WHERE terminalChatId=?',id)
      if (previous) {
        if (this.sameBinding(previous) && !await this.scan(previous,true))
          throw new Error('暂时无法读取上次终端的 Claude 会话文件，请恢复原工作目录和记录后重试。')
        this.complete(id)
      }
      return this.initial(scope,false)
    }
    const preparing=prepare()
    this.preparing.add(preparing)
    try {
      const row=await preparing
      if (this.closed) throw new Error('工作台已关闭。')
      if (!row) throw new Error('找不到这段聊天的 Claude 原生会话记录，请恢复原工作目录及 Claude 会话文件。')
      return this.track(row,release)
    } finally { this.preparing.delete(preparing) }
  }

  recover() {
    const saved=new Map(this.db.all<TranscriptCursor>('SELECT * FROM claude_terminal_sync').map(row=>[row.terminalChatId,row]))
    const ids=new Set([...saved.keys(),...this.db.all<{ chatId: string }>(`SELECT chatId FROM agent_terminal_chats
      WHERE sourceChatId IS NOT NULL AND transcriptChecked=0`).map(row=>row.chatId)])
    for (const id of ids) {
      const scope=this.binding(id)
      const previous = saved.get(id)
      if (!scope || previous && !this.sameBinding(previous)) {
        this.db.run('DELETE FROM claude_terminal_sync WHERE terminalChatId=?',id)
        continue
      }
      const key=scope.chatId+'/'+scope.botId, holds=this.workspace.threadEdits
      if (holds.has(key)) continue
      const hold={chatId:scope.chatId,botId:scope.botId,accountId:scope.accountId,terminalChatId:id}
      holds.set(key,hold)
      const release=()=>{if (holds.get(key)===hold) holds.delete(key)}
      const prepare=async ()=>{
        try {
          const row=previous || await this.initial(scope,true)
          if (row && !this.closed) { this.track(row,release,true); return }
        } finally {
          if (!this.jobs.has(id)) release()
        }
      }
      const preparing=prepare().catch(()=>{})
      this.preparing.add(preparing)
      void preparing.finally(()=>this.preparing.delete(preparing))
    }
  }

  async close() {
    // A surviving checkpoint is completed during the next startup, before the
    // source chat can append another turn. This also covers an interrupted quit.
    this.closed=true
    await Promise.allSettled(this.preparing)
    for (const job of this.jobs.values()) clearInterval(job.timer)
    await Promise.all([...this.jobs.values()].map(job=>job.pending))
  }
}
