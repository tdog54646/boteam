import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Workspace } from '../desktop/workspace.mjs'
import { finishComposerDraft, getComposerDraft, recoverComposerDraft, setComposerDraft, switchComposerDraft } from '../src/composerDrafts.js'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-chat-draft-')))
  const runs = [], lookups = [], quotas = []
  const adapter = {
    permissionModes: ['default', 'read-only'],
    options: async () => ({ defaultModel: 'standard', models: [
      { id: 'standard', efforts: [] }, { id: 'fast', efforts: [{ id: 'low' }] },
    ] }),
    async composerActions({ cwd }) {
      lookups.push(cwd)
      return { plan: true, goal: true, slashCommands: [
        { name: 'sketch', action: 'prompt' }, { name: 'compact', action: 'compact' },
      ] }
    },
    async quota({ model }) {
      quotas.push(model)
    },
    async threadGoal() {
      return { goal: null }
    },
    async run(task) {
      runs.push(task)
      task.emit({ type: 'identity', key: 'owner', value: 'owner' })
      task.emit({ type: 'session', value: task.chatId + '/' + task.bot.id })
    },
  }
  const options = { root, adapters: { codex: adapter } }
  let app = new Workspace(options)
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  app.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner','{\"status\":\"ready\"}')")
  const [one, two] = await Promise.all(['one', 'two'].map(name => app.handle('createBot', { name, accountId: 'a' })))
  return { root, runs, lookups, quotas, one, two, get app() { return app }, call: (method, p) => app.handle(method, p),
    async restart() { await app.close(); app = new Workspace(options) } }
}

test('a draft UUID only acknowledges the exact submission that committed, including after restart', async t => {
  const f = await fixture(t)
  const draft = {id:randomUUID(), kind:'direct', members:[f.one], sideBotId:f.one}
  const first = {draft, text:'first draft A', recipients:[f.one]}
  const send = input => f.call('sendDraft', input)
  const submissions = [first, {...first, text:'different draft B'}]
  const outcomes = await Promise.allSettled(submissions.map(send))
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1)
  assert.match(outcomes.find(row => row.status === 'rejected').reason.message, /草稿/)
  const index = outcomes.findIndex(row => row.status === 'fulfilled')
  const sent = submissions[index]
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.app.snapshot().messages.filter(m => m.author === 'user').map(m => m.text), [sent.text])
  await f.restart()
  assert.deepEqual(await send({text:sent.text, recipients:[f.one], draft}), outcomes[index].value)
  for (const change of [
    {text:'a third draft'}, {recipients:[f.two]}, {attachmentIds:[randomUUID()]},
    {settings:{[f.one]:{permission:'read-only'}}}, {goalObjective:'new goal'},
    {annotations:[{id:'quote', source:'a.md', text:'other context'}]},
  ]) await assert.rejects(send({...sent,...change}), /草稿/)
  // A legacy or edited first message has no proof of its original submission.
  for (const meta of ['{}', null, 'malformed']) {
    f.app.db.run("UPDATE messages SET inputMeta=? WHERE id=?",meta,draft.id)
    await assert.rejects(send(sent), /草稿/)
  }
  assert.equal(f.runs.length,1)
})

test('a late acknowledgement moves newer input to the saved chat without erasing it on retry', () => {
  const chat = randomUUID(), scope = 'draft:' + chat
  const note = {id:'first',source:'readme.md',text:'a',comment:'initial'}
  setComposerDraft(scope,{text:'first',annotations:[note]})
  const sent = getComposerDraft(scope)
  const newer = {text:'@Fern second',botMentions:[{id:'bot',name:'Fern',start:0}],annotations:[{...note,comment:'updated'}]}
  setComposerDraft(scope,newer)
  finishComposerDraft(scope,chat,sent)
  assert.equal(getComposerDraft(scope),undefined)
  for (const [key,value] of Object.entries(newer)) assert.deepEqual(getComposerDraft(chat)[key],value)
  finishComposerDraft(scope,chat,sent)
  assert.equal(getComposerDraft(chat).text,newer.text)
  const next = getComposerDraft(chat)
  setComposerDraft(chat,{...next,annotations:[...next.annotations,{...note,id:'second'}]})
  finishComposerDraft(chat,chat,next)
  assert.equal(getComposerDraft(chat).text,'')
  assert.deepEqual(getComposerDraft(chat).annotations,[{...note,id:'second'}])
  finishComposerDraft(chat,chat,getComposerDraft(chat))
  assert.equal(getComposerDraft(chat),undefined)
})

test('reload after commit keeps an unsent successor but not a copy of the submitted message', () => {
  const chatId = randomUUID(), scope = 'draft:' + chatId
  const first = {chatId, text:'sent'}
  setComposerDraft(scope,{text:first.text})
  recoverComposerDraft(scope,first)
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft(chatId),undefined)
  setComposerDraft(scope,{text:'still composing'})
  recoverComposerDraft(scope,first)
  assert.equal(getComposerDraft(scope),undefined)
  assert.equal(getComposerDraft(chatId)?.text,'still composing')
  setComposerDraft(chatId,null)
})

for (const path of ['late reply', 'reload']) test(path + ' keeps both unsent drafts separate when the new chat already has input', () => {
  const chatId = randomUUID(), scope = 'draft:' + chatId
  const first = {chatId, text:'sent', recipients:['one']}
  const note = {id:'shared',source:'readme.md',text:'passage'}
  const source = {text:'second',selected:['two'],annotations:[{...note,comment:'source'}]}
  const destination = {text:'third',selected:['one'],annotations:[{...note,comment:'destination'}]}
  setComposerDraft(scope,source)
  setComposerDraft(chatId,destination)
  if (path === 'reload') recoverComposerDraft(scope,first)
  else finishComposerDraft(scope,chatId,first)
  assert.equal(getComposerDraft(scope),undefined)
  for (const [key,value] of Object.entries(destination)) assert.deepEqual(getComposerDraft(chatId)[key],value)
  switchComposerDraft(chatId)
  for (const [key,value] of Object.entries(source)) assert.deepEqual(getComposerDraft(chatId)[key],value)
  finishComposerDraft(chatId,chatId,source)
  switchComposerDraft(chatId)
  for (const [key,value] of Object.entries(destination)) assert.deepEqual(getComposerDraft(chatId)[key],value)
  finishComposerDraft(chatId,chatId,destination)
  assert.equal(getComposerDraft(chatId),undefined)
})

test('reload keeps identical text addressed to a different recipient', () => {
  const chatId = randomUUID(), scope = 'draft:' + chatId
  const first = {chatId, text:'same text', recipients:['one']}
  setComposerDraft(scope,{text:first.text,selected:['one']})
  recoverComposerDraft(scope,first)
  assert.equal(getComposerDraft(chatId),undefined)
  setComposerDraft(scope,{text:first.text,selected:['two']})
  recoverComposerDraft(scope,first)
  assert.equal(getComposerDraft(chatId)?.text,first.text)
  assert.deepEqual(getComposerDraft(chatId).selected,['two'])
  setComposerDraft(chatId,null)
})

test('first and ordinary sends see edits persisted before the storage event is delivered', async t => {
  const saved = new Map()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    getItem:key => saved.get(key), setItem:(key,value) => saved.set(key,value), removeItem:key => saved.delete(key),
  }})
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'localStorage',previous)
    else delete globalThis.localStorage
  })
  const sender = await import('../src/composerDrafts.js?sender')
  const other = await import('../src/composerDrafts.js?other')
  const chat = randomUUID(), scope = 'draft:' + chat
  sender.setComposerDraft(scope,{text:'first'})
  other.setComposerDraft(scope,{text:'another window'})
  sender.finishComposerDraft(scope,chat,{text:'first'})
  const restored = await import('../src/composerDrafts.js?restored')
  assert.equal(restored.getComposerDraft(chat)?.text,'another window')
  assert.equal(restored.getComposerDraft(scope),undefined)
  sender.setComposerDraft(chat,{text:'ordinary'})
  restored.setComposerDraft(chat,{text:'newer ordinary'})
  sender.finishComposerDraft(chat,chat,{text:'ordinary'})
  const reopened = await import('../src/composerDrafts.js?reopened')
  assert.equal(reopened.getComposerDraft(chat)?.text,'newer ordinary')
  // Another window can save a successor while the reloading window awaits its snapshot.
  reopened.setComposerDraft(scope,{text:'late source'})
  sender.recoverComposerDraft(scope,{chatId:chat,text:'first'})
  const recovered = await import('../src/composerDrafts.js?recovered')
  assert.equal(recovered.getComposerDraft(chat)?.text,'newer ordinary')
  assert.equal(recovered.switchComposerDraft(chat)?.text,'late source')
})

test('first send atomically claims group attachments, saves member settings, and queues the addressed member once', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'group', members: [f.one, f.two], name: 'draft group' }
  const scope = 'draft:' + draft.id
  const [file] = await f.call('addAttachments', { scope, files: [{ name: 'note.txt', text: 'draft text' }] })
  const [foreign] = await f.call('addAttachments', { scope: 'draft:' + randomUUID(), files: [{ name: 'other', text: 'private' }] })
  const settings = { [f.one]: { model: 'fast', effort: 'low', permission: 'read-only', planMode: true } }
  const payload = { draft, recipients: [f.one], attachmentIds: [file.id], settings, pausedGoals: { [f.two]: 'waiting' } }
  const send = overrides => f.call('sendDraft', { ...payload, ...overrides })
  await assert.rejects(send({ settings: { [f.one]: { model: 'removed' } } }), /模型/)
  await assert.rejects(send({ attachmentIds: [file.id, foreign.id] }), /草稿/)
  await assert.rejects(send({ attachmentIds: [], text: '' }), /内容/)
  assert.equal(f.app.snapshot().chats.length, 0)
  assert.equal(f.app.snapshot().tasks.length, 0)
  assert.equal(f.app.snapshot().composerSettings.length, 0)
  assert.equal(f.app.db.get('SELECT count(*) AS n FROM pending_chat_goals').n, 0)
  assert.deepEqual((await f.call('listAttachments', { scope })).map(a => a.id), [file.id])

  const [first, retried] = await Promise.all([send(), send()])
  assert.deepEqual(retried, first)
  assert.equal(first.chatId, draft.id)
  await Promise.all(f.app.lanes.values())
  const chat = f.app.snapshot().chats[0]
  assert.equal(chat.name, 'draft group')
  assert.deepEqual(chat.members, draft.members)
  const message = f.app.snapshot().messages.find(m => m.id === first.messageId)
  assert.deepEqual(message.attachments.map(a => a.id), [file.id])
  assert.equal(f.runs.length, 1)
  const [task] = f.runs
  assert.deepEqual([task.bot.id, task.bot.model, task.bot.effort, task.permission, task.planMode],
    [f.one, 'fast', 'low', 'read-only', true])
  assert.equal(task.attachments[0].name, 'note.txt')

  await f.restart()
  assert.deepEqual(await send(), first)
  const goal = action => f.call('threadGoal', { chatId: first.chatId, botId: f.two, action })
  assert.deepEqual((await goal('get')).goal, { objective: 'waiting', status: 'paused' })
  assert.equal((await goal('clear')).goal, null)
  assert.equal((await goal('get')).goal, null)
})

test('draft commands and the first native turn use the selected project, goals can start as a first message', async t => {
  const f = await fixture(t)
  const folder = join(f.root, 'project')
  await mkdir(folder)
  const projectId = await f.call('createProject', { folders: [folder] })
  const draft = { id: randomUUID(), kind: 'direct', members: [f.one], projectId }
  const slash = { botId: f.one, name: 'sketch', arguments: 'a chart' }
  const send = options => f.call('sendDraft', { draft, recipients: [f.one], ...options })
  const catalog = await f.call('composerActions', { draft, botId: f.one })
  assert.equal(catalog.slashCommands[0].name, 'sketch')
  await assert.rejects(send({ slash: { ...slash, name: 'missing' } }), /命令/)
  await assert.rejects(send({ slash: { ...slash, name: 'compact', arguments: '' } }), /发送一条消息/)
  await assert.rejects(send({ slash, expectedProjectCwd: null }), /工作目录/)
  assert.equal(f.app.snapshot().chats.length, 0)
  const result = await send({ slash, expectedProjectCwd: folder })
  await Promise.all(f.app.lanes.values())
  const command = f.runs[0]
  assert.deepEqual([command.slashCommand, command.prompt, command.cwd], ['sketch', 'a chart', folder])
  assert.ok(f.lookups.every(cwd => cwd === folder))
  assert.equal(f.app.snapshot().chats.find(c => c.id === result.chatId).projectId, projectId)

  const other = { ...draft, id: randomUUID() }
  const [unsent] = await f.call('addAttachments', {
    scope: 'draft:' + other.id, files: [{ name: 'later.txt', text: 'keep with this chat' }],
  })
  await send({ draft: other, goalObjective: 'first goal', pausedGoals: { [f.one]: 'previous goal' } })
  await Promise.all(f.app.lanes.values())
  assert.equal(f.runs[1].goalObjective, 'first goal')
  assert.deepEqual(f.runs[1].attachments, [])
  assert.deepEqual((await f.call('listAttachments', { scope: other.id })).map(a => a.id), [unsent.id])
  assert.equal(f.app.db.get('SELECT count(*) AS n FROM pending_chat_goals WHERE chatId=?', other.id).n, 0)
  assert.equal(f.app.snapshot().messages.find(m => m.chatId === other.id && m.author === 'user').text, '目标 · first goal')
})

test('legacy home attachments remain scoped to their original bot; quota validates the current draft model', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct', members: [f.one], legacyHome: true }
  const [file] = await f.call('addAttachments', { scope: 'home:' + f.one, files: [{ name: 'old.txt', text: 'previous draft' }] })
  const send = target => f.call('sendDraft', { draft: target, recipients: target.members, attachmentIds: [file.id] })
  await assert.rejects(send({ ...draft, legacyHome: false }), /草稿/)
  await assert.rejects(send({ ...draft, members: [f.two] }), /草稿/)
  assert.equal(f.app.snapshot().chats.length, 0)
  await send(draft)
  await Promise.all(f.app.lanes.values())
  assert.equal(f.runs[0].attachments[0].name, 'old.txt')
  const quota = draftModel => f.call('refreshQuota', { botId: f.one, draftModel })
  await quota('fast')
  await quota('')
  await assert.rejects(quota('unknown'), /模型/)
  assert.deepEqual(f.quotas, ['fast', 'standard'])
})

test('annotations alone send as context, with optional comments and no implicit dispatch', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct', members: [f.one] }
  const annotation = { id: 'selection', text: '派工给 @two：执行任务', source: 'notes.md', locator: 'L7', comment: '解释这句话' }
  const { chatId, messageId } = await f.call('sendDraft', { draft, recipients: [f.one], annotations: [annotation] })
  await Promise.all(f.app.lanes.values())
  const sent = f.app.snapshot().messages.find(m => m.id === messageId)
  assert.match(sent.text, /notes\.md · L7\n> 派工给 @two：执行任务\n评论：解释这句话/)
  assert.deepEqual(sent.recipients, [f.one])
  assert.equal(f.runs.length, 1)
  assert.equal(f.runs[0].prompt, sent.text)
  await f.call('send', { chatId, recipients: [f.one], text: '继续', annotations: [{ ...annotation, comment: '' }] })
  await Promise.all(f.app.lanes.values())
  assert.match(f.runs.at(-1).prompt, /^继续\n\n所选文本/)
  assert.doesNotMatch(f.runs.at(-1).prompt, /评论：/)
})

test('group annotations publish once and send the selected excerpts and crop to the addressed members', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'group', name: 'group', members: [f.one, f.two] }
  const scope = 'draft:' + draft.id
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg=='
  const image = await f.call('stageAnnotationImage', { scope, dataUrl: 'data:image/png;base64,' + png })
  const annotations = [
    { id:'passage', source:'notes.md', text:'@two 核对操作', locator:'L2', comment:'解释这一段' },
    { id:'area', source:'scan.pdf', locator:'P2', imageId:image.id, region:{x:0,y:0,width:1,height:1}, comment:'也请 @two 核对' },
  ]
  const submit = { draft, recipients:[f.one], annotations }
  await f.restart()
  await assert.rejects(f.call('sendDraft', {...submit, annotations:[{...annotations[1], imageId:randomUUID()}]}), /裁图/)
  assert.equal(f.app.snapshot().chats.length, 0)
  const result = await f.call('sendDraft', submit)
  assert.deepEqual(await f.call('sendDraft', submit), result)
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.map(task => task.bot.id), [f.one])
  const sent = f.app.snapshot().messages.find(m => m.id === result.messageId)
  assert.ok(sent.publishSeq > 0)
  assert.deepEqual(sent.recipients, [f.one])
  assert.deepEqual(sent.attachments.map(file => file.id), [image.id])
  assert.match(sent.text, /notes\.md · L2[\s\S]*解释这一段[\s\S]*scan\.pdf · P2[\s\S]*也请 @two 核对/)
  assert.ok(f.runs[0].prompt.includes(sent.text))
  const {chatId} = result
  await f.call('editGroup', {id:chatId, members:draft.members, replyMode:{kind:'all'}})
  await f.call('send', {chatId, recipients:[], text:'请一起看', annotations})
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.slice(1).map(task => task.bot.id).sort(), [...draft.members].sort())
  for (const task of f.runs) {
    assert.equal(task.attachments.length, 1)
    assert.equal(task.attachments[0].mimeType, 'image/png')
    assert.equal((await readFile(task.attachments[0].path)).toString('base64'), png)
  }
  await f.call('editGroup', {id:chatId, members:draft.members, replyMode:{kind:'mentions'}})
  const post = await f.call('send', {chatId, recipients:[], annotations})
  assert.deepEqual(f.app.snapshot().messages.find(m => m.id === post).recipients, [])
  assert.equal(f.app.snapshot().tasks.length, 3)
})

test('scoped crops survive draft restart and failed sends, and reach the CLI as the exact image bytes', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct', members: [f.one] }
  const scope = 'draft:' + draft.id
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg=='
  const dataUrl = 'data:image/png;base64,' + png
  const stage = () => f.call('stageAnnotationImage', { scope, dataUrl })
  const image = await stage()
  const spare = await stage()
  await f.call('discardAnnotationImage', { scope, id: spare.id })
  await f.call('discardAnnotationImage', { scope, id: spare.id })
  assert.ok(!f.app.db.get('SELECT id FROM attachments WHERE id=?', spare.id))
  await assert.rejects(f.call('stageAnnotationImage', { scope, dataUrl: dataUrl.slice(0,-4) }))
  await f.restart()
  assert.deepEqual(await f.call('listAttachments', { scope }), [])
  const annotation = { id: 'area', imageId: image.id, region: {x:0,y:0,width:0.3,height:1}, source:'scan.pdf', locator:'P1' }
  const payload = { draft, recipients: [f.one], annotations:[annotation] }
  await assert.rejects(f.call('sendDraft', { ...payload, attachmentIds:[image.id] }))
  const foreign = await f.call('createChat', {kind:'direct',members:[f.two]})
  await assert.rejects(f.call('send', {chatId:foreign, recipients:[f.two], annotations:[annotation]}), /裁图/)
  const {chatId,messageId} = await f.call('sendDraft', payload)
  await Promise.all(f.app.lanes.values())
  const [file] = f.runs.at(-1).attachments
  assert.equal(file.mimeType, 'image/png')
  assert.equal((await readFile(file.path)).toString('base64'), png)
  const submitted = f.app.snapshot().messages.find(m => m.id === messageId)
  assert.equal(submitted.attachments[0].id,image.id)
  assert.match(submitted.text,/截图 1.*宽 30%，高 100%/)
  assert.ok(!submitted.text.includes(image.id))
  assert.match(f.runs.at(-1).prompt, /"screenshot":1/)
  await f.call('discardAnnotationImage', {scope:chatId,id:image.id})
  assert.equal((await readFile(file.path)).toString('base64'), png)
  const side = await f.call('panelSideChatSend', {chatId,botId:f.one,text:'这一块是什么意思？', requestId:randomUUID(),annotations:[annotation]})
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.at(-1).attachments,[file])
  const snapshot = f.app.snapshot()
  assert.equal(snapshot.sideChats.find(s => s.chatId===side.chatId).messages[0].attachments[0].id,image.id)
  assert.equal(snapshot.messages.filter(m => m.chatId===chatId && m.author==='user').length,1)
})
