import type { ScopedChanges } from '../shared/workspace-updates.mts'
import type { CommandCall, CommandName, CommandRequest, CommandResult } from '../shared/ipc.mts'
import { workspaceHistory } from './workspace-snapshot.mts'
import { createViewQueries } from './queries/views.mts'
import type { AgentUpdates } from './agent-updates.mts'
import type { Workspace } from './workspace.mts'
import type { WindowContext, WindowHandlers } from './workspace-types.mts'
import { writeFile } from 'node:fs/promises'
import { webLinkUrl } from '../shared/web-link.mts'
import { agentsById } from '../shared/agent-catalog.mts'
import { profileLoginScope, startProfileLogin } from './provider-profile-login.mts'
import { installationCommand } from './agent-terminal.mts'
import { BotCloudSettings } from './bot-cloud-settings.mts'
import { botShareLink, prepareBotShare, readBotTemplate, writeBotTemplate } from './bot-sharing.mts'
import { platformById } from '../shared/channel-catalog.mts'
import { chatOpenTargets, openChatDirectory } from './chat-open-targets.mts'
import { chatText, requireChat } from './chat-transfer.mts'
import { errorCode } from './errors.mts'
import { showFileMenu } from './file-context-menu.mts'
import { releaseHtmlPreview, stageHtmlPreview } from './preview-protocol.mts'
import { secretClipboard } from './window-clipboard.mts'
import { codexReset } from './codex-reset.mts'
import { pluginWindowCommands } from './plugins/window.mts'
import { createDataCommands } from './window-data.mts'
import type { WorkspaceCommand } from './workspace-commands.mts'

// Commands without a workspace handler must be implemented by the window.
// These three adapt an internal result to the public IPC contract.
type Maintenance = 'botRunPatrol' | 'botRunTidy'
type WindowCommand = Exclude<CommandName, WorkspaceCommand> | 'snapshot' | Maintenance
interface Options {
  workspace: Workspace
  host: typeof import('electron')
  feed: {readonly revision?: number; orderRevision?(chatId:string):number; scoped?(since: number): ScopedChanges | 'unknown' | 'gap'; read(since?: number, sections?: boolean): CommandResult<'snapshot'>}
  updates: AgentUpdates
  openLink: (url: string) => void
  openWindow: (chatId: string) => void
  busyForRestore: () => boolean
}

function requireLink(raw: string) {
  const url = webLinkUrl(raw)
  if (!url) throw new Error('请选择有效的 HTTP 或 HTTPS 网页链接。')
  return url
}

export function createWindowCommands({workspace, host, feed, updates, openLink, openWindow, busyForRestore}: Options) {
  const {clipboard, dialog, shell} = host
  const views = createViewQueries({
    db: workspace.db, updates, project: scope => workspace.snapshot(scope),
    turns: scope => workspaceHistory(workspace,scope),
    revision: () => feed?.revision ?? 0, scoped: feed?.scoped, orderRevision:feed?.orderRevision,
    member: (chatId,botId) => workspace.composer.member(chatId,botId),
  })
  const secrets = secretClipboard(clipboard)
  const data = createDataCommands(workspace, host, busyForRestore)
  const botCloud = new BotCloudSettings(workspace)
  const installationScope = (provider: string) => JSON.stringify(['installation', provider])

  async function maintenance(run: Promise<unknown>) {
    try {
      await run
      return {ok: true}
    } catch (error) {
      // Recorded failures are already visible in the schedule. Surface transport errors.
      if (errorCode(error) === 'MAINTENANCE_RECORDED') return {ok: false}
      throw error
    }
  }

  const handlers: Partial<WindowHandlers<CommandName>> = {
    ...data.commands,
    ...pluginWindowCommands(workspace,dialog,()=>data.restoring),
    snapshot: (_, p) => feed.read(p.since, p.sections === true),
    readViews: (context, p) => views.readViews(context,p),
    readHistory: (_, p) => views.readHistory(p),
    readPanel: (_, p) => views.readPanel(p),
    findMessages: (_, p) => views.findMessages(p),
    checkAgentVersions: (_, p) => updates.checkVersions(p),
    agentUpdateLog: (_, p) => updates.read(p.provider),
    agentOpenGuide(_, {provider}) {
      const agent = agentsById[provider]
      if (!agent) throw new Error('请选择有效的智能体。')
      return shell.openExternal(agent.homepage)
    },
    manageAgentInstallation({terminals}, p) {
      if (p.action === 'update') return updates.start(p.provider)
      const program = installationCommand(p.provider, p.action)
      return terminals.start(installationScope(p.provider), program.cwd, p, program)
    },
    startProfileLogin({terminals}, p) {
      return workspace.accountOperation(startProfileLogin(workspace,terminals,p))
    },
    profileLoginTerminal({terminals}, p) {
      if (!['panelTerminalRead', 'panelTerminalInput', 'panelTerminalResize', 'panelTerminalClose', 'panelTerminalInterrupt'].includes(p.operation))
        throw new Error('未知的终端操作。')
      return terminals.handle(p.operation,profileLoginScope(p.provider),p)
    },
    agentInstallationTerminal({terminals}, p) {
      if (!['panelTerminalRead', 'panelTerminalInput', 'panelTerminalResize', 'panelTerminalClose', 'panelTerminalInterrupt'].includes(p.operation))
        throw new Error('未知的终端操作。')
      return terminals.handle(p.operation, installationScope(p.provider), p)
    },
    channelOpenGuide(_, {id, destination, region}) {
      if (destination === 'slackApp') {
        const app = workspace.db.get<{appId: string; teamId: string}>('SELECT appId,teamId FROM channel_slack_apps WHERE channel=?', id)
        if (!app) throw new Error('该 Slack 应用尚未连接。')
        return shell.openExternal('https://slack.com/app_redirect?' + new URLSearchParams({app: app.appId, team: app.teamId}))
      }
      const url = id === 'feishu' && region === 'lark' ? 'https://open.larksuite.com/app' : platformById(id).guide
      if (!url) throw new Error('该平台没有设置指南。')
      return shell.openExternal(url)
    },
    stageHtmlPreview: (context, p) => stageHtmlPreview(p.html, context),
    releaseHtmlPreview: (context, p) => releaseHtmlPreview(p.url, context),
    copyConnectorSecret: (_, p) => secrets.copy(p.text),
    botPeerCopyOffer() {
      const offer = workspace.peers.ticket
      if (!offer || offer.expiresAt <= Date.now()) throw new Error('访问链接已失效，请创建新链接。')
      return clipboard.writeText(offer.link)
    },
    botCloudReceive: (_, p) => botCloud.receive(p.link, p.serviceOrigin),
    botCloudConnect: (_, p) => botCloud.connect(p),
    botCloudDisconnect: () => botCloud.disconnect(),
    botCloudStatus: (_, p) => botCloud.client().status(workspace.bot(p.id).id),
    botCloudPublish: (_, p) => botCloud.client().publish(workspace, p),
    botCloudStop: (_, p) => botCloud.client().stop(workspace.bot(p.id).id, p.expected),
    async botCloudCopy(_, p) {
      const {share} = await botCloud.client().status(workspace.bot(p.id).id)
      if (!share) throw new Error('此分享链接已停止。')
      return clipboard.writeText(share.url)
    },
    claimBotImport(context) {
      const template = context.botImport
      context.botImport = null
      return template
    },
    async botShareCopy(_, p) {
      await clipboard.writeText(botShareLink(prepareBotShare(workspace, p)))
      return true
    },
    async botShareExport({window}, p) {
      const template = prepareBotShare(workspace, p)
      const safeName = template.name.replace(/[<>:"/\\|?*]/g, '_')
      const result = await dialog.showSaveDialog(window, {
        title: p.language === 'en' ? 'Export bot template' : '导出 Bot 分享文件',
        defaultPath: safeName + '.boteambot', filters: [{name: 'BoTeam Bot', extensions: ['boteambot']}],
      })
      if (result.canceled || !result.filePath) return false
      await writeBotTemplate(result.filePath, template)
      return true
    },
    async botShareImport({window}, p) {
      const result = await dialog.showOpenDialog(window, {
        title: p.language === 'en' ? 'Choose a bot template' : '选择 Bot 分享文件',
        properties: ['openFile'], filters: [{name: 'BoTeam Bot', extensions: ['boteambot']}],
      })
      return result.canceled || !result.filePaths[0] ? null : readBotTemplate(result.filePaths[0])
    },
    copyBotPath: (_, p) => clipboard.writeText(workspace.botProfiles.home(workspace.bot(p.id).id)),
    async copyMessageText(_, {text}) {
      if (typeof text !== 'string' || !text.length) throw new Error('没有可复制的消息文本。')
      if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) throw new Error('单次最多可复制 4 MB 的消息文本。')
      await clipboard.writeText(text)
      return true
    },
    copyProfileSummary(_, {text}) {
      if (typeof text !== 'string' || text.length > 2000) throw new Error('个人资料摘要无效。')
      return clipboard.writeText(text)
    },
    botRunPatrol: (context, p) => maintenance(workspace.handle('botRunPatrol', p, context)),
    botRunTidy: (context, p) => maintenance(workspace.handle('botRunTidy', p, context)),
    async panelOpenEditor(page, p) {
      const revision = page.documentRevision
      const chat = page.viewedChatId
      if (typeof p.path !== 'string' || !p.path || p.path.length>4096 || p.path.includes('\0')) return null
      // Resolve a workspace-relative file exactly as for the file list. Only
      // an enabled, verified system editor may be the default on a normal click.
      const file = await workspace.panel.resolveFileTarget({...p, allowWorkspaceAbsolute:false})
      if (workspace.closed || data.restoring || page.window.isDestroyed() ||
          revision!==page.documentRevision || chat!==page.viewedChatId) throw new Error('窗口已切换，请重新选择文件。')
      const target = workspace.plugins.runtime.fileTargets(page,file).find(item=>item.preferred)
      return target?.open() ?? null
    },
    panelFileMenu: (page, p) => {
      const revision=page.documentRevision
      const chat=page.viewedChatId
      const live=()=> !workspace.closed && !data.restoring && !page.window.isDestroyed() &&
        revision===page.documentRevision && chat===page.viewedChatId
      return showFileMenu(workspace.panel,page.window,p,host,file=>{
        if (!live()) return []
        return workspace.plugins.runtime.fileTargets(page,file,p.language).map(target=>({label:target.label,document:target.document,open:()=>{
          if (!live()) throw new Error('窗口已切换，请重新选择文件。')
          return target.open()
        }}))
      })
    },
    chatOpenTargets: () => chatOpenTargets(),
    loginLink: ({window},p)=>workspace.accounts.loginLink(p,window,secrets.copy),
    codexReset({window}, p) {
      return workspace.accountOperation(codexReset(workspace,p,async(offer,organization)=>{
        const tr = (zh:string,en:string) => p.language === 'en' ? en : zh
        const account = [offer.email,organization,tr('工作区','Workspace')+' …'+offer.workspaceSuffix].filter(Boolean).join(' · ')
        const answer = await dialog.showMessageBox(window,{
          type:'warning', defaultId:0, cancelId:0,
          buttons:[tr('取消','Cancel'),tr('使用 1 次','Use one reset')],
          message:tr('使用 1 次 Codex 额度重置？','Use one Codex reset?'),
          detail:account+'\n\n'+tr('该账户当前有 '+offer.count+' 次重置机会。确认后将消耗 1 次，无法撤销。仅恢复提供商允许重置的额度。',
            'This account has '+offer.count+' reset(s) available. Using one cannot be undone and only restores eligible limits.'),
        })
        return answer.response===1 && !window.isDestroyed()
      }))
    },
    openExternalLink: (_, p) => shell.openExternal(requireLink(p.url)),
    copyWebLink: (_, p) => clipboard.writeText(requireLink(p.url)),
    openChatLink: (_, p) => openLink(p.url),
    openChatWindow(_, p) {
      openWindow(requireChat(workspace.db, p.chatId).id)
    },
    async showChatDirectory(_, p) {
      requireChat(workspace.db, p.chatId)
      await openChatDirectory('finder', await workspace.panel.directory(p), shell)
    },
    async openChatDirectory(_, p) {
      requireChat(workspace.db, p.chatId)
      await openChatDirectory(p.target, await workspace.panel.directory(p), shell)
    },
    async copyChat(_, p) {
      const chat = requireChat(workspace.db, p.chatId)
      const text = p.format === 'cwd' ? await workspace.panel.directory(p) : chatText(workspace.db, chat, p.format)
      return clipboard.writeText(text)
    },
    async shareChat({window}, {chatId, x, y}): Promise<CommandResult<'shareChat'>> {
      const chat = requireChat(workspace.db, chatId)
      const text = chatText(workspace.db, chat, 'text')
      if (process.platform === 'darwin') {
        const options = {window}
        if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y))
          Object.assign(options, {x: Math.round(x), y: Math.round(y)})
        new host.ShareMenu({texts: [text]}).popup(options)
        return 'menu'
      }
      const filename = chat.name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 100) || 'BoTeam'
      const saved = await dialog.showSaveDialog(window, {
        title: '导出聊天', defaultPath: filename + '.md', filters: [{name: 'Markdown', extensions: ['md']}],
      })
      if (saved.canceled || !saved.filePath) return 'cancelled'
      await writeFile(saved.filePath, text, {mode: 0o600})
      return 'saved'
    },
  } satisfies WindowHandlers<WindowCommand>

  function handleWindow<K extends CommandName>(context: WindowContext, [method, payload]: CommandCall<K>) {
    return handlers[method]?.(context, payload)
  }

  function isWindowCall(call: CommandCall): call is CommandCall<WindowCommand> {
    return Object.hasOwn(handlers, call[0])
  }

  async function invoke(context: WindowContext, ...request: CommandRequest) {
    const [method, payload = {}] = request
    if (typeof method !== 'string' || !payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('不支持的工作台操作。')
    const call = [method, payload] as CommandCall
    if (isWindowCall(call)) return handleWindow(context, call)
    return workspace.handle(...call, context)
  }
  return {invoke, get revision() { return feed?.revision ?? 0 }, get restoring() { return data.restoring }, clearSecrets: secrets.clear}
}
