// Two real windows, an offline local adapter and disposable credentials.
// Only this fixture can hold, drop or corrupt a reply.
import type { ElectronApplication, Page } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { seed } from './view-fixtures.mts'

declare global {
  namespace Electron { interface App { probe(action?: string): {counts: Record<string, number>; held: boolean; rows: number} } }
}

async function fixture() {
  const { app, ipcMain } = await import('electron')
  const { Workspace } = await loadDesktop('workspace')
  const { Accounts } = await loadDesktop('accounts')
  Object.assign(Accounts.prototype, {locateSystem: async () => null})
  const counts: Record<string, number> = {}
  let pagesUntilAppend = 0,
    droppedCounter: string | undefined,
    broken = 0,
    brokenChat = 'c0',
    held: boolean,
    release: (() => void) | undefined
  app.on('browser-window-created', (_, win) => {
    const contents = win.webContents
    const send = contents.send.bind(contents)
    contents.send = (channel, ...args) => {
      if (droppedCounter && channel === 'workspace:changed') {
        counts[droppedCounter] = (counts[droppedCounter] ?? 0) + 1
        return
      }
      return send(channel, ...args)
    }
  })
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, listener) => {
    if (channel !== 'workspace:invoke') return handle(channel, listener)
    handle(channel, async (event, method, payload, ...rest) => {
      // Change the real ordering revision after page 1, before page 2
      // resolves its cursor. The window must notice even without a signal.
      if (method === 'readHistory' && payload.chatId === 'c0' && pagesUntilAppend > 0) {
        pagesUntilAppend--
        if (pagesUntilAppend === 0) app.probe('concurrent-append')
      }
      const result = await listener(event, method, payload, ...rest)
      if (method === 'readHistory' && result.kind === 'expiredCursor') counts.expired = (counts.expired ?? 0) + 1
      const kind = method === 'readViews' ? (result.kind === 'reset' ? result.reason : result.kind) : method
      counts[kind] = (counts[kind] ?? 0) + 1
      if (method === 'readViews' && payload.chatId === brokenChat && broken) {
        broken--
        return { ...result, requestId: -1 }
      }
      if (method === 'readViews' && held && payload.chatId === 'c1') {
        held = false
        const wait = Promise.withResolvers<void>()
        release = wait.resolve
        await wait.promise
      }
      return result
    })
  }
  Workspace.prototype.warmModelCatalogs = async function () {
    const { db } = this
    let askNext = true
    Object.assign(this.adapters, {codex: {
      options: async () => ({ efforts: [], models: [] }),
      async run({ emit, ask }) {
        emit({ type: 'identity', value: 'local' })
        if (askNext) {
          askNext = false
          const result = await ask!([{ id: 'q', question: '选择下一步', isOther: true, options: [{ label: '稍后' }] }])
          emit({ type: 'text', value: '收到 ' + (result && result.q?.answers?.[0]) })
        } else emit({ type: 'text', value: '重答完成' })
      },
    } satisfies Partial<import('../desktop/adapters/types.mts').AgentAdapter>})
    app.probe = action => {
      if (action === 'interrupt-load' || action === 'interrupt-rebuild') {
        pagesUntilAppend = 2
        if (action === 'interrupt-rebuild') this.notify()
      }
      if (action === 'concurrent-append') {
        droppedCounter = 'historyDropped'
        const id = 'concurrent-' + ((counts.expired ?? 0) + 1)
        db.run(`INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
          VALUES(?,'c0','user','我',?,?,'["b"]')`, id, id, new Date().toISOString())
        this.notifyChats(['c0'])
      }
      if (action === 'drop') {
        droppedCounter = 'dropped'
        db.run("UPDATE chats SET name='另一窗口的改动' WHERE id='c1'")
        this.notifyChats(['c1'])
      }
      if (action === 'mute') droppedCounter = 'dropped'
      if (action === 'resume') droppedCounter = undefined
      if (action === 'hold') held = true
      if (action === 'release') {
        release!()
        release = undefined
      }
      if (action === 'fault') {
        broken = 2
        this.notify()
      }
      if (action === 'fault-other') {
        brokenChat = 'c1'
        broken = 2
        this.notifyChats(['c1'])
      }
      if (action === 'rollback') {
        assert.throws(
          () =>
            db.transaction(() => {
              db.run("UPDATE chats SET name='回滚测试' WHERE id='c0'")
              this.notifyChats(['c0'])
              throw Error('rollback')
            }),
          /rollback/
        )
      }
      if (action === 'append' || action === 'append-other') {
        const chatId = action === 'append' ? 'c0' : 'c1'
        db.transaction(() => {
          for (let i = 0; i < 300; i++)
            db.run(
              `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
            VALUES(?,?,'user','我',?,?,'[]')`,
              (chatId === 'c0' ? 'backfill-' : 'other-') + i,
              chatId,
              '历史补录 ' + i,
              new Date().toISOString()
            )
          this.notifyChats([chatId])
        })
      }
      return { counts, held: !!release, rows: db.get<{n: number}>("SELECT count(*) AS n FROM messages WHERE chatId='c0'")!.n }
    }
  }
  await loadDesktop('main')
}

async function verify() {
  const { expect } = await import('@playwright/test')
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const { Database } = await loadDesktop('database')
  const root = await mkdtemp(join(tmpdir(), 'boteam-view-acceptance-'))
  let driver!: ElectronApplication
  try {
    const db = new Database(root)
    try {
      seed(db, root, 2, 400, false)
      db.run("UPDATE tasks SET status='failed',error='离线复验失败' WHERE id='t0-3'")
      db.run("UPDATE messages SET text='重新核算三月报表' WHERE id='p0-3'")
    } finally {
      db.db.close()
    }
    driver = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const probe = (action?: string) => driver.evaluate(({ app }, action) => app.probe(action), action)
    const errors: string[] = [],
      reports: string[] = []
    const watch = (page: Page) => {
      page.setDefaultTimeout(7000)
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', msg => {
        if (msg.text().startsWith('workspace sync')) reports.push(msg.text())
      })
    }
    const page = await driver.firstWindow()
    watch(page)
    const title = (p: Page, name: string) => p.getByTitle(name, { exact: true })
    const button = (p: Page | import('@playwright/test').Locator, name: string) => p.getByRole('button', { name, exact: true })
    const input = (p: Page) => p.getByRole('textbox', { name: '消息内容', exact: true })
    await title(page, '会话 0').click()
    await expect(page.locator('#message-r0-399')).toBeInViewport()
    const opened = driver.waitForEvent('window')
    await page.evaluate(() => window.boteam.invoke('openChatWindow', { chatId: 'c1' }))
    const other = await opened
    watch(other)
    await expect(other.locator('#message-r1-399')).toBeInViewport()
    await expect(other.locator('#message-r0-399')).toHaveCount(0)

    // A → B → A while B is intentionally held after a successful SQL read.
    await probe('hold')
    await title(page, '会话 1').click()
    await expect.poll(async () => (await probe()).held).toBe(true)
    await title(page, '会话 0').click()
    await probe('release')
    await expect(page.locator('#message-r0-399')).toBeInViewport()
    await expect(page.locator('#message-r1-399')).toHaveCount(0)
    await probe('rollback')
    await probe('drop')
    await expect.poll(async () => (await probe()).counts.dropped ?? 0).toBeGreaterThanOrEqual(2)
    await expect(title(page, '会话 1')).toBeVisible()
    await probe('resume')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(title(page, '另一窗口的改动')).toBeVisible()
    await expect.poll(async () => (await probe()).counts.summary ?? 0).toBeGreaterThan(0)
    await probe('mute')
    // A successful local write must converge even if the last broadcast is
    // lost and this window remains in the foreground. No retries of the write.
    await page.evaluate(() => window.boteam.invoke('renameChat', { chatId: 'c0', name: '本地已提交' }))
    await expect(title(page, '本地已提交')).toBeVisible({ timeout: 2000 })
    assert.equal((await probe()).counts.renameChat, 1)
    await probe('resume')
    for (const current of [page, other]) {
      await current.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(title(current, '另一窗口的改动')).toBeVisible()
      await expect(title(current, '本地已提交')).toBeVisible()
      await expect(title(current, '回滚测试')).toHaveCount(0)
    }
    // Invalidate a cursor during a user-requested expansion and again
    // during background revalidation. No reload, extra click or write.
    await button(page, '在对话中查找').click()
    await probe('interrupt-load')
    await button(page, '显示全部消息').click()
    await expect.poll(async () => (await probe()).counts.expired).toBe(1)
    await expect(page.locator('.user-message')).toHaveCount(401)
    await expect(page.locator('#message-concurrent-1')).toHaveCount(1)
    await expect.poll(async () => (await probe()).counts.historyDropped).toBe(2)
    await probe('resume')
    await button(page, '关闭查找').click()
    const earliest = await page.locator('#message-c0').elementHandle()
    await probe('interrupt-rebuild')
    await expect.poll(async () => (await probe()).counts.expired).toBe(2)
    await expect(page.locator('.user-message')).toHaveCount(402)
    await expect(page.locator('#message-concurrent-2')).toHaveCount(1)
    await expect.poll(async () => (await probe()).counts.historyDropped).toBe(4)
    assert.ok(await earliest.evaluate(node => node.isConnected))
    await earliest.dispose()
    await probe('resume')
    assert.deepEqual(await page.locator('.global-error').allTextContents(), [])
    await title(page, '另一窗口的改动').click()
    await expect(page.locator('#message-r1-399')).toBeInViewport()
    await title(page, '本地已提交').click()
    await expect(page.locator('#message-concurrent-2')).toBeInViewport()
    // Move an open, partially filled native question off the current page.
    await input(page).fill('开始审批测试')
    await button(page, '发送消息').click()
    await page.getByRole('radio', { name: '其他' }).check()
    const question = page.getByRole('textbox', { name: '选择下一步' })
    await question.fill('保留我的输入')
    await probe('append')
    await expect(page.locator('#message-backfill-299')).toBeInViewport()
    await button(page, '查看待处理请求').click()
    await expect(question).toBeInViewport()
    await expect(question).toHaveValue('保留我的输入')
    // Opening an off-page question in the other window must neither read
    // away the request nor expose the answer being typed in this window.
    const pending = button(other, '活动')
    await expect(pending.locator('.activity-count')).toHaveText('1')
    await expect(other.locator('.workspace-navigation').getByRole('button',{name:'等我处理'})).toHaveCount(0)
    await pending.click()
    await expect(pending).toHaveAttribute('aria-expanded','true')
    await expect(other.getByRole('dialog',{name:'活动'})).toBeVisible()
    await expect(other.getByRole('searchbox',{name:'搜索动态'})).toBeFocused()
    await other.keyboard.press('Escape')
    await expect(pending).toHaveAttribute('aria-expanded','false')
    await expect(pending).toBeFocused()
    await pending.click()
    const row = other.locator('.inbox-rows [data-kind=questions]')
    await expect(row).toContainText('选择下一步')
    await expect(row).toContainText('本地已提交')
    await row.click()
    await expect(other.getByRole('radio',{name:'其他'})).toBeInViewport()
    await expect(pending.locator('.activity-count')).toHaveText('1')
    await pending.click()
    await expect(row).toBeVisible()
    await expect(question).toHaveValue('保留我的输入')
    await button(page, '提交回答').click()
    await expect(row).toHaveCount(0)
    await expect(pending.locator('.activity-count')).toHaveCount(0)
    await expect(other.locator('.inbox-empty')).toBeVisible()
    await other.locator('.inbox-filters').getByRole('button',{name:'已完成'}).click()
    await expect(other.locator('.inbox-rows [data-kind=done]')).toHaveCount(100)
    await other.locator('.inbox-filters').getByRole('button',{name:'失败'}).click()
    const failed = other.locator('.inbox-rows [data-kind=failed]')
    await expect(failed).toHaveCount(1)
    await expect(failed).toContainText('重新核算三月报表')
    await failed.click()
    await expect(other.locator('#turn-task-t0-3')).toBeInViewport()
    await expect(other.locator('#turn-task-t0-3')).toContainText('离线复验失败')
    await button(other,'首页').click()
    await title(other,'另一窗口的改动').click()
    await expect(other.locator('#message-r1-399')).toBeInViewport()
    await expect(page.getByRole('log', { name: '消息记录' })).toContainText('收到 保留我的输入')
    await expect(other.getByText('保留我的输入')).toHaveCount(0)

    // This message is outside the current page. The edit must use the true
    // tail as its optimistic lock, and rewind exactly the superseded branch.
    await page.locator('.message-nav-marker[data-turn="6"]').evaluate((node: HTMLElement) => node.click())
    const old = page.locator('#message-p0-6')
    await expect(old).toBeInViewport()
    await old.hover()
    await button(old, '编辑消息').click()
    const editor = old.getByRole('textbox', { name: '编辑消息' })
    await editor.fill('从这一轮重新开始')
    await editor.press('Enter')
    await expect(old).toContainText('从这一轮重新开始')
    await expect(page.getByRole('log', { name: '消息记录' })).toContainText('重答完成')
    await expect(page.locator('#message-backfill-299')).toHaveCount(0)
    const before = await probe()
    assert.equal(before.rows, 14)
    assert.equal(before.counts.snapshot ?? 0, 0)
    assert.deepEqual(reports, [])
    assert.deepEqual(await page.locator('.global-error').allTextContents(), [])
    await input(page).fill('未发送的草稿')
    await probe('fault')
    await expect.poll(async () => (await probe()).counts.snapshot ?? 0).toBeGreaterThan(0)
    await expect(input(page)).toHaveValue('未发送的草稿')
    await expect(old).toContainText('从这一轮重新开始')
    assert.deepEqual(reports, ['workspace sync merge', 'workspace sync merge', 'workspace sync fallback'])
    assert.equal((await probe()).counts.snapshot, 1)
    const after = await probe()
    for (const method of ['send', 'answerQuestions', 'editMessage']) {
      assert.equal(before.counts[method], 1, method)
      assert.equal(after.counts[method], 1, method)
    }
    // A fallback also has to preserve a distant editor and its visual
    // position when page boundaries differ from the V1 message groups.
    await other.bringToFront()
    const latest = other.locator('#message-p1-399')
    await latest.hover()
    await button(latest, '编辑消息').click()
    const liveEdit = latest.getByRole('textbox', { name: '编辑消息' })
    await liveEdit.fill('原本在尾页的编辑内容')
    await probe('append-other')
    await expect(other.locator('.message-nav-marker[data-turn="699"]')).toHaveCount(1)
    await expect(liveEdit).toHaveValue('原本在尾页的编辑内容', { timeout: 1500 })
    await expect(liveEdit).toBeInViewport()
    await liveEdit.press('Escape')
    await other.locator('.message-nav-marker[data-turn="220"]').evaluate((node: HTMLElement) => node.click())
    const distant = other.locator('#message-p1-220')
    await expect(distant).toBeInViewport()
    await distant.hover()
    await button(distant, '编辑消息').click()
    const draft = distant.getByRole('textbox', { name: '编辑消息' })
    await draft.fill('尚未提交的旧页编辑')
    const position = () => draft.evaluate(el => el.getBoundingClientRect().top)
    await expect(draft).toBeInViewport()
    const top = await position()
    await probe('fault-other')
    await expect.poll(() => reports.filter(r => r === 'workspace sync fallback').length).toBe(2)
    await expect(draft).toHaveValue('尚未提交的旧页编辑', { timeout: 1500 })
    await expect(draft).toBeInViewport()
    assert.ok(Math.abs((await position()) - top) <= 2)
    assert.equal((await probe()).counts.editMessage, 1)

    // Reload a previously downgraded window with validation enabled. The
    // full snapshot is only the oracle. It must never trigger a second write.
    await page.bringToFront()
    const previousReports = [...reports]
    const snapshotCount = (await probe()).counts.snapshot
    await page.evaluate(() => sessionStorage.setItem('boteam:workspace-mode', 'compare'))
    await page.reload()
    await expect(old).toContainText('从这一轮重新开始')
    await expect(input(page)).toHaveValue('未发送的草稿')
    await title(page, '另一窗口的改动').click()
    await expect(page.locator('#message-other-299')).toBeInViewport()
    await title(page, '本地已提交').click()
    await expect(old).toContainText('从这一轮重新开始')
    await expect(input(page)).toHaveValue('未发送的草稿')
    const compared = (await probe()).counts
    assert.ok(compared.snapshot! >= snapshotCount! + 3)
    assert.deepEqual(reports, previousReports)
    for (const method of ['renameChat', 'send', 'answerQuestions', 'editMessage']) assert.equal(compared[method], 1)
    assert.deepEqual(errors, [])
    console.log('Two-window recovery, dropped signals, approval, old edit and verified V1 fallback passed.')
    console.log(JSON.stringify({ before: before.counts, after: after.counts, compared, reports }))
  } finally {
    try {
      await driver?.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
}
if (process.versions.electron) await fixture()
else await verify()
