// A native writer can touch the live profile before settlement. Store the
// trusted pair outside Bot homes and backups. SQLite holds only a fingerprint.
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { botFiles, profileRevision, saveBotFiles } from './bot-files.mjs'

const invalid = () => new Error('无法核实 Bot 文件恢复副本，请检查应用数据目录中的 bot-profile-recovery。')
const snapshot = (id,revision) => createHash('sha256').update(JSON.stringify([id,revision])).digest('hex')+'.pending'
const recoveryDir = root => join(root,'bot-profile-recovery')
const pendingFile=/^[a-f0-9]{64}\.pending(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/u
const conflictFile=/^(\d{13})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-(?:SOUL|MEMORY)\.md$/u

export function readProfileCheckpoint(root,id,revision) {
  const dir=recoveryDir(root)
  if (!lstatSync(dir).isDirectory()) throw invalid()
  const fd=openSync(join(dir,snapshot(id,revision)),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if (!info.isFile() || info.nlink!==1 || info.size>2*1024*1024) throw invalid()
    const {soul,memory}=JSON.parse(readFileSync(fd,'utf8'))
    if (typeof soul!=='string' || typeof memory!=='string' || profileRevision({soul,memory})!==revision) throw invalid()
    return {soul,memory}
  } finally { closeSync(fd) }
}

export class BotProfileRecovery {
  constructor(profiles) {
    this.db=profiles.db
    this.root=profiles.workspace.root
    this.db.db.exec(`CREATE TABLE IF NOT EXISTS bot_profile_pending(
      botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,revision TEXT NOT NULL)`)
    this.pending=new Map(this.db.all('SELECT * FROM bot_profile_pending').map(row=>[row.botId,row.revision]))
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
  checkpoint(id,{soul,memory}) {
    const revision=profileRevision({soul,memory}), previous=this.pending.get(id)
    if (previous===revision) return
    const path=join(this.directory(),snapshot(id,revision)), tmp=path+'.'+randomUUID()
    // Never replace the previous file until SQLite points to the durable one.
    try {
      writeFileSync(tmp,JSON.stringify({soul,memory}),{flag:'wx',mode:0o600,flush:true})
      renameSync(tmp,path)
      this.db.run('INSERT OR REPLACE INTO bot_profile_pending(botId,revision) VALUES(?,?)',id,revision)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* Startup removes orphaned snapshots. */ }
      throw error
    }
    this.pending.set(id,revision)
    if (previous) this.discard(id,previous)
  }
  discard(id,revision) {
    try { unlinkSync(join(this.directory(),snapshot(id,revision))) }
    catch (error) { if (error.code!=='ENOENT') throw error }
  }
  settled(id) {
    const revision=this.pending.get(id)
    if (!revision) return
    this.db.run('DELETE FROM bot_profile_pending WHERE botId=?',id)
    this.pending.delete(id)
    this.discard(id,revision)
  }
  // Rejected differences may belong to a human editor. Keep them separate
  // from recall, history and the automatic memory extractor.
  preserve(name,content) {
    const file=Date.now()+'-'+randomUUID()+'-'+name
    writeFileSync(join(this.directory(),file),content,{flag:'wx',mode:0o600,flush:true})
    return file
  }
  recover(id,home) {
    const revision=this.pending.get(id)
    if (!revision) return
    const current=botFiles(home)
    if (current.revision!==revision) {
      const saved=readProfileCheckpoint(this.root,id,revision)
      if (current.soul!==saved.soul) this.preserve('SOUL.md',current.soul)
      if (current.memory!==saved.memory) this.preserve('MEMORY.md',current.memory)
      saveBotFiles(home,{revision:current.revision,...saved})
    }
    this.settled(id)
  }
}
