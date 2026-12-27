import type { Annotation } from '../shared/renderer-models.mts'
import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { editMentions, resolveMentions } from '../src/mentions.ts'
import { conversationActors, conversationSpeakers, mentionAudience } from '../src/conversationActors.ts'
import { addComposerAnnotation, getComposerDraft, setComposerDraft, deleteComposerDraft, subscribeComposerAnnotations } from '../src/composerDrafts.ts'

const members = [
  { id: 'a', name: '小白' },
  { id: 'b', name: '小白' },
  { id: 'c', name: 'Code Review' },
  { id: 'd', name: 'Code' },
]

test('pasted group mentions use exact, longest member names and explicit duplicate-name choices', () => {
  const text = '@Code Review， @小白 帮忙检查。'
  const tokens = resolveMentions(text, members)
  assert.deepEqual(
    tokens.map((t) => t.ids),
    [['c'], []],
  )
  assert.equal(tokens[1]!.ambiguous, true)
  assert.deepEqual(
    resolveMentions(text, members, ['b']).map((t) => t.ids),
    [['c'], ['b']],
  )
  assert.deepEqual(resolveMentions('@CodeReview 不应匹配', members), [])
})

test('everyone resolves current membership, email addresses do not dispatch', () => {
  assert.deepEqual(resolveMentions('发给 @全体成员。', members)[0]!.ids, ['a', 'b', 'c', 'd'])
  assert.deepEqual(resolveMentions('＠全体 来看', members.slice(1))[0]!.ids, ['b', 'c', 'd'])
  assert.deepEqual(resolveMentions('联系 abc@Code.test', members), [])
})

test('ordinary sessions allow individual bot mentions without group-wide aliases', () => {
  const options = { allowEveryone: false }
  const text = '联系 mail@Code.test。请＠Code Review 帮忙，@全体成员。'
  assert.deepEqual(resolveMentions(text, members, [], options).map(token => token.ids), [['c']])
  const namedEveryone = [...members, { id: 'e', name: '全体' }]
  assert.deepEqual(resolveMentions('@全体', namedEveryone, [], options)[0]!.ids, ['e'])
  assert.deepEqual(resolveMentions('@Code/package @unknown', members, [], options), [])
})

test('picked names stay inline, preserve their IDs across draft restore and track textarea edits', () => {
  const text = '@小白 起草，@小白 审阅'
  const picked = [{ start: 0, name: '小白', id: 'a' }, { start: 7, name: '小白', id: 'b' }]
  const resolved = (value: string, bindings: ReturnType<typeof editMentions>) => resolveMentions(value, members, [], { allowEveryone: false, picked: bindings })
  setComposerDraft('mention-test', { text, botMentions: picked })
  try {
    assert.deepEqual(getComposerDraft('mention-test')!.botMentions, picked)
    assert.deepEqual(resolved(text, picked).map(token => token.ids), [['a'], ['b']])
    const edited = '请' + text.replace('审阅', '检查')
    const moved = editMentions(picked, text, '请' + text, 1)
    const bindings = editMentions(moved, '请' + text, edited, edited.length)
    assert.deepEqual(resolved(edited, bindings).map(token => token.ids), [['a'], ['b']])
    const replaced = text.replace('@小白', '@Code')
    assert.deepEqual(resolved(replaced, editMentions(picked, text, replaced, 5)).map(token => token.ids), [['d'], ['b']])
  } finally { deleteComposerDraft('mention-test') }
})

test('deleting either of two identical names keeps the selected ID at the other position', () => {
  const text = '@小白 @小白'
  const picked = [{ start: 0, name: '小白', id: 'a' }, { start: 4, name: '小白', id: 'b' }]
  assert.deepEqual(editMentions(picked, text, '@小白', 0), [{ ...picked[1], start: 0 }])
  assert.deepEqual(editMentions(picked, text, '@小白', 3), [picked[0]])
})

test('Bot homes, side-chat drafts and historical direct chats can mention their owner by ID', () => {
  const bots = [
    {id:'host',name:'Code',accountId:'codex'}, {id:'guest',name:'Code',accountId:'codex'},
    {id:'paused',name:'Hidden',accountId:'codex',paused:true}, {id:'gone',name:'Gone',accountId:'codex',archived:true},
    {id:'off',name:'Disabled',accountId:'claude'},
  ]
  const state = {bots, accounts:['codex','claude'].map(id => ({id, provider:id})), agentSettings:{agents:{claude:{enabled:false}}}}
  for (const chat of [
    {kind:'direct',homeBotId:'host'}, {kind:'direct',sideBotId:'host'}, {kind:'direct'},
  ] as const) {
    const {owner,candidates,groupMembers} = mentionAudience(partial({...chat,members:['host']}),partial(state))
    assert.equal(owner!.id,'host')
    assert.deepEqual(candidates.map(b => b.id),['host','guest'])
    assert.deepEqual(groupMembers,[])
    const text = '@Code 你好'
    assert.equal(resolveMentions(text,candidates,[],{allowEveryone:false})[0]!.ambiguous,true)
    for (const id of ['host','guest'])
      assert.deepEqual(resolveMentions(text,candidates,[],{allowEveryone:false,picked:[{start:0,name:'Code',id}]})[0]!.ids,[id])
  }
  const ordinary = mentionAudience(partial({kind:'agent',members:[],provider:'codex'}),partial(state))
  assert.deepEqual(ordinary.candidates.map(b => b.id),['host','guest'])
  const channel = mentionAudience(partial({kind:'group',channelBotId:'host',members:['host']}),partial(state))
  assert.deepEqual(channel.candidates.map(b => b.id),['guest'])
})

test('group mentions can select an outside Bot, while everyone only addresses available group members', () => {
  const bots = members.map(bot => ({...bot,accountId:'codex'}))
  const state = {bots,accounts:[{id:'codex',provider:'codex'}]}
  const session = {id:'chat',kind:'group' as const,members:['c','a']}
  const {candidates,groupMembers} = mentionAudience(partial(session),partial(state))
  const tokens = resolveMentions('@全体成员 和 @Code。',candidates,[],{everyoneMembers:groupMembers})
  assert.deepEqual(candidates.map(b => b.id), ['c','a','b','d'])
  assert.deepEqual(tokens.map(t=>t.ids),[['c','a'],['d']])
  const tasks = [{chatId:'chat',botId:'a'},{chatId:'chat',botId:'d'},{chatId:'elsewhere',botId:'b'}]
  assert.deepEqual(conversationSpeakers(partial(session),conversationActors(partial(session),partial(state)),partial(bots),partial(tasks)).map(b => b.id),['c','a','d'])
})

test('annotation-only drafts keep source offsets, update existing notes and drop obsolete group quote drafts', () => {
  const scope = 'annotations-test'
  const first = { id: 'one', source: 'readme.md', text: '部署', comment: '', startOffset: 4, endOffset: 6 }
  const second = { id: 'two', source: 'readme.md', text: '测试', comment: '' }
  const changes: Annotation[][] = []
  const unsubscribe = subscribeComposerAnnotations(scope, items => changes.push(items))
  try {
    const obsolete: Parameters<typeof setComposerDraft>[1] & { replyToMessageId: string } = { replyToMessageId: 'old' }
    setComposerDraft(scope, obsolete)
    assert.equal(getComposerDraft(scope), undefined)
    addComposerAnnotation(scope, first)
    addComposerAnnotation(scope, second)
    const edited = { ...first, comment: '说明步骤' }
    addComposerAnnotation(scope, edited)
    setComposerDraft(scope, { ...getComposerDraft(scope), text: '请解释' })
    assert.equal(changes.length, 3)
    assert.deepEqual(getComposerDraft(scope)!.annotations, [edited, second])
    deleteComposerDraft(scope)
    assert.deepEqual(changes.at(-1), [])
  } finally { unsubscribe(); deleteComposerDraft(scope) }
})

test('relay parsing ignores paths, duplicate names, longer names, quoted room history and nested Markdown', async () => {
  const {replyMentions} = await import('../shared/member-addressing.mts')
  const roster = [...members,{id:'qa',name:'QA'},{id:'dev',name:'Dev'},{id:'docs',name:'文档'}]
  const lines = [
    '1. ~~~~md','@QA','~~~','@Dev','~~~~','> @QA','    @QA',
    '“摘录','@QA 这不是请求”','<quoted_room_history>\n@Dev\n</quoted_room_history>',
    '``@Dev`` <https://example.org/@QA> [@QA](docs) user@Dev.com',
    '@/Users/@QA/file @~/draft/@QA @@everyone @小白 @QA.h @Dev-tools /notes/@QA @Dev/log',
    '@Code Review thanks ＠文档请补充。@Code Review',
  ]
  const text = lines.join('\n')
  assert.deepEqual([...replyMentions(text,roster)],[
    ['c',[text.indexOf('@Code Review'),text.lastIndexOf('@Code Review')]],['docs',[text.indexOf('＠文档')]],
  ])
})
