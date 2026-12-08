#!/usr/bin/env node
// Deterministic upstream for the local Claude Code smoke. All three file operations
// are requested over the runner's actual MCP transport; this process does no file I/O.
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { smokeSteps } from './claude-gateway-model.mjs'

const args = process.argv.slice(2)
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n')
if (args.includes('auth') && args.includes('status')) {
  emit({loggedIn:true, apiProvider:'firstParty', authMethod:'claude.ai'})
} else {
  main().catch(error => {
    emit({type:'result', subtype:'error_during_execution', is_error:true, errors:[error.message]})
    process.exitCode = 1
  })
}

async function main() {
  const cfg = JSON.parse(args[args.indexOf('--mcp-config') + 1])
  const ep = cfg.mcpServers.boteam_client
  const transport = new StdioClientTransport({command:ep.command, args:ep.args, env:ep.env, stderr:'ignore'})
  const client = new Client({name:'smoke-upstream-double',version:'1.0'})
  const input = createInterface({input:process.stdin})
  try {
    const {value:line} = await input[Symbol.asyncIterator]().next()
    const frame = JSON.parse(line)
    const content = frame.message.content
    const steps = smokeSteps(typeof content === 'string' ? content : content.map(b => b.text || '').join('\n'))
    await client.connect(transport)
    const {tools} = await client.listTools()
    for (const name of ['Read','Edit','Bash']) assert.ok(tools.some(tool => tool.name === name),'Missing MCP tool '+name)
    const call = async (name,args) => {
      const result = await client.callTool({name,arguments:args})
      assert.ok(!result.isError, 'Caller rejected '+name)
      return result.content.map(part => part.text).join('\n')
    }
    let next = steps.next()
    while (!next.done) next = steps.next(await call(next.value.name,next.value.input))
    const text = next.value
    emit({type:'stream_event', event:{type:'content_block_delta',delta:{type:'text_delta',text}}})
    emit({type:'assistant', message:{content:[{type:'text',text}]}})
    emit({type:'result',subtype:'success',is_error:false,result:text,usage:{input_tokens:32,output_tokens:4}})
  } finally {
    input.close()
    process.stdin.pause()
    await client.close()
  }
}
