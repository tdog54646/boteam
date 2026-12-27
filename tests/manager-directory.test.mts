import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdtemp, mkdir, realpath, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { action, decide, done, id, invoke, managerFixture, rows, worker, type Turn } from './fixtures/project-manager.mts'

async function entry(turn: Turn, id: string) {
  const row = rows((await invoke(turn,'bot_list')).bots).find(bot=>bot.id===id)
  assert.ok(row)
  return row
}

test('bot_list reads specialties only from the current SOUL, never memory or private sections',async t=>{
  const f=await managerFixture(t,async turn=>{
    const before=await f.ws.handle('botFiles',{id:f.qa})
    assert.ok(!JSON.stringify(await entry(turn,f.qa)).includes('导出质量与回归'))
    const save=async(soul:string)=>f.ws.handle('botSaveFiles',{id:f.qa,
      revision:(await f.ws.handle('botFiles',{id:f.qa})).revision,soul,memory:'private-test-notes'})
    await save('# Quality\n\n负责导出回归\n与跨平台测试。\n\n## 工作方式\n\nprivate-test-details')
    const qa=await entry(turn,f.qa)
    assert.equal(qa.specialty,'负责导出回归 与跨平台测试。')
    assert.equal(qa.publicRole,qa.specialty)
    assert.ok(!JSON.stringify(qa).includes('private-test-'))
    await save('# QA\n\n'+'🔎'.repeat(130))
    assert.equal((await entry(turn,f.qa)).specialty,'🔎'.repeat(119)+'…')
    await save('# QA\n\n## 职责\n专门验证导出格式。\n\n## Never\n\nprivate-test-rule')
    assert.equal((await entry(turn,f.qa)).specialty,'专门验证导出格式。')
    await save('# QA\n\n## Never\n\nprivate-test-rule')
    assert.ok(!JSON.stringify(await entry(turn,f.qa)).includes('private-test-rule'))
    await save('# QA\n\nsecret sk-testcredentialplaceholder')
    assert.ok(!JSON.stringify(await entry(turn,f.qa)).includes('testcredentialplaceholder'))
    const file=join(before.homePath,'SOUL.md')
    await unlink(file)
    await symlink(join(before.homePath,'MEMORY.md'),file)
    assert.ok(!JSON.stringify(await entry(turn,f.qa)).includes('private-test-notes'))
    await unlink(file)
    return 'ok'
  })
  await f.send('查一下大家的职责',f.group)
  await f.drain()
})

test('bot_list only publishes linked service kinds, not account, team, unknown or inactive records',async t=>{
  const f=await managerFixture(t,async turn=>{
    const {db}=f.ws
    for (const [provider,state] of [['github','connected'],['linear','expired'],['private-test-service','connected']] as const)
      db.run("INSERT INTO bot_native_grants VALUES(?,?,?,? ,?,'[]','v1',NULL)",f.dev,provider,'private-test-account','private-test-label',state)
    db.run("INSERT INTO channels VALUES('slack',?,1,x'00','private-test-generation')",f.dev)
    const dev=await entry(turn,f.dev)
    assert.deepEqual(dev.linked,['github','slack'])
    assert.ok(!JSON.stringify(dev).includes('private-test-'))
    db.run('UPDATE channels SET enabled=0')
    db.run("UPDATE bot_native_grants SET state='expired'")
    assert.deepEqual((await entry(turn,f.dev)).linked,[])
    return 'ok'
  })
  await f.send()
  await f.drain()
})

test('a request to run serially still executes both workers, one at a time',async t=>{
  const visited:string[]=[]
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      assert.equal(f.jobs().filter(j=>j.state==='running').length,1)
      visited.push(turn.bot.id)
      await done(turn)
    } else if (!visited.length) {
      await action(turn,'worker_start',{spec:'one'})
      await action(turn,'worker_start',{spec:'two'})
    }
    return 'ok'
  })
  await f.send('不要并行，先调查两个问题')
  await f.drain()
  assert.equal(visited.length,2)
})

test('a named read-only review preserves the preceding work and restricts the named reviewer',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (turn.chatId===f.group) return 'ok'
      assert.notEqual(turn.permission,'read-only')
      const actions=(await entry(turn,f.qa)).actions
      assert.deepEqual(actions,['question','status'])
      await assert.rejects(action(turn,'send',{to:'bot:QA',type:'handoff',body:'write changes'}))
    } else assert.equal(turn.permission,'read-only')
    return 'ok'
  })
  await f.send('请先修好，再让 QA 只读复核')
  await f.drain()
  await f.send('@Lead 请先修好，再让 @QA 只读复核',f.group)
  await f.drain()
  assert.equal(f.turns.length,3)
})

test('a manager can choose an eligible local executor with confirmation, but cannot override a locked provider',async t=>{
  let explicit=false,agent=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      agent=turn.account.provider
      assert.equal(turn.permission,'read-only')
      await done(turn)
    } else if (!turn.threadId || explicit) {
      const agents=rows((await invoke(turn,'agent_list')).agents)
      assert.deepEqual(agents.map(a=>a.agent),explicit?['codex']:['codex','claude'])
      assert.ok(!JSON.stringify(agents).includes('native:'))
      const args={spec:'调查本地任务',agent:'claude'}
      if (explicit) await assert.rejects(action(turn,'worker_start',args))
      else {
        assert.equal(agents[1]?.requiresApproval,true)
        await assert.rejects(action(turn,'worker_start',{...args,agent:'unknown'}))
        await assert.rejects(decide(f.ws,turn,action(turn,'worker_start',args),false))
        assert.equal(f.used(),0)
        const receipt=await decide(f.ws,turn,action(turn,'worker_start',args),true)
        assert.equal(receipt.agent,'claude')
      }
    }
    return 'ok'
  })
  f.ws.adapters.claude=f.ws.adapters.codex!
  f.ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('alternate','claude','native:claude',?)",JSON.stringify({status:'ready'}))
  await f.send()
  await f.drain()
  assert.equal(agent,'claude')
  explicit=true
  await f.send('用 Codex 调查')
  await f.drain()
  assert.equal(f.jobs().length,1)
})

test('repo_list scopes private project folders, validates an opaque selector again and asks before switching',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-scope-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd=join(root,'client'),sibling=join(root,'server')
  await mkdir(cwd)
  await mkdir(sibling)
  let observed=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) {
      observed=turn.cwd
      await done(turn)
    } else if (!turn.threadId) {
      const {repos}=await invoke(turn,'repo_list')
      assert.ok(!JSON.stringify(repos).includes(root))
      assert.deepEqual(rows(repos).map(r=>r.name),['client','server'])
      const repo=id(rows(repos)[1]?.repoId)
      assert.equal(rows(repos)[1]?.requiresApproval,true)
      const args={spec:'确认服务端格式',repo}
      await assert.rejects(action(turn,'worker_start',{...args,repo:'id:any'}))
      await assert.rejects(decide(f.ws,turn,action(turn,'worker_start',args),false))
      assert.equal(f.used(),0)
      await decide(f.ws,turn,action(turn,'worker_start',args),true)
    } else {
      const repo=rows((await invoke(turn,'repo_list')).repos)[1]?.repoId
      assert.equal(rows((await invoke(turn,'bot_work_list',{repo})).work).length,1)
      f.ws.db.run('DELETE FROM project_folders WHERE path=?',sibling)
      await assert.rejects(action(turn,'worker_start',{spec:'不能再启动',repo}))
    }
    return 'ok'
  },{cwd})
  const {db}=f.ws
  db.run("INSERT INTO projects(id,name) VALUES('example','导出项目'),('foreign','不可见项目')")
  db.run("INSERT INTO chat_projects(chatId,projectId,cwd) VALUES(?,'example',?)",f.home,cwd)
  db.run("INSERT INTO project_folders VALUES('example',?,0),('example',?,1),('foreign',?,0)",cwd,sibling,root)
  await f.send()
  await f.drain()
  assert.equal(observed,sibling)
  assert.equal(f.used(),1)
})

test('MCP resolves bot names case-insensitively, rejects ambiguous names and prefers stable IDs',async t=>{
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.qa) {
      const [mail]=rows((await action(turn,'inbox',{pending:true})).messages)
      await action(turn,'reply',{messageId:mail?.messageId,body:'已核对'})
    } else if (!turn.threadId) {
      assert.equal((await invoke(turn,'bot_chats',{bot:'BoT: qa'})).botId,f.qa)
      const duplicate=await f.create('Other')
      f.ws.db.run("UPDATE bots SET name='Qa' WHERE id=?",duplicate)
      await assert.rejects(invoke(turn,'bot_chats',{bot:'qa'}))
      await assert.rejects(action(turn,'send',{to:'bot:QA',type:'question',body:'核对'}))
      const receipt=await action(turn,'send',{to:'BOT:'+f.qa,type:'question',body:'核对'})
      assert.equal(receipt.to,'bot:'+f.qa)
    }
    return 'ok'
  })
  await f.send()
  await f.drain()
  assert.equal(f.used(),1)
})

for (const initial of ['ask','read-only']) test('agent_list respects the original and live composer limits · '+initial,async t=>{
  const f=await managerFixture(t,async turn=>{
    const executor=async()=>rows((await invoke(turn,'agent_list')).agents)[0]
    assert.equal((await executor())?.writeWithApproval,initial==='ask')
    await f.ws.handle('setComposerSettings',{chatId:f.home,botId:f.lead,permission:initial==='ask'?'read-only':'ask'})
    const current=await executor()
    assert.equal(current?.readOnly,true)
    assert.equal(current?.writeWithApproval,false)
    await assert.rejects(action(turn,'worker_start',{spec:'不可写入',mode:'implement'}))
    return 'ok'
  })
  await f.ws.handle('setComposerSettings',{chatId:f.home,botId:f.lead,permission:initial})
  await f.send()
  await f.drain()
  assert.equal(f.used(),0)
})
