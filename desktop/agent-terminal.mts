import type { TerminalSession } from '../shared/panel-commands.mts'
import type { Actor } from './workspace-types.mts'
import type { ActorDirectory, ChatParticipants, WorkspaceResources } from './workspace-resources.mts'
import type { Accounts } from './accounts.mts'
import type { ChatActivity, ChatTerminals } from './chat-management.mts'
import type { ClaudeTerminalSync } from './claude-terminal-sync.mts'
import type { ChatCreation } from '../shared/chat-commands.mts'
import type { AgentScope } from './adapters/types.mts'
import { isSystemAccount } from '../shared/auth-errors.mts'
import { realpath } from 'node:fs/promises'
import { requireIdleChats } from './chat-management.mts'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { delimiter, dirname } from 'node:path'
import { agentsById, terminalLaunch } from '../shared/agent-catalog.mts'
import { localAgentEnv, nativeEnv } from './native.mts'
import { watchAccountTerminal, resumeClaudeTerminal, type TerminalHost } from './account-terminals.mts'
import { checkProfile, privateProfile, profileEnvironment } from './provider-profiles.mts'
import { accountProvider, isManagedProvider } from '../shared/provider-accounts.mts'
import { selectedAccount, readProviderAccounts } from './provider-accounts.mts'
import { readAgentSettings } from './agent-settings.mts'
import { releaseTerminalProgram, type PanelProgram, type TerminalContinuation } from './panel-terminals.mts'

type TerminalBinding = Pick<WorkspaceResources, 'db' | 'threadEdits'> & {
  nativeContext(input: {chatId: string; botId: string}): AgentScope & {bot: Actor & {planMode?: boolean}; permission: string}
}
type TerminalCreation = TerminalBinding & ChatActivity & ChatTerminals & Pick<ActorDirectory, 'chatBot'> &
  Pick<WorkspaceResources, 'notify'> & {insertChat(id: string, input: ChatCreation): void}
export type AgentTerminalContext = TerminalBinding & TerminalHost & ChatActivity & Pick<ActorDirectory, 'bot'> &
  Pick<ChatParticipants, 'chatDirectory'> & Pick<WorkspaceResources, 'bindingRevisions' | 'adapters' | 'lifetime'> & {
    accounts: Pick<Accounts, 'locate' | 'updating' | 'terminals' | 'serialize'>
    claudeTerminalSync: Pick<ClaudeTerminalSync, 'start'>
  }

const chatTerminalPermission: Record<string, string> = {default:'ask',edits:'accept-edits'}

const sessionIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export function createBotTerminal(workspace: TerminalCreation, sourceChatId: string) {
  const db = workspace.db
  const id = db.transaction(() => {
    const source = db.get<{ botId: string }>(`SELECT m.botId FROM chats c JOIN members m ON m.chatId=c.id
      LEFT JOIN chat_organization o ON o.chatId=c.id
      WHERE c.id=? AND c.kind='direct' AND coalesce(o.archived,0)=0
      AND NOT EXISTS (SELECT 1 FROM agent_terminal_chats t WHERE t.chatId=c.id)`, sourceChatId)
    if (!source) throw new Error('请选择一个可用的 Claude Bot 单聊。')
    const bot = workspace.chatBot(source.botId)
    if (db.account(bot.accountId).provider !== 'claude') throw new Error('请选择 Claude Bot。')
    const scope = workspace.nativeContext({chatId:sourceChatId,botId:bot.id})
    const {cwd,threadId} = scope
    if (threadId) {
      if (!sessionIdPattern.test(threadId)) throw new Error('聊天的 Claude 原生会话标识无效。')
      const existing = db.get<{ chatId: string }>(`SELECT t.chatId FROM agent_terminal_chats t
        LEFT JOIN chat_organization o ON o.chatId=t.chatId
        WHERE t.sourceChatId=? AND t.sourceThreadId=? AND coalesce(o.archived,0)=0`,sourceChatId,threadId)
      if (existing) {
        const id = existing.chatId
        // Reopening from the chat reuses the live PTY or discards its exited screen.
        if (!workspace.threadEdits.get(sourceChatId+'/'+bot.id)?.terminalChatId) {
          requireIdleChats(workspace,[sourceChatId])
          workspace.panel.terminals.closeChat(id,{retainedOnly:true})
          workspace.closeWindowChatTerminals?.(id,{retainedOnly:true})
        }
        return id
      }
    }
    requireIdleChats(workspace,[sourceChatId])
    if (!threadId && db.get('SELECT 1 FROM messages WHERE chatId=? LIMIT 1',sourceChatId))
      throw new Error('这段聊天没有可恢复的 Claude 原生会话记录。')
    const id = randomUUID()
    workspace.insertChat(id,{kind:'direct',members:[bot.id],terminal:true})
    if (threadId) db.run('UPDATE agent_terminal_chats SET sourceChatId=?,sourceThreadId=?,transcriptChecked=1 WHERE chatId=?',sourceChatId,threadId,id)
    db.run('INSERT INTO chat_projects(chatId,projectId,cwd) VALUES(?,(SELECT projectId FROM chat_projects WHERE chatId=?),?)',id,sourceChatId,cwd)
    db.run('UPDATE chats SET name=? WHERE id=?',bot.name+' · Claude Code',id)
    db.run('DELETE FROM chat_title_requests WHERE chatId=?',id)
    return id
  })
  workspace.notify()
  return id
}

export async function agentTerminalCommand(workspace: AgentTerminalContext, chatId: string, botId: string | null | undefined,
  retained: () => TerminalSession | undefined, cwd: string, resume?:TerminalContinuation): Promise<PanelProgram | {session: TerminalSession}> {
  const row = workspace.db.get<{ permission: string; localProvider: string | null; sourceChatId: string | null; sourceThreadId: string | null; botId: string | null }>(`SELECT tc.permission,tc.localProvider,tc.sourceChatId,tc.sourceThreadId,m.botId FROM agent_terminal_chats tc
    LEFT JOIN members m ON m.chatId=tc.chatId LEFT JOIN chat_organization o ON o.chatId=tc.chatId
    WHERE tc.chatId=? AND coalesce(o.archived,0)=0`,chatId)
  if (!row || (row.localProvider ? botId != null && botId !== 'agent:' + row.localProvider : row.botId !== (botId || null))) throw new Error('请选择可用的智能体终端会话。')
  let bot: Actor | null = row.botId ? workspace.bot(row.botId) : null
  const provider = row.localProvider === 'claude-agent-teams' ? 'claude' : row.localProvider && accountProvider(row.localProvider)
  const account = bot ? workspace.db.account(bot.accountId) : provider ? selectedAccount(workspace.db,provider) : null
  const revision = account && workspace.bindingRevisions?.get(account.id)
  const agent = agentsById[row.localProvider || account?.provider || '']
  if (!agent || readAgentSettings(workspace.db).agents[agent.id]?.enabled === false) throw new Error('此智能体已停用。')
  const { bin:located, tmuxBin, source } = await workspace.accounts.locate(agent.id,undefined,{systemDefault:!account || isSystemAccount(account)})
  if (Boolean(row.sourceChatId) !== Boolean(row.sourceThreadId)) throw new Error('无法核对终端关联的原生会话。')
  if (!row.sourceChatId) {
    const session = retained?.()
    if (session) return {session}
  }
  if (account && !isSystemAccount(account) && (account.status !== 'ready' || account.loginState === 'signed-out'))
    throw new Error(account.reason || '请先完成本机账号绑定。')
  const profile = privateProfile(account)
  const bin = profile ? account.bin : located
  if (!bin) throw new Error(agent.label + ' 的 CLI 未安装。')
  if (profile) await checkProfile(account.provider,account.source)
  function checkBinding() {
    const active = bot ? workspace.bot(bot.id).accountId : provider ? selectedAccount(workspace.db,provider)?.id : undefined
    if (active !== account?.id || (account && workspace.bindingRevisions?.get(account.id) !== revision))
      throw new Error('终端启动期间账户已更改，请重新打开。')
  }
  if (provider) checkBinding()
  const teamPanes = agent.id === 'claude-agent-teams' && Boolean(tmuxBin)
  let permission = row.permission
  let release
  if (row.sourceChatId) {
    if (!bot || !account || !row.sourceThreadId) throw new Error('无法核对终端关联的原生会话。')
    const seed = workspace.chatDirectory(row.sourceChatId,bot)
    const canonical = await realpath(seed)
    const scope = workspace.nativeContext({chatId:row.sourceChatId,botId:bot.id})
    if (!sessionIdPattern.test(row.sourceThreadId) || scope.threadId !== row.sourceThreadId ||
        scope.account.id !== account.id || agent.id !== 'claude' || scope.cwd !== seed || canonical !== cwd ||
        workspace.db.get('SELECT 1 FROM chat_organization WHERE chatId=? AND archived=1',row.sourceChatId))
      throw new Error('关联的 Claude 会话或工作目录已变化，请从原聊天重新打开终端。')
    const session = retained?.()
    if (session) return {session}
    if (workspace.db.get("SELECT 1 FROM tasks WHERE chatId=? AND botId=? AND status='quota' LIMIT 1",row.sourceChatId,bot.id))
      throw new Error('请先停止等待额度恢复的聊天任务，再从终端接续。')
    bot = scope.bot
    permission = scope.bot.planMode ? 'plan' : chatTerminalPermission[scope.permission] || scope.permission
    const key = row.sourceChatId+'/'+bot.id
    if (workspace.threadEdits.get(key)?.terminalChatId) throw new Error('此 Claude 会话的终端已在其他窗口打开。')
    requireIdleChats(workspace,[row.sourceChatId])
    const hold = {chatId:row.sourceChatId,botId:bot.id,accountId:account.id,terminalChatId:chatId}
    workspace.threadEdits.set(key,hold)
    const unlock = () => { if (workspace.threadEdits.get(key) === hold) workspace.threadEdits.delete(key) }
    try { release = await workspace.claudeTerminalSync.start(chatId,hold,unlock) }
    catch (error) { unlock(); throw error }
  }
  const { args, env } = terminalLaunch(agent.id,permission,{teamPanes})
  if (profile) {
    Object.assign(env,profileEnvironment(account.provider,account.source,bin))
    if (account.provider==='opencode' && !args.includes('--standalone')) args.push('--standalone')
  }
  if (row.sourceThreadId) args.push('--resume',row.sourceThreadId)
  if (permission === 'plan') args.push('--permission-mode','plan')
  const claudeId = row.localProvider==='claude' ? randomUUID() : undefined
  if (claudeId) args.push('--session-id',claudeId)
  if (resume && (resume.provider!==provider || resume.cwd!==cwd || resume.accountId!==(account?.id || null)))
    throw new Error('终端账户或目录已更改，请重新启动终端。')
  const tracking = provider==='antigravity' || provider==='codex' && readProviderAccounts(workspace.db).automatic
  const resumeLimit = resume?.turn && tracking
    ? {source:resume.source,session:resume.session,turn:resume.turn,
      ...(provider==='antigravity' && {automatic:resume.automatic && readProviderAccounts(workspace.db).automatic})}
    : undefined
  if (resume && claudeId) args.push(...await resumeClaudeTerminal(resume,cwd,account?.id || null))
  let handoff:PanelProgram['handoff']
  const hooks = provider && isManagedProvider(provider) && workspace.accounts.terminals
    ? watchAccountTerminal(workspace,{provider,chatId,cwd,account,source:account?.source || source,claudeId,handoff:()=>handoff}) : {}
  if (hooks.onExit) release = hooks.onExit
  let managed: PanelProgram | undefined
  if (account && (agent.managedLogin || agent.id === 'claude-agent-teams') && !isSystemAccount(account)) {
    let program
    try {
      if (workspace.accounts.updating.has(account.id)) throw new Error('账号正在更新。')
      const adapter = workspace.adapters[account.provider]
      if (!adapter?.terminal) throw new Error('此原生工具不支持终端会话。')
      program = await adapter.terminal({account:{...account,bin},bot:bot || {},args,cwd,signal:workspace.lifetime.signal,
        ...(tracking && {trackUsage:true}),...(resumeLimit && {resumeLimit})})
      handoff=program.handoff
      checkBinding()
      managed = {...program,...hooks,env:{...program.env,...env},onExit:release}
      if (!teamPanes) return managed
    } catch (error) {
      await releaseTerminalProgram({ close: program?.close, onExit: release })
      throw error
    }
  }
  if (bot && agent.id === 'claude' && bot.model) args.push('--model',bot.model)
  if (bot && agent.id === 'claude' && bot.effort) args.push('--effort',bot.effort)
  // Native-profile tools use the same environment as the user's local CLI.
  const childEnv = managed?.env || (profile ? env : localAgentEnv(bin,env))
  if (teamPanes && tmuxBin) {
    delete childEnv.TMUX
    delete childEnv.TMUX_PANE
    // Claude invokes tmux by name for its teammates. Include a fallback-discovered
    // tmux even when the graphical login shell did not provide its install directory.
    const tmuxDir = dirname(tmuxBin)
    if (!childEnv.PATH?.split(delimiter).includes(tmuxDir)) childEnv.PATH += delimiter + tmuxDir
    // Set the option after new-session has attached the PTY. Detach and PTY close
    // both end this private server, including any teammate panes still running.
    return { ...managed, ...hooks, command:tmuxBin, env:childEnv, args:[
      '-L', 'boteam-' + randomUUID(), '-f', '/dev/null',
      'new-session', '-s', 'team', '--', bin, ...args, ';', 'set-option', '-s', 'exit-unattached', 'on',
    ] }
  }
  return {command:bin,args,env:childEnv,...hooks,onExit:release}
}

export function installationCommand(provider: string, action: 'install' | 'update') {
  const agent = agentsById[provider]
  if (!agent || !['install','update'].includes(action)) throw new Error('安装操作无效。')
  const recipe = agent[action]
  if (process.platform === 'win32' || !recipe) throw new Error('请按照此智能体的官方指南安装或更新。')
  // Only catalog-owned shell recipes reach the interpreter. No renderer text is interpolated.
  return {command:'/bin/bash', args:['-o','pipefail','-lc',recipe], cwd:homedir(), env:nativeEnv()}
}
