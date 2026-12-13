import type { ExtractionResult, MemoryContext, MemoryCopies, OrganizedMemory } from './bot-memory-types.mts'
import { isUtf8 } from 'node:buffer'
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync,
  writeFileSync, type Stats,
} from 'node:fs'
import { join } from 'node:path'
import { memoryKey, safeMemoryText } from './bot-auto-memory.mts'
import { redact } from './native.mts'

export const topicName = /^[a-z0-9][a-z0-9-]{0,39}$/
export const datePrefix = /^[-*] +(?:\[自动记忆\] )?(?:\[(\d{4}-\d{2}-\d{2})\]|(\d{4}-\d{2}-\d{2}))\s+/u
// Strip only the stamps the host writes. Their dates resemble telephone
// numbers, and a strike-through must not change a forgotten fact's identity.
const stamp = / · (kept out|merged|retired \((?:stale|done|wrong|not-a-lesson)\)|replaced) \d{4}-\d{2}-\d{2}$/u
function archiveFact(line: string) {
  const match=stamp.exec(line)
  if (!match) return line
  const raw=line.slice(0,match.index)
  return match[1]==='replaced' ? raw.replace(/~~(.+)~~$/u,'$1') : raw
}

export function memoryDate(now: number) {
  const local=new Date(now)
  return new Date(now-local.getTimezoneOffset()*60000).toISOString().slice(0,10)
}

export function tidyCopies(review: OrganizedMemory | undefined, extraction: ExtractionResult | undefined, now: number) {
  const copies={...review?.copies}
  const retired=new Map(review?.retired.map(item=>[item.line,item.reason]))
  const merged=new Set(review?.mergedFacts.flatMap(item=>item.archived))
  const today=memoryDate(now)
  const rows=[...(copies.archive || []),...(extraction?.replaced || []).map(change=>change.originalLine ?? '- [自动记忆] '+change.before)]
  if (rows.length) copies.archive=rows.map(line=>{
    if (merged.has(line)) return line.trimEnd()+' · merged '+today
    if (retired.has(line)) return line.trimEnd()+' · retired ('+retired.get(line)+') '+today
    const prefix=datePrefix.exec(line)?.[0] || /^[-*] +(?:\[自动记忆\] )?/u.exec(line)?.[0] || ''
    return prefix+'~~'+line.slice(prefix.length).trimEnd()+'~~ · replaced '+today
  })
  return copies
}
const limit = 128 * 1024
const changed = () => new Error('记忆归档文件已更改或无法安全读写，已保留 MEMORY.md。')
const statAt = (path: string)=>lstatSync(path,{throwIfNoEntry:false})
const same = (a: Stats, b?: Stats)=>a && b && a.dev===b.dev && a.ino===b.ino
const stable = (a: Stats, b?: Stats)=>b && same(a,b) && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs
const regular = (info: Stats)=>info?.isFile() && info.nlink===1 && info.size<=limit
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK

// The array indexes match the original file. Exclude examples and private-key
// blocks even when they contain strings that look like ordinary dated notes.
export function memoryLines(text: string) {
  let fence='', opener=-1, secret=false
  const lines=text.split(/\r?\n/u).map((line,index)=>{
    const marker=/^\s*(`{3,}(?![^`]*`)|~{3,})/u.exec(line)?.[1]
    if (!fence && marker) {
      fence=marker
      opener=index
    } else if (fence && marker && marker[0]===fence[0] && marker.length>=fence.length && line.trim()===marker) {
      fence=''
      opener=-1
      return null
    }
    if (fence) return null
    if (/-----BEGIN [\w ]*PRIVATE KEY-----/iu.test(line)) secret=true
    if (!secret) return line
    if (/-----END [\w ]*PRIVATE KEY-----/iu.test(line)) secret=false
    return null
  })
  return {lines,opener,secret}
}

// Remember both directory identities for the whole batch. O_NOFOLLOW on the file
// alone cannot detect a replaced parent directory.
function folder(home: string) {
  const dir=join(home,'memory'), owner=statAt(home)
  if (!owner?.isDirectory()) throw changed()
  const root=statAt(dir)
  if (!root?.isDirectory()) throw changed()
  return {dir,check(){
    if (!same(owner,statAt(home)) || !same(root,statAt(dir))) throw changed()
  }}
}

function readCopy(root: ReturnType<typeof folder>, path: string): { text: string, before?: Stats } {
  root.check()
  const before=statAt(path)
  if (!before) return {text:''}
  if (!regular(before)) throw changed()
  const fd=openSync(path,flags | constants.O_RDONLY)
  try {
    if (!stable(before,fstatSync(fd))) throw changed()
    const data=Buffer.alloc(before.size)
    const count=readSync(fd,data,0,data.length,0)
    root.check()
    if (count!==before.size || !stable(before,statAt(path)) || !isUtf8(data) || data.includes(0)) throw changed()
    return {text:data.toString('utf8'),before}
  } finally { closeSync(fd) }
}

// Complete lines are checked before clipping. The active index wins over an
// older copy retained in archive.md or a topic after Undo.
export function readStoredMemory(home: string, active: Set<string>) {
  const context: MemoryContext={topics:[],archive:''}
  let root, names
  try {
    root=folder(home)
    names=readdirSync(root.dir,{withFileTypes:true})
      .filter(file=>file.isFile() && file.name.endsWith('.md') && topicName.test(file.name.slice(0,-3)))
      .map(file=>file.name).filter(name=>name!=='archive.md').sort().slice(0,100)
  } catch { return context }
  let remaining=12000
  for (const name of ['archive.md',...names]) {
    if (!remaining) break
    try {
      const {text}=readCopy(root,join(root.dir,name))
      const notes=memoryLines(redact(text)).lines.map(line=>line && name==='archive.md'?archiveFact(line):line)
        .filter(line=>line && safeMemoryText(line.replace(datePrefix,'')) && !active.has(memoryKey(line))).join('\n').trim()
      if (name==='archive.md') context.archive=notes.slice(-6000)
      else if (notes) {
        const excerpt=notes.slice(0,Math.min(3000,remaining))
        context.topics.push({name,text:excerpt})
        remaining-=excerpt.length
      }
    } catch { /* Optional notes must never prevent a review. */ }
  }
  return context
}

function planCopy(root: ReturnType<typeof folder>, topic: string, lines: string[]) {
  if (!topicName.test(topic) || !Array.isArray(lines) ||
      lines.some(line=>typeof line!=='string' || !line.trim() || /[\r\n\0]/u.test(line) ||
        !safeMemoryText((topic==='archive'?archiveFact(line):line).replace(datePrefix,''))))
    throw new Error('记忆归档路径或内容无效。')
  const path=join(root.dir,topic+'.md')
  const {text,before}=readCopy(root,path)
  const parsed=memoryLines(text)
  if (parsed.opener>=0 || parsed.secret) throw changed()
  const seen=new Set(parsed.lines.filter((line): line is string=>!!line).map(line=>line.trim()))
  const fresh=[]
  for (const line of lines) {
    if (seen.has(line.trim())) continue
    seen.add(line.trim())
    fresh.push(line)
  }
  const newline=text.includes('\r\n') ? '\r\n' : '\n'
  const lead=text ? text.endsWith('\n') ? '' : newline : '# '+(topic==='archive'?'Archive':topic)+newline
  const addition=fresh.length ? lead+fresh.join(newline)+newline : ''
  const size=(before?.size || 0)+Buffer.byteLength(addition)
  if (size>limit) throw new Error('记忆归档文件超过 128 KB。')
  return {path,before,addition,size}
}

// Validate the whole batch before the first write. If interrupted, retry only
// appends missing lines. Never replace custom topic content or follow a link.
export function appendMemoryCopies(home: string, copies: MemoryCopies) {
  const root=folder(home)
  const plans=Object.entries(copies).map(([topic,lines])=>planCopy(root,topic,lines))
  for (const {path,before,addition,size} of plans) {
    root.check()
    if (before && !stable(before,statAt(path))) throw changed()
    if (!addition) continue
    const create=before ? 0 : constants.O_CREAT | constants.O_EXCL
    const fd=openSync(path,flags | constants.O_APPEND | constants.O_WRONLY | create,0o600)
    try {
      const opened=fstatSync(fd)
      root.check()
      if (!regular(opened) || !stable(opened,statAt(path)) || (before && !stable(before,opened))) throw changed()
      writeFileSync(fd,addition)
      fsyncSync(fd)
      const after=fstatSync(fd)
      root.check()
      if (!regular(after) || after.size!==size || !stable(after,statAt(path))) throw changed()
    } finally { closeSync(fd) }
  }
}
