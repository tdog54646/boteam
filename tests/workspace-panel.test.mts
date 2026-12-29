import { mutable, partial } from './fixtures/partial.mts'
import { command as fixtureCommand } from './fixtures/commands.mts'
import type { WorkspaceCommand } from '../desktop/workspace-commands.mts'
import type { Payload } from '../shared/ipc.mts'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Workspace } from '../desktop/workspace.mts'
import { PanelTerminals, type PanelProgram } from '../desktop/panel-terminals.mts'
import { ensureMemberWorktree } from '../desktop/member-worktrees.mts'

type NativeLocation = Awaited<ReturnType<Workspace['accounts']['locate']>>

async function fixture(t: TestContext) {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'boteam-panel-')))
  const cwd = join(temp, 'project')
  await mkdir(cwd)
  const workspace = new Workspace({ root: join(temp, 'app'), adapters: {} })
  t.after(async () => { await workspace.close(); await rm(temp, { recursive: true, force: true }) })
  workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', 'account', 'codex', 'id', '{}')
  const botId = await workspace.handle('createBot', { name: 'Bot', cwd, accountId: 'account' })
  const chatId = await workspace.handle('createChat', { kind: 'direct', members: [botId] })
  return { temp, cwd, workspace, botId, call: <K extends WorkspaceCommand>(name: K, args: Partial<Payload<K>> = {}) => fixtureCommand(workspace, name, { chatId, botId, ...args }) }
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
  assert.equal((await call('panelSearch', { query: 'NOTES' })).entries[0]!.path, file.path)
  const loaded = await call('panelRead', file)
  assert.equal(loaded.content, '笔记')
  const saves = await Promise.allSettled(['版本一', '版本二'].map(content =>
    call('panelSave', { ...file, content, revision: loaded.revision! })))
  assert.deepEqual(saves.map(s => s.status).sort(), ['fulfilled', 'rejected'])
  await writeFile(join(cwd, file.path), '外部已修改')
  await assert.rejects(call('panelSave', { ...file, content: '过期', revision: loaded.revision! }))
  assert.equal(await readFile(join(cwd, file.path), 'utf8'), '外部已修改')
  await symlink(temp, join(cwd, 'outside'), 'dir')
  await assert.rejects(call('panelSave', { path: 'outside/escaped.md', content: 'x' }))
  await assert.rejects(call('panelRead', { path: '../app/workspace.sqlite3' }))
  await assert.rejects(call('panelFiles', { botId: 'stranger' }))
  assert.equal((await call('panelFiles', { chatId: null })).root, cwd)
})

test('inline code only links existing relative files in the author workspace', async t => {
  const {call,cwd,temp} = await fixture(t)
  await mkdir(join(cwd,'src'))
  await writeFile(join(cwd,'src','index.ts'),'true')
  await symlink(temp,join(cwd,'alias'),'dir')
  await symlink(join(cwd,'src','index.ts'),join(cwd,'link.ts'))
  const paths = ['src/index.ts','src/main.ts','src','link.ts','alias/project/src/index.ts',
    '../app/workspace.sqlite3',join(cwd,'src','index.ts'),null]
  assert.deepEqual(await call('panelExistingFiles',{paths: paths as string[]}),['src/index.ts'])
})

test('Bot inspector files belong to its private home even before a chat is opened', async t => {
  const {workspace, botId, cwd} = await fixture(t)
  const call = <K extends WorkspaceCommand>(method: K, args: Partial<Payload<K>> = {}) => fixtureCommand(workspace, method, {botId, botWorkspace:true, ...args})
  const files = await workspace.handle('botFiles', {id:botId})
  assert.equal((await call('panelFiles')).root, await realpath(files.homePath))
  assert.equal(workspace.snapshot().bots.find(bot => bot.id === botId)!.homeChatId, null)
  await call('panelSave', {path:'notes.md', content:'private notes'})
  assert.equal((await call('panelRead', {path:'notes.md'})).content,'private notes')
  await assert.rejects(stat(join(cwd,'notes.md')), {code:'ENOENT'})
  const memory = await call('panelRead', {path:'MEMORY.md'})
  await call('panelSave', {path:memory.path, content:'Remember this', revision:memory.revision!})
  assert.equal((await workspace.handle('botFiles', {id:botId})).memory, 'Remember this')
  await assert.rejects(call('panelSave', {path:'MEMORY.md',content:'x'.repeat(132000),revision:(await call('panelRead',{path:'MEMORY.md'})).revision!}))
  await assert.rejects(workspace.handle('botSaveFiles',{id:botId,revision:files.revision,memory:'old settings edit'}))
  const current = await workspace.handle('botFiles',{id:botId})
  await workspace.handle('botSaveFiles',{id:botId,revision:current.revision,memory:'edited in settings'})
  await assert.rejects(call('panelSave',{path:memory.path,revision:memory.revision!,content:'outdated inspector edit'}))
  await assert.rejects(call('panelRead', {path:join(cwd,'other'), allowWorkspaceAbsolute:true}))
  const menu = (path: string) => workspace.panel.resolveFileTarget({botId, botWorkspace:true, path})
  assert.equal((await menu('notes.md')).absolute, join(await realpath(files.homePath), 'notes.md'))
  await assert.rejects(menu(cwd))
  await assert.rejects(call('panelFiles', {chatId:workspace.snapshot().chats[0]!.id}))
  await assert.rejects(call('panelFiles', {botId:'other-bot'}))
})

test('a delegated file panel resolves the task worktree and verifies its chat, member and checkout', async t => {
  const { workspace, botId, cwd, temp } = await fixture(t)
  const owner = await workspace.handle('createBot', {name:'Lead', cwd, accountId:'account'})
  const projectId = await workspace.handle('createProject', {name:'Task project', folders:[cwd]})
  const group = {kind:'group', name:'Task files', members:[owner,botId],projectId}
  const chatId = await workspace.handle('createChat', group as Payload<'createChat'>)
  const otherChat = await workspace.handle('createChat', group as Payload<'createChat'>)
  const call = <K extends WorkspaceCommand>(method: K, params: Partial<Payload<K>> = {}) => fixtureCommand(workspace, method, {chatId, botId, ...params})
  await assert.rejects(call('panelFiles', {fileTaskId:'unknown'}), /任务/)
  const git = (...args: string[]) => execFileSync('git',args,{cwd})
  git('init','-q')
  git('-c','user.name=Test','-c','user.email=test@example.test','commit','--allow-empty','-qm','base')
  const tree = await ensureMemberWorktree(workspace, {chatId, botId, sourceCwd:cwd, parallel:true})
  const fileTaskId = workspace.db.transaction(() => {
    const task = (member: string) => workspace.prepareMessage({chatId,recipients:[member],text:'test'},{}).tasks[0]!.id
    const parent = task(owner), child = task(botId)
    workspace.db.run(`INSERT INTO group_reviews
      (id,chatId,parentTaskId,callId,reviewTaskId,writerThreadId,cwd,canonicalCwd,directoryIdentity,mode)
      VALUES('batch',?,?,'call',?,'writer',?,?,'unused','task')`,chatId,parent,child,cwd,cwd)
    workspace.db.run('INSERT INTO group_review_children(delegationId,taskId,position,cwd,detachedSession) VALUES(?,?,0,?,1)',
      'batch',child,tree!.cwd)
    return child
  })
  const file = {path:'output.md',allowWorkspaceAbsolute:true}
  await writeFile(join(cwd,file.path),'main checkout')
  await writeFile(join(tree!.cwd,file.path),'parallel work')
  assert.equal((await call('panelRead', file)).content,'main checkout')
  assert.equal((await call('panelRead', {...file,fileTaskId})).content,'parallel work')
  assert.equal((await call('panelChanges', {fileTaskId})).branch,tree!.branch)
  assert.equal((await call('panelFiles', {fileTaskId, cwd} as Payload<'panelFiles'>)).root,tree!.cwd)
  for (const invalid of [{botId:owner}, {chatId:otherChat}, {chatId:null}, {botId:null}])
    await assert.rejects(call('panelRead', partial({...file,fileTaskId,...invalid})), /任务|成员/)
  const terminal = await call('panelTerminalStart', {fileTaskId})
  await assert.rejects(call('panelTerminalRead', {id:terminal.id,offset:0}), /关闭/)
  await call('panelTerminalClose', {fileTaskId,id:terminal.id})
  await writeFile(join(cwd,'legacy-only.md'),'other checkout')
  await assert.rejects(call('panelRead', {path:'legacy-only.md',allowWorkspaceAbsolute:true,fileTaskId}))
  const mainFile = {chatId, botId, fileTaskId, path:join(cwd,file.path)}
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('private','antigravity','managed',?)",JSON.stringify({source:temp}))
  const linked = await call('panelRead', partial({...mainFile,allowWorkspaceAbsolute:true}))
  assert.equal(linked.content,'main checkout')
  assert.equal(linked.editable,false)
  assert.equal((await workspace.panel.resolveFileTarget(partial(mainFile))).absolute, mainFile.path)
  await assert.rejects(workspace.panel.resolveFileTarget({...mainFile,chatId:otherChat}), /任务/)
  workspace.db.run('UPDATE group_review_children SET cwd=? WHERE taskId=?',cwd,fileTaskId)
  await assert.rejects(call('panelRead', {...file,fileTaskId}), /工作树/)
})

test('absolute project links from a guest can preview scratch output without granting access to the surrounding account', async t => {
  const { workspace, botId, temp } = await fixture(t)
  const profile = join(temp,'.gemini')
  const project = join(profile,'antigravity','scratch','demo')
  const docs = join(profile,'antigravity','scratch','docs')
  const output = join(project,'out')
  await mkdir(output,{recursive:true})
  await mkdir(docs)
  const media = join(output,'episode_01.mp4')
  await writeFile(media,'video fixture')
  await writeFile(join(docs,'guide.md'),'guide')
  await writeFile(join(profile,'credentials.json'),'private')
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('native','codex','native:codex','{}')")
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('private','antigravity','managed',?)",JSON.stringify({source:profile}))
  const projectId = await workspace.handle('createProject', {name:'Project', folders:[project,docs]})
  const chatId = workspace.createChat(partial({kind:'agent', provider:'codex', projectId}))
  const scope = {chatId,botId,allowWorkspaceAbsolute:true}
  const read = (path: string) => workspace.handle('panelRead', {...scope,path})
  const target = (path: string) => workspace.panel.resolveFileTarget({chatId, botId, path})
  await assert.rejects(read(media), /当前会话/)
  workspace.db.transaction(() => workspace.prepareMessage({chatId,recipients:[botId],text:'@Bot show the video'},{}))
  const file = await read(media)
  assert.equal(file.previewKind,'video')
  assert.ok(file.src)
  assert.equal(file.editable,false)
  assert.equal((await read(join(docs,'guide.md'))).content,'guide')
  await assert.rejects(read('guide.md'))
  let revealed
  mutable(workspace).revealProjectDirectory = (path: string) => { revealed = path }
  await workspace.handle('panelReveal', {...scope,path:media})
  assert.equal(revealed,media)
  assert.deepEqual(await target(media),{absolute:media, isDirectory:false, size:13})
  assert.equal((await target(project)).isDirectory,true)
  assert.equal((await target(output)).isDirectory,true)
  const primary = (path: string) => workspace.panel.resolveFileTarget({chatId,botId:'agent:codex',path})
  assert.equal((await primary(media)).absolute,media)
  assert.equal((await primary('guide.md')).absolute,join(docs,'guide.md'))
  await symlink(profile,join(output,'account'),'dir')
  await symlink(join(profile,'credentials.json'),join(output,'link.md'))
  for (const forbidden of [profile,join(profile,'credentials.json'),join(output,'account','credentials.json'),join(output,'link.md')]) {
    await assert.rejects(read(forbidden))
    await assert.rejects(target(forbidden))
  }
  await rm(docs,{recursive:true})
  await symlink(profile,docs,'dir')
  await assert.rejects(target(join(docs,'credentials.json')))
  await assert.rejects(primary(join(docs,'credentials.json')))
  await assert.rejects(primary('credentials.json'))
  // Removing the sidebar project keeps the original chat's working directory.
  await workspace.handle('removeProject',{projectId})
  assert.equal((await target(media)).absolute,media)
  await rm(project,{recursive:true})
  await symlink(profile,project,'dir')
  await assert.rejects(primary('credentials.json'))
  await assert.rejects(target(join(project,'credentials.json')))
})

test('explicit file links open sibling Antigravity scratch projects read-only, without exposing account data', async t => {
  const { workspace, botId, temp } = await fixture(t)
  const profile = join(temp,'.gemini')
  const scratch = join(profile,'antigravity','scratch')
  const project = join(scratch,'video')
  const other = join(scratch,'source guide')
  const doc = join(other,'ch03-agent-loop.md')
  for (const dir of [project, other, join(other,'.git'), join(profile,'antigravity','scratch-copy')])
    await mkdir(dir,{recursive:true})
  await writeFile(doc,'# Agent Loop')
  await writeFile(join(other,'.git','config'),'private')
  await writeFile(join(profile,'antigravity','scratch-copy','config'),'private')
  await writeFile(join(profile,'credentials.json'),'private')
  await symlink(profile, join(other,'redirect'), 'dir')
  await symlink(join(profile,'credentials.json'),join(other,'link.md'))
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('native','codex','native:codex','{}')")
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('private','antigravity','managed',?)",JSON.stringify({source:profile}))
  const projectId = await workspace.handle('createProject',{name:'Video', folders:[project]})
  const chatId = workspace.createChat(partial({kind:'agent',provider:'codex',projectId}))
  workspace.db.transaction(() => workspace.prepareMessage({chatId,recipients:[botId],text:'@Bot show the guide'},{}))
  for (const author of [botId, 'agent:codex']) {
    const scope = {chatId, botId:author, allowWorkspaceAbsolute:true}
    const read = (path: string) => workspace.handle('panelRead',{...scope,path})
    const menu = (path: string) => workspace.panel.resolveFileTarget({...scope,path})
    const file = await read(doc)
    assert.equal(file.content,'# Agent Loop')
    assert.equal(file.editable,false)
    assert.equal(file.resolvedDir,other)
    assert.equal((await menu(doc)).absolute,doc)
    await assert.rejects(workspace.handle('panelSave',{...scope,path:doc,content:'edit',revision:file.revision} as Payload<'panelSave'>))
    for (const path of [join(other,'redirect','credentials.json'),join(other,'link.md'),join(other,'.git','config'),
      join(profile,'credentials.json'), join(profile,'antigravity','scratch-copy','config')]) {
      await assert.rejects(read(path))
      await assert.rejects(menu(path))
    }
  }
  const relative = await workspace.handle('panelRead',{chatId,botId:'agent:codex',path:'../source guide/ch03-agent-loop.md',allowWorkspaceAbsolute:true})
  assert.equal(relative.content,'# Agent Loop')
  assert.equal(relative.editable,false)
})

test('file menu targets resolve directories and app bundles but reject symlinks and unauthorized scopes', async t => {
  const { workspace, cwd, botId } = await fixture(t)
  const chatId = workspace.snapshot().chats[0]!.id
  const resolve = (path: string, params?: { botId: string; }) => workspace.panel.resolveFileTarget({chatId,botId,path,...params})
  await mkdir(join(cwd,'BoTeam.app'))
  await mkdir(join(cwd,'.git'))
  await symlink(join(cwd,'BoTeam.app'),join(cwd,'alias'))
  assert.equal((await resolve('BoTeam.app')).isDirectory,true)
  assert.equal((await resolve(cwd)).absolute,cwd)
  await assert.rejects(resolve('alias'))
  await assert.rejects(resolve('.git'))
  await assert.rejects(resolve(join(workspace.root,'workspace.sqlite3')))
  await assert.rejects(resolve('BoTeam.app',{botId:'stranger'}),/当前会话/)
})

test('a guest can follow a link into the bound chat worktree but not a sibling managed checkout', async t => {
  const { workspace, botId } = await fixture(t)
  const worktrees = join(workspace.root, 'worktrees')
  const project = join(worktrees,'chat-demo','repo')
  const other = join(worktrees,'chat-other','repo')
  for (const folder of [project,other]) {
    await mkdir(folder,{recursive:true})
    await writeFile(join(folder,'notes.md'),'checkout')
  }
  const projectId = await workspace.handle('createProject', {name:'Worktree',folders:[project]})
  const owner = await workspace.handle('createBot', {name:'Owner',accountId:'account'})
  const chatId = await workspace.handle('createChat',{kind:'group',name:'Project',members:[owner],projectId})
  workspace.db.transaction(() => workspace.prepareMessage({chatId,mentionedBotIds:[botId],text:'@Bot show the file'},{}))
  const read = (folder: string) => workspace.handle('panelRead',{chatId,botId,path:join(folder,'notes.md'),allowWorkspaceAbsolute:true})
  assert.equal((await read(project)).content,'checkout')
  await assert.rejects(read(other))
})

test('ordinary chat file links are resolved under the author of the reply', async t => {
  const { workspace, botId, cwd } = await fixture(t)
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('native','codex','native:codex','{}')")
  const projectId = await workspace.handle('createProject', {name:'Project', folders:[cwd]})
  const chatId = workspace.createChat(partial({kind:'agent', provider:'codex', projectId}))
  const { homePath } = await workspace.handle('botFiles', {id:botId})
  await writeFile(join(homePath,'answer.md'), 'guest output')
  await writeFile(join(cwd,'answer.md'), 'project output')
  await writeFile(join(cwd,'project-only.md'), 'project only')
  const read = (actor: string, path: string) => workspace.handle('panelRead', {chatId, botId:actor, path, allowWorkspaceAbsolute:true})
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
  const open = (botId: string) => workspace.handle('panelRead',{chatId,botId,path:'answer.md'})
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
  for (const method of ['panelSave','panelFiles','panelTerminalStart'] as const)
    await assert.rejects(fixtureCommand(workspace,method,{chatId,botId:guest,path:'answer.md',content:'edit'}))
})

test('a draft can use its project workspace before the first message creates the chat', async t => {
  const { temp, workspace, botId } = await fixture(t)
  const folder = join(temp, 'draft-project')
  await mkdir(folder)
  const projectId = await workspace.handle('createProject', { name: '草稿项目', folders: [folder] })
  const draft = { id: crypto.randomUUID(), kind: 'direct' as const, members: [botId], projectId }
  const panel = { draft, botId, expectedProjectCwd: folder }
  const external = join(temp, 'external.md')
  await writeFile(external, '外部草稿参考')
  for (const scope of [panel, {}]) {
    const preview = await workspace.handle('panelRead', {...scope, path:external, allowWorkspaceAbsolute:true})
    assert.equal(preview.content, '外部草稿参考')
    assert.equal(preview.editable, false)
  }
  await workspace.handle('panelSave', { ...panel, path: 'notes.md', content: '草稿内容' } as Payload<'panelSave'>)
  assert.equal((await workspace.panel.resolveFileTarget({...panel,path:'notes.md'})).absolute,join(folder,'notes.md'))
  await assert.rejects(workspace.panel.resolveFileTarget({...panel,path:'notes.md',expectedProjectCwd:temp}),/工作目录已更改/)
  assert.equal(workspace.db.get('SELECT id FROM chats WHERE id=?', draft.id), undefined)
  assert.equal(await readFile(join(folder, 'notes.md'), 'utf8'), '草稿内容')
  const { chatId } = await workspace.handle('sendDraft', { draft, recipients: [botId], text: '读取笔记' } as Payload<'sendDraft'>)
  const loaded = await workspace.handle('panelRead', { chatId, botId, path: 'notes.md' })
  assert.equal(loaded.content, '草稿内容')
})

test('Git changes include staged, unstaged and new text and use literal subdirectory paths', async t => {
  const { call, cwd, temp } = await fixture(t)
  assert.equal((await call('panelChanges')).repo, null)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: temp })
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
  assert.equal(result.files.find(f => f.path === 'new.txt')!.added, 2)
  assert.match((await call('panelDiff', { path: 'tracked[1].txt' })).diff, /\+three/)
  assert.match((await call('panelDiff', { path: 'tracked[1].txt' })).diff, /-one/)
  assert.match((await call('panelDiff', { path: 'new.txt' })).diff, /\+without newline/)
})

test('shell keeps cwd between commands, interrupts foreground work and closes by session id', { skip: process.platform === 'win32' }, async t => {
  const { call, cwd } = await fixture(t)
  const { id } = await call('panelTerminalStart', { cols: 90, rows: 33 })
  const readUntil = async (regex: RegExp) => {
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

async function waitForTerminal<T>(read: () => T | Promise<T>, condition: (state: T) => boolean) {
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
  mutable(workspace.accounts).locate = async () => partial<NativeLocation>({bin})
  const chatId = await workspace.handle('createLocalAgentTerminal', {provider:'aider'})
  const call = <K extends WorkspaceCommand>(name: K, extra: Partial<Payload<K>> = {}) => fixtureCommand(workspace, name, {chatId, ...extra})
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
  for (let i = 0; i < 31; i++) terminals.sessions.set('shell-' + i, partial({scope:'[]', retained:false, exited:true}))
  const recent = {scope:'["old"]', retained:true, exited:false}
  terminals.sessions.set('old', partial(recent))
  const start = (options = {}) => terminals.start('["new"]', cwd, options,
    partial<PanelProgram>({command:process.execPath, args:['-e', ''], retain:true}))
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
  mutable(workspace).closeWindowChatTerminals = (id: string, options) => windowTerminals.closeChat(id, options)
  const bin = join(temp, 'archive-cli')
  await writeFile(bin, '#!/bin/sh\nexec sleep 60\n', {mode:0o755})
  mutable(workspace.accounts).locate = async () => partial<NativeLocation>({bin})
  const chatId = await workspace.handle('createLocalAgentTerminal', {provider:'aider'})
  const local = <K extends WorkspaceCommand>(method: K, args: Partial<Payload<K>> = {}) => fixtureCommand(workspace, method, {chatId, ...args})
  const inWindow = <K extends WorkspaceCommand>(method: K, args: Partial<Payload<K>> = {}) => fixtureCommand(workspace, method, {chatId, ...args}, {terminals:windowTerminals})
  const first = await local('panelAgentStart')
  const second = await inWindow('panelAgentStart')
  const shell = await inWindow('panelTerminalStart')
  await assert.rejects(inWindow('panelTerminalStop', {id:shell.id}), /智能体/)
  const firstProcess = workspace.panel.terminals.sessions.get(first.id)!
  const secondProcess = windowTerminals.sessions.get(second.id)!
  const located = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  mutable(workspace.accounts).locate = async () => { located.resolve(); await resume.promise; return partial<NativeLocation>({bin}) }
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
  const add = (name: string, directory = '') => workspace.handle('createBot', { accountId: 'account', name, cwd: directory })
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
  assert.equal(await workspace.panel.directory({ chatId, botId: choices[1]!.botId }), threadDir)
  await assert.rejects(stat(managed), { code: 'ENOENT' })
  await assert.rejects(workspace.handle('chatDirectories', { chatId: 'gone' }), /会话/)
})

test('member delivery shows committed files, overlap and working edits separately, never guesses a missing base',async t=>{
  const {workspace:ws,botId,cwd}=await fixture(t)
  const peer=await ws.handle('createBot',{name:'Peer',cwd,accountId:'account'})
  const projectId=await ws.handle('createProject',{name:'Delivery',folders:[cwd]})
  const chatId=await ws.handle('createChat',{kind:'group',name:'Delivery',members:[botId,peer],projectId})
  const git=(dir:string,...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8'}).trim()
  const commit=(dir:string)=>git(dir,'-c','user.name=Test','-c','user.email=test@example.test','-c','commit.gpgSign=false','commit','-qm','delivery')
  git(cwd,'init','-q')
  await writeFile(join(cwd,'old.txt'),'old\n')
  git(cwd,'add','.')
  commit(cwd)
  const first=await ensureMemberWorktree(ws,{chatId,botId,sourceCwd:cwd})
  const second=await ensureMemberWorktree(ws,{chatId,botId:peer,sourceCwd:cwd})
  assert.ok(first&&second)
  const path='[交付] data.txt'
  git(first.cwd,'rm','-q','old.txt')
  await writeFile(join(first.cwd,path),'committed\n')
  git(first.cwd,'add','.')
  commit(first.cwd)
  await writeFile(join(second.cwd,path),'peer local\n')
  const scope={chatId,botId}
  const list=await ws.handle('panelChanges',scope)
  assert.deepEqual(list.files,[])
  const comparison=list.comparison
  assert.ok(comparison?.files)
  assert.equal(comparison.base,first.baseCommit)
  assert.equal(comparison.head,git(first.cwd,'rev-parse','HEAD'))
  assert.equal(comparison.added,1)
  assert.equal(comparison.removed,1)
  assert.deepEqual(comparison.files.map(r=>r.status).sort(),['A','D'])
  assert.deepEqual(comparison.files.find(r=>r.path===path)?.overlap,['Peer'])
  const reference={...scope,range:'committed' as const,revision:comparison.revision}
  assert.match((await ws.handle('panelDiff',{...reference,path})).diff,/\+committed/)
  assert.match((await ws.handle('panelDiff',{...reference,path:'old.txt'})).diff,/-old/)
  await assert.rejects(ws.handle('panelDiff',{...reference,path:'../outside'}))
  await assert.rejects(ws.handle('panelDiff',{...reference,path,revision:'forged'}))
  await writeFile(join(first.cwd,path),'working\n')
  const edits=await ws.handle('panelChanges',scope)
  assert.deepEqual(edits.files.map(f=>f.path),[path])
  assert.match((await ws.handle('panelDiff',{...scope,path})).diff,/\+working/)
  assert.doesNotMatch((await ws.handle('panelDiff',{...reference,path})).diff,/working/)
  git(first.cwd,'add','.')
  commit(first.cwd)
  await assert.rejects(ws.handle('panelDiff',{...reference,path}),/变化|刷新/)
  ws.db.run("UPDATE member_worktrees SET baseCommit='missing' WHERE chatId=? AND botId=?",chatId,botId)
  assert.equal((await ws.handle('panelChanges',scope)).comparison?.files,null)
  ws.db.run("DELETE FROM members WHERE chatId=? AND botId=?",chatId,botId)
  await assert.rejects(ws.handle('panelChanges',scope))
})
