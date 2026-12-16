import { partial } from './fixtures/partial.mts'
import type { WorkspaceTask } from './fixtures/task.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workspace} from '../desktop/workspace.mts'

test('chat changes cannot discard pending cross-chat results or block the source continuation', async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-dispatch-lifecycle-'))
  const blocked = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let targets: string[], continuation
  const adapter = fixtureAdapter({
    async run(scope: WorkspaceTask) {
      scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
      scope.emit({type:'session',value:scope.threadId || randomUUID()})
      if (scope.prompt.endsWith('dispatch with a slow sibling')) {
        await scope.reviewDelegation!.requestBatch!(targets.map((botId: string,index: number) => ({botId,task:'assignment '+index})),'lifecycle')
        return
      }
      if (scope.bot.id===targets[1]) {
        blocked.resolve()
        await release.promise
      }
      if (scope.bot.ordinary) continuation = scope.prompt
      scope.emit({type:'text',value:'result from '+scope.bot.name})
    },
    async forkChat() {return {threadId:randomUUID()}},
    async threadGoal() {return {goal:null}},
  })
  const ws = new Workspace(partial({root,adapters:{codex:adapter},locate:async () => ({bin:process.execPath,source:root})}))
  t.after(async () => {release.resolve(); await ws.close(); await rm(root,{recursive:true,force:true})})
  const accountId = await ws.handle('agentLaunchAccount',{provider:'codex'})
  targets = await Promise.all(['Quick worker','Slow worker'].map(name => ws.handle('createBot',{name,accountId})))
  const projectId = await ws.handle('createProject',{name:'Dispatch project',folders:[root]})
  const source = await ws.handle('createChat',{kind:'agent',provider:'codex',projectId})
  await ws.handle('send',{chatId:source,text:'dispatch with a slow sibling'})
  await blocked.promise
  const [quick,slow] = ws.snapshot().botDelegations
  await ws.taskRuns.get(quick!.childTaskId)
  assert.deepEqual(ws.snapshot().botDelegations.map(row => row.childStatus),['done','running'])

  const pending = /派工结果/
  await assert.rejects(ws.handle('setChatArchived',{chatId:source,archived:true}),pending)
  await assert.rejects(ws.handle('archiveProjectChats',{projectId}),pending)
  await assert.rejects(ws.handle('deleteChat',{chatId:source}),pending)
  await assert.rejects(ws.handle('deleteChat',{chatId:quick!.childChatId}),pending)
  await assert.rejects(ws.handle('forkChat',{chatId:source}),pending)
  await assert.rejects(ws.handle('forkChat',{chatId:source,botId:'agent:codex'}),pending)
  await assert.rejects(ws.handle('threadGoal',{chatId:source,botId:'agent:codex',action:'clear'}),pending)
  await assert.rejects(ws.handle('setInitialChatProject',{chatId:source,projectId:null}),/新聊天开始前/)

  const childFork = await ws.handle('forkChat',{chatId:quick!.childChatId})
  assert.equal(ws.snapshot().botDelegations.some(row => row.childChatId===childFork),false)

  release.resolve()
  while (ws.lanes.size) await Promise.all([...ws.lanes.values()])
  assert.match(continuation!,/result from Quick worker/)
  assert.match(continuation!,/result from Slow worker/)
  const settled = ws.snapshot().botDelegations
  assert.ok(settled[0]!.resumeTaskId)
  assert.equal(settled[0]!.resumeTaskId,settled[1]!.resumeTaskId)
  const forked = await ws.handle('forkChat',{chatId:source})
  assert.equal(ws.snapshot().botDelegations.some(row => row.sourceChatId===forked),false)
  assert.deepEqual(await ws.handle('threadGoal',{chatId:source,botId:'agent:codex',action:'clear'}),{goal:null})
  await ws.handle('setChatArchived',{chatId:source,archived:true})
  await ws.handle('deleteChat',{chatId:quick!.childChatId})
  await ws.handle('deleteChat',{chatId:source})
  assert.ok(ws.snapshot().chats.some(chat => chat.id===slow!.childChatId))
})
