import type { Message, Task, SubagentInfo } from '../shared/renderer-models.mts'
import type { Database } from './database.mts'
import { redact } from './native.mts'

const generic = /^(?:self|default|agent|subagent|worker)$/i
const placeholder = (name: unknown) => typeof name !== 'string' || !name.trim() || generic.test(name.trim())
const opening = (text: unknown) => (typeof text === 'string' ? text.trim().split(/[。！？\r\n]/u, 1)[0] : '') || ''

function label(text: string, limit: number) {
  const safe = redact(text.trim().replace(/\s+/gu, ' '))
  const chars = [...safe]
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : safe
}

function promptTitle(prompt: unknown) {
  const firstLine = opening(prompt)
    .replace(/^(?:你的任务是|任务[:：]|请)\s*/u, '')
    .replace(/^(?:使用\s*[\w-]+\s*工具[，,、\s]*)?(?:深入|专门)?(?:检索|搜索|研究|分析|调研|核对|查看)?\s*/u, '')
  const subject = firstLine.replace(/^(?:「[^」]+」|“[^”]+”)(?:[（(][^）)]+[）)])?\s*(?:的)?\s*/u, '')
  return firstLine ? label(subject || firstLine, 30) : undefined
}

export function dispatchAgentName({ Role, TypeName, Prompt }: {Role?:unknown; TypeName?:unknown; Prompt?:unknown}) {
  if (typeof Role === 'string' && !placeholder(Role)) return label(Role, 40)
  if (typeof TypeName === 'string' && !placeholder(TypeName)) return label(TypeName, 40)
  return promptTitle(Prompt)
}

function titleTerms(title: string) {
  const terms = new Set<string>()
  for (const [word] of title.toLowerCase().matchAll(/[a-z\d]{2,}|\p{Script=Han}+/gu)) {
    if (/^[a-z\d]/.test(word)) terms.add(word)
    else {
      for (let i = 0; i + 1 < word.length; i++) terms.add(word.slice(i, i + 2))
    }
  }
  return [...terms]
}

function matchingRoster(parent: string, dispatches: {text: string}[]) {
  const titles = [...parent.slice(0, 20000).matchAll(/^\s*\d+[.)、]\s+\*\*([^\r\n*：:]{1,48})\*\*\s*[:：]/gmu)]
    .map(match => label(match[1] ?? '', 48))
  if (titles.length !== dispatches.length || titles.length < 2 || new Set(titles).size !== titles.length) return []
  const firstLines = dispatches.map(entry => opening(entry.text).toLowerCase())
  const terms = titles.map(title => titleTerms(title).filter(term =>
    firstLines.filter(line => line.includes(term)).length === 1))
  const matched = firstLines.map(line => {
    const [first, second] = terms.map((words, index) => ({
      title: titles[index], score: words.filter(word => line.includes(word)).length,
    })).sort((a, b) => b.score - a.score)
    return first && second && first.score > second.score ? first.title : undefined
  })
  // Only trust a complete one-to-one match. Model prose order can differ from dispatch order.
  return matched.every(Boolean) && new Set(matched).size === titles.length ? matched : []
}

export function labelLegacySubagents(db: Database, tasks: Task[], messages: Message[]) {
  const isLegacy = (agent?: SubagentInfo): agent is SubagentInfo => typeof agent?.id === 'string' && agent.id.startsWith('agy:') && placeholder(agent.name)
  const legacyTasks = tasks.filter(task => task.events.some(event => isLegacy(event.agent)))
  if (!legacyTasks.length) return
  const taskIds = new Set(legacyTasks.map(task => task.id))
  const replies = new Map(messages.filter(message => message.author === 'bot' && message.taskId && taskIds.has(message.taskId))
    .map(message => [message.taskId, message.text]))
  for (const task of legacyTasks) {
    const recorded = new Map<string,string>()
    for (const {agent} of task.events) {
      if (agent?.name && !placeholder(agent.name)) recorded.set(agent.id, agent.name)
    }
    const dispatches = db.all<{ agentId: string; text: string }>(`SELECT agentId,text FROM subagent_entries
      WHERE taskId=? AND entryId='dispatch-prompt' AND role='user' ORDER BY rowid`, task.id)
    const titles = matchingRoster(replies.get(task.id) || '', dispatches)
    const names = new Map(dispatches.map(({ agentId, text }, index) => [agentId, titles[index] || promptTitle(text)]))
    for (const { agent } of task.events) {
      if (!isLegacy(agent)) continue
      const name = recorded.get(agent.id) || names.get(agent.id)
      if (name) agent.name = name
      else delete agent.name
    }
  }
}
