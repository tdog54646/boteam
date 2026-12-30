// Run against a built renderer or set BOTEAM_TEST_EXECUTABLE to a packaged application binary.
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'

declare global {
  var chatActionProbe: {clipboard: string; shares: number}
}

const root = await mkdtemp(join(tmpdir(), 'boteam-chat-actions-'))
const repo = join(root, 'fixture-repository')
const otherDirectory = join(root, 'second-directory')
const groupName = '两个工作目录中的发布说明、验收记录以及下一轮协作计划'
const activeName = '当前对话'
const targetName = '待整理对话'
const renamed = '已重命名的对话'
let app!: ElectronApplication

function git(directory: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    '-c', 'commit.gpgSign=false', ...args], { cwd: directory, encoding: 'utf8' }).trim()
}

async function seed() {
  await mkdir(repo)
  await mkdir(otherDirectory)
  git(repo, 'init', '-q')
  await writeFile(join(repo, 'notes.txt'), 'committed\n')
  git(repo, 'add', 'notes.txt')
  git(repo, '-c', 'user.name=BoTeam fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture')
  await writeFile(join(repo, 'notes.txt'), 'uncommitted workspace edit\n')
  const workspace = new Workspace({ root, adapters: {} })
  try {
    workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'fixture', 'claude', 'isolated', JSON.stringify({ status: 'blocked' }))
    for (const name of [activeName, targetName]) {
      workspace.db.run('INSERT INTO bots(id,accountId,name,cwd) VALUES(?,?,?,?)', name, 'fixture', name, name === targetName ? repo : otherDirectory)
      await workspace.handle('createChat', { kind: 'direct', members: [name] })
    }
    await workspace.handle('createChat', { kind: 'group', name: groupName, members: [activeName, targetName] })
    await workspace.handle('createChatSection', { name: '草稿' })
    await workspace.handle('finishOnboarding')
    const { chats } = workspace.snapshot()
    return { activeId: chats.find(chat => chat.name === activeName)!.id,
      targetId: chats.find(chat => chat.name === targetName)!.id }
  } finally {
    await workspace.close()
  }
}

try {
  const { activeId, targetId } = await seed()
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await launchCredentialFixture(root, { executablePath: executable && resolve(executable) })

  // Exercise the real IPC actions while keeping the machine's clipboard and native share sheet untouched.
  await app.evaluate(({ clipboard, dialog, ShareMenu }) => {
    globalThis.chatActionProbe = { clipboard: '', shares: 0 }
    Object.assign(clipboard, {writeText(text: string) { globalThis.chatActionProbe.clipboard = text }})
    if (process.platform === 'darwin') {
      ShareMenu.prototype.popup = () => { globalThis.chatActionProbe.shares++ }
    } else {
      dialog.showSaveDialog = async () => {
        globalThis.chatActionProbe.shares++
        return { canceled: true, filePath: '' }
      }
    }
  })
  const page = await app.firstWindow()
  // Isolate the long hover and keyboard checks from the desktop pointer.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.webContents.setBackgroundThrottling(false)
    win.hide()
  })
  page.setDefaultTimeout(12_000)
  // Older releases could persist an archived-only Recent filter.
  await page.evaluate(() => localStorage.setItem('boteam.sidebar.preferences.v1', JSON.stringify({ recentArchived: true })))
  await page.reload()
  await page.getByTitle(activeName, { exact: true }).click()
  const rowSelector = `[data-chat-id="${targetId}"]`
  const row = page.locator(rowSelector)
  const chatButton = row.locator('.thread-row')
  const menu = page.getByRole('menu', { name: '聊天快捷菜单', exact: true })
  const headerMenu = page.getByRole('menu', { name: '更多聊天操作', exact: true })
  const item = (parent: Locator, name: string) => parent.getByRole('menuitem', { name, exact: true })
  const headerButton = page.getByRole('button', { name: '更多聊天操作' })
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  const shareCount = () => app.evaluate(() => globalThis.chatActionProbe.shares)

  const groupButton = page.getByTitle(groupName, { exact: true })
  const groupTitle = groupButton.locator('.chat-title-text')
  const typography = (element: Element) => {
    const style = getComputedStyle(element)
    return [style.color, style.fontWeight]
  }
  const ordinaryType = await groupTitle.evaluate(typography)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await groupButton.hover()
  await expect.poll(() => groupTitle.evaluate(el => {
    const transform = getComputedStyle(el).transform
    return transform === 'none' ? 0 : new DOMMatrix(transform).m41
  })).toBeLessThan(-1)
  const endGap = await groupTitle.evaluate(el => {
    el.getAnimations()[0]!.finish()
    return el.getBoundingClientRect().right - el.parentElement!.getBoundingClientRect().right
  })
  expect(Math.abs(endGap)).toBeLessThan(1)
  await page.mouse.move(0, 0)
  await expect(groupTitle).toHaveCSS('transform', 'none')
  await groupButton.click()
  await expect(groupButton).toHaveAttribute('aria-current', 'page')
  expect(await groupTitle.evaluate(typography)).toEqual(ordinaryType)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(groupTitle).toHaveCSS('transform', 'none')
  await page.emulateMedia({ reducedMotion: null })
  await headerButton.click()
  await item(headerMenu, '复制').hover()
  await item(page.getByRole('menu', { name: '复制', exact: true }), '复制工作目录').click()
  const directories = page.getByRole('dialog', { name: '选择工作目录' })
  const members = directories.locator('.member-row')
  await expect(members).toHaveCount(2)
  await expect(members.nth(1)).toContainText(targetName)
  await members.nth(1).click()
  await expect.poll(() => app.evaluate(() => globalThis.chatActionProbe.clipboard)).toBe(await realpath(repo))
  await page.getByTitle(activeName, { exact: true }).click()

  await chatButton.click({ button: 'right' })
  await expect(page.locator('.window-title')).toHaveText(activeName)
  await item(menu, '分叉').hover()
  const forks = page.getByRole('menu', { name: '分叉', exact: true })
  await expect(item(forks, '在同一工作树中创建聊天分支')).toBeVisible()
  await expect(item(forks, '在新工作树中创建聊天分支')).toBeVisible()
  await item(menu, '分享').click()
  await expect.poll(shareCount).toBe(1)

  // Reopening the menu under the previous Share click can put a different
  // item under the pointer. Its pointerenter would take keyboard focus.
  await page.mouse.move(0, 0)
  await chatButton.press('Shift+F10')
  const sectionItem = item(menu, '分区')
  await sectionItem.press('ArrowRight')
  await expect(sectionItem).toHaveAttribute('aria-expanded', 'true')
  const sections = page.getByRole('menu', { name: '分区', exact: true })
  await expect(sections.getByRole('menuitem').first()).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(sectionItem).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await item(sections, '草稿').click()
  const custom = page.getByRole('region', { name: '草稿', exact: true })
  await expect(custom.locator('.thread-row')).toContainText(targetName)

  await chatButton.click({ button: 'right' })
  await item(menu, '分区').hover()
  await item(sections, '新建分区…').click()
  const newSection = page.getByRole('dialog', { name: '新建分区' })
  await newSection.getByRole('textbox', { name: '分区名称' }).fill('研究')
  await newSection.getByRole('button', { name: '创建并移入' }).click()
  await expect(page.getByRole('region', { name: '研究', exact: true }).locator('.thread-row')).toContainText(targetName)
  await expect(custom.locator('.thread-row')).toHaveCount(0)

  const preview = page.locator('.chat-preview-card[role="tooltip"]')
  const pin = row.getByRole('button', { name: '置顶聊天', exact: true })
  await chatButton.hover()
  await expect(preview.locator('header strong')).toHaveText(targetName)
  await expect(preview.locator('p')).toHaveText('暂无消息')
  await expect(preview.locator('footer')).toHaveText('本地')
  await expect(page.locator('.window-title')).toHaveText(activeName)
  await expect(pin.locator('svg')).toHaveCSS('fill-opacity', '0')
  await pin.hover()
  await expect(preview).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await pin.click()
  const pinned = page.getByRole('region', { name: '置顶', exact: true })
  await expect(pinned.locator('.thread-row')).toContainText(targetName)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await chatButton.hover()
  await expect(row.getByRole('button', { name: '取消置顶聊天' }).locator('svg')).toHaveCSS('fill-opacity', '1')
  await expect(preview).toHaveCSS('animation-name', 'none')
  await expect(preview).toHaveCSS('pointer-events', 'none')
  await page.emulateMedia({ reducedMotion: null })
  await chatButton.focus()
  await page.keyboard.press('Shift+F10')
  await expect(preview).toHaveCount(0)
  await item(menu, '标记为未读').click()
  await expect(row.getByRole('img', { name: '未读' })).toBeVisible()

  await chatButton.focus()
  await page.keyboard.press('Tab')
  await expect(row.getByRole('button', { name: '取消置顶聊天' })).toBeFocused()
  await expect(preview.locator('header strong')).toHaveText(targetName)
  await expect(row.getByRole('img', { name: '未读' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(preview).toHaveCount(0)
  await row.getByRole('button', { name: '归档聊天', exact: true }).click()
  await expect(chatButton).toHaveCount(0)
  await expect(page.getByRole('region', { name: '已归档' })).toHaveCount(0)
  await page.getByRole('button', { name: '搜索对话', exact: true }).click()
  const search = page.getByRole('dialog', { name: '搜索对话' })
  await search.getByRole('searchbox').fill(targetName)
  await expect(search.getByText('没有找到匹配的对话')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '已归档会话', exact: true }).click()
  await expect(row).toContainText(targetName)
  await row.getByRole('button', { name: '取消归档聊天' }).click()
  await expect(row).toHaveCount(0)
  await page.getByRole('button', { name: '首页', exact: true }).click()
  await expect(pinned.locator('.thread-row')).toContainText(targetName)

  await chatButton.click()
  await expect(row.getByRole('img', { name: '未读' })).toHaveCount(0)
  await page.getByRole('button', { name: '分享聊天' }).click()
  await expect.poll(shareCount).toBe(2)
  await headerButton.click()
  await expect(headerMenu.getByRole('menuitem')).toHaveCount(7)
  await item(headerMenu, '复制').hover()
  await item(page.getByRole('menu', { name: '复制', exact: true }), '复制会话 ID').click()
  await expect.poll(() => app.evaluate(() => globalThis.chatActionProbe.clipboard)).toBe(targetId)
  await headerButton.click()
  await item(headerMenu, '复制').hover()
  await item(page.getByRole('menu', { name: '复制', exact: true }), '复制深度链接').click()
  const deepLink = 'boteam://chat/' + targetId
  await expect.poll(() => app.evaluate(() => globalThis.chatActionProbe.clipboard)).toBe(deepLink)
  const copiedLink = await app.evaluate(() => globalThis.chatActionProbe.clipboard)

  await chatButton.focus()
  await page.keyboard.press(modifier + '+Shift+u')
  await expect(row.getByRole('img', { name: '未读' })).toBeVisible()
  await headerButton.click()
  await item(headerMenu, '打开方式').hover()
  const [second] = await Promise.all([
    app.waitForEvent('window', { timeout: 12_000 }),
    item(page.getByRole('menu', { name: '打开方式', exact: true }), '在新窗口中打开').click(),
  ])
  second.setDefaultTimeout(12_000)
  await expect(second.locator('.window-title')).toHaveText(targetName)

  await expect(row.getByRole('img', { name: '未读' })).toHaveCount(0)
  await second.locator(rowSelector + ' .thread-row').focus()
  await second.keyboard.press(modifier + '+Alt+r')
  const rename = second.getByRole('dialog', { name: '重命名聊天' })
  await rename.getByRole('textbox', { name: '聊天名称' }).fill(renamed)
  await rename.getByRole('button', { name: '保存', exact: true }).click()
  await expect(second.locator('.window-title')).toHaveText(renamed)
  await expect(page.locator('.window-title')).toHaveText(renamed)
  await expect(chatButton).toContainText(renamed)

  // Composer input drafts follow per-session across windows in real time.
  const firstInput = page.getByRole('textbox', { name: '消息内容' })
  const secondInput = second.getByRole('textbox', { name: '消息内容' })
  await firstInput.fill('跨窗口跟随草稿测试')
  await expect(secondInput).toHaveValue('跨窗口跟随草稿测试')
  await secondInput.fill('第二窗口修改后的草稿')
  await expect(firstInput).toHaveValue('第二窗口修改后的草稿')
  await firstInput.fill('')
  await expect(secondInput).toHaveValue('')

  // Attachments live in the main process and follow that same draft.
  await firstInput.evaluate(input => {
    const data = new DataTransfer()
    data.items.add(new File(['two windows'], 'shared.txt', { type: 'text/plain' }))
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
  })
  const removeFile = (window: Page) => window.getByRole('button', { name: '移除附件 shared.txt' })
  await expect(removeFile(page)).toBeVisible()
  await expect(removeFile(second)).toBeVisible()
  await removeFile(second).click()
  await expect(removeFile(second)).toHaveCount(0)
  await expect(removeFile(page)).toHaveCount(0)

  // A copied link inside a real message should return the second window to its original chat.
  await second.getByTitle(activeName, { exact: true }).click()
  await page.bringToFront()
  await page.getByTitle(activeName, { exact: true }).click()
  await page.getByRole('textbox', { name: '消息内容' }).fill('打开 ' + copiedLink)
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  const link = page.getByRole('link', { name: copiedLink, exact: true })
  await expect(link).toHaveAttribute('href', copiedLink)
  await link.click()
  await expect(second.locator('.window-title')).toHaveText(renamed)
  await expect(page.locator(`[data-chat-id="${activeId}"] .thread-row`)).toHaveAttribute('aria-current', 'page')
  expect(app.windows()).toHaveLength(2)

  await page.bringToFront()
  await chatButton.click({ button: 'right' })
  await item(menu, '分叉').hover()
  await item(forks, '在新工作树中创建聊天分支').click()
  await expect(page.locator('.window-title')).toHaveText(renamed + ' · 分支', { timeout: 30_000 })
  const fork = await page.evaluate(async sourceId => {
    const { chats } = await window.boteam.invoke('snapshot')
    const branch = chats.find(chat => chat.sourceChatId === sourceId)
    if (!branch) throw new Error('未找到新工作树的聊天分支')
    const { root } = await window.boteam.invoke('panelFiles', { chatId: branch.id })
    return { id: branch.id, directory: root }
  }, targetId)
  expect(fork.id).not.toBe(targetId)
  const forkDirectory = await realpath(fork.directory)
  expect(forkDirectory).not.toBe(await realpath(repo))
  expect(await realpath(git(forkDirectory, 'rev-parse', '--show-toplevel'))).toBe(forkDirectory)
  expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('worktree ' + forkDirectory.split('\\').join('/'))
  expect(git(forkDirectory, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'HEAD'))
  expect(await readFile(join(forkDirectory, 'notes.txt'), 'utf8')).toBe('uncommitted workspace edit\n')

  await chatButton.click()
  await headerButton.click()
  await item(headerMenu, 'Delete').click()
  const confirmation = page.getByRole('dialog', { name: '永久删除聊天？' })
  await expect(confirmation).toContainText(renamed)
  await confirmation.getByRole('button', { name: '取消', exact: true }).click()
  await expect(chatButton).toBeVisible()
  await chatButton.click({ button: 'right' })
  await item(menu, '永久删除').click()
  await confirmation.getByRole('button', { name: '永久删除', exact: true }).click()
  await expect(chatButton).toHaveCount(0)
  await expect(page.locator(`[data-chat-id="${activeId}"] .thread-row`)).toBeVisible()
  await expect(second.locator(rowSelector)).toHaveCount(0)
  await expect(second.locator('.window-title')).not.toHaveText(renamed)
  await expect(page.locator(`[data-chat-id="${fork.id}"]`)).toBeVisible()
  console.log('通过：聊天菜单、组织和快捷键、跨窗口同步、消息深度链接、Git 工作树分叉与删除确认。')
} finally {
  try { await app?.close() } finally { await rm(root, { recursive: true, force: true }) }
}
