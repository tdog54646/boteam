import { createHash, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { redact } from '../native.mjs'

export const reviewToolName = 'delegate_to_member'
export const claudeReviewTool = 'mcp__boteam__' + reviewToolName

function toolReply(text, failed = false) {
  return { content: [{ type: 'text', text }], ...(failed && { isError: true }) }
}

// A verified native process connects to this per-turn MCP server. The
// bearer travels over its native control pipe, outside the model prompt.
export async function openReviewBridge({ members, request }, signal) {
  const reviewerIds = members.map(member => member.id)
  const tool = {
    name: reviewToolName,
    description: 'Ask a Codex member of this group to review your current worktree, including uncommitted files. After the queued receipt, end this turn. BoTeam resumes your conversation with the review.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['botId', 'task'],
      properties: {
        botId: { type: 'string', enum: reviewerIds, description: 'Available reviewers: ' + JSON.stringify(members.map(({ id, name }) => ({ id, name }))) },
        task: { type: 'string', minLength: 1, maxLength: 8000, description: 'What the reviewer should inspect, including any relevant files or tests.' },
      },
    },
  }
  let pending
  async function delegate(params) {
    const args = params?.arguments
    if (params?.name !== reviewToolName || !args || typeof args !== 'object' ||
        Object.keys(args).some(key => key !== 'botId' && key !== 'task') || !reviewerIds.includes(args.botId) ||
        typeof args.task !== 'string' || !args.task.trim() || args.task.length > 8000)
      return toolReply('请选择本群的评审成员，并提供 1 到 8000 字的评审要求。', true)
    if (signal?.aborted) return toolReply('此任务已取消。', true)
    const input = { botId: args.botId, task: args.task.trim() }
    // The native transport can reconnect with fresh JSON-RPC ids. Within this
    // originating task a retry of the same review has one stable invocation key.
    const key = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    if (!pending) {
      const result = Promise.resolve().then(() => request(input, key)).then(receipt =>
        toolReply(JSON.stringify(receipt) + '\n请结束本轮，BoTeam 将在原会话送达评审结果。'),
      ).catch(error => {
        pending = null
        return toolReply(redact(error.message || '无法派发评审。').slice(0, 600), true)
      })
      pending = { key, result }
    }
    return pending.key === key ? pending.result : toolReply('本轮已有评审任务，请等待评审结果。', true)
  }

  const authorization = 'Bearer ' + randomUUID()
  const server = createServer(async (req, res) => {
    const status = code => { res.writeHead(code); res.end() }
    if (req.headers.authorization !== authorization || req.headers.origin ||
        req.headers.host !== '127.0.0.1:' + server.address()?.port) return status(403)
    if (req.url !== '/mcp') return status(404)
    if (req.method !== 'POST') return status(405)
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return status(415)
    try {
      let length = 0
      const chunks = []
      for await (const chunk of req) {
        length += chunk.length
        if (length > 64 * 1024) return status(413)
        chunks.push(chunk)
      }
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return status(400)
      if (msg.id === undefined) return status(202)
      const reply = { jsonrpc: '2.0', id: msg.id }
      switch (msg.method) {
        case 'initialize':
          reply.result = { protocolVersion: msg.params?.protocolVersion || '2025-03-26',
            serverInfo: { name: 'boteam', version: '1' }, capabilities: { tools: {} } }
          break
        case 'ping': reply.result = {}; break
        case 'tools/list': reply.result = { tools: [tool] }; break
        case 'tools/call': reply.result = await delegate(msg.params); break
        default: reply.error = { code: -32601, message: 'Method not found' }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(reply))
    } catch {
      if (!res.headersSent) status(400)
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp'
  return {
    acpConfig: { type: 'http', name:'boteam', url, headers:[{name:'Authorization', value:authorization}] },
    config: { type: 'http', url, headers: { Authorization: authorization } },
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}
