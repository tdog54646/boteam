import { uncertain, notFact, notOwner, explicitMemory, memoryKey, safeMemoryText } from './bot-auto-memory.mjs'
import { memoryLines } from './bot-memory-archive.mjs'

// These rules authorize selection of literal sentences only. A request to carry
// out work (including a recurring one) does not establish a fact about its author.
const temporary = /这次|这一次|本次|今天|今[晚早]|明天|临时|暂时|刚才|这回|这条|这张|这(?:个|项)(?:问题|任务|需求|工作)|[这本上下一](?:周|星期|个?月)|\b(?:today|tomorrow|right now|for now|this (?:time|week|month|task)|temporar(?:y|ily))\b/iu
const request = /帮我|请你|麻烦|能否|能不能|我(?:需要|希望|想让)你|执行|授权|发送|删除|上传|转发|下单|支付|下载|安装|清空|\b(?:please|run|execute|send|delete|install|upload|pay|forward|authorize)\b/iu
const preference = /^(?:我(?:平时|通常|一般|一直)?(?:更喜欢|喜欢|偏好|习惯|不喜欢|惯用|常用|倾向于)|我(?:平时|通常|一般|一直)(?:都)?用|(?:以后|今后)(?:都|请|默认)?(?:用|使用|以|按|优先用|回复|回答|先给结论)|I (?:usually |generally )?(?:prefer|like|dislike|always use|normally use)\b)/iu
const owner = /^(?:我(?:叫|主要负责|负责|长期维护|从事|常驻)|(?:请)?(?:叫我|称呼我)|我(?:的)?(?:名字|姓名|昵称|时区|母语|工作语言|职业|岗位|角色|开发环境|常用编辑器)(?:是|为|[：:])|我是(?:一名|一个)?[^，。！？]{1,24}(?:工程师|设计师|开发者|负责人|经理|研究员|编辑|老师|分析师|顾问)(?=[。，\s]|$)|(?:my (?:usual |preferred )?(?:name|language|timezone|time zone|editor|role) is|call me|I (?:work as|maintain|am responsible for))\b)/iu
const decision = /^(?:(?:我们(?:的)?|本|这个|该)?(?:项目|团队|仓库|前端|后端|数据库|开发环境|技术栈|代码风格|提交信息)(?:的)?(?:前端|后端|数据库|技术栈|包管理器|代号)?(?:统一|默认|固定|长期|一直|决定|确定)?(?:使用|用|采用|基于|定为|部署在|是|为)|我们(?:已经|已)?(?:决定|确定|统一)(?:使用|用|采用|将)|(?:(?:our|this|the) (?:project|team|repository|frontend|backend) (?:uses|is based on)|we (?:decided to|always use|use))\b)/iu
const convention = /^(?:(?:代码评审|代码审查|评审|回复|回答|写报告|写周报|提交代码|写代码|发版|发布)(?:时|前|后|一律|默认)|(?:每次|始终|一律|默认)(?:回复|回答|使用|用|先)|(?:when (?:reviewing|responding|writing)|by default|going forward)\b)/iu
const project = /^(?:我的(?:项目|仓库)(?:名?叫|名为|名称是|代号是)|我(?:在|一直在|长期)?维护的(?:项目|仓库)是|[a-z][a-z\d._+-]{1,63}\s*(?:是我的(?:项目|仓库)| is my (?:project|repository))[。！.!]?$|my (?:project|repository) is (?:called|named) )/iu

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
  if (explicitMemory.test(query) || notOwner.test(query) || !safeMemoryText(query.replace(/[\r\n]+/gu,' '))) return []
  const known=new Set([...memoryBullets(memory).facts.values()].map(memoryKey))
  const choices=[]
  for (const part of query.split(/\r?\n|(?<=[。！？!?；;])|(?<=\.)\s+/u)) {
    const text=part.trim(), key=memoryKey(text)
    if (text.length<4 || text.length>240 || !safeMemoryText(text) || uncertain.test(text) ||
        notFact.test(text) || temporary.test(text) || request.test(text) || blocked.has(key) || known.has(key)) continue
    const direct=preference.test(text) || owner.test(text) || decision.test(text) || project.test(text)
    if (!direct && !convention.test(text)) continue
    choices.push({text,direct})
    known.add(key)
    if (choices.length===3) break
  }
  return choices
}
