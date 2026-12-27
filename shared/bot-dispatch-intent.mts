import { agentCatalog } from './agent-catalog.mts'
import type { NamedEntity } from './renderer-models.mts'

export const dispatchModes = ['task', 'handoff', 'review', 'question'] as const
export type DispatchMode = typeof dispatchModes[number]
export function isDispatchMode(value: unknown): value is DispatchMode {
  return dispatchModes.some(mode => mode === value)
}

export function validSelectionReason(value: unknown): value is string | undefined {
  return value===undefined || typeof value==='string' && !!value.trim() && value.length<=240 && !/[\r\n\0]/u.test(value)
}

export interface DispatchIntent {
  targetIds: string[]
  mode: DispatchMode | null
  chooseTargets?: boolean
  provider?: string
  error?: string
}
type Recipients = {ids: string[]; tail: string; error?: never} | {error: string; ids?: never; tail?: never}

const quotedText = /^[\t ]*>.*$/gm
const quotedSpans = /```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|“[^”]*(?:”|$)|"[^"\n]*(?:"|$)|‘[^’]*(?:’|$)|(?<!\w)'[^'\n]*(?:'|$)/gu
const negative = /(?:不要|不必|不用|无需|禁止|(?<!分)别|暂缓|取消)[^，,。！？!?；;：:\n]{0,20}(?:派(?:给|发|工|活)|委派|分派|交给|分配|委托|接手|接管|审查|审阅|咨询|提问|选择|执行|开始)|(?:\bdo not\b|\bdon['’]t\b|\bnever\b|\bwithout\b)\s+(?:actually\s+)?(?:delegate|assign|dispatch|ask|review|hand\s*off|take over|choose|consult)\b/iu
// A task brief may itself discuss forbidden actions. Only an explicit reversal
// of the dispatch (outside quotations) overrides an affirmative header.
const explicitCancellation = /(?:取消|撤销|暂停|暂缓)(?:本次|此次|这个|这次|上述|上述的)(?:的)?(?:派工|派发|委派|分配|交接|审查|咨询|指令|任务)|(?:先别|先不要|暂不)(?:实际)?(?:执行|派工|派发)|(?:不要|别)(?:真的|实际|再)(?:派给|派工|派发|分配|执行)|等我确认(?:再|后|[。，,！!]|$)|\b(?:cancel|hold|withdraw) (?:this|the current|the above) (?:assignment|dispatch|handoff|request)\b|\b(?:do not|don['’]t) actually (?:send|dispatch|delegate|assign)\b/iu
const cnAssign = /^(?:[把将][^，,。！？!?；;：:\n]*?|(?:(?:分别|同时|正式|直接|重新|再)\s*)*)(?:移交|交接|派工|派发|分派|委派|分配|转交|指派|交|派)(?:任务|工作)?给\s*/u
const enAssign = /^(?:delegate|assign|dispatch|hand off|hand over|transfer)\b[^.!?;:\n]*?\bto\s+/iu
const askRecipient = /^(?:给|为|向|找|让|叫|委托|安排|问问|问一下|问|咨询|请教|询问|(?:ask|have|instruct|consult)\s+)\s*/iu
const selectRecipient = /^(?:(?:自行|自己)?(?:选择|挑选)(?:一个|一位|一名)?(?:合适的|适合的)\s*(?:Bot\b|机器人)\s*(?:来|去)?|(?:choose|select)\s+(?:a|the)\s+suitable\s+bot\s+to\s+)/iu
const listSeparator = /^\s*(?:、|和|与|以及|及|＆|&|[,，](?:\s*and\b)?|\band\b)\s*/iu

function rejected(error: string): DispatchIntent {
  return {targetIds:[],mode:null,error}
}

function readRecipients(text: string, names: string[], byName: Map<string,[string,...string[]]>, mentioned: Set<string>): Recipients {
  const slots = []
  let tail = text.trimStart()
  for (;;) {
    const spelled = tail.replace(/^[@＠]/u,'')
    const tagged = spelled !== tail
    const name = names.find(name => spelled.startsWith(name) &&
      !(/[\w-]$/.test(name) && /^(?:[\w-]|\.[\w-])/.test(spelled.slice(name.length))))
    if (!name) {
      if (tagged) return {error:'请选择可用的接单 Bot。'}
      break
    }
    slots.push({name,tagged})
    tail = spelled.slice(name.length).trimStart()
    if (/^(?:的|['’]s\b)/u.test(tail)) return {ids:[],tail}
    const separator = listSeparator.exec(tail)
    if (!separator) break
    tail = tail.slice(separator[0].length)
  }

  // A picker binding is an ID, and two Bots may have the same display name.
  // Assign their IDs in picker order only when every named slot is accounted for.
  const ids: string[] = []
  const remaining = new Map<string,string[]>()
  for (const {name,tagged} of slots) {
    const matches = byName.get(name)
    if (!matches) return {error:'请选择可用的接单 Bot。'}
    if (matches.length === 1) {
      ids.push(matches[0])
      continue
    }
    if (!remaining.has(name)) {
      const bound = [...mentioned].filter(id => matches.includes(id))
      if (bound.length !== slots.filter(slot => slot.name===name).length)
        return {error:'接单 Bot 的名字相同，请从名单中逐一选择。'}
      remaining.set(name,bound)
    }
    if (!tagged) return {error:'接单 Bot 的名字相同，请用 @ 选择接单人。'}
    const id = remaining.get(name)?.shift()
    if (!id) return {error:'接单 Bot 的名字相同，请从名单中逐一选择。'}
    ids.push(id)
  }
  return {ids,tail}
}

const handoffAction = /^(?:接管|接手|全权负责|take over\b|take ownership\b)/iu
const reviewAction = /^(?:审查|审阅|审核|评审|复核|review\b|audit\b)/iu
const questionAction = /^(?:咨询|请教|提问|征求意见|提供意见|给出建议|for\s+(?:input|advice|feedback)\b|(?:give|provide)\s+(?:advice|input|feedback)\b|(?:about|whether|what|who|where|how|why|when)\b)/iu
const assignAction = /^(?:分配|派发|处理|完成|负责)(?:以下|这项|这个)?(?:子任务|任务|工作)|^(?:handle|complete)\s+(?:the\s+)?(?:following\s+)?(?:subtask|task)\b/iu

const namedAgents = agentCatalog.flatMap(({id,label})=>[id,label].map(name=>({id,name:name.toLowerCase()})))
  .sort((a,b)=>b.name.length-a.name.length)

// Only a provider directly attached to the requested action is binding. Do
// not infer it from file names, a task brief, quotes or the rest of a chat.
function readAction(tail: string) {
  const prefix = /^(?:(?:使用|用)\s*|(?:to\s+)?(?:use|using|with)\s+)/iu.exec(tail)
  if (!prefix) return {action:tail}
  const rest = tail.slice(prefix[0].length)
  const lower = rest.toLowerCase()
  const agent = namedAgents.find(({name})=>lower.startsWith(name) && !/^[\w-]/u.test(rest.slice(name.length)))
  if (!agent) return {action:tail}
  return {action:rest.slice(agent.name.length).trimStart(),provider:agent.id}
}

function actionMode(tail: string): DispatchMode | undefined {
  const action = tail.replace(/^(?:(?:负责|来|去|独立|只读|帮我)\s*|(?:to|independently|read[- ]only)\s+)+/iu,'')
  if (handoffAction.test(action) || /^负责(?:到底|[，,。.!！]|$)/u.test(tail)) return 'handoff'
  if (reviewAction.test(action)) return 'review'
  if (questionAction.test(action)) return 'question'
  return undefined
}

function directedMode(head: string, tail: string): DispatchMode {
  const action = actionMode(tail)
  if (action) return action
  if (/^(?:hand (?:off|over)|transfer)\b/i.test(head) || /(?:移交|交接)(?:任务|工作)?给/u.test(head)) return 'handoff'
  if (/\b(?:review|audit)\s+(?:task\s+)?to\b|(?:审查|审阅|评审|复核)(?:任务|工作)?(?:分别)?(?:分配|交|派|委派)给/iu.test(head)) return 'review'
  return 'task'
}

function parseClause(clause: string, read: (value: string) => Recipients): DispatchIntent | undefined {
  const text = clause.trim().replace(/^(?:(?:另外|然后|再请|麻烦|请你|请(?!教|问(?!问|一下))|你|帮我|现在|正式|直接)\s*|(?:please|then)\s+)*/iu,'')
  if (/(?:还是|(?:可能|也许|或许)(?:会)?(?:更好|更合适)|(?:之前|以前)先|(?:啥|什么)意思|[吗么][？?]?\s*$|\bor\b.*\?|^have\b.*\?)/iu.test(text)) return

  const select = selectRecipient.exec(text)
  if (select) {
    const {action,provider} = readAction(text.slice(select[0].length).trimStart())
    const mode = actionMode(action) || (assignAction.test(action) ? 'task' : null)
    if (mode && !/[？?]\s*$/u.test(text)) return {targetIds:[],mode,chooseTargets:true,...(provider && {provider})}
    return
  }

  const direct = cnAssign.exec(text) || enAssign.exec(text)
  const request = direct || askRecipient.exec(text)
  if (!request && !/^(?:请|麻烦)/u.test(clause.trimStart())) return
  const head = request?.[0] ?? ''
  if (/(?:怎么|如何|是否|不(?:再)?(?:派|交|委|分|转|指))/u.test(head)) return
  const {ids,tail,error} = read(text.slice(head.length))
  if (error !== undefined) return rejected(error)
  if (!ids.length || /^(?:[？?]|或者|或是|or\b|不要|不必|先别|not\s+to\b)/iu.test(tail)) return
  const {action,provider} = readAction(tail)
  const target = {targetIds:ids,...(provider && {provider})}
  if (direct) return {...target,mode:directedMode(head,action)}

  // Bare questions about the act of delegating are different from instructions
  // to calculate or evaluate a question.
  if (/[？?]\s*$/u.test(text) && !/^(?:来|去|独立|帮我)?(?:计算|判断|评估|回答|核算|解答|分析|研究)/u.test(tail)) return
  let mode = actionMode(action)
  if (!request && !mode) return
  if (/^(?:问|咨询|请教|询问|consult\b)/iu.test(head)) mode = 'question'
  if (/^[给为向找]/u.test(head) && !mode &&
      !/^(?:派(?:个|一[个份项])?(?:活|工|任务)|(?:派发|分配|指派)(?:一[个份项])?(?:任务|工作))/u.test(tail)) return
  return mode || tail.trim() ? {...target,mode:mode || 'task'} : undefined
}

function readInstruction(text: string, candidates: readonly NamedEntity[], mentionedBotIds: string[], ownerName: string): DispatchIntent[] {
  if (typeof text !== 'string' || !text.trim()) return []
  let instruction = text.replace(quotedText,' ').replace(quotedSpans,'〈引文〉').trim()
  if (ownerName) {
    const address = new RegExp('^(?:(?:请|麻烦|please)\\s*)?[@＠]?' + RegExp.escape(ownerName) + '(?=[\\s，,:：]|请|把|给|让)[\\s，,:：]*','iu')
    instruction = instruction.replace(address,'')
  }
  // A colon starts the brief. References inside it cannot grant more targets.
  const briefStart = instruction.search(/[:：]/u)
  const head = briefStart < 0 ? instruction : instruction.slice(0,briefStart)
  const brief = briefStart < 0 ? '' : instruction.slice(briefStart+1)
  const cancelAt = head.search(negative)
  const cancelled = cancelAt >= 0 || /等我确认/u.test(head) || explicitCancellation.test(brief)
  const clauses = (cancelAt < 0 ? head : head.slice(0,cancelAt)).split(/[。!！；;\n]|\.(?=\s|$)|(?<=[?？])|[,，]\s*(?=另外|然后|再请|then\b)/iu)
  const byName = new Map<string,[string,...string[]]>()
  for (const {id,name} of candidates) {
    if (!name) continue
    const ids = byName.get(name)
    if (ids) ids.push(id)
    else byName.set(name,[id])
  }
  const names = [...byName.keys()].sort((a,b) => b.length - a.length)
  const mentioned = new Set(mentionedBotIds)
  const read = (tail: string) => readRecipients(tail,names,byName,mentioned)
  const commands = []
  for (const clause of clauses) {
    if (!clause.trim()) continue
    const command = parseClause(clause,read)
    if (!commands.length && !command) return []
    if (command) commands.push(command)
  }
  if (commands.length && cancelled) return [rejected('派工指令中含有撤销或暂缓执行的要求，请确认后重新派工。')]
  return commands
}

export function botDispatchIntent(text: string, candidates: readonly NamedEntity[], mentionedBotIds: string[] = [], ownerName = ''): DispatchIntent {
  const commands = readInstruction(text,candidates,mentionedBotIds,ownerName)
  const empty = {targetIds:[],mode:null}
  const [first] = commands
  if (!first) return empty
  const invalid = commands.find(command => command.error)
  if (invalid) return invalid
  if (commands.some(command => command.mode !== first.mode || command.provider !== first.provider || Boolean(command.chooseTargets) !== Boolean(first.chooseTargets)))
    return {...empty,error:'请将不同的派工方式分开发送。'}
  if (first.chooseTargets) return first
  const targetIds = [...new Set(commands.flatMap(command => command.targetIds))]
  if (targetIds.length > 1 && first.mode !== 'task')
    return {...empty,error:'接管、审查和咨询每次只能指定一个 Bot。'}
  return {targetIds,mode:first.mode,...(first.provider && {provider:first.provider})}
}

// Compatibility for older callers that inspect names only. New routes must use
// the typed result above so an ambiguous or mixed-mode request cannot execute.
export function privateDispatchTargets(text: string, candidates: readonly NamedEntity[], mentionedBotIds: string[] = [], ownerName = '') {
  const commands = readInstruction(text,candidates,mentionedBotIds,ownerName)
  return commands.some(command => command.error) ? [] : [...new Set(commands.flatMap(command => command.targetIds))]
}

// The addressee of “@Lead ask @QA …” is Lead. Only the coordinator
// receives the user turn; the tool creates QA's tracked work afterwards.
export function groupDispatchIntent(text: string, members: readonly NamedEntity[], bindings: string[],
  defaultBotId?: string) {
  const leading = text.trimStart().replace(/^[@＠]/u,'')
  const named = members.filter(m=>m.name && leading.startsWith(m.name) &&
    /^(?:[\s,，:：]|请|把|让|给)/u.test(leading.slice(m.name.length)))
  const longest = Math.max(0,...named.map(m=>m.name.length))
  const matches = named.filter(m=>m.name.length===longest)
  const first = matches.length===1 ? matches[0] : matches.find(m=>bindings.includes(m.id))
  const intent = botDispatchIntent(text,members,bindings,first?.name)
  if (!intent.mode) return {intent}
  const extras = bindings.filter(id=>!intent.targetIds.includes(id))
  const coordinator = first?.id || (extras.length===1 ? extras[0] : defaultBotId)
  if (!coordinator || !members.some(m=>m.id===coordinator) || intent.targetIds.includes(coordinator) ||
      extras.some(id=>id!==coordinator))
    return {intent:rejected('请在开头 @ 一位本群发起者，再指定其他接单成员。')}
  return {intent,coordinator}
}
