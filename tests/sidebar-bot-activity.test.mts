import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { sidebarBotActivity } from '../src/sidebarBotActivity.ts'
import { delegationViews } from '../src/botDelegationViews.ts'

function view(tasks: { id: string; botId: string; chatId: string; status: string; }[], options={}) {
  const state = {
    chats:[{id:'source',homeBotId:'sender'}, {id:'assigned',sideBotId:'one'}, {id:'group',kind:'group' as const},
      {id:'ordinary'}, {id:'archived',sideBotId:'one',archived:true}],
    messages:[], tasks, ...options,
  }
  return sidebarBotActivity(partial(state),delegationViews(partial(state)))
}

test('sidebar follows the live worker and its own chat across dispatch transitions', () => {
  const row = {id:'d',sourceChatId:'source',childChatId:'assigned',childTaskId:'c',childBotId:'one'}
  for (const status of ['queued','approval','running','failed','interrupted','done']) {
    const tasks = [{id:'c',botId:'one',chatId:'assigned',status}]
    const activity = view(tasks,{botDelegations:[{...row,childStatus:status}]})
    const live = ['queued','approval','running'].includes(status) ? status : undefined
    assert.equal(activity.byBot.get('one'),live)
    assert.equal(activity.byChat.get('assigned'),live)
    assert.ok(!activity.byBot.has('sender'))
    assert.ok(!activity.byChat.has('source'))
    assert.equal(view(tasks,{botDelegations:[{...row,childStatus:status,stopped:true}]}).byChat.size,0)
  }
})

test('simultaneous assignments keep independent indicators, and settled work restores the latest private reply', () => {
  const groupReviews = [{chatId:'group',reviewTaskId:'review',reviewerId:'two',childStatus:'running'}]
  const tasks = [
    {id:'own',botId:'one',chatId:'assigned',status:'running'},
    {id:'waiting',botId:'one',chatId:'assigned',status:'approval'},
    {id:'review',botId:'two',chatId:'group',status:'running'},
    {id:'guest',botId:'three',chatId:'ordinary',status:'running'},
    {id:'archived',botId:'archived',chatId:'archived',status:'running'},
  ]
  const messages = [
    {author:'bot',taskId:'own',chatId:'assigned',text:'Earlier response'},
    {author:'bot',taskId:'own',chatId:'assigned',text:'Latest\nreply'},
    {author:'system',chatId:'assigned',text:'Internal receipt'},
    {author:'bot',taskId:'own',chatId:'archived',text:'Archived reply'},
    {author:'bot',taskId:'guest',chatId:'assigned',text:'Old guest-only turn'},
  ]
  const activity = view(tasks,{groupReviews,messages})
  assert.deepEqual([...activity.byBot],[['one','running'],['two','running']])
  assert.equal(activity.byChat.get('group'),'running')
  assert.equal(activity.previews.get('one'),'Latest reply')
  assert.equal(view(tasks.slice(1),{groupReviews,messages}).byBot.get('one'),'approval')
})

test('sidebar previews read only the latest private reply per bot while text streams', () => {
  const tasks = [{id:'own',botId:'one',chatId:'assigned',status:'running'}]
  const messages = ['past', 'current', '   '].map(text => ({author:'bot',taskId:'own',chatId:'assigned',text}))
  const activity = view(tasks, { messages })
  assert.equal(activity.previews.get('one'), 'current')
  const updated = messages.slice()
  Object.defineProperty(updated, 0, { get() { assert.fail('revisited earlier reply') } })
  updated[1] = { ...messages[1]!, text: 'current\n and more' }
  assert.equal(activity.readPreviews(partial(updated)).get('one'), 'current and more')
  assert.equal(activity.previews.get('one'), 'current')
})
