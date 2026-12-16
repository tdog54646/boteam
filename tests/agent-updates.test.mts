import type { Version } from '../desktop/agent-versions.mts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { AgentUpdates } from '../desktop/agent-updates.mts'

const outdated = {installed:'1.0.0', latest:'1.1.0', available:true}
const current = {installed:'1.1.0', latest:'1.1.0', available:false}
const unknown = {installed:'1.0.0', latest:null, available:null}

async function fixture(t: TestContext, probe: typeof import('../desktop/agent-versions.mts').probeAgentVersion = async () => outdated) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-cli-updates-'))
  const bin = join(root, 'claude')
  const attempts = join(root, 'attempts')
  const release = join(root, 'release')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
fs.appendFileSync(${JSON.stringify(attempts)}, process.argv.slice(2).join(' ') + '\\n')
process.stdout.write('开始更新\\n')
const done = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(release)})) return
  clearInterval(done)
  const code = Number(fs.readFileSync(${JSON.stringify(release)},'utf8'))
  process.stderr.write('api_key=secret_faked_for_test\\n')
  process.stdout.write(code ? 'fixture failure\\n' : 'fixture success\\n')
  process.exitCode = code
}, 20)
`, {mode:0o755})
  const changed: ReturnType<AgentUpdates['snapshot']>[] = []
  const updates = new AgentUpdates({locate:async () => partial({bin}), probe, notify:() => changed.push(updates.snapshot())})
  t.after(async () => { await updates.close(); await rm(root, {recursive:true, force:true}) })
  return {updates, attempts, release, changed}
}

async function check(updates: AgentUpdates, force = false) {
  updates.checkVersions({providers:['claude','claude-agent-teams'], force})
  return until(() => updates.versionSnapshot().claude, version => !version.checking)
}

async function until<T>(read: () => T, matches: (value: NonNullable<T>) => boolean) {
  const deadline = performance.now() + 20_000
  do {
    const data = read()
    if (data != null && matches(data)) return data
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (performance.now() < deadline)
  assert.fail('Timed out waiting for update state: ' + JSON.stringify(read()))
}

test('two windows and both Claude profiles share one background update, status and sanitized output', async t => {
  const {updates, attempts, release, changed} = await fixture(t)
  await check(updates)
  const first = updates.start('claude')
  const again = updates.start('claude-agent-teams')
  assert.equal(first.id, again.id)
  assert.equal(updates.snapshot().claude!.status, 'running')
  await until(() => updates.read('claude-agent-teams'), job => job.log.includes('开始更新'))
  assert.equal(await readFile(attempts,'utf8'), 'update\n')
  assert.equal(updates.busy, true)
  await writeFile(release, '0')
  const job = await until(() => updates.read('claude'), s => s.status === 'success')
  assert.match(job.log, /fixture success/)
  assert.doesNotMatch(job.log, /secret_faked_for_test/)
  assert.equal(job.code, 0)
  assert.equal(updates.busy, false)
  assert.equal(updates.read('claude-agent-teams')!.id, first.id)
  assert.deepEqual([...new Set(changed.flatMap(state => state.claude ? [state.claude.status] : []))], ['running','success'])
  assert.equal(Reflect.get(updates.snapshot().claude!, 'log'), undefined)
})

test('a failed update preserves its log and can be retried; unsupported providers never start', async t => {
  const {updates, attempts, release} = await fixture(t)
  await check(updates)
  assert.throws(() => updates.start('__proto__'))
  assert.throws(() => updates.start('aider'))
  await writeFile(release, '12')
  const first = updates.start('claude-agent-teams')
  const failed = await until(() => updates.read('claude'), s => s.status === 'failed')
  assert.equal(failed.code, 12)
  assert.match(failed.log, /fixture failure/)
  await writeFile(release, '0')
  await check(updates)
  const retry = updates.start('claude')
  assert.notEqual(retry.id, first.id)
  const done = await until(() => updates.read('claude'), s => s.status === 'success')
  assert.doesNotMatch(done.log, /fixture failure/)
  assert.equal(await readFile(attempts,'utf8'), 'update\nupdate\n')
})

test('closing the application releases a live update and rejects further starts', async t => {
  const {updates} = await fixture(t)
  await check(updates)
  updates.start('claude')
  await until(() => updates.read('claude'), job => job.log.includes('开始更新'))
  await updates.close()
  assert.equal(updates.busy, false)
  assert.equal(updates.read('claude')!.status, 'failed')
  assert.throws(() => updates.start('claude'), /关闭/)
})

test('checks coalesce across profiles and windows; reentering Settings clears an obsolete update offer', async t => {
  let probes = 0
  let next = Promise.withResolvers<{ installed: string; latest: string; available: boolean; }>()
  const {updates} = await fixture(t, async () => { probes++; return next.promise })
  const one = check(updates)
  const other = check(updates, true)
  next.resolve(outdated)
  await Promise.all([one, other])
  assert.equal(probes, 1)
  next = Promise.withResolvers()
  const refresh = check(updates)
  assert.equal(updates.versionSnapshot().claude!.available, null)
  assert.equal(updates.versionSnapshot().claude!.checking, true)
  assert.throws(() => updates.start('claude'), /版本/)
  next.resolve(current)
  assert.deepEqual(await refresh, {...current, checking:false})
  assert.equal(probes, 2)
  assert.deepEqual(await check(updates), {...current, checking:false})
  assert.equal(probes, 2)
  assert.throws(() => updates.start('claude'), /版本/)
})

test('a stale or unknown release cannot execute the updater', async t => {
  let result: Version = outdated
  const {updates, attempts} = await fixture(t, async () => result)
  await check(updates)
  result = current
  updates.start('claude')
  await until(() => updates.read('claude'), job => job.status === 'failed')
  assert.equal((await check(updates)).available, false)
  await assert.rejects(readFile(attempts), {code:'ENOENT'})
  result = unknown
  assert.equal((await check(updates,true)).available, null)
  assert.throws(() => updates.start('claude'), /版本/)
})

test('completion invalidates the update badge before the post-update version probe finishes', async t => {
  let probes = 0
  const after = Promise.withResolvers<{ installed: string; latest: string; available: boolean; }>()
  const {updates, release} = await fixture(t, async () => ++probes < 3 ? outdated : after.promise)
  await check(updates)
  await writeFile(release, '0')
  updates.start('claude')
  await until(() => updates.read('claude'), job => job.status === 'success')
  assert.equal(updates.versionSnapshot().claude!.available, null)
  assert.equal(updates.versionSnapshot().claude!.checking, true)
  assert.throws(() => updates.start('claude-agent-teams'), /版本/)
  after.resolve(current)
  assert.deepEqual(await check(updates), {...current, checking:false})
  assert.equal(probes, 3)
})

test('an offline source is cached briefly; successful version checks have a longer cache lifetime', async t => {
  const now = Date.now()
  let elapsed = 0, probes = 0
  t.mock.method(Date, 'now', () => now + elapsed)
  const {updates} = await fixture(t, async () => {
    if (++probes === 1) throw new Error('offline')
    return current
  })
  assert.equal((await check(updates)).available, null)
  elapsed += 30_000
  assert.equal((await check(updates)).available, null)
  assert.equal(probes, 1)
  elapsed += 31_000
  assert.equal((await check(updates)).available, false)
  assert.equal(probes, 2)
  elapsed += 14 * 60_000
  await check(updates)
  assert.equal(probes, 2)
  elapsed += 60_001
  await check(updates)
  assert.equal(probes, 3)
})

test('inventory scheduling limits concurrent probes and resolves only server-authorized executables', async t => {
  const selected = ['claude-agent-teams', 'claude', 'grok', 'copilot', 'omp', 'goose', 'aider']
  const called: string[] = [], gates: PromiseWithResolvers<void>[] = []
  let active = 0, maximum = 0
  const updates = new AgentUpdates({
    locate:async provider => partial({bin:provider === 'goose' ? null : '/test/' + provider}),
    probe:async (agent, bin) => {
      assert.ok(typeof agent !== 'string')
      assert.equal(bin, '/test/' + agent.id)
      called.push(agent.id)
      active++
      maximum = Math.max(active, maximum)
      const gate = Promise.withResolvers<void>()
      gates.push(gate)
      await gate.promise
      active--
      return current
    },
    notify() {},
  })
  t.after(() => updates.close())
  assert.throws(() => updates.checkVersions({providers:['../../my-cli']}), /参数/)
  assert.throws(() => updates.checkVersions({force:'yes' as unknown as boolean}), /参数/)
  assert.throws(() => updates.checkVersions({providers:['__proto__']}), /参数/)
  const queued = updates.checkVersions({providers:selected})
  assert.deepEqual(Object.keys(queued).sort(), ['claude','copilot','goose','grok','omp'])
  assert.ok(Object.values(queued).every(version => version.checking))
  await until(() => gates.length, (n: number) => n === 3)
  for (const gate of gates) gate.resolve()
  await until(() => gates.length, (n: number) => n === 4)
  gates.at(-1)!.resolve()
  await until(() => updates.versionSnapshot(), table => Object.values(table).every(v => !v.checking))
  assert.equal(maximum, 3)
  assert.deepEqual(called.sort(), ['claude','copilot','grok','omp'])
  assert.equal(updates.versionSnapshot().goose!.available, null)
})

test('app shutdown aborts active probes and discards queued checks without starting more processes', async () => {
  const seen: AbortSignal[] = []
  const updates = new AgentUpdates({
    locate:async id => partial({bin:'/test/' + id}),
    probe:(_agent, _bin, {signal} = {}) => {
      assert.ok(signal)
      seen.push(signal)
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once:true}))
    },
    notify() {},
  })
  updates.checkVersions({providers:['claude','copilot','grok','omp','goose']})
  await until(() => seen.length, (count: number) => count === 3)
  await updates.close()
  assert.equal(seen.length, 3)
  assert.ok(seen.every(signal => signal.aborted))
  assert.throws(() => updates.checkVersions({force:true}), /关闭/)
})

test('the production probe and updater use the same installed binary and clear the offer after a verified upgrade', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-version-integration-'))
  const bin = join(root, 'grok'), versionFile = join(root, 'version')
  await writeFile(versionFile, '1.0.0')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs'), file = ${JSON.stringify(versionFile)}
if (process.argv[2] === '--version') console.log('grok ' + fs.readFileSync(file, 'utf8'))
else if (process.argv[2] === 'update') fs.writeFileSync(file, '1.1.0')
else process.exitCode = 1
`, {mode:0o755})
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://registry.npmjs.org/@xai-official%2fgrok/latest')
    return Response.json({version:'1.1.0'})
  })
  const updates = new AgentUpdates({locate:async () => partial({bin}), notify() {}})
  t.after(async () => { await updates.close(); await rm(root, {recursive:true, force:true}) })
  updates.checkVersions({providers:['grok']})
  const observed = () => updates.versionSnapshot().grok
  assert.deepEqual(await until(observed, v => !v.checking), {...outdated, checking:false})
  updates.start('grok')
  await until(() => updates.read('grok'), j => j.status === 'success')
  assert.deepEqual(await until(observed, v => !v.checking), {...current, checking:false})
  assert.equal(await readFile(versionFile, 'utf8'), '1.1.0')
  assert.throws(() => updates.start('grok'), /版本/)
})
