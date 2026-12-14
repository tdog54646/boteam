import { errorMessage } from './errors.mts'
import type { CommandArgs, CommandCall, CommandName, CommandResult } from '../shared/ipc.mts'
import { projectSnapshot, type Database } from './database.mts'
import type { WorkspaceResources } from './workspace-resources.mts'
import type { WorkspaceOptions } from './workspace-types.mts'
import type { PanelTerminals } from './panel-terminals.mts'
import type { ChatActivity, ChatTerminals } from './chat-management.mts'
import { randomUUID } from 'node:crypto'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'
import { listGitWorktrees } from './panel-git.mts'
import { protectedNativePaths } from './codex-permissions.mts'
import { redact } from './native.mts'
import { closeArchivedTerminal, insertSection, requireSection, requireIdleChats } from './chat-management.mts'

export { projectSnapshot }

type ProjectContext = ChatActivity & ChatTerminals & Pick<WorkspaceResources, 'lifetime' | 'root' | 'notify'> &
  Pick<WorkspaceOptions, 'hasWindowChatTerminal' | 'openProjectDirectory'> & {
    revealProjectDirectory?: WorkspaceOptions['revealProjectDirectory']
    chatDirectories(chatId: string): CommandResult<'chatDirectories'>
    panel: {pendingWrites: {has(chatId: string): boolean}; terminals: Pick<PanelTerminals, 'hasLiveChat'>}
  }

function canonicalFolder(path: string) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0'))
    throw new Error('请选择本机文件夹的绝对路径。')
  try {
    const canonical = realpathSync.native(path)
    if (!statSync(canonical).isDirectory()) throw new Error()
    accessSync(canonical, constants.R_OK | constants.X_OK)
    return canonical
  } catch { throw new Error('来源文件夹不存在或无法读取，请重新选择。') }
}

function validFolders(folders: string[]): [string, ...string[]] {
  const [first, ...rest] = new Set(Array.isArray(folders) ? folders.map(canonicalFolder) : [])
  if (!first) throw new Error('请为项目选择至少一个来源文件夹。')
  return [first, ...rest]
}

function projectName(name: string) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 || /[\u0000-\u001f\u007f]/u.test(name.trim()))
    throw new Error('请输入 1 到 120 字的项目名称。')
  return redact(name.trim())
}

type ProjectScope = {projectId?: string | null; folder?: string}

function requireProject(db: Database, id: unknown): asserts id is string {
  if (typeof id !== 'string' || !db.get('SELECT 1 FROM projects WHERE id=?', id))
    throw new Error('项目已不存在。')
}

// The renderer selects a registered path. Resolve it again before opening or
// starting a chat so replacing a folder with a symlink cannot redirect either.
function registeredFolder(db: Database, projectId: string, folder?: string) {
  requireProject(db, projectId)
  const selected = folder === undefined
    ? db.get<{ path: string }>('SELECT path FROM project_folders WHERE projectId=? ORDER BY position LIMIT 1', projectId)
    : typeof folder === 'string' && db.get<{ path: string }>('SELECT path FROM project_folders WHERE projectId=? AND path=?', projectId, folder)
  if (!selected) throw new Error('请选择该项目的来源文件夹。')
  if (canonicalFolder(selected.path) !== selected.path) throw new Error('来源文件夹已移动，请在项目中重新选择。')
  return selected.path
}

function within(root: string, directory: string) {
  const rel = relative(root, directory)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

// Only a user importing a matching folder can adopt existing conversations.
// An explicit move, including removing a project, leaves a chat_projects row,
// so re-importing the same folder cannot undo a user's organization.
function adoptMatchingChats(workspace: ProjectContext, projectId: string, folders: string[]) {
  const { db } = workspace
  const rows = db.all<{chatId:string; threadCwd:string | null; forkCwd:string | null; botCwd:string; accountCwd:string | null}>(`SELECT m.chatId,t.cwd AS threadCwd,f.cwd AS forkCwd,b.cwd AS botCwd,
    a.cwd AS accountCwd FROM members m JOIN bots b ON b.id=m.botId
    LEFT JOIN threads t ON t.chatId=m.chatId AND t.botId=m.botId
    LEFT JOIN fork_member_context f ON f.chatId=m.chatId AND f.botId=m.botId
    LEFT JOIN account_details a ON a.id=b.accountId
    WHERE NOT EXISTS(SELECT 1 FROM chat_projects p WHERE p.chatId=m.chatId)`)
  if (!rows.length) return
  let excluded
  try {
    excluded = [realpathSync.native(workspace.root), ...protectedNativePaths(workspace.root, db.accounts())]
  } catch {
    // A broken historical account path cannot establish which chats are safe to adopt.
    return
  }
  const cache = new Map<string | null, string | null>(), chats = new Map<string, Set<string | null>>()
  for (const row of rows) {
    const path = row.threadCwd || row.forkCwd || row.botCwd || row.accountCwd
    if (!cache.has(path)) {
      let directory
      try { if (path) directory = canonicalFolder(path) } catch { /* Missing historical working directory. */ }
      const outside = directory && !excluded.some(privatePath => within(privatePath, directory) || within(directory, privatePath))
      cache.set(path, outside && directory ? directory : null)
    }
    if (!chats.has(row.chatId)) chats.set(row.chatId, new Set())
    chats.get(row.chatId)!.add(cache.get(path) ?? null)
  }
  for (const [chatId, directories] of chats) {
    if ([...directories].every(cwd => cwd && folders.some(folder => within(folder, cwd))))
      db.run('INSERT INTO chat_projects(chatId,projectId) VALUES(?,?)', chatId, projectId)
  }
}

function saveFolders(db: Database, projectId: string, folders: string[]) {
  db.run('DELETE FROM project_folders WHERE projectId=?', projectId)
  for (const [position,path] of folders.entries())
    db.run('INSERT INTO project_folders(projectId,path,position) VALUES(?,?,?)', projectId,path,position)
}

export function draftProjectCwd(db: Database, { projectId, folder }: ProjectScope) {
  if (projectId != null) return registeredFolder(db, projectId, folder)
  if (folder != null) throw new Error('请先选择项目，再指定来源文件夹。')
  return null
}

export function configureNewChatProject(db: Database, chatId: string, draft: ProjectScope) {
  const { projectId } = draft
  const cwd = draftProjectCwd(db, draft)
  if (!cwd || !projectId) {
    // Remember an explicit opt-out when a later folder import matches the Bot's cwd.
    if (projectId === null) db.run('INSERT INTO chat_projects(chatId) VALUES(?)',chatId)
    return
  }
  db.run('INSERT INTO chat_projects(chatId,projectId,cwd) VALUES(?,?,?)', chatId,projectId,cwd)
}

export function chatProjectCwd(db: Database, chatId?: string | null) {
  return chatId ? db.get<{ cwd: string | null }>('SELECT cwd FROM chat_projects WHERE chatId=?',chatId)?.cwd ?? null : null
}

export function inheritProject(db: Database, sourceChatId: string, chatId: string, destinationCwd: string | null = null) {
  db.run(`INSERT INTO chat_projects(chatId,projectId,cwd)
    SELECT ?,projectId,coalesce(?,cwd) FROM chat_projects WHERE chatId=?`, chatId,destinationCwd,sourceChatId)
}

export async function projectWorktrees(workspace: ProjectContext, projectId: string) {
  requireProject(workspace.db, projectId)
  const folders = workspace.db.all<{ path: string }>('SELECT path FROM project_folders WHERE projectId=? ORDER BY position', projectId)
  const rows = new Map<string, Awaited<ReturnType<typeof listGitWorktrees>>[number]>(), issues = []
  for (const { path } of folders) {
    try {
      const directory = registeredFolder(workspace.db, projectId, path)
      for (const row of await listGitWorktrees(directory, workspace.lifetime.signal)) rows.set(row.path, row)
    } catch (error) {
      workspace.lifetime.signal.throwIfAborted()
      issues.push({ path, message: redact(errorMessage(error)).slice(0,500) })
    }
  }
  return { rows: [...rows.values()], issues }
}

export function projectDirectories(workspace: ProjectContext, projectId: string) {
  requireProject(workspace.db, projectId)
  const chats = workspace.db.all<{ id: string; name: string }>(`SELECT c.id,c.name FROM chat_projects p JOIN chats c ON c.id=p.chatId
    WHERE p.projectId=? ORDER BY c.updatedAt DESC`, projectId)
  return chats.flatMap(chat => workspace.chatDirectories(chat.id).map(({ names, directory }) =>
    ({ chatId:chat.id, chatName:chat.name, names, directory })))
}

// Both initial selection and import-and-select call this inside their own transaction.
function bindInitialChatProject(workspace: ProjectContext, p: CommandArgs<'setInitialChatProject'>) {
  const { db } = workspace
  const { chatId, projectId } = p
  if (typeof chatId !== 'string' || !db.get('SELECT 1 FROM initial_project_chats WHERE chatId=?',chatId))
    throw new Error('仅能在新聊天开始前选择工作项目。')
  requireIdleChats(workspace, [chatId])
  const current = db.get<{ projectId: string | null; cwd: string | null }>('SELECT projectId,cwd FROM chat_projects WHERE chatId=?',chatId)
  if ((p.expectedProjectId !== undefined && p.expectedProjectId !== (current?.projectId ?? null)) ||
      (p.expectedProjectCwd !== undefined && p.expectedProjectCwd !== (current?.cwd ?? null)))
    throw new Error('聊天项目已在其他窗口修改，请重新选择。')
  const cwd = projectId === null ? null : registeredFolder(db,projectId)
  if ((current?.cwd ?? null) !== cwd) {
    if (workspace.panel.pendingWrites.has(chatId)) throw new Error('请等待工作区文件保存完成后再切换项目。')
    if (workspace.panel.terminals.hasLiveChat(chatId) || workspace.hasWindowChatTerminal?.(chatId))
      throw new Error('请关闭此聊天的终端后再切换项目。')
  }
  db.run(`INSERT INTO chat_projects(chatId,projectId,cwd) VALUES(?,?,?)
    ON CONFLICT(chatId) DO UPDATE SET projectId=excluded.projectId,cwd=excluded.cwd`,chatId,projectId,cwd)
  return { projectId, cwd }
}

export const projectActions = [
  'createProject', 'updateProject', 'setProjectPinned', 'removeProject', 'moveChatToProject',
  'setInitialChatProject', 'openProjectFolder', 'revealProjectFolder', 'moveProjectToSection',
  'archiveProjectChats',
] as const satisfies readonly CommandName[]

export function manageProject(workspace: ProjectContext, ...call: CommandCall<'createChatSection'>): string
export function manageProject(workspace: ProjectContext, ...call: CommandCall<typeof projectActions[number]>): ReturnType<typeof runProjectCommand>
export function manageProject(workspace: ProjectContext, ...call: CommandCall<typeof projectActions[number] | 'createChatSection'>) {
  return runProjectCommand(workspace, ...call)
}
function runProjectCommand(workspace: ProjectContext, ...[method, p]: CommandCall<typeof projectActions[number] | 'createChatSection'>) {
  const { db } = workspace
  if (method === 'setInitialChatProject') {
    const binding = db.transaction(() => bindInitialChatProject(workspace,p))
    workspace.notify()
    return binding
  }
  if (method === 'createProject') {
    const folders = validFolders(p.folders)
    const name = projectName(p.name ?? (basename(folders[0]) || folders[0]))
    const id = randomUUID()
    db.transaction(() => {
      db.run('INSERT INTO projects(id,name) VALUES(?,?)',id,name)
      saveFolders(db,id,folders)
      if (p.initialChat !== undefined) bindInitialChatProject(workspace,{...p.initialChat, projectId:id})
      adoptMatchingChats(workspace,id,folders)
    })
    workspace.notify()
    return id
  }
  if (method === 'moveChatToProject') {
    if (typeof p.chatId !== 'string' || !db.get('SELECT 1 FROM chats WHERE id=?', p.chatId)) throw new Error('聊天已不存在。')
    if (p.projectId !== null) requireProject(db,p.projectId)
    db.run(`INSERT INTO chat_projects(chatId,projectId) VALUES(?,?)
      ON CONFLICT(chatId) DO UPDATE SET projectId=excluded.projectId`, p.chatId,p.projectId)
    workspace.notify()
    return
  }
  requireProject(db,p.projectId)
  switch (method) {
    case 'moveProjectToSection':
    case 'createChatSection': {
      if ('chatId' in p && p.chatId != null) throw new Error('请选择要移入分区的项目或聊天。')
      const sectionId = db.transaction(() => {
        requireProject(db, p.projectId)
        const id = method === 'createChatSection' ? insertSection(db,p.name) : p.sectionId
        requireSection(db,id)
        db.run('UPDATE projects SET sectionId=?,pinned=0 WHERE id=?',id,p.projectId)
        return id
      })
      workspace.notify()
      return sectionId
    }
    case 'archiveProjectChats': {
      const archived = db.transaction(() => {
        requireProject(db, p.projectId)
        const ids = db.all<{ chatId: string }>(`SELECT p.chatId FROM chat_projects p LEFT JOIN chat_organization o ON o.chatId=p.chatId
          WHERE p.projectId=? AND coalesce(o.archived,0)=0`,p.projectId).map(row => row.chatId)
        if (p.expectedChatIds !== undefined) {
          if (!Array.isArray(p.expectedChatIds) || p.expectedChatIds.some(id => typeof id !== 'string'))
            throw new Error('项目聊天列表无效。')
          const confirmed = new Set(p.expectedChatIds)
          if (ids.some(id => !confirmed.has(id))) throw new Error('项目聊天已在其他窗口修改，请重新确认归档。')
        }
        if (!ids.length) return ids
        requireIdleChats(workspace, ids)
        db.run(`INSERT INTO chat_organization(chatId,archived)
          SELECT value,1 FROM json_each(?) WHERE true
          ON CONFLICT(chatId) DO UPDATE SET archived=1`, JSON.stringify(ids))
        return ids
      })
      for (const id of archived) closeArchivedTerminal(workspace,id)
      if (archived.length) workspace.notify()
      return archived.length
    }
    case 'updateProject': {
      db.transaction(() => {
        const original = db.all<{ path: string }>('SELECT path FROM project_folders WHERE projectId=? ORDER BY position',p.projectId)
          .map(f => f.path)
        const { expected } = p
        if (expected !== undefined && (!expected ||
            expected.name !== db.get<{ name: string }>('SELECT name FROM projects WHERE id=?',p.projectId)?.name ||
            !Array.isArray(expected.folders) || expected.folders.length !== original.length ||
            original.some((path,index) => expected.folders[index] !== path)))
          throw new Error('项目已在其他窗口修改，请重新打开编辑。')
        const folders = p.folders === undefined ? null : validFolders(p.folders)
        const name = p.name === undefined ? null : projectName(p.name)
        if (!folders && !name) throw new Error('请选择要更改的项目设置。')
        if (name) db.run('UPDATE projects SET name=? WHERE id=?',name,p.projectId)
        if (folders) {
          saveFolders(db,p.projectId,folders)
          if (folders.some(f => !original.includes(f))) adoptMatchingChats(workspace,p.projectId,folders)
        }
      })
      break
    }
    case 'setProjectPinned':
      if (typeof p.pinned !== 'boolean') throw new Error('项目置顶状态无效。')
      db.run('UPDATE projects SET pinned=? WHERE id=?',Number(p.pinned),p.projectId)
      break
    case 'removeProject':
      db.run('DELETE FROM projects WHERE id=?', p.projectId)
      break
    case 'openProjectFolder':
      if (typeof p.folder !== 'string') throw new Error('请选择该项目的来源文件夹。')
      return workspace.openProjectDirectory(registeredFolder(db,p.projectId,p.folder))
    case 'revealProjectFolder':
      if (!workspace.revealProjectDirectory) throw new Error('该操作需要桌面应用支持。')
      return workspace.revealProjectDirectory(registeredFolder(db,p.projectId))
    default: throw new Error('未知的项目操作。')
  }
  workspace.notify()
}
