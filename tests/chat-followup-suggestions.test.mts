import type { FollowupRequest } from '../desktop/adapters/types.mts'
import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

async function setup(t: TestContext, generate: (scope: FollowupRequest) => Promise<string> = async () => '把第一步拆成三个可执行的任务') {
  const root = await mkdtemp(join(tmpdir(), 'boteam-suggestions-'))
  const calls: FollowupRequest[] = []
  const adapters = Object.fromEntries(
    ['codex', 'claude'].map((provider) => [
      provider,
      {
        followupSuggestion: async (scope: FollowupRequest) => {
          calls.push(scope)
          return generate(scope)
        },
      },
    ]),
  )
  const ws = new Workspace(partial({
    root,
    adapters,
    locate: async (provider) => ({ bin: '/' + provider, source: root }),
  }))
  t.after(async () => {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  const { db } = ws
  for (const provider of Object.keys(adapters)) {
    db.run(
      'INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      provider,
      provider,
      'native:' + provider,
      JSON.stringify({ status: 'ready', bin: '/' + provider, source: root }),
    )
    const bot = provider === 'claude' ? 'cc' : 'co'
    db.run(
      'INSERT INTO bots(id,name,accountId,cwd,model) VALUES(?,?,?,?,?)',
      bot,
      bot,
      provider,
      root,
      provider + '-model',
    )
  }
  function chat(id: string, kind: string, members: string[] = []) {
    db.run('INSERT INTO chats VALUES(?,?,?,?)', id, kind, id, new Date().toISOString())
    for (const bot of members) db.run('INSERT INTO members VALUES(?,?)', id, bot)
    if (kind === 'agent') db.run('INSERT INTO agent_sessions VALUES(?,?)', id, 'codex')
  }
  function message(chat: string, id: string, author: string, text: string, { bot = 'cc', seq = null, status = 'done' }: {bot?: string; seq?: number | null; status?: string} = {}) {
    const task = author === 'bot' ? 't-' + id : null
    db.run(
      'INSERT INTO messages(id,chatId,author,botId,name,text,recipients,createdAt,publishSeq,taskId) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id,
      chat,
      author,
      task ? bot : null,
      task ? bot : '我',
      text,
      '[]',
      'now',
      seq,
      task,
    )
    if (task)
      db.run(
        'INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,?,?,?,?,?,?)',
        task,
        chat,
        bot,
        bot === 'cc' ? 'claude' : 'codex',
        id,
        status,
        'test',
        'now',
      )
  }
  const get = (chatId: string, anchorMessageId: string) => ws.handle('chatFollowupSuggestion', { chatId, anchorMessageId })
  return { ws, db, chat, message, get, calls }
}

test('suggestions use the session agent, the private owner or the default group member independently of the speaker', async (t) => {
  const { db, chat, message, get, calls } = await setup(t)
  chat('a', 'agent')
  chat('d', 'direct', ['cc'])
  chat('g', 'group', ['co', 'cc'])
  db.run(
    "INSERT INTO bot_groups(chatId,replyMode) VALUES('g',?)",
    JSON.stringify({ kind: 'bot', botId: 'co' }),
  )
  db.run("INSERT INTO agent_composer_settings(chatId,botId,model) VALUES('a','agent:codex','ordinary-model')")
  for (const id of ['a', 'd', 'g']) {
    message(id, id + 'u', 'user', '原问题', { seq: 1 })
    message(id, id + 'r', 'bot', '第一步的说明', { seq: 2 })
    assert.deepEqual(await get(id, id + 'r'), { text: '把第一步拆成三个可执行的任务' })
  }
  for (const { instructions } of calls) {
    assert.match(instructions, /Only return NO_PREDICTION when the user explicitly said they are done/)
  }
  assert.deepEqual(
    calls.map(({ account, bot }) => [account.provider, bot.id, bot.model]),
    [
      ['codex', 'agent:codex', 'ordinary-model'],
      ['claude', 'cc', 'claude-model'],
      ['codex', 'co', 'codex-model'],
    ],
  )
})

test('a group samples in publication order, excludes unpublished material and addresses its default when mentions are required', async (t) => {
  const { db, chat, message, get, calls } = await setup(t)
  chat('g', 'group', ['co', 'cc'])
  db.run("UPDATE bots SET name='co' WHERE id='cc'")
  message('g', 'u', 'user', '给我一份清单', { seq: 1 })
  message('g', 'latest', 'bot', '最后发布的回复', { seq: 3 })
  message('g', 'older', 'bot', '较早发布的回复', { seq: 2 })
  message('g', 'private', 'bot', '禁止泄露的未发布记录')
  db.run('UPDATE tasks SET events=\'["PRIVATE_TOOL_DATA"]\'')
  assert.equal(await get('g', 'older'), null)
  assert.deepEqual(await get('g', 'latest'), { text: '@co 把第一步拆成三个可执行的任务', recipientBotId: 'co' })
  assert.match(calls[0]!.prompt, /最后发布的回复/)
  assert.doesNotMatch(calls[0]!.prompt, /禁止泄露|PRIVATE_TOOL_DATA/)
})

test('in-flight requests coalesce and a later user message invalidates a late suggestion', async (t) => {
  const deferred = Promise.withResolvers<string>(),
    started = Promise.withResolvers<void>()
  const { db, chat, message, get, calls } = await setup(t, () => {
    started.resolve()
    return deferred.promise
  })
  chat('d', 'direct', ['cc'])
  message('d', 'r', 'bot', '原回复')
  const first = get('d', 'r'),
    duplicate = get('d', 'r')
  await started.promise
  assert.equal(calls.length, 1)
  message('d', 'u', 'user', '新的提问')
  deferred.resolve('这条建议应该过期')
  assert.deepEqual(await Promise.all([first, duplicate]), [null, null])
  assert.equal(await get('d', 'r'), null)
  assert.equal(db.get('SELECT count(*) AS n FROM tasks')!.n, 1)
})

test('a configured but unavailable group default never silently changes identity', async (t) => {
  const { ws, db, chat, message, get, calls } = await setup(t)
  chat('g', 'group', ['co', 'cc'])
  message('g', 'r', 'bot', '回复', { seq: 1 })
  ws.botProfiles.editGroup({ id: 'g', replyMode: { kind: 'bot', botId: 'cc' } })
  await ws.handle('setAgentSettings', { provider: 'claude', enabled: false })
  assert.equal(await get('g', 'r'), null)
  ws.botProfiles.editGroup({ id: 'g', replyMode: { kind: 'all' } })
  assert.deepEqual(await get('g', 'r'), { text: '把第一步拆成三个可执行的任务' })
  assert.equal(calls[0]!.bot.id, 'co')
  db.run("UPDATE tasks SET status='approval' WHERE id='t-r'")
  assert.equal(await get('g', 'r'), null)
})

test('cached drafts do not expose failed or empty replies, unrelated chats or native tasks', async (t) => {
  const { db, chat, message, get, calls } = await setup(t)
  chat('d', 'direct', ['cc'])
  chat('other', 'direct', ['co'])
  message('other', 'o', 'user', 'private words from a different conversation')
  message('d', 'u', 'user', '讨论计划')
  message('d', 'f', 'bot', 'private failed execution', { status: 'failed' })
  assert.equal(await get('d', 'f'), null)
  message('d', 'e', 'bot', '   ')
  assert.equal(await get('d', 'e'), null)
  message('d', 'final', 'bot', '分三步')
  const before = db.get('SELECT count(*) AS n FROM messages')!.n
  assert.deepEqual(await get('d', 'final'), await get('d', 'final'))
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0]!.prompt, /private/)
  assert.equal(db.get('SELECT count(*) AS n FROM messages')!.n, before)
})

test('closing the workspace aborts an active prediction before closing sqlite', async (t) => {
  const started = Promise.withResolvers<void>()
  const { ws, chat, message, get } = await setup(
    t,
    ({ signal }) =>
      new Promise((resolve) => {
        signal.addEventListener('abort', () => resolve('expired'), { once: true })
        started.resolve()
      }),
  )
  chat('d', 'direct', ['cc'])
  message('d', 'r', 'bot', '答复')
  const request = get('d', 'r')
  await started.promise
  await ws.close()
  assert.equal(await request, null)
})
