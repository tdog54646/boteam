import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

type ToolInput = Record<string, unknown> & {old_string?: string; new_string?: string}
type ToolRequest = {type: 'tool_use'; id: string; name: string; input: ToolInput}
type ToolResult = {type: 'tool_result'; tool_use_id: string; is_error?: boolean; content?: string | {text: string}[]}
type Frame = {type: string; is_error?: boolean; subtype?: string; message?: {content?: (ToolRequest | ToolResult | {type: 'text'; text: string})[]}}

const command = 'node verify.mjs'
const script = fileURLToPath(import.meta.url)
const run = promisify(execFile)
const asShellWord = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"

// A PreToolUse hook also checks tools which the CLI would normally auto-approve.
export function allowedInput(name: string, input: ToolInput | undefined, target: string) {
  if (name === 'Bash') return input?.command === command && !input.run_in_background && !input.dangerouslyDisableSandbox
  return ['Read','Edit'].includes(name) && typeof input?.file_path === 'string' &&
    resolve(dirname(target), input.file_path) === target
}

async function guard(target: string, audit: string) {
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  const {tool_name:name, tool_input:input} = JSON.parse(raw)
  const allowed = allowedInput(name, input, target)
  await appendFile(audit, JSON.stringify({name, allowed}) + '\n', {mode:0o600})
  process.stdout.write(JSON.stringify({hookSpecificOutput:{
    hookEventName:'PreToolUse', permissionDecision:allowed ? 'allow' : 'deny',
    permissionDecisionReason:allowed ? 'Gateway smoke fixture operation' : 'Outside this smoke project or command',
  }}))
}

export function verifyTranscript(frames: Frame[], {target,before,after}: {target: string; before: string; after: string}) {
  const sequence = ['Read','Edit','Bash']
  let current: ToolRequest | undefined, completed = 0
  for (const frame of frames) {
    for (const block of frame.message?.content ?? []) {
      if (frame.type === 'assistant' && block.type === 'tool_use') {
        assert.equal(current, undefined, 'Concurrent or unresolved tool use')
        assert.equal(block.name, sequence[completed], 'Incorrect tool order')
        assert.ok(allowedInput(block.name, block.input, target), 'Tool ran outside the smoke contract')
        if (block.name === 'Edit') {
          assert.equal(block.input.old_string?.trimEnd(), before)
          assert.equal(block.input.new_string?.trimEnd(), after)
        }
        assert.ok(block.id, 'Missing tool call ID')
        current = block
      }
      if (frame.type === 'user' && block.type === 'tool_result') {
        assert.ok(current, 'Tool result without a matching request')
        assert.equal(block.tool_use_id, current.id)
        assert.ok(!block.is_error, current.name + ' failed')
        const output = typeof block.content === 'string' ? block.content :
          (block.content ?? []).map(part => part.text).join('\n')
        if (current.name === 'Read') assert.ok(output.includes(before), 'Read missed the random file content')
        if (current.name === 'Bash') assert.ok(output.includes('SMOKE_CHECK_OK'), 'Verification command failed')
        current = undefined
        completed++
      }
    }
  }
  assert.equal(completed, sequence.length, 'Missing successful tool round-trips')
  assert.equal(frames.at(-1)?.type, 'result')
  assert.equal(frames.at(-1)?.subtype, 'success')
  assert.equal(frames.at(-1)?.is_error, false)
}

export async function createSmokeProject(project: string) {
  const tag = randomBytes(16).toString('hex'), receipt = randomBytes(24).toString('hex')
  const before = 'before-' + tag, after = 'after-' + tag
  const target = join(project,'task.txt')
  await writeFile(target,before+'\n',{mode:0o600,flag:'wx'})
  await writeFile(join(project,'verify.mjs'),[
    "import assert from 'node:assert/strict'",
    "import { readFile, writeFile } from 'node:fs/promises'",
    "assert.equal(await readFile('task.txt','utf8'), " + JSON.stringify(after + '\n') + ')',
    "await writeFile('receipt.txt', " + JSON.stringify(receipt) + ", {mode:0o600,flag:'wx'})",
    "console.log('SMOKE_CHECK_OK')",
  ].join('\n'),{flag:'wx'})
  const prompt = [
    'This is an end-to-end file-tool check. Execute exactly three tool calls in this order.',
    'SMOKE_TARGET=' + target,
    '1. Read that file. Its single line starts with before- followed by a random lowercase hex value.',
    '2. Use Edit on that file to replace the entire before-<hex> value with after-<same hex>. Preserve the newline.',
    '3. Use Bash for exactly this command in the current project: node verify.mjs',
    'After it prints SMOKE_CHECK_OK, finish with a short confirmation.',
  ].join('\n')
  async function verifyFiles() {
    assert.equal(await readFile(target,'utf8'),after+'\n','Edit did not reach the local project')
    assert.equal(await readFile(join(project,'receipt.txt'),'utf8'),receipt,'Command did not complete in the local project')
  }
  return {before,after,target,prompt,verifyFiles}
}

async function smoke({url=process.env.BOTEAM_GATEWAY_URL, key=process.env.BOTEAM_GATEWAY_KEY,
  model=process.env.BOTEAM_GATEWAY_MODEL} = {}) {
  if (!url || !key || !model) throw new Error('Set BOTEAM_GATEWAY_URL, BOTEAM_GATEWAY_KEY and BOTEAM_GATEWAY_MODEL')
  const base = new URL(url)
  if (!['http:','https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash)
    throw new Error('Use the HTTP(S) gateway base URL without credentials or query parameters')
  base.pathname = base.pathname.replace(/\/(?:v1\/?)?$/, '')
  const endpoint = base.href.replace(/\/$/, '')
  const models = await fetch(endpoint + '/v1/models', {
    headers:{'x-api-key':key,'anthropic-version':'2023-06-01'}, redirect:'error', signal:AbortSignal.timeout(10000),
  })
  if (!models.ok) throw new Error('Gateway model discovery failed (HTTP ' + models.status + ')')
  if (!(await models.json()).data?.some((entry: {id: string}) => entry.id === model)) throw new Error('Gateway did not advertise the selected model')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-gateway-smoke-')))
  try {
    const project = join(root, 'project'), home = join(root,'home'), temp = join(root,'tmp')
    await Promise.all([project,home,temp].map(dir => mkdir(dir,{mode:0o700})))
    const {before,after,target,prompt,verifyFiles} = await createSmokeProject(project)
    const audit = join(root,'permissions.jsonl')
    const settings = {hooks:{PreToolUse:[{matcher:'.*',hooks:[{
      type:'command', command:[process.execPath, script, '--guard', target, audit].map(asShellWord).join(' '),
    }]}]}}
    const env = {
      PATH:process.env.PATH, HOME:home, TMPDIR:temp, CLAUDE_CONFIG_DIR:join(home,'.claude'),
      ANTHROPIC_BASE_URL:endpoint, ANTHROPIC_AUTH_TOKEN:key, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      DISABLE_AUTOUPDATER:'1', DISABLE_ERROR_REPORTING:'1', DISABLE_TELEMETRY:'1',
    }
    const args = ['-p','--output-format','stream-json','--verbose','--setting-sources','',
      '--settings',JSON.stringify(settings),'--tools','Read,Edit,Bash','--permission-mode','dontAsk',
      '--allowedTools','Read','Edit','Bash('+command+')','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
      '--disable-slash-commands','--no-session-persistence','--model',model,'--max-turns','8','--',prompt]
    const bin = process.env.BOTEAM_LOCAL_CLAUDE || 'claude'
    const {stdout} = await run(bin, args, {cwd:project, env, timeout:150000, maxBuffer:16*1024*1024, killSignal:'SIGKILL'})
      .catch(error => {
        const last = error.stdout?.trim().split('\n').at(-1)
        let note
        try { const f=JSON.parse(last); note=f.result || f.errors?.join(' ') } catch {}
        const detail = (note || error.stderr || String(error.code)).replaceAll(key,'[redacted]').slice(0,600)
        throw new Error('Local Claude CLI failed: '+detail)
      })
    const frames = stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    verifyTranscript(frames, {target,before,after})
    await verifyFiles()
    const checked = (await readFile(audit,'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(checked,[{name:'Read',allowed:true},{name:'Edit',allowed:true},{name:'Bash',allowed:true}])
    console.log('Verified local Claude Code: Read → Edit → Bash. Random file contents and command receipt matched.')
  } finally {
    await rm(root,{recursive:true,force:true})
  }
}

async function offlineSmoke() {
  const {createGateway} = await import('../services/claude-gateway/server.mts')
  const {checkSubscription} = await import('../services/claude-gateway/launch.mts')
  const cwd = await mkdtemp(join(tmpdir(),'boteam-gateway-host-double-'))
  const bin = fileURLToPath(new URL('../tests/fixtures/gateway-claude-double.mts', import.meta.url))
  const config = {bin,cwd,key:randomBytes(32).toString('hex'),model:'claude-sonnet-4-6',
    env:{HOME:cwd,TMPDIR:cwd,PATH:process.env.PATH}}
  const server = createGateway(config)
  try {
    await checkSubscription(config,cwd)
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject)
      server.listen(0,'127.0.0.1',resolve)
    })
    await smoke({url:'http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port,key:config.key,model:config.model})
    console.log('Upstream was the deterministic test double over the real MCP bridge. No remote subscription was used.')
  } finally {
    if (server.listening) await new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })
    await rm(cwd,{recursive:true,force:true})
  }
}

async function dualNativeSmoke() {
  const {startDualNative} = await import('../tests/fixtures/claude-gateway-model.mts')
  const key = randomBytes(32).toString('hex'), model = 'claude-sonnet-4-6'
  const bin = process.env.BOTEAM_GATEWAY_CLAUDE || process.env.BOTEAM_LOCAL_CLAUDE || 'claude'
  const {url,stop} = await startDualNative({key,model,bin})
  try {
    await smoke({url,key,model})
    console.log('Verified two native Claude Code processes with a deterministic loopback model.')
  } finally {
    await stop()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const modes: Record<string, () => Promise<void>> = {'--guard':() => guard(process.argv[3]!,process.argv[4]!),
    '--offline':offlineSmoke,'--dual-native':dualNativeSmoke}
  const task = process.argv[2] ? modes[process.argv[2]]?.() : smoke()
  if (!task) throw new Error('Unknown verification mode')
  task.catch(error => { console.error(error.message); process.exitCode=1 })
}
