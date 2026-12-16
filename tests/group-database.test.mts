import type { StagedMessage } from '../desktop/rows.mts'
import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '../desktop/database.mts'
import { attachEditState } from '../desktop/message-edit.mts'
import { ownerMessageText } from '../desktop/bot-auto-memory.mts'

function directory(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'boteam-group-db-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

const messageColumns = 'id,chatId,botId,author,name,text,createdAt,recipients,taskId'
function writeTurn(db: DatabaseSync, id: string, { chat = 'group', status = 'done', settings = {}, task = true,
  question = id, reply = id + ' reply' } = {}) {
  const insert = db.prepare('INSERT INTO messages(' + messageColumns + ') VALUES(?,?,?,?,?,?,?,?,?)')
  insert.run(id, chat, null, 'user', '我', question, '', '["bot"]', null)
  insert.run(id + '-reply', chat, 'bot', 'bot', '助手', reply, '', '[]', id + '-task')
  if (task) db.prepare(`INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,runSettings)
    VALUES(?,?,'bot','account',?,?,'codex','',?)`).run(id + '-task', chat, id, status, JSON.stringify(settings))
}

function legacyDatabase(root: string) {
  const legacy = new DatabaseSync(join(root, 'workspace.sqlite3'))
  legacy.exec(`
    CREATE TABLE chats(id TEXT PRIMARY KEY,kind TEXT,name TEXT,updatedAt TEXT);
    CREATE TABLE accounts(id TEXT PRIMARY KEY,provider TEXT,identity TEXT,info TEXT,note TEXT);
    CREATE TABLE messages(id TEXT PRIMARY KEY,chatId TEXT,botId TEXT,author TEXT,name TEXT,text TEXT,
      createdAt TEXT,recipients TEXT,taskId TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,chatId TEXT,botId TEXT,accountId TEXT,messageId TEXT,status TEXT,
      tool TEXT,identity TEXT,error TEXT,events TEXT DEFAULT '[]',approval TEXT,createdAt TEXT,runSettings TEXT);
    INSERT INTO chats VALUES('group','group','项目群',''),('other','group','另一个群',''),('direct','direct','私聊','');
    INSERT INTO accounts VALUES('account','codex','test','{}','');
  `)
  return legacy
}

test('legacy tool strings are read as task events without changing the saved transcript', t => {
  const root = directory(t)
  const legacy = legacyDatabase(root)
  writeTurn(legacy, 'plain')
  const history = JSON.stringify(['执行命令 · pwd', {kind:'search', text:'line 2'}])
  legacy.prepare('UPDATE tasks SET events=?').run(history)
  legacy.close()
  const storage = new Database(root)
  t.after(() => storage.db.close())
  assert.deepEqual(storage.snapshot().tasks[0]!.events, [{text:'执行命令 · pwd'}, {kind:'search', text:'line 2'}])
  assert.equal(storage.get('SELECT events FROM tasks')!.events, history)
  storage.run("UPDATE tasks SET events='[null]'")
  assert.deepEqual(storage.snapshot().tasks[0]!.events, [])
  assert.equal(storage.get('SELECT events FROM tasks')!.events, '[null]')
})

test('missing segment identifiers keep their positions and malformed metadata falls back to the body', t => {
  const storage = new Database(directory(t))
  t.after(() => storage.db.close())
  storage.run("INSERT INTO chats VALUES('group','group','Chat','')")
  writeTurn(storage.db, 'earlier')
  const old = '[{"text":"first"},{"text":""},{"text":"last","phase":"final_answer"}]'
  storage.run("UPDATE messages SET segments=? WHERE author='bot'", old)
  const reply = () => storage.snapshot().messages.find(message => message.author === 'bot')
  assert.deepEqual(reply()!.segments, [
    {id:'seg-0', text:'first'}, {id:'seg-1', text:''}, {id:'seg-2', text:'last', phase:'final_answer'},
  ])
  assert.equal(storage.get("SELECT segments FROM messages WHERE author='bot'")!.segments, old)
  storage.run("UPDATE messages SET segments='[null]' WHERE author='bot'")
  assert.equal(reply()!.text, 'earlier reply')
  assert.equal(reply()!.segments, null)
})

test('a damaged turn cannot block the workspace or become editable', t => {
  const storage = new Database(directory(t))
  t.after(() => storage.db.close())
  storage.run("INSERT INTO chats VALUES('group','group','Chat','')")
  writeTurn(storage.db, 'first')
  writeTurn(storage.db, 'second', {settings:{permission:'ask'}})
  storage.run("UPDATE tasks SET runSettings='{',turnStats='bad',approval='[42]' WHERE messageId='first'")
  storage.run("UPDATE messages SET recipients='[1]' WHERE id='first'")
  storage.run("INSERT INTO accounts VALUES('acct','codex','test','{}','')")
  storage.run("INSERT INTO quota_usage VALUES('acct','','[null]','')")
  const state = storage.snapshot()
  attachEditState(state)
  assert.equal(state.messages.find(m => m.id === 'first')!.editable, false)
  assert.deepEqual(state.messages.find(m => m.id === 'first')!.recipients, [])
  assert.deepEqual(state.messages.find(m => m.id === 'second')!.recipients, ['bot'])
  assert.equal(state.tasks[0]!.runSettings, null)
  assert.equal(state.tasks[0]!.approval, null)
  assert.deepEqual(state.tasks[0]!.turnStats, {})
  assert.deepEqual(state.tasks[1]!.runSettings, {permission:'ask'})
  assert.deepEqual(state.quotas, [])
  assert.equal(storage.get("SELECT runSettings FROM tasks WHERE messageId='first'")!.runSettings, '{')
})

test('legacy groups skip damaged recipient lists and still open the other messages', t => {
  const root = directory(t)
  const legacy = legacyDatabase(root)
  for (const [id, data] of [['broken','{'],['wrong','[false]'],['valid','["bot"]']] as const) {
    writeTurn(legacy, id)
    legacy.prepare('UPDATE messages SET recipients=? WHERE id=?').run(data, id)
  }
  legacy.close()
  const storage = new Database(root)
  t.after(() => storage.db.close())
  const state = storage.snapshot()
  assert.deepEqual(state.messages.filter(m => m.author === 'user' && m.publishSeq).map(m => m.id), ['valid'])
  assert.equal(storage.get("SELECT recipients FROM messages WHERE id='broken'")!.recipients, '{')
})

test('message editing and memory reject unreadable annotation boundaries together', () => {
  for (const data of ['[]', '{"annotationLength":-1}', '{"annotationLength":999}', '{"annotationLength":"1"}', '{"imageIds":"bad"}']) {
    const row = partial<StagedMessage>({id:'one',author:'user',text:'owner quote',inputMeta:data})
    assert.equal(ownerMessageText(row), '')
    attachEditState({messages:[row],tasks:[]})
    assert.equal(row.editable, false)
    assert.equal(row.annotationSuffix, undefined)
  }
  const row = partial<StagedMessage>({id:'one',author:'user',text:'owner quote',inputMeta:'{"annotationLength":6}'})
  assert.equal(ownerMessageText(row), 'owner')
  attachEditState({messages:[row],tasks:[]})
  assert.equal(row.annotationSuffix, ' quote')
})

test('legacy groups publish only classified public text once, in the original display order', t => {
  const root = directory(t)
  const legacy = legacyDatabase(root)
  writeTurn(legacy, 'direct', { chat: 'direct' })
  writeTurn(legacy, 'first')
  writeTurn(legacy, 'other', { chat: 'other' })
  writeTurn(legacy, 'review', { settings: { slashCommand: 'review' }, question: '/review 私有审查参数' })
  writeTurn(legacy, 'compact', { settings: { slashCommand: 'compact' } })
  writeTurn(legacy, 'goal', { settings: { goalObjective: '单独目标' } })
  writeTurn(legacy, 'failed', { status: 'failed' })
  writeTurn(legacy, 'running', { status: 'running' })
  writeTurn(legacy, 'unknown', { task: false })
  writeTurn(legacy, 'attachment', { question: '', reply: '公开的附件结论' })
  writeTurn(legacy, 'empty', { reply: ' \n\t' })
  writeTurn(legacy, 'missing-command-settings', { question: '/compact' })
  writeTurn(legacy, 'missing-goal-settings', { question: '目标 · 个人目标参数' })
  // Metadata from the ordinary composer distinguishes literal slash text from a selected command.
  writeTurn(legacy, 'literal', { question: '/api/v1 这个接口应该怎么命名？', settings: { permission: 'default' } })
  legacy.close()

  let db = new Database(root)
  const published = () => db.snapshot().messages.filter(m => m.publishSeq != null)
    .map(m => [m.id, m.publishSeq])
  const expected = [
    ['first', 1], ['first-reply', 2], ['other', 1], ['other-reply', 2],
    ['failed', 3], ['running', 4], ['attachment-reply', 5], ['empty', 6], ['literal', 7], ['literal-reply', 8],
  ]
  try {
    assert.deepEqual(published(), expected)
    assert.equal(db.snapshot().tasks.find(t => t.id === 'running-task')!.status, 'interrupted')
    assert.ok(db.snapshot().messages.every(m => m.replyToMessageId === null && m.nativeThreadId === null))
    assert.ok(db.snapshot().tasks.every(t => t.groupCutoff === null))
    // A task with unpublished content created after upgrading is never retrospectively published on restart.
    writeTurn(db.db, 'after-upgrade')
    db.db.close()
    db = new Database(root)
    assert.deepEqual(published(), expected)
    assert.deepEqual(db.all('SELECT * FROM group_delivery'), [])
  } finally {
    db.db.close()
  }
})

test('archives older than runSettings retain ordinary text and keep ambiguous native commands private', t => {
  const root = directory(t)
  const legacy = legacyDatabase(root)
  writeTurn(legacy, 'ordinary', { question: '/api/v1 的响应是什么？' })
  writeTurn(legacy, 'unknown-control', { question: '/review /private/notes' })
  writeTurn(legacy, 'unknown-goal', { question: '目标 · 个人目标' })
  legacy.exec('ALTER TABLE tasks DROP COLUMN runSettings')
  legacy.close()

  const db = new Database(root)
  try {
    assert.deepEqual(db.snapshot().messages.filter(m => m.publishSeq !== null).map(m => m.id),
      ['ordinary', 'ordinary-reply'])
  } finally {
    db.db.close()
  }
})

test('publication is idempotent and a transaction rollback preserves the group boundary', t => {
  const db = new Database(directory(t))
  try {
    db.db.exec("INSERT INTO chats VALUES('group','group','群',''),('other','group','另一个群','')")
    writeTurn(db.db, 'first')
    writeTurn(db.db, 'second')
    assert.equal(db.groupBoundary('group'), 0)
    assert.equal(db.transaction(() => db.publishGroupMessage('group', 'first')), 1)
    assert.equal(db.transaction(() => db.publishGroupMessage('group', 'first')), 1)
    assert.throws(() => db.transaction(() => {
      assert.equal(db.publishGroupMessage('group', 'second'), 2)
      throw new Error('rollback')
    }), /rollback/)
    assert.equal(db.groupBoundary('group'), 1)
    assert.throws(() => db.transaction(() => db.publishGroupMessage('other', 'first')))
    assert.equal(db.groupBoundary('other'), 0)
    assert.equal(db.transaction(() => db.publishGroupMessage('group', 'second')), 2)
  } finally {
    db.db.close()
  }
})

test('partially upgraded messages recover missing columns without making unpublished history public', t => {
  const root = directory(t)
  const old = legacyDatabase(root)
  writeTurn(old, 'already')
  writeTurn(old, 'private')
  old.exec("ALTER TABLE messages ADD COLUMN publishSeq INTEGER; UPDATE messages SET publishSeq=8 WHERE id='already'")
  old.close()
  const db = new Database(root)
  try {
    const { messages } = db.snapshot()
    assert.deepEqual(messages.map(m => m.publishSeq), [8, null, null, null])
    assert.ok(messages.every(m => m.replyToMessageId === null && m.nativeThreadId === null))
    assert.equal(db.publishGroupMessage('group', 'private'), 9)
  } finally { db.db.close() }
})

test('account projections use one ordered read and keep credential details out of the renderer', t => {
  const db = new Database(directory(t))
  try {
    for (const id of ['z', 'a', 'f']) {
      const info = JSON.stringify({ id: 'wrong', provider: 'wrong', credentialSource: 'private', managed: true, email: id })
      db.run("INSERT INTO accounts VALUES(?,'codex',?,?,?)", id, id, info, '')
    }
    const lookup = t.mock.method(db, 'account')
    const { accounts } = db.snapshot()
    assert.equal(lookup.mock.callCount(), 0)
    assert.deepEqual(accounts.map(a => a.id), ['a', 'f', 'z'])
    for (const account of accounts) {
      assert.equal(account.email, account.id)
      assert.equal(account.provider, 'codex')
      assert.ok(!('credentialSource' in account || 'managed' in account))
    }
    assert.deepEqual(db.accounts(), accounts.map(a => db.account(a.id)))
    assert.ok(db.accounts().every(a => a.managed && a.credentialSource === 'private'))
  } finally { db.db.close() }
})

test('plain and recovered transcripts retain SQLite timeline order, including missing and cross-chat anchors', t => {
  const db = new Database(directory(t))
  try {
    db.db.exec("INSERT INTO chats VALUES('group','group','群',''),('other','group','另一个群','')")
    writeTurn(db.db, 'first')
    writeTurn(db.db, 'second')
    writeTurn(db.db, 'third', {chat: 'other'})
    const expected = () => db.all('SELECT id FROM message_timeline ORDER BY position,atPosition,arrival').map(m => m.id)
    const actual = () => db.snapshot().messages.map(m => m.id)
    assert.deepEqual(actual(), expected())
    db.run("UPDATE messages SET terminalBefore='first' WHERE id IN ('second','second-reply','third')")
    db.run("UPDATE messages SET terminalBefore='deleted' WHERE id='third-reply'")
    assert.deepEqual(actual(), ['second', 'second-reply', 'first', 'first-reply', 'third', 'third-reply'])
    assert.deepEqual(actual(), expected())
    db.run('UPDATE messages SET terminalBefore=NULL')
    assert.deepEqual(actual(), expected())
  } finally { db.db.close() }
})
