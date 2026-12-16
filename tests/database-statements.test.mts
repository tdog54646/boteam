import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '../desktop/database.mts'
import { turnMetadata } from '../desktop/turn-sql.mts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'boteam-query-'))
  const db = new Database(root)
  t.after(() => {
    db.db.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, db, prepare: t.mock.method(db.db, 'prepare') }
}

test('stored profiles project only public account fields and preserve gateway sign-in', t => {
  const { db } = fixture(t)
  const info = {source:'local', bin:'claude', status:'ready', loginState:'gateway', name:'Studio',
    gatewayUrl:'https://gateway.test', managed:true, credentialSource:'local-only', gateway:{key:'private'}, oldToken:'private'}
  db.run("INSERT INTO accounts VALUES('a','claude','gateway:a',?,'')", JSON.stringify(info))
  const row = db.account('a')
  assert.equal(row.credentialSource, 'local-only')
  assert.equal(row.managed, true)
  const [view] = db.snapshot().accounts
  assert.equal(view!.name, 'Studio')
  assert.equal(view!.loginState, 'gateway')
  assert.equal(view!.gatewayUrl, info.gatewayUrl)
  for (const field of ['managed','credentialSource','gateway','oldToken']) assert.equal(field in view!, false, field)
  assert.equal(db.get('SELECT info FROM accounts')!.info, JSON.stringify(info))
})

test('one unreadable account does not hide other accounts or enter ready-account queries', t => {
  const { db } = fixture(t)
  db.run("INSERT INTO accounts VALUES('bad','claude','bad','{','')")
  db.run("INSERT INTO accounts VALUES('good','codex','good','{\"status\":\"ready\",\"source\":\"local\"}','')")
  const accounts = db.snapshot().accounts
  assert.equal(accounts.find(a => a.id === 'bad')!.status, 'blocked')
  assert.equal(accounts.find(a => a.id === 'good')!.status, 'ready')
  assert.deepEqual(db.all("SELECT id FROM account_details WHERE status='ready'").map(row => row.id), ['good'])
  assert.equal(db.get("SELECT info FROM accounts WHERE id='bad'")!.info, '{')
})

test('repeated reads reuse a prepared query, bind fresh arguments and read committed changes', t => {
  const { db, root, prepare } = fixture(t)
  const read = 'SELECT value FROM settings WHERE key=?'
  db.run("INSERT INTO settings VALUES('one','1'),('two','2')")
  assert.equal(db.get(read, 'one')!.value, '1')
  assert.equal(db.all(read, 'two')[0]!.value, '2')
  assert.equal(db.get(read), undefined)
  const writer = new DatabaseSync(join(root, 'workspace.sqlite3'))
  try { writer.exec("UPDATE settings SET value='new' WHERE key='one'") }
  finally { writer.close() }
  assert.equal(db.get(read, 'one')!.value, 'new')
  assert.equal(prepare.mock.calls.filter(c => c.arguments[0] === read).length, 1)
})

test('short named reads rebind every parameter without caching long, binary or computed values', t => {
  const { db, prepare } = fixture(t)
  const count = (sql: string) => prepare.mock.calls.filter(c => c.arguments[0] === sql).length
  const sql = 'SELECT $bot AS bot, $chat AS chat'
  assert.deepEqual({ ...db.get(sql, {bot:'a', chat:'x'}) }, { bot:'a', chat:'x' })
  assert.deepEqual({ ...db.all(sql, {chat:'y', bot:'b'})[0] }, { bot:'b', chat:'y' })
  assert.deepEqual({ ...db.get(sql, {bot:'c'}) }, { bot:'c', chat:null })
  assert.equal(count(sql), 1)
  let calls = 0
  const short = 'SELECT length($value) AS n'
  for (const args of [{value:'x'.repeat(513)}, {value:Buffer.from('abc')}, {get value() { calls++; return 'text' }}]) {
    const prior = count(short)
    db.get(short, args)
    db.get(short, args)
    assert.equal(count(short), prior + 2)
  }
  assert.equal(calls, 2)
})

test('schema changes and failed transactions never leave cached rows or invalid query plans', t => {
  const { db } = fixture(t)
  db.db.exec("CREATE TABLE sample(name TEXT); INSERT INTO sample VALUES('before')")
  const read = 'SELECT * FROM sample'
  assert.equal(db.get(read)!.name, 'before')
  assert.throws(() => db.transaction(() => {
    db.run("UPDATE sample SET name='during'")
    assert.equal(db.get(read)!.name, 'during')
    throw new Error('rollback')
  }), /rollback/)
  db.db.exec('ALTER TABLE sample ADD COLUMN n INTEGER DEFAULT 42')
  assert.deepEqual({ ...db.get(read) }, { name: 'before', n: 42 })
})

test('a cached metadata update respects rollbacks, failed constraints and fresh bindings', t => {
  const { db, prepare } = fixture(t)
  const update = turnMetadata.touchChat
  const stamp = (id: string) => db.required('SELECT updatedAt FROM chats WHERE id=?', id).updatedAt
  db.run("INSERT INTO chats VALUES('a','direct','Alice','old'),('b','direct','Bob','old')")
  assert.throws(() => db.transaction(() => {
    db.run(update, 'temporary', 'a')
    db.run(update, null, 'b')
  }), /NOT NULL/)
  assert.equal(stamp('a'), 'old')
  assert.equal(db.run(update, 'no id').changes, 0)
  assert.equal(db.run(update, 'new', 'b').changes, 1)
  assert.equal(stamp('a'), 'old')
  assert.equal(stamp('b'), 'new')
  const count = () => prepare.mock.calls.filter(c => c.arguments[0] === update).length
  assert.equal(count(), 1)
  db.run(update, 'x'.repeat(513), 'a')
  db.run(update, Buffer.from('abc'), 'a')
  assert.equal(count(), 3)
})

test('statement storage evicts old queries and excludes writes, large values and binary payloads', t => {
  const { db, prepare } = fixture(t)
  const count = (sql: string) => prepare.mock.calls.filter(c => c.arguments[0] === sql).length
  const first = 'SELECT 0 AS probe'
  for (let i = 0; i < 512; i++) db.get('SELECT ' + i + ' AS probe')
  db.get(first)
  assert.equal(count(first), 2)
  for (const [sql, value] of [
    ['SELECT length(?) AS binary', Buffer.from('binary')],
    ['SELECT length(?) AS text', 'x'.repeat(100_000)],
    ["UPDATE settings SET value=? WHERE key='absent' RETURNING key", 'update'],
  ] as const) {
    db.get(sql, value)
    db.get(sql, value)
    assert.equal(count(sql), 2)
  }
})
