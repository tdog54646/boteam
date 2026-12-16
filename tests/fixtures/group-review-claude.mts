#!/usr/bin/env node
// A stream-json CLI fixture. It calls the actual task-scoped MCP endpoint over HTTP.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
const account = { email: 'writer@example.test', subscriptionType: 'max', apiProvider: 'firstParty' }
const send = (frame: object) => process.stdout.write(JSON.stringify(frame) + '\n')
if (args.includes('auth')) {
  send({ ...account, loggedIn: true, authMethod: 'claude.ai' })
  process.exit(0)
}
interface Tool { name: string }
let server: { url: string; headers?: Record<string,string> } | undefined
let tools: Tool[] = [], nextId = 1
const review = '只读评审：使用命令计算当前工作目录 draft.txt 的 SHA256。只回复 REVIEW-SHA=<64位小写十六进制值>，不要修改文件。'
async function mcp(method: string, params: object) {
  assert.ok(server, 'BoTeam did not attach its delegation tool')
  const reply = await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) })
  assert.equal(reply.status, 200)
  const data: { error?: unknown; result?: { isError?: boolean; tools?: Tool[] } } = await reply.json()
  assert.ok(!data.error && !data.result?.isError, 'BoTeam rejected the fixture MCP request')
  return data.result
}

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line)
  if (frame.type === 'control_request') {
    const { request } = frame
    let result = {}
    switch (request.subtype) {
      case 'initialize':
        result = { account, models: [{value: 'default', resolvedModel: 'fixture', displayName: 'Default'}] }
        break
      case 'mcp_set_servers':
        server = request.servers.boteam
        await mcp('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name:'fixture',version:'1'}})
        tools = (await mcp('tools/list', {}))?.tools ?? []
        result = {added: ['boteam'], removed: [], errors: {}}
        break
      case 'mcp_status': result = {mcpServers: [{name:'boteam', status:'connected', tools}]}; break
      case 'set_permission_mode': result = {mode: request.mode}; break
      case 'generate_session_title': result = {title: '评审验收'}; break
    }
    send({type:'control_response', response:{subtype:'success', request_id:frame.request_id, response:result}})
    continue
  }
  if (frame.type !== 'user') continue
  const prompt: string = frame.message.content
  send({type:'system', subtype:'init', session_id:id})
  let text
  try {
    const receipt = prompt.match(/REVIEW-SHA=([0-9a-f]{64})/i)?.[1]
    if (args.includes('--resume') && receipt) {
      await writeFile('review-proof.txt', receipt + '\n')
      text = '已根据复核结果写入 review-proof.txt。'
    } else {
      const marker = [...prompt.matchAll(/将 (SIDE-[0-9a-f]+|WRITER-[0-9a-f]+) 写入/g)].at(-1)?.[1]
      assert.ok(marker, 'fixture did not receive its writing assignment')
      await writeFile('draft.txt', marker + '\n')
      if (marker.startsWith('WRITER-')) {
        const botId = prompt.match(/评审成员 ID ([a-f0-9-]{36})/i)?.[1]
        assert.ok(botId && tools.some(tool => tool.name === 'delegate_to_member'), 'delegation unavailable')
        await mcp('tools/call', { name:'delegate_to_member', arguments:{botId, task:review} })
        text = '已提交评审。'
      } else text = '平行任务已完成。'
    }
    send({type:'result', subtype:'success', is_error:false, session_id:id, result:text})
  } catch {
    send({type:'result', subtype:'error_during_execution', is_error:true, session_id:id, errors:['delegation fixture failed']})
  }
}
