#!/usr/bin/env node
// A stream-json CLI fixture. It calls the actual task-scoped MCP endpoint over HTTP.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { isRecord } from '../../shared/guards.mts'

const args = process.argv.slice(2)
const id = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1]
const account = { email: 'writer@example.test', subscriptionType: 'max', apiProvider: 'firstParty' }
const send = (frame: object) => process.stdout.write(JSON.stringify(frame) + '\n')
if (args.includes('auth')) {
  send({ ...account, loggedIn: true, authMethod: 'claude.ai' })
  process.exit(0)
}
interface Tool { name: string; inputSchema?: {properties:Record<string,{enum?:string[]}>} }
let server: { url: string; headers?: Record<string,string> } | undefined
let tools: Tool[] = [], nextId = 1
const review = '只读评审：使用命令计算当前工作目录 draft.txt 的 SHA256。只回复 REVIEW-SHA=<64位小写十六进制值>，不要修改文件。'
async function mcp(method: string, params: object) {
  assert.ok(server, 'BoTeam did not attach its delegation tool')
  const reply = await fetch(server.url, { method: 'POST',
    headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }) })
  assert.equal(reply.status, 200)
  const data: { error?: unknown; result?: { isError?: boolean; tools?: Tool[];content?:{text:string}[] } } = await reply.json()
  assert.ok(!data.error && !data.result?.isError, 'BoTeam rejected the fixture MCP request')
  return data.result
}

async function managed(prompt: string) {
  const tool = (name: string)=>tools.find(t=>t.name===name)
  const field = (name: string,key: string)=>tool(name)?.inputSchema?.properties[key]?.enum?.[0]
  const call = (name: string,input: object)=>mcp('tools/call',{name,arguments:input})
  if (tool('orchestration_inbox')) {
    assert.ok(!tool('worker_plan') && !tool('worker_report') && !tool('delegate_to_member'))
    const invoke=async(name:string,input:object={})=>{
      const raw=(await call(name,input))?.content?.[0]?.text
      assert.ok(raw)
      const result: unknown=JSON.parse(raw)
      assert.ok(isRecord(result))
      return result
    }
    if (tool('orchestration_reply')) {
      const {messages}=await invoke('orchestration_inbox',{pending:true})
      assert.ok(Array.isArray(messages) && isRecord(messages[0]))
      await invoke('orchestration_reply',{messageId:messages[0].messageId,body:'限本地测试'})
      return '已作答'
    }
    if (tool('orchestration_ask')) {
      assert.ok(!tool('bot_item') && !tool('bot_list'))
      if (prompt.includes('检查输入及前置条件') && !args.includes('--resume')) {
        await invoke('orchestration_worker_start',{spec:'检查本地输入',name:'inner'})
        return '等待子项'
      }
      if (prompt.includes('检查本地输入') && !args.includes('--resume')) {
        await invoke('orchestration_ask',{question:'本地范围是什么'})
        return '等待上级'
      }
      const body=prompt.includes('限本地测试')?'内部检查成功':
        prompt.includes('内部检查成功')?'父任务已就绪':'验收证据通过'
      await invoke('orchestration_send',{to:'coordinator',type:'worker_done',outcome:'succeeded',body,verification:'passed',evidence:['离线核验']})
      return '已回报'
    }
    assert.ok(tool('bot_list') && tool('repo_list') && tool('worktree_ps') && tool('bot_work_list'))
    if (prompt.includes('MANAGED-MCP')) {
      await invoke('bot_list')
      await invoke('orchestration_run_create',{objective:'离线验收'})
      const first=await invoke('orchestration_task_create',{spec:'检查输入及前置条件'})
      await invoke('orchestration_task_create',{spec:'验证前置条件',deps:[first.taskId]})
      const input={taskId:first.taskId,name:'outer',allowChildren:true,requestId:'launch-outer'}
      const receipt=await invoke('orchestration_worker_start',input)
      assert.deepEqual(await invoke('orchestration_worker_start',input),receipt)
      return '开始检查'
    }
    assert.ok(args.includes('--resume'))
    if (prompt.includes('父任务已就绪')) {
      const {tasks}=await invoke('orchestration_task_list',{ready:true})
      assert.ok(Array.isArray(tasks) && tasks.length===1 && isRecord(tasks[0]))
      await invoke('orchestration_worker_start',{taskId:tasks[0].taskId,name:'verify',mode:'verify'})
      return '启动复核'
    }
    assert.ok(prompt.includes('验收证据通过'))
    return '离线串联验收通过'
  }
  if (tool('worker_answer')) {
    assert.equal(tool('worker_plan'),undefined)
    assert.ok(args.includes('--resume') && prompt.includes('本地范围'))
    await call('worker_answer',{questionId:field('worker_answer','questionId'),answer:'限本地测试'})
    return '已作答'
  }
  if (tool('worker_report')) {
    assert.equal(tool('delegate_to_member'),undefined)
    assert.equal(tool('bot_item'),undefined)
    const taskId=field('worker_report','taskId'),dispatchId=field('worker_report','dispatchId')
    assert.ok(taskId && dispatchId)
    if (tool('worker_plan')) {
      await call('worker_plan',{steps:[{key:'inner',task:'检查本地输入'}]})
      return '等待子项'
    }
    const key = /"depth":\d+,"key":"([^"]+)"/u.exec(prompt)?.[1]
    assert.ok(key)
    if (key==='inner' && !args.includes('--resume')) {
      await call('worker_report',{taskId,dispatchId,type:'ask',body:'本地范围是什么'})
      return '等待上级'
    }
    let body
    if (key==='inner') {
      assert.ok(prompt.includes('限本地测试'))
      body='内部检查成功'
    } else if (key==='outer') {
      assert.ok(prompt.includes('内部检查成功'))
      body='父任务已就绪'
    } else {
      assert.ok(prompt.includes('父任务已就绪'))
      body='验收证据通过'
    }
    await call('worker_report',{taskId,dispatchId,type:'worker_done',outcome:'succeeded',body,evidence:['本地凭据已核验']})
    return '执行完成'
  }
  if (prompt.includes('MANAGED-MCP')) {
    await call('worker_plan',{steps:[{key:'outer',task:'检查输入及前置条件',allowChildren:true},
      {key:'verify',task:'验证前置条件',dependsOn:['outer'],mode:'verify'}]})
    return '计划已提交'
  }
  if (prompt.includes('验收证据通过') && args.includes('--resume')) return '离线串联验收通过'
  return undefined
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
    const result = await managed(prompt)
    if (result) {
      send({type:'result',subtype:'success',is_error:false,session_id:id,result})
      continue
    }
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
