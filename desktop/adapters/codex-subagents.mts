import type { AgentEmit, SubagentStatus, TranscriptEntry, TranscriptMeta } from './types.mts'
import type { CodexRpc } from './codex-rpc.mts'
import type { CodexEventParams, CodexItem, CodexThread } from './codex-types.mts'
import { hasKey, isRecord } from '../../shared/guards.mts'
import { redact } from '../native.mts'
import { agentActivity, fileActivity, safeActivityPath, webActivity } from './chat-activity.mts'

const activityLabels = {
  commandExecution: '运行命令',
  fileChange: '修改文件',
  mcpToolCall: '调用 MCP 工具',
  dynamicToolCall: '调用工具',
  webSearch: '搜索网页',
  imageView: '查看图片',
  imageGeneration: '生成图片',
}
const turnStates = { inProgress: 'running', completed: 'completed', interrupted: 'interrupted', failed: 'errored' } as const
const activityStates = { started: 'running', interrupted: 'interrupted', completed: 'completed' } as const
const terminalStates = new Set(['interrupted', 'completed', 'errored', 'shutdown'])
const restartTools = new Set(['followupTask', 'sendInput', 'resumeAgent'])
const nativeId = (id: unknown): id is string => typeof id === 'string' && /^[a-z\d_.-]{1,128}$/i.test(id) && redact(id) === id
const modelLabel = (value: unknown) => typeof value === 'string' && /^[a-z\d][a-z\d._-]{0,79}$/i.test(value) && redact(value) === value
  ? value : undefined
const agentLimit = 100
const entryLimit = 200
const textLimit = 120_000
const turnLimit = 25
const readTimeout = 1200

function turnStatus(status?: string) {
  return status && hasKey(turnStates, status) ? turnStates[status] : undefined
}

function spawnedBy(thread: CodexThread | undefined, id: string, parent: string) {
  if (thread?.id !== id) return false
  const sourceParent = thread.source?.subAgent?.thread_spawn?.parent_thread_id
  const parents = [thread.parentThreadId, sourceParent].filter(Boolean)
  return parents.length > 0 && parents.every((id) => id === parent)
}

function codexChildMeta(item: CodexItem, final = false): TranscriptMeta {
  const status = !final
    ? 'running'
    : item.status === 'failed' || (Number.isInteger(item.exitCode) && item.exitCode !== 0) || Boolean(item.error)
      ? 'failed'
      : 'completed'
  if (item.type === 'commandExecution') {
    return { kind: 'command', category: 'command', status }
  }
  if (item.type === 'webSearch') {
    const w = webActivity(item.action?.url, item.query || item.action?.query)
    return {
      kind: 'webSearch',
      category: 'web',
      status,
      ...(w.source?.url && { url: w.source.url }),
      ...(w.source?.title && { query: w.source.title, title: '已搜索网页：' + w.source.title }),
    }
  }
  if (item.type === 'fileChange') {
    const f = fileActivity({ action: 'edit', status, files: item.changes })
    return {
      kind: 'fileChange',
      category: 'edit',
      status,
      ...(f.path && { path: f.path }),
      ...(f.files && { files: f.files }),
      title: f.value,
    }
  }
  if (item.type === 'imageView') {
    const p = safeActivityPath(item.path)
    return { kind: 'read', category: 'read', status, ...(p && { path: p }) }
  }
  return { kind: 'mcp', category: 'mcp', status }
}

function visibleItem(item: CodexItem, final = false): [TranscriptEntry['role'], string, TranscriptMeta | null] | undefined {
  if (!item) return
  if (item.type === 'userMessage' && Array.isArray(item.content)) {
    return ['user', item.content.flatMap((part) =>
      part?.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n'), null]
  }
  if (['agentMessage', 'plan'].includes(item.type) && typeof item.text === 'string') {
    return ['assistant', item.text, null]
  }
  if (hasKey(activityLabels, item.type)) {
    return ['activity', activityLabels[item.type], codexChildMeta(item, final)]
  }
  return undefined
}

async function childHistory(rpc: CodexRpc, id: string, parentId: string) {
  const deadline = performance.now() + readTimeout
  const remainingTime = () => {
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) throw new Error('Codex 子智能体历史读取超时。')
    return remaining
  }
  const read = (includeTurns: boolean) => rpc.request('thread/read', { threadId: id, includeTurns }, remainingTime())
  const { thread } = await read(false)
  if (!spawnedBy(thread, id, parentId)) return
  try {
    const { data } = await rpc.request('thread/turns/list', {
      threadId: id, itemsView: 'full', sortDirection: 'desc', limit: turnLimit,
    }, remainingTime())
    if (Array.isArray(data)) return { thread, turns: data.slice(0, turnLimit).reverse() }
  } catch (error) {
    if (!isRecord(error) || error.rpcCode !== -32601) throw error
    const history = (await read(true)).thread
    if (spawnedBy(history, id, parentId) && Array.isArray(history.turns))
      return { thread: history, turns: history.turns.slice(-turnLimit) }
  }
  return undefined
}

interface TrackedAgent {
  id: string
  name?: string
  model?: string
  effort?: string
  status?: SubagentStatus
  description?: string
  blocked?: boolean
  registered: boolean
  recovered?: boolean
  recoveryAttempted?: boolean
  followupItemId?: string
  entries: Map<string, {raw: string; safe: string; metaKey: string; final?: boolean}>
}
interface EntryOptions {
  delta?: boolean
  final?: boolean
  batch?: TranscriptEntry[]
  meta?: TranscriptMeta | null
}

export function codexSubagents({ emit, parentId, rpc }: {emit: AgentEmit; parentId: string; rpc: CodexRpc}) {
  const agents = new Map<string, TrackedAgent>()
  const metadata = new Map<string, string | undefined>()

  async function status(agent: TrackedAgent, next: string, name = agent.name) {
    const event = agentActivity(agent.id, next, name) ||
      agentActivity(agent.id, agent.status || 'pendingInit', name)
    if (!event) return
    if (agent.model) event.agent.model = agent.model
    if (agent.effort) event.agent.effort = agent.effort
    const description = JSON.stringify(event.agent)
    if (agent.description === description) return
    if (event.agent.status === 'running' && agent.status !== 'running') {
      agent.recovered = false
      agent.recoveryAttempted = false
    }
    agent.status = event.agent.status
    agent.name = event.agent.name
    agent.description = description
    await emit(event)
  }

  async function entry(agent: TrackedAgent, turnId: string | undefined, itemId: string | undefined,
    role: TranscriptEntry['role'], text: string, { delta = false, final = false, batch, meta = null }: EntryOptions = {}) {
    if (agent.blocked || !nativeId(turnId) || !nativeId(itemId) || !text) return
    const id = turnId + ':' + itemId
    const previous = agent.entries.get(id)
    if ((delta || batch) && previous?.final) return
    const raw = (delta ? (previous?.raw || '') + text : text).slice(0, textLimit)
    const safe = redact(raw).slice(0, textLimit)
    if (!safe.trim()) return
    const metaKey = meta ? JSON.stringify(meta) : ''
    if (!previous && agent.entries.size >= entryLimit) {
      const oldest = agent.entries.keys().next()
      if (!oldest.done) agent.entries.delete(oldest.value)
    }
    agent.entries.set(id, { raw, safe, metaKey, final: final || previous?.final })
    if (previous?.safe !== safe || (metaKey && previous?.metaKey !== metaKey)) {
      const value = meta ? { id, role, text: safe, meta } : { id, role, text: safe }
      if (batch) batch.push(value)
      else await emit({ type: 'agentTranscript', agent: { id: agent.id }, entries: [value] })
    }
  }

  async function item(agent: TrackedAgent, turnId: string | undefined, data: CodexItem | undefined, options: EntryOptions) {
    if (!data) return
    const visible = visibleItem(data, Boolean(options?.final))
    if (visible) {
      const [role, text, meta] = visible
      await entry(agent, turnId, data.id, role, text, { ...options, meta })
    }
  }

  async function parentItem(data: CodexItem) {
    const spawn = data?.type === 'collabAgentToolCall' && data.tool === 'spawnAgent'
    const activity = data?.type === 'subAgentActivity'
    // Older peers omit senderThreadId. The enclosing item was already
    // checked against the verified parent thread and its active turn.
    if (!activity && (data?.type !== 'collabAgentToolCall' ||
      (data.senderThreadId != null && data.senderThreadId !== parentId))) return
    const receivers = Array.isArray(data.receiverThreadIds) ? data.receiverThreadIds : []
    const states = data.agentsStates && typeof data.agentsStates === 'object' ? data.agentsStates : {}
    const ids = (activity ? [data.agentThreadId] : [...new Set([...receivers, ...Object.keys(states)])])
      .filter((id): id is string => id !== parentId && nativeId(id)).slice(0, agentLimit)
    if (!activity && !spawn && data.status !== 'failed') {
      // Follow-ups may reference a previously opened child without a state map.
      const referenced = ids.filter((id) => receivers.includes(id) && !agents.get(id)?.registered && !metadata.has(id))
      await Promise.all(referenced.map(async (id) => {
        const result = await rpc.request('thread/read', { threadId: id, includeTurns: false }, readTimeout).catch(() => null)
        const thread = result?.thread
        if (thread && spawnedBy(thread, id, parentId) && metadata.size < agentLimit)
          metadata.set(id, thread.agentNickname || thread.agentRole)
      }))
    }
    const finished: TrackedAgent[] = []
    const activityStatus = activity && data.kind && hasKey(activityStates, data.kind) ? activityStates[data.kind] : null
    for (const id of ids) {
      const registered = Boolean(activityStatus || spawn && receivers.includes(id) || metadata.has(id))
      let agent = agents.get(id)
      if (!agent) {
        if ((!registered && !states[id]?.status) || agents.size >= agentLimit) continue
        agent = { id, registered, entries: new Map() }
        agents.set(id, agent)
      }
      if (agent.blocked) continue
      agent.registered ||= registered
      if (spawn || activity && data.kind === 'started') {
        agent.model = modelLabel(data.model) || agent.model
        agent.effort = modelLabel(data.reasoningEffort) || agent.effort
      }
      if (agent.registered && restartTools.has(data.tool ?? '') && data.status !== 'failed' &&
        nativeId(data.id) && agent.followupItemId !== data.id) {
        agent.followupItemId = data.id
        agent.recovered = false
        agent.recoveryAttempted = false
      }
      const next = activity ? activityStatus :
        states[id]?.status || (spawn ? 'pendingInit' : null)
      await status(agent, next === 'pendingInit' && agent.status ? agent.status : next || agent.status || 'pendingInit',
        metadata.get(id) || (activity ? data.agentPath : undefined) || agent.name)
      if (terminalStates.has(agent.status ?? '') && !agent.recoveryAttempted) {
        agent.recoveryAttempted = true
        finished.push(agent)
      }
    }
    await recover(finished)
  }

  async function childEvent(method: string, params: CodexEventParams) {
    if (method === 'thread/started') {
      const { thread } = params
      const id = thread?.id
      if (!thread || id === parentId || !nativeId(id)) return
      const agent = agents.get(id)
      if (!spawnedBy(thread, id, parentId)) {
        if (agent && (thread.parentThreadId || thread.source?.subAgent?.thread_spawn?.parent_thread_id)) agent.blocked = true
        return
      }
      const name = thread.agentNickname || thread.agentRole
      if (metadata.size < agentLimit) metadata.set(id, name)
      if (agent) {
        agent.registered = true
        await status(agent, agent.status === 'pendingInit' ? 'running' : agent.status || 'running', name)
      }
      return
    }
    if (!params.threadId) return
    const agent = agents.get(params.threadId)
    if (!agent?.registered || agent.blocked) return
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      await entry(agent, params.turnId, params.itemId, 'assistant', params.delta, { delta: true })
    } else if (method === 'item/started' || method === 'item/completed') {
      await item(agent, params.turnId, params.item, { final: method === 'item/completed' })
    } else if (method === 'turn/started' || method === 'turn/completed') {
      const turn = params.turn
      if (Array.isArray(turn?.items)) {
        for (const value of turn.items) await item(agent, turn.id, value, { final: method === 'turn/completed' })
      }
      const next = method === 'turn/started' ? 'running' : turnStatus(turn?.status)
      if (next) await status(agent, next)
    }
  }

  async function recover(children = [...agents.values()]) {
    await Promise.all(children.map(async (agent) => {
      if (agent.blocked || agent.recovered) return
      const result = await childHistory(rpc, agent.id, parentId).catch(() => null)
      if (!result) return
      const { thread, turns } = result
      agent.registered = true
      await status(agent, agent.status || 'pendingInit', agent.name || thread.agentNickname || thread.agentRole)
      const recent = turns.flatMap((turn) => Array.isArray(turn?.items)
        ? turn.items.slice(-entryLimit).map((value) => ({ turn, value })) : []).slice(-entryLimit)
      const batch: TranscriptEntry[] = []
      for (const { turn, value } of recent) await item(agent, turn.id, value, { final: turn.status !== 'inProgress', batch })
      if (batch.length) await emit({ type: 'agentTranscript', agent: { id: agent.id }, entries: batch })
      const observed = turnStatus(turns.at(-1)?.status)
      if (!terminalStates.has(agent.status ?? '') && observed && terminalStates.has(observed)) await status(agent, observed)
      agent.recovered = turns.some((turn) => turn?.items?.length) && terminalStates.has(agent.status ?? '')
    }))
  }

  return { parentItem, childEvent, recover }
}
