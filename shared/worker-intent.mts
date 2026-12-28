import { addressableText, constraintText, resolveMentions } from './member-addressing.mts'
import { workReferences } from './work-references.mts'
import type { NamedEntity } from './renderer-models.mts'

// Manager turns only constrain execution. No task verbs, skills, target
// ranking, write intent or continuity decisions enter the manager path.
const executorNames=['codex','claude','antigravity']
const serial=/(?:不要|不许|禁止|无需|不必|(?<!分)别)\s*(?:并行|分阶段)|\b(?:do not|don't|never)\s+(?:run|work|investigate|test) in parallel/iu
const denied=/(?:不要|禁止|不许|不必|不得|(?<!分)别|无需|不用|do not|don't|never|without|no)\s*(?:(?:再|使用|启动|启用|派|创建|委派|给|调用|用|让|开|开启|受管|其他|任何|新的?|start|use|launch|create|run|spawn|a|any|new|managed)\s*){0,8}(?:worker|子智能体|子代理|sub-?agent|codex|claude|antigravity)/iu

function references(prose:string) {
  const refs=new Set<string>()
  for (const match of prose.matchAll(/(?:\b(pr|issue)|事项)\s*#\s*([1-9]\d{0,11})\b/giu))
    refs.add((match[1]?.toLowerCase() ?? 'item')+':'+match[2])
  return {workRef:refs.size===1?[...refs][0]:undefined,multiple:refs.size>1}
}

// Only a direct single-provider instruction locks all steps. A comparison,
// a quoted example, or different providers per step is for the model.
function directiveClauses(text:string) {
  // Positive routing limits have to be instructions, never alternatives or
  // questions. Apply hard refusals separately to the entire original prose.
  return text.split(/[，。！,!:：;；\n]/u).map(part=>part.trim()).filter(part=>
    !!part && !['是否','还是','或者','？','?',' or '].some(word=>part.includes(word)) &&
    !['比较','对比','解释','should ','can ','could ','would ','compare ','explain '].some(q=>part.startsWith(q)))
}

function executorLock(text:string) {
  const providers=executorNames.filter(name=>text.includes(name))
  if (providers.length!==1) return
  const commands=['使用','用','启动','调用','让','交给','use ','start ','ask ','run ','delegate to ']
  for (const clause of directiveClauses(text)) {
    const instruction=clause.trim().replace(/^(?:[@＠]\S+\s+)?(?:请你|请|please )?\s*/u,'')
    const command=commands.find(c=>instruction.startsWith(c))
    if (command && instruction.slice(command.length).trimStart().split(/[^\w-]/u,1)[0]===providers[0]) return providers[0]
  }
  return undefined
}

// Freshness only vetoes reuse. Ignore adjectives attached to inputs ("new
// logs") and references to someone else's session ("logs from another thread").
function requiresReuse(clause:string) {
  const request=clause.replace(/^(?:[@＠]\S+\s+)?(?:请你|请|please )?\s*/u,'')
  const verbs=['只用','仅用','继续使用','继续用','使用','用','复用','沿用','让','reuse ','use ','continue with ','continue ','stay with ']
  const verb=verbs.find(v=>request.startsWith(v))
  if (!verb) return false
  const rest=request.slice(verb.length).trimStart()
  const same=['同一个','同一位','同一','原来的','原来那位','原有的','原','之前的','the same ','the original ','the existing ']
    .find(word=>rest.startsWith(word))
  if (!same && !['复用','沿用','reuse '].includes(verb)) return false
  const target=rest.slice(same?.length ?? 0).trimStart()
  return sessionNames.some(name=>target.startsWith(name))
}

function isolatedSession(text:string) {
  if (['盲审','换个人','换一个人','找其他人','blind review','blind-review'].some(s=>text.includes(s))) return true
  let stripped=text.replaceAll('read only','readonly').replaceAll('claude code','claude')
  for (const label of ['只读','独立','原生','受管'])
    stripped=stripped.replaceAll(label+'的',' ').replaceAll(label,' ')
  const qualifiers=['read-only','readonly','native','managed','independent',...executorNames]
  const simplified=stripped.split(/\s+/u).filter(s=>!qualifiers.includes(s)).join(' ')
  for (const match of simplified.matchAll(/workers?\b|(?:sub-?)?agents?\b|executor\b|session\b|thread\b|conversation\b|context\b|子智能体|子代理|执行者|执行人|会话|线程|对话|上下文/gu)) {
    const prefix=simplified.slice(Math.max(0,match.index-60),match.index).trimEnd()
    const words=prefix.split(' ')
    if (['fresh','new','different','another','separate'].includes(words.at(-1) ?? '')) {
      words.pop()
      if (words.at(-1)==='a') words.pop()
      if (!words.length || ['use','start','ask','launch','create','open','spawn','in','to'].includes(words.at(-1)!)) return true
    }
    const head=prefix.replace(/(?:一?个)?\s*的?$/u,'').trimEnd()
    if (['重新开','另开','新开','新建','换','换成'].some(c=>head.endsWith(c))) return true
    for (const adjective of ['全新','新','另一','其他']) {
      if (!head.endsWith(adjective)) continue
      const before=head.slice(0,-adjective.length).trimEnd()
      if (!before || ['让','请','用','找','给','由','在','开','开启','启动','创建','切换到'].some(c=>before.endsWith(c))) return true
    }
  }
  return false
}

// Read only explicit prohibitions. Quantifiers in a veto do not create
// a request for a fresh executor. Stop at an unrelated word or clause.
const vetoModifiers=['复用','沿用','继续','原来的','同一个','原','重新开','另开','新建','新开','新的','新','再','使用','启动','启用','派','创建','委派','给','调用','用','让',
  '开启','开','受管','只读','其他','任何','一个','一位','个','位','start','use','launch','create','run','spawn','open',
  'any','a','new','fresh','managed','read-only','reuse','the','same','existing','original']
const vetoTargets=['worker','子智能体','子代理','subagent','sub-agent',...executorNames]
const sessionNames=['worker','子智能体','子代理','subagent','sub-agent','会话','线程','session','thread']
const newOnly=new Set(['重新开','另开','新建','新开','新的','新','new','fresh'])

function workerVeto(text:string) {
  let reuseOnly=false
  for (const match of text.matchAll(/不需要|不允许|没必要|没有必要|不要|请勿|禁止|不许|不必|不得|(?<!分)别|无需|不用|\b(?:no need to|do not|don't|never|without|no)\b/gu)) {
    let rest=text.slice(match.index+match[0].length,match.index+120).trimStart()
    let fresh=false
    for (let i=0;i<8 && !vetoTargets.some(w=>rest.startsWith(w));i++) {
      const word=vetoModifiers.find(w=>rest.startsWith(w))
      if (!word) break
      if (newOnly.has(word)) fresh=true
      rest=rest.slice(word.length).trimStart()
    }
    if (!(fresh ? [...vetoTargets,...sessionNames] : vetoTargets).some(w=>rest.startsWith(w))) continue
    if (!fresh) return {disabled:true,reuseOnly:false}
    reuseOnly=true
  }
  return {disabled:false,reuseOnly}
}

export function managerWorkerLimits(prose:string,original=prose) {
  const text=constraintText(prose).toLowerCase().replaceAll('’',"'")
  const veto=workerVeto(text)
  const clauses=directiveClauses(text)
  const reuseOnly=!veto.disabled && (veto.reuseOnly || clauses.some(requiresReuse))
  // Vetoed words cannot elect a fresh session. An independent, conflicting
  // directive locks both paths until the user clarifies the scope.
  const fresh=clauses.some(c=>isolatedSession(c) && !workerVeto(c).reuseOnly)
  const disabled=veto.disabled || reuseOnly && fresh
  const refs=workReferences(original)
  const prHints=refs.filter(ref=>ref.startsWith('pr:') && ref.includes('#'))
  return {disabled,...(reuseOnly && {reuseOnly}),provider:disabled?undefined:executorLock(text),
    workRef:refs.length===1?refs[0]:undefined,...(prHints.length && {prHints}),
    fresh:!disabled && !reuseOnly && fresh,concurrency:serial.test(text)?1:undefined,
    explicit:false,write:false,followUp:false,reviewLast:false}
}

// Explicit activation for ordinary agents. An opted-in Bot also receives the
// planner on unambiguous owner turns, without a second model classification.
export function workerRequest(text: string, manager = false): Omit<ReturnType<typeof managerWorkerLimits>,'concurrency'> & {concurrency?:number} {
  const prose = addressableText(text)
  if (manager) return managerWorkerLimits(prose,text)
  const howTo = /(?:如何|怎么|怎样|能否|是否可以)\s*(?:使用|用|启动|开|调用|创建|并行|分阶段)|\bhow (?:to|(?:do|can|would|should) (?:i|we|you)) (?:use|create|spawn|launch|run|start|delegate to)\b/iu.test(prose)
  const requestedProvider = /(?:^|[\s，。,：:]|请)(?:让|用|使用|启动|派|交给|调用|use|start|ask|launch|have|run|delegate to)\s*(?:(?:a|an|new|fresh)\s+)*(codex|claude(?: code)?|antigravity)(?=[^\w-]|$)/iu.exec(prose)?.[1]?.toLowerCase().split(' ')[0]
  const disabled = howTo || serial.test(prose) || denied.test(prose)
  const provider = disabled ? undefined : requestedProvider
  const fresh = /(?:重新开|另开|新开|新建|全新|盲审|换个人)|\b(?:new|fresh|blind review)\b/iu.test(prose)
  const {workRef,multiple}=references(prose)
  const explicit = !disabled && (!!provider ||
    /(?:启动|使用|用|开|派|安排|调用|交给|创建|让|要求|拆成)\s*(?:一个|多个|一组|几个|新的|受管|[一二三四五六七八\d]+个|并行|\s){0,8}(?:workers?\b|子智能体|子代理)|\b(?:use|create|spawn|run|assign|launch|start|delegate to)\s+(?:(?:a|an|new|managed|fresh|parallel|separate|multiple|\d+)\s+)*(?:workers?|sub-?agents?)\b/iu.test(prose) ||
    /(?:并行|分阶段)(?:执行|调查|修复|验证|检查|测试)|(?:拆开|拆分|分开)并行|(?:run|execute|work|investigate|test) in parallel/iu.test(prose))
  const reviewLast = /(?:换个人|找其他人|换个[\w ]+)(?:来|做|进行)?(?:盲审|独立复核)|(?:盲审|复核|评审|审查|核验).{0,12}(?:刚才|之前|上次|上一轮|那份|这份|已有)(?:的|那份|这份)?(?:修复|实现|补丁|改动|产物|修改)|\b(?:blind )?review (?:the )?(?:last|previous|earlier) (?:fix|patch|changes?)\b/iu.test(prose)
  // Reading about a fix does not grant write access. Keep an explicit
  // implementation order actionable when it names an already approved plan.
  const intent = prose.replace(/(?:按|按照|根据)(?:这个|该|上面的|之前的|原)?方案\s*(?:开始|继续|直接)?(?=实现|修好|修复|修改|重构|落地)/gu,'')
    .replace(/(?:完成后|之后|然后|再)(?:请)?解释(?:改动|结果|原因)/gu,'')
  const explain = /(?:如何|怎么|怎样|能否|能不能|是否|解释|讨论|建议|思路|方案|设计稿|是什么|为什么)|(?:分析|审查|复核|评审|检查|验证)(?:(?:上次|刚才|之前|这次|已有|这份|这个|的)\s*)*(?:实现|修改|改动|修复)|\b(?:how (?:to|do|can|would|should)|what (?:is|does|did)|explain|describe|suggest|discuss|proposal|plan only|(?:inspect|review|check|verify) (?:this |the |a )?(?:fix|change|patch))\b/iu.test(intent)
  const write = !reviewLast && !explain && /(?:修好|修复|改好|修正|实现|更改|更新|编写|重构|新增|改动|修改|写入|添加功能|落地|开发功能)|\b(?:fix|implement|change|edit|refactor|write|patch|modify|update|repair)\b/iu.test(prose) &&
    !/(?:不要|不需要|无需|禁止|先不|暂不|不许|(?<!分)别|只需|不必)\s*(?:修复|修好|修改|写入|实现|更改|改|重构|开发)|(?:仅|只)(?:排查|调查|分析|定位|审查)|\b(?:do not|don't|without)\s+(?:fix|edit|modif|writ|chang|patch)/iu.test(prose)
  const followUp = !fresh && !multiple && (!!workRef || /(?:接着|接续|沿用|继续(?:上次|刚才|之前|原来的|这个|该|原)|上次的|刚才那)|\b(?:resume|follow up|continue (?:the |that |last |previous ))/iu.test(prose))
  return {explicit,disabled,provider,write,fresh,followUp,reviewLast:reviewLast && !multiple,workRef}
}

type Stage = {coordinator:string;reviewer:string;error?:never} | {error:string;coordinator?:never;reviewer?:never}

// A deferred review reserves a member for the artifact. It never adds a
// second initial addressee. Both picker and host use the original request.
export function stagedReview(text: string, members: NamedEntity[], bindings: string[], fallback?: string): Stage | undefined {
  let prose = addressableText(text)
  let start: number
  const next = /(?:完成后|修好后|修复后|之后|然后|再|最后|then\b|afterwards\b)[\s，,]*(?:(?:再|请|让|交给|由|找|ask|have)\s*){0,6}(?=[@＠])/iu.exec(prose)
  if (next) start=next.index+next[0].length
  else {
    // A plain display name is safe only in an explicit sequential request,
    // and only an exact, unique roster match can bind it.
    const plain = /(?:完成后|修好后|修复后|之后|然后|再|最后|then\b|afterwards\b)[\s，,]*(?:再)?(?:请|让|交给|由|找|ask|have)\s*/iu.exec(prose)
    if (!plain || !fallback && !/^\s*[@＠]/u.test(prose)) return
    start=plain.index+plain[0].length
    if (!members.some(m=>m.name && prose.startsWith(m.name,start))) return
    prose = prose.slice(0,start)+'@'+prose.slice(start)
  }
  const tokens = resolveMentions(prose,members,bindings,{allowEveryone:false,allowGlued:true})
  const review = tokens.find(t=>t.start===start)
  const invalid = {error:'请确认一位发起者和另一位可用的本群独立评审人。'}
  if (!review) return next && /(?:审查|评审|复核|review)/iu.test(prose.slice(start)) ? invalid : undefined
  if (!/^[\s,，:：]*(?:(?:独立|只读|单独|来|去|to|independently)\s*)*(?:审查|评审|审核|复核|审阅|review\b|audit\b)/iu.test(prose.slice(review.end))) return
  const leading = tokens.filter(t=>t.start<start)
  const coordinator = leading[0]?.ids[0] || fallback
  const reviewer = review.ids[0]
  if (!coordinator || !reviewer || coordinator===reviewer || review.ids.length!==1 ||
      tokens.some(t=>t.start>start) || leading.length>1 || leading[0] && (leading[0].ids.length!==1 || prose.slice(0,leading[0].start).trim()) ||
      bindings.some(id=>id!==coordinator && id!==reviewer)) return invalid
  return {coordinator,reviewer}
}
