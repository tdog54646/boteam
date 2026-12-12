import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Database } from '../desktop/database.mjs'
import { exportWorkspaceBackup, stageWorkspaceRestore, applyWorkspaceRestore, readStorageUsage } from '../desktop/settings-data.mjs'

test('portable backup restores data, local verified binding and snapshots without exporting credentials or following links', async t => {
  const root = mkdtempSync(join(tmpdir(), 'boteam-backup-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const from = join(root, 'from'), to = join(root, 'to'), dest = join(root, 'workspace.boteam')
  const source = new Database(from)
  source.run("INSERT INTO accounts VALUES ('account','codex','identity',?,'test')", JSON.stringify({status:'ready',source:'/private/profile',bin:'SECRET-PROVIDER-CONFIG'}))
  source.run("INSERT INTO chats VALUES ('chat','direct','Original',?)", new Date().toISOString())
  const id = '3447f919-ca21-4fc1-b1dc-99de73442ca6'
  source.run("INSERT INTO attachments VALUES (?,'chat','note.txt',4,'file',NULL)", id)
  for (const path of ['attachments/' + id,'workspaces/chat','profiles/credential']) mkdirSync(join(from,path),{recursive:true})
  writeFileSync(join(from,'profiles/credential/token'),'SECRET-PROVIDER-TOKEN')
  writeFileSync(join(from,'attachments',id,'note.txt'),'note')
  writeFileSync(join(from,'workspaces/chat','saved.md'),'page')
  if (process.platform !== 'win32') writeFileSync(join(from,'workspaces/chat','12:30\\notes.md'),'legal filename')
  symlinkSync(join(from,'profiles'),join(from,'workspaces/chat','ignored-link'))
  await exportWorkspaceBackup(from,dest)
  source.db.close()
  const bytes = readFileSync(dest)
  for (const secret of ['SECRET-PROVIDER-CONFIG','SECRET-PROVIDER-TOKEN']) assert.equal(bytes.includes(Buffer.from(secret)),false)
  const target = new Database(to)
  target.run("INSERT INTO accounts VALUES ('local','codex','identity',?,'local')",JSON.stringify({status:'ready',bin:'/locally/verified'}))
  target.run("INSERT INTO chats VALUES ('old','direct','replace','2026')")
  target.db.close()
  await stageWorkspaceRestore(to,dest)
  await applyWorkspaceRestore(to)
  const restored = new Database(to)
  try {
    assert.equal(restored.get("SELECT count(*) AS n FROM chats").n,1)
    assert.equal(restored.get("SELECT name FROM chats").name,'Original')
    assert.equal(restored.account('account').bin,'/locally/verified')
    assert.equal(readFileSync(join(to,'attachments',id,'note.txt'),'utf8'),'note')
    assert.equal(readFileSync(join(to,'workspaces/chat/saved.md'),'utf8'),'page')
    assert.equal(existsSync(join(to,'workspaces/chat/ignored-link')),false)
    if (process.platform !== 'win32') assert.equal(readFileSync(join(to,'workspaces/chat','12:30\\notes.md'),'utf8'),'legal filename')
    assert.equal((await readStorageUsage(to)).attachments,4)
  } finally { restored.db.close() }
  const corrupt = new DatabaseSync(dest)
  corrupt.prepare('UPDATE files SET path=? WHERE path=?').run('../escape','workspaces/chat/saved.md')
  corrupt.close()
  await assert.rejects(() => stageWorkspaceRestore(to,dest))
  assert.equal(existsSync(join(root,'escape')),false)
  assert.equal(readFileSync(join(to,'workspaces/chat/saved.md'),'utf8'),'page')
})

test('failed file installation rolls back both the SQLite database and managed directories', async t => {
  const root = mkdtempSync(join(tmpdir(),'boteam-rollback-test-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const active = join(root,'app'), archive = join(root,'restore.boteam')
  const db = new Database(active)
  db.run("INSERT INTO chats VALUES ('chat','direct','backup','now')")
  mkdirSync(join(active,'workspaces/chat'),{recursive:true})
  writeFileSync(join(active,'workspaces/chat/data'),'backup')
  await exportWorkspaceBackup(active,archive)
  db.run("UPDATE chats SET name='local'")
  writeFileSync(join(active,'workspaces/chat/data'),'local')
  db.db.close()
  await stageWorkspaceRestore(active,archive)
  rmSync(join(active,'.boteam-restore-pending/incoming/workspaces'),{recursive:true})
  await assert.rejects(() => applyWorkspaceRestore(active), /恢复失败/)
  const restored = new Database(active)
  try { assert.equal(restored.get('SELECT name FROM chats').name,'local') } finally { restored.db.close() }
  assert.equal(readFileSync(join(active,'workspaces/chat/data'),'utf8'),'local')
  assert.equal(existsSync(join(active,'.boteam-restore-pending')),false)
})

test('a live workspace backup excludes channel secrets and pauses recovered schedules', async t => {
  const { Workspace } = await import('../desktop/workspace.mjs')
  const root = mkdtempSync(join(tmpdir(),'boteam-channel-backup-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const active = join(root,'active'), backup = join(root,'workspace.boteam')
  const options = {root:active,adapters:{codex:{}}}
  let ws = new Workspace(options)
  try {
    ws.db.run("INSERT INTO accounts VALUES ('a','codex','identity','{}','')")
    ws.db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES ('bot','a','Bot','')")
    ws.db.run("INSERT INTO channels VALUES ('telegram','bot',0,?,'g')",Buffer.from('TEST-CHANNEL-SECRET'))
    ws.db.run("INSERT INTO channel_events VALUES ('telegram','identity','room','test-event',?)",Date.now())
    for (const id of ['changed', 'identical']) {
      ws.insertChat(id,{kind:'direct',members:['bot']})
      ws.db.run('INSERT INTO threads VALUES(?,?,?,?,?)',id,'bot','a','thread-'+id,'/tmp')
    }
    ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('request','identical','user','User','Hi','then','[]')")
    ws.db.run("INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES('task','identical','bot','a','request','done','codex','then')")
    ws.db.run("INSERT INTO channel_keys VALUES ('telegram','token',?)",Buffer.from('TEST-CHANNEL-TOKEN'))
    ws.db.run("INSERT INTO schedules(id,name,prompt,botId,rule,enabled,nextRunAt) VALUES ('job','test','hello','bot',?,1,?)",
      JSON.stringify({frequency:'once',at:Date.now()+86400000}),Date.now()+86400000)
    ws.db.run("INSERT INTO settings VALUES ('notification.completed','on')")
    ws.db.run("INSERT INTO bot_permission_defaults VALUES ('bot','read-only')")
    ws.db.run("INSERT INTO bot_memory_suggestions VALUES ('suggestion','bot',?,'Preference','preference','[]','ignored')",Date.now())
    await exportWorkspaceBackup(active,backup)
    const data = readFileSync(backup)
    for (const secret of ['TEST-CHANNEL-SECRET','TEST-CHANNEL-TOKEN']) assert.equal(data.includes(Buffer.from(secret)),false)
    ws.db.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES('after','changed','user','User','After backup','later','[]')")
    // Upgrading can backfill metrics after a backup without advancing the native thread.
    ws.db.updateTurnStats('task', { model: 'gpt', inputTokens: 30 })
    await stageWorkspaceRestore(active,backup)
    await ws.close()
    await applyWorkspaceRestore(active)
    ws = new Workspace(options)
    assert.equal(ws.db.get("SELECT enabled FROM schedules WHERE id='job'").enabled,0)
    assert.equal(ws.snapshot().notifications.completed,true)
    assert.equal(ws.db.get("SELECT state FROM bot_memory_suggestions WHERE id='suggestion'")?.state,'ignored')
    assert.equal(ws.db.get("SELECT permission FROM bot_permission_defaults WHERE botId='bot'").permission,'read-only')
    assert.equal(ws.db.get('SELECT count(*) AS n FROM channels').n,0)
    assert.equal(ws.db.get('SELECT event FROM channel_events').event,'test-event')
    assert.deepEqual(ws.db.all('SELECT threadId FROM threads').map(t => t.threadId),['thread-identical'])
  } finally { await ws.close() }
})

test('canceling a backup keeps the previous export and abandons staged recovery', async t => {
  const root = mkdtempSync(join(tmpdir(),'boteam-backup-cancel-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const data = join(root,'data'), backup = join(root,'save.boteam')
  const db = new Database(data)
  try {
    db.run("INSERT INTO chats VALUES ('first','direct','Original','now')")
    await exportWorkspaceBackup(data,backup)
    const original = readFileSync(backup)
    for (let index=0; index<160; index++)
      db.run('INSERT INTO chats VALUES(?,?,?,?)','chat-' + index,'direct','New','now')
    const cancellation = new AbortController()
    cancellation.abort(new Error('canceled'))
    await assert.rejects(() => exportWorkspaceBackup(data,backup,cancellation.signal),/canceled/)
    assert.deepEqual(readFileSync(backup),original)
    await assert.rejects(() => stageWorkspaceRestore(data,backup,() => true,cancellation.signal),/canceled/)
    assert.equal(existsSync(join(data,'.boteam-restore-pending')),false)
    assert.equal(db.get('SELECT count(*) AS n FROM chats').n,161)
  } finally { db.db.close() }
})

for (const timing of ['before', 'during']) test(`backup restores only trusted Bot files when a native writer starts ${timing} export`, async t => {
  const { Workspace } = await import('../desktop/workspace.mjs')
  const temp = mkdtempSync(join(tmpdir(),'boteam-profile-backup-'))
  const root = join(temp,'app'), backup = join(temp,'workspace.boteam')
  const options = {root, adapters:{codex:{}}}
  let workspace = new Workspace(options)
  t.after(async () => { await workspace.close(); rmSync(temp,{recursive:true,force:true}) })
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
  const id = await workspace.handle('createBot',{accountId:'a',name:'Cedar'})
  const chat = await workspace.handle('botHome',{id})
  const manager = workspace.botProfiles.turnMemory
  const begin = () => manager.begin(id,chat,'request','',false)
  let turn = timing === 'before' ? begin() : null
  const {revision,homePath} = await workspace.handle('botFiles',{id})
  await workspace.handle('botSaveFiles',{id,revision,soul:'# 可信设定\n',memory:'- Confirmed.\r\n'})
  const expected = await workspace.handle('botFiles',{id})
  const rewrite = () => {
    writeFileSync(join(homePath,'SOUL.md'),'UNVERIFIED-ROLE')
    writeFileSync(join(homePath,'MEMORY.md'),'UNVERIFIED-MEMORY')
  }
  if (turn) rewrite()
  // Enter deterministically after the SQLite snapshot starts, before the directory walk.
  await exportWorkspaceBackup(root,backup,{throwIfAborted() {
    if (!turn) { turn = begin(); rewrite() }
  }})
  assert.equal(readFileSync(join(homePath,'MEMORY.md'),'utf8'),'UNVERIFIED-MEMORY')
  const saved = readFileSync(backup)
  assert.equal(saved.includes(Buffer.from('UNVERIFIED-')),false)
  const directory = join(root,'bot-profile-recovery')
  if (timing === 'before') {
    const pending = join(directory,readdirSync(directory).find(name => name.endsWith('.pending')))
    const original = readFileSync(pending)
    writeFileSync(pending,JSON.stringify({soul:'forged',memory:''}))
    await assert.rejects(exportWorkspaceBackup(root,backup),/恢复副本/)
    assert.deepEqual(readFileSync(backup),saved)
    writeFileSync(pending,original)
  }
  manager.finish(turn,false)
  // A recovery record belonging to the replaced workspace must not override the restored pair.
  manager.recovery.checkpoint(id,{soul:'# Local role',memory:'- Local fact.'})
  await stageWorkspaceRestore(root,backup)
  await workspace.close()
  await applyWorkspaceRestore(root)
  workspace = new Workspace(options)
  assert.deepEqual(workspace.db.all('SELECT * FROM bot_profile_pending'),[])
  assert.equal(readdirSync(directory).some(name => name.endsWith('.pending')),false)
  assert.deepEqual(await workspace.handle('botFiles',{id}),expected)
})

test('restoring Bot homes rolls back a failed swap, replaces managed content and preserves sibling folders', async t => {
  const { Workspace } = await import('../desktop/workspace.mjs')
  const temp = mkdtempSync(join(tmpdir(), 'boteam-home-restore-'))
  t.after(() => rmSync(temp, {recursive:true, force:true}))
  const root = join(temp, 'app'), backup = join(temp, 'bot.boteam')
  const options = {root, adapters:{codex:{}}}
  let workspace = new Workspace(options)
  try {
    workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
    const id = await workspace.handle('createBot', {accountId:'a', name:'Cedar'})
    const {homePath} = await workspace.handle('botFiles', {id})
    assert.equal(homePath, join(root, 'bots', 'Cedar'))
    const journal = join(homePath, 'memory', 'journal', '2023-04.md')
    const nested = join(homePath, 'memory', 'SOUL.md')
    const caseVariant = join(homePath, 'memory.md')
    const distinct = !existsSync(caseVariant)
    writeFileSync(nested, 'Unrelated note')
    if (distinct) writeFileSync(caseVariant, 'Case-sensitive note')
    const usageBefore = await readStorageUsage(root)
    writeFileSync(journal, 'Archived note')
    assert.equal((await readStorageUsage(root)).workspaces - usageBefore.workspaces, 'Archived note'.length)
    const outside = join(root, 'bots', 'Personal')
    mkdirSync(outside)
    writeFileSync(join(outside, 'note.txt'), 'Private sibling')
    symlinkSync(outside, join(homePath, 'unmanaged-link'))
    await exportWorkspaceBackup(root, backup)
    assert.equal(readFileSync(backup).includes(Buffer.from('Private sibling')), false)
    writeFileSync(journal, 'After backup')
    writeFileSync(join(homePath, 'later.md'), 'Later')
    await stageWorkspaceRestore(root, backup)
    await workspace.close()
    rmSync(join(root, '.boteam-restore-pending/incoming/workspaces'), {recursive:true})
    await assert.rejects(() => applyWorkspaceRestore(root), /恢复失败/)
    assert.equal(readFileSync(journal, 'utf8'), 'After backup')
    await stageWorkspaceRestore(root, backup)
    await applyWorkspaceRestore(root)
    workspace = new Workspace(options)
    const files = await workspace.handle('botFiles', {id})
    assert.equal(files.homePath, homePath)
    assert.equal(readFileSync(journal, 'utf8'), 'Archived note')
    assert.equal(readFileSync(nested, 'utf8'), 'Unrelated note')
    if (distinct) assert.equal(readFileSync(caseVariant, 'utf8'), 'Case-sensitive note')
    assert.equal(existsSync(join(homePath, 'later.md')), false)
    assert.equal(existsSync(join(homePath, 'unmanaged-link')), false)
    assert.equal(readFileSync(join(outside, 'note.txt'), 'utf8'), 'Private sibling')
    const malformed = new DatabaseSync(backup)
    try {
      malformed.prepare("INSERT INTO files VALUES('workspaces/.bots/.owners','directory',0,'',0)").run()
    } finally { malformed.close() }
    await assert.rejects(() => stageWorkspaceRestore(root, backup), /损坏/)
  } finally { await workspace.close() }
})

test('an older backup without a homeFolder restores its hashed Bot workspace alongside unrelated folders', async t => {
  const { Workspace } = await import('../desktop/workspace.mjs')
  const temp = mkdtempSync(join(tmpdir(), 'boteam-v1-home-restore-'))
  t.after(() => rmSync(temp, {recursive:true, force:true}))
  const root = join(temp, 'source'), target = join(temp, 'target'), backup = join(temp, 'legacy.boteam')
  const options = {adapters:{codex:{}}}
  const source = new Workspace({...options, root})
  let id
  try {
    source.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture','{}')")
    id = await source.handle('createBot', {accountId:'a', name:'Cedar'})
    const {homePath} = await source.handle('botFiles', {id})
    writeFileSync(join(homePath, 'custom.txt'), 'Legacy content')
    await exportWorkspaceBackup(root, backup)
  } finally { await source.close() }
  // Version-one backups stored actual files in workspaces/.bots/<hash> and no named-home field.
  const old = new DatabaseSync(backup)
  try { old.exec("UPDATE records SET cells=json_remove(cells,'$.homeFolder') WHERE name='bot_profiles'") }
  finally { old.close() }
  await new Workspace({...options, root:target}).close()
  const external = join(target, 'bots', 'Cedar')
  mkdirSync(external, {recursive:true})
  writeFileSync(join(external, 'original.txt'), 'Personal folder')
  await stageWorkspaceRestore(target, backup)
  await applyWorkspaceRestore(target)
  const restored = new Workspace({...options, root:target})
  try {
    const {homePath} = await restored.handle('botFiles', {id})
    assert.notEqual(homePath, external)
    assert.equal(readFileSync(join(homePath, 'custom.txt'), 'utf8'), 'Legacy content')
    assert.equal(readFileSync(join(external, 'original.txt'), 'utf8'), 'Personal folder')
  } finally { await restored.close() }
})

test('backup keeps paired-group replies and inactive share drafts without restoring peer authority or dispatches', async t => {
  const {Workspace} = await import('../desktop/workspace.mjs')
  const {randomUUID} = await import('node:crypto')
  const temp = mkdtempSync(join(tmpdir(),'boteam-peer-archive-'))
  const root = join(temp,'profile'), backup = join(temp,'archive.boteam')
  let ws = new Workspace({root,adapters:{codex:{}}})
  t.after(async () => { await ws.close(); rmSync(temp,{recursive:true,force:true}) })
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','test','{}')")
  const event = {id:'alert',name:'Discuss issue',prompt:'Review the issue',source:'github',event:'issue_opened',results:'thread'}
  const schedule = {id:'monthly',name:'Third Monday',prompt:'Check the summary',rrule:'FREQ=MONTHLY;BYDAY=3MO',results:'chat'}
  const bot = await ws.handle('createBot',{accountId:'a',name:'Cedar',template:{version:1,format:'boteam.bot',name:'Cedar',provider:'codex',
    files:{},eventSuggestions:[event],schedules:[schedule],setupNote:'Confirm which project to use.'}})
  const chat = await ws.handle('botSideChat',{id:bot})
  const actor = 'peer:'+randomUUID()+':'+randomUUID()
  ws.db.run("INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients) VALUES('answer',?,?,'bot','Helper','Hello','2026','[]')",chat,actor)
  await exportWorkspaceBackup(root,backup)
  const archive = new DatabaseSync(backup)
  assert.equal(archive.prepare("SELECT count(*) AS n FROM records WHERE name GLOB 'bot_peer_*'").get().n,0)
  archive.close()
  await stageWorkspaceRestore(root,backup)
  await ws.close()
  await applyWorkspaceRestore(root)
  ws = new Workspace({root,adapters:{codex:{}}})
  const snapshot = ws.snapshot()
  assert.equal(ws.db.get("SELECT botId FROM messages WHERE id='answer'").botId,actor)
  const drafts = snapshot.bots.find(b=>b.id===bot).sharedAutomation
  assert.deepEqual(drafts.eventSuggestions,[event])
  assert.deepEqual(drafts.schedules,[schedule])
  assert.equal(drafts.setupNote,'Confirm which project to use.')
  assert.equal(snapshot.schedules.filter(job=>job.botId===bot && job.enabled).length,0)
  const tampered = new DatabaseSync(backup)
  tampered.prepare("UPDATE records SET cells=json_set(cells,'$.botId',?) WHERE name='messages' AND json_extract(cells,'$.id')='answer'").run('peer:'+randomUUID()+':../escape')
  tampered.close()
  await assert.rejects(stageWorkspaceRestore(root,backup), /损坏/)
})
