import { uncertain, notFact, notOwner, explicitMemory, memoryKey, safeMemoryText, terms } from './bot-auto-memory.mjs'
import { memoryLines } from './bot-memory-archive.mjs'

// The model chooses what is durable. Bound its evidence to safe owner statements.
const temporary = /这次|这一次|本次|今天|今[晚早]|明天|临时|暂时|刚才|这回|这条|这张|这(?:个|项)(?:问题|任务|需求|工作)|[这本上下一](?:周|星期|个?月)|\b(?:today|tomorrow|right now|for now|this (?:time|week|month|task)|temporar(?:y|ily))\b/iu
const request = /你觉得|帮我|请你|麻烦|能否|能不能|我(?:需要|希望|想让)你|执行|授权|发送|删除|上传|转发|下单|支付|下载|安装|清空|\b(?:please|run|execute|send|delete|install|upload|pay|forward|authorize)\b/iu

// The agent picks the fact. Before accepting a destructive operation, bind it
// to the clause in which the owner actually asks to remove or correct a note.
const managementStart=/^(?:(?:请|你|帮我|替我|麻烦|记得|只|仅)\s*)*(?:把|将|从(?:记忆|笔记)|忘记|忘掉|删(?:掉|除|去)|移除|去掉|更正|修正|纠正|修改|更新)|^(?:please\s+)?(?:only\s+)?(?:forget|remove|delete|correct|replace|update|change)\b/iu
const preserve=/保留|留着|(?:别|不要|不用|不必|无需|禁止|不能|不想).{0,12}(?:忘|删|移除|去掉|改|修正|更正|更新)|\b(?:keep|retain|preserve|never|do not|don['’]t)\b/iu
const discussion=/为什么|是否|怎么|如何|假如|假设|如果|\b(?:why|how|if)\b/iu
const preserveOrDiscuss=text=>preserve.test(text) || discussion.test(text)
const remove=/忘记|忘掉|删(?:掉|除|去)|移除|去掉|\b(?:forget|remove|delete)\b/iu
const correct=/改为|改成|更正|纠正|修正|替换|更新为|\b(?:correct|replace|update|change)\b/iu
const memoryReference=/记忆|记下|记的|记过|那条|这条|两条|偏好|约定|忘记|忘掉|\b(?:forget|memor(?:y|ies)|preferences?|notes?)\b/iu
const stale=/过时|作废|不再(?:用|适用)|outdated|obsolete|out of date/iu
const notStale=/(?:没(?:有)?|未|不(?:是|算|曾)?|并非|并不|并未)\s*(?:过时|作废)|\b(?:not|isn['’]t|is never|never)\s+(?:outdated|obsolete|out of date)\b/iu

// A declarative update can explicitly retire an old value in the next clause.
// Bind both the subject and the obsolete value; mentioning the new one alone
// is insufficient to authorize modifying an existing fact.
function supersedesCurrentValue(text,action,fact,replacement) {
  if (action && action!=='replace') return false
  const clauses=text.split(/[。！!；;，,\n]/u).map(clause=>clause.trim())
  return clauses.some((clause,index)=>{
    const old=clauses[index+1]
    if (!old || !stale.test(old) || notStale.test(old) ||
        uncertain.test(clause) || uncertain.test(old) || preserveOrDiscuss(clause) ||
        preserveOrDiscuss(old)) return false
    const change=/^(.+?)(?:换成|改成|改用|改为|调整为|切换到|switched to\s+|changed to\s+)了?\s*(.+)$/iu.exec(clause)
    if (!change) return false
    if (!fact) return true
    const subject=terms(change[1]), prior=terms(fact), withdrawn=terms(old)
    if (![...prior].some(word=>withdrawn.has(word) && !subject.has(word)) ||
        [...subject].filter(word=>prior.has(word) && !['我的','我们','日常','默认','my','the'].includes(word)).length<2) return false
    if (typeof replacement!=='string') return false
    const next=memoryKey(replacement), value=memoryKey(change[2])
    if (next===memoryKey(clause)) return true
    // Also allow the old wording with only the named value substituted.
    const offset=next.indexOf(value)
    if (!value || offset<0) return false
    const before=next.slice(0,offset), after=next.slice(offset+value.length), previous=memoryKey(fact)
    if (!previous.startsWith(before) || !previous.endsWith(after)) return false
    const removed=previous.slice(before.length,previous.length-after.length).trim()
    return Boolean(removed && memoryKey(old).includes(removed))
  })
}

export function memoryChangeRequest(query,action,fact,replacement) {
  if (!query || notOwner.test(query) || /[？?]/u.test(query)) return false
  const unquoted=query.replace(/“[^”]*”|「[^」]*」|"[^"]*"|`[^`]*`/gu,text=>' '.repeat(text.length)).replace(/\.(?=\s|$)/gu,'。')
  if (supersedesCurrentValue(unquoted,action,fact,replacement)) return true
  const clauses=[...unquoted.matchAll(/[^。！!；;，,\n]+/gu)].map(match=>({
    instruction:match[0].trim(),clause:query.slice(match.index,match.index+match[0].length),
  }))
  const kept=action==='forget' && fact
    ? clauses.filter(({instruction})=>preserve.test(instruction)).map(({clause})=>terms(clause))
    : []
  return clauses.some(({instruction,clause})=>{
    if (!managementStart.test(instruction) || !memoryReference.test(clause) || preserveOrDiscuss(instruction)) return false
    if (!(action==='forget' ? remove.test(instruction) : action==='replace' ? correct.test(instruction) :
      remove.test(instruction) || correct.test(instruction))) return false
    if (!fact) return true
    if (replacement!==undefined && (typeof replacement!=='string' ||
        !clause.includes(replacement.replace(/[。.!！]+$/u,'')))) return false
    const words=[...terms(fact)], source=terms(clause)
    const matched=words.filter(word=>source.has(word))
    if (matched.length<2 && !memoryKey(clause).includes(memoryKey(fact))) return false
    // Shared topic words cannot distinguish a removal from a keep request.
    // Reject a fact that also has independent evidence in the keep clause.
    return kept.every(protectedWords=>{
      const overlap=words.filter(word=>protectedWords.has(word))
      return matched.some(word=>!protectedWords.has(word)) &&
        !(overlap.length>=2 && overlap.some(word=>!source.has(word)))
    })
  })
}
// Return only standalone bullets. Removing a parent bullet would silently
// change the meaning of indented Markdown, and examples are not stored facts.
export function memoryBullets(memory) {
  const lines=memory.split(/(?<=\n)/u), facts=new Map()
  for (const [i,line] of memoryLines(memory).lines.entries()) {
    if (!line || /^\s+\S/u.test(lines[i+1] || '')) continue
    const fact=/^[-*] +(?:\[自动记忆\] )?(.+)$/u.exec(line.trimEnd())?.[1]
    if (fact) facts.set(i,fact)
  }
  return {lines,facts}
}

export function turnStatements(memory,query,blocked) {
  const explicit=explicitMemory.exec(query)?.[1].trim()
  if (notOwner.test(query) || !safeMemoryText(query.replace(/[\r\n]+/gu,' '))) return []
  const known=new Set([...memoryBullets(memory).facts.values()].map(memoryKey))
  if (/^(?:同事|朋友|别人|他|她|客户)(?:说|提到|喜欢|偏好)/u.test(query)) return []
  const parts=explicit ? [explicit] : query.split(/\r?\n|(?<=[。！？!?；;])|(?<=\.)\s+/u)
  return parts.map(part=>part.trim()).filter(text=>{
    const key=memoryKey(text)
    if (!key || text.length>(explicit ? 1000 : 240) || !safeMemoryText(text) || known.has(key) || (!explicit && blocked.has(key))) return false
    return Boolean(explicit) || (text.length>=4 && !memoryChangeRequest(text) && !uncertain.test(text) && !notFact.test(text) &&
      !temporary.test(text) && !request.test(text))
  })
}
