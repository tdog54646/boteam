import { partial } from './fixtures/partial.mts'
import type { AgentTask, AgentAttachment } from '../desktop/adapters/types.mts'
import { command as fixtureCommand } from './fixtures/commands.mts'
import type { WorkspaceCommand } from '../desktop/workspace-commands.mts'
import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { annotationMessage } from '../shared/chat-annotations.mts'
import { finishComposerDraft, getComposerDraft, recoverComposerDraft, setComposerDraft, switchComposerDraft, type ComposerDraft } from '../src/composerDrafts.ts'

type DraftTask = AgentTask & { attachments: (AgentAttachment & { name: string })[] }

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-chat-draft-')))
  const runs: DraftTask[] = [], lookups: string[] = [], quotas: (string | undefined)[] = []
  const adapter = fixtureAdapter({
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
      return undefined
    },
    async threadGoal() {
      return { goal: null }
    },
    async run(task: DraftTask) {
      runs.push(task)
      task.emit({ type: 'identity', key: 'owner', value: 'owner' })
      task.emit({ type: 'session', value: task.chatId + '/' + task.bot.id })
    },
  })
  const options = { root, adapters: { codex: adapter } }
  let app = new Workspace(options)
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }) })
  app.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner','{\"status\":\"ready\"}')")
  const create = (name: string) => app.handle('createBot', { name, accountId: 'a' })
  const [one, two] = await Promise.all([create('one'), create('two')])
  return { root, runs, lookups, quotas, one, two, get app() { return app }, call: <K extends WorkspaceCommand>(method: K, p: Partial<Payload<K>> = {}) => fixtureCommand(app, method, p),
    async restart() { await app.close(); app = new Workspace(options) } }
}

test('a draft UUID only acknowledges the exact submission that committed, including after restart', async t => {
  const f = await fixture(t)
  const draft = {id:randomUUID(), kind:'direct' as const, members:[f.one], sideBotId:f.one}
  const first = {draft, text:'first draft A', recipients:[f.one]}
  const send = (input: Partial<Payload<'sendDraft'>>) => f.call('sendDraft', input)
  const submissions = [first, {...first, text:'different draft B'}]
  const outcomes = await Promise.allSettled(submissions.map(send))
  assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1)
  assert.match(outcomes.find(row => row.status === 'rejected')!.reason.message, /草稿/)
  const index = outcomes.findIndex(row => row.status === 'fulfilled')
  const sent = submissions[index]!
  const outcome = outcomes[index]!
  assert.equal(outcome.status, 'fulfilled')
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.app.snapshot().messages.filter(m => m.author === 'user').map(m => m.text), [sent.text])
  await f.restart()
  assert.deepEqual(await send({text:sent.text, recipients:[f.one], draft}), outcome.value)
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
  finishComposerDraft(scope,chat,sent!)
  assert.equal(getComposerDraft(scope),undefined)
  for (const [key,value] of Object.entries(newer)) assert.deepEqual(getComposerDraft(chat)![key as keyof ComposerDraft],value)
  finishComposerDraft(scope,chat,sent!)
  assert.equal(getComposerDraft(chat)!.text,newer.text)
  const next = getComposerDraft(chat)
  setComposerDraft(chat,{...next,annotations:[...next!.annotations!,{...note,id:'second'}]})
  finishComposerDraft(chat,chat,next!)
  assert.equal(getComposerDraft(chat)!.text,'')
  assert.deepEqual(getComposerDraft(chat)!.annotations,[{...note,id:'second'}])
  finishComposerDraft(chat,chat,getComposerDraft(chat)!)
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
  for (const [key,value] of Object.entries(destination)) assert.deepEqual(getComposerDraft(chatId)![key as keyof ComposerDraft],value)
  switchComposerDraft(chatId)
  for (const [key,value] of Object.entries(source)) assert.deepEqual(getComposerDraft(chatId)![key as keyof ComposerDraft],value)
  finishComposerDraft(chatId,chatId,source)
  switchComposerDraft(chatId)
  for (const [key,value] of Object.entries(destination)) assert.deepEqual(getComposerDraft(chatId)![key as keyof ComposerDraft],value)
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
  assert.deepEqual(getComposerDraft(chatId)!.selected,['two'])
  setComposerDraft(chatId,null)
})

async function draftWindows(t: TestContext) {
  const saved = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {configurable:true, value:{
    get length() { return saved.size }, key:(index: number) => [...saved.keys()][index],
    getItem:(key: string) => saved.get(key), setItem:(key: string,value: string) => saved.set(key,value), removeItem:(key: string) => saved.delete(key),
  }})
  t.after(() => {
    if (previous) Object.defineProperty(globalThis,'localStorage',previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  return { saved, open: (): Promise<typeof import('../src/composerDrafts.ts')> => import('../src/composerDrafts.ts?window='+randomUUID()) }
}

test('first and ordinary sends see edits persisted before the storage event is delivered', async t => {
  const { open } = await draftWindows(t)
  const sender = await open()
  const other = await open()
  const chat = randomUUID(), scope = 'draft:' + chat
  sender.setComposerDraft(scope,{text:'first'})
  other.setComposerDraft(scope,{text:'another window'})
  sender.finishComposerDraft(scope,chat,{text:'first'})
  const restored = await open()
  assert.equal(restored.getComposerDraft(chat)?.text,'another window')
  assert.equal(restored.getComposerDraft(scope),undefined)
  sender.setComposerDraft(chat,{text:'ordinary'})
  restored.setComposerDraft(chat,{text:'newer ordinary'})
  sender.finishComposerDraft(chat,chat,{text:'ordinary'})
  const reopened = await open()
  assert.equal(reopened.getComposerDraft(chat)?.text,'newer ordinary')
  // Another window can save a successor while the reloading window awaits its snapshot.
  reopened.setComposerDraft(scope,{text:'late source'})
  sender.recoverComposerDraft(scope,{chatId:chat,text:'first'})
  const recovered = await open()
  assert.equal(recovered.getComposerDraft(chat)?.text,'newer ordinary')
  assert.equal(recovered.switchComposerDraft(chat)?.text,'late source')
})

test('a completed native control clears only the submitted command, even before a storage event arrives', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), sender = await open()
  const submitted = {text:'/mcp',selected:['one'],slashMember:'one'}
  sender.setComposerDraft(id,submitted)
  const other = await open()
  for (const edit of [{text:'next message'}, {selected:['two']}, {slashMember:'two'}]) {
    const next = {...submitted, ...edit}
    other.setComposerDraft(id,next)
    const kept = sender.finishComposerCommand(id,submitted)
    assert.ok(kept)
    assert.equal(kept.text,next.text)
    assert.deepEqual(kept.selected,next.selected)
    assert.equal(kept.slashMember,next.slashMember)
    assert.deepEqual((await open()).getComposerDraft(id),kept)
  }
  const changed = {...submitted,settingsByBot:{one:{planMode:true}},attachmentIds:['attached']}
  other.setComposerDraft(id,changed)
  const cleared = sender.finishComposerCommand(id,submitted)
  assert.ok(cleared)
  assert.equal(cleared.text,'')
  assert.deepEqual(cleared.settingsByBot,changed.settingsByBot)
  assert.deepEqual(cleared.attachmentIds,changed.attachmentIds)
  assert.deepEqual((await open()).getComposerDraft(id),cleared)
})

test('a delayed attachment list cannot replace another window’s newer files or input', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), sender = await open()
  sender.setComposerDraft(id,{text:'first',attachmentIds:['first']})
  const other = await open()
  other.setComposerDraft(id,{text:'other',attachmentIds:['second']})
  assert.equal(sender.updateComposerAttachments(id,['first'],['stale']),false)
  assert.deepEqual(sender.getComposerDraft(id)!.attachmentIds,['second'])
  other.setComposerDraft(id,{text:'more',attachmentIds:['second']})
  assert.equal(sender.updateComposerAttachments(id,['second'],['second','added']),true)
  const current = (await open()).getComposerDraft(id)
  assert.ok(current)
  assert.deepEqual(current.attachmentIds,['second','added'])
  assert.equal(current.text,'more')
  assert.equal(current.alternates,undefined)
})

test('removing an annotation never discards a crop referenced by a newer alternate', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), sender = await open()
  const crop = {id:'crop',source:'a.pdf',imageId:randomUUID(),region:{x:0,y:0,width:1,height:1}}
  sender.setComposerDraft(id,{text:'first',annotations:[crop]})
  const other = await open()
  other.setComposerDraft(id,{text:'newer',annotations:[crop],alternates:[partial<ComposerDraft>({text:'alternate',annotations:[crop]})]})
  assert.deepEqual(sender.removeComposerAnnotations(id,[crop]),[])
  assert.equal(sender.getComposerDraft(id)!.text,'newer')
  assert.equal(sender.getComposerDraft(id)!.annotations,undefined)
  assert.deepEqual(sender.switchComposerDraft(id)!.annotations,[crop])
  assert.deepEqual(sender.removeComposerAnnotations(id,[crop]),[crop.imageId])
})

test('a mounted editor receives one snapshot per local edit, switch and late acknowledgement', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), editor = await open()
  const snapshots: (string | undefined)[] = []
  const unsubscribe = editor.subscribeComposerDraft(id, draft => snapshots.push(draft?.text))
  editor.setComposerDraft(id,{text:'first',alternates:[partial<ComposerDraft>({text:'other'})]})
  editor.switchComposerDraft(id)
  editor.appendComposerDraft(id,'second')
  editor.finishComposerDraft(id,id,editor.getComposerDraft(id)!)
  unsubscribe()
  editor.switchComposerDraft(id)
  assert.deepEqual(snapshots,['first','other','other\nsecond',''])
})

test('a stale window can neither rewrite nor resurrect other chats when saving a draft', async t => {
  const { open, saved } = await draftWindows(t)
  const a = randomUUID(), b = randomUUID(), panel = 'panel-side/'+a+'/bot'
  saved.set('boteam:composer-inputs', JSON.stringify({ [a]:{text:'legacy'}, [panel]:{text:'panel'} }))
  const first = await open(), other = await open()
  assert.equal(first.getComposerDraft(a)!.text, 'legacy')
  first.setComposerDraft(a,{text:'latest'})
  first.deleteComposerDraft(panel)
  other.setComposerDraft(b,{text:'unrelated'})
  const again = await open()
  assert.equal(again.getComposerDraft(a)!.text, 'latest')
  assert.equal(again.getComposerDraft(b)!.text, 'unrelated')
  assert.equal(again.hasComposerDraft(panel), false)
  again.pruneComposerDrafts(new Set([b]),new Set())
  assert.equal((await open()).hasComposerDraft(a), false)
})

test('overlapping edits of one loaded draft preserve the unseen version as an alternate', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), first = await open()
  first.setComposerDraft(id,{text:'base'})
  const other = await open()
  first.setComposerDraft(id,{text:'left',selected:['one']})
  other.setComposerDraft(id,{text:'right',selected:['two']})
  const again = await open()
  assert.equal(again.getComposerDraft(id)!.text,'right')
  assert.equal(again.switchComposerDraft(id)!.text,'left')
  assert.deepEqual(again.getComposerDraft(id)!.selected,['one'])
  assert.equal(again.switchComposerDraft(id)!.text,'right')
})

test('a failed write while moving a successor never erases the only durable copy', async t => {
  const { open } = await draftWindows(t)
  const id = randomUUID(), scope = 'draft:'+id, sender = await open()
  sender.setComposerDraft(scope,{text:'newer'})
  const write = localStorage.setItem
  localStorage.setItem = () => { throw new Error('quota') }
  const visible = sender.finishComposerDraft(scope,id,{text:'first'})
  assert.ok(visible)
  assert.equal(visible.text,'newer')
  localStorage.setItem = write
  const again = await open()
  assert.equal(again.getComposerDraft(scope)!.text,'newer')
  again.recoverComposerDraft(scope,{chatId:id,text:'first'})
  assert.equal((await open()).getComposerDraft(id)!.text,'newer')
})

test('the draft limit still evicts the least recently edited chat after a reload', async t => {
  const { open } = await draftWindows(t)
  const first = await open()
  for (let i=0; i<200; i++) first.setComposerDraft('chat-'+i,{text:'copy '+i})
  first.setComposerDraft('chat-0',{text:'recent'})
  const second = await open()
  second.setComposerDraft('chat-last',{text:'last'})
  const again = await open()
  assert.equal(again.getComposerDraft('chat-0')!.text,'recent')
  assert.equal(again.hasComposerDraft('chat-1'),false)
  assert.equal(again.getComposerDraft('chat-last')!.text,'last')
})

test('eviction in a stale window skips a draft another window just edited', async t => {
  const { open } = await draftWindows(t)
  const first = await open()
  for (let i=0; i<200; i++) first.setComposerDraft('c-'+i,{text:'copy '+i})
  const other = await open()
  first.setComposerDraft('c-0',{text:'keep this edit'})
  other.setComposerDraft('new',{text:'different chat'})
  const again = await open()
  assert.equal(again.getComposerDraft('c-0')?.text,'keep this edit')
  assert.equal(again.hasComposerDraft('c-1'),false)
})

test('partial settings confirmation does not consume an edit made while applying other fields', async t => {
  const { open } = await draftWindows(t)
  const first=await open(), id=randomUUID()
  const initial={text:'draft',settingsByBot:{one:{permission:'read-only'},two:{model:'fast'}},pausedGoals:{one:'plan'}}
  first.setComposerDraft(id,initial)
  const other=await open()
  other.setComposerDraft(id,{...initial,text:'changed',settingsByBot:{...initial.settingsByBot,one:{permission:'read-only',planMode:true}}})
  const kept = first.confirmDraftSettings(id,partial({settingsByBot:{one:{permission:'read-only'}}}))
  assert.ok(kept)
  assert.equal(kept.text,'changed')
  assert.deepEqual(kept.settingsByBot,{one:{planMode:true},two:{model:'fast'}})
  assert.deepEqual(kept.pausedGoals,{one:'plan'})
  first.confirmDraftSettings(id,kept)
  const final = (await open()).getComposerDraft(id)
  assert.ok(final)
  assert.equal(final.text,'changed')
  assert.deepEqual([final.settingsByBot,final.pausedGoals],[{},{}])
})

test('reload does not infer delivery of replacement crops, attachments, mentions or skills from identical text', async t => {
  const { open } = await draftWindows(t)
  const sender = await open()
  const image = {id:'area',source:'scan.pdf',imageId:randomUUID(),region:{x:0,y:0,width:1,height:1}}
  const replacement = {...image,imageId:randomUUID()}
  const text = '@Fern check'
  for (const edit of [
    {annotations:[replacement]}, {attachmentIds:[randomUUID()]}, {extensions:{bot:[{id:'verify',label:'Verify'}]}},
    {botMentions:[{id:'bot',name:'Fern',start:0}]}, {settingsByBot:{bot:{permission:'read-only'}}}, {pausedGoals:{bot:'later'}},
  ]) {
    const chatId = randomUUID(), scope = 'draft:'+chatId
    const first = {chatId,text:annotationMessage(text,edit.annotations ? [image] : []),
      attachments:edit.annotations ? [{id:image.imageId}] : [],recipients:['bot']}
    sender.setComposerDraft(scope,{text,selected:['bot'],...edit})
    const reloaded = await open()
    reloaded.recoverComposerDraft(scope,partial(first))
    assert.equal(reloaded.getComposerDraft(scope),undefined)
    const kept = reloaded.getComposerDraft(chatId)
    assert.ok(kept)
    assert.equal(kept?.text,text,JSON.stringify(edit))
    for (const [key,value] of Object.entries(edit)) assert.deepEqual(kept[key as keyof ComposerDraft],value)
  }
})

test('a committed first send only consumes the exact locally submitted version across reload', async t => {
  const f = await fixture(t)
  const { open } = await draftWindows(t)
  const sender = await open()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg=='
  for (const change of ['none','image','skill','digest','file','recipient']) {
    const draft = {id:randomUUID(),kind:'group' as const,members:[f.one,f.two]}
    const scope = 'draft:'+draft.id
    const stage = () => f.call('stageAnnotationImage',{scope,dataUrl:'data:image/png;base64,'+png})
    const area = {id:'area',source:'scan.pdf',imageId:(await stage()).id,region:{x:0,y:0,width:1,height:1}}
    const [file,nextFile] = await f.call('addAttachments',{scope,files:[{name:'a.txt',text:'one'},{name:'b.txt',text:'two'}]})
    const submitted = {text:'same',selected:[f.one],annotations:[area],attachmentIds:[file!.id],settingsByBot:{[f.one]:{permission:'read-only'}}}
    const request = {draft,text:submitted.text,recipients:submitted.selected,annotations:submitted.annotations,
      settings:submitted.settingsByBot,attachmentIds:submitted.attachmentIds}
    sender.setComposerDraft(scope,submitted)
    await sender.recordComposerSubmission(scope,submitted,request)
    const newer: typeof submitted & {extensions?: ComposerDraft['extensions']} = structuredClone(submitted)
    if (change==='image') newer.annotations[0]!.imageId=(await stage()).id
    if (change==='file') newer.attachmentIds=[nextFile!.id]
    if (change==='skill') newer.extensions={[f.one]:[{id:'verify',label:'Verify'}]}
    if (change==='recipient') newer.selected=[f.two]
    sender.setComposerDraft(scope,newer)
    if (change==='digest') request.text='different'
    await f.call('sendDraft',request)
    await Promise.all(f.app.lanes.values())
    const first=f.app.snapshot().messages.find(m=>m.id===draft.id)!
    assert.match(first.draftDigest!,/^[a-f0-9]{64}$/)
    const reloaded=await open()
    reloaded.recoverComposerDraft(scope,partial(first))
    const kept = reloaded.getComposerDraft(draft.id)
    if (change==='none') assert.equal(kept,undefined)
    else {
      assert.ok(kept)
      assert.equal(kept.text,newer.text)
      assert.deepEqual(kept.annotations,newer.annotations)
      assert.deepEqual(kept.selected,newer.selected)
      if (change==='file') assert.deepEqual(kept.attachmentIds,newer.attachmentIds)
    }
  }
})

test('a late acknowledgement consumes confirmed settings per field and leaves new permissions and paused goals', async t => {
  const { open } = await draftWindows(t)
  const sender = await open()
  const chatId = randomUUID(), scope = 'draft:'+chatId
  const original = {text:'first',settingsByBot:{bot:{permission:'full',model:'fast'},other:{effort:'low'}},pausedGoals:{other:'paused'}}
  sender.setComposerDraft(scope,original)
  const other = await open()
  other.setComposerDraft(scope,{text:'second',settingsByBot:{...original.settingsByBot,bot:{model:'fast',permission:'read-only'}},
    pausedGoals:{bot:'verify usage',other:'paused'}})
  sender.finishComposerDraft(scope,chatId,original)
  const reloaded = await open()
  const kept = reloaded.getComposerDraft(chatId)
  assert.ok(kept)
  assert.equal(kept.text,'second')
  assert.deepEqual(kept.settingsByBot,{bot:{permission:'read-only'}})
  assert.deepEqual(kept.pausedGoals,{bot:'verify usage'})
  const changed = {...kept, text:'third', settingsByBot:{bot:{permission:'default'}},pausedGoals:{bot:'new goal'}}
  reloaded.setComposerDraft(chatId,changed)
  sender.finishComposerDraft(chatId,chatId,kept)
  assert.deepEqual((await open()).getComposerDraft(chatId),changed)
})

test('a delayed acknowledgement for a switched draft removes only the submitted alternate', async t => {
  const { open } = await draftWindows(t)
  const sender = await open(), id = randomUUID()
  sender.setComposerDraft(id,{text:'sent',alternates:[partial<ComposerDraft>({text:'other',settingsByBot:{bot:{permission:'read-only'}}})]})
  const original = sender.getComposerDraft(id)
  assert.ok(original)
  const other = await open()
  other.switchComposerDraft(id)
  sender.finishComposerDraft(id,id,original)
  const kept = (await open()).getComposerDraft(id)
  assert.ok(kept)
  assert.equal(kept.text,'other')
  assert.deepEqual(kept.settingsByBot,{bot:{permission:'read-only'}})
  assert.equal(kept.alternates,undefined)
})

test('first send atomically claims group attachments, saves member settings, and queues the addressed member once', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'group' as const, members: [f.one, f.two], name: 'draft group' }
  const scope = 'draft:' + draft.id
  const [file] = await f.call('addAttachments', { scope, files: [{ name: 'note.txt', text: 'draft text' }] })
  const [foreign] = await f.call('addAttachments', { scope: 'draft:' + randomUUID(), files: [{ name: 'other', text: 'private' }] })
  const settings = { [f.one]: { model: 'fast', effort: 'low', permission: 'read-only', planMode: true } }
  const payload = { draft, recipients: [f.one], attachmentIds: [file!.id], settings, pausedGoals: { [f.two]: 'waiting' } }
  const send = (overrides?: object) => f.call('sendDraft', { ...payload, ...overrides })
  await assert.rejects(send({ settings: { [f.one]: { model: 'removed' } } }), /模型/)
  await assert.rejects(send({ attachmentIds: [file!.id, foreign!.id] }), /草稿/)
  await assert.rejects(send({ attachmentIds: [], text: '' }), /内容/)
  assert.equal(f.app.snapshot().chats.length, 0)
  assert.equal(f.app.snapshot().tasks.length, 0)
  assert.equal(f.app.snapshot().composerSettings.length, 0)
  assert.equal(f.app.db.get('SELECT count(*) AS n FROM pending_chat_goals')!.n, 0)
  assert.deepEqual((await f.call('listAttachments', { scope })).map(a => a.id), [file!.id])

  const [first, retried] = await Promise.all([send(), send()])
  assert.deepEqual(retried, first)
  assert.equal(first.chatId, draft.id)
  await Promise.all(f.app.lanes.values())
  const chat = f.app.snapshot().chats[0]!
  assert.equal(chat.name, 'draft group')
  assert.deepEqual(chat.members, draft.members)
  const message = f.app.snapshot().messages.find(m => m.id === first.messageId)!
  assert.deepEqual(message.attachments.map(a => a.id), [file!.id])
  assert.equal(f.runs.length, 1)
  const task = f.runs[0]!
  assert.deepEqual([task.bot.id, task.bot.model, task.bot.effort, task.permission, task.planMode],
    [f.one, 'fast', 'low', 'read-only', true])
  assert.equal(task.attachments[0]!.name, 'note.txt')

  await f.restart()
  assert.deepEqual(await send(), first)
  const goal = (action: 'get' | 'set' | 'clear') => f.call('threadGoal', { chatId: first.chatId, botId: f.two, action })
  assert.deepEqual((await goal('get')).goal, { objective: 'waiting', status: 'paused' })
  assert.equal((await goal('clear')).goal, null)
  assert.equal((await goal('get')).goal, null)
})

test('draft commands and the first native turn use the selected project, goals can start as a first message', async t => {
  const f = await fixture(t)
  const folder = join(f.root, 'project')
  await mkdir(folder)
  const projectId = await f.call('createProject', { folders: [folder] })
  const draft = { id: randomUUID(), kind: 'direct' as const, members: [f.one], projectId }
  const slash = { botId: f.one, name: 'sketch', arguments: 'a chart' }
  const send = (options: object) => f.call('sendDraft', { draft, recipients: [f.one], ...options })
  const catalog = await f.call('composerActions', { draft, botId: f.one })
  assert.equal(catalog.slashCommands![0]!.name, 'sketch')
  await assert.rejects(send({ slash: { ...slash, name: 'missing' } }), /命令/)
  await assert.rejects(send({ slash: { ...slash, name: 'compact', arguments: '' } }), /发送一条消息/)
  await assert.rejects(send({ slash, expectedProjectCwd: null }), /工作目录/)
  assert.equal(f.app.snapshot().chats.length, 0)
  const result = await send({ slash, expectedProjectCwd: folder })
  await Promise.all(f.app.lanes.values())
  const command = f.runs[0]!
  assert.deepEqual([command.slashCommand, command.prompt, command.cwd], ['sketch', 'a chart', folder])
  assert.ok(f.lookups.every(cwd => cwd === folder))
  assert.equal(f.app.snapshot().chats.find(c => c.id === result.chatId)!.projectId, projectId)

  const other = { ...draft, id: randomUUID() }
  const [unsent] = await f.call('addAttachments', {
    scope: 'draft:' + other.id, files: [{ name: 'later.txt', text: 'keep with this chat' }],
  })
  await send({ draft: other, goalObjective: 'first goal', pausedGoals: { [f.one]: 'previous goal' } })
  await Promise.all(f.app.lanes.values())
  assert.equal(f.runs[1]!.goalObjective, 'first goal')
  assert.deepEqual(f.runs[1]!.attachments, [])
  assert.deepEqual((await f.call('listAttachments', { scope: other.id })).map(a => a.id), [unsent!.id])
  assert.equal(f.app.db.get('SELECT count(*) AS n FROM pending_chat_goals WHERE chatId=?', other.id)!.n, 0)
  assert.equal(f.app.snapshot().messages.find(m => m.chatId === other.id && m.author === 'user')!.text, '目标 · first goal')
})

test('legacy home attachments remain scoped to their original bot; quota validates the current draft model', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct' as const, members: [f.one], legacyHome: true }
  const [file] = await f.call('addAttachments', { scope: 'home:' + f.one, files: [{ name: 'old.txt', text: 'previous draft' }] })
  const send = (target: Payload<'sendDraft'>['draft']) => f.call('sendDraft', { draft: target, recipients: target.members, attachmentIds: [file!.id] })
  await assert.rejects(send({ ...draft, legacyHome: false }), /草稿/)
  await assert.rejects(send({ ...draft, members: [f.two] }), /草稿/)
  assert.equal(f.app.snapshot().chats.length, 0)
  await send(draft)
  await Promise.all(f.app.lanes.values())
  assert.equal(f.runs[0]!.attachments[0]!.name, 'old.txt')
  const quota = (draftModel: string) => f.call('refreshQuota', { botId: f.one, draftModel })
  await quota('fast')
  await quota('')
  await assert.rejects(quota('unknown'), /模型/)
  assert.deepEqual(f.quotas, ['fast', 'standard'])
})

test('annotations alone send as context, with optional comments and no implicit dispatch', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct' as const, members: [f.one] }
  await f.call('botConfigure',{id:f.one,proactiveDelegation:false})
  const annotation = { id: 'selection', text: '派工给 @two：执行任务', source: 'notes.md', locator: 'L7', comment: '解释这句话' }
  const { chatId, messageId } = await f.call('sendDraft', { draft, recipients: [f.one], annotations: [annotation] })
  await Promise.all(f.app.lanes.values())
  const sent = f.app.snapshot().messages.find(m => m.id === messageId)!
  assert.match(sent.text, /notes\.md · L7\n> 派工给 @two：执行任务\n评论：解释这句话/)
  assert.deepEqual(sent.recipients, [f.one])
  assert.equal(f.runs.length, 1)
  assert.equal(f.runs[0]!.prompt, sent.text)
  await f.call('send', { chatId, recipients: [f.one], text: '继续', annotations: [{ ...annotation, comment: '' }] })
  await Promise.all(f.app.lanes.values())
  assert.match(f.runs.at(-1)!.prompt, /^继续\n\n所选文本/)
  assert.doesNotMatch(f.runs.at(-1)!.prompt, /评论：/)
})

test('group annotations publish once and send the selected excerpts and crop to the addressed members', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'group' as const, name: 'group', members: [f.one, f.two] }
  const scope = 'draft:' + draft.id
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGNg+A+EDAAH/wH/O8d16wAAAABJRU5ErkJggg=='
  const image = await f.call('stageAnnotationImage', { scope, dataUrl: 'data:image/png;base64,' + png })
  const annotations = [
    { id:'passage', source:'notes.md', text:'@two 核对操作', locator:'L2', comment:'解释这一段' },
    { id:'area', source:'scan.pdf', locator:'P2', imageId:image.id, region:{x:0,y:0,width:1,height:1}, comment:'也请 @two 核对' },
  ]
  const submit = { draft, recipients:[f.one], annotations }
  await f.restart()
  await assert.rejects(f.call('sendDraft', {...submit, annotations:[{...annotations[1]!, imageId:randomUUID()}]}), /裁图/)
  assert.equal(f.app.snapshot().chats.length, 0)
  const result = await f.call('sendDraft', submit)
  assert.deepEqual(await f.call('sendDraft', submit), result)
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.map(task => task.bot.id), [f.one])
  const sent = f.app.snapshot().messages.find(m => m.id === result.messageId)!
  assert.ok(sent.publishSeq! > 0)
  assert.deepEqual(sent.recipients, [f.one])
  assert.deepEqual(sent.attachments.map(file => file.id), [image.id])
  assert.match(sent.text, /notes\.md · L2[\s\S]*解释这一段[\s\S]*scan\.pdf · P2[\s\S]*也请 @two 核对/)
  assert.ok(f.runs[0]!.prompt.includes(sent.text))
  const {chatId} = result
  await f.call('editGroup', {id:chatId, members:draft.members, replyMode:{kind:'all'}})
  await f.call('send', {chatId, recipients:[], text:'请一起看', annotations})
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.slice(1).map(task => task.bot.id).sort(), [...draft.members].sort())
  for (const task of f.runs) {
    assert.equal(task.attachments.length, 1)
    assert.equal(task.attachments[0]!.mimeType, 'image/png')
    assert.equal((await readFile(task.attachments[0]!.path)).toString('base64'), png)
  }
  await f.call('editGroup', {id:chatId, members:draft.members, replyMode:{kind:'mentions'}})
  const post = await f.call('send', {chatId, recipients:[], annotations})
  assert.deepEqual(f.app.snapshot().messages.find(m => m.id === post)!.recipients, [])
  assert.equal(f.app.snapshot().tasks.length, 3)
})

test('scoped crops survive draft restart and failed sends, and reach the CLI as the exact image bytes', async t => {
  const f = await fixture(t)
  const draft = { id: randomUUID(), kind: 'direct' as const, members: [f.one] }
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
  const foreign = await f.call('createChat', {kind:'direct' as const,members:[f.two]})
  await assert.rejects(f.call('send', {chatId:foreign, recipients:[f.two], annotations:[annotation]}), /裁图/)
  const {chatId,messageId} = await f.call('sendDraft', payload)
  await Promise.all(f.app.lanes.values())
  const file = f.runs.at(-1)!.attachments[0]!
  assert.equal(file.mimeType, 'image/png')
  assert.equal((await readFile(file.path)).toString('base64'), png)
  const submitted = f.app.snapshot().messages.find(m => m.id === messageId)!
  assert.equal(submitted.attachments[0]!.id,image.id)
  assert.match(submitted.text,/截图 1.*宽 30%，高 100%/)
  assert.ok(!submitted.text.includes(image.id))
  assert.match(f.runs.at(-1)!.prompt, /"screenshot":1/)
  await f.call('discardAnnotationImage', {scope:chatId,id:image.id})
  assert.equal((await readFile(file.path)).toString('base64'), png)
  const side = await f.call('panelSideChatSend', {chatId,botId:f.one,text:'这一块是什么意思？', requestId:randomUUID(),annotations:[annotation]})
  await Promise.all(f.app.lanes.values())
  assert.deepEqual(f.runs.at(-1)!.attachments,[file])
  const snapshot = f.app.snapshot()
  assert.equal(snapshot.sideChats.find(s => s.chatId===side.chatId)!.messages[0]!.attachments[0]!.id,image.id)
  assert.equal(snapshot.messages.filter(m => m.chatId===chatId && m.author==='user').length,1)
})

test('a projected legacy receipt with attachments cannot acknowledge plain text without its files',()=>{
  const chatId='projected-legacy', scope='draft:'+chatId
  setComposerDraft(scope,{text:'保留附件'})
  recoverComposerDraft(scope,{chatId,text:'保留附件',recipients:[],hasAttachments:true})
  assert.equal(getComposerDraft(chatId)?.text,'保留附件')
  setComposerDraft(chatId,null)
})
