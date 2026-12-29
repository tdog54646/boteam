// Offline desktop regression. The adapter is local. SQLite, IPC, React and both windows are real.
import type { ElectronApplication, Page } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

declare global {
  interface Window { historyReadyMs: number; find(value: string): boolean }
  namespace Electron {
    interface App {
      measureSnapshot(): { ms: number; count: number }
      ask(): void
      answer?: string
      chunk(value: string | null): void
      tool(index: number): void
    }
  }
}

const title = '流式更新验收'
const turns = process.versions.electron ? 0 : Number(process.argv[2] ?? 120)

if (process.versions.electron) {
  const { app } = await import('electron')
  const { Workspace } = await loadDesktop('workspace')
  const { Accounts } = await loadDesktop('accounts')
  Object.assign(Accounts.prototype, {locateSystem: async () => null})
  Workspace.prototype.warmModelCatalogs = async function () {
    app.measureSnapshot = () => {
      const start = performance.now()
      const { messages } = this.snapshot()
      return { ms: performance.now() - start, count: messages.length }
    }
    Object.assign(this.adapters, {codex: {
      options: async () => ({ efforts: [], models: [], defaultModel: '' }),
      async run({ emit, signal, ask }) {
        const done = Promise.withResolvers<void>()
        signal.addEventListener('abort', () => done.resolve(), { once: true })
        app.ask = () => {
          void Promise.resolve(ask!([{id:'plan',question:'采用哪个计划？',isOther:true,options:[{label:'默认计划'}]}]))
            .then(result => { app.answer = result ? result.plan?.answers?.[0] : undefined })
        }
        app.chunk = (value: string | null) => value === null ? done.resolve() : emit({ type: 'text', value })
        app.tool = (i: number) => emit({ type: 'tool', kind: 'command', value: '检查 ' + i, callId: 'check-' + i })
        emit({ type: 'identity', value: 'local' })
        emit({ type: 'text', value: '开始' })
        await done.promise
      },
    } satisfies Partial<import('../desktop/adapters/types.mts').AgentAdapter>})
  }
  await loadDesktop('main')
} else {
  assert.ok(Number.isSafeInteger(turns) && turns > 0 && turns <= 5000)
  const intent = process.argv[3]
  const sampleCount = Number(process.env.BOTEAM_STREAM_SAMPLES ?? 7)
  assert.ok(Number.isSafeInteger(sampleCount) && sampleCount >= 7 && sampleCount <= 100)
  function report(kind: string, values: number[]) {
    const sorted = [...values].sort((a, b) => a - b)
    const median = (sorted[Math.floor((sampleCount - 1) / 2)]! + sorted[Math.floor(sampleCount / 2)]!) / 2
    const p95 = sorted[Math.ceil(.95 * sampleCount) - 1]
    console.log(`${turns} turns, median ${kind} → DOM (${values.length} samples): ${median.toFixed(1)} ms, P95 ${p95!.toFixed(1)} ms`)
    if (process.env.BOTEAM_STREAM_SAMPLES) console.log(JSON.stringify({turns, kind, median, p95, samples: values}))
  }
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const { expect } = await import('@playwright/test')
  const { Database } = await loadDesktop('database')
  const root = await mkdtemp(join(tmpdir(), 'boteam-streaming-ui-'))
  let driver!: ElectronApplication
  try {
    const image = intent === '--rich' && readFileSync(new URL('../assets/providers/cursor.png', import.meta.url))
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
        if (image) {
          for (let i = 0; i < turns; i++) {
            const id = randomUUID()
            const dir = join(root, 'attachments', id)
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, 'sample.png'), image)
            db.run("INSERT INTO attachments VALUES(?,'chat','sample.png',?,'file',?)", id, image.length, 'p' + i)
            if (i % 8 === 0) db.run("UPDATE messages SET text=text || ? WHERE id=?",
              ('\n\n' + '每次变更都要保留原有消息与交互状态。'.repeat(24)).repeat(20), 'r' + i)
          }
        }
        if (intent === '--history') {
          db.run("UPDATE tasks SET events=? WHERE id='t8'",
            JSON.stringify([{kind:'webSearch', text:'搜索网页', source:{title:'旧消息中的来源'}}]))
          db.run("UPDATE messages SET text=? WHERE id='r11'", '足够长的正文。\n\n'.repeat(96) + '原文中的**目标短语**。')
        }
      })
    } finally { db.db.close() }
    driver = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await driver.firstWindow()
    if (intent === '--history') {
      // The rail is intentionally hidden when the conversation has less
      // than 48px of gutter. Match the dedicated message navigator fixture.
      await driver.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1400, 740))
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1400)
    }
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const entry = page.getByTitle(title, { exact: true })
    if (['--history', '--rich', '--profile'].includes(intent ?? '')) assert.ok(turns >= 400)
    else if (intent && intent !== '--all') {
      assert.ok(['--hover', '--focus'].includes(intent ?? ''))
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
    const paged = turns > 128
    await expect(page.locator('#message-r' + (turns - 1))).toBeInViewport({ timeout: 30_000 })
    const shown = await page.locator('.bot-message').count()
    if (paged) {
      assert.ok(shown >= 96 && shown <= 112, 'first paint should mount only the recent message groups, got ' + shown)
      await expect(page.locator('#message-p0')).toHaveCount(0)
      if (turns<=1024) await expect(page.locator('.message-nav-marker')).toHaveCount(turns)
      else {
        // Every prompt remains reachable. Only the rail's viewport, endpoints,
        // focus, active and captured marker groups should be mounted.
        const list=page.locator('.message-nav-list')
        await expect(list).toHaveAttribute('data-turn-count',String(turns))
        const found=new Set<number>()
        for(let i=0;i<turns;i+=128) {
          const row=await scrollRail(page,i)
          await expect(row).toHaveAttribute('aria-label','检查工作区')
          const positions=await list.locator('[data-turn]').evaluateAll(rows=>rows.map(n=>Number(n.dataset.turn)))
          assert.ok(positions.length<=1024)
          for(const number of positions)found.add(number)
        }
        assert.deepEqual([...found].sort((a,b)=>a-b),Array.from({length:turns},(_,i)=>i))
        await scrollRail(page,turns-1)
      }
    } else assert.equal(shown, turns)
    const historyTime = await page.evaluate(() => window.historyReadyMs)
    assert.ok(Number.isFinite(historyTime))
    console.log(`${turns} turns, click → history DOM: ${historyTime.toFixed(1)} ms`)
    if (intent === '--rich') await checkImages(page, turns, expect)
    if (intent === '--history') await checkHistory(page, turns, expect)
    if (intent === '--profile') await profileHistory(driver, page, expect, turns)
    if (paged && intent === '--all') await showAll(page, expect, turns)
    const expandedRows = paged && (intent === '--profile' || intent === '--all')
      ? await Promise.all([Math.floor(turns / 2), turns - 112, turns - 1]
          .map(i => page.locator('#message-p' + i).elementHandle()))
      : []
    if (intent === '--history') {
      // Submitting from a distant page must reveal the user's turn, even if
      // the previous last message wasn't mounted when the IPC call started.
      await page.locator('.message-nav-marker').first().evaluate((node: HTMLElement) => node.click())
      await expect(page.locator('#message-p0')).toBeInViewport()
      const input = page.getByRole('textbox', { name: '消息内容', exact: true })
      await input.fill('请继续')
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
      await expect(page.locator('.user-message').last()).toContainText('请继续')
      await expect(page.locator('.user-message').last()).toBeInViewport()
    } else await page.evaluate(() => window.boteam.invoke('send', { chatId: 'chat', recipients: ['b'], text: '请继续' }))
    const tail = (p: Page) => p.locator('.bot-message .turn-final-answer').last()
    await expect(tail(page)).toHaveText('开始', { timeout: 30_000 })
    const replyId = await tail(page).evaluate(node => node.closest('article')!.id)
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Performance.enable')
    const work = async () => (await cdp.send('Performance.getMetrics')).metrics.find(m => m.name === 'TaskDuration')!.value
    const chunk = (value: string | null) => driver.evaluate(({ app }, value) => { app.chunk(value) }, value)
    const tools = []
    for (let i = 0; i < sampleCount + 2; i++) {
      const start = performance.now()
      await driver.evaluate(({ app }, i) => { app.tool(i) }, i)
      await page.waitForFunction(({ replyId, i }) =>
        document.getElementById(replyId)?.querySelectorAll('.codex-tool-item').length === i + 1, { replyId, i })
      if (i >= 2) tools.push(performance.now() - start)
    }
    report('tool event', tools)
    await chunk('继续')
    await expect(tail(page)).toHaveText('继续', { timeout: 30_000 })
    const times = []
    const selectCode = async () => page.evaluate(() => {
      const selection = getSelection()
      selection!.selectAllChildren(document.querySelector('.bot-message code')!)
      return selection!.toString()
    })
    assert.equal(await selectCode(), 'build')
    let before
    for (let i = 0; i < sampleCount + 2; i++) {
      if (i === 2) before = await work()
      const start = performance.now()
      await chunk(' 第' + i + '段')
      await page.waitForFunction(({ replyId, i }) => document.getElementById(replyId)
        ?.querySelector('.turn-final-answer')?.textContent.includes('第' + i + '段'), { replyId, i })
      if (i >= 2) times.push(performance.now() - start)
    }
    assert.ok(before !== undefined)
    console.log(`Mean renderer task duration per update: ${(1000 * (await work() - before) / times.length).toFixed(1)} ms`)
    await cdp.detach()
    report('adapter', times)
    if (expandedRows.length) {
      await expect(page.locator('.user-message')).toHaveCount(turns + 1)
      for (const row of expandedRows) {
        const detached = await row.evaluate(el => el.isConnected ? null : el.id)
        assert.equal(detached, null, 'a new reply remounted ' + detached)
        await row.dispose()
      }
    }
    assert.equal(await page.evaluate(() => getSelection()!.toString()), 'build', 'stream replaced the selection in an earlier answer')

    await chunk(' `正在选择`')
    const liveCode = tail(page).locator('code')
    await expect(liveCode).toHaveText('正在选择')
    await liveCode.evaluate(element => getSelection()!.selectAllChildren(element))
    await chunk(' 继续生成')
    await expect(tail(page)).toContainText('继续生成')
    assert.equal(await page.evaluate(() => getSelection()!.toString()), '正在选择', 'stream replaced an unchanged part of the current answer')

    if (turns >= 120) {
      // Long streams should not keep painting distant history.
      await expect.poll(() => page.evaluate(() => Array.from(document.querySelectorAll('.message-group'))
        .some(group => !group.firstElementChild!.checkVisibility({ contentVisibilityAuto: true })))).toBe(true)
    }
    const opened = driver.waitForEvent('window')
    await page.evaluate(() => window.boteam.invoke('openChatWindow', { chatId: 'chat' }))
    const second = await opened
    second.on('pageerror', error => errors.push(error.message))
    await expect(tail(second)).toContainText(`第${sampleCount + 1}段`)
    await chunk(' 同步')
    for (const window of [page, second]) await expect(tail(window)).toContainText('同步')
    await tail(second).locator('code').evaluate(element => getSelection()!.selectAllChildren(element))
    await chunk(' 结束')
    if (intent === '--history') {
      await checkQuestion(page, second, driver, expect)
      // The adapter receives the answer before both windows apply the new
      // history version. A jump using the previous cursor would be cancelled.
      for (const view of [page, second]) {
        await expect(view.locator('.native-questions')).toHaveCount(0)
        await expect(tail(view)).toBeInViewport()
      }
      await checkWindowFlags(page, second, expect)
    }
    await chunk(null)
    for (const window of [page, second]) {
      await expect(tail(window)).toContainText('结束')
      await expect(tail(window)).toBeInViewport()
    }
    assert.equal(await second.evaluate(() => getSelection()!.toString()), '正在选择', 'completion remounted unchanged reply content')
    if (paged && intent !== '--all' && intent !== '--profile') await showAll(page, expect, turns + 1)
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
        const resize = (width: string) => log.evaluate((node, width) => new Promise<number>(resolve => {
          node.style.width = width
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(node.scrollHeight)))
        }), width)
        const narrow = await resize('142px')
        assert.ok(narrow > original)
        const index = Math.floor(turns / 4)
        await (await scrollRail(page,index)).evaluate((node: HTMLElement) => node.click())
        const prompt = page.locator('#message-p' + index)
        await expect(prompt).toBeInViewport()
        assert.equal(await height(), narrow)
        assert.equal(await resize(''), original)
        const text = '检查结果 ' + Math.floor(turns * 0.75)
        assert.equal(await page.evaluate(value => {
          getSelection()!.removeAllRanges()
          return window.find(value) && getSelection()!.toString() === value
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

// Keep diagnostics separate from the click benchmark. A renderer request
// includes SQLite, Electron transport and the preload bridge. These times
// overlap. A request at the current revision measures an empty response.
async function profileHistory(driver: ElectronApplication, page: Page, expect: typeof import('@playwright/test').expect, turns: number) {
  const cdp = await page.context().newCDPSession(page)
  async function footprint() {
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await cdp.send('HeapProfiler.collectGarbage')
    const { usedSize } = await cdp.send('Runtime.getHeapUsage')
    const { nodes } = await cdp.send('Memory.getDOMCounters')
    return { heapBytes: usedSize, nodes, replies: await page.locator('.bot-message').count() }
  }
  try {
    const log = page.getByRole('log', { name: '消息记录' })
    await expect(log).toHaveAttribute('aria-live', 'polite')
    const recent = await footprint()
    const samples = []
    for (let i = 0; i < 9; i++) {
      const local = await driver.evaluate(({ app }) => app.measureSnapshot())
      assert.equal(local.count, 2 * turns)
      const request = await page.evaluate(async () => {
        const start = performance.now()
        const state = await window.boteam.invoke('snapshot')
        const middle = performance.now()
        const delta = await window.boteam.invoke('snapshot', { since: state.revision, sections: true })
        return { count: state.messages.length, same: 'since' in delta && delta.since === delta.revision && delta.revision === state.revision,
          full: middle - start, unchanged: performance.now() - middle }
      })
      assert.equal(request.count, local.count)
      if (i >= 2 && request.same) samples.push({ local: local.ms, full: request.full, unchanged: request.unchanged })
    }
    assert.ok(samples.length >= 5, 'workspace did not reach a stable revision')
    await showAll(page, expect, turns)
    const expanded = await footprint()
    assert.ok(recent.replies < expanded.replies && expanded.replies === turns)
    console.log('History profile ' + JSON.stringify({ turns, recent, expanded, samplesMs: samples }))
  } finally { await cdp.detach() }
}

async function checkImages(page: Page, turns: number, expect: typeof import('@playwright/test').expect) {
  const preview = (index: number) => page.locator('#message-p' + index + ' img.attachment-preview')
  const bottom = page.locator('#message-r' + (turns-1))
  const max = { timeout: 20_000 }
  await expect(preview(turns - 1)).toBeVisible(max)
  assert.ok(await page.locator('img.attachment-preview').count() < 30, 'offscreen thumbnails loaded on open')
  await expect(bottom).toBeInViewport()
  const gap = () => page.locator('.message-scroll').evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)
  await expect.poll(gap).toBeLessThanOrEqual(2)
  await page.locator('.message-nav-marker').first().evaluate((node: HTMLElement) => node.click())
  await expect(preview(0)).toBeInViewport(max)
  await expect(page.locator('#message-r0')).toContainText('保留原有消息')
  await page.getByRole('button', { name: '回到底部' }).click()
  await expect(preview(turns-1)).toBeVisible(max)
  await expect(bottom).toBeInViewport()
  await expect.poll(gap).toBeLessThanOrEqual(2)
}

async function showAll(page: Page, expect: typeof import('@playwright/test').expect, turns: number) {
  await page.getByRole('button', { name: '在对话中查找', exact: true }).click()
  const button = page.getByRole('button', { name: '显示全部消息', exact: true })
  await button.click()
  await expect(page.locator('.bot-message')).toHaveCount(turns, { timeout: 30_000 })
  await expect(button).toHaveCount(0)
  await page.getByRole('button', { name: '关闭查找', exact: true }).click()
  await expect(page.locator('#message-r0 code')).toHaveText('build')
}

async function checkWindowFlags(page: Page, second: Page, expect: typeof import('@playwright/test').expect) {
  // A separately opened window pins the conversation. The main window
  // observes the change and clears it without reloading the conversation.
  const pins = page.getByRole('region', { name: '置顶', exact: true })
  const otherPins = second.getByRole('region', { name: '置顶', exact: true })
  await expect(pins).toHaveCount(0)
  await page.locator('.message-nav-marker').first().evaluate((node: HTMLElement) => node.click())
  await expect(page.locator('#message-p0')).toBeInViewport()
  const delta = await second.evaluate(async () => {
    const {revision} = await window.boteam.invoke('snapshot')
    await window.boteam.invoke('setChatPinned', { chatId:'chat', pinned:true })
    const next = await window.boteam.invoke('snapshot', { since:revision, sections:true })
    return { full: 'messages' in next, flags:'sections' in next && next.sections?.find(s => s.section === 'chatFlags')?.chats }
  })
  assert.equal(delta.full, false)
  assert.deepEqual(delta.flags, [{ id:'chat', pinned:true, unread:false }])
  await expect(pins).toHaveCount(1)
  await expect(otherPins.locator('.thread-row')).toHaveCount(1)
  await expect(page.locator('#message-p0')).toBeInViewport()
  await pins.locator('.thread-row').focus()
  await pins.getByRole('button', { name: '取消置顶聊天', exact: true }).click()
  await expect(pins).toHaveCount(0)
  await expect(otherPins).toHaveCount(0)
  await expect(second.getByRole('region', { name: '最近', exact: true }).locator('.thread-row')).toHaveCount(1)
  await expect(page.locator('#message-p0')).toBeInViewport()
  await page.getByRole('button', { name: '回到底部' }).click()
}

async function checkQuestion(page: Page, second: Page, driver: ElectronApplication, expect: typeof import('@playwright/test').expect) {
  await page.evaluate(() => getSelection()!.removeAllRanges())
  await driver.evaluate(({ app }) => app.ask())
  const other = page.getByRole('radio', {name:'其他'})
  const input = page.getByRole('textbox', {name:'采用哪个计划？'})
  await other.check()
  await input.fill('先核对数据库')
  await page.locator('.message-nav-marker').first().evaluate((node: HTMLElement) => node.click())
  await expect(page.locator('#message-p0')).toBeInViewport()
  await expect(input).not.toBeVisible()
  await page.getByRole('button', {name:'回到底部'}).click()
  await expect(other).toBeChecked()
  await expect(input).toHaveValue('先核对数据库')
  await expect(second.getByRole('button', {name:'提交回答'})).toBeVisible()
  await page.getByRole('button', {name:'提交回答'}).click()
  await expect.poll(() => driver.evaluate(({app}) => app.answer)).toBe('先核对数据库')
}

async function scrollRail(page: Page,index: number) {
  const list=page.locator('.message-nav-list')
  await list.evaluate((el,index)=>{
    const height=el.querySelector('[data-turn]')!.getBoundingClientRect().height
    el.scrollTop=index*height
  },index)
  const marker=list.locator('[data-turn="'+index+'"]')
  await marker.waitFor({state:'attached'})
  return marker
}

async function checkHistory(page: Page, turns: number, expect: typeof import('@playwright/test').expect) {
  const scroller = page.locator('.message-scroll')
  // Interact before any of the old turns has entered the page. A navigation
  // marker must reveal its target even during a drag.
  const jump = async (index: number) => (await scrollRail(page,index)).evaluate((n: HTMLElement) => n.click())
  const marker = (i: number) => page.locator('.message-nav-marker[data-turn="' + i + '"]')
  // Move keyboard focus across a group boundary. The focused and active
  // markers may be thousands of messages apart, with exactly one tab stop.
  // Let initial bottom alignment and the composer's autofocus finish before
  // placing keyboard focus on the rail. A slow first paint can otherwise
  // redirect the very first key back into the composer.
  await page.bringToFront()
  await expect(page.locator('.message-log')).toHaveAttribute('data-measured','')
  await expect(page.getByRole('navigation', { name:'消息导航' })).toBeVisible()
  await expect(marker(turns-1)).toHaveAttribute('aria-current','location')
  const initial = await scrollRail(page,127)
  await initial.focus()
  await expect(initial).toBeFocused()
  await initial.press('ArrowDown')
  await expect(marker(128)).toBeFocused()
  await expect(marker(128)).toHaveAttribute('data-target', 'true')
  await expect(page.locator('.message-nav-marker[tabindex="0"]')).toHaveCount(1)
  await expect(marker(128)).toHaveAttribute('tabindex', '0')
  assert.equal(await marker(127).evaluate(node => node.style.getPropertyValue('--marker-progress')), '0.7')
  await page.keyboard.press('Home')
  await expect(marker(0)).toBeFocused()
  await expect(marker(128)).toHaveAttribute('tabindex', '-1')
  await page.keyboard.press('End')
  await expect(marker(turns - 1)).toBeFocused()
  await page.keyboard.press('Escape')
  await marker(turns - 1).evaluate(node => node.blur())
  const target = Math.floor(turns / 3)
  await jump(target)
  await expect(page.locator('#message-p' + target)).toBeInViewport()
  await expect(page.locator('#message-r' + (turns-1))).toHaveCount(0)
  await expect(page.locator('.message-nav-marker[data-turn="' + target + '"]')).toHaveAttribute('aria-current','location')
  const edge = await scroller.evaluate(s => {
    const first = s.querySelector('.user-message')
    const code = s.querySelector('.bot-message code')
    getSelection()!.selectAllChildren(code!)
    s.scrollTop = (first as HTMLElement).offsetHeight + 320
    return { id:first!.id, y:first!.getBoundingClientRect().top, count:s.querySelectorAll('.bot-message').length }
  })
  await expect.poll(() => page.locator('.bot-message').count()).toBeGreaterThan(edge.count)
  const after = await page.evaluate(id => ({
    y:document.getElementById(id)!.getBoundingClientRect().top, selected:getSelection()!.toString()
  }), edge.id)
  assert.ok(Math.abs(after.y-edge.y) <= 2, 'prepending earlier messages moved the reading position')
  assert.equal(after.selected, 'build')
  const combined = await page.evaluate(id => {
    const first = document.getElementById(id)
    const left = first!.closest('.message-group')!.previousElementSibling!.querySelector('article:last-of-type code')
    const range = document.createRange()
    range.setStartBefore(left!)
    range.setEndAfter(first!)
    getSelection()!.removeAllRanges()
    getSelection()!.addRange(range)
    const text = getSelection()!.toString()
    getSelection()!.removeAllRanges()
    return text
  }, edge.id)
  assert.match(combined, /build[\s\S]+检查工作区/)
  await page.getByRole('button', { name:'回到底部' }).click()
  await expect(page.locator('#message-r' + (turns-1))).toBeInViewport()
  await expect(page.locator('#message-p0')).toHaveCount(0)
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await page.keyboard.press(modifier + '+f')
  const find = page.getByRole('searchbox', { name:'在对话中查找' })
  await find.fill('检查结果 12')
  const latestMatch = (prefix: string) => Array.from({ length: turns }, (_, i) => i).findLast(i => String(i).startsWith(prefix))
  const latestHit = latestMatch('12')!
  const hit = page.locator('[data-history-match]')
  await expect(hit).toBeInViewport()
  await expect(hit).toHaveAttribute('id', 'message-r' + latestHit)
  await find.press('Enter')
  await expect(hit).toHaveAttribute('id', 'message-r' + Array.from({length: latestHit}, (_, i) => i).findLast(i => String(i).startsWith('12')))
  await find.press('Shift+Enter')
  await expect(hit).toHaveAttribute('id', 'message-r' + latestHit)
  await find.fill('中的目标短语')
  await expect(hit).toHaveAttribute('id', 'message-r11')
  await expect.poll(() => page.evaluate(() => {
    const range = CSS.highlights.get('boteam-message-match')?.values().next().value
    if (!range) return null
    const row = (range as Range).getBoundingClientRect()
    const area = document.querySelector('.message-scroll')!.getBoundingClientRect()
    return row.top >= area.top + 60 && row.bottom <= area.bottom && range.toString()
  })).toBe('中的目标短语')
  await find.fill('检查结果 0')
  await expect(hit).toHaveAttribute('id', 'message-r0')
  await page.getByRole('button', {name:'回到底部'}).click()
  await expect(page.locator('#message-r' + (turns-1))).toBeInViewport()
  await find.press('Enter')
  await expect(hit).toBeInViewport()
  await expect(hit).toHaveAttribute('id', 'message-r0')
  await find.press('Escape')
  await expect(find).toHaveCount(0)
  await expect(hit).toHaveCount(0)
  assert.equal(await page.evaluate(() => CSS.highlights.has('boteam-message-match')), false)
  await page.keyboard.press(modifier + '+k')
  const search = page.getByRole('searchbox', {name:'搜索会话名称或消息'})
  await search.fill('检查结果 3')
  await page.locator('.search-results button').first().click()
  await expect(page.locator('#message-r' + latestMatch('3'))).toBeInViewport()
  await page.keyboard.press(modifier + '+k')
  await expect(search).toHaveValue('检查结果 3')
  const results=page.locator('.search-results .message-result')
  await page.getByRole('combobox',{name:'筛选 Bot'}).selectOption('b')
  await page.getByRole('checkbox',{name:'包含归档'}).check()
  await expect(results).toHaveCount(32)
  await expect(results.first().locator('mark')).toHaveText('检查结果 3')
  await expect(results.first()).toContainText('Tester')
  await page.getByRole('button',{name:'加载更多消息'}).click()
  await expect(results).toHaveCount(64)
  const earlier=results.nth(45)
  const earlierId=await earlier.getAttribute('data-match')
  await earlier.scrollIntoViewIfNeeded()
  await earlier.click()
  await expect(page.locator('#message-'+earlierId)).toBeInViewport()
  await page.keyboard.press(modifier + '+k')
  await expect(page.getByRole('checkbox',{name:'包含归档'})).toBeChecked()
  await expect(page.getByRole('combobox',{name:'筛选 Bot'})).toHaveValue('b')
  await expect(earlier).toBeInViewport()
  await expect(earlier).toHaveAttribute('aria-current','true')
  await search.press('Escape')
  await expect(search).toHaveCount(0)
  await page.getByRole('button', {name:'聊天概览', exact:true}).click()
  await page.getByRole('button', {name:'旧消息中的来源'}).click()
  await expect(page.locator('#message-p8')).toBeInViewport()
  await jump(0)
  await expect(page.locator('#message-p0')).toBeInViewport()
  await jump(turns-1)
  await expect(page.locator('#message-r' + (turns-1))).toBeInViewport()
}
