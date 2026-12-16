import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { agentTerminalCommand } from '../desktop/agent-terminal.mts'
import { locate } from '../desktop/native.mts'
import { PanelTerminals } from '../desktop/panel-terminals.mts'

const host = (located: {bin: string | null, tmuxBin?: string | null}) => ({
  accounts: { locate: async () => located },
  db: { get: (sql: string, ..._args: unknown[]) => sql.includes('agent_terminal_chats')
    ? { permission:'full', localProvider:'claude-agent-teams', botId:null } : undefined },
})

test('Claude Teams preserves the chosen permissions in native panes and the in-process fallback', async () => {
  const bin = '/Application Support/claude', tmuxBin = '/usr/local/bin/tmux'
  const bare = await agentTerminalCommand(partial(host({bin})), 'chat', null, () => undefined, process.cwd()) as import('../desktop/panel-terminals.mts').PanelProgram
  assert.equal(bare.command, bin)
  assert.deepEqual(bare.args, ['--teammate-mode','in-process','--dangerously-skip-permissions'])
  const pane = await agentTerminalCommand(partial(host({bin,tmuxBin})), 'chat', null, () => undefined, process.cwd()) as import('../desktop/panel-terminals.mts').PanelProgram
  const next = await agentTerminalCommand(partial(host({bin,tmuxBin})), 'chat', null, () => undefined, process.cwd()) as import('../desktop/panel-terminals.mts').PanelProgram
  assert.equal(pane.command, tmuxBin)
  assert.equal(pane.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS, '1')
  assert.equal(pane.env.TMUX, undefined)
  assert.notEqual(pane.args[1], next.args[1])
  assert.deepEqual(pane.args.slice(pane.args.indexOf(bin), pane.args.indexOf(';')),
    [bin,'--teammate-mode','tmux','--dangerously-skip-permissions'])
})

test('the Teams PTY runs its local CLI and reaps its private tmux on detach and close', {skip:process.platform === 'win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'boteam teams '))
  const bin = join(root, 'claude'), originalPath = process.env.PATH
  const terminals = new PanelTerminals(), servers: (() => void)[] = []
  t.after(async () => {
    terminals.close()
    for (const stop of servers) stop()
    process.env.PATH = originalPath
    await rm(root, {recursive:true, force:true})
  })
  await writeFile(bin, '#!/bin/sh\nif [ "$2" = "tmux" ]; then tmux split-window -d /bin/sleep 90; fi\nprintf "TEAM_READY"\nexec /bin/sleep 90\n', {mode:0o700})
  process.env.PATH = root + delimiter + originalPath
  const located = await locate('claude-agent-teams')
  assert.equal(located.bin, bin)
  const launch = async () => await agentTerminalCommand(partial(host(located)), 'chat', null, () => undefined, root) as import('../desktop/panel-terminals.mts').PanelProgram
  await writeFile(join(root, '.tmux.conf'), 'set-option -g status-left USER-CONFIG\n')
  const scope = JSON.stringify(['chat'])
  async function until(check: () => boolean) {
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (check()) return
      await delay(40)
    }
    assert.fail('Timed out waiting for the native terminal')
  }
  async function start() {
    const program = await launch()
    program.env.HOME = root
    const { id } = terminals.start(scope, root, {}, program)
    const read = () => terminals.handle('panelTerminalRead', scope, {id})!
    const tmux = (...args: string[]) => execFileSync(located.tmuxBin!, ['-L',program.args[1]!, ...args],
      {env:program.env, stdio:['ignore','pipe','pipe'], encoding:'utf8'}).trim()
    if (located.tmuxBin) servers.push(() => { try { tmux('kill-server') } catch {} })
    await until(() => {
      const {output,exited} = read()
      assert.equal(exited, false, output)
      return output.includes('TEAM_READY')
    })
    return {id, read, tmux}
  }
  const one = await start()
  if (!located.tmuxBin) {
    terminals.handle('panelTerminalClose', scope, {id:one.id})
    return
  }
  const two = await start()
  const panes = (session: typeof one) => session.tmux('list-panes','-F','#{pane_pid}').split('\n').map(Number)
  const firstPanes = panes(one), secondPanes = panes(two)
  assert.equal(firstPanes.length, 2)
  assert.equal(secondPanes.length, 2)
  assert.notEqual(one.tmux('show-options','-gv','status-left'), 'USER-CONFIG')
  assert.equal(one.tmux('show-options','-sv','exit-unattached'), 'on')
  const stopped = (session: typeof one) => { try { session.tmux('has-session'); return false } catch { return true } }
  const gone = (pid: number) => { try { process.kill(pid,0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' } }
  one.tmux('detach-client','-s','team')
  await until(() => one.read().exited && stopped(one) && firstPanes.every(gone))
  assert.deepEqual(panes(two), secondPanes)
  terminals.handle('panelTerminalClose', scope, {id:two.id})
  await until(() => stopped(two) && secondPanes.every(gone))
  assert.equal(await readFile(join(root, '.tmux.conf'), 'utf8'), 'set-option -g status-left USER-CONFIG\n')
})
