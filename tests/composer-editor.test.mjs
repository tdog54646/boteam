import assert from 'node:assert/strict'
import test from 'node:test'
import { editorInput, insertMention, mentionAt, routeInput, textChange, withoutRecipient } from '../src/composer/input.ts'
import { composerShortcut } from '../src/composer/keyboard.ts'
import { draftRequest, messageInput, startDraftGoal, submitMessage } from '../src/composer/submission.ts'
import { mergeDraftSettings, settingsQueue } from '../src/composer/settings.ts'
import { getComposerDraft, setComposerDraft } from '../src/composerDrafts.ts'

const owner = {id:'owner', name:'Owner', accountId:'a'}
const fern = {id:'fern', name:'Fern', accountId:'a'}
const other = {...fern, id:'other'}
const state = {bots:[owner, fern, other], accounts:[{id:'a', provider:'codex', status:'ready'}]}
const direct = {id:'chat', kind:'direct', members:[owner.id]}
const group = {id:'chat', kind:'group', members:[fern.id, other.id]}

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
  assert.ok(getComposerDraft(scope).text.endsWith('--end--!'))
  setComposerDraft(scope,null)
})

test('editing a mention keeps the picked bot identity and clears the slash target outside a command', () => {
  const binding = {id:other.id, name:other.name, start:0}
  const input = editorInput({text:'@Fern', botMentions:[binding], slashMember:'other'})
  const update = textChange(input,'Hi @Fern',3)
  assert.deepEqual(update.botMentions,[{...binding,start:3}])
  assert.equal(update.slashMember,undefined)
  assert.deepEqual(textChange(input,'@Fern!',6).botMentions,[binding])
  assert.deepEqual(textChange(input,'@Fe',3).botMentions,[])
  assert.equal(textChange({...input,text:'/mc'},'/mcp',4).slashMember,'other')
})

test('routing uses only mentions before the brief to disambiguate a dispatch, while native tools belong to the author', () => {
  const text = '派给 @Fern：检查 @Fern 的改动'
  const input = editorInput({text, botMentions:[
    {id:'other',name:'Fern',start:text.indexOf('@')},
    {id:'fern',name:'Fern',start:text.lastIndexOf('@')},
  ],extensions:{owner:[{id:'inspect',label:'Inspect'}],fern:[{id:'other',label:'Other'}]}})
  const route = routeInput(direct,[owner],state,input)
  assert.deepEqual(route.addressed,['other','fern'])
  assert.deepEqual(route.dispatch.targetIds,['other'])
  const message = messageInput({...input,attachmentIds:['one']},route)
  assert.deepEqual(message.recipients,['owner'])
  assert.deepEqual(message.mentionedBotIds,['other'])
  assert.deepEqual(message.nativeActions,{owner:{extensionIds:['inspect'],labels:['Inspect']}})
  assert.deepEqual(message.attachmentIds,['one'])
})

test('group mentions, ambiguous names, channel self mentions and slash commands have separate routing', () => {
  const route = input => routeInput(group,[fern,other],state,editorInput(input))
  assert.equal(route({text:'@Fern'}).ambiguous,true)
  assert.deepEqual(route({text:'@全体'}).recipients,['fern','other'])
  const channel = routeInput({...group,channelBotId:'owner'},[owner],state,editorInput({text:'@Owner'}))
  assert.equal(channel.isGroup,false)
  assert.equal(channel.mentionsSelf,true)
  assert.equal(channel.unavailableMention,true)
  assert.equal(route({text:'/tmp/path'}).match,null)
  const input = editorInput({text:'/review @Fern',selected:['other'],slashMember:'fern'})
  const commandRoute = route(input)
  assert.deepEqual(commandRoute.tokens,[])
  assert.equal(commandRoute.slashTarget.id,'fern')
  const slash = {botId:'fern',name:'review',arguments:'@Fern'}
  assert.deepEqual(messageInput({...input,attachmentIds:[]},commandRoute,slash),{
    text:input.text,slash,recipients:['fern'],attachmentIds:[],
  })
})

test('the first submission sends settings and paused goals only for current participants', () => {
  const input = editorInput({text:'  Ready  ',settingsByBot:{owner:{model:'fast'},removed:{permission:'full'}},
    pausedGoals:{owner:'Later',removed:'Old'}})
  const payload = messageInput({...input,attachmentIds:[]},routeInput(direct,[owner],state,input))
  const request = draftRequest(direct,[owner],null,input,payload)
  assert.equal(request.text,'Ready')
  assert.deepEqual(request.settings,{owner:{model:'fast'}})
  assert.deepEqual(request.pausedGoals,{owner:'Later'})
  assert.equal(request.expectedProjectCwd,null)
  assert.equal(input.text,'  Ready  ')
})

test('IME, repeated Enter and Shift+Enter do not run commands or send a suggestion', () => {
  const state = {suggestion:true,slashChoices:3,canSend:true}
  const choose = event => composerShortcut({key:'Enter',...event},state)
  assert.equal(choose({isComposing:true}),undefined)
  assert.equal(choose({keyCode:229}),undefined)
  assert.equal(choose({shiftKey:true}),undefined)
  assert.equal(choose({repeat:true}),'prevent')
  assert.equal(choose({}),'acceptSuggestion')
  assert.equal(choose({key:'Escape'}),'dismissSuggestion')
  assert.equal(choose({key:'ArrowRight'}),'acceptSuggestion')
})

test('slash choices take priority, then mention completion, group recipients and ordinary sending', () => {
  const enter = options => composerShortcut({key:'Enter'},{canSend:true,...options})
  assert.equal(enter({slashChoices:3,onlyMatch:true}),'chooseSlash')
  assert.equal(enter({slashChoices:0}),'send')
  assert.equal(composerShortcut({key:'Escape'},{slashChoices:0}),'dismissSlash')
  assert.equal(enter({onlyMatch:true}),'chooseRecipient')
  assert.equal(enter({isGroup:true,onlyMatch:true}),'send')
  assert.equal(enter({isGroup:true,onlyMatch:true,canSend:false}),'chooseRecipient')
  assert.equal(enter({isGroup:true,canSend:false}),'openRecipients')
  assert.equal(enter({isGroup:true,canSend:false,recipientsOpen:true}),'prevent')
  assert.equal(enter({canSend:false}),'prevent')
})

test('a send observes all queued settings, and a rejected update does not poison the next save', async () => {
  const queue = settingsQueue()
  const first = Promise.withResolvers()
  const calls = []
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
  const original = editorInput({text:'@F，@Fern',botMentions:[{id:fern.id,name:fern.name,start:3}]})
  const query = mentionAt(original.text,2)
  assert.deepEqual(query,{start:0,end:2,term:'F'})
  const inserted = insertMention(original,other,query.start,query.end)
  assert.equal(inserted.text,'@Fern，@Fern')
  assert.equal(inserted.caret,5)
  assert.deepEqual(inserted.botMentions.map(item => [item.id,item.start]),[['fern',6],['other',0]])
  assert.equal(mentionAt('me@example.com',14),null)
  const input = editorInput({text:'@全体 任务',extensions:{other:[{id:'inspect',label:'Inspect'}]}})
  const route = routeInput(group,[fern,other],state,input)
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
  const settings = Promise.withResolvers(), result = Promise.withResolvers()
  const calls = []
  const invoke = async (name,payload) => { calls.push([name,payload]); return result.promise }
  setComposerDraft(scope,{text:'submitted',attachmentIds:['old']})
  const input = editorInput(getComposerDraft(scope))
  const route = routeInput(direct,[owner],state,input)
  const send = submitMessage({scope,invoke,expectedProjectCwd:'/workspace'},input,route,{pendingSettings:settings.promise})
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
  assert.deepEqual(remaining.attachmentIds,['new'])
  assert.equal(remaining.text,'newer')
  assert.deepEqual(getComposerDraft(scope),remaining)
})

test('failed settings and failed delivery leave input and attachments untouched', async () => {
  const scope = 'failed-chat'
  const calls = []
  const invoke = async name => { calls.push(name); throw new Error('failed delivery') }
  setComposerDraft(scope,{text:'keep',attachmentIds:['old']})
  const input = editorInput(getComposerDraft(scope))
  const route = routeInput(direct,[owner],state,input)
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
  const invoke = async (name,request) => {
    assert.equal(name,'sendDraft')
    assert.equal(request.text,'original')
    assert.match(getComposerDraft(scope).draftDigest,/^[0-9a-f]{64}$/)
    setComposerDraft(scope,{text:'next'})
    return {chatId:'created',messageId:'message'}
  }
  const target = {scope, invoke, draft:direct, members:[owner], expectedProjectCwd:null}
  const { chatId, remaining } = await submitMessage(target,input,routeInput(direct,[owner],state,input))
  assert.equal(chatId,'created')
  assert.equal(remaining.text,'next')
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft('created').text,'next')
})

test('starting a goal does not submit or consume pending text, attachments or annotations', async () => {
  const scope = 'draft:goal'
  const note = {id:'a',source:'x',text:'quote'}
  setComposerDraft(scope,{text:'unsent',annotations:[note],attachmentIds:['file'],pausedGoals:{owner:'Later'}})
  const input = editorInput(getComposerDraft(scope))
  const invoke = async (name,request) => {
    assert.equal(name,'sendDraft')
    assert.deepEqual(request,{draft:direct,expectedProjectCwd:null,settings:{},pausedGoals:{owner:'Later'},
      recipients:['owner'],goalObjective:'Start'})
    return {chatId:'goal',messageId:'message'}
  }
  const target = {scope, invoke, draft:direct, members:[owner], expectedProjectCwd:null}
  assert.equal(await startDraftGoal(target,input,'owner','Start'),'goal')
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft('goal').text,'unsent')
  assert.deepEqual(getComposerDraft('goal').attachmentIds,['file'])
  assert.deepEqual(getComposerDraft('goal').annotations,[note])
})
