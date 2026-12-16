import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { CommandRequest, Invoke } from '../../shared/ipc.mts'
import type { ViewRequest } from '../../shared/contracts/workspace-views.mts'
import type { WindowContext } from '../../desktop/workspace-types.mts'
import { AgentUpdates } from '../../desktop/agent-updates.mts'
import { Workspace } from '../../desktop/workspace.mts'
import { createWindowCommands } from '../../desktop/window-commands.mts'
import { workspaceFeed } from '../../shared/workspace-updates.mts'
import { readWorkspaceSection } from '../../desktop/workspace-snapshot.mts'

// Fault injection deliberately returns responses outside the IPC contract.
export function mockInvoke(handle: (...args: CommandRequest) => Promise<unknown>) {
  return handle as Invoke
}

export async function initialView(invoke: Invoke, request: Omit<ViewRequest, 'since'>) {
  const view = await invoke('readViews', request)
  assert.equal(view.kind, 'reset')
  return view
}

// Window tests and view benchmarks use the real command handlers without Electron.
export function viewWorkspace(root: string) {
  const unavailable = (): never => { throw Error('Unexpected desktop action in a view fixture') }
  const updates = new AgentUpdates({ locate: unavailable, notify: unavailable })
  const feed = workspaceFeed(
    () => ({ ...ws.snapshot(), agentVersions: {}, agentUpdates: {} }),
    key => readWorkspaceSection(ws.db, updates, key)
  )
  const ws: Workspace = new Workspace({
    root,
    adapters: {},
    notify: feed.changed,
    notifySection: feed.changed,
    notifyChats: chatIds => feed.changed({ chatIds }),
  })
  ws.schedules.close()
  const commands = createWindowCommands({
    workspace: ws, feed, updates, host: {} as typeof import('electron'),
    openLink: unavailable, openWindow: unavailable, busyForRestore: () => false,
  })
  const window = () => {
    const ctx = {} as WindowContext
    return mockInvoke((...args) => commands.invoke(ctx, ...args))
  }
  return { ws, db: ws.db, invoke: window(), window, feed }
}

const stamp = '2026-01-05T10:00:00.000Z'
export async function fixture(t: TestContext, counts = [300, 50]) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-view-test-'))
  const view = viewWorkspace(root)
  const { ws, db } = view
  t.after(async () => {
    await ws.close()
    await rm(root, { recursive: true, force: true })
  })
  db.transaction(() => {
    db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
    db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)", root)
    for (const [n, count] of counts.entries()) {
      const chat = 'c' + n
      db.run("INSERT INTO chats VALUES(?,'direct',?,?)", chat, 'Chat ' + n, stamp)
      db.run("INSERT INTO members VALUES(?,'b')", chat)
      for (let i = 0; i < count; i++) {
        const id = n + '-' + i,
          p = i ? 'p' + id : chat
        db.run(
          `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
          VALUES(?,?,'user','我',?,?,'["b"]')`,
          p,
          chat,
          '提问 ' + id,
          stamp
        )
        db.run(
          "INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,'b','a',?,'done','codex',?)",
          't' + id,
          chat,
          p,
          stamp
        )
        db.run(
          `INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
          VALUES(?,?,'b','bot','Bot',?,?,'[]',?)`,
          'r' + id,
          chat,
          i ? '回答 ' + id : '旧记录**目标** ' + n,
          stamp,
          't' + id
        )
      }
    }
  })
  return view
}
