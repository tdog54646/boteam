import type { Database } from './database.mts'
import type { BotPicture, PictureEdit } from './bot-types.mts'
import {crc32} from 'node:zlib'
import {createHash} from 'node:crypto'
import {lstatSync,openSync,closeSync,readFileSync,constants} from 'node:fs'
import {join} from 'node:path'
import { replacePrivateFile } from './private-files.mts'
import {allMascots,botAvatarBytes,botMascot,mascotLook,selectableMascots} from '../shared/bot-avatar.mts'

function pngBytes(value: unknown) {
  if (typeof value !== 'string' || !value.length || value.length > 4*Math.ceil(botAvatarBytes/3) ||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(value)) throw new Error('头像必须是 2 MB 以内的 PNG 图片。')
  const bytes = Buffer.from(value,'base64')
  if (bytes.length < 45 || bytes.length > botAvatarBytes || bytes.toString('base64') !== value ||
      bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('ascii',12,16) !== 'IHDR' || bytes.readUInt32BE(16) !== bytes.readUInt32BE(20) ||
      bytes.readUInt32BE(16) < 512 || bytes.readUInt32BE(16) > 2000)
    throw new Error('请选择边长 512 至 2000 像素的正方形 PNG 头像。')
  if (bytes.subarray(-8,-4).toString('ascii') !== 'IEND') throw new Error('PNG 头像不完整。')
  return bytes
}

// Strip ancillary PNG metadata before a picture leaves its original profile.
export function sharePicturePng(base64: string) {
  const bytes=pngBytes(base64)
  const keep=[bytes.subarray(0,8)]
  let end=false, data=false
  for(let pos=8;pos<bytes.length;){
    if(pos+12>bytes.length) throw new Error('PNG 头像不完整。')
    const size=bytes.readUInt32BE(pos), next=pos+12+size
    if(next>bytes.length) throw new Error('PNG 头像不完整。')
    const kind=bytes.toString('ascii',pos+4,pos+8)
    if(crc32(bytes.subarray(pos+4,next-4))!==bytes.readUInt32BE(next-4)) throw new Error('PNG 头像校验失败。')
    if(['IHDR','PLTE','IDAT','IEND','tRNS'].includes(kind)) keep.push(bytes.subarray(pos,next))
    if(kind==='IDAT') data=true
    if(kind==='IEND') {end=size===0 && next===bytes.length;break}
    pos=next
  }
  if(!data || !end) throw new Error('PNG 头像不完整。')
  return Buffer.concat(keep).toString('base64')
}

// Archive JSON carries an image as canonical base64. Bind the verified PNG bytes to the
// exact avatar revision the renderer will request after restoration.
export function restoredBotPicture({avatar,revision,png,color,outfit}: BotPicture & { png: string | null }) {
  mascotLook(color,outfit)
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('备份中的头像版本无效。')
  if (png === null && allMascots.some(name => avatar === 'mascot:'+name)) return null
  const bytes = pngBytes(png)
  if (avatar !== 'upload:'+createHash('sha256').update(bytes).digest('hex')) throw new Error('备份中的头像校验失败。')
  return bytes
}

export class BotPictures {
  readonly db: Database
  readonly materialized: Map<string, { avatar: string, path: string, mtimeMs: number, size: number }>
  readonly writing: Set<string>

  constructor(db: Database) {
    this.db = db
    this.materialized = new Map()
    this.writing = new Set()
    db.db.exec(`CREATE TABLE IF NOT EXISTS bot_pictures(
      botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, avatar TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, png BLOB)`)
    if (!db.all('PRAGMA table_info(bot_pictures)').some(column => column.name === 'revision'))
      db.db.exec('ALTER TABLE bot_pictures ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
    const columns = db.all('PRAGMA table_info(bot_pictures)').map(column => column.name)
    for (const column of ['color','outfit']) if (!columns.includes(column))
      db.db.exec('ALTER TABLE bot_pictures ADD COLUMN '+column+' TEXT')
  }

  read(botId: string, avatar: string) {
    const row = this.db.get<{ png: Uint8Array | null }>('SELECT png FROM bot_pictures WHERE botId=? AND avatar=?',botId,avatar)
    if (!row?.png) throw new Error('头像已更改，请重新打开。')
    return 'data:image/png;base64,'+Buffer.from(row.png).toString('base64')
  }

  ensureFile(botId: string, avatar: string | null, home: string) {
    if (!avatar?.startsWith('upload:')) return
    const path = join(home,'avatar.png')
    const stat = lstatSync(path,{throwIfNoEntry:false})
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('头像文件路径无效。')
    const last = this.materialized.get(botId)
    if (last?.avatar === avatar && last.path === path && stat && last.mtimeMs === stat.mtimeMs && last.size === stat.size) return
    if (stat && !this.writing.has(botId)) {
      if (stat.size > botAvatarBytes) throw new Error('头像文件已被修改，请检查 Bot 目录。')
      const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      let hash
      try {hash = createHash('sha256').update(readFileSync(fd)).digest('hex')} finally {closeSync(fd)}
      if (avatar !== 'upload:'+hash) throw new Error('头像文件已被修改，请检查 Bot 目录。')
      this.materialized.set(botId,{avatar,path,mtimeMs:stat.mtimeMs,size:stat.size})
      return
    }
    const row = this.db.get<{ png: Uint8Array | null }>('SELECT png FROM bot_pictures WHERE botId=? AND avatar=?',botId,avatar)
    if (!row?.png) throw new Error('找不到此 Bot 的头像。')
    replacePrivateFile(path, row.png)
  }

  set({id,avatar,png,expected,revision,color,outfit}: PictureEdit, syncHome: () => string) {
    const row = this.db.get<BotPicture>('SELECT avatar,revision,color,outfit FROM bot_pictures WHERE botId=?',id)
    const before = row?.avatar ?? 'mascot:'+botMascot(id)
    if (before !== expected || (revision !== undefined && revision !== (row?.revision ?? 0))) throw new Error('头像已在其他窗口更新，请查看最新头像。')
    if ((avatar !== undefined) === (png !== undefined)) throw new Error('请选择一个头像。')
    const bytes = png === undefined ? null : pngBytes(png)
    const value = bytes ? 'upload:'+createHash('sha256').update(bytes).digest('hex') : avatar
    if (!value || (!bytes && !selectableMascots.some(name => 'mascot:'+name === value))) throw new Error('无法使用此默认头像。')
    const look = mascotLook(color===undefined ? row?.color : color,outfit===undefined ? row?.outfit : outfit)
    const path = join(syncHome(),'avatar.png')
    const stat = lstatSync(path,{throwIfNoEntry:false})
    if (bytes && stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > botAvatarBytes))
      throw new Error('头像文件路径无效。')
    this.writing.add(id)
    try {
      const write = () => {
        this.db.run(`INSERT INTO bot_pictures(botId,avatar,png,color,outfit) VALUES(?,?,?,?,?)
          ON CONFLICT(botId) DO UPDATE SET avatar=excluded.avatar,png=excluded.png,color=excluded.color,
          outfit=excluded.outfit,revision=bot_pictures.revision+1`,id,value,bytes,look.color ?? null,look.outfit ?? null)
        syncHome()
      }
      if (this.db.db.isTransaction) write()
      else this.db.transaction(write)
    } catch (error) {
      // Repair the file projection if the SQLite commit or manifest write failed.
      this.materialized.delete(id)
      try { syncHome() } catch {}
      throw error
    } finally { this.writing.delete(id) }
    return value
  }
}
