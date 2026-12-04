import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mjs'
import { Database } from '../desktop/database.mjs'
import { BotDelegations } from '../desktop/bot-delegations.mjs'

for (const mode of ['handoff','review','question']) {
  test('cross-chat '+mode+' preserves its recipient, context, permissions and return thread',async t => {
    const root = await mkdtemp(join(tmpdir(),'boteam-collaboration-'))
    let target
    const calls = []
    const run = async scope => {
      calls.push(scope)
      scope.emit({type:'identity',key:scope.account.identity,value:scope.bot.name})
      scope.emit({type:'session',value:scope.threadId || randomUUID()})
      if (scope.prompt.endsWith('Start requested collaboration')) {
        const args = {botId:target,task:'Check source material'}
        const first = await scope.reviewDelegation.request({...args,mode},'dispatch')
        assert.deepEqual(await scope.reviewDelegation.request({...args,mode},'dispatch'),first)
        await assert.rejects(scope.reviewDelegation.request({...args,mode:'task'},'dispatch'))
      }
      scope.emit({type:'text',value:scope.bot.id===target ? 'worker finished' : 'source document draft'})
    }
    const options = {root,adapters:{codex:{run,permissionModes:['default','read-only']},
      claude:{run,permissionModes:['default','plan']},antigravity:{run,permissionModes:['default']}},locate:async()=>({bin:process.execPath,source:root})}
    let ws = new Workspace(options)
    t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
    await ws.handle('agentLaunchAccount',{provider:'codex'})
    for (const provider of ['claude','antigravity'])
      ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',provider,provider,provider,'{"status":"ready"}')
    target = await ws.handle('createBot',{name:'Worker',accountId:'claude'})
    const unsupported = await ws.handle('createBot',{name:'Other',accountId:'antigravity'})
    const chatId = await ws.handle('createChat',{kind:'agent',provider:'codex'})
    const unrelated = await ws.handle('createChat',{kind:'agent',provider:'codex'})
    const drain = async () => {
      while (ws.lanes.size) await Promise.all(ws.lanes.values())
      assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status!='done'"),[])
    }
    await ws.handle('send',{chatId:unrelated,text:'other conversation private text'})
    await drain()
    await ws.handle('send',{chatId,text:'prior specification by user'})
    await drain()
    const capability = {bot:{ordinary:true,id:'agent:codex'},account:{provider:'codex'},chatId,signal:ws.lifetime.signal}
    const limited = ws.botDelegations.tool(capability,[target],mode)
    assert.deepEqual(limited.members.map(m=>[m.id,m.modes]),[[target,[mode]]])
    assert.equal(limited.requestBatch,undefined)
    await assert.rejects(limited.request({botId:target,mode:'task',task:'widen mode'},'override'),/请选择/)
    const allNamed = ws.botDelegations.tool({...capability,requireAllTargets:true},[target,unsupported],'task')
    await assert.rejects(allNamed.request({botId:target,task:'omit the second recipient'},'partial'),/每位 Bot/)
    if (mode!=='handoff')
      assert.equal(ws.botDelegations.tool(capability,[unsupported],mode),undefined)
    const initial = calls.length
    if (mode==='review') {
      const queue = ws.queueTask.bind(ws)
      ws.queueTask = (task,...args) => {
        if (task.bot.id!==target) return queue(task,...args)
      }
    }
    await ws.handle('send',{chatId,text:'Start requested collaboration'})
    if (mode==='review') {
      while (ws.lanes.size) await Promise.all(ws.lanes.values())
      assert.equal(ws.snapshot().botDelegations[0].childStatus,'queued')
      ws.db.run('UPDATE messages SET text=? WHERE chatId=? AND text=?','edited after dispatch',chatId,'prior specification by user')
      await ws.close()
      ws = new Workspace(options)
    }
    await drain()
    const [source,worker,returned] = calls.slice(initial)
    assert.equal(worker.bot.id,target)
    assert.notEqual(worker.chatId,source.chatId)
    assert.equal(returned.chatId,source.chatId)
    assert.equal(returned.threadId,source.threadId)
    if (mode!=='handoff') {
      assert.equal(worker.permission,'plan')
      assert.equal(worker.planMode,true)
    }
    const actions = worker.itemTool.definition.inputSchema.properties.action.enum
    assert.equal(actions.includes('update'),mode!=='question')
    assert.match(worker.prompt,/prior specification by user/)
    assert.match(worker.prompt,/source document draft/)
    assert.match(worker.prompt,/Start requested collaboration/)
    assert.match(worker.prompt,/BoTeam 会自动将最终回复送回发起者的原对话/)
    assert.doesNotMatch(worker.prompt,/other conversation private text/)
    const [row] = ws.snapshot().botDelegations
    assert.equal(row.mode,mode)
    const results = JSON.parse(returned.prompt.split('\n').at(-1))
    assert.equal(results[0].mode,mode)
    assert.equal(results[0].result,'worker finished')
    assert.equal(ws.db.get('SELECT text FROM messages WHERE id=(SELECT messageId FROM tasks WHERE id=?)',row.childTaskId).text,'Check source material')
  })
}

test('historical cross-chat assignments migrate to task without an invented source transcript',async t => {
  const root = await mkdtemp(join(tmpdir(),'boteam-collaboration-legacy-'))
  const db = new Database(root)
  t.after(async()=>{db.db.close();await rm(root,{recursive:true,force:true})})
  db.db.exec(`CREATE TABLE bot_delegation_children(delegationId TEXT, childTaskId TEXT, position INTEGER);
    INSERT INTO bot_delegation_children VALUES('old-batch','old-task',0)`)
  new BotDelegations({db})
  new BotDelegations({db})
  assert.deepEqual({...db.get('SELECT mode,sourceContext FROM bot_delegation_children')},{mode:'task',sourceContext:''})
})
