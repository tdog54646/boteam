import type { WorkspaceResources } from './workspace-resources.mts'
import type { BotProfileText } from './bot-types.mts'
import type { Database } from './database.mts'
import { errorCode } from './errors.mts'

// A native writer can touch the live profile before settlement. Store the
// trusted pair outside Bot homes and backups. SQLite holds only a fingerprint.
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { replacePrivateFile } from './private-files.mts'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, unlinkSync, writeFileSync, type Stats,
} from 'node:fs'
import { botFiles, profileByteLimit, profileNames, profileRevision, saveBotFiles } from './bot-files.mts'

type RecoveryOwner = Pick<WorkspaceResources,'db'> & {workspace:Pick<WorkspaceResources,'root'>}

const invalid = () => new Error('无法核实 Bot 文件恢复副本，请检查应用数据目录中的 bot-profile-recovery。')
const snapshot = (id: string, revision: string) => createHash('sha256').update(JSON.stringify([id,revision])).digest('hex')+'.pending'
const recoveryDir = (root: string) => join(root,'bot-profile-recovery')
const pendingFile=/^[a-f0-9]{64}\.pending(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/u
const conflictFile=/^(\d{13})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-(?:SOUL|MEMORY)\.md$/u

export function readProfileCheckpoint(root: string, id: string, revision: string): BotProfileText {
  const dir=recoveryDir(root)
  if (!lstatSync(dir).isDirectory()) throw invalid()
  const fd=openSync(join(dir,snapshot(id,revision)),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if (!info.isFile() || info.nlink!==1 || info.size>2*1024*1024) throw invalid()
    const {soul,memory}=JSON.parse(readFileSync(fd,'utf8'))
    if ([soul,memory].some(value=>typeof value!=='string' || Buffer.byteLength(value)>profileByteLimit) ||
        profileRevision({soul,memory})!==revision) throw invalid()
    return {soul,memory}
  } finally { closeSync(fd) }
}

// The normal profile reader deliberately cannot open an oversized document.
// Keep a complete, private copy before replacing it, even across volumes.
function restoreOversized(path: string, info: Stats, copy: string, content: string) {
  const same=(stat: Stats)=>stat.isFile() && stat.nlink===1 && stat.dev===info.dev && stat.ino===info.ino &&
    stat.size===info.size && stat.ctimeMs===info.ctimeMs && stat.mtimeMs===info.mtimeMs
  const input=openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!same(fstatSync(input))) throw invalid()
    const output=openSync(copy,'wx',0o600)
    try {
      const buffer=Buffer.allocUnsafe(128*1024)
      for (let left=info.size;left>0;) {
        const n=readSync(input,buffer,0,Math.min(left,buffer.length),null)
        if (!n) throw invalid()
        writeFileSync(output,buffer.subarray(0,n))
        left-=n
      }
      fsyncSync(output)
      const saved=fstatSync(output), onDisk=lstatSync(copy)
      if (!same(fstatSync(input)) || !saved.isFile() || saved.nlink!==1 || saved.size!==info.size ||
          saved.dev!==onDisk.dev || saved.ino!==onDisk.ino) throw invalid()
    } catch (error) {
      try { unlinkSync(copy) } catch (cleanupError) { if (error instanceof Error) error.cause = cleanupError }
      throw error
    } finally { closeSync(output) }
  } finally { closeSync(input) }
  replacePrivateFile(path, content, { flush: true, verify() {
    if (!same(lstatSync(path))) throw invalid()
  } })
}

function unlinkIfPresent(path: string) {
  try { unlinkSync(path) }
  catch (error) { if (errorCode(error)!=='ENOENT') throw error }
}

export class BotProfileRecovery {
  readonly db: Database
  readonly root: string
  readonly pending: Map<string, string>

  constructor(profiles: RecoveryOwner) {
    this.db=profiles.db
    this.root=profiles.workspace.root
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_profile_pending(
      botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,revision TEXT NOT NULL)`)
    this.pending=new Map(this.db.all<{ botId: string, revision: string }>('SELECT * FROM bot_profile_pending').map(row=>[row.botId,row.revision]))
    try { this.prune() } catch { /* Retry on the next launch if storage is unavailable. */ }
  }
  directory() {
    const dir=recoveryDir(this.root)
    const info=lstatSync(dir,{throwIfNoEntry:false})
    if (!info) mkdirSync(dir,{mode:0o700})
    else if (!info.isDirectory()) throw invalid()
    return dir
  }
  prune() {
    const dir=recoveryDir(this.root)
    if (!lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()) return
    const live=new Set(Array.from(this.pending,([id,revision])=>snapshot(id,revision)))
    const cutoff=Date.now()-7*86_400_000
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      if (!entry.isFile() || live.has(entry.name)) continue
      const conflict=conflictFile.exec(entry.name)
      if (pendingFile.test(entry.name) || (conflict && Number(conflict[1])<cutoff))
        unlinkSync(join(dir,entry.name))
    }
  }
  checkpoint(id: string, {soul,memory}: BotProfileText) {
    const revision=profileRevision({soul,memory}), previous=this.pending.get(id)
    if (previous===revision) return
    const path=join(this.directory(),snapshot(id,revision))
    // Never replace the previous file until SQLite points to the durable one.
    replacePrivateFile(path, JSON.stringify({soul,memory}), {flush:true})
    this.db.run('INSERT OR REPLACE INTO bot_profile_pending(botId,revision) VALUES(?,?)',id,revision)
    this.pending.set(id,revision)
    if (previous) this.discard(id,previous)
  }
  discard(id: string, revision: string) {
    unlinkIfPresent(join(this.directory(),snapshot(id,revision)))
  }
  settled(id: string) {
    const revision=this.pending.get(id)
    if (!revision) return
    this.db.run('DELETE FROM bot_profile_pending WHERE botId=?',id)
    this.pending.delete(id)
    this.discard(id,revision)
  }
  // Rejected differences may belong to a human editor. Keep them separate
  // from recall, history and the automatic memory extractor.
  preserve(name: string, content: string) {
    const file=Date.now()+'-'+randomUUID()+'-'+name
    writeFileSync(join(this.directory(),file),content,{flag:'wx',mode:0o600,flush:true})
    return file
  }
  recover(id: string, home: string) {
    const revision=this.pending.get(id)
    if (!revision) return
    const oversized=[]
    for (const [key,name] of Object.entries(profileNames) as [keyof BotProfileText, string][]) {
      const path=join(home,name), info=lstatSync(path)
      if (!info.isFile() || info.nlink!==1) throw invalid()
      if (info.size>profileByteLimit) oversized.push({key,name,path,info})
    }
    const checkpoint=oversized.length ? readProfileCheckpoint(this.root,id,revision) : null
    for (const {key,name,path,info} of oversized) {
      try {
        const copy=join(this.directory(),Date.now()+'-'+randomUUID()+'-'+name)
        restoreOversized(path,info,copy,checkpoint![key])
      } catch (cause) {
        throw new Error('无法安全恢复 '+name+'。请检查可用空间、Bot 文件和 bot-profile-recovery 目录的写入权限后重试。',{cause})
      }
    }
    const current=botFiles(home)
    if (current.revision!==revision) {
      const saved=checkpoint ?? readProfileCheckpoint(this.root,id,revision)
      if (current.soul!==saved.soul) this.preserve('SOUL.md',current.soul)
      if (current.memory!==saved.memory) this.preserve('MEMORY.md',current.memory)
      saveBotFiles(home,{revision:current.revision,...saved})
    }
    this.settled(id)
  }
}
