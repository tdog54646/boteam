import { partial } from './fixtures/partial.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import type { FollowupRequest } from '../desktop/adapters/types.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Workspace } from '../desktop/workspace.mts'
import { extractionInput, applyExtraction, extractionRequest } from '../desktop/bot-auto-memory.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'boteam-memory-context-'))
  const adapter = fixtureAdapter({})
  const ws = new Workspace({root,adapters:{codex:adapter}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id = await ws.handle('createBot',{name:'Fir',accountId:'a'})
  const home = await ws.handle('botHome',{id})
  const memory = ws.botProfiles.maintenance.memory
  const say = (text: string,reply?: string,events: {type: string; value: string}[]=[])=>{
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
  adapter.followupSuggestion=async ({transcript,instructions}: FollowupRequest)=>{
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
  assert.deepEqual(memory.history(id)[0]!.evidence,[{text:'团队后端统一使用 PostgreSQL。',kind:'decision',messageIds:[first]}])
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
  assert.equal(s!.count,2)
  assert.equal(s!.text,habit)
  assert.deepEqual(s!.messageIds,[first,second])
  assert.deepEqual(memory.decide(id,s!.id,true),[])
  assert.match(files().memory,/\[自动记忆\] 偏好使用中文列表。/)
  const [change] = memory.history(id)
  memory.undo(id,change!.id)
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
  const a = memory.pending(id).find(row=>row.messageIds.includes(first))!
  const b = memory.pending(id).find(row=>row.messageIds.includes(last))!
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
  memory.undo(id,memory.history(id)[0]!.id)
  assert.equal(files().memory,before.memory)
  assert.ok(memory.suppressed(id).has('用中文回复'))
  adapter.followupSuggestion=async ()=>assert.fail('already processed turn')
  await run()
  assert.equal(files().memory,before.memory)
  const changed=before.memory+'\n- Maintainable tests.\n'
  memory.commitChange(id,files(),changed,{source:'manual'})
  memory.commitChange(id,files(),before.memory,{source:'manual'})
  assert.ok(memory.suppressed(id).has('maintainable tests'))
  assert.equal(memory.history(id)[0]!.source,'manual')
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
  assert.deepEqual(change!.evidence![0]!.messageIds,[key])
  memory.undo(id,change!.id)
  assert.equal(files().memory,original)
})

test('automatic growth is bounded, text candidates are source-bound and retained subject files are read safely',async t=>{
  const entries=Array.from({length:10},(_,i)=>({id:'e'+i,text:'我喜欢使用主题 '+i+'。'}))
  const input=extractionInput('',partial(entries))
  const result=applyExtraction('',input!,JSON.stringify(input!.candidates.map(({ref})=>({op:'learn',ref}))))
  assert.equal(result.automatic.length,6)
  assert.equal(result.evidence.length,6)
  assert.ok(!extractionRequest(input!).transcript.includes('messageIds'))
  const {say,adapter,run,files}=await fixture(t)
  const dir = join(files().homePath,'memory')
  await writeFile(join(dir,'build.md'),'# Build\n- 日常构建使用 pnpm。\n- 我的密码是 PRIVATE\n')
  await writeFile(join(dir,'archive.md'),'# Archive\n- 过期的部署规则。\n')
  await symlink(join(files().homePath,'SOUL.md'),join(dir,'spoof.md'))
  say('这个项目的构建工具是 pnpm。')
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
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
  const runId=memory.history(id)[0]!.id,suggestionId=memory.pending(id)[0]!.id
  const [source]=memory.evidence(id,{runId})
  assert.equal(source!.id,key)
  assert.ok(source!.text.startsWith('我喜欢用中文回复。') && source!.text.length<=250 && source!.text.isWellFormed())
  assert.ok(Number.isFinite(Date.parse(source!.at)))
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
  assert.deepEqual(manual!.learned,['Use the style guide.'])
  assert.doesNotMatch(JSON.stringify(manual),/PRIVATE|密码/)
  say('记住：我喜欢深蓝色。')
  say('我喜欢深蓝色。')
  say('请忘记：我喜欢深蓝色。')
  adapter.followupSuggestion=async ()=>assert.fail('withdrawn evidence')
  await run()
  assert.equal(files().memory,content)
  say('记住：我喜欢深蓝色。')
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const {candidates,turns}=JSON.parse(transcript)
    assert.deepEqual(turns.map((turn: Record<string, string>)=>turn.owner),['记住：我喜欢深蓝色。'])
    return JSON.stringify([{op:'learn',ref:candidates[0].ref}])
  }
  await run()
  assert.match(files().memory,/深蓝色/)
})

test('topic ranges preserve protected lines and file over 20 details with one index link per topic',async t=>{
  const {id,adapter,run,memory,files}=await fixture(t)
  const original=Array.from({length:25},(_,i)=>i===1?'- 手写保留':('- 2026-01-01 Project fact '+i)).join('\n')+'\n'
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const {facts}=JSON.parse(transcript)
    return JSON.stringify([
      {op:'demote',range:[facts[0].ref,facts[20].ref],topic:'project'},
      {op:'demote',lines:[facts[21].ref],topic:'overflow'},
    ])
  }
  await run()
  assert.deepEqual(memory.history(id)[0]!.filed,[{topic:'project',count:20},{topic:'overflow',count:1}])
  assert.equal(files().memory.match(/memory\/project.md/g)!.length,1)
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
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const {context,candidates}=JSON.parse(transcript)
    assert.match(context.archive,/古典文学/)
    assert.deepEqual(candidates.map((item: Record<string, string>)=>item.text),['这个项目统一使用 React。','我们团队统一使用 pnpm。'])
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
    assert.equal(result!.added || 0,i===0?1:0)
    assert.equal(memory.pending(id).length,1)
  }
  assert.doesNotMatch(files().memory,/中文列表/)
})

test('nightly owner context, including literal selections, cannot escape the 20-chat scope',()=>{
  const entries=Array.from({length:25},(_,i)=>({id:'e'+i,chatId:String(i),text:'我平时使用编号 '+i+' 的虚拟机。'}))
  const input=extractionInput('',partial(entries))
  assert.equal(new Set(input!.turns.map(turn=>turn.chat)).size,20)
  assert.equal(input!.candidates.length,20)
  assert.ok(!extractionRequest(input!).transcript.includes('编号 3 的虚拟机'))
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
    source:'turn',automatic:texts,evidence:texts.map((text,i)=>({text,messageIds:[key],kind:['fact','preference','decision'][i]!})),
  })
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const {facts}=JSON.parse(transcript)
    const movable=facts.filter((fact: Record<string, string>)=>!fact.keep)
    assert.deepEqual(movable.map((fact: Record<string, string>)=>fact.text),['- [自动记忆] 分支构建使用缓存。'])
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
  assert.equal(manual!.undoable,false)
  assert.throws(()=>memory.undo(id,manual!.id),/敏感/)
  say('记住：我习惯先看结论。')
  await run()
  assert.match(files().memory,/先看结论/)
  const rows=ws.db.all('SELECT * FROM bot_memory_tidy_runs WHERE botId=?',id)
  assert.doesNotMatch(JSON.stringify(rows),/PRIVATE123|private123|HIDDEN-KEY/)
  const prompt=ws.botProfiles.runPrompt(ws.bot(id),ws.botProfiles.row(id).homeChatId!,'继续')
  assert.doesNotMatch(prompt,/PRIVATE123|HIDDEN-KEY/)
  memory.undo(id,memory.history(id)[0]!.id)
  assert.equal(files().memory,notes)
})

test('a private request whose reply failed can corroborate a pending pattern but cannot authorize any automatic write',async t=>{
  const {ws,id,memory,say,adapter,run,files}=await fixture(t)
  const first=say('请把本季度周报整理成中文列表。','failed reply must never leak')
  const failed=say('我的工作语言是英文。','failed reply must never leak')
  const second=say('把会议纪要整理为中文列表。')
  ws.db.run("UPDATE tasks SET status='failed' WHERE messageId IN (?,?)",first,failed)
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    assert.doesNotMatch(transcript,/failed reply/)
    assert.equal(input.turns[0].proposalOnly,true)
    assert.deepEqual(input.candidates.map((item: Record<string, string>)=>item.text),['把会议纪要整理为中文列表。'])
    return JSON.stringify([
      {op:'distill',kind:'fact',text:'我的工作语言是英文。',refs:['U1']},
      {op:'suggest',text:'偏好使用中文列表。',refs:['U0','U2']},
    ])
  }
  const result=await run()
  assert.equal(result!.changes,0)
  assert.equal(result!.added,1)
  assert.doesNotMatch(files().memory,/英文|列表/)
  const [proposal]=memory.pending(id)
  assert.deepEqual(memory.evidence(id,{suggestionId:proposal!.id}).map(x=>x.id),[first,second])
})

test('a maintenance pass can replace an eligible dated fact from a grounded owner clarification and archive the original',async t=>{
  const {ws,id,memory,say,adapter,run,files}=await fixture(t)
  const old='- 2025-02-02 图表导出使用 PNG。'
  const original=['# Memory',old,'- 2025-02-02 音频采样率是 48 kHz。','- 2025-02-02 默认保留插图。','- 插图由我制作。','- 2025-02-02 多行说明。','  第二行','```', '- 2025-02-02 这是示例。','```',''].join('\n')
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  const updated='PNG 仅用于图表预览，交付使用 SVG。'
  const message=say(updated)
  let observed
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if (input.facts) return '[]'
    observed=input.dated ?? []
    const target=observed.find((f: Record<string, string>)=>f.text===old)
    if (!target) return '[]'
    return JSON.stringify([{op:'distill',kind:'correction',refs:[input.turns[0].ref],text:updated,replaces:target.ref}])
  }
  await run()
  assert.deepEqual(observed!.map((x: Record<string, string>)=>x.text),[old,'- 2025-02-02 音频采样率是 48 kHz。'])
  assert.ok(!files().memory.includes(old))
  assert.ok(files().memory.includes(updated))
  assert.ok(files().memory.includes(original.slice(original.indexOf('- 2025-02-02 音频'))))
  const archive=join(files().homePath,'memory','archive.md')
  assert.match(await readFile(archive,'utf8'),/- 2025-02-02 ~~图表导出使用 PNG。~~ · replaced /u)
  const [change]=memory.history(id)
  assert.deepEqual(change!.evidence![0]!.messageIds,[message])
  await ws.close()
  const reopened=new Workspace({root:ws.root,adapters:{codex:adapter}})
  try {
    const ledger=reopened.botProfiles.maintenance.memory
    assert.equal(ledger.history(id)[0]!.id,change!.id)
    assert.ok(reopened.botProfiles.files(id).memory.includes(updated))
    ledger.undo(id,change!.id)
    assert.equal(reopened.botProfiles.files(id).memory,original)
  } finally { await reopened.close() }
})

test('dated corrections reject unrelated or stale evidence and cannot run during an add-only recheck',async t=>{
  const {id,memory,say,adapter,run,files}=await fixture(t)
  const original='# Memory\n- 2025-01-01 图表采用 PNG。\n- 2099-01-01 会议室位于西楼。\n'
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  const value='会议室已搬到东楼。'
  say(value)
  let ref: string
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if (input.facts) return '[]'
    if (input.dated) ref=input.dated[0].ref
    return JSON.stringify((input.dated?.map((row: Record<string, string>)=>row.ref) ?? [ref]).map((replaces: string)=>({
      op:'distill',kind:'correction',refs:[input.turns[0].ref],text:value,replaces,
    })))
  }
  assert.deepEqual((await run())!.skipped!.map(row=>row.reason),['unrelated','unrelated'])
  assert.equal(files().memory,original)
  const recheck=await memory.collect(id,Date.now(),{recheck:true})
  assert.equal(recheck!.skipped![0]!.reason,'protected')
  assert.equal(files().memory,original)
})

test('an external index edit during the correction request wins over a stale model result',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const path=join(files().homePath,'MEMORY.md')
  const original='# Memory\n- 2025-02-02 图表导出使用 PNG。\n'
  await writeFile(path,original)
  const text='图表导出改用 SVG。'
  say(text)
  const edited=original+'- 手工补充一行。\n'
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if (input.facts) return '[]'
    await writeFile(path,edited)
    return JSON.stringify([{op:'distill',kind:'correction',refs:[input.turns[0].ref],text,replaces:input.dated[0].ref}])
  }
  await assert.rejects(run(),/整理期间记忆已修改/u)
  assert.equal(files().memory,edited)
  await assert.rejects(readFile(join(files().homePath,'memory','archive.md'),'utf8'),{code:'ENOENT'})
})

test('dated corrections share the removal budget with the initial review',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const old='- 2025-02-02 图表交付使用 PNG。'
  const index=['# Memory',old,'- 2025-02-02 临时场地已标注。','- 2025-02-02 构建工具为 Make。','- 2025-02-02 计划表属于小林。',''].join('\n')
  await writeFile(join(files().homePath,'MEMORY.md'),index)
  const change='图表交付改用 SVG。'
  say(change)
  let stale: string
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if (input.facts) {
      stale=input.facts[0].ref
      return JSON.stringify([{op:'retire',line:input.facts[1].ref,reason:'done'}])
    }
    assert.equal(input.dated,undefined)
    return JSON.stringify([{op:'distill',kind:'correction',refs:['U0'],text:change,replaces:stale}])
  }
  const result=await run()
  assert.equal(result!.changes,1)
  assert.ok(files().memory.includes(old))
  assert.ok(!files().memory.includes('临时场地'))
  assert.ok(!files().memory.includes('SVG'))
})

test('a verified dated correction can retain old details while the new scope requires evidence in the cited turn',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const old='- 2020-12-01 我的日常开发编辑器是 Vim。'
  await writeFile(join(files().homePath,'MEMORY.md'),'# Memory\n'+old+'\n')
  say('关于构建环境，之前的 Vim 只指我的编辑器，别把它写成团队规定。')
  const supported='Vim 是我的日常开发编辑器，仅是个人选择，不是团队的构建环境规定。'
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const data=JSON.parse(transcript)
    if (data.facts) return '[]'
    const replace=(text: string)=>({op:'distill',kind:'correction',refs:['U0'],text,replaces:data.dated[0].ref})
    return JSON.stringify([
      replace('Vim 是我的日常开发编辑器，偏爱青柠。'),
      replace(supported+' 团队使用 Unix。'),
      replace(supported+' 我喜欢绘画。'),
      replace(supported),
    ])
  }
  const result=await run()
  assert.equal(result!.changes,1)
  assert.deepEqual(result!.skipped!.map(x=>x.reason),['ungrounded','ungrounded','ungrounded'])
  assert.ok(files().memory.includes('我的日常开发编辑器是 Vim。'))
  assert.ok(files().memory.includes('之前的 Vim 只指我的编辑器'))
  assert.ok(!files().memory.includes(old))
  assert.match(await readFile(join(files().homePath,'memory','archive.md'),'utf8'),/2020-12-01 ~~我的日常开发编辑器是 Vim。~~ · replaced/u)
})

test('a qualification persists only an exact selected owner sentence alongside the relevant old fact',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const old='测试预览的插图采用 PNG。', quoted='PNG 只用于测试预览，交付另行约定。'
  await writeFile(join(files().homePath,'MEMORY.md'),'# Memory\n- 2020-01-01 '+old+'\n')
  say(quoted)
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if(input.facts)return '[]'
    return JSON.stringify([{op:'qualify',replaces:input.dated[0].ref,ref:input.candidates[0].ref}])
  }
  assert.equal((await run())!.changes,1)
  assert.ok(files().memory.includes(old))
  assert.ok(files().memory.includes(quoted))
  assert.match(await readFile(join(files().homePath,'memory','archive.md'),'utf8'),/2020-01-01 ~~测试预览的插图采用 PNG。~~/)
})

test('different rendered scope qualifiers from a cited correction store the same verified words',async t=>{
  const owner='关于构建环境，之前的 Vim 只指我的编辑器，别把它写成团队规定。'
  const old='我的日常开发编辑器是 Vim。'
  for(const wording of ['仅是个人选择','仅代表个人选择']){
    const {say,adapter,run,files}=await fixture(t)
    await writeFile(join(files().homePath,'MEMORY.md'),'# Memory\n- 2020-01-01 '+old+'\n')
    say(owner)
    adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
      const input=JSON.parse(transcript)
      if(input.facts)return '[]'
      return JSON.stringify([{op:'distill',refs:['U0'],kind:'correction',
        text:'Vim 是我的日常开发编辑器，'+wording+'，不是团队的构建环境规定。',replaces:input.dated[0].ref}])
    }
    assert.equal((await run())!.changes,1)
    assert.ok(files().memory.includes(owner))
    assert.ok(files().memory.includes(old))
    assert.ok(!files().memory.includes(wording))
  }
})

test('scope qualifications reject hypothetical framing, injected prose, unrelated notes and ambiguous source references',async t=>{
  const {say,adapter,run,files}=await fixture(t)
  const original='# Memory\n- 2020-02-01 图表使用 PNG。\n- 2020-02-01 会议室位于西楼。\n'
  await writeFile(join(files().homePath,'MEMORY.md'),original)
  say('假设有人问我。PNG 只用于图表预览。')
  say('PNG 只用于图表交付。')
  adapter.followupSuggestion=async ({transcript}: FollowupRequest)=>{
    const input=JSON.parse(transcript)
    if(input.facts)return '[]'
    const [first,second]=input.dated
    const a=input.candidates.find((c: {text: string})=>c.text.includes('图表预览')).ref
    const b=input.candidates.find((c: {text: string})=>c.text.includes('图表交付')).ref
    return JSON.stringify([
      {op:'qualify',ref:a,replaces:first.ref},
      {op:'qualify',ref:b,replaces:first.ref,text:'附加新的个人偏好'},
      {op:'qualify',ref:b,replaces:second.ref},
      {op:'qualify',ref:b,replaces:first.ref,refs:['U0','U1']},
      {op:'qualify',ref:'U99',replaces:first.ref},
    ])
  }
  const result=await run()
  assert.equal(result!.changes,0)
  assert.equal(result!.skipped!.length,5)
  assert.equal(files().memory,original)
})
