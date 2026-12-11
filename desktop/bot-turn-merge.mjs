// Model edits are proposals. Keep the trusted document (including the owner's
// Markdown) intact and merge individual facts, never a stale replacement file.
import { memoryKey, notOwner, originalText, safeMemoryText, terms } from './bot-auto-memory.mjs'
import { memoryLines } from './bot-memory-archive.mjs'
import { memoryBullets } from './bot-turn-statements.mjs'
import { memoryFact, ownerFactText } from './bot-memory-facts.mjs'

const words=text=>text.replace(/^(?:\[\d{4}-\d{2}-\d{2}\]|\d{4}-\d{2}-\d{2})\s+/u,'').split(' · from: ')[0].trim()
const factKeys=text=>new Set([...memoryBullets(text).facts.values()].map(memoryKey))

export function readTurnAdditions(turn,current,explicit,blocked) {
  const before=turn.record.memory
  // Concurrent native sessions share the same file. When authorship cannot
  // be determined, use only this turn's verified owner text and tool picks.
  if (current===before || turn.overlap || notOwner.test(turn.query)) return []
  const known=factKeys(before)
  const previous=factKeys(turn.initialMemory)
  const fresh=[]
  const incoming=memoryBullets(current).facts
  const source=terms(explicit || turn.query)
  for(const raw of incoming.values()) {
    // Strip any purported source attribution. Only the host may attach proof.
    const line=raw.split(' · from: ')[0].trim()
    const text=words(line),key=memoryKey(text)
    if (!key || known.has(key) || previous.has(key) || (blocked.has(key) && memoryKey(explicit || '')!==key) ||
        text.length>1000 || !safeMemoryText(text) || originalText({text})!==text ||
        /^[-*#>|]|^\[自动记忆\]/u.test(text) || /[?？]$/u.test(text)) continue
    // A file may also contain notes unrelated to this request. Require
    // matching owner words before attaching this message as their evidence.
    const shared=[...terms(text)].filter(term=>source.has(term))
    if (!turn.query.includes(text) && shared.length<2 && !shared.some(term=>term.length>=4)) continue
    // A paraphrase could blend details from the excluded part of a mixed
    // message. In that case keep only the independently verified owner quote.
    if (turn.quoteOnly) {
      const quote=(explicit || turn.query).trim(), quoteKey=memoryKey(quote)
      if (known.has(quoteKey) || previous.has(quoteKey) || blocked.has(quoteKey)) continue
      return [{line:quote,text:quote,key:quoteKey}]
    }
    known.add(key)
    fresh.push({line,text,key})
  }
  return fresh
}

export function appendTurnLines(memory,lines) {
  if (!lines.length) return memory
  const eol=memory.includes('\r\n')?'\r\n':'\n'
  const parsed=memoryLines(memory)
  // Never put a new fact inside an unfinished example or private key.
  const index=parsed.secret ? 0 : parsed.opener
  const at=index<0 ? memory.length : memory.split(/(?<=\n)/u).slice(0,index).join('').length
  const head=memory.slice(0,at)
  return head+(head && !head.endsWith('\n') ? eol : '')+lines.map(line=>'- '+line+eol).join('')+memory.slice(at)
}

// User-directed edits match the actual words, including case and punctuation.
// Keep the original list marker, date, attribution, position and newline.
const exactKey=line=>words(line).replace(/\s+/gu,' ')
export function changeTurnFact(memory,{fact,replacement}) {
  const {lines,facts}=memoryBullets(memory)
  const target=exactKey(fact), removed=[]
  for (const [i,line] of facts) {
    if (!target || exactKey(line)!==target) continue
    removed.push(words(line))
    if (!replacement) {
      lines[i]=''
      continue
    }
    const before=lines[i]
    const start=before.indexOf(line)+line.indexOf(words(line))
    const text=replacement.replace(/\s+/gu,' ').replace(/ ?· ?(?=from:)/giu,' - ')
    lines[i]=before.slice(0,start)+text+before.slice(start+words(line).length)
    break
  }
  return {memory:lines.join(''),removed}
}

export function turnFactDiff(before,after) {
  const unique=text=>new Map([...memoryBullets(text).facts.values()].map(line=>[exactKey(line),words(line)]))
  const a=unique(before),b=unique(after)
  const diff=(left,right)=>[...left].flatMap(([key,text])=>right.has(key)?[]:[safeMemoryText(text)?text:'[已隐藏]'])
  return {added:diff(b,a),removed:diff(a,b)}
}

// Quick add is an owner edit. Compare exact words (including case), ignoring
// whitespace, dates and host attribution. Typed text cannot forge attribution.
export function quickAddMemory(memory,fact,date) {
  if (typeof date!=='string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0,10)!==date)
    throw new Error('记忆日期无效。')
  const text=ownerFactText(fact)
  const key=memoryFact('- '+date+' '+text,0)?.text
  if (!key) throw new Error('请输入有效的记忆内容。')
  const {lines,opener,secret}=memoryLines(memory)
  let at=secret ? 0 : opener>=0 ? opener : lines.length
  for (const [i,raw] of lines.entries()) {
    const listed=memoryFact(raw,i)
    if (!listed) continue
    if (/^\s*[-*]\s+/u.test(raw)) at=Math.min(at,i)
    if (listed.text.replace(/\s+/gu,' ')===key) return memory
  }
  // The change is anchored to the preceding nonblank line. Any gap before
  // the old list stays after the new entry, even in an unterminated document.
  const rows=memory.split(/\r?\n/u)
  while (at>0 && !rows[at-1].trim()) at--
  rows.splice(at,0,'- '+date+' '+text)
  return rows.join(memory.includes('\r\n')?'\r\n':'\n')
}
