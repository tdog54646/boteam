import { defaultBotMemory } from './bot-home-template.mts'
import { maskMemory, memoryKey, withoutAutomaticMemory } from './bot-auto-memory.mts'
import { memoryLines } from './bot-memory-archive.mts'

export interface RecallIndex {
  structure: string
  known: Map<string, number>
  sequence: number
  unlabelled: boolean
}

// References identify a note in the session, never an editable line in a file.
// They let a withdrawal invalidate that note without resending its contents.
const limit=200
const factKey=(line: string | null)=>line && !/^\s*(?:#{1,6}\s|\||<!--|[-*_]{3,}$)/u.test(line) ? memoryKey(line) : ''
const reference=(id: number)=>'M'+id

export function indexUpdate(previous: RecallIndex | undefined, raw: string, automatic: boolean, {own=false}={}) {
  const visible=maskMemory(automatic ? raw : withoutAutomaticMemory(raw),()=>'').trimEnd()
  const {lines}=memoryLines(visible===defaultBotMemory.trimEnd()?'':visible)
  const rows=lines.slice(0,limit)
  const structure=rows.filter(line=>line?.trim() && !factKey(line)).join('\n')
  const known=new Map<string, number>(), added: string[]=[], removed: string[]=[]
  let sequence=previous?.sequence || 0
  const render=(line: string | null)=>{
    const key=factKey(line)
    if (!key) return line || ''
    if (known.has(key)) return ''
    const id=previous?.known.get(key) ?? ++sequence
    known.set(key,id)
    const text='['+reference(id)+'] '+line
    if (!previous?.known.has(key)) added.push(text)
    return text
  }
  const body=rows.map(render).join('\n').trimEnd()
  if (previous) {
    // Older sessions may know a fact which was pushed past the first 200
    // lines. Do not mark it as forgotten until it actually leaves the file.
    const beyond=new Set(lines.slice(limit).map(factKey).filter(Boolean))
    for (const [key,id] of previous.known) {
      if (known.has(key)) continue
      if (beyond.has(key)) known.set(key,id)
      else removed.push(reference(id))
    }
  }
  const snapshot={structure,known,sequence,unlabelled:own || !!previous?.unlabelled}
  if (own || (previous?.structure===structure && !added.length && !removed.length)) return {snapshot}
  if (!body) return {snapshot,text:previous?.known.size || previous?.structure ? 'MEMORY.md 已清空，请忽略先前的记忆。' : ''}
  const full=(previous?'以下内容替换以前加载的记忆背景。\n':'')+'MEMORY.md\n'+body+
    (lines.length>limit ? '\n（另有 '+(lines.length-limit)+' 行未加载，必要时再查阅。）' : '')
  if (previous?.structure===structure && !(removed.length && previous.unlabelled)) {
    const delta=['MEMORY.md 的背景已更新。',removed.length && '已失效，请忽略 '+removed.join('、'),
      added.length && '新增记忆\n'+added.join('\n')].filter(Boolean).join('\n')
    if (delta.length<full.length) return {snapshot,text:delta}
  }
  snapshot.unlabelled=false
  return {snapshot,text:full}
}
