import { isSystemAccount } from './auth-errors.mjs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { delimiter, dirname } from 'node:path'
import { agentsById, terminalLaunch } from './agent-catalog.mjs'
import { localAgentEnv, nativeEnv } from './native.mjs'
import { readAgentSettings } from './agent-settings.mjs'

export async function agentTerminalCommand(workspace, chatId, botId) {
  const row = workspace.db.get(`SELECT tc.permission,tc.localProvider,m.botId FROM agent_terminal_chats tc
    LEFT JOIN members m ON m.chatId=tc.chatId LEFT JOIN chat_organization o ON o.chatId=tc.chatId
    WHERE tc.chatId=? AND coalesce(o.archived,0)=0`,chatId)
  if (!row || (row.localProvider ? botId != null && botId !== 'agent:' + row.localProvider : row.botId !== (botId || null))) throw new Error('请选择可用的智能体终端会话。')
  const account = row.botId && workspace.db.account(workspace.bot(row.botId).accountId)
  const agent = agentsById[row.localProvider || account?.provider]
  if (!agent || readAgentSettings(workspace.db).agents[agent.id]?.enabled === false) throw new Error('此智能体已停用。')
  if (account && !isSystemAccount(account) && account.status !== 'ready') throw new Error(account.reason || '请先完成本机账号绑定。')
  const { bin, tmuxBin } = await workspace.accounts.locate(agent.id,undefined,{systemDefault:!account || isSystemAccount(account)})
  if (!bin) throw new Error(agent.label + ' 的 CLI 未安装。')
  const teamPanes = agent.id === 'claude-agent-teams' && Boolean(tmuxBin)
  const { args, env } = terminalLaunch(agent.id,row.permission,{teamPanes})
  if (account && agent.managedLogin && !isSystemAccount(account)) {
    if (workspace.accounts.updating.has(account.id)) throw new Error('账号正在更新。')
    return workspace.adapters[account.provider].terminal({account:{...account,bin},args,signal:workspace.lifetime.signal})
  }
  // Native-profile tools use the same environment as the user's local CLI.
  const childEnv = localAgentEnv(bin,env)
  if (teamPanes) {
    delete childEnv.TMUX
    delete childEnv.TMUX_PANE
    // Claude invokes tmux by name for its teammates. Include a fallback-discovered
    // tmux even when the graphical login shell did not provide its install directory.
    const tmuxDir = dirname(tmuxBin)
    if (!childEnv.PATH.split(delimiter).includes(tmuxDir)) childEnv.PATH += delimiter + tmuxDir
    // Set the option after new-session has attached the PTY. Detach and PTY close
    // both end this private server, including any teammate panes still running.
    return { command:tmuxBin, env:childEnv, args:[
      '-L', 'boteam-' + randomUUID(), '-f', '/dev/null',
      'new-session', '-s', 'team', '--', bin, ...args, ';', 'set-option', '-s', 'exit-unattached', 'on',
    ] }
  }
  return {command:bin,args,env:childEnv}
}

export function installationCommand(provider, action) {
  if (!Object.hasOwn(agentsById,provider) || !['install','update'].includes(action)) throw new Error('安装操作无效。')
  const recipe = agentsById[provider][action]
  if (process.platform === 'win32' || !recipe) throw new Error('请按照此智能体的官方指南安装或更新。')
  // Only catalog-owned shell recipes reach the interpreter. No renderer text is interpolated.
  return {command:'/bin/bash', args:['-o','pipefail','-lc',recipe], cwd:homedir(), env:nativeEnv()}
}
