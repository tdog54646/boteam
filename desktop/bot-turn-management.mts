import { hasKey } from '../shared/guards.mts'
import type { MemoryChange, MemoryChangeAction, MemoryPlan } from './bot-memory-types.mts'
import { declinesRetention, explicitMemory, notOwner, originalText, safeMemoryText, uncertain } from './bot-auto-memory.mts'
import { memoryLines } from './bot-memory-archive.mts'
import { memoryFact } from './bot-memory-facts.mts'

interface ChangeRequest {
  action: MemoryChangeAction
  target: string
  exact?: boolean
  unquoted?: boolean
  old?: string
  full?: string
  next?: string
}

const prefixes=/^(?:(?:请|你|帮我|替我|麻烦|只|仅|另|也|再)\s*|(?:please|only|also)\s+)*/iu
const remove=/忘记|忘掉|删(?:掉|除|去)|移除|去掉|\b(?:forget|remove|delete)\b/iu
const correct=/改为|改成|更正为|纠正为|修正为|替换为|更新为|换成|改用|调整为|切换到/iu
const memoryReference=/记忆|笔记|记下|记的|记过|那条|这条|两条|偏好|约定|忘记|忘掉|\b(?:forget|memor(?:y|ies)|preferences?|notes?)\b/iu
const preserve=/保留|留着|(?:别|不要|不用|不必|无需|禁止|不能|不想).{0,12}(?:忘|删|移除|去掉|改|修正|更正|更新)|\b(?:keep|retain|preserve|never|do not|don['’]t)\b/iu
const discussion=/为什么|是否|怎么|如何|假如|假设|如果|\b(?:why|how|if)\b/iu
const stale=/过时|作废|不再(?:用|适用)|outdated|obsolete|out of date/iu
const notStale=/(?:没(?:有)?|未|不(?:是|算|曾)?|并非|并不|并未)\s*(?:过时|作废)|\b(?:not|isn['’]t|is never|never)\s+(?:outdated|obsolete|out of date)\b/iu
const closing={ '「':'」','『':'』','“':'”','"':'"','`':'`' }
const opening=/^[「『“"`]/u
const period=/[。.！!；;，,\s]+$/u
const nextClause=/^\s*(?:请|麻烦|只|仅|另|也|再|保留|留着|忘记|忘掉|删除|移除|更正|改成|记住|记录|把|将|先前|以前|之前|原先|原来|原有|旧的|(?:please|only|also|keep|retain|preserve|forget|remove|delete|correct|replace|update|remember|formerly|previously|the old)\b)/iu
const preserveStart=/^(?:保留|留着|(?:别|不要|不用|不必|无需|禁止|不能|不想)\s*(?:忘|删|改|移除|去掉|修正|更正|更新)|(?:keep|retain|preserve|never|do not|don['’]t)\b)/iu
const exactRemoval=/^(?:忘记|忘掉|删除记忆|forget)[：:]\s*(.+)$/iu
const leadingReference=/^(?:记忆|笔记)(?:(?:里|中)(?:的)?|的)?\s*/u
const quotedReference=/^(?:(?:the|my)\s+)?(?:saved\s+)?(?:memory|note)\s+(?=[「『“"`])/iu
const aliases=new WeakMap<MemoryChange, string[]>()
const segments=new Intl.Segmenter('zh',{granularity:'word'})
const noise=new Set('的 我的 我 你 喜欢 偏好 关于 把 将 那条 那 一条 一 两条 两 这 条 旧 旧的 记忆 笔记 用 使用 默认 是 了 我们 我们的 之前 earlier old saved formerly previously preference preferences memory memories note notes the my a an for to of about and is are use using'.split(' '))
const equivalent: Record<string, string>={名字:'名称',叫:'名称',名称:'名称',审查:'评审',评审:'评审',首选:'偏好'}

function outsideQuotes(query: string, visit: (char: string, index: number) => void) {
  const quotes: string[]=[]
  for (let i=0;i<query.length;i++) {
    const char=query.charAt(i)
    if (quotes.at(-1)===char) quotes.pop()
    else if (hasKey(closing,char)) quotes.push(closing[char])
    else if (!quotes.length) visit(char,i)
  }
}

function pieces(query: string) {
  const clauses: string[]=[]
  let start=0
  outsideQuotes(query,(char,i)=>{
    if (/[。！!；;\n]/u.test(char) || /[，,]/u.test(char) && nextClause.test(query.slice(i+1)) ||
      char==='.' && (i===query.length-1 || /\s/u.test(query.charAt(i+1)) || /\p{Script=Han}/u.test(query.charAt(i+1)))) {
      clauses.push(query.slice(start,i+1))
      start=i+1
    }
  })
  clauses.push(query.slice(start))
  return clauses.map(clause=>clause.trim()).filter(Boolean)
}

function unquote(text: string) {
  const trimmed=text.trim()
  const first=trimmed.charAt(0)
  const end=hasKey(closing,first) && closing[first]
  return end && trimmed.endsWith(end) ? trimmed.slice(1,-1).trim() : trimmed
}

function withoutQuotes(text: string) {
  let result=''
  outsideQuotes(text,char=>{result+=char})
  return result
}

function preserveClause(body: string) {
  const plain=withoutQuotes(body)
  return preserveStart.test(plain) || /^(?:把|将)/u.test(plain) && memoryReference.test(plain) && preserve.test(plain)
}

function meaningful(text: string) {
  return [...segments.segment(text.normalize('NFKC').toLowerCase())]
    .filter(part=>part.isWordLike)
    .map(part=>equivalent[part.segment] || part.segment)
    .filter(word=>!noise.has(word))
}

function requests(query: string) {
  if (!query || declinesRetention.test(query) || notOwner.test(query) || /[？?]/u.test(withoutQuotes(query))) return
  const clauses=pieces(query)
  const additions: string[]=[], kept: string[]=[], changes: ChangeRequest[]=[]
  for (const [index,clause] of clauses.entries()) {
    const body=clause.replace(prefixes,'')
    const plain=withoutQuotes(body)
    const exactForget=exactRemoval.exec(body)
    if (exactForget?.[1]) {
      const target=exactForget[1].trim().replace(/[；;，,]+$/u,'')
      const unquoted=!opening.test(target)
      changes.push({action:'forget',target:unquoted ? target : unquote(target.replace(period,'')),exact:true,unquoted})
      continue
    }
    if (discussion.test(plain)) continue
    if (preserveClause(body)) {
      const reference=body.replace(/保留|留着|(?:别|不要|不用|不必|无需|禁止|不能|不想)\s*(?:忘记|忘掉|删除|移除|去掉|更正|更新)?|\b(?:keep|retain|preserve|never|do not|don['’]t)\b/giu,'')
      kept.push(reference)
      continue
    }
    const addition=explicitMemory.exec(clause.trim())?.[1] ||
      /^(?:记住|记下|记录)(?!了|过|什么|吗|哪些)[：:,，\s]*(.+)$/u.exec(body)?.[1] ||
      /^remember(?: that)?[\s:]+(.+)$/iu.exec(body)?.[1]
    if (addition && addition.length<=1000 && safeMemoryText(addition.trim())) {
      additions.push(addition.trim())
      continue
    }
    const move=/^(.*?)(?:换成|改成|改用|改为|调整为|切换到|switched to\s+|changed to\s+)了?\s*(.+)$/iu.exec(body.replace(period,''))
    const prior=clauses[index+1]
    if (move && move[1]!==undefined && move[2] && prior && stale.test(prior) && !notStale.test(prior) &&
        !uncertain.test(plain) && !uncertain.test(withoutQuotes(prior)) &&
        !preserve.test(prior) && !discussion.test(prior) && !/^(?:把|将)/u.test(body)) {
      const old=prior.replace(/^(?:先前|以前|之前|原先|原来|原有|旧的|previously |the old )?(?:记下?的|保存的?|记过的?|saved )?\s*/iu,'')
        .replace(/(?:早就|已经|已|现在)?\s*(?:过时|作废|不再(?:用|适用)|(?:is\s+)?(?:outdated|obsolete|out of date)).*$/iu,'').trim()
      if (old) changes.push({action:'replace',target:move[1],next:unquote(move[2]),old:unquote(old),full:body})
      continue
    }
    if (!memoryReference.test(body)) continue
    const exactReplace=/^(?:把|将)记忆(「.+」|『.+』|“.+”|"[^"]+")(?:改为|改成|更正为)(「.+」|『.+』|“.+”|"[^"]+")[。.!！]?$/u.exec(body)
    if (exactReplace?.[1] && exactReplace[2]) {
      changes.push({action:'replace',target:unquote(exactReplace[1]),next:unquote(exactReplace[2]),exact:true})
      continue
    }
    const replacement=/^(?:把|将)\s*(.+?)(?:改为|改成|更正为|纠正为|修正为|替换为|更新为)\s*(.+)$/u.exec(body.replace(period,'')) ||
      /^(?:correct|replace|update|change)\s+(.+?)\s+(?:with|to)\s+(.+)$/iu.exec(body.replace(period,''))
    if (replacement?.[1] && replacement[2] && (correct.test(plain) || /^(?:correct|replace|update|change)\b/iu.test(plain))) {
      const target=replacement[1].trim().replace(leadingReference,'').replace(quotedReference,'')
        .replace(/^(?:旧的?|(?:the\s+)?(?:old|saved)\s+)|^((?:my|the)\s+)(?:old|saved)\s+/iu,'$1')
      const next=unquote(replacement[2])
      if (opening.test(target) && unquote(target)!==target) {
        changes.push({action:'replace',target:unquote(target),next,exact:true})
        continue
      }
      const quoted=/^(.+?)([「『“"`].+)$/u.exec(target)
      changes.push({action:'replace',target:unquote(quoted?.[1] || target),next,
        ...(quoted?.[2] && {old:unquote(quoted[2])})})
      continue
    }
    const forget=/^(?:忘记|忘掉|删(?:掉|除|去)|移除|去掉|forget\b|remove\b|delete\b)\s*(.+)$/iu.exec(body) ||
      /^(?:把|将|从(?:记忆|笔记)(?:里|中)?)\s*(.+?)(?:忘记|忘掉|删(?:掉|除|去)|移除|去掉)(?:吧)?[。.!！；;，,]?$/u.exec(body)
    if (forget?.[1] && remove.test(plain)) {
      const target=forget[1].trim().replace(period,'')
      const exact=opening.test(target)
      const targets=exact ? [unquote(target)] : /两条|几条|分别|\bboth\b/iu.test(target) ? target.split(/和|以及|\band\b/iu) : [target]
      for (const part of targets) changes.push({action:'forget',target:part.trim(),exact})
    }
  }
  return changes.length ? {changes,additions,kept} : undefined
}

export function isManagementRequest(query: string) {
  return Boolean(requests(query))
}

export function isMemoryDirective(query: string) {
  return isManagementRequest(query) || preserveClause(query.replace(prefixes,''))
}

// Return only standalone bullets. Removing a parent bullet would silently
// change the meaning of indented Markdown, and examples are not stored facts.
export function memoryBullets(memory: string) {
  const lines=memory.split(/(?<=\n)/u), facts=new Map<number, string>()
  for (const [i,line] of memoryLines(memory).lines.entries()) {
    if (!line || /^\s+\S/u.test(lines[i+1] || '')) continue
    const fact=/^[-*] +(?:\[自动记忆\] )?(.+)$/u.exec(line.trimEnd())?.[1]
    if (fact) facts.set(i,fact)
  }
  return {lines,facts}
}

function matches(target: string, fact: string) {
  const required=meaningful(target)
  const spoken=new Set(meaningful(fact))
  return required.length>0 && required.every(word=>spoken.has(word))
}

function findFacts(facts: string[], request: ChangeRequest) {
  const {target,exact,unquoted,old}=request
  const same=facts.filter(fact=>fact===target)
  if (!old && same.length) return same
  if (exact) {
    const withoutEnd=target.replace(period,'')
    return unquoted ? facts.filter(fact=>fact.replace(period,'')===withoutEnd) : []
  }
  const candidates=facts.filter(fact=>matches(target,fact))
  return old ? candidates.filter(fact=>Boolean(replaceableValue(fact,old,target))) : candidates
}

function existingValue(fact: string, old: string) {
  const value=old.replace(/^(?:使用|用)\s*/u,'')
  if (!value) return
  if (/^[a-z\d][a-z\d_+#.-]*$/iu.test(value)) {
    const match=[...fact.matchAll(/[a-z\d][a-z\d_+#-]*/giu)].filter(token=>token[0]===value)
    return match.length===1 && match[0] ? {index:match[0].index,length:value.length} : undefined
  }
  const index=fact.indexOf(value)
  if (index>=0 && fact.indexOf(value,index+value.length)===-1) return {index,length:value.length}
  return undefined
}

function replaceableValue(fact: string, old: string, subject: string) {
  const value=existingValue(fact,old)
  if (value && matches(subject,fact.slice(0,value.index)+' '+fact.slice(value.index+value.length))) return value
  return undefined
}

function verifiedReplacement(request: ChangeRequest, fact: string) {
  const {exact,target,old,next}=request
  if (!next?.trim() || next.length>1000 || !safeMemoryText(next) || originalText({text:next})!==next) return
  if (exact || matches(target,next)) return next
  if (old) {
    const value=replaceableValue(fact,old,target)
    if (value) return fact.slice(0,value.index)+next+fact.slice(value.index+value.length)
    return
  }
  // A topic-only correction may replace the value after an exact subject.
  const prefix=fact.slice(0,target.length)
  if (prefix.toLowerCase()!==target.toLowerCase() || !fact.slice(target.length).replace(period,'')) return
  const linkingWord=/^(?:是|为|使用|用|采用|\s+is\s+|\s+are\s+|\s+uses?\s+)/iu.exec(fact.slice(target.length))?.[0] || ''
  return prefix+linkingWord+next+(fact.match(period)?.[0] || '')
}

export function parseManagement(query: string, memory: string): MemoryPlan | undefined {
  const input=requests(query)
  if (!input) return
  const facts=[...memoryBullets(memory).facts.values()]
    .map((raw,index)=>memoryFact(raw,index)?.text)
    .filter(fact=>safeMemoryText(fact))
  const plan: MemoryPlan={changes:[],withdrawals:[],additions:[...new Set(input.additions)],status:undefined,
    requestedActions:[...new Set(input.changes.map(change=>change.action))]}
  const selected=new Map<string, MemoryChange>(), conflicts=new Set<string>()
  for (const request of input.changes) {
    const candidates=findFacts(facts,request)
    const fact=candidates[0]
    if (!fact || candidates.length!==1 || input.kept.some(kept=>matches(kept,fact))) {
      if (candidates.length) plan.status='ambiguous'
      else {
        plan.status ??= 'not_found'
        if (request.action==='forget' && request.exact && safeMemoryText(request.target) &&
            !input.kept.some(kept=>matches(kept,request.target))) plan.withdrawals.push(request.target)
      }
      continue
    }
    const replacement=request.action==='replace' ? verifiedReplacement(request,fact) : undefined
    if (request.action==='replace' && !replacement) {
      plan.status ??= 'not_found'
      continue
    }
    const change={action:request.action,fact,...(replacement!==undefined && {replacement})}
    const previous=selected.get(fact)
    if (previous && (previous.action!==change.action || previous.replacement!==change.replacement)) {
      conflicts.add(fact)
      plan.status='ambiguous'
    } else {
      selected.set(fact,change)
      aliases.set(change,[request.next,request.full,request.full?.replace(period,'')].filter((value): value is string=>!!value))
    }
  }
  plan.changes=[...selected.values()].filter(change=>!conflicts.has(change.fact))
  return plan
}

export function resolveChange(plan: MemoryPlan | undefined, args: Record<string, unknown>) {
  if (!args || typeof args!=='object' || Array.isArray(args)) return
  const {action,fact,replacement,...extra}=args
  if (Object.keys(extra).length) return
  const change=plan?.changes.find(candidate=>candidate.action===action && candidate.fact===fact)
  if (!change) return
  if (change.replacement===replacement ||
      typeof replacement==='string' && aliases.get(change)?.includes(replacement)) return change
  return undefined
}
