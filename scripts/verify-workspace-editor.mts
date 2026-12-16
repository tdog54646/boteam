// Hold only the IPC response. The worktree file, database and panel are real.
import type { ElectronApplication } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

declare global {
  namespace Electron { interface App { finishSave?: () => void } }
}

if (process.versions.electron) {
  const { app } = await import('electron')
  const { Accounts } = await loadDesktop('accounts')
  const { Workspace } = await loadDesktop('workspace')
  const { WorkspacePanel } = await loadDesktop('workspace-panel')
  Object.assign(Accounts.prototype, {locateSystem: async () => null})
  Workspace.prototype.warmModelCatalogs = async () => {}
  const handle = WorkspacePanel.prototype.handle
  WorkspacePanel.prototype.handle = async function (...args) {
    if (args[0] !== 'panelSave') return handle.apply(this, args)
    const reply = await handle.apply(this, args).then(value => ({ value } as const), error => ({ error }))
    await new Promise<void>(resolve => { app.finishSave = resolve })
    delete app.finishSave
    if ('error' in reply) throw reply.error
    return reply.value
  }
  await loadDesktop('main')
} else {
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const { expect } = await import('@playwright/test')
  const { Database } = await loadDesktop('database')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-editor-ui-')))
  const project = join(root, 'project')
  let driver!: ElectronApplication
  try {
    await mkdir(project)
    const db = new Database(root)
    try {
      db.run("INSERT INTO settings VALUES('onboarded','yes')")
      db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
      db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)", project)
      for (const chat of ['Editor A', 'Editor B']) {
        db.run("INSERT INTO chats VALUES(?,'direct',?,?)", chat, chat, new Date().toISOString())
        db.run("INSERT INTO members VALUES(?,'b')", chat)
      }
    } finally { db.db.close() }
    driver = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await driver.firstWindow()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(e.message))
    page.setDefaultTimeout(6000)
    const chat = (id: string) => page.getByTitle('Editor ' + id, { exact: true }).click()
    const panel = page.getByRole('complementary', { name: '右侧工作区' })
    const editor = panel.getByLabel('页面内容')
    const name = panel.getByLabel('页面名称')
    const button = (label: string) => panel.getByRole('button', { name: label, exact: true })
    async function backToEditor() {
      await chat('B')
      await expect(panel).toBeHidden()
      await chat('A')
      await expect(panel).toBeVisible()
    }
    await chat('A')
    await page.getByRole('button', { name: '打开右侧栏' }).click()
    for (const text of ['第一版', '同名但内容不同']) {
      await button('新建页面').click()
      await name.fill('notes')
      await editor.fill(text)
      await button('保存').click()
      await expect.poll(() => driver.evaluate(({ app }) => Boolean(app.finishSave))).toBe(true)
      await backToEditor()
      await expect(editor).toHaveValue(text)
      // A remount must not allow more edits until the previous save settles.
      await expect(editor).toBeDisabled()
      await driver.evaluate(({ app }) => { app.finishSave!() })
      if (text === '第一版') {
        await expect(editor).toHaveCount(0)
        await expect(panel).toContainText(text)
        await button('添加标签页').click()
      } else {
        await expect(editor).toBeEnabled()
        await expect(panel.getByRole('alert')).toContainText('同名文件已存在')
        await editor.fill('保留这份草稿')
        await backToEditor()
        await expect(editor).toHaveValue('保留这份草稿')
      }
    }
    assert.equal(await readFile(join(project, 'notes.md'), 'utf8'), '第一版')
    assert.deepEqual(errors, [])
    console.log('Pending save, collision and draft restoration passed.')
  } finally {
    await driver?.evaluate(({ app }) => { app.finishSave?.() }).catch(() => {})
    await driver?.close()
    await rm(root, { recursive: true, force: true })
  }
}
