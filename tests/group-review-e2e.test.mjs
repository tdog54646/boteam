// Opt in to subscription calls with BOTEAM_REVIEW_E2E=agy-live, claude-live or codex-live.
// codex-live runs a fixture Claude CLI with the production adapter and a real Codex reviewer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Workspace } from '../desktop/workspace.mjs'
import * as claude from '../desktop/adapters/claude.mjs'
import * as codex from '../desktop/adapters/codex.mjs'
import * as antigravity from '../desktop/adapters/antigravity.mjs'

const mode = process.env.BOTEAM_REVIEW_E2E || 'offline'
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const simulatedReviewer = {
  ...codex,
  async run({ account, cwd, emit }) {
    emit({type:'identity', key:account.identity, value:'test reviewer'})
    emit({type:'session', value:randomUUID()})
    emit({type:'text', value:'REVIEW-SHA=' + digest(await readFile(join(cwd, 'draft.txt')))})
  },
}

async function boundAccount(provider, root) {
  const db = new DatabaseSync(join(homedir(), 'Library/Application Support/BoTeam/workspace.sqlite3'), {readOnly:true})
  let rows
  try { rows = db.prepare("SELECT * FROM accounts WHERE provider=? AND json_extract(info,'$.status')='ready' ORDER BY rowid").all(provider) }
  finally { db.close() }
  for (const row of rows) {
    const data = JSON.parse(row.info)
    if (provider === 'codex') {
      // Native session files go to the disposable workbench. The binding's token is read only.
      const found = await codex.detect({bin:data.bin, source:data.credentialSource})
      if (found.status !== 'ready' || found.identity !== row.identity) continue
      data.source = join(root, 'codex')
      data.managed = false
      delete data.model
      await mkdir(data.source, {mode:0o700})
    } else {
      const found = await (provider === 'claude' ? claude : antigravity).detect(data)
      if (found.status !== 'ready' || found.identity !== row.identity) continue
    }
    delete data.cwd
    return {...data, id:row.id, identity:row.identity, provider}
  }
  throw new Error('未找到可核验的 BoTeam ' + provider + ' 订阅绑定。')
}

test('a writer delegates review of its uncommitted worktree and resumes its own native session', {timeout:360000}, async t => {
  assert.ok(['offline','codex-live','claude-live','agy-live'].includes(mode), '未知的验收模式')
  const temp = await realpath(await mkdtemp(join(tmpdir(),'boteam-review-e2e-')))
  let ws
  t.after(async () => { try { await ws?.close() } finally { await rm(temp, {recursive:true, force:true}) } })
  const repo = join(temp, 'repo'), root = join(temp, 'state')
  await Promise.all([mkdir(repo), mkdir(root)])
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {stdio:'pipe'}).toString().trim()
  git('init', '-q')
  await writeFile(join(repo, 'README'), 'group review test\n')
  git('add','README')
  git('-c','user.name=Test','-c','user.email=test@example.test','-c','commit.gpgSign=false','commit','-qm','baseline')
  const calls = []
  function observe(adapter) {
    return {...adapter, async run(scope) {
      const observation = { bot:scope.bot.id, cwd:await realpath(scope.cwd), thread:scope.threadId,
        permission:scope.permission, session:null }
      calls.push(observation)
      return adapter.run({...scope, emit(event) {
        if (event.type === 'session') observation.session = event.value
        return scope.emit(event)
      }})
    }}
  }
  ws = new Workspace({root, adapters:{claude:observe(claude), antigravity:observe(antigravity),
    codex:observe(mode === 'offline' ? simulatedReviewer : codex)}})
  const profile = join(temp, 'fixture-claude')
  await mkdir(profile)
  const writer = ['claude-live','agy-live'].includes(mode) ? await boundAccount(mode === 'agy-live' ? 'antigravity' : 'claude', root) : {
    id:'fixture-writer', provider:'claude', identity:JSON.stringify(['writer@example.test','']),
    managed:true, status:'ready', source:profile, bin:fileURLToPath(new URL('./fixtures/group-review-claude.mjs', import.meta.url)),
  }
  const reviewer = mode === 'offline' ? {id:'fixture-reviewer', provider:'codex', identity:'fixture-codex', status:'ready'}
    : await boundAccount('codex', root)
  for (const account of [writer,reviewer]) {
    const {id,identity,provider,...info} = account
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', id,provider,identity,JSON.stringify(info))
  }
  const writerId = await ws.handle('createBot', {name:'开发', accountId:writer.id})
  const peerId = await ws.handle('createBot', {name:'并行开发', accountId:writer.id})
  const reviewerId = await ws.handle('createBot', {name:'评审', accountId:reviewer.id})
  const projectId = await ws.handle('createProject', {folders:[repo]})
  const chatId = await ws.handle('createChat', {kind:'group', name:'项目评审', projectId, folder:repo,
    members:[writerId,peerId,reviewerId]})
  for (const botId of [writerId,peerId])
    await ws.handle('setComposerSettings', {chatId, botId, permission:mode === 'agy-live' ? 'workspace-auto' : 'edits'})
  const marker = randomBytes(8).toString('hex')
  const send = (botId,text) => ws.handle('send', {chatId, recipients:[botId], text})
  await Promise.all([
    send(peerId, '将 SIDE-' + marker + ' 写入当前目录 draft.txt，末尾一个换行。仅操作这个文件并结束。'),
    send(writerId, '将 WRITER-' + marker + ' 写入当前目录 draft.txt，末尾一个换行。使用文件编辑工具，不要提交。' +
      '然后调用 delegate_to_member 请本群的评审成员 ID ' + reviewerId + ' 只读核对当前工作目录，' +
      '请评审使用命令计算 draft.txt 的 SHA256 并只回复 REVIEW-SHA=<64位小写十六进制值>。' +
      '工具受理后结束本轮。等收到该成员的评审结果，再用文件编辑工具将收到的64位哈希写入 review-proof.txt 并回复用户。'),
  ])
  const until = Date.now() + (mode === 'offline' ? 20000 : 300000)
  let completed = false
  while (Date.now() < until) {
    const rows = ws.db.all('SELECT status,error FROM tasks WHERE chatId=?', chatId)
    for (const task of rows)
      assert.ok(!['failed','interrupted','approval'].includes(task.status), task.error || '任务等待人工批准')
    if (rows.length >= 4 && rows.every(row => row.status === 'done')) { completed = true; break }
    await delay(50)
  }
  assert.ok(completed, '未收到并行写入、委派评审、同线程续办四次完整的原生回合')
  const [first,resumed] = calls.filter(call => call.bot === writerId)
  const [peer] = calls.filter(call => call.bot === peerId)
  const [audit] = calls.filter(call => call.bot === reviewerId)
  assert.equal(calls.length, 4)
  assert.notEqual(first.cwd, repo)
  assert.notEqual(peer.cwd, first.cwd)
  assert.notEqual(peer.cwd, repo)
  assert.equal(audit.cwd, first.cwd)
  assert.equal(audit.permission, 'read-only')
  assert.equal(resumed.cwd, first.cwd)
  assert.ok(first.session)
  assert.equal(resumed.thread, first.session)
  assert.equal(resumed.session, first.session)
  const bytes = await readFile(join(first.cwd, 'draft.txt'))
  assert.equal(bytes.toString(), 'WRITER-' + marker + '\n')
  assert.equal(await readFile(join(peer.cwd, 'draft.txt'), 'utf8'), 'SIDE-' + marker + '\n')
  assert.equal((await readFile(join(first.cwd, 'review-proof.txt'), 'utf8')).trim(), digest(bytes))
  assert.equal(git('status', '--porcelain'), '')
  const report = ws.db.get(`SELECT m.text,t.verifiedKey FROM messages m JOIN tasks t ON m.taskId=t.id
    WHERE m.chatId=? AND t.botId=? AND m.publishSeq IS NOT NULL`, chatId,reviewerId)
  assert.ok(report?.text.includes('REVIEW-SHA=' + digest(bytes)))
  assert.equal(report.verifiedKey, reviewer.identity)
  t.diagnostic(JSON.stringify({mode, writer:writer.provider, reviewer:reviewer.provider, turns:calls.length,
    writerWorktrees:2, reviewerReadOnly:true, matchingDigest:digest(bytes), writerSessionResumed:true}))
})
