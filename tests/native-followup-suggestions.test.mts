import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sampleCodexFollowup } from '../desktop/adapters/codex-followup.mts'
import * as claude from '../desktop/adapters/claude.mts'

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'boteam-prediction-protocol-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const pixel = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYkNABAAL8AXmZYPM0AAAAAElFTkSuQmCC',
}

interface SampleParams {
  cwd: string
  sandbox: string
  config: { mcp_servers: { external: { enabled: boolean } } }
  path: string
  threadId: string
  expectedTurnId: string
  model: string
  prompt: string
  disableMcp: boolean
}

async function checkCodexSample(t: TestContext, images: (typeof pixel)[]) {
  const dir = await scratch(t),
    methods: string[] = []
  let turnId: string, source: string
  const prompt = 'Reference: a test public summary.'
  const rpc = {
    async request(method: string, p: SampleParams) {
      methods.push(method)
      if (method === 'config/read') return { config: { mcp_servers: { external: {} } } }
      if (method === 'thread/resume') {
        assert.equal(p.cwd, dir)
        assert.equal(p.sandbox, 'read-only')
        assert.equal(p.config.mcp_servers.external.enabled, false)
        const frames = (await readFile(p.path, 'utf8'))
          .trim()
          .split('\n')
          .map((s) => JSON.parse(s))
        assert.ok(!JSON.stringify(frames).includes(prompt))
        const messages = frames.filter(frame => frame.type === 'response_item').map(frame => frame.payload)
        assert.deepEqual(messages, images.length ? [{
          type: 'message',
          role: 'user',
          content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + pixel.data }],
        }] : [])
        turnId = frames.at(-1).payload.turn_id
        source = p.threadId
        assert.equal(frames[0].payload.id, source)
        return {
          thread: { id: source, turns: [{ id: turnId }] },
          model: 'chosen',
          modelProvider: 'bound',
          sandbox: { type: 'readOnly' },
          approvalPolicy: 'never',
        }
      }
      assert.equal(method, 'thread/sample')
      assert.equal(p.threadId, source)
      assert.equal(p.expectedTurnId, turnId)
      assert.equal(p.model, 'chosen')
      assert.equal(p.prompt, prompt)
      assert.equal(p.disableMcp, true)
      return { sourceTurnId: turnId, text: 'Ask about the sample' }
    },
  }
  assert.equal(
    await sampleCodexFollowup(
      rpc as unknown as Parameters<typeof sampleCodexFollowup>[0],
      partial({ provider: 'bound' }),
      partial({ bot: { model: 'chosen' }, instructions: 'Draft only.', prompt, images }),
      dir,
    ),
    'Ask about the sample',
  )
  assert.deepEqual(methods, ['config/read', 'thread/resume', 'thread/sample'])
}

test('Codex prediction uses a separate empty source and only samples the selected model',
  t => checkCodexSample(t, []))
test('Codex peer reply samples the selected crop as image content in its private rollout',
  t => checkCodexSample(t, [pixel]))

async function checkClaudeReply(t: TestContext, images: (typeof pixel)[]) {
  const dir = await scratch(t),
    bin = join(dir, 'claude.cjs')
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs=require('node:fs')
fs.writeFileSync(__dirname+'/observed',JSON.stringify({args:process.argv.slice(2),input:fs.readFileSync(0,'utf8'),cwd:process.cwd()}))
if (process.argv.includes('--input-format')) console.log(JSON.stringify({type:'system',subtype:'init'}))
console.log(JSON.stringify({type:'result',is_error:false,result:'Which examples fit?'}))
`,
  )
  await chmod(bin, 0o700)
  const getReply = images.length ? claude.answerPeerQuestion : claude.followupSuggestion
  assert.equal(
    await getReply(partial({
      account: { bin, source: dir, identity: 'native:claude', provider: 'claude' },
      bot: { model: 'chosen' },
      instructions: 'Only predict.',
      transcript: 'Public context',
      images,
      signal: new AbortController().signal,
    })),
    'Which examples fit?',
  )
  const { args, input, cwd } = JSON.parse(await readFile(join(dir, 'observed'), 'utf8'))
  if (images.length) {
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json')
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
    assert.ok(args.includes('--verbose'))
    const { message } = JSON.parse(input)
    assert.deepEqual(message, { role: 'user', content: [
      { type: 'text', text: 'Public context' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pixel.data } },
    ] })
  } else {
    assert.equal(input, 'Public context')
    assert.equal(args[args.indexOf('--output-format') + 1], 'json')
  }
  assert.equal(args.includes(input), false)
  assert.notEqual(cwd, dir)
  for (const option of [
    '--strict-mcp-config',
    '--safe-mode',
    '--no-session-persistence',
    '--disable-slash-commands',
  ])
    assert.ok(args.includes(option))
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.equal(args[args.indexOf('--model') + 1], 'chosen')
  assert.equal(args.includes('--resume'), false)
}

test('Claude prediction receives public text on stdin, no tools, no chat to resume and the selected model',
  t => checkClaudeReply(t, []))
test('Claude peer reply streams the selected crop and question as one tool-free user message',
  t => checkClaudeReply(t, [pixel]))

test('Claude one-shot failures expose only safe diagnostics, never argv, prompts or provider output', async t => {
  const dir = await scratch(t), bin = join(dir,'claude.cjs')
  const request = (signal = new AbortController().signal, images: (typeof pixel)[] = []) => claude.followupSuggestion(partial({
    account:{bin,source:dir,identity:'native:claude',provider:'claude'}, bot:{},
    instructions:'private-instructions',transcript:'private-transcript',signal,images,
  }))
  const check = (code: string) => (error: unknown) => {
    assert.ok(error instanceof Error && 'code' in error)
    assert.equal(error.code,code)
    assert.doesNotMatch(error.message + JSON.stringify(error), /private-|--system-prompt|Command failed|claude\.cjs/)
    return true
  }
  await assert.rejects(request(),check('CLAUDE_UNAVAILABLE'))
  await writeFile(bin,`#!/usr/bin/env node
const fs=require('node:fs')
const {result,stderr,wait}=JSON.parse(fs.readFileSync(__dirname+'/scenario'))
fs.readFileSync(0)
if(wait) setInterval(()=>{},1000)
else {
  if(process.argv.includes('--input-format')) console.log(JSON.stringify({type:'system',subtype:'init'}))
  if(result) console.log(JSON.stringify({type:'result',is_error:true,...result}))
  console.error((stderr||'')+' private-log')
  process.exitCode = result?.exit ?? 1
}
`, {mode:0o700})
  for (const [code,scenario,images] of [
    ['CLAUDE_AUTH',{result:{api_error_status:401,result:'private-details'}}],
    ['CLAUDE_LIMIT',{result:{api_error_status:429,result:'private-details'}}, [pixel]],
    ['CLAUDE_MODEL',{result:{result:'Unknown model private-model',exit:0}}],
    ['CLAUDE_CONTEXT',{result:{result:'Prompt too long'}}],
    ['CLAUDE_OPTIONS',{stderr:"error: unknown option '--private-flag'"}],
    ['CLAUDE_NETWORK',{result:{errors:['Connection error.']}}],
    ['CLAUDE_FAILED',{stderr:'private-unrecognized'}],
    ['CLAUDE_RESPONSE',{result:{result:'x'.repeat(300_000)}}],
  ] satisfies [string, object, (typeof pixel)[]?][]) {
    await writeFile(join(dir,'scenario'),JSON.stringify(scenario))
    await assert.rejects(request(undefined,images),check(code))
  }
  await writeFile(join(dir,'scenario'),JSON.stringify({wait:true}))
  await assert.rejects(request(AbortSignal.timeout(100)),check('CLAUDE_TIMEOUT'))
  const controller = new AbortController()
  const reply = request(controller.signal)
  controller.abort()
  await assert.rejects(reply,{name:'AbortError'})
})
