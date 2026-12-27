import type { NamedEntity } from './renderer-models.mts'

const everyone = ['全体成员','全体','所有人','everyone']
const glued = /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u
const separator = /[\s，。！？、：；,.!?:;()（）[\]{}@＠]/u

// Resolve display names only at mention boundaries. Duplicate Bot names need
// an explicit ID from the picker, which also shows each bound account.
export function resolveMentions(text: string, members: NamedEntity[], explicit: string[] = [],
  {allowEveryone = true, everyoneMembers = members, picked = [], allowGlued = false}: {
    allowGlued?: boolean
    allowEveryone?: boolean
    everyoneMembers?: NamedEntity[]
    picked?: (NamedEntity & {start: number})[]
  } = {}) {
  const names = [
    ...new Set([...(allowEveryone ? everyone : []), ...members.map((bot) => bot.name)]),
  ].sort((a, b) => b.length - a.length)
  const ends = (rest: string, at: number) => rest.length===at ||
    separator.test(rest.charAt(at)) && !/^\.[\w-]/u.test(rest.slice(at)) || allowGlued && glued.test(rest.slice(at))
  const tokens: {start: number, end: number, ids: string[], ambiguous: boolean}[] = []
  for (const match of text.matchAll(/[@＠]/gu)) {
    const start = match.index
    if (start < (tokens.at(-1)?.end ?? 0) || start && /[a-z\d_.+\-\\/]/i.test(text.charAt(start - 1))) continue
    const rest = text.slice(start + 1)
    const binding = picked.find(item => item.start === start)
    if (binding && rest.startsWith(binding.name) && ends(rest,binding.name.length)) {
      tokens.push({ start, end: start + 1 + binding.name.length, ids: [binding.id], ambiguous: false })
      continue
    }
    const name = names.find(name => rest.startsWith(name))
    if (!name || !ends(rest,name.length)) continue
    const all = allowEveryone && everyone.includes(name)
    const matches = all ? everyoneMembers : members.filter((bot) => bot.name === name)
    const ids =
      !all && matches.length > 1
        ? matches
            .filter((bot) => explicit.includes(bot.id))
            .map((bot) => bot.id)
        : matches.map((bot) => bot.id)
    tokens.push({
      start,
      end: start + name.length + 1,
      ids,
      ambiguous: !all && !ids.length,
    })
  }
  return tokens
}

// A misspelled addressee at the start must not fan out to a default
// responder or the whole room. Later unknown @words remain ordinary text.
export function unknownLeadingMention(prose: string, tokens: ReturnType<typeof resolveMentions>) {
  let end = 0
  for (const token of tokens) {
    if (!/^[\s,，、:：!?！？]*$/u.test(prose.slice(end,token.start))) break
    end = token.end
  }
  return /^[\s,，、:：!?！？]*[@＠][\p{L}\p{N}_]/u.test(prose.slice(end))
}

// Keep UTF-16 offsets intact for picker bindings and excerpts. Quoted data,
// links and code are never instructions to contact another member.
const blank = (value: string) => ' '.repeat(value.length)
export function addressableText(text: string) {
  let fence = ''
  const lines = text.replace(/<quoted_room_history>[\s\S]*?(?:<\/quoted_room_history>|$)/giu,blank)
    .replace(/「[^」]*(?:」|$)|『[^』]*(?:』|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)/gu,blank).split('\n')
  return lines.map(line => {
    const edge = /^\s*(?:(?:[-+*]|\d+\.)\s+)?(`{3,}|~{3,})/u.exec(line)?.[1]
    if (fence) {
      if (edge?.startsWith(fence) && line.trimEnd().endsWith(edge)) fence = ''
      return blank(line)
    }
    if (edge && !(edge.startsWith('`') && line.indexOf(edge,line.indexOf(edge)+edge.length)>=0)) {
      fence = edge
      return blank(line)
    }
    if (/^(?:\s*>| {4}|\t)/u.test(line)) return blank(line)
    return line.replace(/`+[^`]*(?:`+|$)|"[^"]*(?:"|$)|(?<!\w)'[^']*(?:'|$)|(?:https?:\/\/|@(?:[\\/~]|[a-z]:[\\/]))\S*|\[[^\]]{0,512}\]\([^)]*\)/giu,blank)
  }).join('\n')
}

const alone = /(?:[只仅](?:能|许|要|需|让|由)?你(?:自己|独自|本人|处理|执行|来|做|回答)|(?:请|你)(?:自己|独自|本人)(?:完成|处理|回答|解决|做|来)|\b(?:(?:do|handle|complete) (?:it|this) yourself|only you (?:should|may)|work alone)\b)/iu
const forbid = /(?:(?:不要|不必|不用|无需|禁止|不许|不能|不得|(?<!分)别|暂缓|取消|暂不|不再|不)\s*(?:再|去|向)?\s*(?:打扰|联系|通知|叫人|找|问|咨询|转交|转派|派给|委派|分派|派工|派发|分配给|交给|指派|委托|邀请|接力|唤醒|[@＠]|(?:让|请|给|叫)\s*[@＠]|(?:把|将|让|给|请|叫).{0,60}(?:委派|派给|派活|派工|派发|接手|接管|协助|审查|评审|复核|转交|参与|联系|分配给|交给))|\b(?:do not|don['’]t|never|without|no)\s+(?:delegat(?:e|ion|ing)|assign|dispatch|ask|hand\s*off|contact|mention|invite|notify|involve|ping)\b)/iu
const noWrite = /(?:不要|禁止|不许|不得|别)\s*(?:再|直接)?(?:修改|更改|写入|改动|改|写)\s*(?:任何|源)?(?:代码|文件|仓库|磁盘)|(?:只读|仅供分析)|\b(?:read-only|read only(?=\s*(?:$|[,.!;]|mode\b))|do not (?:edit|modify|write)|don['’]t (?:edit|modify|write))\b/iu

function containsContact(text: string, name: string) {
  for (let start=text.indexOf(name);start>=0;start=text.indexOf(name,start+1)) {
    if ((!start || !/[\w.-]/u.test(text.charAt(start-1))) &&
        !/^[\w-]|^\.[\w-]/u.test(text.slice(start+name.length))) return true
  }
  return false
}

const contactScope = /^(?:for now|(?:for|during) (?:this|the) (?:turn|task|request)|(?:until )?(?:today|tonight|tomorrow)|yet)$/iu
const conjunction = /^(?:(?:and|or|nor)\b|以及|或者|还有|或|和|及|、)\s*/iu
const clauseAfterAddress = /^(?:(?:please|can|could|may|might|must|shall|should|will|would|needs? to)\s+|(?:请|应该|应当|必须|需要|可以)\s*)\S/iu

// A conjunction can join members or clauses. A modal or request marker must
// introduce more text to start a clause. A trailing "please" qualifies the list.
function contactList(clause: string, names: string[]) {
  let rest = clause.trimStart()
  const contacts: string[] = []
  let linked = false
  let join = rest.match(conjunction)
  while (rest) {
    if (join) rest = rest.slice(join[0].length)
    const spelled = rest.replace(/^[@＠]/u,'')
    const name = names.find(n=>spelled.startsWith(n) && !/^[\w-]|^\.[\w-]/u.test(spelled.slice(n.length)))
    if (!name) break
    linked ||= !!join
    const end = rest.length-spelled.length+name.length
    contacts.push(rest.slice(0,end))
    rest = rest.slice(end).trimStart()
    if (!rest) return {contacts,continues:true}
    if (clauseAfterAddress.test(rest)) return
    join = rest.match(conjunction)
    if (!join) break
  }
  // Only the names belong to the list. Leave a trailing topic out of it.
  return contacts.length && (linked || contactScope.test(rest)) ? {contacts,continues:false} : undefined
}

function* prohibitedContacts(head: string, candidates: readonly NamedEntity[]) {
  if (!forbid.test(head)) return
  const names = [...new Set([...everyone,...candidates.map(bot=>bot.name.toLowerCase()).filter(Boolean)])]
    .sort((a,b)=>b.length-a.length)
  for (const sentence of head.toLowerCase().split(/[。!?！？;；\n]|\.(?=\s|$)/u)) {
    let continuation = false
    for (const clause of sentence.split(/[，,]/u)) {
      if (continuation) {
        const list = contactList(clause,names)
        if (list) yield* list.contacts
        continuation = list?.continues ?? false
      }
      const at = clause.search(forbid)
      if (at>=0) {
        const text = clause.slice(at).trimEnd()
        yield text
        continuation = names.some(name=>text.endsWith(name))
      }
    }
  }
}

export function delegationLimits(prose: string, candidates: readonly NamedEntity[], managerRoster?: readonly NamedEntity[]) {
  // A leading address followed by a colon still introduces the user's
  // instruction. An assignment's own brief may contain quoted task material.
  const instruction = prose.replace(/^\s*(?:[@＠][^\s,:：，。]{1,100}|要求|注意|任务|规则)\s*[:：]/u,'')
  const head = managerRoster ? instruction : instruction.split(/[:：]/u,1)[0] || ''
  const excluded = new Set<string>()
  const solo = alone.test(head)
  let blocked = solo
  for (const tail of prohibitedContacts(head,candidates)) {
    // With an empty name directory only the built-in @everyone aliases can match.
    if (managerRoster?.length && resolveMentions(tail,[],[],{allowGlued:true}).length) {
      for (const member of managerRoster) excluded.add(member.id)
      blocked = true
    }
    let named = false
    for (const {id,name} of candidates) {
      if (!name || !containsContact(tail,name.toLowerCase())) continue
      named = true
      excluded.add(id)
    }
    if (!named) blocked = true
  }
  return {blocked,solo,excluded:[...excluded],readOnly:noWrite.test(prose)}
}

// Match against the entire room, including paused and remote members, before
// filtering eligible local recipients. A shorter prefix cannot steal a mention.
export function replyMentions(text: string, roster: readonly NamedEntity[]) {
  const byName = new Map<string,string | null>()
  for (const {id,name} of roster) if (name) byName.set(name,byName.has(name) ? null : id)
  for (const name of everyone) byName.set(name,null)
  const names = [...byName.keys()].sort((a,b)=>b.length-a.length)
  const prose = addressableText(text)
  const targets = new Map<string,number[]>()
  for (const {index} of prose.matchAll(/(?<![a-z\d_.+\-\\/])[@＠]/giu)) {
    const name = names.find(n=>prose.startsWith(n,index+1))
    if (!name) continue
    const id = byName.get(name)
    if (!id) continue
    const tail = prose.slice(index+name.length+1)
    if (/^(?:[\p{L}\p{N}_\-/]|\.[\w-])/u.test(tail) && !glued.test(tail)) continue
    const offsets = targets.get(id)
    if (offsets) offsets.push(index)
    else targets.set(id,[index])
  }
  return targets
}
