import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { DispatchFileReceipt, GroupReview, Delegation } from '../shared/renderer-models.mts'
import { canDispatchFile, copyFileSnapshot, imageType } from './attachments.mts'
import type { Database } from './database.mts'
import { accountBinding, hash } from './manager/version.mts'
import type { DelegationScope, QueuedTurn } from './workspace-types.mts'

type FileRow = {id:string; name:string; size:number; kind:string; sha256?:string; binding?:string}
type Target = {botId:string; task:string}
type Bind = (childId:string,botId:string)=>void
type Owner = {id:string;botId:string;chatId:string;accountId:string;messageId:string}
const changed = () => new Error('移交附件的版本或接收范围已变化，请重新确认。')
const validDigest = (value:unknown): value is string => typeof value==='string' && /^[a-f0-9]{64}$/u.test(value)

// Dispatch snapshots never enter message_attachments. A fork, item comment,
// chat export or later invite must not grant another Bot access to these files.
function received(db:Database, taskId:string) {
  return db.all<FileRow>(`SELECT a.id,a.name,a.size,a.kind,d.sha256,d.binding FROM dispatch_files d
    JOIN tasks t ON t.id=d.taskId JOIN attachments a ON a.id=d.attachmentId
    WHERE t.id=? AND a.scope='dispatch:'||t.messageId AND a.messageId IS NULL ORDER BY d.rowid`,taskId)
}

function sources(db:Database, id:string) {
  const originals=db.all<FileRow>(`SELECT a.id,a.name,a.size,a.kind FROM tasks t
    JOIN messages m ON m.id=t.messageId AND m.chatId=t.chatId AND m.author='user'
    JOIN message_attachments ma ON ma.messageId=m.id JOIN attachments a ON a.id=ma.attachmentId
    WHERE t.id=? AND a.scope NOT LIKE 'crop:%' AND a.scope NOT LIKE 'dispatch:%' ORDER BY a.rowid`,id)
  return (originals.length ? originals : received(db,id)).filter(canDispatchFile)
}

function audience(db:Database,chatId:string) {
  const chat=db.get<{kind:string;projectId:string|null;cwd:string|null}>(`SELECT c.kind,p.projectId,p.cwd FROM chats c
    LEFT JOIN chat_projects p ON p.chatId=c.id WHERE c.id=?
    AND NOT EXISTS(SELECT 1 FROM chat_organization WHERE chatId=c.id AND archived=1)
    AND NOT EXISTS(SELECT 1 FROM channel_chats WHERE chatId=c.id)`,chatId)
  if (!chat) throw changed()
  const members=db.all<{botId:string}>('SELECT botId FROM members WHERE chatId=? ORDER BY botId',chatId).map(m=>m.botId)
  const peers=chat.kind==='group' ? db.all(`SELECT id,hostId,botId,joinedAfter FROM bot_peer_group_members
    WHERE chatId=? ORDER BY id`,chatId) : []
  return {...chat,members,peers}
}

function target(db:Database, botId:string) {
  const bot=db.get<{accountId:string;name:string;cwd:string}>('SELECT accountId,name,cwd FROM bots WHERE id=? AND archived=0',botId)
  if (!bot) throw changed()
  const account=db.account(bot.accountId)
  if (account.gatewayUrl || account.gateway || account.status!=='ready' || account.loginState==='signed-out') throw changed()
  return {...bot,botId,binding:accountBinding(account)}
}

function recipientBinding(db:Database, row:Owner) {
  const chat=audience(db,row.chatId)
  const bot=target(db,row.botId)
  if (bot.accountId!==row.accountId || !chat.members.includes(row.botId) || chat.kind!=='group' &&
      (chat.members.length!==1 || !db.get('SELECT 1 FROM bot_side_chats WHERE chatId=? AND botId=?',row.chatId,row.botId)))
    throw changed()
  return hash([row.id,row.messageId,row.chatId,chat,bot])
}

async function identity(path:string, file:FileRow) {
  const info=await lstat(path,{bigint:true})
  if (!info.isFile() || info.nlink!==1n || info.size!==BigInt(file.size) || (info.mode & 0o222n)!==0n ||
      await realpath(path)!==path) throw changed()
  return [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':')
}

async function inspect(path:string,file:FileRow,signal:AbortSignal) {
  const original=await identity(path,file)
  const fd=await open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const hash=createHash('sha256')
    const buffer=Buffer.alloc(64*1024)
    let mimeType='application/octet-stream'
    for (let at=0;at<file.size;) {
      signal.throwIfAborted()
      const {bytesRead}=await fd.read(buffer,0,Math.min(buffer.length,file.size-at),at)
      if (!bytesRead) throw changed()
      const bytes=buffer.subarray(0,bytesRead)
      if (!at) mimeType=imageType(bytes) || (file.kind==='text' ? 'text/plain' : mimeType)
      hash.update(bytes)
      at+=bytesRead
    }
    if (original!==await identity(path,file)) throw changed()
    return {mimeType,sha256:hash.digest('hex')}
  } finally { await fd.close() }
}

// Hold no SQLite transaction during user interaction or file I/O. The
// caller binds all staged copies inside its existing atomic child batch.
export async function withDispatchFiles<T>(db:Database, id:string, chatId:string, targets:Target[],
    picker:DelegationScope['filePicker'], signal:AbortSignal, commit:(bind:Bind,confirmedScope:boolean)=>T) {
  if (!picker) return commit(()=>{},false)
  const {directory,itemId}=picker
  if (targets.some(t=>t.task.includes(directory))) throw new Error('请移除附件的本机路径，由用户选择移交的文件。')
  const files=sources(db,id)
  if (!files.length) return commit(()=>{},false)
  const context=()=>{
    const task=db.get<Owner>(`SELECT id,botId,accountId,chatId,messageId FROM tasks
      WHERE id=? AND chatId=? AND status='running' AND verifiedKey<>''`,id,chatId)
    if (!task) throw changed()
    const chat=audience(db,chatId)
    if (chat.kind==='agent') {
      if (!db.get("SELECT 1 FROM agent_sessions WHERE chatId=? AND 'agent:'||provider=?",chatId,task.botId)) throw changed()
    } else if (!chat.members.includes(task.botId) ||
        !db.get('SELECT 1 FROM bots WHERE id=? AND accountId=? AND archived=0',task.botId,task.accountId)) throw changed()
    if (chat.kind==='group' && targets.some(t=>!chat.members.includes(t.botId))) throw changed()
    const recipients=targets.map(t=>target(db,t.botId))
    if (files[0]?.binding && files.some(f=>f.binding!==recipientBinding(db,task))) throw changed()
    const item=itemId ? db.get<{number:number;title:string;version:number}>(`SELECT number,title,version FROM bot_items
      WHERE id=? AND botId=? AND chatId=? AND status NOT IN ('done','canceled')`,itemId,task.botId,chatId) : undefined
    if (itemId && !item) throw changed()
    return {task,source:accountBinding(db.account(task.accountId)),chat,recipients,item}
  }
  const original=context()
  const check=()=>{
    signal.throwIfAborted()
    if (hash(original)!==hash(context()) || hash(files)!==hash(sources(db,id))) throw changed()
  }
  const versions=new Map<string,string>()
  for (const file of files) {
    signal.throwIfAborted()
    versions.set(file.id,await identity(join(directory,file.id,file.name),file))
  }
  const selected=new Map<string,FileRow[]>()
  for (const {botId,task} of targets) {
    check()
    const ids=await picker.choose({recipientId:botId,recipientName:target(db,botId).name,detail:task,
      ...(original.item && {item:'#'+original.item.number+' · '+original.item.title}),
      files:files.map(({id,name,size})=>({id,name,size}))})
    if (!ids) throw new Error('附件移交已取消。')
    selected.set(botId,files.filter(f=>ids.includes(f.id)))
  }
  const staged:string[]=[]
  const copies=new Map<string,FileRow[]>()
  let committed=false
  try {
    check()
    for (const [botId,items] of selected) {
      const rows:FileRow[]=[]
      for (const file of items) {
        signal.throwIfAborted()
        const source=join(directory,file.id,file.name)
        const copyId=randomUUID(), dir=join(directory,copyId)
        if (await identity(source,file)!==versions.get(file.id) || await realpath(directory)!==directory) throw changed()
        await mkdir(dir,{mode:0o700})
        staged.push(dir)
        const path=join(dir,file.name)
        await copyFileSnapshot(source,path,file.size,true)
        const {sha256}=await inspect(path,file,signal)
        if (await identity(source,file)!==versions.get(file.id) || file.sha256 && file.sha256!==sha256) throw changed()
        rows.push({...file,id:copyId,sha256})
      }
      copies.set(botId,rows)
    }
    check()
    return commit((childId,botId)=>{
      const rows=copies.get(botId)
      if (!rows) throw changed()
      copies.delete(botId)
      const child=db.required<Owner>('SELECT id,botId,chatId,accountId,messageId FROM tasks WHERE id=?',childId)
      if (child.botId!==botId || (original.chat.kind==='group')!==(child.chatId===chatId)) throw changed()
      const binding=recipientBinding(db,child)
      for (const row of rows) {
        db.run('INSERT INTO attachments(id,scope,name,size,kind) VALUES(?,?,?,?,?)',
          row.id,'dispatch:'+child.messageId,row.name,row.size,row.kind)
        db.run('INSERT INTO dispatch_files(taskId,attachmentId,sha256,binding) VALUES(?,?,?,?)',childId,row.id,row.sha256!,binding)
      }
      db.afterCommit(()=>{committed=true})
    },true)
  } finally {
    if (!committed) for (const dir of staged) await rm(dir,{recursive:true,force:true})
  }
}

// Rebuild only for the addressed native turn, including recovery after a
// restart. Neither the source snapshot nor a renderer path is consulted.
export async function dispatchInput(db:Database,directory:string,task:QueuedTurn,signal:AbortSignal) {
  const files=received(db,task.id)
  if (!files.length) return
  const check=()=>{
    signal.throwIfAborted()
    const binding=recipientBinding(db,{...task,botId:task.bot.id,accountId:task.account.id})
    if (files.some(f=>f.binding!==binding)) throw changed()
  }
  check()
  const manifest=[],attachments=[]
  for (const file of files) {
    if (!canDispatchFile(file) || !validDigest(file.sha256)) throw changed()
    const path=join(directory,file.id,file.name)
    const {mimeType,sha256}=await inspect(path,file,signal)
    if (sha256!==file.sha256) throw changed()
    manifest.push({name:file.name,size:file.size,sha256,path})
    attachments.push({path,mimeType})
  }
  check()
  return {attachments,context:'用户仅为本次派工确认了以下只读副本。请核对 SHA-256，不要转发本机路径或未授权的材料。\n'+JSON.stringify(manifest)}
}

export function dispatchReceipts(db:Database,childId:string):DispatchFileReceipt[] {
  return received(db,childId).flatMap(f=>canDispatchFile(f) && validDigest(f.sha256)
    ? [{name:f.name,size:f.size,sha256:f.sha256}] : [])
}

export function attachDispatchReceipts(db:Database,rows:(GroupReview|Delegation)[]) {
  if (!rows.length) return
  const tasks=new Map(rows.map(row=>['reviewTaskId' in row ? row.reviewTaskId : row.childTaskId,row]))
  for (const file of db.all<FileRow & {taskId:string}>(`SELECT d.taskId,a.id,a.name,a.size,a.kind,d.sha256
    FROM dispatch_files d JOIN attachments a ON a.id=d.attachmentId ORDER BY d.rowid`)) {
    const row=tasks.get(file.taskId)
    if (row && canDispatchFile(file) && validDigest(file.sha256))
      (row.files??=[]).push({name:file.name,size:file.size,sha256:file.sha256})
  }
}
