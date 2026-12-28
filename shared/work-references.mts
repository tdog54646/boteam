import { addressableText } from './member-addressing.mts'

// Typed, portable addresses. A shorthand such as owner/repo#42 does not
// tell us whether the object is an issue or a pull request.
export const workAddress=/^(?:(?:pr|issue|item):[1-9]\d{0,11}|(?:pr|issue|github):[a-z0-9_-][a-z0-9_-]{0,99}\/(?!\.{1,2}#)[a-z0-9._-]{1,100}#[1-9]\d{0,11})$/u

export function workReferences(text:string) {
  const refs=new Set<string>()
  const add=(ref:string)=>{
    if (workAddress.test(ref)) refs.add(ref)
  }
  // Read destinations only. The mention scanner still masks the whole link,
  // including its label, and hides quoted messages, paths and code.
  const prose=addressableText(text,value=>{
    const target=value.startsWith('[') ? value.slice(value.indexOf('](')+2,-1).trim() : value
    if (!target.toLowerCase().startsWith('https://github.com/')) return
    for (const url of target.split(/[、，。；,;！!]+(?=https:\/\/)/iu)) {
      const m=/^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/(pull|issues)\/([1-9]\d{0,11})(?=$|[/?#、，。；,;！!）)>]|\.$)/iu.exec(url)
      if (m) add((m[2]?.toLowerCase()==='pull'?'pr:':'issue:')+m[1]!.toLowerCase()+'#'+m[3])
    }
  })
  for (const m of prose.matchAll(/(?:\b(pr|issue)|事项)\s*#\s*([1-9]\d{0,11})\b/giu))
    add((m[1]?.toLowerCase() ?? 'item')+':'+m[2])
  for (const m of prose.matchAll(/(?<![\w./\\:@-])[\w-]+\/[\w.-]+#[1-9]\d{0,11}\b/gu))
    add('github:'+m[0].toLowerCase())
  return [...refs]
}

export function managerWorkReference(text:string) {
  const refs=workReferences(text)
  return refs.length===1 ? refs[0] : undefined
}

export function sameWork(known:string,query:string) {
  if (known===query) return true
  const [kind,id]=known.split(':')
  const [target,address]=query.split(':')
  if (!id || !address || kind==='item' || target==='item') return false
  if (kind!==target && kind!=='github' && target!=='github') return false
  return address.includes('#') ? id===address : id.endsWith('#'+address)
}
