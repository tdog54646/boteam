import type { WorkspaceTask } from './fixtures/task.mts'
import type { AgentAdapter, AgentAccount } from '../desktop/adapters/types.mts'
// BOTEAM_FANOUT_E2E=live runs the same group through the installed Codex and agy CLIs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import * as antigravity from '../desktop/adapters/antigravity.mts'
import * as codex from '../desktop/adapters/codex.mts'
import { redact } from '../desktop/native.mts'
import { Workspace } from '../desktop/workspace.mts'
import { boundAccount } from './fixtures/live-group-account.mts'

const execute = promisify(execFile)
const mode = process.env.BOTEAM_FANOUT_E2E || 'offline'
const lead = '调度员', hasher = '摘要员', adder = '统计员'
const tasks = new Map([
  [hasher, '在你自己的当前目录写 worker.mjs。它用 Node.js 标准库读取本目录 input.bin，计算 SHA-256，把 64 位小写摘要写到 result.txt。运行脚本，另用命令打印 result.txt 的前 12 位作为校验码，然后在群里回复 CHECKSUM= 加这 12 个字符。'],
  [adder, '在你自己的当前目录写 worker.mjs。它用 Node.js 标准库读取本目录 numbers.json（整数数组），计算总和，将十进制整数写到 result.txt。运行脚本，读取 result.txt，然后在群里回复 SUM=<总和>。'],
])
const digest = (buffer: Uint8Array) => createHash('sha256').update(buffer).digest('hex')
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], {encoding:'utf8'}).trim()
const mentions = (text: string, value: string | number) => text.replace(/[\s`*_]/g, '').includes(String(value))
const read = (cwd: string, file: string) => readFile(join(cwd, file), 'utf8')
const missing = (cwd: string, file: string) => assert.rejects(read(cwd, file), {code:'ENOENT'})

async function waitForTurns(ws: Workspace, chatId: string) {
  while (ws.lanes.size) {
    const bad = ws.db.get<{error:string}>("SELECT status,error FROM tasks WHERE chatId=? AND status IN ('approval','failed','interrupted') LIMIT 1", chatId)
    assert.ok(!bad, bad?.error || '原生回合等待批准')
    await delay(50)
  }
  const bad = ws.db.get<{error:string}>("SELECT status,error FROM tasks WHERE chatId=? AND status!='done' LIMIT 1", chatId)
  assert.ok(!bad, bad?.error || '原生回合未完成')
}

interface Observation {
  bot: string
  name: string
  cwd: string
  thread?: string | null
  start: number
  end?: number
  prompt: string
  activity: number[]
  session?: string
}
type Account = Pick<AgentAccount, 'id' | 'provider' | 'identity' | 'status'> & {source?: string}

// Native turn journals include time spent waiting for the first model output. agy can
// buffer all visible tool activity until after another, already-active CLI has finished.
async function nativeInterval(call: Observation, account: Account) {
  assert.ok(call.session && call.end && account.source)
  let file
  if (account.provider === 'antigravity') {
    file = join(account.source, '.gemini', 'antigravity-cli', 'brain', call.session, '.system_generated', 'logs', 'transcript.jsonl')
  } else {
    const files = await readdir(account.source, {recursive:true})
    const rollout = files.find(path => path.endsWith(call.session + '.jsonl'))
    if (rollout) file = join(account.source, rollout)
  }
  const records: {type: string; timestamp: string}[] = []
  if (file) {
    const lines = createInterface({input:createReadStream(file), crlfDelay:Infinity})
    try {
      for await (const line of lines) {
        if (!line.trim()) continue
        const row = JSON.parse(line)
        const timestamp = row.timestamp || row.created_at
        const at = Date.parse(timestamp)
        if (at >= call.start - 1000 && at <= call.end)
          records.push({type:row.type === 'event_msg' ? row.payload?.type : row.type, timestamp})
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    } finally { lines.close() }
  }
  if (account.provider === 'antigravity') {
    const input = records.find(row => row.type === 'USER_INPUT')
    const response = records.findLast(row => row.type === 'PLANNER_RESPONSE')
    if (input && response) {
      // The current agy transcript truncates timestamps to whole seconds.
      const resolution = input.timestamp.includes('.') ? 0 : 999
      return {start:Date.parse(input.timestamp)+resolution, end:Date.parse(response.timestamp), source:'agy transcript'}
    }
  } else {
    const start = records.find(row => row.type === 'task_started')
    const end = records.findLast(row => row.type === 'task_complete')
    if (start && end) return {start:Date.parse(start.timestamp), end:Date.parse(end.timestamp), source:'Codex rollout'}
  }
  // Older CLI builds may expose only live events. These provide a conservative lower bound.
  assert.ok(call.activity.length)
  return {start:call.activity[0]!, end:call.activity.at(-1)!, source:'CLI events'}
}

async function fixtureTurn(scope: WorkspaceTask) {
  await scope.emit({type:'identity', key:scope.account.identity, value:scope.bot.name})
  await scope.emit({type:'session', value:scope.threadId || randomUUID()})
  if (!scope.threadId) return scope.emit({type:'text', value:'READY'})
  if (scope.bot.name === lead) {
    if (scope.reviewDelegation) {
      const {members, requestBatch} = scope.reviewDelegation
      assert.ok(members && requestBatch)
      const assignments = [...tasks].map(([name, task]) => ({botId:members.find(m => m.name === name)!.id, task}))
      await requestBatch(assignments, 'fixture-parallel-dispatch')
      return scope.emit({type:'text', value:'已将两个任务提交给群内的同事。'})
    }
    const sha256Prefix = /CHECKSUM=([0-9a-f]{12})/.exec(scope.prompt)?.[1]
    const sum = /\bSUM=(-?\d+)/.exec(scope.prompt)?.[1]
    assert.ok(sha256Prefix && sum, '续办的原生输入须包含两项任务的实际数值')
    await writeFile(join(scope.cwd, 'summary.json'), JSON.stringify({sha256Prefix, sum:Number(sum)}))
    return scope.emit({type:'text', value:'已在 summary.json 汇总两位同事的结果。'})
  }
  await scope.emit({type:'tool', kind:'command', value:'计算当前目录中的输入'})
  const hashing = scope.bot.name === hasher
  const script = hashing
    ? "import {readFile,writeFile} from 'node:fs/promises'\nimport {createHash} from 'node:crypto'\nawait writeFile('result.txt',createHash('sha256').update(await readFile('input.bin')).digest('hex'))\n"
    : "import {readFile,writeFile} from 'node:fs/promises'\nconst values = JSON.parse(await readFile('numbers.json','utf8'))\nawait writeFile('result.txt',String(values.reduce((total,n) => total+n,0)))\n"
  await writeFile(join(scope.cwd, 'worker.mjs'), script)
  await execute(process.execPath, ['worker.mjs'], {cwd:scope.cwd})
  const result = (await read(scope.cwd, 'result.txt')).trim()
  return scope.emit({type:'text', value:hashing ? 'CHECKSUM=' + result.slice(0,12) : 'SUM=' + result})
}

test('one Codex delegates different coding tasks to agy and another Codex, then resumes once with both results', {timeout:600000}, async t => {
  assert.ok(['live','offline'].includes(mode))
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'boteam-fanout-')))
  const root = join(temp, 'state'), repo = join(temp, 'repo')
  let ws: Workspace
  const calls: Observation[] = []
  t.after(async () => {
    try { await ws?.close() } finally { await rm(temp, {recursive:true, force:true}) }
  })
  await Promise.all([mkdir(root), mkdir(repo)])
  git(repo, 'init', '-q')
  await writeFile(join(repo, 'README'), 'Local fan-out acceptance project\n')
  git(repo, 'add', 'README')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'baseline')
  const baseline = git(repo, 'rev-parse', 'HEAD')

  function observe(adapter: AgentAdapter) {
    return {...adapter, async run(scope: WorkspaceTask) {
      const call: Observation = {bot:scope.bot.id, name:scope.bot.name, cwd:await realpath(scope.cwd), thread:scope.threadId,
        start:Date.now(), prompt:scope.prompt, activity:[]}
      calls.push(call)
      try {
        await (mode === 'live' ? adapter.run : fixtureTurn)({...scope, emit(event) {
          if (event.type === 'session') call.session = event.value
          // Only count the active native turn, after session verification. agy can replay history on load.
          if (call.session && (event.type === 'text' || (event.type === 'tool' && event.kind !== 'meta')))
            call.activity.push(Date.now())
          return scope.emit(event)
        }})
      } finally { call.end = Date.now() }
    }}
  }
  ws = new Workspace({root, adapters:{antigravity:observe(antigravity), codex:observe(codex)}})
  const members = new Map<string, string>(), accounts = new Map<string, Account>()
  for (const [name, provider] of [[lead, 'codex'], [hasher, 'antigravity'], [adder, 'codex']] as const) {
    let account: Account
    if (mode === 'live') {
      const profileRoot = join(root, name)
      await mkdir(profileRoot)
      const initial = accounts.get(lead)!
      account = name === adder
        ? (await boundAccount(provider, profileRoot, {excludeIdentities:[initial.identity], optional:true})) || initial
        : await boundAccount(provider, profileRoot)
    } else account = {provider, id:randomUUID(), identity:name, status:'ready'}
    const {id, identity, ...info} = account
    if (!ws.db.get('SELECT 1 FROM accounts WHERE id=?', id))
      ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', id, provider, identity, JSON.stringify(info))
    accounts.set(name, account)
    members.set(name, await ws.handle('createBot', {accountId:id, name}))
  }

  const projectId = await ws.handle('createProject', {folders:[repo]})
  const chatId = await ws.handle('createChat', {kind:'group', name:'并行开发', members:[...members.values()], projectId, folder:repo})
  // This fixture exercises the explicit delegate_to_member protocol.
  await ws.handle('botSetGroupReply',{id:chatId,replyMode:{kind:'mentions',proactiveDelegation:false,autoRelay:false}})
  if (mode === 'live')
    await ws.handle('setComposerSettings', {chatId, botId:members.get(hasher)!, permission:'workspace-auto'})
  const send = (recipients: string[], text: string) => ws.handle('send', {chatId, recipients, text})
  await send([...members.values()], '请仅回复 READY，作为你在此群的初始回合。')
  await waitForTurns(ws, chatId)
  const initialCalls = calls.slice()
  const seeds = new Map(initialCalls.map(call => [call.name, call]))
  assert.equal(seeds.size, 3)
  assert.equal(initialCalls.length, 3)
  assert.equal(new Set(initialCalls.map(c => c.session).filter(Boolean)).size, 3)
  assert.equal(new Set(initialCalls.map(c => c.cwd)).size, 3)
  const trees = ws.db.all<{botId:string; root:string; cwd:string; branch:string; baseCommit:string}>('SELECT botId,root,cwd,branch,baseCommit FROM member_worktrees WHERE chatId=?', chatId)
  assert.equal(trees.length, 3)
  assert.equal(new Set(trees.map(tree => tree.branch)).size, 3)
  for (const tree of trees) {
    assert.notEqual(tree.cwd, repo)
    assert.equal(tree.cwd, calls.find(call => call.bot === tree.botId)!.cwd)
    assert.equal(tree.root, git(tree.cwd, 'rev-parse', '--show-toplevel'))
    assert.equal(tree.branch, git(tree.cwd, 'branch', '--show-current'))
    assert.equal(tree.baseCommit, baseline)
  }

  const bytes = randomBytes(128), numbers = Array.from({length:40}, () => randomInt(1000, 99999))
  const fullDigest = digest(bytes)
  const expected = {sha256Prefix:fullDigest.slice(0,12), sum:numbers.reduce((total, n) => total + n, 0)}
  await Promise.all([writeFile(join(seeds.get(hasher)!.cwd, 'input.bin'), bytes),
    writeFile(join(seeds.get(adder)!.cwd, 'numbers.json'), JSON.stringify(numbers))])
  const instructions = [...tasks].map(([name, task]) => name + '（ID ' + members.get(name) + '）' + task).join('\n')
  const messageId = await send([members.get(lead)!], '请用一次 delegate_to_member 工具调用，传入 assignments 数组，向以下两位成员同时派发两项不同的普通任务。\n' +
    instructions + '\n工具确认入队后结束这一轮。两位成员都返回结果后，在你自己的工作目录写 summary.json，内容为含 sha256Prefix（12 字符的校验码）和 sum（整数）的 JSON 对象，数值使用两位成员提供的实际结果，然后回复我。')
  await waitForTurns(ws, chatId)
  if (calls.length !== 7) {
    const messages = ws.db.all<{name:string; text:string}>('SELECT name,text FROM messages WHERE chatId=? AND taskId IS NOT NULL ORDER BY rowid', chatId)
    t.diagnostic(redact(JSON.stringify(messages.map(({name,text}) => [name, text.slice(0,250)]))))
  }
  assert.equal(calls.length, 7, '三次初始回合、一次发起、两个接单回合、一次续办')
  const [dispatch, ...following] = calls.slice(3)
  const results = following.slice(0, 2), resumed = following.at(-1)
  assert.ok(dispatch && resumed)
  assert.equal(dispatch.name, lead)
  assert.deepEqual(results.map(c => c.name).sort(), [hasher, adder].sort())
  assert.equal(resumed.name, lead)
  for (const call of calls.slice(3)) {
    const seed = seeds.get(call.name)!
    assert.equal(call.thread, seed.session)
    assert.equal(call.session, seed.session)
    assert.equal(call.cwd, seed.cwd)
  }
  assert.ok(resumed.start >= Math.max(...results.map(c => c.end!)), '发起者必须等两个 CLI 回合都结束再继续')
  const intervals = mode === 'live' ? await Promise.all(results.map(call => nativeInterval(call, accounts.get(call.name)!))) : []
  const overlap = mode === 'live'
    ? Math.min(...intervals.map(i => i.end)) - Math.max(...intervals.map(i => i.start))
    : null
  const parent = ws.db.get('SELECT id,botId,verifiedKey FROM tasks WHERE messageId=?', messageId)!
  const batch = ws.db.get('SELECT id,resumeTaskId,writerThreadId FROM group_reviews WHERE parentTaskId=? AND stopped=0', parent.id!)!
  const children = ws.db.all<{
    position: number; botId: string; verifiedKey: string; text: string; nativeThreadId: string; publishSeq: number
  }>(`SELECT c.position,t.botId,t.verifiedKey,m.text,m.nativeThreadId,m.publishSeq
    FROM group_review_children c JOIN tasks t ON t.id=c.taskId JOIN messages m ON m.taskId=t.id
    WHERE c.delegationId=? AND t.status='done' AND m.publishSeq IS NOT NULL ORDER BY c.position`, batch.id!)
  const receipt = ws.db.get<{
    botId: string; verifiedKey: string; author: string; publishSeq: number; nativeThreadId: string; finalSeq: number
  }>(`SELECT t.botId,t.verifiedKey,m.author,m.publishSeq,reply.nativeThreadId,reply.publishSeq AS finalSeq
    FROM tasks t JOIN messages m ON m.id=t.messageId JOIN messages reply ON reply.taskId=t.id
    WHERE t.id=? AND t.status='done'`, batch.resumeTaskId!)!
  const output = new Map(await Promise.all(results.map(async call =>
    [call.name, await read(call.cwd, 'result.txt').then(text => text.trim()).catch(error => error.code || error.name)] as const)))
  const summary = await read(resumed.cwd, 'summary.json').then(JSON.parse).catch(error => ({error:error.code || error.name}))
  // Emit only fixture values, native identifiers and database publication order, also on a failed assertion.
  t.diagnostic(JSON.stringify({mode, nativeTurns:calls.length, verifiedCodexAccounts:new Set([accounts.get(lead)!.identity, accounts.get(adder)!.identity]).size,
    originalThread:resumed.thread, worktreeBranches:trees.map(t => t.branch), workerActiveOverlapMs:overlap, nativeIntervals:intervals,
    childIntervals:results.map(c => ({bot:c.name, thread:c.session, firstActionMs:c.activity[0]!-dispatch.start, lastActionMs:c.activity.at(-1)!-dispatch.start})),
    firstSummaryActionMs:resumed.activity[0]!-dispatch.start, expected,
    actualSummary:{sha256Prefix:/^[0-9a-f]{1,64}$/.test(summary?.sha256Prefix) ? summary.sha256Prefix : null,
      sum:Number.isSafeInteger(summary?.sum) ? summary.sum : null},
    workerFilesMatch:output.get(hasher)===fullDigest && output.get(adder)===String(expected.sum),
    publishedReports:children.map(c => c.publishSeq), receiptSeq:receipt?.publishSeq, finalSeq:receipt?.finalSeq,
    returnedToOriginal:receipt?.nativeThreadId === seeds.get(lead)!.session}))
  if (mode === 'live') assert.ok(overlap! > 0, '两个已核验的原生工作回合须有交集：' + JSON.stringify(intervals))
  assert.ok(mentions(resumed.prompt, expected.sha256Prefix), '原始会话须收到摘要员算出的校验码')
  assert.ok(mentions(resumed.prompt, expected.sum), '原始会话须收到统计员算出的总和')
  assert.deepEqual(summary, expected)

  for (const call of results) {
    const hashing = call.name === hasher
    const value = String(hashing ? fullDigest : expected.sum)
    assert.equal(output.get(call.name), value)
    assert.ok((await read(call.cwd, 'worker.mjs')).trim())
    await missing(call.cwd, hashing ? 'numbers.json' : 'input.bin')
    await missing(call.cwd, 'summary.json')
  }
  for (const file of ['input.bin','numbers.json','worker.mjs','result.txt']) await missing(resumed.cwd, file)
  assert.equal(git(repo, 'status', '--porcelain'), '')

  assert.equal(parent.botId, members.get(lead))
  assert.equal(parent.verifiedKey, accounts.get(lead)!.identity)
  assert.equal(batch.writerThreadId, resumed.thread)
  assert.equal(children.length, 2)
  for (const [index, name] of [hasher, adder].entries()) {
    const report = children.find(child => child.botId === members.get(name))
    assert.ok(report)
    assert.equal(children[index]!.position, index)
    assert.equal(report.verifiedKey, accounts.get(name)!.identity)
    assert.equal(report.nativeThreadId, seeds.get(name)!.session)
    assert.ok(mentions(report.text, name === hasher ? expected.sha256Prefix : expected.sum))
  }
  assert.equal(receipt.botId, members.get(lead))
  assert.equal(receipt.verifiedKey, parent.verifiedKey)
  assert.equal(receipt.author, 'system')
  assert.equal(receipt.nativeThreadId, resumed.thread)
  assert.ok(receipt.publishSeq > Math.max(...children.map(child => child.publishSeq)))
  assert.ok(receipt.finalSeq > receipt.publishSeq)
  assert.equal(ws.db.get('SELECT COUNT(*) AS n FROM tasks WHERE chatId=?', chatId)!.n, 7)
})
