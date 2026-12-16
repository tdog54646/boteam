import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { agentCatalog, agentsById, terminalLaunch } from '../shared/agent-catalog.mts'
import { localAgentAdapters } from '../desktop/adapters/local-agents.mts'
import { discoverySources, localAgentEnv, locate } from '../desktop/native.mts'
import { agentTerminalCommand } from '../desktop/agent-terminal.mts'
import { structuredCliLaunch } from '../desktop/adapters/structured-cli.mts'
import { Workspace } from '../desktop/workspace.mts'

test('the local inventory covers each built-in provider and registers every native launch binding', () => {
  assert.equal(agentCatalog.length, 44)
  assert.equal(Object.keys(agentsById).length, agentCatalog.length)
  assert.equal(agentCatalog.filter(agent => agent.chat).length, 22)
  assert.deepEqual(agentCatalog.filter(agent => !agent.managedLogin).map(agent => agent.id), Object.keys(localAgentAdapters))
  for (const agent of agentCatalog) {
    assert.match(agent.homepage, /^https:\/\//)
    assert.ok(agent.terminalPermissions.includes('native'))
    assert.equal(terminalLaunch(agent.id).command, agent.command)
    if (agent.chat) assert.ok(agent.chatPermissions.includes('native'))
  }
  assert.throws(() => terminalLaunch('constructor'), /无法识别/)
})

test('foreign permission presets leave unsupported terminals on their native policy', () => {
  assert.deepEqual(terminalLaunch('cursor', 'auto').args, ['--auto-review'])
  assert.deepEqual(terminalLaunch('grok', 'auto').args, [])
  assert.deepEqual(terminalLaunch('goose', 'full').env, { GOOSE_MODE: 'auto' })
  assert.deepEqual(terminalLaunch('goose', 'ask').env, {})
  assert.deepEqual(terminalLaunch('continue', 'full').args, ['--allow', '*'])
  assert.deepEqual(terminalLaunch('kiro', 'full').args, ['chat','--tui','--trust-all-tools'])
  assert.deepEqual(terminalLaunch('rovo', 'native').args, ['rovodev','run'])
  assert.deepEqual(terminalLaunch('claude-agent-teams', 'ask'), {
    command: 'claude', args: ['--teammate-mode','in-process','--permission-mode','default'],
    env: { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' },
  })
  assert.deepEqual(terminalLaunch('codex','ask').args, ['-a','on-request','-s','read-only','-c','approvals_reviewer=user'])
  assert.deepEqual(agentsById.pi!.chatPermissions, ['native'])
  assert.deepEqual(agentsById.cursor!.chatPermissions, ['native','ask','full'])
})

test('discover, import and reuse the installed native CLI without copying user credentials', async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-native-agent-'))
  const dir = join(root, 'bin'), bin = join(dir, 'acli')
  await mkdir(dir)
  await writeFile(bin, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const oldPath = process.env.PATH
  process.env.PATH = dir + delimiter + oldPath
  const ws = new Workspace({root, adapters: localAgentAdapters, locate, discoverySources})
  t.after(async () => {
    process.env.PATH = oldPath
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  await assert.rejects(locate('rovo', dir), /原生配置/)
  const [candidate] = await ws.accounts.detect({ provider: 'rovo' })
  assert.deepEqual([candidate!.bin, candidate!.source, candidate!.identity, candidate!.loginState],
    [bin, homedir(), 'native:rovo', 'native'])
  const [id] = await ws.accounts.import({ candidateIds: [candidate!.candidateId] })
  assert.equal(await ws.agentLaunchAccount('rovo'),id)
  assert.equal(ws.snapshot().bots.length,0)
  assert.equal(ws.db.account(id!).source, homedir())
  assert.equal(ws.db.account(id!).managed, false)
  await assert.rejects(ws.accounts.login({provider:'rovo'}), /原生登录命令/)
  await chmod(bin, 0o600)
  if (process.platform !== 'win32')
    await assert.rejects(ws.accounts.import({candidateIds:[candidate!.candidateId]}), /重新检测/)
})

test('terminal and ACP children find the Node installed alongside a discovered NVM CLI', { skip:process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam-agent-node-'))
  const gui = join(root, 'gui'), runtime = join(root, 'nvm', 'versions', 'node', 'v24.0.0', 'bin')
  const saved = { PATH:process.env.PATH, ELECTRON_RUN_AS_NODE:process.env.ELECTRON_RUN_AS_NODE,
    COPILOT_ALLOW_ALL:process.env.COPILOT_ALLOW_ALL, NVM_DIR:process.env.NVM_DIR }
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, {force:true,recursive:true})
  })
  await mkdir(gui)
  await mkdir(runtime, {recursive:true})
  await writeFile(join(gui, 'node'), '#!/bin/sh\nexit 42\n', {mode:0o700})
  await symlink(process.execPath, join(runtime, 'node'))
  const bin = join(runtime, 'acli')
  await writeFile(bin, '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', {mode:0o700})
  Object.assign(process.env, { PATH:gui, ELECTRON_RUN_AS_NODE:'1', COPILOT_ALLOW_ALL:'1', NVM_DIR:join(root,'nvm') })
  const host = { db:{get:(sql: string, ..._args: unknown[]) => sql.includes('agent_terminal_chats') ? {permission:'native',localProvider:'rovo',botId:null} : undefined},
    accounts:{locate:async () => ({bin})} }
  const terminal = await agentTerminalCommand(partial(host), 'local', null, () => undefined, process.cwd()) as import('../desktop/panel-terminals.mts').PanelProgram
  const chat = structuredCliLaunch('copilot', 'ask', {account:partial<import('../desktop/adapters/types.mts').AgentAccount>({bin})})
  for (const launch of [terminal,chat]) {
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, undefined)
    assert.deepEqual(JSON.parse(execFileSync(bin, launch.args, {env:launch.env}).toString()), launch.args)
  }
  assert.equal(terminal.env.COPILOT_ALLOW_ALL, '1')
  assert.equal(chat.env.COPILOT_ALLOW_ALL, undefined)
  assert.equal(localAgentEnv(join(runtime, 'node')).PATH!.split(delimiter)[0], gui)
  await rm(join(runtime, 'node'))
  assert.equal(localAgentEnv(bin).PATH!.split(delimiter)[0], gui)
})
