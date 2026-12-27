import type { Invoke, RunSettings } from '../src/model.ts'
import { partial } from './fixtures/partial.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { editorInput, insertMention, mentionAt, routeInput, textChange, withoutRecipient } from '../src/composer/input.ts'
import { composerShortcut } from '../src/composer/keyboard.ts'
import { draftRequest, messageInput, startDraftGoal, submitMessage } from '../src/composer/submission.ts'
import { mergeDraftSettings, settingsQueue } from '../src/composer/settings.ts'
import { getComposerDraft, setComposerDraft, type ComposerDraft } from '../src/composerDrafts.ts'

const owner = {id:'owner', name:'Owner', accountId:'a'}
const fern = {id:'fern', name:'Fern', accountId:'a'}
const other = {...fern, id:'other'}
const state = {bots:[owner, fern, other], accounts:[{id:'a', provider:'codex', status:'ready' as const}]}
const gatewayState = {...state,accounts:[{...state.accounts[0],gatewayUrl:'https://gateway.example'}]}
const direct = {id:'chat', kind:'direct' as const, members:[owner.id]}
const group = {id:'chat', kind:'group' as const, members:[fern.id, other.id]}

test('inserting a dispatch prefix or mention cannot silently truncate an existing draft', () => {
  const scope='long-input'
  const text = '@F ' + 'x'.repeat(199989) + '--end--'
  assert.equal(text.length, 199999)
  setComposerDraft(scope, {text})
  const draft = getComposerDraft(scope)
  const { caret, ...mention } = insertMention(editorInput(draft), fern, 0, 2)
  assert.equal(caret, 5)
  assert.equal(setComposerDraft(scope, {...draft, ...mention}), false)
  assert.equal(setComposerDraft(scope, {text:'Assign Fern: '+text}), false)
  assert.equal(getComposerDraft(scope), draft)
  assert.equal(setComposerDraft(scope, {text:text+'!'}), true)
  assert.ok(getComposerDraft(scope)!.text.endsWith('--end--!'))
  setComposerDraft(scope,null)
})

test('editing a mention keeps the picked bot identity and clears the slash target outside a command', () => {
  const binding = {id:other.id, name:other.name, start:0}
  const input = editorInput(partial<ComposerDraft>({text:'@Fern', botMentions:[binding], slashMember:'other'}))
  const update = textChange(input,'Hi @Fern',3)
  assert.deepEqual(update.botMentions,[{...binding,start:3}])
  assert.equal(update.slashMember,undefined)
  assert.deepEqual(textChange(input,'@Fern!',6).botMentions,[binding])
  assert.deepEqual(textChange(input,'@Fe',3).botMentions,[])
  assert.equal(textChange({...input,text:'/mc'},'/mcp',4).slashMember,'other')
})

test('routing uses only mentions before the brief to disambiguate a dispatch, while native tools belong to the author', () => {
  const text = '派给 @Fern：检查 @Fern 的改动'
  const input = editorInput(partial<ComposerDraft>({text, botMentions:[
    {id:'other',name:'Fern',start:text.indexOf('@')},
    {id:'fern',name:'Fern',start:text.lastIndexOf('@')},
  ],extensions:{owner:[{id:'inspect',label:'Inspect'}],fern:[{id:'other',label:'Other'}]}}))
  const route = routeInput(partial(direct),[owner],partial(state),input)
  assert.deepEqual(route.addressed,['other','fern'])
  assert.deepEqual(route.dispatch!.targetIds,['other'])
  const message = messageInput({...input,attachmentIds:['one']},route)
  assert.deepEqual(message.recipients,['owner'])
  assert.deepEqual(message.mentionedBotIds,['other'])
  assert.deepEqual(message.nativeActions,{owner:{extensionIds:['inspect'],labels:['Inspect']}})
  assert.deepEqual(message.attachmentIds,['one'])
})

test('group mentions, ambiguous names, channel self mentions and slash commands have separate routing', () => {
  const route = (input: Partial<ComposerDraft>) => routeInput(partial(group),[fern,other],partial(state),editorInput(partial<ComposerDraft>(input)))
  assert.equal(route({text:'@Fern'}).ambiguous,true)
  assert.deepEqual(route({text:'@全体'}).recipients,['fern','other'])
  const channel = routeInput(partial({...group,channelBotId:'owner'}),[owner],partial(state),editorInput(partial<ComposerDraft>({text:'@Owner'})))
  assert.equal(channel.isGroup,false)
  assert.equal(channel.mentionsSelf,true)
  assert.equal(channel.unavailableMention,true)
  assert.equal(route({text:'/tmp/path'}).match,null)
  const input = editorInput(partial<ComposerDraft>({text:'/review @Fern',selected:['other'],slashMember:'fern'}))
  const commandRoute = route(input)
  assert.deepEqual(commandRoute.tokens,[])
  assert.equal(commandRoute.slashTarget!.id,'fern')
  const slash = {botId:'fern',name:'review',arguments:'@Fern'}
  assert.deepEqual(messageInput({...input,attachmentIds:[]},commandRoute,slash),{
    text:input.text,slash,recipients:['fern'],attachmentIds:[],
  })
})

test('the first submission sends settings and paused goals only for current participants', () => {
  const input = editorInput(partial<ComposerDraft>({text:'  Ready  ',settingsByBot:{owner:{model:'fast'},removed:{permission:'full'}},
    pausedGoals:{owner:'Later',removed:'Old'}}))
  const payload = messageInput({...input,attachmentIds:[]},routeInput(partial(direct),[owner],partial(state),input))
  const request = draftRequest(direct,[owner],null,input,payload)
  assert.equal(request.text,'Ready')
  assert.deepEqual(request.settings,{owner:{model:'fast'}})
  assert.deepEqual(request.pausedGoals,{owner:'Later'})
  assert.equal(request.expectedProjectCwd,null)
  assert.equal(input.text,'  Ready  ')
})

test('IME, repeated Enter and Shift+Enter do not run commands or send a suggestion', () => {
  const state = {suggestion:true,slashChoices:3,canSend:true}
  const choose = (event: Partial<KeyboardEvent>) => composerShortcut(partial({key:'Enter',...event}),partial(state))
  assert.equal(choose({isComposing:true}),undefined)
  assert.equal(choose({keyCode:229}),undefined)
  assert.equal(choose({shiftKey:true}),undefined)
  assert.equal(choose({repeat:true}),'prevent')
  assert.equal(choose({}),'acceptSuggestion')
  assert.equal(choose({key:'Escape'}),'dismissSuggestion')
  assert.equal(choose({key:'ArrowRight'}),'acceptSuggestion')
})

test('slash choices take priority, then mention completion, group recipients and ordinary sending', () => {
  const enter = (options: object) => composerShortcut(partial({key:'Enter'}),partial({canSend:true,...options}))
  assert.equal(enter({slashChoices:3,onlyMatch:true}),'chooseSlash')
  assert.equal(enter({slashChoices:0}),'send')
  assert.equal(composerShortcut(partial({key:'Escape'}),partial({slashChoices:0})),'dismissSlash')
  assert.equal(enter({onlyMatch:true}),'chooseRecipient')
  assert.equal(enter({isGroup:true,onlyMatch:true}),'send')
  assert.equal(enter({isGroup:true,onlyMatch:true,canSend:false}),'chooseRecipient')
  assert.equal(enter({isGroup:true,canSend:false}),'openRecipients')
  assert.equal(enter({isGroup:true,canSend:false,recipientsOpen:true}),'prevent')
  assert.equal(enter({canSend:false}),'prevent')
})

test('a send observes all queued settings, and a rejected update does not poison the next save', async () => {
  const queue = settingsQueue()
  const first = Promise.withResolvers<RunSettings>()
  const calls: string[] = []
  const started = queue.save(async () => { calls.push('first'); return first.promise })
  const final = queue.save(async () => { calls.push('last'); return {model:'fast'} })
  const beforeSend = queue.pending
  await Promise.resolve()
  assert.deepEqual(calls,['first'])
  first.reject(new Error('unsupported model'))
  await assert.rejects(started,/unsupported model/)
  assert.equal(beforeSend,final)
  assert.deepEqual(await beforeSend,{model:'fast'})
  assert.deepEqual(calls,['first','last'])
  assert.equal(queue.pending,undefined)
})

test('inline insertion preserves the following mention and removing everyone leaves the other members selected', () => {
  const original = editorInput(partial<ComposerDraft>({text:'@F，@Fern',botMentions:[{id:fern.id,name:fern.name,start:3}]}))
  const query = mentionAt(original.text,2)
  assert.deepEqual(query,{start:0,end:2,term:'F'})
  const inserted = insertMention(original,other,query.start,query.end)
  assert.equal(inserted.text,'@Fern，@Fern')
  assert.equal(inserted.caret,5)
  assert.deepEqual(inserted.botMentions.map(item => [item.id,item.start]),[['fern',6],['other',0]])
  assert.equal(mentionAt('me@example.com',14),null)
  const input = editorInput(partial<ComposerDraft>({text:'@全体 任务',extensions:{other:[{id:'inspect',label:'Inspect'}]}}))
  const route = routeInput(partial(group),[fern,other],partial(state),input)
  assert.deepEqual(withoutRecipient(input,route,other.id),{selected:['fern'],extensions:{},text:' 任务',botMentions:[]})
})

test('plan toggles respect native permission modes and inherited defaults', () => {
  assert.deepEqual(mergeDraftSettings({}, {planMode:true}, true, 'default'),{planMode:true,permission:'plan'})
  assert.deepEqual(mergeDraftSettings({}, {planMode:false}, true, 'plan'),{planMode:false,permission:'default'})
  assert.deepEqual(mergeDraftSettings({model:'fast',planMode:true}, {permission:'read-only'}, true, 'plan'),
    {model:'fast',permission:'read-only',planMode:false})
  assert.deepEqual(mergeDraftSettings({permission:'read-only'}, {planMode:true}, false, 'default'),
    {permission:'read-only',planMode:true})
})

test('a send waits for settings and acknowledges only the text and files present at submission', async () => {
  const scope = 'chat-with-settings'
  const settings = Promise.withResolvers<void>(), result = Promise.withResolvers<string>()
  const calls: unknown[][] = []
  const invoke = async (name: string,payload: object) => { calls.push([name,payload]); return result.promise }
  setComposerDraft(scope,{text:'submitted',attachmentIds:['old']})
  const input = editorInput(getComposerDraft(scope))
  const route = routeInput(partial(direct),[owner],partial(state),input)
  const send = submitMessage({scope,invoke: invoke as Invoke,expectedProjectCwd:'/workspace'},input,route,{pendingSettings:settings.promise})
  assert.equal(calls.length,0)
  settings.resolve()
  await Promise.resolve()
  assert.deepEqual(calls,[['send',{
    chatId:scope,text:'submitted',recipients:['owner'],nativeActions:{},attachmentIds:['old'],expectedProjectCwd:'/workspace',
  }]])
  setComposerDraft(scope,{text:'newer',attachmentIds:['old','new']})
  result.resolve('message')
  const { chatId, remaining } = await send
  assert.equal(chatId,scope)
  assert.deepEqual(remaining!.attachmentIds,['new'])
  assert.equal(remaining!.text,'newer')
  assert.deepEqual(getComposerDraft(scope),remaining)
})

test('failed settings and failed delivery leave input and attachments untouched', async () => {
  const scope = 'failed-chat'
  const calls: string[] = []
  const invoke: Invoke = async (...args: unknown[]) => {
    const [name] = args
    assert.ok(typeof name === 'string')
    calls.push(name)
    throw new Error('failed delivery')
  }
  setComposerDraft(scope,{text:'keep',attachmentIds:['old']})
  const input = editorInput(getComposerDraft(scope))
  const route = routeInput(partial(direct),[owner],partial(state),input)
  await assert.rejects(submitMessage({scope,invoke},input,route,{pendingSettings:Promise.reject(new Error('settings'))}),/settings/)
  assert.deepEqual(calls,[])
  await assert.rejects(submitMessage({scope,invoke},input,route),/failed delivery/)
  assert.deepEqual(calls,['send'])
  assert.deepEqual(editorInput(getComposerDraft(scope)),input)
})

test('a first send records its exact draft before IPC and preserves a later edit under the created chat', async () => {
  const scope = 'draft:created'
  setComposerDraft(scope,{text:'original',settingsByBot:{owner:{model:'fast'}}})
  const input = editorInput(getComposerDraft(scope))
  const invoke = async (name: string,request: Record<string, unknown>) => {
    assert.equal(name,'sendDraft')
    assert.equal(request.text,'original')
    assert.match(getComposerDraft(scope)!.draftDigest!,/^[0-9a-f]{64}$/)
    setComposerDraft(scope,{text:'next'})
    return {chatId:'created',messageId:'message'}
  }
  const target = {scope, invoke: invoke as Invoke, draft:direct, members:[owner], expectedProjectCwd:null}
  const { chatId, remaining } = await submitMessage(target,input,routeInput(partial(direct),[owner],partial(state),input))
  assert.equal(chatId,'created')
  assert.equal(remaining!.text,'next')
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft('created')!.text,'next')
})

test('starting a goal does not submit or consume pending text, attachments or annotations', async () => {
  const scope = 'draft:goal'
  const note = {id:'a',source:'x',text:'quote'}
  setComposerDraft(scope,{text:'unsent',annotations:[note],attachmentIds:['file'],pausedGoals:{owner:'Later'}})
  const input = editorInput(getComposerDraft(scope))
  const invoke = async (name: string,request: Record<string, unknown>) => {
    assert.equal(name,'sendDraft')
    assert.deepEqual(request,{draft:direct,expectedProjectCwd:null,settings:{},pausedGoals:{owner:'Later'},
      recipients:['owner'],goalObjective:'Start'})
    return {chatId:'goal',messageId:'message'}
  }
  const target = {scope, invoke: invoke as Invoke, draft:direct, members:[owner], expectedProjectCwd:null}
  assert.equal(await startDraftGoal(target,input,'owner','Start'),'goal')
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft('goal')!.text,'unsent')
  assert.deepEqual(getComposerDraft('goal')!.attachmentIds,['file'])
  assert.deepEqual(getComposerDraft('goal')!.annotations,[note])
})

test('negative and quoted mentions do not address recipients in a group or ordinary agent chat', () => {
  const qa = {...other,name:'QA'}
  const snapshot = partial<typeof state>({...state,bots:[owner,fern,qa]})
  const route = (text: string) => routeInput(partial(group),[fern,qa],partial(snapshot),{...editorInput(),text})
  assert.deepEqual(route('@Fern 不要派给 @QA').recipients,['fern'])
  assert.deepEqual(route('@Fern 参考 “@QA 请检查” 和 `@Owner`').recipients,['fern'])
  const agent = {id:'agent:codex', name:'Codex',accountId:'a'}
  const directRoute = routeInput(partial({kind:'agent',id:'chat',provider:'codex'}),[agent],partial(snapshot),
    {...editorInput(),text:'不要派给 @QA'})
  assert.deepEqual(directRoute.recipients,[agent.id])
  assert.deepEqual(directRoute.mentionedBotIds,[])
})

test('legacy group dispatch with a gateway coordinator preserves its original routing', () => {
  const qa = {...other,name:'QA'}
  const room = {...group,members:['owner','fern','other'],replyMode:{kind:'bot' as const,botId:'owner',proactiveDelegation:true}}
  const route = (text:string) => routeInput(partial(room),[owner,fern,qa],partial({...gatewayState,bots:[owner,fern,qa]}),{...editorInput(),text})
  assert.deepEqual(route('@Fern 请让 @QA 审查').recipients,['fern'])
  assert.deepEqual(route('请让 @QA 审查').recipients,['owner'])
  assert.deepEqual(route('@QA 请看看').recipients,['other'])
  assert.deepEqual(route('@Fern 请让 @QA 审查').dispatch,{mode:'review',targetIds:['other']})
})

test('collaborating groups flag unknown leading addresses and support CJK glued mentions', () => {
  const qa = {...other,name:'QA'}
  const room = {...group,members:['owner','fern','other'],replyMode:{kind:'all' as const,autoRelay:true}}
  const route = (text:string) => routeInput(partial(room),[owner,fern,qa],partial({...state,bots:[owner,fern,qa]}),{...editorInput(),text})
  assert.deepEqual(route('@QA怎么看').recipients,['other'])
  assert.ok(route('@Lost 请看').unavailableMention)
  assert.ok(route('@Fern @Lost 请看').unavailableMention)
  assert.equal(route('检查 @Lost 这个名称').unavailableMention,false)
  assert.deepEqual(route('~~~\n@QA 查看\n~~~').recipients,[])
})

test('a legacy gateway staged review previews the reviewer and sends only the leading coordinator',()=>{
  const room = {...group,members:[owner.id,fern.id],replyMode:{kind:'bot' as const, botId:owner.id, proactiveDelegation:true}}
  const input = editorInput(partial<ComposerDraft>({text:'@Owner 先修复，再让 @Fern 独立复核'}))
  const route = routeInput(partial(room),[owner,fern],partial({...gatewayState,bots:[owner,fern]}),input)
  assert.equal(route.staged?.reviewer,fern.id)
  assert.deepEqual(route.dispatch?.targetIds,[fern.id])
  const payload = messageInput(input,route)
  assert.deepEqual(payload.recipients,[owner.id])
  assert.deepEqual(payload.mentionedBotIds,[owner.id,fern.id])
  const disabled = routeInput(partial({...room,replyMode:{kind:'mentions'}}),[owner,fern],partial({...gatewayState,bots:[owner,fern]}),input)
  assert.equal(disabled.staged,undefined)
  assert.deepEqual(disabled.recipients,[owner.id,fern.id])
})

test('manager preview names first recipients, respects exclusions, and keeps private mentions as references',()=>{
  const lead = {...owner,proactiveDelegation:true}
  const qa = {...other,name:'QA'}
  const bots = [lead,fern,qa]
  const room = {...group,members:bots.map(b=>b.id),replyMode:{kind:'bot' as const,botId:lead.id,proactiveDelegation:true}}
  const route = (text:string) => routeInput(partial(room),bots,partial({...state,bots}),{...editorInput(),text})
  const staged = route('@Owner @Fern 修复，完成后请 @QA 复核')
  assert.deepEqual(staged.recipients,[lead.id,fern.id])
  assert.deepEqual(staged.mentionedBotIds,[lead.id,fern.id,qa.id])
  const brief = {...editorInput(),text:'@Owner 先修复，再让 @QA 只读复核'}
  const preview = messageInput(brief,route(brief.text))
  assert.deepEqual(preview.expectedGroupRecipients,[lead.id])
  assert.deepEqual(preview.mentionedBotIds,[lead.id,qa.id])
  assert.equal(staged.dispatch,null)
  assert.equal(staged.staged,undefined)
  assert.deepEqual(route('@everyone 不要联系 @QA').recipients,[lead.id,fern.id])
  assert.deepEqual(route('不要联系 @everyone').recipients,[])
  assert.deepEqual(route('参考 “@QA” 和 `@Fern`').recipients,[lead.id])
  const indented = {...editorInput(),text:'    @QA check this'}
  assert.deepEqual(route(indented.text).recipients,[lead.id])
  assert.equal(messageInput(indented,route(indented.text)).text,indented.text)
  const privateRoute = routeInput(partial(direct),[lead],partial({...state,bots}),
    {...editorInput(),text:'派给 @QA：修复导出'})
  assert.deepEqual(privateRoute.recipients,[lead.id])
  assert.deepEqual(privateRoute.mentionedBotIds,[qa.id])
  assert.equal(privateRoute.dispatch,null)
})

test('manager submits default previews separately from deliberate picker choices',()=>{
  const dev = {...fern,name:'Dev'}
  const devops = {...other,name:'DevOps'}
  const bots = [owner,dev,devops]
  const room = {...group,members:bots.map(b=>b.id),replyMode:{kind:'all' as const,proactiveDelegation:true}}
  const payload = (text:string,selected:string[]=[])=>{
    const input = {...editorInput(),text,selected}
    return messageInput(input,routeInput(partial(room),bots,partial({...state,bots}),input))
  }
  assert.deepEqual(payload('Status?').expectedGroupRecipients,room.members)
  assert.deepEqual(payload('Status?').recipients,[])
  assert.deepEqual(payload('Status?',[dev.id]).recipients,[dev.id])
  assert.deepEqual(payload('@Owner 不要联系 @DevOps 和 @Dev。').expectedGroupRecipients,[owner.id])
  assert.deepEqual(payload('@Owner do not contact @Dev, @DevOps').expectedGroupRecipients,[owner.id])
  assert.deepEqual(payload('Do not contact @Owner, or @Dev about this incident.').expectedGroupRecipients,[devops.id])
  assert.deepEqual(payload('不要联系 @Owner，或 @Dev 讨论这件事。').expectedGroupRecipients,[devops.id])
  assert.deepEqual(payload('Do not contact @Owner, @Dev should investigate instead.').expectedGroupRecipients,[dev.id])
  assert.deepEqual(payload('不要联系 @Owner，@Dev 请负责处理。').expectedGroupRecipients,[dev.id])
  assert.deepEqual(payload('不要联系 @Owner，还有 @Dev 请负责调查。').expectedGroupRecipients,[dev.id])
  assert.deepEqual(payload('Do not contact @Owner, and @Dev should investigate instead.').expectedGroupRecipients,[dev.id])
})
