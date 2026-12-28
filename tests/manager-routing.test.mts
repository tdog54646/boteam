import assert from 'node:assert/strict'
import test from 'node:test'
import { messageInput } from '../desktop/turns/message-input.mts'
import { managerFixture } from './fixtures/project-manager.mts'

test('a private manager sees references and worker restrictions without an inferred dispatch or write grant', async t => {
  const f = await managerFixture(t,()=>'ok')
  for (const text of ['@QA 是谁', '派给 @QA：用 Codex 修复 PR #72，继续上次的工作']) {
    const input = messageInput(f.ws,{chatId:f.home,text,recipients:[f.lead],mentionedBotIds:[f.qa]}, {})
    assert.deepEqual(input.bots.map(b=>b.id),[f.lead])
    assert.equal(input.limits?.managerRouting,true)
    assert.equal(input.dispatchIntent,undefined)
    assert.doesNotMatch(input.mentionContext || '',/不要转问/)
    assert.equal(input.limits?.worker?.explicit,false)
    assert.equal(input.limits?.worker?.write,false)
    assert.equal(input.limits?.worker?.followUp,false)
  }
  const required = messageInput(f.ws,{chatId:f.home,text:'用 Codex 重新开一个 Worker 检查 PR #72'}, {})
  assert.equal(required.limits?.worker?.provider,'codex')
  assert.equal(required.limits?.worker?.workRef,'pr:72')
  assert.equal(required.limits?.worker?.fresh,true)
  const refusal = messageInput(f.ws,{chatId:f.home,text:'不要用 Worker，只读'}, {})
  assert.equal(refusal.limits?.worker?.disabled,true)
  assert.equal(refusal.limits?.readOnly,true)
})

test('group manager resolves first recipients from unquoted mentions and explicit exclusions',async t=>{
  const f = await managerFixture(t,()=>'ok')
  const route = (text:string, recipients:string[]=[]) =>
    messageInput(f.ws,{chatId:f.group,text,recipients},{})
  const initial = route('@Lead @Dev 先修复，完成后请 @QA 复核')
  assert.deepEqual(initial.bots.map(b=>b.id),[f.lead,f.dev])
  assert.equal(initial.dispatchIntent,undefined)
  assert.equal(initial.limits?.managerRouting,true)
  assert.deepEqual(route('@Lead 让 Dev 修复，完成后请 QA 复核').bots.map(b=>b.id),[f.lead])
  assert.deepEqual(route('@everyone 不要联系 @QA').bots.map(b=>b.id).sort(),[f.lead,f.dev].sort())
  assert.deepEqual(route('不要联系 @everyone').bots,[])
  assert.deepEqual(route('@Dev 任务细节：不要联系 @QA').bots.map(b=>b.id),[f.dev])
  assert.deepEqual(route('参考 “@QA” 和 `@Dev`').bots.map(b=>b.id),[f.lead])
  assert.deepEqual(route('    @QA check this').bots.map(b=>b.id),[f.lead])
  assert.throws(()=>route('@Lost 检查'),/确认点名/)
  assert.throws(()=>route('@Lead @QA 检查',[f.lead]),/接收人/)
  assert.throws(()=>route('@Lead @QA work alone'),/单独/)
})

test('opted-out private chats retain explicit legacy dispatch',async t=>{
  const f = await managerFixture(t,()=>'ok',{disabled:true})
  const input = messageInput(f.ws,{chatId:f.home,text:'派给 @QA：检查文档',recipients:[f.lead],mentionedBotIds:[f.qa]}, {})
  assert.deepEqual(input.dispatchIntent?.targetIds,[f.qa])
  assert.ok(!input.limits?.managerRouting)
})

test('a gateway recipient in a mixed group uses the same first-turn rule as local recipients',async t=>{
  const f = await managerFixture(t,()=>'ok')
  f.ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
    'gateway','claude','gateway-fixture',JSON.stringify({status:'ready',gatewayUrl:'https://gateway.example'}))
  f.ws.db.run('UPDATE bots SET accountId=? WHERE id=?','gateway',f.qa)
  const input = messageInput(f.ws,{chatId:f.group,text:'请让 @QA 审查',recipients:[]},{})
  assert.deepEqual(input.bots.map(b=>b.id),[f.qa])
  assert.ok(input.limits?.managerRouting)
  assert.equal(input.dispatchIntent,undefined)
})

test('prohibited lists exclude overlapping names and every member after a comma',async t=>{
  const f = await managerFixture(t,()=>'ok')
  const devops = await f.create('DevOps')
  const group = await f.ws.handle('botCreateGroup',{name:'Release',members:[f.lead,f.qa,f.dev,devops],
    replyMode:{kind:'all',proactiveDelegation:true}})
  for (const text of ['@Lead 不要联系 @DevOps 和 @Dev。','@Lead do not contact @QA, @Dev or @DevOps',
    '@Lead 不要联系 QA，Dev 和 DevOps。','@Lead do not contact @QA, @Dev or @DevOps for now.']) {
    const input = messageInput(f.ws,{chatId:group,text},{})
    assert.deepEqual(input.bots.map(bot=>bot.id),[f.lead])
    assert.ok(input.limits?.excluded.includes(f.dev))
    assert.ok(input.limits?.excluded.includes(devops))
  }
  for (const text of ['不要联系 @QA，但请 @Dev 帮忙','Do not contact @QA, @Dev should investigate instead.',
    '不要联系 @QA，@Dev 请负责处理。','Do not contact @QA, and @Dev should investigate instead.',
    '不要联系 @QA，还有 @Dev 请负责调查。','不要联系 @QA，还有 @Dev 应该另行调查。',
    'Do not contact @QA, and @Dev please investigate.']) {
    const independent = messageInput(f.ws,{chatId:group,text},{})
    assert.deepEqual(independent.bots.map(bot=>bot.id),[f.dev],text)
    assert.deepEqual(independent.limits?.excluded,[f.qa])
  }
  for (const text of ['Do not contact @QA, or @Dev about this incident.', '不要联系 @QA，或 @Dev 讨论这件事。',
    'Do not contact @QA, and @Dev about this incident.', '不要联系 @QA，还有 @Dev 讨论这件事。',
    'Do not contact @QA, or @Dev please.']) {
    const route = messageInput(f.ws,{chatId:group,text},{})
    assert.deepEqual(route.limits?.excluded,[f.qa,f.dev],text)
    assert.deepEqual(route.bots.map(bot=>bot.id),[f.lead,devops],text)
  }
  const topic = messageInput(f.ws,{chatId:group,text:'Do not contact @QA, or @Dev about @DevOps.'},{})
  assert.deepEqual(topic.limits?.excluded,[f.qa,f.dev])
  assert.deepEqual(topic.bots.map(bot=>bot.id),[devops])
  const nested = messageInput(f.ws,{chatId:group,text:'Do not contact @QA, or @Dev about why we do not contact @DevOps.'},{})
  assert.deepEqual(nested.limits?.excluded,[f.qa,f.dev,devops])
  const defaults = messageInput(f.ws,{chatId:group,text:'Do not contact @QA, @Dev or @DevOps.'},{})
  assert.deepEqual(defaults.bots.map(bot=>bot.id),[f.lead])
})

test('the host rejects a changed default preview before the message or any turns are stored',async t=>{
  const f = await managerFixture(t,()=>'ok')
  const stale = {chatId:f.group,text:'Check status',recipients:[],expectedGroupRecipients:[f.lead,f.qa,f.dev]}
  const before = f.ws.db.all('SELECT id FROM messages WHERE chatId=?',f.group)
  await assert.rejects(f.ws.handle('send',stale),/首轮接收人/)
  assert.deepEqual(f.ws.db.all('SELECT id FROM messages WHERE chatId=?',f.group),before)
  assert.deepEqual(f.ws.db.all('SELECT id FROM tasks WHERE chatId=?',f.group),[])
  const current = messageInput(f.ws,{...stale,expectedGroupRecipients:[f.lead]}, {})
  assert.deepEqual(current.bots.map(bot=>bot.id),[f.lead])
  const picked = messageInput(f.ws,{...stale,recipients:[f.qa],expectedGroupRecipients:[f.qa]}, {})
  assert.deepEqual(picked.bots.map(bot=>bot.id),[f.qa])
  const oldCaller = messageInput(f.ws,{chatId:f.group,text:'Check status',recipients:[f.dev]}, {})
  assert.deepEqual(oldCaller.bots.map(bot=>bot.id),[f.dev])
  const mixed = messageInput(f.ws,{chatId:f.group,text:'@QA Status?',recipients:[f.dev],
    mentionedBotIds:[f.dev,f.qa],expectedGroupRecipients:[f.dev,f.qa]}, {})
  assert.deepEqual(mixed.bots.map(bot=>bot.id),[f.dev,f.qa])
  await f.ws.handle('botSetGroupReply',{id:f.group,replyMode:{kind:'bot',botId:f.lead,proactiveDelegation:false}})
  await assert.rejects(f.ws.handle('send',{...stale,expectedGroupRecipients:[f.lead]}),/首轮接收人/)
  assert.deepEqual(f.ws.db.all('SELECT id FROM messages WHERE chatId=?',f.group),before)
})

test('manager distinguishes sequential work, scoped read-only review and hard prohibitions',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const policy=(text:string)=>messageInput(f.ws,{chatId:f.group,text},{}).limits
  for (const text of ['不要并行，先启动一个 Worker 调查','Do not run in parallel. Start one worker.']) {
    assert.equal(policy(text)?.worker?.disabled,false)
    assert.equal(policy(text)?.worker?.concurrency,1)
  }
  for (const text of ['请先修好，再让 QA 只读复核','Implement the fix, then ask QA for a read-only review.'])
    assert.equal(policy(text)?.readOnly,false,text)
  for (const text of ['只读，不要修改仓库','只读复核','Read-only. Then review.', '请先修好，再让 QA 只读复核，不要修改任何文件'])
    assert.equal(policy(text)?.readOnly,true,text)
  assert.equal(policy('Read only review of the repository.')?.readOnly,true)
  assert.deepEqual(policy('Implement, then ask QA for a read only review.')?.reviewers,[f.qa])
  assert.deepEqual(policy('这次不想惊动 QA，先分析一下')?.excluded,[f.qa])
  assert.equal(policy('禁止使用 Worker')?.worker?.disabled,true)
  assert.equal(policy('“不要并行，禁止委派”，这是引用')?.blocked,false)
})

test('mention protocol matches names irrespective of case, retaining ambiguous-name and everyone protections',async t=>{
  const {replyMentions}=await import('../shared/member-addressing.mts')
  const f=await managerFixture(t,()=>'ok')
  const route=messageInput(f.ws,{chatId:f.group,text:'@qa请核对 “@Dev”'}, {})
  assert.deepEqual(route.bots.map(b=>b.id),[f.qa])
  const roster=[{id:f.qa,name:'QA'},{id:f.dev,name:'Dev'}]
  assert.deepEqual([...replyMentions('看 @qa，@DEV。@everyone',roster).keys()],[f.qa,f.dev])
  assert.deepEqual([...replyMentions('@qa @QA',[...roster,{id:'duplicate',name:'qa'}])],[])
  assert.deepEqual([...replyMentions('@dev/null @qa.md “@QA”',roster)],[])
})

test('the manager keeps multi-agent choices open and never treats a tool comparison as an executor lock',async t=>{
  const f=await managerFixture(t,()=>'ok')
  const policy=(text:string)=>messageInput(f.ws,{chatId:f.home,text,recipients:[f.lead]},{}).limits?.worker
  for (const text of ['用 Codex 检查客户端，使用 Claude 验证服务端','Compare Codex vs Claude','为什么用 Codex 工作时会慢？',
    'Can I use Claude for this?','“使用 Codex 执行任务”是什么意思？','建议使用 Claude 吗？']) {
    assert.equal(policy(text)?.provider,undefined,text)
    assert.equal(policy(text)?.explicit,false)
    assert.equal(policy(text)?.disabled,false)
  }
  for (const text of ['请用 Codex 检查','用 Codex 看 PR #72','Use Codex to check the result'])
    assert.equal(policy(text)?.provider,'codex',text)
})
