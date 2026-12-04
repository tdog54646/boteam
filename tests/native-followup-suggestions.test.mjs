import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sampleCodexFollowup } from '../desktop/adapters/codex-followup.mjs'
import * as claude from '../desktop/adapters/claude.mjs'

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'boteam-prediction-protocol-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('Codex prediction uses a separate empty source and only samples the selected model', async (t) => {
  const dir = await scratch(t),
    methods = []
  let turnId, source
  const prompt = 'Reference: a test public summary.'
  const rpc = {
    async request(method, p) {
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
      rpc,
      { provider: 'bound' },
      { bot: { model: 'chosen' }, instructions: 'Draft only.', prompt },
      dir,
    ),
    'Ask about the sample',
  )
  assert.deepEqual(methods, ['config/read', 'thread/resume', 'thread/sample'])
})

test('Claude prediction receives public text on stdin, no tools, no chat to resume and the selected model', async (t) => {
  const dir = await scratch(t),
    bin = join(dir, 'claude.cjs')
  await writeFile(
    bin,
    `#!/usr/bin/env node
const fs=require('node:fs')
fs.writeFileSync(__dirname+'/observed',JSON.stringify({args:process.argv.slice(2),input:fs.readFileSync(0,'utf8'),cwd:process.cwd()}))
console.log(JSON.stringify({type:'result',is_error:false,result:'Which examples fit?'}))
`,
  )
  await chmod(bin, 0o700)
  assert.equal(
    await claude.followupSuggestion({
      account: { bin, source: dir, identity: 'native:claude', provider: 'claude' },
      bot: { model: 'chosen' },
      instructions: 'Only predict.',
      transcript: 'Public context',
      signal: new AbortController().signal,
    }),
    'Which examples fit?',
  )
  const { args, input, cwd } = JSON.parse(await readFile(join(dir, 'observed'), 'utf8'))
  assert.equal(input, 'Public context')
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
})
