import type { BotFiles, MemoryFact, MemoryFactEdit } from './bot-types.mts'

// Owner-side view of MEMORY.md. Keep physical line numbers so duplicate facts
// and prose remain individually editable, without normalizing the rest of the file.
import { memoryLines } from './bot-memory-archive.mts'
import { maskMemory, safeMemoryText, memoryFactDate as dated } from './bot-auto-memory.mts'

const ignored=/^(?:#{1,6}(?:\s|$)|\||<!--|[\s*_=:-]+$|\x60{3,}(?![^\x60]*\x60)|~{3,})/u
const seed='One line per fact, newest first. Longer notes go in memory/<topic>.md.'
const marker=/^\s*(?:[-*]\s+)?/u
const auto=/^\[自动记忆\]\s*/u
const sourceMark=' · from: '
const stale=()=>new Error('记忆已在其他位置更新，请重新读取后保存。')
const invalid=()=>new Error('请输入有效的记忆内容。')

export function memoryFact(raw: string | null | undefined, line: number): MemoryFact | undefined {
  const plain=raw?.trim()
  if (!raw || !plain || plain===seed || ignored.test(plain)) return
  const body=raw.slice(marker.exec(raw)![0].length).trimEnd()
  const automatic=auto.test(body)
  const contents=body.replace(auto,'')
  const date=dated.exec(contents)
  const words=contents.slice(date?.[0].length || 0).trim()
  const split=words.lastIndexOf(sourceMark)
  const text=split>0 ? words.slice(0,split).trimEnd() : words
  if (!text) return
  return {line,text,date:date?.[1] || date?.[2] || null,
    source:split>0 ? words.slice(split+sourceMark.length).trim() || null : null,automatic}
}

export function memoryFacts({memory,revision}: Pick<BotFiles, 'memory' | 'revision'>) {
  const trimmed=memory.trimEnd()
  const lines=memoryLines(memory).lines
  const facts=lines.map(memoryFact).filter(fact=>fact!==undefined)
  // A masked history snapshot cannot restore the original value. Tell the
  // owner before a destructive action, without copying the value to history.
  const safe=maskMemory(memory).split(/\r?\n/u)
  for (const entry of facts) if (safe[entry.line]!==lines[entry.line]) entry.protected=true
  return {revision,lineCount:trimmed ? trimmed.split(/\r?\n/u).length : 0,facts}
}

export function ownerFactText(value: unknown) {
  if (typeof value!=='string' || value.length>1000 || value.includes('\0')) throw invalid()
  const text=value.replace(/\s+/gu,' ').trim().replace(/ ?· ?(?=from:)/giu,' - ').trim()
  if (!text || /^[:–—-]$/u.test(text)) throw invalid()
  return text
}

export function editMemoryFact({memory,revision}: Pick<BotFiles, 'memory' | 'revision'>, request: MemoryFactEdit) {
  const {line,fact,text}=request
  if (request.revision!==revision || !Number.isSafeInteger(line) || line<0) throw stale()
  const raw=memoryLines(memory).lines[line]
  const current=memoryFact(raw,line)
  if (!raw || !current || current.text!==fact) throw stale()
  const lines=memory.split(/(?<=\n)/u)
  const original=lines[line]
  if (original===undefined) throw stale()
  if (text===null) lines.splice(line,1)
  else {
    const next=ownerFactText(text)
    if (current.text===next) return memory
    const bullet=marker.exec(raw)![0]
    // A manually corrected automatic note becomes owner-authored. Keep its
    // original date and provenance but no longer offer it for auto-correction.
    const words=original.slice(bullet.length).replace(auto,'')
    const start=dated.exec(words)?.[0].length || 0
    const suffix=words.slice(start+current.text.length)
    const changed=words.slice(0,start)+next+suffix
    const candidate=bullet+changed
    lines[line]=memoryFact(candidate,line)?.text===next ? candidate : '- '+changed
    if (memoryFact(lines[line],line)?.text!==next) throw invalid()
  }
  return lines.join('')
}

// Compare visible words with multiplicity. A user can remove just one copy.
// Never persist secrets, source URLs or hidden Markdown as extra history text.
export function memoryFactChanges(before: string, after: string) {
  const visible=(memory: string)=>memoryLines(maskMemory(memory)).lines.map(memoryFact).filter(fact=>fact!==undefined).map(f=>f.text).filter(safeMemoryText)
  const left=visible(before),right=visible(after)
  function difference(a: string[], b: string[]) {
    const counts=new Map<string, number>()
    for (const text of b) counts.set(text,(counts.get(text) || 0)+1)
    return a.filter(text=>{
      const count=counts.get(text)
      if (!count) return true
      counts.set(text,count-1)
      return false
    })
  }
  return {added:difference(right,left),removed:difference(left,right)}
}
