import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { AgentTask, ItemTool } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Workspace} from '../desktop/workspace.mts'

const editor='我的日常开发编辑器是 Vim。'
const weekly='周报默认用表格。'
const preview='演示版本叫松针。'
const initial=[weekly,editor,preview].map(fact=>'- 2026-12-01 '+fact+'\n').join('')

async function ownerChat(t: TestContext,memory=initial) {
  const root=await mkdtemp(join(tmpdir(),'owner-memory-ops-'))
  const adapter=fixtureAdapter({permissionModes:['default','full']})
  const ws=new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{\"status\":\"ready\"}')")
  const bot=await ws.handle('createBot',{name:'Cedar',accountId:'a'})
  const chat=await ws.handle('botHome',{id:bot})
  const files=()=>ws.botProfiles.files(bot)
  await ws.handle('botSaveFiles',{id:bot,revision:files().revision,memory})
  return async(text: string,select: (tool: ItemTool) => unknown)=>{
    let rejected
    adapter.run=async ({itemTool,emit}: AgentTask)=>{
      emit({type:'identity',key:'local',value:'Fixture'})
      try {select(itemTool?.companions?.find(tool=>tool.definition.name==='bot_memory')!)}
      catch (error) {rejected=error;throw error}
      emit({type:'text',value:'OK'})
    }
    await ws.handle('send',{chatId:chat,recipients:[bot],text,permission:'full'} as Payload<'send'>)
    await Promise.all([...ws.lanes.values()])
    if (rejected) throw rejected
    return files().memory
  }
}

test('an owner can replace a saved value by identifying both the new choice and the obsolete value',async t=>{
  const run=await ownerChat(t)
  const query='我的日常开发编辑器换成了 Zed，先前记的 Vim 已经过时了。'
  const update='我的日常开发编辑器是 Zed。'
  const after=await run(query,(tool: ItemTool)=>{
    assert.ok(tool)
    for (const proposal of [
      {action:'forget',fact:editor},
      {action:'replace',fact:weekly,replacement:update},
      {action:'replace',fact:editor,replacement:'我的日常开发编辑器是 Nano。'},
    ]) assert.throws(()=>tool.call(proposal))
    assert.deepEqual(tool.call({action:'replace',fact:editor,replacement:update}),{staged:true})
  })
  assert.equal(after,initial.replace(editor,update))
})

test('a keep clause cannot authorize removal while an adjacent scoped removal can',async t=>{
  const run=await ownerChat(t)
  const after=await run('请把周报格式那一条留着，只删除关于演示版本名字的记忆。',(tool: ItemTool)=>{
    assert.ok(tool)
    assert.throws(()=>tool.call({action:'forget',fact:weekly}))
    tool.call({action:'forget',fact:preview})
  })
  assert.equal(after,initial.replace('- 2026-12-01 '+preview+'\n',''))
})

test('a scoped deletion must distinguish the requested fact from same-topic facts the owner wants to keep',async t=>{
  const language='周报默认语言是中文。', implicitLanguage='周报默认使用中文。', format='周报默认格式是表格。'
  const kept='- '+language+'\n- '+implicitLanguage+'\n'
  const run=await ownerChat(t,kept+'- '+format+'\n')
  const after=await run('保留周报默认语言，只删除关于周报默认格式的记忆。',(tool: ItemTool)=>{
    assert.ok(tool)
    for (const fact of [language,implicitLanguage]) {
      assert.throws(()=>tool.call({action:'forget',fact}),fact)
    }
    tool.call({action:'forget',fact:format})
  })
  assert.equal(after,kept)
})

test('evaluating alternatives or quoting someone else does not revoke an existing preference',async t=>{
  const run=await ownerChat(t)
  for (const query of [
    '我的日常开发编辑器可能换成 Zed，先前记的 Vim 不一定过时。',
    '我的日常开发编辑器换成 Zed，先前记的 Vim 没有过时。',
    '翻译这句话：“我的日常开发编辑器换成 Zed，先前记的 Vim 过时了”。',
    '这个演示项目的主题换成了 Zed，先前记的 Vim 已经过时了。',
  ]) {
    const after=await run(query,(tool: ItemTool)=>{
      if (tool) assert.throws(()=>tool.call({action:'replace',fact:editor,replacement:'我的日常开发编辑器是 Zed。'}))
    })
    assert.equal(after,initial)
  }
})
