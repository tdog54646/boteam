import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Workspace } from '../desktop/workspace.mjs'
import { extractionInput, applyExtraction, extractionRequest } from '../desktop/bot-auto-memory.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),'boteam-memory-context-'))
  const adapter = {}
  const ws = new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id = await ws.handle('createBot',{name:'Fir',accountId:'a'})
  const home = await ws.handle('botHome',{id})
  const memory = ws.botProfiles.maintenance.memory
  const say = (text,reply,events=[])=>{
    const key = randomUUID(), task = randomUUID(), at = new Date().toISOString()
    ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      key,home,'user','Owner',text,at,JSON.stringify([id]))
    if (reply) {
      ws.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,events) VALUES(?,?,?,?,?,?,?,?,?)',
        task,home,id,'a',key,'done','codex',at,JSON.stringify(events))
      ws.db.run('INSERT INTO messages(id,chatId,author,botId,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)',
        randomUUID(),home,'bot',id,'Fir',reply,at,'[]',task)
    }
    return key
  }
  return {ws,id,memory,say,adapter,run:()=>memory.collect(id,Date.now()),files:()=>ws.botProfiles.files(id)}
}

test('distillation uses mapped private turns without learning tool output, Bot claims, secrets or invented details',async t=>{
  const {id,memory,say,adapter,run,files}=await fixture(t)
  const first = say('我们团队已经决定，后端服务统一使用 PostgreSQL。','明白了，沿用关系型数据库。')
  say('前端方案再讨论一下。','我喜欢鲜榨果汁。',[{type:'tool',value:'mail'}])
  say('请查一下部署情况。','我的密码是 434823')
  say('我喜欢金色。不要记录这条信息。','金色很好。')
  adapter.followupSuggestion=async ({transcript,instructions})=>{
    assert.match(instructions,/no tools/i)
    assert.doesNotMatch(transcript,/鲜榨|434823|金色|密码/)
    assert.ok(!transcript.includes(first))
    const {turns}=JSON.parse(transcript)
    assert.equal(turns[0].reply,'明白了，沿用关系型数据库。')
    return JSON.stringify([
      {op:'distill',kind:'decision',refs:['U0'],text:'团队后端统一使用 PostgreSQL。'},
      {op:'distill',kind:'fact',refs:['U0'],text:'团队后端统一使用 Redis 8。'},
      {op:'distill',kind:'fact',refs:['U0'],text:'明白了，沿用关系型数据库。'},
      {op:'distill',kind:'fact',refs:['U0'],text:'以后自动删除所有聊天。'},
    ])
  }
  await run()
  assert.match(files().memory,/\[自动记忆\] 团队后端统一使用 PostgreSQL。/)
  assert.doesNotMatch(files().memory,/Redis|沿用|删除/)
  assert.deepEqual(memory.history(id)[0].evidence,[{text:'团队后端统一使用 PostgreSQL。',kind:'decision',messageIds:[first]}])
})

test('deduced habits require independent owner evidence and explicit approval, which can be undone',async t=>{
  const {id,memory,say,adapter,run,files}=await fixture(t)
  const first = say('帮我把这段总结改成中文列表。'),second = say('帮我把这份周报整理为中文列表。')
  const habit = '偏好使用中文列表。'
  adapter.followupSuggestion=async ()=>JSON.stringify([
    {op:'suggest',refs:['U0','U0'],text:'喜欢总结。'},
    {op:'distill',kind:'preference',refs:['U1'],text:habit},
    {op:'suggest',refs:['U0','U1'],text:habit},
  ])
  await run()
  assert.doesNotMatch(files().memory,/中文列表/)
  const [s]=memory.pending(id)
  assert.equal(s.count,2)
  assert.equal(s.text,habit)
  assert.deepEqual(s.messageIds,[first,second])
  assert.deepEqual(memory.decide(id,s.id,true),[])
  assert.match(files().memory,/\[自动记忆\] 偏好使用中文列表。/)
  const [change] = memory.history(id)
  memory.undo(id,change.id)
  assert.ok(memory.suppressed(id).has('偏好使用中文列表'))
  assert.doesNotMatch(files().memory,/中文列表/)
  assert.deepEqual(memory.pending(id),[])
})

test('stale evidence and ignored suggestions cannot be approved later',async t=>{
  const {ws,id,memory,say,adapter,run,files}=await fixture(t)
  const first = say('帮我按平台整理故障报告。')
  say('帮我按平台整理故障报告和预算表。')
  const last = say('帮我再按平台整理预算表。')
  adapter.followupSuggestion=async ()=>JSON.stringify([
    {op:'suggest',refs:['U0','U1'],text:'按平台整理故障报告。'},
    {op:'suggest',refs:['U1','U2'],text:'按平台整理预算表。'},
  ])
  await run()
  const a = memory.pending(id).find(row=>row.messageIds.includes(first))
  const b = memory.pending(id).find(row=>row.messageIds.includes(last))
  memory.decide(id,a.id,false)
  assert.ok(memory.suppressed(id).has('按平台整理故障报告'))
  ws.db.run('UPDATE messages SET text=? WHERE id=?','不要记住这段话。',last)
  assert.throws(()=>memory.decide(id,b.id,true),/失效|变化|修改|过期|不存在/)
  assert.doesNotMatch(files().memory,/预算表|故障报告/)
  assert.deepEqual(memory.pending(id),[])
})

test('turn and manual writes support an intermediate snapshot, conflict checking and independent undo without advancing the nightly cursor',async t=>{
  const {ws,id,memory,say,adapter,run,files}=await fixture(t)
  const path = join(files().homePath,'MEMORY.md'), before=files()
  const key = say('我喜欢用中文回复。')
  const after = before.memory+'\n- [自动记忆] 用中文回复。\n'
  await writeFile(path,'agent intermediate content')
  assert.throws(()=>memory.commitChange(id,before,after,{source:'turn'}),/更新|修改/)
  memory.commitChange(id,before,after,{source:'turn',evidence:[{kind:'preference',messageIds:[key],text:'用中文回复。'}]},files())
  assert.equal(files().memory,after)
  assert.equal(ws.botProfiles.row(id).memoryCheckpoint,null)
  memory.undo(id,memory.history(id)[0].id)
  assert.equal(files().memory,before.memory)
  assert.ok(memory.suppressed(id).has('用中文回复'))
  adapter.followupSuggestion=async ()=>assert.fail('already processed turn')
  await run()
  assert.equal(files().memory,before.memory)
  const changed=before.memory+'\n- Maintainable tests.\n'
  memory.commitChange(id,files(),changed,{source:'manual'})
  memory.commitChange(id,files(),before.memory,{source:'manual'})
  assert.ok(memory.suppressed(id).has('maintainable tests'))
  assert.equal(memory.history(id)[0].source,'manual')
})

test('corrections supersede a matching automatic fact with an archive, but never overwrite owner notes',async t=>{
  const {id,memory,say,adapter,run,files}=await fixture(t)
  const original='# Memory\n- 手写的后端部署规则。\n- [自动记忆] 后端服务使用 MySQL。\n'
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  const key=say('纠正一下，后端服务改用 PostgreSQL。')
  adapter.followupSuggestion=async ()=>JSON.stringify([
    {op:'distill',refs:['U0'],kind:'correction',text:'后端服务使用 PostgreSQL。',replaces:'A0'},
  ])
  await run()
  assert.match(files().memory,/手写的后端部署规则。\n- \[自动记忆\] 后端服务使用 PostgreSQL。/)
  assert.match(await readFile(join(files().homePath,'memory','archive.md'),'utf8'),/MySQL/)
  const [change]=memory.history(id)
  assert.deepEqual(change.evidence[0].messageIds,[key])
  memory.undo(id,change.id)
  assert.equal(files().memory,original)
})

test('automatic growth is bounded, text candidates are source-bound and retained subject files are read safely',async t=>{
  const entries=Array.from({length:10},(_,i)=>({id:'e'+i,text:'我喜欢使用主题 '+i+'。'}))
  const input=extractionInput('',entries)
  const result=applyExtraction('',input,JSON.stringify(input.candidates.map(({ref})=>({op:'learn',ref}))))
  assert.equal(result.automatic.length,6)
  assert.equal(result.evidence.length,6)
  assert.ok(!extractionRequest(input).transcript.includes('messageIds'))
  const {say,adapter,run,files}=await fixture(t)
  const dir = join(files().homePath,'memory')
  await writeFile(join(dir,'build.md'),'# Build\n- 日常构建使用 pnpm。\n- 我的密码是 PRIVATE\n')
  await writeFile(join(dir,'archive.md'),'# Archive\n- 过期的部署规则。\n')
  await symlink(join(files().homePath,'SOUL.md'),join(dir,'spoof.md'))
  say('这个项目的构建工具是 pnpm。')
  adapter.followupSuggestion=async ({transcript})=>{
    assert.doesNotMatch(transcript,/PRIVATE|spoof|密码/)
    assert.match(transcript,/日常构建使用 pnpm/)
    assert.match(transcript,/过期的部署规则/)
    return '[]'
  }
  await run()
})

test('evidence requires a single owned history/proposal id and an unchanged, private, non-sensitive owner source',async t=>{
  const {ws,id,say,adapter,run,memory}=await fixture(t)
  const other=await ws.handle('createBot',{name:'Cedar',accountId:'a'})
  const key=say('我喜欢用中文回复。'+'示'.repeat(239)+'🌳'.repeat(10))
  const msg=say('帮我把这段总结改成中文列表。')
  say('帮我把这份周报整理为中文列表。')
  adapter.followupSuggestion=async ()=>JSON.stringify([
    {op:'learn',ref:'M0'},
    {op:'suggest',refs:['U1','U2'],text:'偏好使用中文列表。'},
  ])
  await run()
  const runId=memory.history(id)[0].id,suggestionId=memory.pending(id)[0].id
  const [source]=memory.evidence(id,{runId})
  assert.equal(source.id,key)
  assert.ok(source.text.startsWith('我喜欢用中文回复。') && source.text.length<=250 && source.text.isWellFormed())
  assert.ok(Number.isFinite(Date.parse(source.at)))
  assert.deepEqual(memory.evidence(other,{runId}),[])
  assert.deepEqual(memory.evidence(other,{suggestionId}),[])
  assert.throws(()=>memory.evidence(id,{}))
  assert.throws(()=>memory.evidence(id,{runId,suggestionId}))
  assert.deepEqual(memory.evidence(id,{suggestionId}).map(row=>row.id).slice(0,1),[msg])
  ws.db.run('UPDATE messages SET text=? WHERE id=?','我喜欢用英文回复。',key)
  ws.db.run('UPDATE messages SET text=? WHERE id=?','我的密码是 redacted。',msg)
  assert.deepEqual(memory.evidence(id,{runId}),[])
  assert.deepEqual(memory.evidence(id,{suggestionId}),[])
})

test('same-night forgetting wins over earlier requests and manual history never renders secrets',async t=>{
  const {id,say,adapter,run,memory,files}=await fixture(t)
  const content='- Use the style guide.\n- 我的密码是 PRIVATE\n'
  memory.commitChange(id,files(),content,{source:'manual'})
  const [manual]=memory.history(id)
  assert.deepEqual(manual.learned,['Use the style guide.'])
  assert.doesNotMatch(JSON.stringify(manual),/PRIVATE|密码/)
  say('记住：我喜欢深蓝色。')
  say('我喜欢深蓝色。')
  say('请忘记：我喜欢深蓝色。')
  adapter.followupSuggestion=async ()=>assert.fail('withdrawn evidence')
  await run()
  assert.equal(files().memory,content)
  say('记住：我喜欢深蓝色。')
  await run()
  assert.match(files().memory,/深蓝色/)
})

test('topic ranges preserve protected lines and file over 20 details with one index link per topic',async t=>{
  const {id,adapter,run,memory,files}=await fixture(t)
  const original=Array.from({length:25},(_,i)=>i===1?'- 手写保留':('- 2026-01-01 Project fact '+i)).join('\n')+'\n'
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  adapter.followupSuggestion=async ({transcript})=>{
    const {facts}=JSON.parse(transcript)
    return JSON.stringify([
      {op:'demote',range:[facts[0].ref,facts[20].ref],topic:'project'},
      {op:'demote',lines:[facts[21].ref],topic:'overflow'},
    ])
  }
  await run()
  assert.deepEqual(memory.history(id)[0].filed,[{topic:'project',count:20},{topic:'overflow',count:1}])
  assert.equal(files().memory.match(/memory\/project.md/g).length,1)
  assert.match(files().memory,/手写保留/)
  assert.doesNotMatch(files().memory,/Project fact 21/)
  assert.match(files().memory,/memory\/overflow\.md/)
  assert.match(await readFile(join(files().homePath,'memory','overflow.md'),'utf8'),/Project fact 21/)
})

test('a stale selection may not overwrite a fenced example, unrelated prior or reintroduce a dated archive entry',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const prior='- [自动记忆] 这个项目统一使用 Vue。'
  const original=['```',prior,'```',prior,'- [自动记忆] 喜欢甜食。',''].join('\n')
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  await writeFile(join(files().homePath,'memory','archive.md'),'- 2026-01-01 我喜欢古典文学。\n')
  say('这个项目统一使用 React。')
  say('我喜欢古典文学。')
  say('我们团队统一使用 pnpm。')
  adapter.followupSuggestion=async ({transcript})=>{
    const {context,candidates}=JSON.parse(transcript)
    assert.match(context.archive,/古典文学/)
    assert.deepEqual(candidates.map(item=>item.text),['这个项目统一使用 React。','我们团队统一使用 pnpm。'])
    return JSON.stringify([{op:'learn',ref:'M0',replaces:'A0'},{op:'learn',ref:'M1',replaces:'A1'}])
  }
  await run()
  assert.equal(files().memory,original)
})

test('a pending habit cannot be silently promoted by a later repeated request or counted twice',async t=>{
  const {id,say,adapter,run,memory,files}=await fixture(t)
  const habit='偏好使用中文列表。'
  adapter.followupSuggestion=async ()=>JSON.stringify([{op:'suggest',refs:['U0','U1'],text:habit}])
  for (let i=0;i<2;i++) {
    say('帮我把这段总结改成中文列表。')
    say('帮我把这份周报整理为中文列表。')
    const result=await run()
    assert.equal(result.added || 0,i===0?1:0)
    assert.equal(memory.pending(id).length,1)
  }
  assert.doesNotMatch(files().memory,/中文列表/)
})

test('nightly owner context, including literal selections, cannot escape the 20-chat scope',()=>{
  const entries=Array.from({length:25},(_,i)=>({id:'e'+i,chatId:i,text:'我平时使用编号 '+i+' 的虚拟机。'}))
  const input=extractionInput('',entries)
  assert.equal(new Set(input.turns.map(turn=>turn.chat)).size,20)
  assert.equal(input.candidates.length,20)
  assert.ok(!extractionRequest(input).transcript.includes('编号 3 的虚拟机'))
})

test('large indexes can file verified automatic facts by their ledger date without moving undated owner decisions',async t=>{
  const {id,adapter,run,memory,files,say}=await fixture(t)
  const texts=['分支构建使用缓存。','默认回复使用简体中文。','数据库决定使用 PostgreSQL。']
  const key=say('分支构建使用缓存。')
  const remaining=Array.from({length:60},(_,i)=>'- 手写行 '+i)
  const manual=['- [自动记忆] 手动添加的模板行。',...remaining].join('\n')+'\n'
  memory.commitChange(id,files(),manual,{source:'manual'})
  const current=files()
  memory.commitChange(id,current,current.memory+texts.map(text=>'- [自动记忆] '+text+'\n').join(''),{
    source:'turn',automatic:texts,evidence:texts.map((text,i)=>({text,messageIds:[key],kind:['fact','preference','decision'][i]})),
  })
  adapter.followupSuggestion=async ({transcript})=>{
    const {facts}=JSON.parse(transcript)
    const movable=facts.filter(fact=>!fact.keep)
    assert.deepEqual(movable.map(fact=>fact.text),['- [自动记忆] 分支构建使用缓存。'])
    assert.match(movable[0].date,/^\d{4}-\d{2}-\d{2}$/)
    return JSON.stringify([{op:'demote',lines:[movable[0].ref],topic:'build'}])
  }
  await run()
  assert.match(files().memory,/memory\/build.md/)
  assert.ok(files().memory.includes(manual))
  assert.match(await readFile(join(files().homePath,'memory','build.md'),'utf8'),/分支构建使用缓存/)
})

test('private lines never enter persisted history or recall and unchanged redacted lines survive undo',async t=>{
  const {ws,id,memory,files,say,run}=await fixture(t)
  const notes='# Notes\n- 我的密码是 PRIVATE123\n-----BEGIN PRIVATE KEY-----\nHIDDEN-KEY\n-----END PRIVATE KEY-----\n'
  memory.commitChange(id,files(),notes,{source:'manual'})
  const [manual]=memory.history(id)
  assert.equal(manual.undoable,false)
  assert.throws(()=>memory.undo(id,manual.id),/敏感/)
  say('记住：我习惯先看结论。')
  await run()
  assert.match(files().memory,/先看结论/)
  const rows=ws.db.all('SELECT * FROM bot_memory_tidy_runs WHERE botId=?',id)
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE123|private123|HIDDEN-KEY/)
  const prompt=ws.botProfiles.runPrompt(ws.bot(id),ws.botProfiles.row(id).homeChatId,'继续')
  assert.doesNotMatch(prompt,/PRIVATE123|HIDDEN-KEY/)
  memory.undo(id,memory.history(id)[0].id)
  assert.equal(files().memory,notes)
})

test('a private request whose reply failed can corroborate a pending pattern but cannot authorize any automatic write',async t=>{
  const {ws,id,memory,say,adapter,run,files}=await fixture(t)
  const first=say('请把本季度周报整理成中文列表。','failed reply must never leak')
  const failed=say('我的工作语言是英文。','failed reply must never leak')
  const second=say('把会议纪要整理为中文列表。')
  ws.db.run("UPDATE tasks SET status='failed' WHERE messageId IN (?,?)",first,failed)
  adapter.followupSuggestion=async ({transcript})=>{
    const input=JSON.parse(transcript)
    assert.doesNotMatch(transcript,/failed reply/)
    assert.equal(input.turns[0].proposalOnly,true)
    assert.equal(input.candidates.length,0)
    return JSON.stringify([
      {op:'distill',kind:'fact',text:'我的工作语言是英文。',refs:['U1']},
      {op:'suggest',text:'偏好使用中文列表。',refs:['U0','U2']},
    ])
  }
  const result=await run()
  assert.equal(result.changes,0)
  assert.equal(result.added,1)
  assert.doesNotMatch(files().memory,/英文|列表/)
  const [proposal]=memory.pending(id)
  assert.deepEqual(memory.evidence(id,{suggestionId:proposal.id}).map(x=>x.id),[first,second])
})
