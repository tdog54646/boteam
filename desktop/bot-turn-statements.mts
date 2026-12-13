import { uncertain, notFact, notOwner, explicitMemory, memoryKey, safeMemoryText } from './bot-auto-memory.mts'
import { isMemoryDirective, memoryBullets } from './bot-turn-management.mts'

export { memoryBullets }

// The model chooses what is durable from eligible sentences in the owner turn.
const temporary = /这次|这一次|本次|今天|昨天|今[晚早]|昨晚|明天|临时|暂时|刚才|这回|(?:这|本)(?:条|张|份|封)|这(?:个|项)(?:问题|任务|需求|工作|文件|附件)|(?:我|刚才)(?:发|传)的附件|抽空|有空|找时间|[这本上下一](?:周|星期|个?月)|\b(?:today|yesterday|tomorrow|right now|for now|when you have (?:time|a chance)|this (?:time|week|month|task|report|document|file|message|attachment)|the attached (?:report|document|file|spreadsheet|invoice|email)|temporar(?:y|ily))\b/iu
const standing = /以后|今后|往后|之后|后续|从现在起|每(?:次|逢)|默认|一律|长期|\b(?:always|by default|from now on|going forward|each time|every time)\b/iu
const recurringObjects = /^(?:please\s+)?(?:(?:format|write|present|summarize|translate)\s+all future\b|use\b[^.!?]{1,70}\bfor all future\b)/iu
const request = /你觉得|帮我|请你|麻烦|能否|能不能|我(?:需要|希望|想让)你|\b(?:please|can you|could you|would you)\b|^(?:看一下|看一眼|总结|概括|分析|检查|给我|列出|翻译|重写|整理|打开|读一下|show\b|check\b|review\b|summarize\b|read\b|open\b|translate\b|analyze\b|list\b|rewrite\b|format\b)/iu
const action = /执行|授权|发送|删除|上传|转发|下单|支付|下载|安装|清空|\b(?:run|execute|send|delete|install|upload|pay|forward|authorize)\b/iu
const thirdParty = /^(?:我的?|我们(?:的)?|有个|一位)?(?:同事|朋友|别人|他|她|客户)(?:[^，。；]{0,12})(?:说|提到|告诉|喜欢|偏好|要求|希望)|^(?:(?:my|our|a|the)\s+)?(?:colleague|coworker|friend|customer|client|he|she|they)\b.{0,36}\b(?:said|says|told|mentioned|prefers?|likes?|wants?|asked)\b/iu
const roleAssignmentZh = /^(?:(?:请|以后|今后|往后|从现在起|现在|始终|一直|，)\s*){0,5}(?:你\s*(?:(?:以后|今后|往后|现在|始终|一直)\s*){0,2}(?:担任|扮演|作为|充当|把自己设为|(?:是|做|成为)(?:我的|我们的|一[名个位]))|(?:担任|扮演|作为|充当|成为)(?:我的|我们的|一[名个位]))/u
const roleAssignmentEn = /^(?:(?:please|you should|you must|always|from now on|going forward)\s+){0,4}(?:(?:act|answer|respond|work|serve) as (?:my|our|an?|the)\b|be (?:my|our)\b|you are (?:my|our|an?)\b|(?:set|change|update|revise) your (?:role|identity|tone|workflow)\b)/iu
const roleEditZh = /(?:修改|改变|调整|重设|设定|改)(?:一下)?你的?(?:角色|工作方式|语气|职责|身份)|^你的(?:角色|身份|职责|工作方式|语气)(?:是|要|改成|设为)/u

export function eligibleOwnerStatements(query: string) {
  const explicit=explicitMemory.exec(query)?.[1]?.trim()
  if (notOwner.test(query) || !safeMemoryText(query.replace(/[\r\n]+/gu,' '))) return []
  return (explicit ? [explicit] : sentenceParts(query))
    .filter(text=>isMemoryStatement(text,Boolean(explicit),explicit ? 1000 : 240))
}

function sentenceParts(text: string) {
  return text.split(/\r?\n|(?<=[。！？!?；;])|(?<=\.)\s+/u).map(part=>part.trim())
}

// Match the original words first (including existing version digests).
// A semicolon can also be a separator, absent from the owner's forget request.
export function withoutWithdrawals(text: string, withdrawn: (fact: string) => boolean) {
  if (!text) return ''
  const explicit=explicitMemory.exec(text)?.[1], body=explicit || text
  const removed=(part: string)=>withdrawn(part) || (/[；;]$/u.test(part) && withdrawn(part.slice(0,-1).trimEnd()))
  if (removed(body)) return ''
  const parts=sentenceParts(body).filter(Boolean)
  if (parts.length<2) return text
  const kept=parts.filter(part=>!removed(explicitMemory.exec(part)?.[1] || part))
  if (!kept.length) return ''
  if (kept.length===parts.length) return text
  const remaining=kept.join(' ')
  if (explicit) return text.slice(0,-body.length)+remaining
  // Removing context must not turn an ordinary sentence into a command.
  return explicitMemory.test(remaining) ? '' : remaining
}

function excludedSubject(text: string) {
  return temporary.test(text) || thirdParty.test(text) || roleAssignmentZh.test(text) ||
    roleAssignmentEn.test(text) || roleEditZh.test(text)
}

export function excludedOwnerStatements(query: string) {
  return sentenceParts(query).filter(excludedSubject)
}

export function isMemoryStatement(text: string, explicit=false, maxLength=1000) {
  if (!memoryKey(text) || text.length>maxLength || !safeMemoryText(text) ||
      notOwner.test(text) || excludedSubject(text) || isMemoryDirective(text)) return false
  if (explicit) return true
  return text.length>=4 && !uncertain.test(text) &&
    !notFact.test(text) && !action.test(text) && (!request.test(text) || standing.test(text) || recurringObjects.test(text))
}

// Match only an unqualified general reporting format. Topic, frequency,
// exceptions and other content must remain separate facts.
const reportingFormatZh = /^(?:(?:主人|用户)(?:要求|偏好):?(?:[a-z][a-z0-9_-]{0,24})?)?(?:请|你|以后|今后|往后|帮我|把){0,6}(?:所有的?|每次的?)?(?:(?:向|为)(?:我|主人|用户))?汇报(?:时)?(?:都)?(?:须|要|必须|应)?(?:一律|默认|统一)?(?:请)?(?:采用|使用|用|写成|以|格式[是为]?)(表格|列表)(?:形式|格式)?$/u
const reportingFormatEn = /^(?:please\s+)?(?:always\s+)?(?:use|write|format|present)\s+(?:all(?: future)? |every |your |my )?(?:reports?|reporting)\s+(?:as|in)\s+(?:a\s+)?(tables?|lists?)$|^(?:please\s+)?(?:always\s+)?use\s+(?:a\s+)?(tables?|lists?)\s+for\s+(?:all(?: future)? |every |your |my )?(?:reports?|reporting)$/u
const reportingFormats: Record<string, string> = {表格:'table',列表:'list',table:'table',tables:'table',list:'list',lists:'list'}

export function preferenceKey(text: string) {
  const key=memoryKey(text)
  const zh=reportingFormatZh.exec(key.replace(/\s+/gu,''))
  const en=reportingFormatEn.exec(key)
  const format=reportingFormats[zh?.[1] || en?.[1] || en?.[2] || '']
  return format ? '\0report-format:'+format : key
}

export function turnStatements(memory: string, query: string, blocked: Iterable<string>) {
  const explicit=explicitMemory.test(query)
  const known=new Set([...memoryBullets(memory).facts.values()].map(preferenceKey))
  const suppressed=explicit ? new Set<string>() : new Set([...blocked].map(preferenceKey))
  return eligibleOwnerStatements(query).filter(text=>{
    const key=preferenceKey(text)
    if (known.has(key) || suppressed.has(key)) return false
    known.add(key)
    return true
  })
}
