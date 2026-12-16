import { mutable, partial } from './fixtures/partial.mts'
import { command as fixtureCommand } from './fixtures/commands.mts'
import type { WorkspaceCommand } from '../desktop/workspace-commands.mts'
import type { Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'
import { agentCatalog, agentsById } from '../shared/agent-catalog.mts'
import { openAgentMode, surfacePermission } from '../shared/agent-preferences.mts'
import { localAgentAdapters } from '../desktop/adapters/local-agents.mts'
import { installationCommand } from '../desktop/agent-terminal.mts'

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'boteam-agent-settings-'))
  const bin = join(root,'fixture-cli')
  // Keep the child interactive so the test can leave and reattach to the same PTY.
  await writeFile(bin,'#!/bin/sh\nprintf "fixture-args=%s\\n" "$*"\nread answer\nprintf "answer=%s\\n" "$answer"\n',{mode:0o755})
  const options = {root, adapters:localAgentAdapters, locate:async (provider: string) => ({bin:provider === 'aider' || provider === 'grok' ? bin : null,source:homedir()})}
  let app = new Workspace(partial(options))
  t.after(async () => { await app.close(); await rm(root,{recursive:true,force:true}) })
  return {get app(){return app}, restart:async () => {await app.close(); app = new Workspace(partial(options))}}
}

test('unreadable saved agent settings keep the workspace usable without granting full permission', async t => {
  const {app} = await workspace(t)
  for (const value of ['{','null','{"agents":null}','{"permission":"invalid"}','{"agents":{"codex":"bad"}}']) {
    app.db.run("UPDATE settings SET value=? WHERE key='local-agent-settings'", value)
    const settings = app.snapshot().agentSettings
    assert.equal(settings.permission,'ask')
    assert.deepEqual(settings.agents,{})
    assert.equal(app.db.get("SELECT value FROM settings WHERE key='local-agent-settings'")!.value,value)
  }
  await app.handle('setAgentSettings',{permission:'native'})
  assert.equal(app.snapshot().agentSettings.permission,'native')
})

test('agent defaults, provider overrides and captured chat permissions survive restart',async t => {
  const fixture = await workspace(t)
  const {app} = fixture
  const set = (p: Payload<'setAgentSettings'>) => app.handle('setAgentSettings',p)
  const initial = app.snapshot()
  assert.equal(initial.agentSettings.permission,'full')
  assert.equal(openAgentMode('aider',initial.agentSettings),'terminal')
  assert.equal(openAgentMode('grok',initial.agentSettings),'chat')
  const rows = await app.handle('detectAgents')
  assert.equal(rows.length,agentCatalog.length)
  assert.deepEqual(rows.filter(row=>row.bin).map(row=>row.provider).sort(),['aider','grok'])
  const botId = 'agent:grok'
  const first = await app.handle('createAgentChat',{provider:'grok'})
  await set({permission:'ask',openMode:'terminal',defaultAgent:'grok'})
  await set({provider:'grok',openMode:'chat',permission:'native'})
  const second = await app.handle('createAgentChat',{provider:'grok'})
  await set({provider:'grok',permission:null,openMode:null})
  const third = await app.handle('createAgentChat',{provider:'grok'})
  assert.deepEqual([first,second,third].map(id=>app.composer.read(id,app.scopeActor({chatId:id})).permission),['full','native','ask'])
  await set({permission:'full'})
  const fork = await app.handle('forkChat',{chatId:third})
  assert.equal(app.composer.read(fork,app.scopeActor({chatId:fork})).permission,'ask')
  await assert.rejects(set({provider:'aider',openMode:'chat'}))
  await assert.rejects(set({provider:'grok',permission:'not-a-mode'}))
  await assert.rejects(set({provider:'__proto__',enabled:true}))
  await set({permission:'auto',autoFallback:'native'})
  assert.equal(surfacePermission(agentsById.grok!,app.snapshot().agentSettings,'chat'),'native')
  await set({autoFallback:'full'})
  assert.equal(surfacePermission(agentsById.grok!,app.snapshot().agentSettings,'chat'),'full')
  await set({provider:'grok',enabled:false})
  assert.equal(app.snapshot().agentSettings.defaultAgent,null)
  await assert.rejects(app.handle('createAgentChat',{provider:'grok'}),/启用/)
  await assert.rejects(app.handle('send',{chatId:third,recipients:[botId],text:'test'}),/启用/)
  await fixture.restart()
  assert.equal(fixture.app.snapshot().agentSettings.autoFallback,'full')
  assert.equal(fixture.app.composer.read(third,fixture.app.scopeActor({chatId:third})).permission,'ask')
})

test('a terminal-only agent launches its selected native arguments in a retained interactive PTY',async t => {
  const {app} = await workspace(t)
  const botId = 'agent:aider'
  await assert.rejects(app.handle('createAgentChat',{provider:'aider'}),/CLI/)
  await app.handle('setAgentSettings',{permission:'full'})
  const chatId = await app.handle('createLocalAgentTerminal',{provider:'aider'})
  assert.equal(app.snapshot().chats.find(c=>c.id===chatId)!.openMode,'terminal')
  await assert.rejects(app.handle('forkChat',{chatId}),/终端/)
  await app.handle('setAgentSettings',{permission:'ask'})
  const base = {botId,chatId}
  const session = await app.handle('panelAgentStart',base)
  const again = await app.handle('panelAgentStart',base)
  assert.equal(again.id,session.id)
  const transport = <K extends WorkspaceCommand>(operation: K, payload: Partial<Payload<K>> = {}) => fixtureCommand(app, operation, {...base,id:session.id,...payload})
  await transport('panelTerminalInput',{input:'hello\r'})
  let last
  const deadline = Date.now()+6000
  do {
    last = await transport('panelTerminalRead',{offset:0})
    if (!last.exited) await new Promise(resolve=>setTimeout(resolve,20))
  } while (!last.exited && Date.now()<deadline)
  assert.equal(last.code,0)
  assert.match(last.output,/fixture-args=--yes-always/)
  assert.match(last.output,/answer=hello/)
  await assert.rejects(app.handle('send',{chatId,recipients:[botId],text:'test'}),/终端/)
  await transport('panelTerminalClose')
})

test('installation uses catalog recipes exclusively',()=> {
  assert.throws(()=>installationCommand('unknown','install'))
  assert.throws(()=>installationCommand('claude','custom script' as 'install'))
  assert.throws(()=>installationCommand('aider','install'))
  if (process.platform !== 'win32') assert.equal(installationCommand('claude','update').args.at(-1),agentsById.claude!.update)
})

test('upgrading an onboarded workspace with no remaining accounts keeps approval prompts',async t => {
  const fixture = await workspace(t)
  fixture.app.db.run("INSERT OR REPLACE INTO settings VALUES ('onboarded','yes')")
  fixture.app.db.run("DELETE FROM settings WHERE key='local-agent-settings'")
  await fixture.restart()
  assert.equal(fixture.app.snapshot().agentSettings.permission,'ask')
})

test('switching to automatic approval preserves previous choices on agents without a reviewer',async t => {
  const {app} = await workspace(t)
  const set = (p: Payload<'setAgentSettings'>) => app.handle('setAgentSettings',p)
  await set({permission:'ask'})
  await set({provider:'grok',permission:'full'})
  let settings = await set({permission:'auto'})
  assert.equal(surfacePermission(agentsById.opencode!,settings,'chat'),'ask')
  assert.equal(surfacePermission(agentsById.grok!,settings,'chat'),'full')
  assert.equal(surfacePermission(agentsById.cursor!,settings,'terminal'),'auto')
  assert.equal(surfacePermission(agentsById.cursor!,settings,'chat'),'ask')
  settings = await set({autoFallback:'native'})
  assert.equal(surfacePermission(agentsById.grok!,settings,'chat'),'native')
  settings = await set({permission:'full'})
  assert.equal(surfacePermission(agentsById.grok!,settings,'chat'),'native')
})

test('managed CLIs can open their own local terminal before importing an account',async t => {
  const {app} = await workspace(t)
  const {bin} = await app.accounts.locate('aider')
  mutable(app.accounts).locate = async () => partial({bin})
  await app.handle('setAgentSettings',{provider:'claude',permission:'ask'})
  const chatId = await app.handle('createLocalAgentTerminal',{provider:'claude'})
  assert.equal(app.snapshot().accounts.length,0)
  assert.equal(app.snapshot().chats.find(chat=>chat.id===chatId)!.openMode,'terminal')
  const {id,cwd} = await app.handle('panelAgentStart',{chatId})
  assert.equal(app.chatDirectories(chatId)[0]!.directory,join(app.root,'workspaces',chatId))
  assert.ok(cwd.endsWith(chatId))
  await app.handle('panelTerminalInput',{chatId,id,input:'done\r'})
  const deadline = Date.now()+6000
  let output
  do {
    output = await app.handle('panelTerminalRead',{chatId,id})
    if (!output.exited) await new Promise(resolve=>setTimeout(resolve,20))
  } while (!output.exited && Date.now()<deadline)
  assert.match(output.output,/fixture-args=--permission-mode default/)
  assert.equal(output.code,0)
})
