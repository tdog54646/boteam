import type { Message } from './renderer-models.mts'

type Searchable = Pick<Message, 'author' | 'text'>
export const lower = (value: string) => (value || '').toLocaleLowerCase()

// Match both stored text and common inline formatting, without parsing every
// Markdown document in the workspace or mounting the corresponding rows.
export function messageMatches() {
  const cache = new WeakMap<Searchable, { raw: string; plain?: string }>()
  return (row: Searchable, term: string) => {
    let text = cache.get(row)
    if (!text) {
      text = { raw: lower(row.text) }
      cache.set(row, text)
    }
    if (text.raw.includes(term)) return true
    if (row.author !== 'bot') return false
    text.plain ??= plainText(text.raw)
    return text.plain.includes(term)
  }
}

export function plainText(value:string) {
  return value
    .replace(/\[([^\]\n]{1,512})\]\([^()\n]{1,2048}\)/gu, '$1')
    .replace(/\*\*|__|~~|\x60+/gu, '')
    .replace(/\s+/gu, ' ')
}

// A lower-case mapping can expand a character (for example İ). Keep offsets
// in the original text so the highlight never moves into an adjacent word.
function sourceOffset(value:string, folded:string, offset:number) {
  if (value.length===folded.length) return offset
  let index=0, length=0
  for (const char of value) {
    if (length>=offset) break
    index+=char.length
    length+=lower(char).length
  }
  return index
}

export function messageSnippet(row:Searchable, term:string) {
  let value=row.text
  let folded=lower(value),at=folded.indexOf(term)
  if (at<0 && row.author==='bot') {
    value=plainText(value)
    folded=lower(value)
    at=folded.indexOf(term)
  }
  if (at<0 || !term) return
  const start=sourceOffset(value,folded,at),end=sourceOffset(value,folded,at+term.length)
  const left=Math.max(0,start-48), right=Math.min(value.length,end+76)
  const clip=(a:number,b:number)=>value.slice(a,b).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/gu,'')
  return {before:(left?'…':'')+clip(left,start),
    match:clip(start,Math.min(start+128,end))+(end-start>128?'…':''),
    after:clip(end,right)+(right<value.length?'…':'')}
}
