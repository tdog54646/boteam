// Offline desktop regression. The adapter is local. SQLite, IPC, React and both windows are real.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const title = '流式更新验收'
const turns = process.versions.electron ? 0 : Number(process.argv[2] ?? 120)

if (process.versions.electron) {
  const { app } = await import('electron')
  const { Workspace } = await import('../dist/desktop/workspace.mjs')
  const { Accounts } = await import('../dist/desktop/accounts.mjs')
  Accounts.prototype.locateSystem = async () => null
  Workspace.prototype.warmModelCatalogs = function () {
    this.adapters.codex = {
      options: async () => ({ models: [], defaultModel: '' }),
      async run({ emit, signal }) {
        const done = Promise.withResolvers()
        signal.addEventListener('abort', done.resolve, { once: true })
        app.chunk = value => value === null ? done.resolve() : emit({ type: 'text', value })
        app.tool = i => emit({ type: 'tool', kind: 'command', value: '检查 ' + i, callId: 'check-' + i })
        emit({ type: 'identity', value: 'local' })
        emit({ type: 'text', value: '开始' })
        await done.promise
      },
    }
  }
  await import('../dist/desktop/main.mjs')
} else {
  assert.ok(Number.isSafeInteger(turns) && turns > 0 && turns <= 5000)
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mjs')
  const { expect } = await import('@playwright/test')
  const { Database } = await import('../dist/desktop/database.mjs')
  const root = await mkdtemp(join(tmpdir(), 'boteam-streaming-ui-'))
  let driver
  try {
    const db = new Database(root)
    try {
      db.transaction(() => {
        const now = new Date().toISOString()
        db.run("INSERT INTO settings VALUES('onboarded','yes')")
        db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
        db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)", root)
        db.run("INSERT INTO chats VALUES('chat','direct',?,?)", title, now)
        db.run("INSERT INTO members VALUES('chat','b')")
        for (let i = 0; i < turns; i++) {
          db.run(`INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
            VALUES(?,'chat','user','我','检查工作区',?,'["b"]')`, 'p' + i, now)
          db.run(`INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt)
            VALUES(?,'chat','b','a',?,'done','codex',?)`, 't' + i, 'p' + i, now)
          db.run(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
            VALUES(?,'chat','b','bot','Tester',?,?,'[]',?)`, 'r' + i,
          '**检查结果** ' + i + '\n\n- 已完成 `build`\n- 验证通过', now, 't' + i)
        }
      })
    } finally { db.db.close() }
    driver = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await driver.firstWindow()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const entry = page.getByTitle(title, { exact: true })
    const intent = process.argv[3]
    if (intent) {
      assert.ok(['--hover', '--focus'].includes(intent))
      if (intent === '--hover') await entry.hover()
      else await entry.focus()
      // Chromium omits local file:// assets from Resource Timing.
      await page.waitForFunction(() => document.querySelector('link[href*="/Conversation-"][href$=".js"]')
        && [...document.styleSheets].some(sheet => sheet.href?.includes('/Conversation-')), null, { timeout: 3000 })
      await expect(page.locator('.bot-message')).toHaveCount(0)
    }
    // Measure inside the renderer. Playwright's assertion retries have an
    // increasing interval that adds hundreds of milliseconds to a long chat.
    await entry.evaluate((button, lastId) => {
      button.addEventListener('click', () => {
        const start = performance.now()
        const observer = new MutationObserver(() => {
          if (!document.getElementById(lastId)) return
          observer.disconnect()
          window.historyReadyMs = performance.now() - start
        })
        observer.observe(document.body, { childList: true, subtree: true })
      }, { once: true, capture: true })
    }, 'message-r' + (turns - 1))
    await entry.click()
    await expect(page.locator('.bot-message')).toHaveCount(turns, { timeout: 30_000 })
    const historyTime = await page.evaluate(() => window.historyReadyMs)
    assert.ok(Number.isFinite(historyTime))
    console.log(`${turns} turns, click → history DOM: ${historyTime.toFixed(1)} ms`)
    await page.evaluate(() => window.boteam.invoke('send', { chatId: 'chat', recipients: ['b'], text: '请继续' }))
    const tail = p => p.locator('.bot-message .turn-final-answer').last()
    await expect(tail(page)).toHaveText('开始', { timeout: 30_000 })
    const replyId = await tail(page).evaluate(node => node.closest('article').id)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Performance.enable')
    const work = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration').value
    const chunk = value => driver.evaluate(({ app }, value) => { app.chunk(value) }, value)
    const tools = []
    for (let i = 0; i < 9; i++) {
      const start = performance.now()
      await driver.evaluate(({ app }, i) => { app.tool(i) }, i)
      await page.waitForFunction(({ replyId, i }) =>
        document.getElementById(replyId)?.querySelectorAll('.codex-tool-item').length === i + 1, { replyId, i })
      if (i >= 2) tools.push(performance.now() - start)
    }
    console.log(`${turns} turns, median tool event → DOM (7 samples): ${tools.sort((a, b) => a - b)[3].toFixed(1)} ms`)
    await chunk('继续')
    await expect(tail(page)).toHaveText('继续', { timeout: 30_000 })
    const times = []
    const selectCode = async () => page.evaluate(() => {
      const selection = getSelection()
      selection.selectAllChildren(document.querySelector('#message-r0 code'))
      return selection.toString()
    })
    assert.equal(await selectCode(), 'build')
    let before
    for (let i = 0; i < 9; i++) {
      if (i === 2) before = await work()
      const start = performance.now()
      await chunk(' 第' + i + '段')
      await page.waitForFunction(({ replyId, i }) => document.getElementById(replyId)
        ?.querySelector('.turn-final-answer')?.textContent.includes('第' + i + '段'), { replyId, i })
      if (i >= 2) times.push(performance.now() - start)
    }
    console.log(`Mean renderer task duration per update: ${(1000 * (await work() - before) / times.length).toFixed(1)} ms`)
    await cdp.detach()
    console.log(`${turns} turns, median adapter → DOM (7 samples): ${times.sort((a, b) => a - b)[3].toFixed(1)} ms`)
    assert.equal(await page.evaluate(() => getSelection().toString()), 'build', 'stream replaced the selection in an earlier answer')

    await chunk(' `正在选择`')
    const liveCode = tail(page).locator('code')
    await expect(liveCode).toHaveText('正在选择')
    await liveCode.evaluate(element => getSelection().selectAllChildren(element))
    await chunk(' 继续生成')
    await expect(tail(page)).toContainText('继续生成')
    assert.equal(await page.evaluate(() => getSelection().toString()), '正在选择', 'stream replaced an unchanged part of the current answer')

    if (turns >= 120) {
      // Long streams should not keep painting distant history.
      await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll('.message-group'))
        .some(group => !group.firstElementChild.checkVisibility({ contentVisibilityAuto: true })))).toBe(true)
    }
    const opened = driver.waitForEvent('window')
    await page.evaluate(() => window.boteam.invoke('openChatWindow', { chatId: 'chat' }))
    const second = await opened
    second.on('pageerror', error => errors.push(error.message))
    await expect(tail(second)).toContainText('第8段')
    await chunk(' 同步')
    for (const window of [page, second]) await expect(tail(window)).toContainText('同步')
    await tail(second).locator('code').evaluate(element => getSelection().selectAllChildren(element))
    await chunk(' 结束')
    await chunk(null)
    for (const window of [page, second]) {
      await expect(tail(window)).toContainText('结束')
      await expect(tail(window)).toBeInViewport()
    }
    assert.equal(await second.evaluate(() => getSelection().toString()), '正在选择', 'completion remounted unchanged reply content')
    if (turns > 50) {
      // Crossing message groups must preserve the real row geometry.
      const middle = page.locator('#message-p' + Math.floor(turns / 2))
      await middle.evaluate(node => node.scrollIntoView({ block: 'center' }))
      await expect(middle).toBeInViewport()
      await expect(tail(page)).not.toBeInViewport()
      if (turns >= 120) {
        const log = page.locator('.message-log')
        const height = () => log.evaluate(node => node.scrollHeight)
        const original = await height()
        // Force old messages to wrap. Newly visited groups must not shift the scrollbar.
        const resize = width => log.evaluate((node, width) => new Promise(resolve => {
          node.style.width = width
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(node.scrollHeight)))
        }), width)
        const narrow = await resize('142px')
        assert.ok(narrow > original)
        const index = Math.floor(turns / 4)
        await page.locator(`.message-nav-marker[data-turn="${index}"]`).evaluate(node => node.click())
        const prompt = page.locator('#message-p' + index)
        await expect(prompt).toBeInViewport()
        assert.equal(await height(), narrow)
        assert.equal(await resize(''), original)
        const text = '检查结果 ' + Math.floor(turns * 0.75)
        assert.equal(await page.evaluate(value => {
          getSelection().removeAllRanges()
          return window.find(value) && getSelection().toString() === value
        }, text), true)
      }
    }
    assert.deepEqual(errors, [])
    console.log('Streaming, selection, late window and final flush passed.')
  } finally {
    await driver?.close()
    await rm(root, { recursive: true, force: true })
  }
}
