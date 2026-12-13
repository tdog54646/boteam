import type { MemoryChange, MemoryTurn } from './bot-memory-types.mts'

// Model edits are proposals. Keep the trusted document (including the owner's
// Markdown) intact and merge individual facts, never a stale replacement file.
import { memoryFactDate, memoryKey, originalText, safeMemoryText, terms, withoutMemorySource } from './bot-auto-memory.mts'
import { memoryLines } from './bot-memory-archive.mts'
import { eligibleOwnerStatements, excludedOwnerStatements, isMemoryStatement, memoryBullets, preferenceKey } from './bot-turn-statements.mts'
import { memoryFact, ownerFactText } from './bot-memory-facts.mts'

const words=(text: string)=>withoutMemorySource(text.replace(memoryFactDate,'')).trim()
const factKeys=(text: string)=>new Set([...memoryBullets(text).facts.values()].map(preferenceKey))

export function readTurnAdditions(turn: MemoryTurn, current: string, explicit: string | false | undefined, blocked: Iterable<string>) {
  const before=turn.record.memory
  // Concurrent native sessions share the same file. When authorship cannot
  // be determined, use only this turn's verified owner text and tool picks.
  if (current===before || turn.overlap) return []
  const sources=eligibleOwnerStatements(turn.query).map(text=>({text,key:preferenceKey(text),terms:terms(text)}))
  if (!sources.length) return []
  const acceptedTerms=new Set(sources.flatMap(source=>[...source.terms]))
  const excludedTerms=excludedOwnerStatements(turn.query).map(text=>terms(text))
  const known=factKeys(before)
  const previous=factKeys(turn.initialMemory)
  const suppressed=new Set([...blocked].map(preferenceKey))
  const explicitKey=preferenceKey(explicit || '')
  const fresh=[]
  const incoming=memoryBullets(current).facts
  for(const raw of incoming.values()) {
    // Strip any purported source attribution. Only the host may attach proof.
    const line=withoutMemorySource(raw).trim()
    const text=words(line),key=preferenceKey(text)
    if (!key || known.has(key) || previous.has(key) || (suppressed.has(key) && explicitKey!==key) ||
        !isMemoryStatement(text,Boolean(explicit)) || originalText({text})!==text ||
        /^[-*#>|]|^\[自动记忆\]/u.test(text) || /[?？]$/u.test(text)) continue
    // Ground each proposal in one eligible owner sentence. Words in a separate
    // one-off request or someone else's statement provide no evidence.
    const literal=sources.filter(source=>key===source.key || source.text.includes(text))
    const details=[...terms(text)]
    const unverified=details.filter(term=>!acceptedTerms.has(term))
    if (!literal.length && excludedTerms.some(wordSet=>supportedBy(unverified,wordSet))) continue
    const matched=literal.length ? literal : sources.filter(source=>supportedBy(details,source.terms))
    if (!matched.length) continue
    // A fuzzy match identifies a possible source, not an equivalent value.
    // Do not let it consume the de-duplication key of a verified tool pick.
    // Canonical reporting equivalents and independent file additions still merge.
    const canonical=key!==memoryKey(text)
    if (matched.some(source=>turn.picks?.has(source.text) && source.text!==text &&
        (!canonical || source.key!==key))) continue
    const evidence=new Set(matched.map(source=>source.text))
    // A paraphrase could blend details from the excluded part of a mixed
    // message. In that case keep only the independently verified owner quote.
    if (turn.quoteOnly) {
      const quote=(explicit || turn.query).trim(), quoteKey=preferenceKey(quote)
      if (known.has(quoteKey) || previous.has(quoteKey) || suppressed.has(quoteKey)) continue
      return [{line:quote,text:quote,key:memoryKey(quote),evidence:quote}]
    }
    known.add(key)
    fresh.push({line,text,key:memoryKey(text),...(evidence.size===1 && {evidence:[...evidence][0]})})
  }
  return fresh
}

function supportedBy(details: string[], source: Set<string>) {
  const shared=details.filter(term=>source.has(term))
  return shared.length>=2 || shared.some(term=>term.length>=4)
}

export function appendTurnLines(memory: string, lines: string[]) {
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
const exactKey=(line: string)=>words(line).replace(/\s+/gu,' ')
export function changeTurnFact(memory: string, {fact,replacement}: MemoryChange) {
  const {lines,facts}=memoryBullets(memory)
  const target=exactKey(fact), removed=[]
  const merged=Boolean(replacement && [...facts.values()].some(line=>
    exactKey(line)!==target && exactKey(line)===exactKey(replacement)))
  for (const [i,before] of lines.entries()) {
    const line=facts.get(i)
    if (!line || !target || exactKey(line)!==target) continue
    removed.push(words(line))
    if (!replacement || merged) {
      lines[i]=''
      continue
    }
    const start=before.indexOf(line)+line.indexOf(words(line))
    const text=replacement.replace(/\s+/gu,' ').replace(/ ?· ?(?=from:)/giu,' - ')
    lines[i]=before.slice(0,start)+text+before.slice(start+words(line).length)
    break
  }
  return {memory:lines.join(''),removed,merged}
}

export function turnFactDiff(before: string, after: string) {
  const unique=(text: string)=>new Map([...memoryBullets(text).facts.values()].map(line=>[exactKey(line),words(line)]))
  const a=unique(before),b=unique(after)
  const diff=(left: Map<string, string>, right: Map<string, string>)=>[...left].flatMap(([key,text])=>right.has(key)?[]:[safeMemoryText(text)?text:'[已隐藏]'])
  return {added:diff(b,a),removed:diff(a,b)}
}

// Quick add is an owner edit. Compare exact words (including case), ignoring
// whitespace, dates and host attribution. Typed text cannot forge attribution.
export function quickAddMemory(memory: string, fact: unknown, date: string) {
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
    if (!raw || !listed) continue
    if (/^\s*[-*]\s+/u.test(raw)) at=Math.min(at,i)
    if (listed.text.replace(/\s+/gu,' ')===key) return memory
  }
  // The change is anchored to the preceding nonblank line. Any gap before
  // the old list stays after the new entry, even in an unterminated document.
  const rows=memory.split(/\r?\n/u)
  while (at>0 && !rows[at-1]?.trim()) at--
  rows.splice(at,0,'- '+date+' '+text)
  return rows.join(memory.includes('\r\n')?'\r\n':'\n')
}
