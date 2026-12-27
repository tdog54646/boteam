import { dispatchModes, isDispatchMode, validSelectionReason } from '../../shared/bot-dispatch-intent.mts'
import type { McpRequest } from '../../services/claude-gateway/protocol.mts'
import type { AgentEmit, AgentTask, Assignment, HostTool, ItemTool, ReviewDelegation } from './types.mts'
import { isRecord } from '../../shared/guards.mts'
import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { redact } from '../native.mts'

export const reviewToolName = 'delegate_to_member'
export const claudeReviewTool = 'mcp__boteam__' + reviewToolName

export function needsWorkerBridge(tools: HostTool[] | undefined, required?: boolean) {
  return required || !!tools?.some(tool=>tool.definition.name!=='worker_plan')
}

export async function dispatchUnavailable(prompt: string, emit: AgentEmit,
    {reviewDelegation,itemTool,workerTools}: Pick<AgentTask,'reviewDelegation'|'itemTool'|'workerTools'>) {
  const value = [reviewDelegation && '当前 CLI 的 Bot 派工工具不可用。', itemTool && '当前 CLI 的 Bot 事项工具不可用。',
    itemTool?.companions?.length && '本轮 Bot 连接器工具不可用。',workerTools?.length && '当前 CLI 的受管 Worker 工具不可用。'].filter(Boolean).join('')
  await emit({ type:'tool', kind:'meta', value })
  return value + ' 请如实告知需要用到这些工具的操作未执行。\n\n' + prompt
}

function toolReply(text: string, failed = false) {
  return { content: [{ type: 'text', text }], ...(failed && { isError: true }) }
}

function validTask(task: unknown): task is string {
  return typeof task === 'string' && task.trim().length > 0 && task.length <= 8000
}

// A verified native process connects to this per-turn MCP server. The
// bearer travels over its native control pipe, outside the model prompt.
interface BridgeOptions extends ReviewDelegation {
  itemTool?: ItemTool
  workerTools?: HostTool[]
  pluginTool?: HostTool
  verifyCaller?: (meta: {threadId?: string; turnId?: string; 'x-codex-turn-metadata'?: {turn_id?: string}} | undefined) => boolean
}
type BridgeRequest = McpRequest<Parameters<NonNullable<BridgeOptions['verifyCaller']>>[0]>
export type ReviewBridge = Awaited<ReturnType<typeof openReviewBridge>>
export async function openReviewBridge({ members = [], request, requestBatch, verifyCaller, crossChat = false, itemTool, workerTools = [], pluginTool }: BridgeOptions, signal?: AbortSignal) {
  // A v1 catalog without modes offered read-only reviews to its Codex members.
  const catalog = members.map(({ id, name, provider, modes = ['review'], publicRole, busy, projectMatch }) => ({
    id, name, provider, modes, ...(publicRole && {publicRole}), ...(busy!=null && {busy}), ...(projectMatch && {projectMatch}),
    defaultMode: modes.length === 1 ? modes[0] : crossChat ? (modes.includes('task') ? 'task' : modes[0])
      : modes.includes('review') && (provider === 'codex' || !modes.includes('task')) ? 'review' : 'task',
  }))
  const addresses = new Map(catalog.map(member => [member.id,member]))
  const modes = dispatchModes.filter(mode => catalog.some(member => member.modes.includes(mode)))
  const taskMembers = catalog.filter(member => member.modes.includes('task')).map(member => member.id)
  const batchLimit = crossChat ? Math.min(100,taskMembers.length) : taskMembers.length
  const batchEnabled = typeof requestBatch === 'function' && taskMembers.length >= 2
  const requestLimit = 64 * 1024 * Math.max(workerTools.length ? 4 : 1,batchEnabled ? batchLimit : 1)
  const taskSchema = { type: 'string', minLength: 1, maxLength: 8000, description: 'What the member should do and what to report back. Include relevant context, files or tests.' }
  const reason = {type:'string',minLength:1,maxLength:240,description:'A short public reason for choosing this member. Do not include private context or secrets.'}
  const tool = {
    name: reviewToolName,
    description: (crossChat
      ? 'Engage a listed Bot in a separate chat and workspace. Use task for a bounded assignment, handoff for one Bot to take responsibility for the whole task, review for a read-only critique of supplied material, and question for read-only advice. Include the deliverable and relevant evidence. Your source files and attachments are not shared. '
      : 'Assign work to members of this group. For one member, supply botId and task. Use mode task for work in their own conversation and worktree, or review for a read-only inspection of your current worktree, including uncommitted files. ') +
      (!crossChat && modes.includes('question') ? 'Use question for read-only advice. ' : '') +
      (!crossChat && modes.includes('handoff') ? 'Use handoff only to transfer responsibility to one member. ' : '') +
      (batchEnabled ? 'For parallel tasks, make a single call with only assignments. ' +
        (crossChat ? '' : 'Each named member works in their own worktree. ') +
        'After all members finish, BoTeam resumes this conversation with their results together. ' : '') +
      'After the queued receipt, end this turn and wait for BoTeam to resume your conversation.',
    inputSchema: {
      type: 'object', additionalProperties: false, ...(!batchEnabled && { required: ['botId', 'task'] }),
      properties: {
        botId: { type: 'string', enum: [...addresses.keys()], description: 'Available members and modes: ' + JSON.stringify(catalog) },
        mode: { type: 'string', enum: modes, description: 'Select a mode supported by the recipient. When omitted, the listed defaultMode applies.' },
        task: taskSchema, reason,
        ...(batchEnabled && { assignments: {
          type: 'array', minItems: 2, maxItems: batchLimit,
          description: 'Independent tasks for two or more distinct members. Provide only this field for a parallel dispatch.',
          items: {
            type: 'object', additionalProperties: false, required: ['botId', 'task'],
            properties: { botId: { type: 'string', enum: taskMembers }, task: taskSchema, reason },
          },
        } }),
      },
    },
  }
  const hostTools = itemTool ? [itemTool,...(itemTool.companions || [])] : []
  for (const worker of workerTools) {
    if (hostTools.some(h=>h.definition.name===worker.definition.name) || worker.definition.name===reviewToolName)
      throw new Error('Worker 工具名称冲突。')
    hostTools.push(worker)
  }
  if (pluginTool) {
    if (hostTools.some(entry=>entry.definition.name===pluginTool.definition.name) || pluginTool.definition.name===reviewToolName)
      throw new Error('本轮插件与其他工具同名。')
    hostTools.push(pluginTool)
  }
  const tools = [...(catalog.length && request ? [tool] : []), ...hostTools.map(entry=>entry.definition)]
  let pending: {key: string; result: Promise<ReturnType<typeof toolReply>>} | null
  function queue<T>(input: T, identity: object, submit: (input: T, key: string) => unknown) {
    // Native transports can reconnect with fresh JSON-RPC ids. One originating
    // turn can queue one single or batch request, including concurrent retries.
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
    if (!pending) {
      const result = Promise.resolve().then(() => submit(input, key)).then(receipt =>
        toolReply(JSON.stringify(receipt) + '\n请结束本轮，BoTeam 将在原会话送达任务结果。'),
      ).catch((error: unknown) => {
        pending = null
        return toolReply(redact(error instanceof Error && error.message || '无法派发任务。').slice(0, 600), true)
      })
      pending = { key, result }
    }
    return pending.key === key ? pending.result : toolReply('本轮已派发任务，请等待结果。', true)
  }
  async function delegate(params?: BridgeRequest['params']) {
    if (verifyCaller) {
      let verified = false
      try { verified = verifyCaller(params?._meta) === true } catch { /* Unrecognized native metadata. */ }
      if (!verified) return toolReply('此调用不属于当前成员的原生会话。', true)
    }
    const args = params?.arguments
    if (signal?.aborted) return toolReply('此任务已取消。', true)
    if (!params || !isRecord(args))
      return toolReply('请提供工具参数。', true)
    const hostTool = hostTools.find(entry=>entry.definition.name===params.name)
    if (hostTool) {
      try { return toolReply(JSON.stringify(await hostTool.call(args))) }
      catch (error) { return toolReply(redact(error instanceof Error && error.message || '事项操作失败。').slice(0, 600), true) }
    }
    if (params.name !== reviewToolName || !request || !catalog.length) return toolReply('没有此工具。', true)
    if (Object.hasOwn(args, 'assignments')) {
      if (!batchEnabled || !requestBatch || Object.keys(args).length !== 1 || !Array.isArray(args.assignments) ||
          args.assignments.length < 2 || args.assignments.length > batchLimit)
        return toolReply('并行派发时请仅提供 assignments，并选择两名或更多可接任务的群成员。', true)
      const assignments: Assignment[] = [], seen = new Set<string>()
      for (const item of args.assignments) {
        if (!isRecord(item) || typeof item.botId !== 'string' || !validSelectionReason(item.reason) ||
            Object.keys(item).some(key => !['botId','task','reason'].includes(key)) ||
            !addresses.get(item.botId)?.modes.includes('task') || seen.has(item.botId) || !validTask(item.task))
          return toolReply('每项任务须指定不同的群成员，并提供 1 到 8000 字的任务说明。', true)
        seen.add(item.botId)
        assignments.push({ botId: item.botId, task: item.task.trim(), ...(item.reason && {reason:redact(item.reason.trim())}) })
      }
      const canonical = assignments.slice().sort((a,b) => a.botId < b.botId ? -1 : 1)
      return queue(assignments, {assignments: canonical}, requestBatch)
    }
    const member = typeof args.botId === 'string' ? addresses.get(args.botId) : undefined
    if (!validSelectionReason(args.reason) || Object.keys(args).some(key => !['botId','task','mode','reason'].includes(key)) || !member || !validTask(args.task))
      return toolReply('请选择本群成员，并提供 1 到 8000 字的任务说明。', true)
    const mode = args.mode === undefined ? member.defaultMode : args.mode
    if (!isDispatchMode(mode) || !member.modes.includes(mode)) return toolReply('该成员不支持所选派发方式。', true)
    const input: Assignment = { botId: member.id, task: args.task.trim() }
    if (args.reason) input.reason = redact(args.reason.trim())
    if (args.mode !== undefined || members.find(m => m.id === args.botId)?.modes) input.mode = mode
    return queue(input, {...input,mode}, request)
  }

  const discovery = Promise.withResolvers<void>()
  const authorization = 'Bearer ' + randomUUID()
  const server = createServer(async (req, res) => {
    const status = (code: number) => { res.writeHead(code); res.end() }
    const address = server.address()
    if (req.headers.authorization !== authorization || req.headers.origin ||
        !address || typeof address === 'string' || req.headers.host !== '127.0.0.1:' + address.port) return status(403)
    if (req.url !== '/mcp') return status(404)
    if (req.method !== 'POST') return status(405)
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return status(415)
    try {
      let length = 0
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        length += chunk.length
        if (length > requestLimit) return status(413)
        chunks.push(chunk)
      }
      const msg: BridgeRequest = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return status(400)
      if (msg.id === undefined) return status(202)
      const reply: {jsonrpc: string; id: unknown; result?: unknown; error?: {code: number; message: string}} = { jsonrpc: '2.0', id: msg.id }
      switch (msg.method) {
        case 'initialize':
          reply.result = { protocolVersion: msg.params?.protocolVersion || '2025-03-26',
            serverInfo: { name: 'boteam', version: '1' }, capabilities: { tools: {} } }
          break
        case 'ping': reply.result = {}; break
        case 'tools/list':
          reply.result = { tools }
          discovery.resolve()
          break
        case 'tools/call': reply.result = await delegate(msg.params); break
        default: reply.error = { code: -32601, message: 'Method not found' }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply))
    } catch {
      if (!res.headersSent) status(400)
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('无法启动本地工具服务。')
  const url = 'http://127.0.0.1:' + address.port + '/mcp'
  return {
    catalogRequested: discovery.promise,
    toolNames: tools.map(tool => tool.name),
    acpConfig: { type: 'http', name:'boteam', url, headers:[{name:'Authorization', value:authorization}] },
    config: { type: 'http', url, headers: { Authorization: authorization } },
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
