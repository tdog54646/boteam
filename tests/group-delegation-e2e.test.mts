import type { AgentAdapter, AgentTask } from '../desktop/adapters/types.mts'
// BOTEAM_DELEGATION_E2E=live uses the local BoTeam Codex and Antigravity subscriptions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Workspace } from '../desktop/workspace.mts'
import { redact } from '../desktop/native.mts'
import * as antigravity from '../desktop/adapters/antigravity.mts'
import * as codex from '../desktop/adapters/codex.mts'
import { boundAccount } from './fixtures/live-group-account.mts'

const mode = process.env.BOTEAM_DELEGATION_E2E || 'offline'
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const workerTask = '在你自己的当前目录计算 input.bin 的 SHA-256，将64位小写十六进制结果写入 worker-result.txt 并在群里回复 WORKER-SHA=<结果>。'

async function waitForGroup(ws: Workspace, chatId: string) {
  while (ws.lanes.size) {
    const failed = ws.db.get<{error:string}>(`SELECT status,error FROM tasks WHERE chatId=? AND status IN ('approval','failed','interrupted') LIMIT 1`, chatId)
    assert.ok(!failed, failed?.error || '原生会话正在等待批准')
    await delay(40)
  }
  const failed = ws.db.get<{error:string}>("SELECT status,error FROM tasks WHERE chatId=? AND status!='done' LIMIT 1", chatId)
  assert.ok(!failed, failed?.error || '原生回合未完成')
}

function offlineAdapter(adapter: AgentAdapter, provider: string) {
  return {...adapter, async run(scope: AgentTask) {
    const { cwd, prompt, threadId, emit } = scope
    emit({type:'identity', key:scope.account.identity, value:provider})
    emit({type:'session', value:threadId || randomUUID()})
    if (!threadId) return emit({type:'text',value:'READY'})
    if (provider === 'antigravity') {
      const digest = sha256(await readFile(join(cwd,'input.bin')))
      await writeFile(join(cwd,'worker-result.txt'),digest)
      return emit({type:'text',value:'WORKER-SHA='+digest})
    }
    const result = /WORKER-SHA=([a-f0-9]{64})/.exec(prompt)
    if (result) {
      await writeFile(join(cwd,'received.txt'),result[1]!)
      return emit({type:'text',value:'已保存同事返回的结果。'})
    }
    const peers = scope.reviewDelegation
    assert.ok(peers, 'Codex 的原生回合需要暴露群内派发工具')
    const worker = peers.members!.find(member => member.name === '数据员')
    assert.ok(worker, 'Codex 必须能点名群内 agy')
    await peers.request!({botId:worker.id,task:workerTask,mode:'task'},'fixture-codex-call')
    emit({type:'text',value:'已派发。'})
  }}
}

test('Codex dispatches to an existing Antigravity peer and consumes its published result in the original Codex thread', { timeout:420000 }, async t => {
  assert.ok(['offline','live'].includes(mode))
  const temp = await realpath(await mkdtemp(join(tmpdir(),'boteam-peer-e2e-')))
  const repo = join(temp,'repo'), root = join(temp,'state')
  let ws: Workspace
  t.after(async () => { try { await ws?.close() } finally { await rm(temp,{recursive:true,force:true}) } })
  await Promise.all([mkdir(repo),mkdir(root)])
  const git = (...args: string[]) => execFileSync('git',['-C',repo,...args],{stdio:'pipe'}).toString().trim()
  git('init','-q')
  await writeFile(join(repo,'README'),'Local group delegation acceptance\n')
  git('add','README')
  git('-c','user.name=Test','-c','user.email=fixture@example.test','-c','commit.gpgSign=false','commit','-qm','baseline')

  type Observation = { provider: string; bot: string | undefined; cwd: string; thread: string | null | undefined; session: string | null }
  const calls: Observation[] = []
  function observe(adapter: AgentAdapter, provider: string) {
    const selected = mode === 'live' ? adapter : offlineAdapter(adapter,provider)
    return {...selected, async run(scope: AgentTask) {
      const call: Observation = {provider, bot:scope.bot.id, cwd:await realpath(scope.cwd), thread:scope.threadId, session:null}
      calls.push(call)
      return selected.run({...scope, emit(event) {
        if (event.type === 'session') call.session = event.value
        return scope.emit(event)
      }})
    }}
  }
  ws = new Workspace({root, adapters:{
    antigravity:observe(antigravity,'antigravity'),
    codex:observe(codex,'codex'),
  }})
  const bots: Record<string, string> = {}, identities: Record<string,string> = {}
  for (const provider of ['codex','antigravity']) {
    const account = mode === 'live' ? await boundAccount(provider,root) :
      {id:provider, identity:'fixture-'+provider, status:'ready',provider}
    const { id,identity,...info } = account
    identities[provider] = identity
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', id,provider,identity,JSON.stringify(info))
    bots[provider] = await ws.handle('createBot',{accountId:id,name:provider === 'codex' ? '负责人' : '数据员'})
  }
  const projectId = await ws.handle('createProject',{folders:[repo]})
  const chatId = await ws.handle('createChat',{kind:'group',name:'群内委派',members:Object.values(bots),projectId,folder:repo})
  // This fixture exercises the explicit delegate_to_member protocol.
  await ws.handle('botSetGroupReply',{id:chatId,replyMode:{kind:'mentions',proactiveDelegation:false,autoRelay:false}})
  if (mode === 'live') await ws.handle('setComposerSettings',{chatId,botId:bots.antigravity!,permission:'workspace-auto'})
  const send = (recipients: string[],text: string) => ws.handle('send',{chatId,recipients,text})
  // Both sides already have native history. The dispatch itself is a resumed Codex turn.
  await send(Object.values(bots),'这是该成员的初始回合。仅回复 READY，不需要操作文件或委派任务。')
  await waitForGroup(ws, chatId)
  const codexSeed = calls.find(call=>call.provider==='codex'), workerSeed = calls.find(call=>call.provider==='antigravity')
  assert.ok(codexSeed?.session && workerSeed?.session)
  assert.notEqual(codexSeed.cwd,workerSeed.cwd)
  const input = randomBytes(64)
  const expected = sha256(input)
  await writeFile(join(workerSeed.cwd,'input.bin'),input)
  const requestId = await send([bots.codex!],
    '请立即用 delegate_to_member 给群内数据员（ID '+bots.antigravity+'）派一个普通任务，mode=task：'+workerTask+
    '文件只在数据员自己的工作树，请交给数据员检查。工具确认入队后请结束这一轮。收到数据员的实际结果后，在你自己的当前目录把返回的64位值写进 received.txt，然后回复我。')
  await waitForGroup(ws,chatId)

  const [dispatch,worker,resumed] = calls.slice(2)
  if (!worker || !resumed) {
    const row = ws.db.get<{text:string; events:string}>(`SELECT m.text,t.events FROM tasks t JOIN messages m ON m.taskId=t.id WHERE t.messageId=?`,requestId)
    const log: {text?:string; label?:string; type?:string}[] = JSON.parse(row?.events || '[]')
    const events = log.map(event => event.text || event.label || event.type || '')
    t.diagnostic(redact(JSON.stringify({ reply:row?.text?.slice(0,600), events:events.slice(-10) })).slice(0,1800))
  }
  assert.deepEqual(calls.slice(2).map(call=>call.bot),[bots.codex,bots.antigravity,bots.codex])
  assert.ok(dispatch && worker && resumed)
  for (const [actual,seed] of [[dispatch,codexSeed],[worker,workerSeed],[resumed,codexSeed]] as const) {
    assert.equal(actual.cwd,seed.cwd)
    assert.equal(actual.thread,seed.session)
    assert.equal(actual.session,seed.session)
  }
  assert.equal((await readFile(join(worker.cwd,'worker-result.txt'),'utf8')).trim(),expected)
  assert.equal((await readFile(join(resumed.cwd,'received.txt'),'utf8')).trim(),expected)
  assert.equal(git('status','--porcelain'),'')
  await assert.rejects(readFile(join(worker.cwd,'received.txt')),{code:'ENOENT'})
  await assert.rejects(readFile(join(resumed.cwd,'input.bin')),{code:'ENOENT'})

  const parent = ws.db.get('SELECT id,verifiedKey FROM tasks WHERE messageId=?',requestId)!
  assert.equal(parent.verifiedKey,identities.codex)
  const row = ws.db.get('SELECT mode,reviewTaskId,resumeTaskId FROM group_reviews WHERE parentTaskId=? AND stopped=0',parent.id!)
  assert.ok(row?.reviewTaskId && row.resumeTaskId)
  assert.equal(row.mode,'task')
  const report = ws.db.get<{id:string; text:string; botId:string; verifiedKey:string}>(`SELECT m.id,m.text,m.botId,t.verifiedKey FROM messages m JOIN tasks t ON t.id=m.taskId
    WHERE t.id=? AND m.publishSeq IS NOT NULL`,row.reviewTaskId)!
  assert.equal(report.botId,bots.antigravity)
  assert.equal(report.verifiedKey,identities.antigravity)
  assert.ok(report.text.includes('WORKER-SHA='+expected))
  const receipt = ws.db.get(`SELECT t.botId,t.verifiedKey,m.replyToMessageId,m.botId AS fromBotId
    FROM tasks t JOIN messages m ON m.id=t.messageId WHERE t.id=?`,row.resumeTaskId)!
  assert.equal(receipt.replyToMessageId,report.id)
  assert.equal(receipt.fromBotId,bots.antigravity)
  assert.equal(receipt.botId,bots.codex)
  assert.equal(receipt.verifiedKey,identities.codex)
  t.diagnostic(JSON.stringify({mode,turns:calls.length,flow:['codex','antigravity','codex'],sameSenderThread:true,
    sameRecipientThread:true,distinctWorktrees:true,matchedResult:expected}))
})
