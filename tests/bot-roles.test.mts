import { randomUUID } from 'node:crypto'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { roleTemplates, rolePackage } from '../shared/bot-roles.mts'
import { botTemplate } from '../desktop/bot-sharing.mts'
import { soulSpecialty } from '../desktop/bot-soul-draft.mts'
import { Workspace } from '../desktop/workspace.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { WorkspaceTask } from './fixtures/task.mts'

for (const language of ['zh-CN','en'] as const) test('built-in role packages expose only a bounded specialty and a reviewed SOUL file in '+language,()=>{
  const roles=roleTemplates(language)
  assert.deepEqual(roles.map(role=>role.id),['lead','developer','reviewer','analyst'])
  for (const role of roles) {
    const input=rolePackage(role,'claude')
    const preview=botTemplate(input)
    assert.equal(preview.provider,'claude')
    assert.deepEqual(Object.keys(preview.files),['soul'])
    assert.equal(soulSpecialty(preview.files.soul!),role.description)
    for (const section of [role.materials,role.delivery,role.returnWhen]) assert.ok(preview.files.soul!.includes(section))
    assert.ok(role.sample.length>15)
    assert.equal(preview.connectors,undefined)
    assert.equal(preview.schedules,undefined)
    assert.equal(preview.tools,undefined)
  }
})

test('creating role bots remains offline and exposes the right specialists for a group assignment and a separate read-only review',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-roles-'))
  const turns:WorkspaceTask[]=[]
  const roles=roleTemplates('zh-CN')
  let phase:'task'|'review'='task'
  const adapter=fixtureAdapter({permissionModes:['default','ask','full','read-only'],async run(turn:WorkspaceTask){
    turns.push(turn)
    const {emit,reviewDelegation:tool}=turn
    await emit({type:'identity',key:'account',value:'Fixture'})
    await emit({type:'session',value:turn.threadId || randomUUID()})
    if (tool) {
      const specialty=roles.find(r=>r.id===(phase==='task'?'developer':'reviewer'))!.description
      const chosen=tool.members?.find(m=>m.publicRole===specialty)
      assert.ok(chosen)
      await tool.request!({botId:chosen.id,mode:phase,task:'检查导出内容',reason:specialty},phase)
    }
    await emit({type:'text',value:'本地验收记录'})
  }})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','account','{"status":"ready"}')`)
  const ids:string[]=[]
  for (const role of roles) {
    const id=await ws.handle('createBot',{name:role.name,accountId:'a',template:rolePackage(role,'codex')})
    ids.push(id)
    assert.equal(ws.botProfiles.specialty(id),role.description)
    assert.equal((await ws.handle('botFiles',{id})).soul.trim(),role.soul)
  }
  const chatId=await ws.handle('botCreateGroup',{name:'交付验收',members:ids,replyMode:{kind:'bot',botId:ids[0]!,proactiveDelegation:true}})
  assert.equal(turns.length,0)
  assert.equal(ws.snapshot().schedules.length,0)
  assert.ok(ws.snapshot().bots.every(bot=>bot.connectors.length===0))
  for (const next of ['task','review'] as const) {
    phase=next
    await ws.handle('send',{chatId,recipients:[ids[0]!],text:phase==='task'?'请检查导出模块':'请核验本次结果'})
    while(ws.lanes.size)await Promise.all(ws.lanes.values())
    assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
  }
  assert.deepEqual(turns.map(turn=>turn.bot.id),[ids[0],ids[1],ids[0],ids[0],ids[2],ids[0]])
  assert.equal(turns[4]!.permission,'read-only')
})
