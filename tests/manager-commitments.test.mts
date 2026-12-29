import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { exportWorkspaceBackup, stageWorkspaceRestore, applyWorkspaceRestore } from '../desktop/settings-data.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import { action, done, id, invoke, managerFixture, rows, worker } from './fixtures/project-manager.mts'
import { connectGitHub, githubState, item } from './fixtures/manager-github.mts'

const pr='example/demo#79'
const merge={criterion:'发布包已合并',source:'github',pr,stopAt:'merge',reviewer:'manager'}

test('a promise in doneMeans cannot silently fall back to mergeable',async t=>{
  let itemId='',reads=0
  const f=await managerFixture(t,async turn=>{
    if (itemId) return '等待中'
    itemId=id((await item(turn,{action:'create',title:'发布包',status:'working',doneMeans:'合入主干后才算完成'})).id)
    await item(turn,{action:'link',itemId,refs:[pr]})
    const before=rows((await action(turn,'run_check')).pullRequests)
    assert.equal(before[0]?.purpose,'unconfirmed')
    await assert.rejects(invoke(turn,'automations_watch_pr',{itemId,pr}),/停止点|用途|purpose/)
    assert.equal(reads,0)
    await invoke(turn,'automations_watch_pr',{itemId,pr,purpose:'merge'})
    assert.equal(rows((await action(turn,'run_check')).pullRequests)[0]?.purpose,'merge')
    return '跟进中'
  },{serviceRequest:async()=>{reads++;return githubState()}})
  connectGitHub(f)
  await f.send('请负责到真正合并')
  await f.drain()
  assert.equal(reads,1)
})

test('structured criteria pin the PR, stop point, evidence and reviewer across restarts',async t=>{
  let itemId='',phase=0
  const f=await managerFixture(t,async turn=>{
    if (++phase===1) {
      const initial=await item(turn,{action:'create',title:'发布包',status:'working',doneMeans:'验收发布包',commitments:[merge]})
      itemId=id(initial.id)
      const stored=await item(turn,{action:'get',itemId})
      assert.equal(rows(stored.commitments)[0]?.criterion,merge.criterion)
      await assert.rejects(item(turn,{action:'link',itemId,refs:[pr],purpose:'reference'}),/降级/)
      await assert.rejects(item(turn,{action:'update',itemId,version:initial.version,doneMeans:''}),/验收条件/)
      await assert.rejects(item(turn,{action:'update',itemId,version:initial.version,commitments:[{...merge,stopAt:'delivery'}]}),/覆盖|重复/)
      await item(turn,{action:'link',itemId,refs:['example/docs#2'],purpose:'reference'})
      const check=await action(turn,'run_check')
      assert.equal(rows(check.pullRequests).length,1)
      assert.equal(rows(check.pullRequests)[0]?.purpose,'merge')
      assert.equal(check.readyToClose,false)
      await invoke(turn,'automations_watch_pr',{itemId,pr})
    } else {
      const state=await action(turn,'run_check')
      assert.equal(state.readyToClose,true)
      const current=await item(turn,{action:'get',itemId})
      const close={action:'update',itemId,version:current.version,status:'done'}
      await assert.rejects(item(turn,close),/依据|理由/)
      await item(turn,{...close,note:'已核实合并与 CI，发布包验收通过'})
      assert.equal((await action(turn,'run_check')).complete,true)
    }
    return '交付核实'
  },{serviceRequest:async()=>githubState({state:'MERGED',ci:'SUCCESS'})})
  connectGitHub(f)
  await f.send()
  await f.drain()
  await f.restart()
  f.ws.db.run('UPDATE orchestration_pr_watches SET nextCheck=0')
  await f.ws.workers.checkPullRequests()
  await f.drain()
  assert.equal(phase,2)
  assert.equal(f.ws.botProfiles.items.get(f.lead,itemId).status,'done')
})

test('a user decision or a verified artifact cannot be replaced by a successful report',async t=>{
  let phase=0,one='',two=''
  const f=await managerFixture(t,async turn=>{
    if (worker(turn)) { await done(turn); return '已提交调查报告' }
    else if (++phase===1) {
      one=id((await item(turn,{action:'create',title:'需要主人确认',commitments:[
        {criterion:'确认财务结果',source:'manager',reviewer:'user'},
      ]})).id)
      two=id((await item(turn,{action:'create',title:'交付打包文件',commitments:[
        {criterion:'交付压缩包',source:'artifact',reviewer:'manager'},
      ]})).id)
      await action(turn,'worker_start',{itemId:two,spec:'调查打包状态'})
    } else {
      const check=await action(turn,'run_check')
      assert.equal(check.readyToClose,false)
      for (const itemId of [one,two]) {
        const current=await item(turn,{action:'get',itemId})
        await assert.rejects(item(turn,{action:'update',itemId,version:current.version,status:'done',note:'口头承诺'}),/验收|证据|主人/)
      }
    }
    return '已通过所有验收'
  })
  await f.send()
  await f.drain()
  assert.equal(phase,2)
  assert.ok(!f.ws.snapshot().messages.some(m=>m.text.includes('已通过所有验收')))
  assert.ok(f.ws.snapshot().messages.some(m=>m.text.includes('需要主人验收')))
})

test('malformed conditions are atomic and supporting links never become commitments',async t=>{
  const f=await managerFixture(t,async turn=>{
    for (const invalid of [{...merge,stopAt:undefined},{...merge,pr:'wrong'},{...merge,reviewer:'stranger'},{...merge,source:'manager'}])
      await assert.rejects(item(turn,{action:'create',title:'不应写入',commitments:[merge,invalid]}))
    const created=await item(turn,{action:'create',title:'整理参考资料',doneMeans:'附链接即可',
      commitments:[{criterion:'附链接即可',source:'manager',reviewer:'manager'}]})
    const linked=await item(turn,{action:'link',itemId:created.id,refs:[pr],purpose:'reference'})
    await item(turn,{action:'update',itemId:created.id,version:linked.version,status:'done',note:'链接可用'})
    const check=await action(turn,'run_check')
    assert.equal(rows(check.items).length,1)
    assert.deepEqual(check.pullRequests,[])
    assert.equal(check.complete,true)
    return '仅整理材料'
  })
  await f.send()
  await f.drain()
})

test('portable restore preserves stops and unconfirmed links without carrying live observation grants',async t=>{
  let itemId=''
  const f=await managerFixture(t,async turn=>{
    const created=await item(turn,{action:'create',title:'版本联动',doneMeans:'等待发布',commitments:[merge]})
    itemId=id(created.id)
    await item(turn,{action:'link',itemId,refs:['example/api#90']})
    await invoke(turn,'automations_watch_pr',{pr,itemId})
    return '已安排'
  },{serviceRequest:async()=>githubState()})
  connectGitHub(f)
  await f.send()
  await f.drain()
  const dir=await mkdtemp(join(tmpdir(),'manager-backup-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'delivery.boteam'),root=join(dir,'restored')
  const options={root,adapters:{codex:fixtureAdapter({})}}
  await exportWorkspaceBackup(f.root,path)
  await new Workspace(options).close()
  await stageWorkspaceRestore(root,path)
  await applyWorkspaceRestore(root)
  const restored=new Workspace(options)
  try {
    const current=restored.botProfiles.items.get(f.lead,itemId)
    assert.deepEqual(current.commitments,[merge])
    assert.deepEqual(current.links.flatMap(link=>link.kind==='pr'?[link.purpose]:[]),['merge','unconfirmed'])
    assert.equal(restored.db.all('SELECT * FROM orchestration_pr_watches').length,0)
    assert.throws(()=>restored.botProfiles.items.update({itemId,botId:f.lead,status:'done',note:'未经验证'}),/PR/)
  } finally {await restored.close()}
  const archive=new DatabaseSync(path)
  try {
    archive.exec(`UPDATE records SET cells=json_set(cells,'$.criteria','[{}]') WHERE name='bot_item_commitments'`)
    await assert.rejects(stageWorkspaceRestore(root,path),/损坏/)
  } finally {archive.close()}
})

test('a portable handoff keeps its unfulfilled relationship but carries no original account or invitation',async t=>{
  let lead=0,source='',goal='',target=''
  const f=await managerFixture(t,async turn=>{
    if (turn.bot.id===f.lead) {
      if (++lead===1) {
        const receipt=await action(turn,'send',{to:'bot:QA',type:'handoff',body:'核实',acceptance:'查验文档'})
        source=id(receipt.itemId)
        goal=id(receipt.goalId)
      }
    } else {
      target=id(rows((await action(turn,'run_check')).items)[0]?.itemId)
    }
    return '还需跟进'
  })
  await f.ws.handle('botConfigure',{id:f.qa,proactiveDelegation:true})
  await f.send('请跟进',f.group)
  await f.drain()
  const dir=await mkdtemp(join(tmpdir(),'manager-archive-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'transfer.boteam'),root=join(dir,'restored')
  const options={root,adapters:{codex:fixtureAdapter({})}}
  await exportWorkspaceBackup(f.root,path)
  await new Workspace(options).close()
  await stageWorkspaceRestore(root,path)
  await applyWorkspaceRestore(root)
  const restored=new Workspace(options)
  try {
    const edge=restored.db.get('SELECT * FROM orchestration_handoffs WHERE goalId=? AND sourceItem=? AND recipientItem=?',
      goal,source,target)
    assert.ok(edge)
    assert.equal(edge.binding,'')
    assert.equal(edge.messageId,null)
    assert.equal(restored.db.all('SELECT * FROM orchestration_messages').length,0)
    const item=restored.botProfiles.items.get(f.lead,source)
    assert.equal(item.delivery?.readyToClose,false)
    assert.ok(item.delivery?.blockers.includes('handoff_pending'))
  } finally {await restored.close()}
})
