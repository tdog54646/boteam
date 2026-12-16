import { partial } from './fixtures/partial.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { BotItems } from '../desktop/bot-items.mts'

function fixture(t: TestContext, legacy = false) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE bots(id TEXT PRIMARY KEY);
    CREATE TABLE chats(id TEXT PRIMARY KEY);
    CREATE TABLE messages(id TEXT PRIMARY KEY,chatId TEXT);
    CREATE TABLE attachments(id TEXT PRIMARY KEY,scope TEXT,messageId TEXT);
    CREATE TABLE message_attachments(messageId TEXT,attachmentId TEXT);
    INSERT INTO bots VALUES ('cc'),('codex'); INSERT INTO chats VALUES ('main'),('other');`)
  if (legacy) sql.exec(`CREATE TABLE bot_items(id TEXT PRIMARY KEY,botId TEXT,taskId TEXT,chatId TEXT,title TEXT,
    detail TEXT,status TEXT,updatedAt INTEGER,UNIQUE(botId,taskId));
    INSERT INTO bot_items VALUES ('old','cc','t','main','备忘','详情','done',100);`)
  const db = {db:sql,get:(s: string,...args: import('node:sqlite').SQLInputValue[])=>sql.prepare(s).get(...args),all:(s: string,...args: import('node:sqlite').SQLInputValue[])=>sql.prepare(s).all(...args),
    run:(s: string,...args: import('node:sqlite').SQLInputValue[])=>sql.prepare(s).run(...args)} as unknown as ConstructorParameters<typeof BotItems>[0]
  return {sql,db,items:new BotItems(db)}
}

test('migrates previous patrol items once and supports independent todo items in the same turn',t=>{
  const {db,items} = fixture(t,true)
  const before = items.get('cc','old')
  assert.deepEqual([before.number,before.status,before.description,before.activity.length],[1,'done','详情',1])
  assert.deepEqual(new BotItems(db).get('cc','#1'),before)
  const input = {botId:'cc',chatId:'main',taskId:'t',title:'Next',requestKey:'call-1',doneMeans:'通过测试'}
  const first = items.create(input)
  assert.equal(first.number,2)
  assert.equal(items.create(input).id,first.id)
  const another = items.create({...input,requestKey:'call-2'})
  assert.equal(another.number,3)
  assert.equal(items.create({...input,botId:'codex',chatId:'other'}).number,4)
  assert.throws(()=>items.get('codex',first.id))
  assert.equal(items.list('cc','other').length,0)
})

test('revisions, status changes, snoozes, comments and retries are atomic and preserve history', t=>{
  const {db,sql,items} = fixture(t)
  const item = items.create({botId:'cc',chatId:'main',taskId:'t',title:'Draft'})
  const scope = {botId:'cc',itemId:item.id}
  const edit = { ...scope,title:'Publish',doneMeans:'Run checks',version:item.version,requestKey:'update' }
  const changed = items.update(edit)
  assert.deepEqual(changed.activity.at(-1)!.changes.map(c=>c.field),['title','doneMeans'])
  assert.equal(changed.activity[0]!.title,'Draft')
  assert.deepEqual(items.update(edit),changed)
  assert.throws(()=>items.update({...scope,title:'Stale',version:item.version}),/更新|变更/)
  const future = Date.now() + 60*60*1000
  assert.equal(items.update({...scope,snoozedUntil:future,actor:'user'}).snoozedUntil,future)
  const closed = items.update({...scope,status:'done'})
  assert.equal(closed.snoozedUntil,null)
  assert.equal(closed.activity.at(-1)!.kind,'status')
  assert.equal(closed.activity.at(-1)!.status,'done')
  assert.throws(()=>items.update({...scope,title:'Oops'}))
  sql.exec("INSERT INTO attachments VALUES ('a','main','m'),('b','other','n'); INSERT INTO messages VALUES ('m','main'),('n','other'); INSERT INTO message_attachments VALUES ('m','a'),('n','b')")
  const note = {...scope,text:'Review',actor:'user' as const,requestKey:'user-msg',attachmentIds:['a'],messageId:'m'}
  const saved = items.comment(partial(note))
  assert.deepEqual(saved.activity.at(-1)!.attachmentIds,['a'])
  assert.equal(saved.activity.at(-1)!.messageId,'m')
  assert.equal(items.comment(partial(note)).version,saved.version)
  assert.deepEqual(items.replay('cc','user-msg'),saved)
  assert.throws(()=>items.comment(partial({...note,attachmentIds:['b'],requestKey:'invalid'})))
  sql.exec("INSERT INTO attachments VALUES ('draft','main',NULL)")
  assert.throws(()=>items.comment(partial({...note,attachmentIds:['draft'],requestKey:'draft'})))
  assert.equal(items.get('cc',item.id).version,saved.version)
  db.db.exec('BEGIN')
  items.comment({...scope,text:'Transaction rollback'})
  db.db.exec('ROLLBACK')
  assert.equal(items.get('cc',item.id).version,saved.version)
})

test('the owner can resume a snoozed Needs you item by replying in its source chat',t=>{
  const {items} = fixture(t)
  const item = items.create({botId:'cc',chatId:'main',title:'Review',status:'needs_you'})
  const scope = {botId:'cc',itemId:item.id}
  items.update({...scope,snoozedUntil:Date.now()+3600000,actor:'user'})
  const resumed = items.comment({...scope,text:'Please continue',actor:'user'})
  assert.equal(resumed.status,'working')
  assert.equal(resumed.snoozedUntil,null)
  assert.deepEqual(resumed.activity.slice(-3).map(event=>event.kind),['comment','unsnoozed','status'])
  assert.equal(resumed.activity.at(-1)!.actor,'user')
})

test('waiting reasons and owner decisions survive reloads and clear when work resumes', t=>{
  const {items,db} = fixture(t)
  const record = items.create({botId:'codex',chatId:'main',title:'Publish',status:'working'})
  const scope = {botId:'codex',itemId:record.id}
  assert.throws(()=>items.update({...scope,status:'waiting'}),/等待原因/)
  const waiting = items.update({...scope,status:'waiting',waitNote:'Tomorrow’s CI'})
  assert.equal(waiting.activity.at(-1)!.text,'Tomorrow’s CI')
  const revised = items.update({...scope,status:'waiting',waitNote:'CI retries at noon'})
  assert.equal(new BotItems(db).get('codex',record.id).waitNote,revised.waitNote)
  const decision = items.update({...scope,status:'needs_you',ask:'Publish now?',options:['Yes','No']})
  assert.equal(decision.waitNote,'')
  assert.deepEqual(decision.options,['Yes','No'])
  assert.throws(()=>items.update({...scope,status:'waiting',waitNote:'later'}),/主人/)
  const resumed = items.comment({...scope,actor:'user',text:'Yes'})
  assert.equal(resumed.status,'working')
  assert.equal(resumed.ask,'')
  assert.deepEqual(resumed.options,[])
  assert.throws(()=>items.update({...scope,status:'canceled'}),/取消原因/)
  const done = items.update({...scope,status:'done',note:'Released'})
  assert.equal(done.activity.at(-1)!.actor,'bot')
  assert.equal(done.activity.at(-1)!.text,'Released')
  items.update({...scope,status:'planned',actor:'user'})
  items.update({...scope,status:'canceled',actor:'user'})
  assert.throws(()=>items.update({...scope,status:'working'}),/主人已取消/)
  assert.equal(items.update({...scope,status:'planned',actor:'user'}).status,'planned')
})

test('task and PR links bind to real work in the owning chat and list its current state',t=>{
  const {sql,items} = fixture(t)
  sql.exec(`ALTER TABLE chats ADD COLUMN name TEXT;
    CREATE TABLE tasks(id TEXT PRIMARY KEY,botId TEXT,chatId TEXT,status TEXT);
    CREATE TABLE bot_delegations(id TEXT PRIMARY KEY,parentTaskId TEXT);
    CREATE TABLE bot_delegation_children(childTaskId TEXT,delegationId TEXT);
    INSERT INTO tasks VALUES('sender','codex','main','done'),('worker','cc','other','running');
    INSERT INTO bot_delegations VALUES('dispatch-a','sender');
    INSERT INTO bot_delegation_children VALUES('worker','dispatch-a');
    UPDATE chats SET name='Worker chat' WHERE id='other';`)
  const make = (botId: string,chatId: string,taskId: string) => items.create({botId,chatId,taskId,title:'Audit'})
  const parent = make('codex','main','sender'), child = make('cc','other','worker')
  assert.equal(child.links[0]!.ref,'worker')
  const link = {botId:'codex',itemId:parent.id,refs:['dispatch:dispatch-a','https://github.com/Example/Repo/pull/14']}
  const linked = items.link(link)
  assert.deepEqual(linked.links.map(l=>l.kind),['dispatch','pr'])
  assert.equal(linked.links[0]!.kind,'dispatch')
  assert.equal(linked.links[1]!.kind,'pr')
  assert.equal(linked.links[0]!.chatId,'other')
  assert.equal(linked.links[1]!.url,'https://github.com/example/repo/pull/14')
  assert.equal(items.link(link).version,linked.version)
  assert.throws(()=>items.link({...link,refs:['new/repo#2','https://github.com.example.com/a/b/pull/1']}))
  assert.equal(items.get('codex',parent.id).links.length,2)
  const outside = make('cc','main','unrelated')
  assert.throws(()=>items.link({...link,botId:'cc',itemId:outside.id}),/事项聊天/)
  sql.exec("UPDATE tasks SET status='done' WHERE id='worker'")
  const updated = items.list('codex')[0]!.links[0]!
  assert.equal(updated.kind,'dispatch')
  assert.equal(updated.state,'done')
})

test('damaged questions cannot break the item list or silently complete an owner decision', t=>{
  const {items,sql}=fixture(t)
  const questions=[{prompt:'Where?',options:[{label:'Here'}]}]
  const item=items.create({botId:'cc',chatId:'main',title:'Deliver',status:'needs_you',questions})
  const ref={botId:'cc',itemId:item.id}
  const second=items.create({botId:'cc',chatId:'main',title:'Other'})
  const replace=sql.prepare('UPDATE bot_items SET questionState=? WHERE id=?')
  for (const state of ['{','null','{}',JSON.stringify({askId:item.askId,questions,answers:[]}),
      JSON.stringify({askId:item.askId,questions:[{prompt:'Where?',options:[null]}],answers:[null]})]) {
    replace.run(state,item.id)
    const saved=items.list('cc')
    assert.equal(saved.length,2)
    assert.deepEqual(saved.find(x=>x.id===second.id),second)
    const damaged=items.get('cc',item.id)
    assert.equal(damaged.status,'needs_you')
    assert.equal(damaged.questionsUnavailable,true)
    assert.equal(damaged.askId,null)
    assert.deepEqual(damaged.questions,[])
    assert.deepEqual(damaged.options,[])
    assert.throws(()=>items.comment({...ref,actor:'user',text:'Here'}),/无法读取事项问题/)
    assert.throws(()=>items.update({...ref,title:'Unrelated'}),/无法读取事项问题/)
    assert.equal(sql.prepare('SELECT questionState FROM bot_items WHERE id=?').get(item.id)!.questionState,state)
    assert.equal(items.get('cc',item.id).version,item.version)
  }
  const fixed=items.update({...ref,questions})
  assert.ok(fixed.askId)
  assert.notEqual(fixed.askId,item.askId)
  assert.equal(fixed.questionsUnavailable,undefined)
  assert.throws(()=>items.comment(partial({...ref,actor:'user',text:'stale',askId:item.askId!})),/已更新/)
  assert.equal(items.comment({...ref,actor:'user',text:'Here',askId:fixed.askId}).status,'working')
})

test('corrupt item events retain the readable history and never pass invalid changes or attachment IDs',t=>{
  const {items,sql}=fixture(t)
  const item=items.create({botId:'cc',chatId:'main',title:'Keep'})
  const edited=items.update({botId:'cc',itemId:item.id,title:'Revised'})
  const first=item.activity[0]!.id
  const corrupt=sql.prepare('UPDATE bot_item_events SET changes=?,attachmentIds=? WHERE id=?')
  for (const invalid of ['{','null','{}','[null]','[1]','[{"field":"options","after":[1]}]',
      '[{"field":"questions","after":[{}]}]','[{"field":"answers","askId":"a","after":[{"index":99999999,"words":"x"}]}]']) {
    corrupt.run(invalid,invalid,first)
    sql.prepare('UPDATE bot_items SET options=? WHERE id=?').run(invalid,item.id)
    const row=items.list()[0]!
    assert.deepEqual(row.options,[])
    assert.equal(row.activity[0]!.title,'Keep')
    assert.deepEqual(row.activity[0]!.changes,[])
    assert.deepEqual(row.activity[0]!.attachmentIds,[])
    assert.deepEqual(row.activity[1],edited.activity[1])
    assert.deepEqual(row,items.get('cc',item.id))
  }
  const changes=[{field:'title',after:'Preserve this'},null,{field:'snoozedUntil',after:null}]
  corrupt.run(JSON.stringify(changes),'[]',first)
  assert.deepEqual(items.list()[0]!.activity[0]!.changes,[changes[0],changes[2]])
})

test('a multi-question ask preserves each answer through retries, reopen and replacement',t=>{
  const {items,db} = fixture(t)
  const original = items.create({botId:'cc',chatId:'main',title:'Confirm delivery'})
  const ref = {botId:'cc',itemId:original.id}
  const questions = [{prompt:'Which format?',options:[{label:'CSV',detail:'Portable'},{label:'PDF'}],recommended:0},
    {prompt:'Which markets?',options:[{label:'EU'},{label:'US'}],multi:true}]
  for (const invalid of [[],Array(6).fill(questions[0]),[questions[0],questions[0]],[{...questions[0],recommended:2}],
    [{...questions[0],options:Array(9).fill({label:'X'})}]]) {
    assert.throws(()=>items.update({...ref,status:'needs_you',questions:invalid}))
  }
  const ask = items.update({...ref,status:'needs_you',questions})
  assert.deepEqual(ask.questions,questions)
  assert.equal(ask.activity.at(-1)!.id,ask.askId)
  assert.deepEqual(ask.answers,[null,null])
  const first = items.comment(partial({...ref,actor:'user',text:'Which markets? → EU, US',submission:{
    askId:ask.askId!,replies:[{index:1,words:'EU, US'}]}}))
  assert.equal(first.status,'needs_you')
  assert.deepEqual(new BotItems(db).list('cc')[0]!.answers,[null,'EU, US'])
  assert.equal(items.update({...ref,questions}).version,first.version)
  const note = items.comment(partial({...ref,actor:'user',text:'A context note',plain:true,askId:ask.askId!}))
  assert.deepEqual(note.answers,[null,'EU, US'])
  assert.throws(()=>items.comment(partial({...ref,actor:'user',text:'stale choice',submission:{askId:ask.askId!,replies:[{index:1,words:'EU'}]}})))
  const revised = items.update({...ref,questions:[{prompt:'Which quarter?',options:[]}]})
  assert.notEqual(revised.askId,ask.askId)
  assert.throws(()=>items.comment(partial({...ref,actor:'user',text:'CSV',askId:ask.askId!})),/已更新/)
  const taken = items.comment(partial({...ref,text:'Q2',actor:'user',askId:revised.askId!}))
  assert.equal(taken.status,'working')
  const history = new BotItems(db).get('cc',original.id).activity
  assert.deepEqual(history.flatMap(e=>e.changes.filter(c=>c.field==='answers').map(c=>[c.askId,c.after])),
    [[ask.askId,[{index:1,words:'EU, US'}]],[revised.askId,[{index:0,words:'Q2'}]]])
  const both = items.update({...ref,status:'needs_you',questions})
  const all = items.comment(partial({...ref,actor:'user',text:'Which format? → CSV\nWhich markets? → EU',submission:{
    askId:both.askId!,replies:[{index:0,words:'CSV'},{index:1,words:'EU'}]}}))
  assert.equal(all.status,'working')
})
