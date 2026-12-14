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
    text.plain ??= text.raw
      .replace(/\[([^\]\n]{1,512})\]\([^()\n]{1,2048}\)/gu, '$1')
      .replace(/\*\*|__|~~|\x60+/gu, '')
      .replace(/\s+/gu, ' ')
    return text.plain.includes(term)
  }
}
