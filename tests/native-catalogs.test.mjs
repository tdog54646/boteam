import test from 'node:test'
import assert from 'node:assert/strict'
import { NativeCatalogs } from '../desktop/native-catalogs.mts'

function fixture(adapter) {
  const lifetime = new AbortController()
  const saved = []
  const account = id => ({ id, provider:'codex', identity:id, status:'ready', model:'old' })
  const scope = ({chatId, botId}) => ({
    account:account('a'), bot:{id:botId}, chatId, cwd:'/project', signal:lifetime.signal,
  })
  const access = {
    signal:lifetime.signal, account, binding: () => account('a'), adapter: () => adapter,
    context:scope, verify:async input => scope(input),
    saveDefault:(id, model) => saved.push([id, model]),
  }
  return { catalogs:new NativeCatalogs(access), lifetime, saved, access }
}

const options = id => ({models:[{id}], defaultModel:id})
const actions = {plan:true, goal:false, autoReview:false, extensions:[], slashCommands:[]}

test('an old account read cannot publish or save a default after the same identity is rebound', async () => {
  const slow = Promise.withResolvers()
  let first = true
  const { catalogs, saved } = fixture({ options:async ({account}) => {
    if (first) { first = false; return slow.promise }
    return options('new-' + account.id)
  }})
  const stale = catalogs.botOptions('a')
  await catalogs.botOptions('b')
  catalogs.invalidate('a')
  await catalogs.botOptions('a')
  slow.resolve(options('stale'))
  await assert.rejects(stale, /账号配置已变化/)
  assert.deepEqual(saved, [['b','new-b'],['a','new-a']])
  for (const id of ['a','b'])
    assert.deepEqual(await catalogs.botOptions(id), {...options('new-' + id), cached:true})
})

test('re-entering during scope verification and refreshing an existing read share one command query', async () => {
  let nested, queries = 0
  const { catalogs, access } = fixture({composerActions:async () => { queries++; return actions }})
  const input = {chatId:'c', botId:'b', refresh:true}
  access.verify = async p => {
    if (!nested) {
      nested = true
      nested = catalogs.composerActions(p)
    }
    return access.context(p)
  }
  const first = catalogs.composerActions(input)
  const next = catalogs.composerActions(input)
  assert.deepEqual(await Promise.all([first, next, nested]), [actions, actions, actions])
  assert.equal(queries, 1)
})

test('trimming command history retains an unfinished scope while evicting inactive entries', async () => {
  let queries = 0
  const hold = Promise.withResolvers()
  const { catalogs } = fixture({composerActions:async ({chatId}) => {
    queries++
    return chatId === 'waiting' ? hold.promise : actions
  }})
  const read = chatId => catalogs.composerActions({chatId, botId:'b'})
  const first = read('waiting')
  for (let i = 0; i < 90; i++) await read(String(i))
  const shared = read('waiting')
  assert.equal(catalogs.actions.get('a').size, 64)
  assert.equal((await read('89')).cached, true)
  assert.equal(queries, 91)
  hold.resolve(actions)
  assert.deepEqual(await Promise.all([first, shared]), [actions, actions])
  await read('0')
  assert.equal(queries, 92)
  assert.equal(catalogs.actions.get('a').size, 64)
})

test('closing prevents late model and command reads from reaching storage or the adapter', async () => {
  const slow = Promise.withResolvers()
  let calls = 0
  const { catalogs, access, lifetime, saved } = fixture({
    options:() => slow.promise,
    composerActions:async () => { calls++; return actions },
  })
  const models = catalogs.botOptions('a')
  const commands = catalogs.composerActions({chatId:'c', botId:'b'})
  lifetime.abort()
  access.account = access.context = access.binding = () => assert.fail('late database access')
  slow.resolve(options('stale'))
  await assert.rejects(commands, {name:'AbortError'})
  await assert.rejects(models, /工作台已关闭/)
  await assert.rejects(catalogs.botOptions('a'), {name:'AbortError'})
  await assert.rejects(catalogs.composerActions({chatId:'c',botId:'b'}), {name:'AbortError'})
  assert.equal(calls, 0)
  assert.deepEqual(saved, [])
})
