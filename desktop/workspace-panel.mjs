import { agentTerminalCommand } from './agent-terminal.mjs'
import { saveBotProfileDocument } from './bot-files.mjs'
import { botHomesRoot } from './bot-home-storage.mjs'
import { protectedNativePaths } from './codex-permissions.mjs'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { localPath, panelFiles, panelRead, panelSave, resolveWorkspaceFilePath } from './panel-files.mjs'
import { panelChanges, panelDiff } from './panel-git.mjs'
import { PanelTerminals } from './panel-terminals.mjs'
import { sendSideChat } from './side-chats.mjs'
import { chatProjectCwd, draftProjectCwd } from './projects.mjs'
import { resolveMemberWorktree } from './member-worktrees.mjs'

const sessionUuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const fileTarget = Symbol('fileTarget')
const contains = (root, path) => path === root || path.startsWith(root + sep)

// Antigravity stores user projects alongside private account state. Only
// recognize the workspace subtree of a profile, never a "scratch" folder
// found deeper inside a session, a credential store or a redirected alias.
function isScratchProject(root, target, accounts) {
  const gemini = basename(root) === '.gemini' ? root
    : basename(root) === 'antigravity' && basename(dirname(root)) === '.gemini' ? dirname(root)
    : accounts.some(a => a.provider === 'antigravity' && a.source === root) ? join(root, '.gemini') : null
  if (!gemini) return false
  const scratch = join(gemini, 'antigravity', 'scratch')
  if (!target.startsWith(scratch + sep)) return false
  const parts = relative(scratch, target).split(sep)
  return parts.length >= 2 && !parts.some(part => /^\.(?:gemini|claude|codex|ssh|gnupg)$/i.test(part))
}

export class WorkspacePanel {
  constructor(workspace) {
    this.workspace = workspace
    this.writes = new Map()
    this.pendingWrites = new Map()
    this.terminals = new PanelTerminals()
  }

  chatPreviewScopes(chatId, actorId, guest) {
    if (!chatId) return { extraRoots: [], allowedFiles: [] }
    const db = this.workspace.db
    const lineage = []
    const seenChats = new Set()
    let cur = chatId
    while (cur && !seenChats.has(cur) && lineage.length < 16) {
      seenChats.add(cur)
      lineage.push(cur)
      cur = db.get('SELECT sourceChatId FROM chat_forks WHERE chatId=?', cur)?.sourceChatId
    }

    const extraRootSet = new Set()
    const allowedFileSet = new Set()

    for (const id of lineage) {
      if (!guest) {
        for (const item of this.workspace.chatDirectories(id)) {
          if (item?.directory && (!actorId || item.botId === actorId)) extraRootSet.add(item.directory)
        }
        for (const row of db.all(
          `SELECT pf.path FROM chat_projects cp JOIN project_folders pf ON pf.projectId=cp.projectId
           WHERE cp.chatId=? ORDER BY pf.position`,
          id,
        )) {
          if (row?.path) extraRootSet.add(row.path)
        }
      }

      const threadRows = db.all(
        `SELECT t.threadId, a.provider, json_extract(a.info, '$.source') AS source
         FROM threads t JOIN accounts a ON a.id=t.accountId
         WHERE t.chatId=? AND (t.botId=? OR (? IS NULL AND EXISTS
           (SELECT 1 FROM members m WHERE m.chatId=t.chatId AND m.botId=t.botId)))`,
        id, actorId, actorId,
      )
      for (const row of threadRows) {
        if (
          row?.provider === 'antigravity' &&
          typeof row.source === 'string' &&
          row.source &&
          sessionUuid.test(row.threadId || '')
        ) {
          extraRootSet.add(join(row.source, '.gemini', 'antigravity-cli', 'brain', row.threadId))
        }
      }

      const taskRows = db.all(
        `SELECT t.events, a.provider, json_extract(a.info, '$.source') AS source
         FROM tasks t LEFT JOIN accounts a ON a.id=t.accountId
         WHERE t.chatId=? AND (t.botId=? OR (? IS NULL AND EXISTS
           (SELECT 1 FROM members m WHERE m.chatId=t.chatId AND m.botId=t.botId)))`,
        id, actorId, actorId,
      )
      for (const task of taskRows) {
        const source = typeof task?.source === 'string' ? task.source : ''
        let events = []
        try {
          events = JSON.parse(task.events || '[]')
        } catch {
          continue
        }
        for (const ev of events) {
          if (!ev) continue
          if (task.provider === 'antigravity' && source) {
            const childId = ev.agent?.nativeThreadId
            if (sessionUuid.test(childId || '')) {
              extraRootSet.add(join(source, '.gemini', 'antigravity-cli', 'brain', childId))
            }
            const parts = typeof ev.agent?.id === 'string' ? ev.agent.id.split(':') : []
            if (parts[0] === 'agy' && sessionUuid.test(parts[1] || '')) {
              extraRootSet.add(join(source, '.gemini', 'antigravity-cli', 'brain', parts[1]))
            }
          }
          if (task.provider === 'claude' && source) {
            const plansDir = join(source, 'plans')
            const candidates = [
              ev.path,
              ...(Array.isArray(ev.files) ? ev.files.map(f => f?.path) : []),
            ]
            for (const p of candidates) {
              if (
                typeof p === 'string' &&
                isAbsolute(p) &&
                p.startsWith(plansDir + sep) &&
                /\.md$/i.test(p)
              ) {
                allowedFileSet.add(p)
              }
            }
          }
        }
      }
    }

    return { extraRoots: [...extraRootSet], allowedFiles: [...allowedFileSet] }
  }

  async canPreviewExternal(target, chatId, guest) {
    const app = this.workspace
    const canonical = path => realpath(path).catch(() => path)
    const [appRoot, homes] = await Promise.all([app.root, botHomesRoot(app.root)].map(canonical))
    const worktrees = join(appRoot,'worktrees')
    if (contains(homes,target) || (contains(appRoot,target) && !contains(worktrees,target))) return false
    const accounts = app.db.all('SELECT id FROM accounts').map(row => app.db.account(row.id))
    const protectedRoots = [worktrees, ...protectedNativePaths(app.root, accounts)].filter(path => contains(path, target))
    const memberRoots = guest ? await Promise.all(app.chatDirectories(chatId).map(item => canonical(item.directory))) : []
    // target's parent has already been canonicalized by resolveWorkspaceFilePath.
    // This only authorizes explicit read/menu actions, never directory listing,
    // editing or implicit filename searches in other projects.
    if (!memberRoots.some(path => contains(path, target)) &&
        protectedRoots.every(root => isScratchProject(root, target, accounts))) return true
    if (!chatId) return false

    // A guest or detached task keeps its own relative paths. An explicit link
    // may still point into the chat's project, e.g. a scratch project nested
    // inside ~/.gemini. Never grant the enclosing profile or a redirected root.
    const project = app.db.all(`SELECT cwd AS path FROM chat_projects WHERE chatId=? AND cwd IS NOT NULL
      UNION SELECT pf.path FROM chat_projects cp JOIN project_folders pf ON pf.projectId=cp.projectId
      WHERE cp.chatId=?`, chatId, chatId)
    for (const { path } of project) {
      if (path && contains(path, target) && protectedRoots.every(root => path.startsWith(root + sep)) &&
          await realpath(path).catch(() => null) === path) return true
    }
    return false
  }

  resolveFileTarget(p) {
    return this.handle(fileTarget, p)
  }

  projectCwd({ chatId, draft }) {
    return draft && !chatId ? draftProjectCwd(this.workspace.db, draft) : chatProjectCwd(this.workspace.db, chatId)
  }

  firstMember(chatId) {
    return this.workspace.db.get(`SELECT m.botId FROM members m JOIN bots b ON b.id=m.botId
      WHERE m.chatId=? ORDER BY b.archived,m.rowid LIMIT 1`, chatId)?.botId
  }

  async directory({ chatId, botId, draft, fileTaskId, botWorkspace }, guest) {
    const app = this.workspace
    if (botWorkspace) {
      app.bot(botId)
      return realpath(app.botProfiles.home(botId))
    }
    if (fileTaskId !== undefined) {
      if (!chatId || !botId || typeof fileTaskId !== 'string' || !sessionUuid.test(fileTaskId))
        throw new Error('请选择当前群成员的委派任务。')
      const child = app.db.get(`SELECT c.cwd FROM group_review_children c
        JOIN group_reviews r ON r.id=c.delegationId JOIN tasks t ON t.id=c.taskId
        WHERE c.taskId=? AND c.detachedSession=1 AND t.chatId=? AND t.botId=? AND r.chatId=t.chatId`,fileTaskId,chatId,botId)
      if (!child?.cwd) throw new Error('找不到该群成员的委派任务工作树。')
      const tree = await resolveMemberWorktree(app, {chatId, botId, parallel:true, expectedCwd:child.cwd})
      return tree.cwd
    }
    const managed = join(app.root, 'workspaces')
    let cwd
    if (guest) return realpath(app.botProfiles.home(guest.id))
    const chatRoot = async actor => {
      const directory = await app.ensureChatDirectory(chatId,actor)
      const resolved = await realpath(directory)
      if (directory !== resolved && directory === chatProjectCwd(app.db,chatId))
        throw new Error('来源文件夹已移动，请在项目中重新选择。')
      return resolved
    }
    if (chatId && app.db.get('SELECT 1 FROM agent_sessions WHERE chatId=?',chatId)) {
      const actor = app.scopeActor({chatId,botId})
      return chatRoot(actor)
    }
    if (chatId) {
      if (!app.db.get('SELECT 1 FROM chats WHERE id=?', chatId)) throw new Error('会话已不存在。')
      botId ||= this.firstMember(chatId)
      if (!app.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?', chatId, botId || null))
        throw new Error('该 Bot 不属于当前会话。')
      return chatRoot(app.bot(botId, true))
    } else if (draft) {
      const bot = app.scopeActor({botId:botId || draft.members?.[0],draft})
      return realpath(await app.ensureChatDirectory(null, bot, draft))
    } else if (botId) {
      const bot = app.bot(botId)
      cwd = bot.cwd || app.db.account(bot.accountId).cwd || join(managed, '.draft-' + botId)
    } else cwd = join(managed, '.draft')
    if (dirname(cwd) === managed) await mkdir(cwd, { recursive: true, mode: 0o700 })
    const resolved = await realpath(cwd).catch(() => null)
    if (!resolved || !(await stat(resolved)).isDirectory()) throw new Error('工作目录已不存在。')
    return resolved
  }

  async handle(method, p, terminals = this.terminals) {
    if (p.botWorkspace && (!p.botId || p.chatId || p.draft || p.fileTaskId ||
        !['panelFiles','panelSearch','panelRead','panelSave','panelReveal',fileTarget].includes(method)))
      throw new Error('请选择 Bot 工作区内的文件。')
    const scopeId = p.chatId || p.draft?.id
    const provider = p.chatId ? this.workspace.db.get('SELECT provider FROM agent_sessions WHERE chatId=?',p.chatId)?.provider
      : p.draft?.kind === 'agent' ? p.draft.provider : null
    const actorId = p.botId ?? (provider ? 'agent:' + provider : null)
    const outsideMembers = p.chatId && actorId && !provider &&
      !this.workspace.db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',p.chatId,actorId)
    let guest
    if (outsideMembers || (provider && actorId !== 'agent:' + provider)) {
      // Ordinary chats predate the guestMention flag. In a Bot chat only a
      // recorded guest turn grants read-only access to the author's output.
      if (!p.chatId || typeof actorId !== 'string' || p.fileTaskId ||
          !['panelRead','panelReveal','panelExistingFiles','panelChanges','panelDiff',fileTarget].includes(method) ||
          !this.workspace.db.get(`SELECT 1 FROM tasks WHERE chatId=? AND botId=?
            AND (?=1 OR json_extract(runSettings,'$.guestMention')=1) LIMIT 1`,p.chatId,actorId,provider ? 1 : 0))
        throw new Error('所选成员不属于当前会话。')
      guest = this.workspace.bot(actorId, true)
    }
    const scope = JSON.stringify([scopeId || '', actorId || '', p.fileTaskId || ''])
    if (['panelTerminalRead', 'panelTerminalInput', 'panelTerminalInterrupt', 'panelTerminalStop', 'panelTerminalResize', 'panelTerminalClose'].includes(method))
      return terminals.handle(method, scope, p)
    const initialCwd = this.projectCwd(p)
    if (p.expectedProjectCwd !== undefined && p.expectedProjectCwd !== initialCwd)
      throw new Error('聊天工作目录已更改，请重新打开工作区。')
    if (method === 'panelSideChatSend') return sendSideChat(this.workspace,p)
    const previewActorId = provider || guest ? actorId : null
    if (method === 'panelAgentStart')
      return terminals.openAgent(scope,() => this.run(method,p,terminals,scope,initialCwd,previewActorId,guest))
    if (method !== 'panelSave' || !scopeId) return this.run(method,p,terminals,scope,initialCwd,previewActorId,guest)
    const count = this.pendingWrites.get(scopeId) || 0
    this.pendingWrites.set(scopeId,count + 1)
    try { return await this.run(method,p,terminals,scope,initialCwd,previewActorId,guest) }
    finally {
      const remaining = this.pendingWrites.get(scopeId) - 1
      if (remaining) this.pendingWrites.set(scopeId,remaining)
      else this.pendingWrites.delete(scopeId)
    }
  }

  async run(method, p, terminals, scope, initialCwd, previewActorId, guest) {
    const generation = terminals.generation
    const root = await this.directory(p, guest)
    if (this.workspace.closed) throw new Error('工作台已关闭。')
    // Direct chats and the Files tab can resolve to the same Bot home.
    // Keep ordinary projects containing their own MEMORY.md independent.
    const profileOwner = async (directory, name) => {
      if (!/^(?:SOUL|MEMORY)\.md$/iu.test(name)) return
      if (p.botWorkspace && directory === root) return p.botId
      const id = p.botId || (p.chatId ? this.firstMember(p.chatId) : p.draft?.members?.[0])
      if (!id || id.startsWith('agent:')) return
      const folder = this.workspace.db.get('SELECT homeFolder FROM bot_profiles WHERE botId=?',id)?.homeFolder
      if (!folder) return
      const home = join(botHomesRoot(this.workspace.root), folder)
      if (directory === await realpath(home).catch(() => null)) return id
    }
    switch (method) {
      case 'panelFiles': return panelFiles(root, p, false)
      case 'panelSearch': return panelFiles(root, { query: p.query }, true)
      case 'panelExistingFiles': {
        // Inline code can be illustrative. Probe only relative files in the
        // author's own directory, without reading files or following aliases.
        if (!Array.isArray(p.paths) || p.paths.length > 64) return []
        const found = await Promise.all(p.paths.map(async path => {
          if (typeof path !== 'string' || !path || path.length > 240) return
          try {
            const absolute = localPath(root, path)
            if (await realpath(dirname(absolute)) === dirname(absolute) && (await lstat(absolute)).isFile()) return path
          } catch { /* Missing, inaccessible and unsafe paths remain plain code. */ }
        }))
        return found.filter(Boolean)
      }
      case 'panelRead':
      case fileTarget:
      case 'panelReveal': {
        const options = this.chatPreviewScopes(p.fileTaskId ? null : p.chatId, previewActorId, guest)
        options.allowWorkspaceAbsolute = method !== 'panelRead' || p.allowWorkspaceAbsolute === true
        options.allowDirectory = method === fileTarget
        if (!p.botWorkspace && options.allowWorkspaceAbsolute) {
          options.canPreviewExternal = target => this.canPreviewExternal(target, p.chatId, guest)
        }
        if (method === 'panelRead') {
          const file = await panelRead(root, p, {...options, makeThumbnail: this.workspace.makeThumbnail})
          const owner = await profileOwner(file.resolvedDir, file.name)
          if (owner) {
            const key = file.name.toLowerCase() === 'soul.md' ? 'soul' : 'memory'
            const files = this.workspace.botProfiles.writableFiles(owner)
            if (file.content !== files[key]) throw new Error('文件已被修改，请重新打开后查看。')
          }
          return guest ? { ...file, editable: false } : file
        }
        const { absolute } = await resolveWorkspaceFilePath(root, p.path, options)
        const info = await lstat(absolute).catch(error => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
          return null
        })
        if (!info) throw new Error('文件不存在，可能已移动或删除。')
        if (method === fileTarget) {
          if ((!info.isFile() && !info.isDirectory()) || await realpath(absolute) !== absolute)
            throw new Error('请选择普通文件或文件夹。')
          return { absolute, isDirectory: info.isDirectory(), size: info.size }
        }
        if (!info.isFile()) throw new Error('请选择普通文件。')
        await this.workspace.revealProjectDirectory?.(absolute)
        return true
      }
      case 'panelSave': {
        const name = localPath(root, p.path)
        const owner = await profileOwner(dirname(name), basename(name))
        if (owner) {
          const profile = saveBotProfileDocument(this.workspace.botProfiles.home(owner),basename(name),p,
            patch=>this.workspace.botProfiles.saveProfile(owner,patch))
          if (profile) { this.workspace.notify(); return profile }
        }
        const previous = this.writes.get(name) || Promise.resolve()
        const save = previous.catch(() => {}).then(() => panelSave(root, p))
        this.writes.set(name, save)
        try { return await save } finally { if (this.writes.get(name) === save) this.writes.delete(name) }
      }
      case 'panelChanges': return panelChanges(root, this.workspace.lifetime.signal)
      case 'panelDiff': return panelDiff(root, p, this.workspace.lifetime.signal)
      case 'panelAgentStart':
      case 'panelTerminalStart': {
        const program = method === 'panelAgentStart'
          ? await agentTerminalCommand(this.workspace,p.chatId,p.botId,() => terminals.retained(scope,p.restart),root) : null
        try {
          if (method === 'panelAgentStart' && (this.workspace.closed || p.botId && this.workspace.scopeActor(p,true).archived ||
            this.workspace.db.get('SELECT 1 FROM chat_organization WHERE chatId=? AND archived=1', p.chatId)))
            throw new Error('智能体终端已关闭。')
          if (p.chatId && !this.workspace.db.get('SELECT 1 FROM chats WHERE id=?', p.chatId))
            throw new Error('会话已不存在。')
          if (this.projectCwd(p) !== initialCwd)
            throw new Error('聊天工作目录已更改，请重新打开终端。')
          if (generation !== terminals.generation) throw new Error('终端视图已关闭。')
          return program?.session || terminals.start(scope, root, p, program && {...program,retain:true})
        } catch (error) {
          await program?.onExit?.()
          await program?.close?.()
          throw error
        }
      }
      default: throw new Error('不支持的工作区操作。')
    }
  }
}
