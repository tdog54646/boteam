import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Workspace } from '../desktop/workspace.mjs'
import { PanelTerminals } from '../desktop/panel-terminals.mjs'
import { ensureMemberWorktree } from '../desktop/member-worktrees.mjs'

async function fixture(t) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'boteam-panel-')))
  const cwd = join(temp, 'project')
  await mkdir(cwd)
  const workspace = new Workspace({ root: join(temp, 'app'), adapters: {} })
  t.after(async () => { await workspace.close(); await rm(temp, { recursive: true, force: true }) })
  workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', 'account', 'codex', 'id', '{}')
  const botId = await workspace.handle('createBot', { name: 'Bot', cwd, accountId: 'account' })
  const chatId = await workspace.handle('createChat', { kind: 'direct', members: [botId] })
  return { temp, cwd, workspace, botId, call: (name, args) => workspace.handle(name, { chatId, botId, ...args }) }
}

test('files, project search and markdown saves share the conversation directory', async t => {
  const { call, cwd, temp } = await fixture(t)
  await mkdir(join(cwd, 'docs'))
  const file = { path: 'docs/notes.md' }
  await call('panelSave', { ...file, content: '笔记' })
  await assert.rejects(call('panelSave', { ...file, content: '覆盖' }))
  assert.deepEqual((await call('panelFiles', { path: 'docs' })).entries, [
    { ...file, name: 'notes.md', kind: 'file' },
  ])
  assert.equal((await call('panelSearch', { query: 'NOTES' })).entries[0].path, file.path)
  const loaded = await call('panelRead', file)
  assert.equal(loaded.content, '笔记')
  const saves = await Promise.allSettled(['版本一', '版本二'].map(content =>
    call('panelSave', { ...file, content, revision: loaded.revision })))
  assert.deepEqual(saves.map(s => s.status).sort(), ['fulfilled', 'rejected'])
  await writeFile(join(cwd, file.path), '外部已修改')
  await assert.rejects(call('panelSave', { ...file, content: '过期', revision: loaded.revision }))
  assert.equal(await readFile(join(cwd, file.path), 'utf8'), '外部已修改')
  await symlink(temp, join(cwd, 'outside'), 'dir')
  await assert.rejects(call('panelSave', { path: 'outside/escaped.md', content: 'x' }))
  await assert.rejects(call('panelRead', { path: '../app/workspace.sqlite3' }))
  await assert.rejects(call('panelFiles', { botId: 'stranger' }))
  assert.equal((await call('panelFiles', { chatId: null })).root, cwd)
})

test('Bot inspector files belong to its private home even before a chat is opened', async t => {
  const {workspace, botId, cwd} = await fixture(t)
  const call = (method, args = {}) => workspace.handle(method, {botId, botWorkspace:true, ...args})
  const files = await workspace.handle('botFiles', {id:botId})
  assert.equal((await call('panelFiles')).root, await realpath(files.homePath))
  assert.equal(workspace.snapshot().bots.find(bot => bot.id === botId).homeChatId, null)
  await call('panelSave', {path:'notes.md', content:'private notes'})
  assert.equal((await call('panelRead', {path:'notes.md'})).content,'private notes')
  await assert.rejects(stat(join(cwd,'notes.md')), {code:'ENOENT'})
  const memory = await call('panelRead', {path:'MEMORY.md'})
  await call('panelSave', {path:memory.path, content:'Remember this', revision:memory.revision})
  assert.equal((await workspace.handle('botFiles', {id:botId})).memory, 'Remember this')
  await assert.rejects(call('panelSave', {path:'MEMORY.md',content:'x'.repeat(132000),revision:(await call('panelRead',{path:'MEMORY.md'})).revision}))
  await assert.rejects(workspace.handle('botSaveFiles',{id:botId,revision:files.revision,memory:'old settings edit'}))
  const current = await workspace.handle('botFiles',{id:botId})
  await workspace.handle('botSaveFiles',{id:botId,revision:current.revision,memory:'edited in settings'})
  await assert.rejects(call('panelSave',{path:memory.path,revision:memory.revision,content:'outdated inspector edit'}))
  await assert.rejects(call('panelRead', {path:join(cwd,'other'), allowWorkspaceAbsolute:true}))
  await assert.rejects(call('panelFiles', {chatId:workspace.snapshot().chats[0].id}))
  await assert.rejects(call('panelFiles', {botId:'other-bot'}))
})

test('a delegated file panel resolves the task worktree and verifies its chat, member and checkout', async t => {
  const { workspace, botId, cwd } = await fixture(t)
  const owner = await workspace.handle('createBot', {name:'Lead', cwd, accountId:'account'})
  const group = {kind:'group', name:'Task files', members:[owner,botId]}
  const chatId = await workspace.handle('createChat', group)
  const otherChat = await workspace.handle('createChat', group)
  const call = (method, params) => workspace.handle(method, {chatId, botId, ...params})
  await assert.rejects(call('panelFiles', {fileTaskId:'unknown'}), /任务/)
  const git = (...args) => execFileSync('git',args,{cwd})
  git('init','-q')
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-qm','base')
  const tree = await ensureMemberWorktree(workspace, {chatId, botId, sourceCwd:cwd, parallel:true})
  const fileTaskId = workspace.db.transaction(() => {
    const task = member => workspace.prepareMessage({chatId,recipients:[member],text:'test'},{}).tasks[0].id
    const parent = task(owner), child = task(botId)
    workspace.db.run(`INSERT INTO group_reviews
      (id,chatId,parentTaskId,callId,reviewTaskId,writerThreadId,cwd,canonicalCwd,directoryIdentity,mode)
      VALUES('batch',?,?,'call',?,'writer',?,?,'unused','task')`,chatId,parent,child,cwd,cwd)
    workspace.db.run('INSERT INTO group_review_children(delegationId,taskId,position,cwd,detachedSession) VALUES(?,?,0,?,1)',
      'batch',child,tree.cwd)
    return child
  })
  const file = {path:'output.md',allowWorkspaceAbsolute:true}
  await writeFile(join(cwd,file.path),'main checkout')
  await writeFile(join(tree.cwd,file.path),'parallel work')
  assert.equal((await call('panelRead', file)).content,'main checkout')
  assert.equal((await call('panelRead', {...file,fileTaskId})).content,'parallel work')
  assert.equal((await call('panelChanges', {fileTaskId})).branch,tree.branch)
  assert.equal((await call('panelFiles', {fileTaskId, cwd})).root,tree.cwd)
  for (const invalid of [{botId:owner}, {chatId:otherChat}, {chatId:null}, {botId:null}])
    await assert.rejects(call('panelRead', {...file,fileTaskId,...invalid}), /任务|成员/)
  const terminal = await call('panelTerminalStart', {fileTaskId})
  await assert.rejects(call('panelTerminalRead', {id:terminal.id,offset:0}), /关闭/)
  await call('panelTerminalClose', {fileTaskId,id:terminal.id})
  await writeFile(join(cwd,'legacy-only.md'),'other checkout')
  await assert.rejects(call('panelRead', {path:'legacy-only.md',allowWorkspaceAbsolute:true,fileTaskId}))
  workspace.db.run('UPDATE group_review_children SET cwd=? WHERE taskId=?',cwd,fileTaskId)
  await assert.rejects(call('panelRead', {...file,fileTaskId}), /工作树/)
})

test('ordinary chat file links are resolved under the author of the reply', async t => {
  const { workspace, botId, cwd } = await fixture(t)
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('native','codex','native:codex','{}')")
  const projectId = await workspace.handle('createProject', {name:'Project', folders:[cwd]})
  const chatId = workspace.createChat({kind:'agent', provider:'codex', projectId})
  const { homePath } = await workspace.handle('botFiles', {id:botId})
  await writeFile(join(homePath,'answer.md'), 'guest output')
  await writeFile(join(cwd,'answer.md'), 'project output')
  await writeFile(join(cwd,'project-only.md'), 'project only')
  const read = (actor, path) => workspace.handle('panelRead', {chatId, botId:actor, path, allowWorkspaceAbsolute:true})
  await assert.rejects(read(botId,'answer.md'), /当前会话/)
  workspace.db.transaction(() => workspace.prepareMessage({chatId,recipients:[botId],text:'@Bot show the file'},{}))
  assert.equal((await read('agent:codex','answer.md')).content, 'project output')
  const relative = await read(botId,'answer.md')
  assert.equal(relative.content, 'guest output')
  assert.equal(relative.editable, false)
  assert.equal((await read(botId,join(homePath,'answer.md'))).content, 'guest output')
  await assert.rejects(read(botId,'project-only.md'))
  await assert.rejects(read('agent:codex',join(homePath,'answer.md')))
  await assert.rejects(workspace.handle('panelSave',{chatId,botId,path:'answer.md',content:'replacement'}))
})

test('a former group member invited as a guest opens files from its own workspace', async t => {
  const { workspace, botId:owner, cwd } = await fixture(t)
  const guest = await workspace.handle('createBot',{name:'Guest',cwd,accountId:'account'})
  const chatId = await workspace.handle('createChat',{kind:'group',name:'Project group',members:[owner,guest]})
  const { homePath } = await workspace.handle('botFiles',{id:guest})
  const open = botId => workspace.handle('panelRead',{chatId,botId,path:'answer.md'})
  await writeFile(join(homePath,'answer.md'),'guest answer')
  await writeFile(join(cwd,'answer.md'),'owner answer')
  workspace.db.run('INSERT INTO threads VALUES(?,?,?,?,?)',chatId,guest,'account','former-thread',cwd)
  await workspace.handle('editGroup',{id:chatId,members:[owner]})
  await assert.rejects(open(guest),/当前会话/)
  workspace.db.transaction(() => workspace.prepareMessage({chatId,mentionedBotIds:[guest],text:'@Guest show the file'},{}))
  assert.equal((await open(owner)).content,'owner answer')
  const file = await open(guest)
  assert.equal(file.content,'guest answer')
  assert.equal(file.editable,false)
  await assert.rejects(workspace.handle('panelRead',{chatId,botId:guest,path:join(cwd,'answer.md'),allowWorkspaceAbsolute:true}))
  for (const method of ['panelSave','panelFiles','panelTerminalStart'])
    await assert.rejects(workspace.handle(method,{chatId,botId:guest,path:'answer.md',content:'edit'}))
})

test('a draft can use its project workspace before the first message creates the chat', async t => {
  const { temp, workspace, botId } = await fixture(t)
  const folder = join(temp, 'draft-project')
  await mkdir(folder)
  const projectId = await workspace.handle('createProject', { name: '草稿项目', folders: [folder] })
  const draft = { id: crypto.randomUUID(), kind: 'direct', members: [botId], projectId }
  const panel = { draft, botId, expectedProjectCwd: folder }
  await workspace.handle('panelSave', { ...panel, path: 'notes.md', content: '草稿内容' })
  assert.equal(workspace.db.get('SELECT id FROM chats WHERE id=?', draft.id), undefined)
  assert.equal(await readFile(join(folder, 'notes.md'), 'utf8'), '草稿内容')
  const { chatId } = await workspace.handle('sendDraft', { draft, recipients: [botId], text: '读取笔记' })
  const loaded = await workspace.handle('panelRead', { chatId, botId, path: 'notes.md' })
  assert.equal(loaded.content, '草稿内容')
})

test('Git changes include staged, unstaged and new text and use literal subdirectory paths', async t => {
  const { call, cwd, temp } = await fixture(t)
  assert.equal((await call('panelChanges')).repo, null)
  const git = (...args) => execFileSync('git', args, { cwd: temp })
  git('init', '-q')
  await writeFile(join(cwd, 'tracked[1].txt'), 'one\n')
  git('add', 'project')
  git('-c', 'user.name=Test', '-c', 'user.email=t@example.test', 'commit', '-qm', 'initial')
  await writeFile(join(cwd, 'tracked[1].txt'), 'two\n')
  git('add', 'project')
  await writeFile(join(cwd, 'tracked[1].txt'), 'two\nthree\n')
  await writeFile(join(cwd, 'new.txt'), 'new\nwithout newline')
  const result = await call('panelChanges')
  assert.ok(result.branch)
  assert.deepEqual(result.files.map(f => f.path).sort(), ['new.txt', 'tracked[1].txt'])
  assert.equal(result.files.find(f => f.path === 'new.txt').added, 2)
  assert.match((await call('panelDiff', { path: 'tracked[1].txt' })).diff, /\+three/)
  assert.match((await call('panelDiff', { path: 'tracked[1].txt' })).diff, /-one/)
  assert.match((await call('panelDiff', { path: 'new.txt' })).diff, /\+without newline/)
})

test('shell keeps cwd between commands, interrupts foreground work and closes by session id', { skip: process.platform === 'win32' }, async t => {
  const { call, cwd } = await fixture(t)
  const { id } = await call('panelTerminalStart', { cols: 90, rows: 33 })
  const readUntil = async regex => {
    for (let i = 0; i < 150; i++) {
      const result = await call('panelTerminalRead', { id, offset: 0 })
      if (regex.test(result.output)) return result
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.fail('未读取到终端输出 ' + regex)
  }
  await call('panelTerminalResize', { id, cols: 104, rows: 37 })
  await call('panelTerminalInput', { id, input: 'stty size\r' })
  await readUntil(/37 104/)
  await call('panelTerminalInput', { id, input: 'mkdir work && cd work\r' })
  await call('panelTerminalInput', { id, input: 'pwd; printf "waiting%s\\n" 123; sleep 20\r' })
  assert.ok((await readUntil(/waiting123/)).output.includes(join(cwd, 'work')))
  await call('panelTerminalInterrupt', { id })
  await call('panelTerminalInput', { id, input: 'printf "finished%s\\n" 456\r' })
  await readUntil(/finished456/)
  await call('panelTerminalClose', { id })
  await assert.rejects(call('panelTerminalRead', { id, offset: 0 }))
})

async function waitForTerminal(read, condition) {
  const deadline = Date.now() + 5000
  let state
  do {
    state = await read()
    if (condition(state)) return state
    await new Promise(resolve => setTimeout(resolve, 20))
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for terminal: ' + JSON.stringify(state))
}

test('a retained CLI accepts interrupts, can be stopped in place, and restarts with a fresh process', { skip: process.platform === 'win32' }, async t => {
  const { workspace, temp } = await fixture(t)
  const bin = join(temp, 'interactive-cli')
  await writeFile(bin, `#!${process.execPath}
process.on('SIGINT', () => console.log('interrupted'))
process.on('SIGTERM', () => {})
console.log('ready ' + process.pid)
setInterval(() => {}, 1000)
`, {mode:0o755})
  workspace.accounts.locate = async () => ({bin})
  const chatId = await workspace.handle('createLocalAgentTerminal', {provider:'aider'})
  const call = (name, extra = {}) => workspace.handle(name, {chatId, ...extra})
  const {id} = await call('panelAgentStart')
  const read = () => call('panelTerminalRead', {id})
  const first = await waitForTerminal(read, s => /ready \d+/.test(s.output))
  await assert.rejects(call('panelTerminalStop', {chatId:'other', id}), /关闭/)
  await call('panelTerminalInterrupt', {id})
  assert.equal((await waitForTerminal(read, s => s.output.includes('interrupted'))).exited, false)
  await call('panelTerminalStop', {id})
  await call('panelTerminalStop', {id})
  await waitForTerminal(read, s => s.exited)
  assert.equal((await call('panelAgentStart')).id, id)
  const fresh = await call('panelAgentStart', {restart:true})
  assert.notEqual(fresh.id, id)
  const second = await waitForTerminal(() => call('panelTerminalRead', {id:fresh.id}), s => /ready \d+/.test(s.output))
  assert.notEqual(second.output, first.output)
  await assert.rejects(read(), /关闭/)
})

test('at capacity only exited retained sessions can be evicted, after validating a new launch', async t => {
  const {workspace, cwd} = await fixture(t)
  const terminals = workspace.panel.terminals
  for (let i = 0; i < 31; i++) terminals.sessions.set('shell-' + i, {scope:'[]', retained:false, exited:true})
  const recent = {scope:'["old"]', retained:true, exited:false}
  terminals.sessions.set('old', recent)
  const start = (options = {}) => terminals.start('["new"]', cwd, options,
    {command:process.execPath, args:['-e', ''], retain:true})
  assert.throws(() => start(), /关闭一个终端/)
  recent.exited = true
  assert.throws(() => start({cols:0}), /尺寸/)
  assert.equal(terminals.sessions.get('old'), recent)
  const {id} = start()
  assert.ok(terminals.sessions.has(id))
  assert.equal(terminals.sessions.has('old'), false)
  assert.ok(terminals.sessions.has('shell-0'))
  assert.equal(terminals.sessions.size, 32)
})

test('archiving stops retained agent terminals in every window and rejects an in-flight launch', { skip: process.platform === 'win32' }, async t => {
  const {workspace, temp} = await fixture(t)
  const windowTerminals = new PanelTerminals()
  t.after(() => windowTerminals.close())
  workspace.closeWindowChatTerminals = (id, options) => windowTerminals.closeChat(id, options)
  const bin = join(temp, 'archive-cli')
  await writeFile(bin, '#!/bin/sh\nexec sleep 60\n', {mode:0o755})
  workspace.accounts.locate = async () => ({bin})
  const chatId = await workspace.handle('createLocalAgentTerminal', {provider:'aider'})
  const local = (method, args) => workspace.handle(method, {chatId, ...args})
  const inWindow = (method, args) => workspace.handle(method, {chatId, ...args}, {terminals:windowTerminals})
  const first = await local('panelAgentStart')
  const second = await inWindow('panelAgentStart')
  const shell = await inWindow('panelTerminalStart')
  await assert.rejects(inWindow('panelTerminalStop', {id:shell.id}), /智能体/)
  const firstProcess = workspace.panel.terminals.sessions.get(first.id)
  const secondProcess = windowTerminals.sessions.get(second.id)
  const located = Promise.withResolvers()
  const resume = Promise.withResolvers()
  workspace.accounts.locate = async () => { located.resolve(); await resume.promise; return {bin} }
  const launching = inWindow('panelAgentStart')
  await located.promise
  await local('setChatArchived', {archived:true})
  resume.resolve()
  await assert.rejects(launching, /关闭/)
  await assert.rejects(inWindow('panelAgentStart'), /终端/)
  await assert.rejects(local('panelTerminalRead', {id:first.id}), /关闭/)
  await assert.rejects(inWindow('panelTerminalRead', {id:second.id}), /关闭/)
  assert.equal((await inWindow('panelTerminalRead', {id:shell.id})).exited, false)
  await waitForTerminal(() => ({exited:firstProcess.exited && secondProcess.exited}), s => s.exited)
  await local('setChatArchived', {archived:false})
  const reopened = await inWindow('panelAgentStart')
  assert.notEqual(reopened.id, second.id)
})

test('chat directory choices group members by resolved path and leave managed directories uncreated', async t => {
  const { workspace, botId, temp, cwd } = await fixture(t)
  const add = (name, directory = '') => workspace.handle('createBot', { accountId: 'account', name, cwd: directory })
  const same = await add('同一目录', cwd + '/.')
  const bound = await add('已有线程', cwd)
  const fresh = await add('默认目录')
  const chatId = await workspace.handle('createChat', { kind: 'group', name: '多工作区', members: [botId, same, bound, fresh] })
  const threadDir = join(temp, 'bound')
  await mkdir(threadDir)
  workspace.db.run('INSERT INTO threads VALUES(?,?,?,?,?)', chatId, bound, 'account', 'native-thread', threadDir)
  await workspace.handle('removeBot', { id: same })
  const managed = join(workspace.root, 'workspaces', chatId)
  const choices = await workspace.handle('chatDirectories', { chatId })
  assert.deepEqual(choices, [
    { botId, names: ['Bot', '同一目录'], directory: cwd },
    { botId: bound, names: ['已有线程'], directory: threadDir },
    { botId: fresh, names: ['默认目录'], directory: managed },
  ])
  assert.equal(await workspace.panel.directory({ chatId, botId: choices[1].botId }), threadDir)
  await assert.rejects(stat(managed), { code: 'ENOENT' })
  await assert.rejects(workspace.handle('chatDirectories', { chatId: 'gone' }), /会话/)
})
