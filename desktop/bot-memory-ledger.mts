import type { FactTransfer } from './bot-memory-types.mts'
import { memoryKey, maskMemory, originalText, safeMemoryText } from './bot-auto-memory.mts'
import { memoryLines } from './bot-memory-archive.mts'
import { memoryFact } from './bot-memory-facts.mts'
import { factDigest } from './bot-memory-versions.mts'

interface LedgerFact { line: string, index: number, anchor: string | null }

// Only standalone facts can be reversed in a newer document. Never delete a
// heading, a fenced example, a credential, or the parent of an indented list.
function facts(text: string, ownerRow: boolean) {
  const rows=memoryLines(maskMemory(text)).lines
  const result=new Map<string, LedgerFact>(), repeated=new Set<string>()
  let anchor=null
  for (const [index,line] of rows.entries()) {
    if (!line?.trim()) continue
    const isFact=ownerRow ? line!=='[已隐藏]' && !line.includes('\0') && memoryFact(line,index) : /^[-*] +\S/u.test(line)
    if (isFact && !/^\s+\S/u.test(rows[index+1] || '')) {
      const key=memoryKey(line)
      if (result.has(key)) repeated.add(key)
      else if (key) result.set(key,{line,index,anchor})
    }
    if (line!=='[已隐藏]' && !line.includes('\0')) anchor=line
  }
  return {result,repeated}
}

function keysByDigest(snapshot: ReturnType<typeof facts>) {
  const keys=new Map<string, string>()
  for (const [key,{line,index}] of snapshot.result) {
    const fact=memoryFact(line,index)
    if (fact) keys.set(factDigest(fact.text),key)
  }
  return keys
}

// Invert the surviving part of one history entry. An old wording may only be
// restored if its replacement still belongs to this entry. A later edit and
// revert counts as a new owner's decision, even if the file now looks identical.
export function reverseMemoryChange(before: string, after: string, current: string, touched: Set<string>, ownerRow=false, transfers?: FactTransfer[]) {
  const prior=facts(before,ownerRow), next=facts(after,ownerRow), live=facts(current,ownerRow)
  // A settings edit or a legacy Bot replacement that created a duplicate can
  // otherwise restore the prior wording and leave the duplicate behind.
  if ([...next.repeated].some(key=>!prior.repeated.has(key))) return null
  // A verified correction has two inseparable halves. Restore the original
  // line in place, or leave both sides to the later editor. Only carry applied
  // pairs into the inverse ledger entry so Undo of Undo is also independent.
  const pairedBefore=new Set<string>(), pairedAfter=new Set<string>(), replace=new Map<number, string>(), applied: FactTransfer[]=[]
  if (transfers?.length) {
    const oldKeys=keysByDigest(prior), newKeys=keysByDigest(next)
    for (const [from,to] of transfers) {
      const oldKey=oldKeys.get(from), newKey=newKeys.get(to)
      if (!oldKey || !newKey || pairedBefore.has(oldKey) || pairedAfter.has(newKey) ||
          prior.repeated.has(oldKey) || next.repeated.has(newKey)) return null
      // A chain where one target is also a source cannot be split safely.
      if (oldKey!==newKey && (next.result.has(oldKey) || prior.result.has(newKey))) return null
      pairedBefore.add(oldKey)
      pairedAfter.add(newKey)
      const hit=live.result.get(newKey)
      if (!hit || hit.line!==next.result.get(newKey)!.line || live.repeated.has(newKey) ||
          touched.has(oldKey) || touched.has(newKey) || (oldKey!==newKey && live.result.has(oldKey))) continue
      replace.set(hit.index,prior.result.get(oldKey)!.line)
      applied.push([from,to])
    }
  }
  const remove=new Set<number>(), restore: LedgerFact[]=[]
  let superseded=false
  for (const [key,value] of next.result) {
    if (prior.result.has(key) || pairedAfter.has(key)) continue
    const hit=live.result.get(key)
    if (!hit || touched.has(key) || live.repeated.has(key) || hit.line!==value.line) superseded=true
    else remove.add(hit.index)
  }
  const missing=[...prior.result].filter(([key])=>!next.result.has(key) && !pairedBefore.has(key))
  // With multiple old facts and no identity mapping, a surviving addition
  // could be another correction. Never remove it while skipping the originals.
  if (superseded && !transfers && missing.length>1 && remove.size) return null
  if (!superseded || transfers) for (const [key,value] of missing) {
    if (!touched.has(key) && !live.result.has(key) && !prior.repeated.has(key)) restore.push(value)
  }
  // An untracked rewrite of a duplicate cannot be reversed by fact identity.
  if ([...prior.repeated].some(key=>!next.repeated.has(key))) return null
  if (!remove.size && !restore.length && !replace.size) return null
  const updated=current.split(/(?<=\n)/u).map((line,index)=>{
    if (remove.has(index)) return ''
    return replace.has(index) ? replace.get(index)!+(line.match(/\r?\n$/u)?.[0] || '') : line
  }).join('')
  const result=restore.length ? restoreLines(updated,restore) : updated
  if (result===null) return null
  // Reject an ambiguous placement instead of claiming to restore an invisible line.
  const checked=facts(result,ownerRow).result
  if (restore.some(({line})=>!checked.has(memoryKey(line)))) return null
  for (const line of replace.values()) if (checked.get(memoryKey(line))?.line!==line) return null
  return {memory:result,transfers:transfers && applied}
}

function restoreLines(current: string, restore: LedgerFact[]) {
  const newline=current.includes('\r\n')?'\r\n':'\n'
  const lines=current.split(/\r?\n/u)
  const {lines:visible,opener,secret}=memoryLines(current)
  if (secret) return null
  const anchors=new Map<string, number>()
  for (const [index,line] of visible.entries()) if (line?.trim()) anchors.set(line,index)
  const tail=opener>=0 ? opener : lines.length-Number(lines.at(-1)==='')
  const placements=new Map<string, number>()
  for (const {line,anchor} of restore) {
    const at=anchor===null ? 0 : placements.get(anchor) ?? (anchors.has(anchor)?anchors.get(anchor)!+1:tail)
    placements.set(line,at)
  }
  const insertions=new Map<number, string[]>()
  for (const [line,at] of placements) {
    if (!insertions.has(at)) insertions.set(at,[])
    insertions.get(at)!.push(line)
  }
  const out=[]
  for(let i=0;i<=lines.length;i++) {
    if(insertions.has(i)) out.push(...insertions.get(i)!)
    if(i<lines.length) out.push(lines[i])
  }
  return out.join(newline)
}

const noise=new Set('a an the and or but of to in on at for by with from as is are was were be been being it its this that these those then than so if into over under via per their they them our we you your i he she his her has have had also just there here which who what when where how all any each every one'.split(' '))
function terms(key: string) {
  const words=key.toLowerCase().replaceAll('’',"'").match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu) || []
  return new Set(words.filter(word=>!noise.has(word)).map(word=>word.replace(/(?:ing|ed|es|'s|s)$/u,'') || word))
}

// Compare normalized facts, never the date or the automatic-memory marker.
// The 80% overlap is intersection over union. If the owner repeats half of
// a note’s keywords, allow them to bring the note back.
export function recentReadds(additions: Iterable<string>, removed: Set<string>, ownerWords?: string) {
  if (!removed.size) return []
  const prior=[...removed].map(terms)
  const typed=originalText({text:ownerWords || ''}).toLowerCase()
  const owner=terms(typed)
  return [...new Set(additions)].filter(line=>{
    const key=memoryKey(line)
    if (!key || !safeMemoryText(key)) return false
    const set=terms(key)
    if (!set.size) return removed.has(key) && !typed.includes(key)
    let held=0
    for (const token of set)
      if (owner.has(token) || (/[^\x00-\x7f]/u.test(token) && typed.includes(token))) held++
    if (held*2>=set.size) return false
    if (removed.has(key)) return true
    return prior.some(other=>{
      if (Math.min(set.size,other.size)<0.8*Math.max(set.size,other.size)) return false
      let shared=0
      for (const term of set) if (other.has(term)) shared++
      return shared>=0.8*(set.size+other.size-shared)
    })
  })
}
