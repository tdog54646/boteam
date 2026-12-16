// Desktop E2E acceptance test for Codex-style conversation timeline, animations,
// multi-CLI compatibility (Codex / Claude Code / AGY), and multi-format click-to-render previews.
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { crc32, deflateRawSync, deflateSync } from 'node:zlib'
import { Workspace } from '../desktop/workspace.mts'

declare global {
  interface Window {
    regionResult: Promise<{annotation: import('../src/RegionCapture.tsx').SelectedRegion['annotation']; sourceId?: string; pixel: number[]}>
  }
  var linkProbe: {copies: string[]; external: string[]}
  var originalFilePopup: Electron.Menu['popup']
  var fileMenuProbe: {labels: string[]; targets: string[]; canCopyText: boolean} | null
  var fileMenuIndex: number
}

async function expectPreviewSelection(locator: Locator, { file, text, location, comment }: {file: RegExp | string; text: string; location?: string; comment?: string}) {
  await expect(locator).toHaveText(text)
  await locator.scrollIntoViewIfNeeded()
  const selection = await locator.evaluate((node, keepSelection) => {
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = window.getSelection()
    selection!.removeAllRanges()
    selection!.addRange(range)
    const result = {
      text: selection!.toString(),
      file: node.closest<HTMLElement>('[data-annotation-source]')?.dataset.annotationSource,
      location: node.closest<HTMLElement>('[data-annotation-locator]')?.dataset.annotationLocator,
      width: range.getBoundingClientRect().width,
    }
    if (!keepSelection) selection!.removeAllRanges()
    return result
  }, Boolean(comment))
  expect(selection.text).toBe(text)
  expect(selection.file).toMatch(file)
  if (location) expect(selection.location).toBe(location)
  expect(selection.width).toBeGreaterThan(0)
  if (comment) {
    const page = locator.page()
    await page.getByRole('button', { name: '添加到对话', exact: true }).click()
    const input = page.getByRole('textbox', { name: '可选评论' })
    await input.fill(comment)
    await input.press('Enter')
    await page.getByRole('button', { name: '1 条注释', exact: true }).click()
    const summary = page.getByRole('group', { name: '1 条注释', exact: true })
    await expect(summary.locator('blockquote')).toHaveText(text)
    await expect(summary.locator('small')).toHaveText([selection.file, selection.location].filter(Boolean).join(' · '))
    await expect(summary).toContainText(comment)
    await page.getByRole('button', { name: '移除所有注释' }).click()
    await expect(page.getByRole('button', { name: '1 条注释', exact: true })).toHaveCount(0)
  }
}

async function expectRegionCapture(page: Page, tab: Locator, expectedFile: string | RegExp, expectedLocation: string) {
  await tab.getByRole('button', { name: '框选区域', exact: true }).click()
  const layer = tab.locator('.fp-region-layer')
  await expect(layer).toBeVisible()
  const rect = await layer.boundingBox()
  await page.evaluate(() => {
    window.regionResult = new Promise(resolve => {
      document.addEventListener('boteam:region-selected', async ({detail}) => {
        const {annotation, source} = detail
        const image = new Image()
        image.src = detail.imageDataUrl
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 1
        const ctx = canvas.getContext('2d')
        ctx!.drawImage(image, 0, 0, 1, 1)
        resolve({annotation, sourceId:source.dataset.annotationSourceId, pixel:[...ctx!.getImageData(0,0,1,1).data]})
      }, {once: true})
    })
  })
  // Drag up and left across the red half of the source. The right half is blue.
  await page.mouse.move(rect!.x + rect!.width * 0.34, rect!.y + rect!.height * 0.6)
  await page.mouse.down()
  await page.mouse.move(rect!.x + rect!.width * 0.1, rect!.y + rect!.height * 0.2, {steps:5})
  await page.mouse.up()
  await expect(page.getByRole('group', {name:'所选区域操作'})).toBeVisible()
  const {annotation, sourceId, pixel} = await page.evaluate(() => window.regionResult)
  expect(annotation.source).toMatch(expectedFile)
  expect(annotation.sourceId).toBe(sourceId)
  expect(annotation.locator).toBe(expectedLocation)
  for (const [key,value] of Object.entries({x:0.1, y:0.2, width:0.24, height:0.4})) {
    expect(annotation.region[key as keyof typeof annotation.region]).toBeCloseTo(value, 2)
  }
  expect(pixel).toEqual([255, 0, 0, 255])
  await page.getByRole('button', {name:'添加到对话',exact:true}).click()
  const editor = page.getByRole('textbox', {name:'可选评论'})
  await editor.fill('请检查红色区域')
  await editor.press('Enter')
  await expect(page.getByRole('button', {name:'原文注释 1'})).toBeVisible()
  await page.getByRole('button', {name:'1 条注释',exact:true}).click()
  const summary = page.getByRole('group', {name:'1 条注释',exact:true})
  await expect(summary).toContainText('请检查红色区域')
  await expect(summary.locator('img')).toBeVisible()
  await page.getByRole('button', {name:'移除所有注释'}).click()
  await expect(page.getByRole('button', {name:'原文注释 1'})).toHaveCount(0)
  await tab.getByRole('button', {name:'框选区域'}).click()
}

function twoColorPng() {
  const width = 240, height = 120
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const pixels = Buffer.alloc(height * (width * 3 + 1))
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) pixels[y * (width * 3 + 1) + 1 + x * 3 + (x < width / 2 ? 0 : 2)] = 255
  }
  function chunk(name: string, data: Buffer) {
    const body = Buffer.concat([Buffer.from(name), data])
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    checksum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, checksum])
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR',header), chunk('IDAT',deflateSync(pixels)), chunk('IEND',Buffer.alloc(0))])
}

async function verifySentMessageActions(page: Page, log: Locator) {
  const original = '帮我调研 InferRSI 并生成可视化与办公文档产物'
  const article = log.locator('#message-u1')
  const bubble = article.getByLabel('你的消息', {exact:true})
  const copy = article.getByRole('button', {name:'复制消息', exact:true})
  const edit = article.getByRole('button', {name:'编辑消息', exact:true})
  const editor = article.getByRole('textbox', {name:'编辑消息', exact:true})
  const composer = page.getByRole('textbox', {name:'消息内容', exact:true})
  const draft = '这是输入框里未发送的草稿'
  await composer.fill(draft)
  await page.mouse.move(0, 0)
  if (await page.evaluate(() => matchMedia('(hover: hover)').matches)) {
    await expect.poll(() => copy.evaluate(node => node.checkVisibility({opacityProperty:true}))).toBe(false)
  }
  await bubble.hover()
  await expect(copy).toBeVisible()
  await expect(edit).toBeVisible()
  await expect.poll(() => copy.evaluate(node => node.checkVisibility({opacityProperty:true}))).toBe(true)
  await expect(log.locator('#message-m1').getByRole('button', {name:'编辑消息'})).toHaveCount(0)
  // The real native write is intercepted by installLinkProbes in this fixture.
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Write permission denied.', 'NotAllowedError') }
  })
  const replyArticle = log.locator('#message-m1')
  const replyText = await page.evaluate(async () =>
    (await window.boteam.invoke('snapshot')).messages.find(message => message.id === 'm1')!.text)
  await replyArticle.getByRole('button', {name:'复制回复', exact:true}).click()
  await expect(replyArticle.getByRole('button', {name:'已复制回复', exact:true})).toBeVisible()
  await bubble.hover()
  await copy.click()
  await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies)).toEqual([replyText,original])
  await expect(article.getByRole('button', {name:'已复制消息', exact:true})).toBeVisible()
  const rejectsInvalid = await page.evaluate(async () => {
    for (const text of [null, {}, '', 'x'.repeat(4 * 1024 * 1024 + 1)]) {
      try { await window.boteam.invoke('copyMessageText', {text: text as string}); return false } catch {}
    }
    await window.boteam.invoke('copyMessageText', {text:'文'.repeat(200000)})
    return true
  })
  expect(rejectsInvalid).toBe(true)
  expect(await app.evaluate(() => globalThis.linkProbe.copies.splice(0).map(text => text.length)))
    .toEqual([replyText.length,original.length,200000])
  await page.evaluate(() => { Reflect.deleteProperty(navigator.clipboard, 'writeText') })
  await page.mouse.move(0, 0)
  await page.keyboard.press('Tab')
  await expect(edit).toBeFocused()
  await expect.poll(() => edit.evaluate(node => node.checkVisibility({opacityProperty:true}))).toBe(true)
  await page.keyboard.press('Enter')
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue(original)
  await editor.fill('  ')
  await expect(article.getByRole('button', {name:'发送', exact:true})).toBeDisabled()
  await editor.fill('临时修改')
  await editor.press('Shift+Enter')
  await expect(editor).toHaveValue('临时修改\n')
  await article.getByRole('button', {name:'取消', exact:true}).click()
  await expect(editor).toHaveCount(0)
  await expect(bubble).toContainText(original)
  await bubble.hover()
  await edit.click()
  await expect(editor).toHaveValue(original)
  await editor.fill('按 Esc 丢弃的内容')
  await editor.press('Escape')
  await expect(editor).toHaveCount(0)
  await expect(bubble).toContainText(original)
  await expect(composer).toHaveValue(draft)
  await composer.fill('')
}

async function verifySentAttachmentEdit(page: Page, log: Locator) {
  // The fixture group only replies to mentions. Editing this unaddressed message must not invoke a provider.
  const original = '附上评审说明'
  const revised = '附上新版评审说明\n请查看附件中的链接。'
  const draft = '保留群聊草稿'
  const readState = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  const before = await readState()
  const source = before.messages.find(message => message.text === original)
  const changedFile = join(projectDir, 'src/pipeline.py')
  await writeFile(changedFile, '# User change after the original message\n')
  await expect(log).toContainText('评审后追加的旧消息')
  const composer = page.getByRole('textbox', {name:'消息内容', exact:true})
  await composer.fill(draft)
  const article = log.locator('.user-message').filter({hasText:original})
  await article.getByLabel('你的消息', {exact:true}).hover()
  await article.getByRole('button', {name:'编辑消息', exact:true}).click()
  const editor = log.getByRole('textbox', {name:'编辑消息', exact:true})
  await expect(editor).toHaveValue(original)
  await expect(log.locator('.sent-attachments')).toContainText('已发送的评审.md')
  await editor.fill(revised)
  await editor.dispatchEvent('keydown', {key:'Enter', isComposing:true})
  await expect(editor).toHaveValue(revised)
  await log.getByRole('button', {name:'发送', exact:true}).click()
  await expect(editor).toHaveCount(0)
  await expect(log).not.toContainText(original)
  await expect(log).not.toContainText('评审后追加的旧消息')
  await expect(log.locator('#message-group-previews')).toBeVisible()
  const edited = log.locator('.user-message').filter({hasText:'附上新版评审说明'})
  await expect(edited).toContainText('请查看附件中的链接。')
  await expect(edited.locator('.sent-attachments')).toContainText('已发送的评审.md')
  const after = await readState()
  expect(after.chats).toHaveLength(before.chats.length)
  const history = after.messages.filter(message => message.chatId === source!.chatId)
  expect(history.map(message => message.text)).toEqual([before.messages.find(m => m.id === 'group-previews')!.text, revised])
  const sent = history.at(-1)
  expect(sent!.author).toBe('user')
  expect(Date.parse(sent!.createdAt)).toBeGreaterThan(Date.parse(source!.createdAt))
  expect(sent!.recipients).toEqual([])
  expect(after.tasks.filter(task => task.messageId === sent!.id)).toHaveLength(0)
  expect(sent!.attachments).toHaveLength(1)
  const preview = await page.evaluate(payload => window.boteam.invoke('attachmentPreview', payload), {
    chatId:sent!.chatId, attachmentId:sent!.attachments[0]!.id,
  })
  expect('content' in preview && preview.content).toBe(`[附件评审网页](${reviewUrl})`)
  expect(await readFile(changedFile, 'utf8')).toBe('# User change after the original message\n')
  await expect(composer).toHaveValue(draft)
}

async function installLinkProbes(app: ElectronApplication) {
  await app.evaluate(({ clipboard, shell, session }) => {
    globalThis.linkProbe = { copies: [], external: [] }
    Object.assign(clipboard, {writeText(text: string) { globalThis.linkProbe.copies.push(text) }})
    shell.openExternal = async (url: string) => { globalThis.linkProbe.external.push(url) }
    session.fromPartition('boteam-panel-web').protocol.handle('https', () =>
      new Response('<title>评审网页测试</title><a href="https://preview.example.test/next" style="position:fixed;inset:0">下一页</a>',
        { headers: { 'Content-Type':'text/html; charset=utf-8' } }))
  })
}

async function expectLinkMenu(page: Page) {
  const menu = page.getByRole('menu', { name:'链接操作' })
  await expect(menu.getByRole('menuitem')).toHaveText(['新标签页','默认浏览器','复制链接'])
  await expect(page.getByRole('group', { name:'所选文本操作' })).toBeHidden()
  return menu
}

async function verifyWebLinkMenu(app: ElectronApplication, page: Page, groupFiles: Locator, rightPanel: Locator, activeTab: Locator) {
  const selectionActions = page.getByRole('group', { name:'所选文本操作' })
  async function openMenu(link: Locator) {
    await link.click({ button:'right' })
    return expectLinkMenu(page)
  }
  const chatLink = groupFiles.getByRole('link', { name:'评审网页', exact:true })
  const docLink = activeTab.getByRole('link', { name:'评审网页', exact:true })
  // Reproduce a context click on a selected link with the annotation toolbar already showing.
  await chatLink.scrollIntoViewIfNeeded()
  await chatLink.evaluate(link => {
    const range = document.createRange()
    range.selectNodeContents(link)
    const selection = getSelection()
    selection!.removeAllRanges()
    selection!.addRange(range)
  })
  await expect(selectionActions).toBeVisible()
  const chatMenu = await openMenu(chatLink)
  await chatMenu.getByRole('menuitem', { name:'复制链接' }).click()
  await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies)).toEqual([reviewUrl])
  const docMenu = await openMenu(docLink)
  await docMenu.getByRole('menuitem', { name:'默认浏览器' }).click()
  await expect.poll(() => app.evaluate(() => globalThis.linkProbe.external)).toEqual([reviewUrl])

  const tabs = rightPanel.getByRole('tablist', { name:'工作区标签' }).getByRole('tab')
  const before = await tabs.count()
  // An explicit new-tab action must create a fresh tab, including for a URL already open.
  for (const expectedCount of [before + 1, before + 2]) {
    const menu = await openMenu(chatLink)
    await menu.getByRole('menuitem', { name:'新标签页' }).click()
    await expect(tabs).toHaveCount(expectedCount)
    await expect(activeTab.getByRole('textbox', { name:'网页地址' })).toHaveValue(reviewUrl)
    await expect(tabs.filter({hasText:'评审网页测试'})).toHaveCount(expectedCount - before)
  }
  await activeTab.locator('webview').click({ button:'right', position:{x:30,y:40} })
  const guestMenu = await expectLinkMenu(page)
  await guestMenu.getByRole('menuitem', {name:'复制链接'}).click()
  await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies)).toEqual([reviewUrl,'https://preview.example.test/next'])
  await chatLink.focus()
  await chatLink.press('Shift+F10')
  const keyboardMenu = await expectLinkMenu(page)
  await page.keyboard.press('Escape')
  await expect(keyboardMenu).toBeHidden()
  await chatLink.click()
  await expect(activeTab.getByRole('textbox', {name:'网页地址'})).toHaveValue(reviewUrl)
  await expect(tabs).toHaveCount(before + 2)
}

async function verifyNativeFileMenu(app: ElectronApplication, page: Page, groupFiles: Locator, externalCard: Locator, activeTab: Locator) {
  // Inspect the real Electron Menu, replacing only the OS popup in this hidden test window.
  await app.evaluate(({ Menu }) => {
    globalThis.originalFilePopup = Menu.prototype.popup
    Menu.prototype.popup = function (options) {
      globalThis.fileMenuProbe = {
        labels: this.items.map(i => i.type === 'separator' ? '-' : i.label),
        targets: this.items[2]!.submenu!.items.map(i => i.label),
        canCopyText: this.items[6]!.enabled,
      }
      this.items[globalThis.fileMenuIndex]!.click()
      options!.callback!()
    }
  })
  async function choose(locator: Locator, index: number) {
    await app.evaluate((_, index) => { globalThis.fileMenuProbe = null; globalThis.fileMenuIndex = index }, index)
    await locator.click({ button:'right' })
    await expect.poll(() => app.evaluate(() => globalThis.fileMenuProbe)).not.toBeNull()
    const {labels, targets, canCopyText} = (await app.evaluate(() => globalThis.fileMenuProbe))!
    expect(targets.length).toBeGreaterThan(0)
    expect(labels).toEqual(['打开文件', '在 ' + targets[0] + ' 中打开', '打开方式', '-', '另存为…', '复制路径', '复制文件内容',
      process.platform === 'darwin' ? '在 Finder 中显示' : '在文件夹中显示'])
    await expect(page.getByRole('group', {name:'所选文本操作'})).toBeHidden()
    return canCopyText
  }
  try {
    expect(await choose(externalCard, 5)).toBe(true)
    const path = await realpath(externalReadme)
    await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies.at(-1))).toBe(path)
    await choose(groupFiles.locator('.md-file-link').filter({hasText:'README.md'}), 0)
    await expect(activeTab.getByRole('heading', { name:'临时目录的评审说明' })).toBeVisible()
    await choose(activeTab.getByRole('button', {name:'查看相邻文件'}), 6)
    await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies.at(-1))).toBe('# 临时目录的补充说明\n')
    expect(await choose(groupFiles.locator('.md-file-link').filter({hasText:'paper.pdf'}), 5)).toBe(false)
    await expect.poll(() => app.evaluate(() => globalThis.linkProbe.copies.at(-1))).toMatch(/paper\.pdf$/)
    await expect(activeTab.getByRole('heading', { name:'临时目录的评审说明' })).toBeVisible()
  } finally {
    await app.evaluate(({ Menu }) => { Menu.prototype.popup = globalThis.originalFilePopup })
  }
}

function buildZipBuffer(fileEntries: [string, string | Buffer][]) {
  const localParts = []
  const centralParts = []
  let offset = 0
  for (const [name, content] of fileEntries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const compBuf = deflateRawSync(rawBuf)
    const checksum = crc32(rawBuf) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, compBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(checksum, 16)
    central.writeUInt32LE(compBuf.length, 20)
    central.writeUInt32LE(rawBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += 30 + nameBuf.length + compBuf.length
  }
  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(fileEntries.length, 8)
  eocd.writeUInt16LE(fileEntries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, centralBuf, eocd])
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-codex-ui-')))
const projectDir = join(root, 'infer-project')
const externalDir = await mkdtemp(join(tmpdir(), 'boteam-external-preview-'))
const externalReadme = join(externalDir, 'work-alias', 'README.md')
const reviewUrl = 'https://preview.example.test/review?format=markdown&view=files#notes'
const executable = process.env.BOTEAM_TEST_EXECUTABLE
let app!: ElectronApplication

async function createSampleWorkspaceFiles() {
  await mkdir(join(projectDir, 'src'), { recursive: true })
  await mkdir(join(projectDir, 'reports'), { recursive: true })
  await mkdir(join(externalDir, 'work'))
  await symlink(join(externalDir, 'work'), join(externalDir, 'work-alias'), 'dir')
  await writeFile(join(externalDir, 'work', 'README.md'),
    '# 临时目录的评审说明\n\n[查看相邻文件](details.md) · [评审网页](' + reviewUrl + ')\n')
  await writeFile(join(externalDir, 'work', 'details.md'), '# 临时目录的补充说明\n')
  await writeFile(join(externalDir, 'independent note.md'), '# 从绝对路径打开的文件\n')

  // 1. Source code file for :line citation highlight & scroll verification
  const pyLines = Array.from({ length: 45 }, (_, i) => {
    const n = i + 1
    if (n === 28) return 'def compute_paired_speedup_interval(samples: list[float]) -> tuple[float, float]:'
    return `# line ${n} pipeline helper`
  })
  await writeFile(join(projectDir, 'src/pipeline.py'), pyLines.join('\n') + '\n')

  // 2. HTML interactive report (inline <script>, onclick handlers, localStorage, SVG/DOM init, clipboard copy)
  await writeFile(
    join(projectDir, 'reports/dashboard.html'),
    `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>:root[data-theme="dark"]{background:#12161f;color:#f1f5f9;}</style></head><body>
      <header><h1 id="report-heading">配对加速比可视化面板</h1><button id="theme-btn" type="button" onclick="toggleTheme()">🌙 深色模式</button>
        <a href="https://preview.example.test/notes">使用说明</a></header>
      <p>8/9 测量变快，中位加速比 1.11x</p>
      <div id="ferrers-box"><input id="n-slider" type="range" min="2" max="8" value="5" oninput="renderFerrers(Number(this.value))"><span id="partition-count">未初始化</span><svg id="ferrers-svg" width="120" height="60"></svg></div>
      <button id="copy-code-btn" type="button" onclick="copyCode()">复制代码</button><span id="copy-status">待复制</span>
      <script>
        const savedTheme = localStorage.getItem('demo-theme') || 'light';
        document.documentElement.dataset.theme = savedTheme;
        function toggleTheme() {
          const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
          document.documentElement.dataset.theme = next;
          localStorage.setItem('demo-theme', next);
          document.getElementById('theme-btn').textContent = next === 'dark' ? '☀️ 浅色模式' : '🌙 深色模式';
        }
        function renderFerrers(n) {
          const counts = { 2: 1, 3: 2, 4: 4, 5: 6, 6: 10, 7: 14, 8: 21 };
          document.getElementById('partition-count').textContent = '真分拆数: ' + (counts[n] ?? 0);
          const svg = document.getElementById('ferrers-svg');
          svg.innerHTML = Array.from({ length: n }, (_, i) => '<circle cx="' + (12 + i * 16) + '" cy="24" r="5" />').join('');
        }
        async function copyCode() {
          await navigator.clipboard.writeText('def accel_asc(n): yield [n]');
          document.getElementById('copy-status').textContent = '已复制';
        }
        renderFerrers(5);
        let parentBlocked = false;
        try { void window.parent.document.title; } catch { parentBlocked = true; }
        document.body.dataset.parentIsolated = String(parentBlocked && typeof window.boteam === 'undefined');
      </script>
    </body></html>`,
  )

  // 3. Multi-sheet OpenXML .xlsx
  const xlsxBuf = buildZipBuffer([
    ['xl/workbook.xml', `<workbook><sheets><sheet name="汇总指标" sheetId="1" r:id="rId1"/><sheet name="轮次明细" sheetId="2" r:id="rId2"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`],
    ['xl/worksheets/sheet1.xml', `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>基线耗时</t></is></c><c r="B1" t="inlineStr"><is><t>候选耗时</t></is></c></row><row r="2"><c r="A2"><v>6</v></c><c r="B2"><v>9</v></c></row></sheetData></worksheet>`],
    ['xl/worksheets/sheet2.xml', `<worksheet><sheetData><row r="1"/><row r="9"><c r="A9" t="inlineStr"><is><t>中位加速比 1.11x</t></is></c></row></sheetData></worksheet>`],
  ])
  await writeFile(join(projectDir, 'reports/metrics.xlsx'), xlsxBuf)

  // 4. OpenXML .docx
  const docxBuf = buildZipBuffer([
    [
      'word/document.xml',
      `<w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>InferRSI 评审设计文档</w:t></w:r></w:p>
        <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>核心结论：</w:t></w:r><w:r><w:t>首选配对加速比区间方案。</w:t></w:r></w:p>
      </w:body></w:document>`,
    ],
  ])
  await writeFile(join(projectDir, 'reports/spec.docx'), docxBuf)

  // 5. OpenXML .pptx
  const pptxBuf = buildZipBuffer([
    ['ppt/presentation.xml', `<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>`],
    ['ppt/_rels/presentation.xml.rels', `<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>`],
    ['ppt/slides/slide1.xml', `<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第一页：方案概览</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:r><a:t>复现 CPU 合成测试</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`],
    ['ppt/slides/slide2.xml', `<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第二页：CLI 入口扩展</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`],
  ])
  await writeFile(join(projectDir, 'reports/roadmap.pptx'), pptxBuf)

  // 6. Jupyter Notebook .ipynb
  await writeFile(
    join(projectDir, 'reports/analysis.ipynb'),
    JSON.stringify({
      metadata: { kernelspec: { language: 'python' } },
      cells: [
        { cell_type: 'markdown', source: ['## 配对样本实验记录\n'] },
        {
          cell_type: 'code',
          execution_count: 1,
          source: ['speedup = 1.11\nprint(f"median={speedup}x")'],
          outputs: [{ output_type: 'stream', text: ['median=1.11x\n'] }],
        },
      ],
    }),
  )

  // 7. Minimal valid PDF 1.4 document for pdfjs-dist worker & canvas verification
  const scanStream = 'q 400 0 0 260 0 0 cm BI /W 2 /H 1 /BPC 8 /CS /RGB /F /AHx ID FF00000000FF> EI Q\n'
  const pdfObjs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 260] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    '4 0 obj\n<< /Length 53 >>\nstream\nBT /F1 16 Tf 36 180 Td (InferRSI Paired Report) Tj ET\nendstream\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '6 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 260] /Contents 7 0 R /Resources << >> >>\nendobj\n',
    `7 0 obj\n<< /Length ${scanStream.length} >>\nstream\n${scanStream}endstream\nendobj\n`,
  ]
  let pdfBody = '%PDF-1.4\n'
  const pdfOffsets = [0]
  for (const obj of pdfObjs) {
    pdfOffsets.push(Buffer.byteLength(pdfBody, 'utf8'))
    pdfBody += obj
  }
  const xrefOffset = Buffer.byteLength(pdfBody, 'utf8')
  pdfBody += `xref\n0 ${pdfObjs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= pdfObjs.length; i++) {
    pdfBody += `${String(pdfOffsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdfBody += `trailer\n<< /Size ${pdfObjs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  await writeFile(join(projectDir, 'reports/paper.pdf'), Buffer.from(pdfBody, 'utf8'))
  await writeFile(join(projectDir, 'reports/sample.png'), twoColorPng())

  // 8. SVG & LaTeX (.tex)
  await writeFile(
    join(projectDir, 'reports/architecture.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" rx="12" fill="#1675d1"/><text x="120" y="65" fill="#fff" text-anchor="middle">Pipeline</text></svg>',
  )
  await writeFile(
    join(projectDir, 'reports/notes.tex'),
    '\\title{配对加速比推导}\n\\author{BoTeam}\n\\begin{document}\n\\maketitle\n\\section{区间定义}\n\\[ S = \\frac{T_0}{T_1} \\]\n\\end{document}\n',
  )
}

async function seedDatabase() {
  await createSampleWorkspaceFiles()
  const workspace = new Workspace({ root, adapters: {} })
  try {
    workspace.db.run(
      'INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'acc-codex',
      'codex',
      'codex:user',
      JSON.stringify({ status: 'blocked' }),
    )
    workspace.db.run(
      'INSERT INTO bots(id,accountId,name,cwd) VALUES(?,?,?,?)',
      'bot-codex',
      'acc-codex',
      'Codex 助手',
      projectDir,
    )
    const chatId = await workspace.handle('createChat', {
      kind: 'direct',
      members: ['bot-codex'],
    })
    await workspace.handle('renameChat', { chatId, name: '调研 InferRSI 易通过的 PR' })
    await workspace.handle('finishOnboarding')

    const startMs = Date.now() - 196_000 // 3m 16s
    const endMs = startMs + 196_000
    const createdAt = new Date(startMs).toISOString()

    workspace.db.run(
      `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
       VALUES('u1',?,'user','我','帮我调研 InferRSI 并生成可视化与办公文档产物',?,'["bot-codex"]')`,
      chatId,
      createdAt,
    )

    const events = [
      { kind: 'meta', text: '模型 gpt-6.2 · 思考强度 high' },
      {
        segment: 1,
        text: '子智能体 · 已完成',
        agent: { id: 'ag-feat', name: 'Feat reporting', status: 'completed', nativeThreadId: 'seed-feat-0' },
      },
      {
        segment: 1,
        text: '子智能体 · 已完成',
        agent: { id: 'ag-issues', name: 'Issues', status: 'completed', nativeThreadId: 'seed-issues-4' },
      },
      {
        segment: 1,
        text: '子智能体 · 已完成',
        agent: { id: 'ag-code', name: 'Code', status: 'completed', nativeThreadId: 'seed-code-1' },
      },
      {
        segment: 1,
        callId: 'load-1',
        kind: 'loadedTool',
        category: 'loaded',
        title: '加载了工具',
        status: 'completed',
      },
      {
        segment: 1,
        callId: 'read-1',
        kind: 'toolCall',
        category: 'read',
        title: '读取 src/pipeline.py',
        filePath: join(projectDir, 'src/pipeline.py'),
        line: 28,
        status: 'completed',
      },
      {
        segment: 1,
        callId: 'web-1',
        kind: 'webSearch',
        category: 'web',
        title: '已搜索网页：https://github.com/InferMatrixLab/InferRSI/issues',
        url: 'https://github.com/InferMatrixLab/InferRSI/issues',
        status: 'completed',
      },
      ...Array.from({ length: 14 }, (_, idx) => ({
        segment: 1,
        callId: `cmd-${idx}`,
        kind: 'command',
        category: 'command',
        title: idx === 0 ? 'pwd; ls -la' : `gh issue view ${330 + idx} -R InferMatrixLab/InferRSI --json body`,
        command: idx === 0 ? 'pwd; ls -la' : `gh issue view ${330 + idx} -R InferMatrixLab/InferRSI --json body`,
        output: idx === 0 ? 'README.md\nsrc/\nreports/' : `{"number":${330 + idx}}`,
        exitCode: 0,
        status: 'completed',
      })),
      {
        segment: 1,
        callId: 'edit-artifacts',
        kind: 'fileChange',
        category: 'edit',
        title: '已更新 4 个文件',
        path: 'reports/dashboard.html',
        files: [
          { path: 'reports/dashboard.html', kind: 'added', added: 12, removed: 0 },
          { path: 'reports/metrics.xlsx', kind: 'added', added: 0, removed: 0 },
          { path: 'reports/spec.docx', kind: 'added', added: 0, removed: 0 },
          { path: 'reports/roadmap.pptx', kind: 'added', added: 0, removed: 0 },
        ],
        status: 'completed',
      },
      {
        segment: 1, callId: 'delete-artifact', kind: 'fileChange', title: '已删除旧文件',
        path: 'reports/removed.md', files: [{ path: 'reports/removed.md', mode: 'delete' }],
      },
    ]

    const agyProfile = join(root, 'profiles', 'profile-agy-test')
    const agyThreadId = '78ef7848-3399-4b64-87cd-8b761edd513e'
    const agyBrainDir = join(agyProfile, '.gemini', 'antigravity-cli', 'brain', agyThreadId)
    await mkdir(agyBrainDir, { recursive: true })
    const agyArtifactPath = join(agyBrainDir, 'jinsiwei_interview_questions.md')
    await writeFile(
      agyArtifactPath,
      '# 江苏金思维开发岗位面经题库\n\n- **机考形式**：线下断网 90 分钟算法与 SQL 编程\n',
    )
    workspace.db.run(
      'INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'acc-agy',
      'antigravity',
      'agy-user',
      JSON.stringify({ status: 'ready', managed: true, source: agyProfile }),
    )
    workspace.db.run(
      'INSERT INTO bots(id,accountId,name,cwd,model,effort) VALUES(?,?,?,?,?,?)',
      'bot-agy',
      'acc-agy',
      'gemini',
      projectDir,
      'gemini-4-carbon-high',
      'high',
    )

    workspace.db.run(
      `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,events,createdAt,startedAt,completedAt)
       VALUES('t1',?,'bot-codex','acc-codex','u1','done','/usr/local/bin/codex',?,?,?,?)`,
      chatId,
      JSON.stringify(events),
      createdAt,
      new Date(startMs).toISOString(),
      new Date(endMs).toISOString(),
    )
    workspace.db.updateTurnStats('t1', {
      model: 'gpt-6.2', modelTimeMs: 32100, ttftMs: 4500, steps: 3,
      inputTokens: 1600, outputTokens: 1300, cacheHitPercent: 97, costUsd: 0.14,
    }, 2900)
    const subagentSeedEntries: [string, string, string, string | null][] = [
      ['u-dispatch', 'user', '检索 InferRSI 公开候选池与配对加速比实现细节，输出结构化核对结论。', null],
      ['a-comment', 'assistant', '先检索公开议题列表并定位核心配对计算函数。', null],
      [
        'act-web',
        'activity',
        '搜索网页',
        JSON.stringify({
          kind: 'webSearch',
          category: 'web',
          status: 'completed',
          query: 'InferRSI dashboard paired speedup',
          title: '已搜索网页：InferRSI dashboard paired speedup',
        }),
      ],
      [
        'act-read',
        'activity',
        '读取文件',
        JSON.stringify({
          kind: 'read',
          category: 'read',
          status: 'completed',
          path: 'src/pipeline.py',
          line: 28,
          title: '读取文件 · src/pipeline.py',
        }),
      ],
      [
        'act-write',
        'activity',
        '写入文件',
        JSON.stringify({
          kind: 'fileChange',
          category: 'edit',
          status: 'completed',
          path: 'reports/spec.docx',
          files: [{ path: 'reports/spec.docx', mode: 'add' }],
          title: '创建文件 · reports/spec.docx',
        }),
      ],
      ['e1', 'assistant', '已完成 **Feat reporting** 候选池核对，核心入口见 `src/pipeline.py`。', null],
    ]
    for (const [entryId, role, text, meta] of subagentSeedEntries) {
      workspace.db.run(
        `INSERT INTO subagent_entries(taskId,agentId,entryId,role,text,meta)
         VALUES('t1','ag-feat',?,?,?,?)`,
        entryId,
        role,
        text,
        meta,
      )
    }

    const groupId = await workspace.handle('createChat', {
      kind:'group', name:'群聊文件批注验收', members:['bot-codex','bot-agy'],
    })
    const previewFiles = ['reports/spec.docx','reports/metrics.xlsx','reports/roadmap.pptx','src/pipeline.py','reports/paper.pdf',externalReadme]
    const links = [...previewFiles.map(path => `[${path.split('/').at(-1)}](${path})`), `[评审网页](${reviewUrl})`].join(' · ')
    workspace.db.run(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients)
      VALUES('group-previews',?,'bot-codex','bot','Codex 助手',?,?,'[]')`,groupId,links+'\n\n示例 `src/main.ts`，实际路径 `reports/notes.tex`，文档 `work-alias/README.md`。',createdAt)
    await workspace.handle('editGroup', {id:groupId, members:['bot-codex','bot-agy'], replyMode:{kind:'mentions'}})
    const [attachment] = await workspace.handle('addAttachments', {
      scope:groupId, files:[{name:'已发送的评审.md', text:`[附件评审网页](${reviewUrl})`}],
    })
    await workspace.handle('send', {chatId:groupId, text:'附上评审说明', recipients:[], attachmentIds:[attachment!.id]})
    await workspace.handle('send', {chatId:groupId, text:'评审后追加的旧消息', recipients:[]})
    // Seed Antigravity chat with artifact generated in brain/<sessionId>/jinsiwei_interview_questions.md
    const agyChatId = await workspace.handle('createChat', { kind: 'direct', members: ['bot-agy'] })
    await workspace.handle('renameChat', { chatId: agyChatId, name: '江苏金思维开发岗位面经生成' })
    workspace.db.run(
      'INSERT INTO threads(chatId,botId,accountId,threadId,cwd) VALUES(?,?,?,?,?)',
      agyChatId,
      'bot-agy',
      'acc-agy',
      agyThreadId,
      projectDir,
    )
    workspace.db.run(
      `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
       VALUES('u-agy',?,'user','我','生成江苏金思维面试题库',?,'["bot-agy"]')`,
      agyChatId,
      createdAt,
    )
    workspace.db.run(
      `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,events,createdAt,startedAt,completedAt)
       VALUES('t-agy',?,'bot-agy','acc-agy','u-agy','done','agy',?,?,?,?)`,
      agyChatId,
      JSON.stringify([
        {
          callId: 'agy-write-md',
          kind: 'fileChange',
          path: agyArtifactPath,
          files: [{ path: agyArtifactPath, mode: 'add' }],
          text: '创建文件 · ' + agyArtifactPath,
          status: 'completed',
        },
      ]),
      createdAt,
      new Date(startMs).toISOString(),
      new Date(endMs).toISOString(),
    )
    workspace.db.run(
      `INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
       VALUES('m-agy',?,'bot-agy','bot','gemini','已整理完整面经题库文档。',?,'[]','t-agy')`,
      agyChatId,
      new Date(endMs).toISOString(),
    )

    const seg0 = '我会继续用 Agent Reach 和 submit-pr 查 InferRSI，重点核对维护者是否提过需求、主线是否已实现。'
    const seg1 = [
      '首选做 Dashboard 的「配对加速比区间」。 [需求 #454](https://github.com/InferMatrixLab/InferRSI/issues/454)',
      '',
      '| 探索方向 | 代码实现位置 | 判定状态 |',
      '| --- | --- | --- |',
      `| 配对区间计算 | [Python 配对函数](${join(projectDir, 'src/pipeline.py')}:28) | \`PASS\` |`,
      `| 实验记录本 | [analysis.ipynb](reports/analysis.ipynb) | \`PASS\` |`,
      `| 论文附录与架构图 | [paper.pdf](reports/paper.pdf) · [architecture.svg](reports/architecture.svg) · [notes.tex](reports/notes.tex) | \`PASS\` |`,
      '| 图片 | [sample.png](reports/sample.png) | `PASS` |',
      '',
      '中位加速比公式为 $\\text{speedup} = \\frac{T_{\\text{base}}}{T_{\\text{cand}}} \\approx 1.11\\times$。',
    ].join('\n')

    const segments = [
      { id: 'seg-0', phase: 'commentary', text: seg0 },
      { id: 'seg-1', phase: 'final_answer', text: seg1 },
    ]
    workspace.db.run(
      `INSERT INTO messages(id,chatId,botId,author,name,text,segments,createdAt,recipients,taskId)
       VALUES('m1',?,'bot-codex','bot','Codex 助手',?,?,?,'[]','t1')`,
      chatId,
      `${seg0}\n\n${seg1}`,
      JSON.stringify(segments),
      new Date(endMs).toISOString(),
    )

    // Seed second chat to verify "重新授权" ONLY appears when account/token is expired
    const authChatId = await workspace.handle('createChat', {
      kind: 'direct',
      members: ['bot-codex'],
    })
    await workspace.handle('renameChat', { chatId: authChatId, name: '权限与过期校验对话' })
    workspace.db.run(
      `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
       VALUES('u2',?,'user','我','普通超时失败测试',?,'["bot-codex"]')`,
      authChatId,
      createdAt,
    )
    workspace.db.run(
      `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,error,authExpired,createdAt,startedAt,completedAt)
       VALUES('t2',?,'bot-codex','acc-codex','u2','failed','/usr/local/bin/codex','Antigravity 子智能体及主会话连续 10 分钟没有新进展（已收到 2/3 份报告）。',0,?,?,?)`,
      authChatId,
      createdAt,
      createdAt,
      new Date(endMs).toISOString(),
    )
    workspace.db.run(
      `INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
       VALUES('m2',?,'bot-codex','bot','Codex 助手','已收到 2 份报告。',?,'[]','t2')`,
      authChatId,
      new Date(endMs).toISOString(),
    )
    workspace.db.run(
      `INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients)
       VALUES('u3',?,'user','我','令牌过期失败测试',?,'["bot-codex"]')`,
      authChatId,
      createdAt,
    )
    workspace.db.run(
      `INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,error,authExpired,createdAt,startedAt,completedAt)
       VALUES('t3',?,'bot-codex','acc-codex','u3','failed','/usr/local/bin/codex','Codex 访问令牌已过期，请在原客户端刷新登录，或在此重新授权。',1,?,?,?)`,
      authChatId,
      createdAt,
      createdAt,
      new Date(endMs).toISOString(),
    )
    workspace.db.run(
      `INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId)
       VALUES('m3',?,'bot-codex','bot','Codex 助手','',?,'[]','t3')`,
      authChatId,
      new Date(endMs).toISOString(),
    )
  } finally {
    await workspace.close()
  }
}

try {
  await seedDatabase()
  app = await launchCredentialFixture(root, { executablePath: executable && resolve(executable) })
  const page = await app.firstWindow()
  await installLinkProbes(app)
  const win = await app.browserWindow(page)
  await win.evaluate(w => {
    w.webContents.setBackgroundThrottling(false)
    w.setIgnoreMouseEvents(true)
    w.hide()
  })
  await win.dispose()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1360, 820))

  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))
  page.setDefaultTimeout(10_000)

  await page.getByTitle('调研 InferRSI 易通过的 PR', { exact: true }).click()
  const log = page.getByRole('log', { name: '消息记录' })
  await expect(log).toContainText('首选做 Dashboard 的「配对加速比区间」')
  await verifySentMessageActions(page, log)

  // 1. Verify Codex elapsed duration disclosure header ("用时 3m 16s") & collapse behavior
  const durationBtn = log.getByRole('button', { name: '用时 3m 16s' })
  await expect(durationBtn).toBeVisible()
  await expect(durationBtn).toHaveAttribute('aria-expanded', 'true')

  // 2. Verify colored Subagent batch row ("Feat reporting、Issues和Code 已完成")
  const subagentRow = log.locator('.codex-subagent-row')
  await expect(subagentRow).toContainText('Feat reporting、Issues和Code 已完成')
  const featBtn = subagentRow.getByRole('button', { name: 'Feat reporting' })
  const featColor = await featBtn.evaluate(el => getComputedStyle(el).color)
  expect(featColor).not.toBe('rgb(0, 0, 0)')

  // Clicking colored subagent name opens right-hand subagent transcript with full Codex chat UI & motion
  await featBtn.click()
  const agentPanel = page.getByRole('tabpanel', { name: '子智能体', exact: true })
  await expect(agentPanel.locator('.user-bubble')).toContainText('检索 InferRSI 公开候选池')
  await expect(agentPanel.locator('.turn-final-answer')).toContainText('已完成 Feat reporting 候选池核对')
  // Subagent turn header & tool group match main chat disclosure & motion!
  const subTurnToggle = agentPanel.getByRole('button', { name: /执行过程 · 3 项操作/ })
  await expect(subTurnToggle).toHaveAttribute('aria-expanded', 'true')
  await subTurnToggle.click()
  await expect(subTurnToggle).toHaveAttribute('aria-expanded', 'false')
  await subTurnToggle.click()
  await expect(subTurnToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(agentPanel.locator('.turn-commentary')).toContainText('先检索公开议题列表')
  await expect(agentPanel.locator('.codex-tool-header')).toContainText('读取文件')
  await expect(agentPanel.locator('.codex-tool-header')).toContainText('编辑了文件')
  await expect(agentPanel.locator('.codex-tool-header')).toContainText('已搜索网页')
  await expect(agentPanel.locator('.codex-tool-row').first()).toContainText('已搜索网页：InferRSI dashboard paired speedup')
  await expect(agentPanel.locator('.end-resource-card')).toContainText('spec.docx')
  if (process.env.BOTEAM_SUBAGENT_SCREENSHOT) {
    await page.screenshot({ path: process.env.BOTEAM_SUBAGENT_SCREENSHOT, animations: 'disabled', scale: 'device' })
  }

  // 3. Verify Collapsible Tool Activity Group + bounded scroll + floating ↓ button + command drawer
  const toolHeader = log.locator('.codex-tool-header')
  await expect(toolHeader).toContainText('加载了工具')
  await expect(toolHeader).toContainText('读取文件')
  await expect(toolHeader).toContainText('运行了命令')
  await expect(toolHeader).toContainText('已搜索网页')

  const toolScroll = log.locator('.codex-tool-scroll')
  const scrollBox = await toolScroll.boundingBox()
  expect(scrollBox!.height).toBeLessThanOrEqual(270)

  const bottomBtn = log.getByRole('button', { name: '滚动到最新工具记录' })
  await expect(bottomBtn).toBeVisible()
  await bottomBtn.click()
  await expect(bottomBtn).toHaveCount(0)

  // Native changes include the first path even for a batch or a deletion.
  const batch = log.locator('.codex-tool-row').filter({ hasText: '已更新 4 个文件' })
  await batch.click()
  const changedFiles = log.locator('.codex-drawer-files button')
  await expect(changedFiles).toHaveCount(4)
  await expect(changedFiles.last()).toContainText('reports/roadmap.pptx')
  await batch.click()
  await expect(changedFiles).toHaveCount(0)
  await expect(log.locator('.codex-tool-row').filter({ hasText: '已删除旧文件' })).toBeDisabled()

  // Scroll back to top of tool list and expand first command drawer
  await toolScroll.evaluate(el => { el.scrollTop = 0 })
  await log.locator('.codex-tool-row').filter({ hasText: 'pwd; ls -la' }).click()
  await expect(log.locator('.codex-drawer-out')).toContainText('README.md')

  // Collapsing "用时 3m 16s" hides intermediate steps while keeping final answer visible!
  await durationBtn.click()
  await expect(durationBtn).toHaveAttribute('aria-expanded', 'false')
  await expect(log.locator('.turn-final-answer')).toContainText('首选做 Dashboard')
  await durationBtn.click()
  await expect(durationBtn).toHaveAttribute('aria-expanded', 'true')

  // 4. Verify GFM table, KaTeX math, and GitHub octocat link
  await expect(log.locator('.turn-final-answer table th')).toHaveCount(3)
  await expect(log.locator('.turn-final-answer .katex').first()).toBeVisible()
  await expect(log.locator('.turn-final-answer .md-link-glyph').first()).toBeVisible()

  // 5. Click inline local file citation (`pipeline.py:28`) -> opens source view with line 28 highlighted!
  await log.getByRole('button', { name: 'Python 配对函数' }).click()
  const rightPanel = page.getByLabel('右侧工作区')
  const activeTab = rightPanel.locator('.wp-tab-body:not([hidden])')
  const targetLine = activeTab.locator('.fp-code-line.is-target[data-line="28"]')
  await expectPreviewSelection(targetLine.locator('.fp-line-code'), {
    file: /pipeline\.py$/, text: 'def compute_paired_speedup_interval(samples: list[float]) -> tuple[float, float]:',
    location: 'L28',
  })

  // 6. Click EndResourceCards to verify HTML, XLSX, DOCX, PPTX, and IPYNB rendering!
  const resourceList = log.getByLabel('生成与更新的文件')
  await expect(resourceList.locator('.end-resource-card')).toHaveCount(6)

  // HTML sandboxed iframe preview + interactive JS / onclick / localStorage / SVG / clipboard + dual pane splitters
  await resourceList.getByRole('button', { name: /dashboard\.html/ }).click()
  const htmlFrame = activeTab.locator('iframe.fp-html-frame')
  await expect(htmlFrame).toHaveAttribute('sandbox', 'allow-scripts')
  const previewDoc = activeTab.frameLocator('iframe.fp-html-frame')
  await expect(previewDoc.locator('#report-heading')).toHaveText('配对加速比可视化面板')
  await expect(previewDoc.locator('body')).toHaveAttribute('data-parent-isolated', 'true')
  // The hidden window can expose the new frame's DOM before Chromium routes
  // pointer events into it. Confirm the inner link receives the pointer first.
  const guide = previewDoc.getByRole('link', {name:'使用说明'})
  await expect.poll(async () => {
    await guide.hover()
    return guide.evaluate(link => link.matches(':hover'))
  }).toBe(true)
  await guide.click({button:'right'})
  const htmlLinkMenu = await expectLinkMenu(page)
  await page.keyboard.press('Escape')
  await expect(htmlLinkMenu).toBeHidden()
  await expect(previewDoc.locator('#partition-count')).toHaveText('真分拆数: 6')
  await expect(previewDoc.locator('#ferrers-svg circle')).toHaveCount(5)
  await previewDoc.locator('#theme-btn').click()
  await expect(previewDoc.locator('#theme-btn')).toHaveText('☀️ 浅色模式')
  await expect(previewDoc.locator('html')).toHaveAttribute('data-theme', 'dark')
  await previewDoc.locator('#n-slider').fill('6')
  await expect(previewDoc.locator('#partition-count')).toHaveText('真分拆数: 10')
  await expect(previewDoc.locator('#ferrers-svg circle')).toHaveCount(6)
  // Keep the sandbox's fallback copy path under test without overwriting the system clipboard.
  await previewDoc.locator('body').evaluate(body => {
    document.execCommand = command => {
      if (command !== 'copy') return false
      body.dataset.copied = (document.activeElement as HTMLInputElement).value
      return true
    }
  })
  await previewDoc.locator('#copy-code-btn').click()
  await expect(previewDoc.locator('body')).toHaveAttribute('data-copied', 'def accel_asc(n): yield [n]')
  await expect(previewDoc.locator('#copy-status')).toHaveText('已复制')

  // Verify both Codex-style draggable splitters (left sidebar <-> main, main <-> right workspace panel)
  const sidebarEl = page.locator('.sidebar')
  const leftResizer = page.getByRole('separator', { name: '调整侧边栏宽度' })
  const rightResizer = page.getByRole('separator', { name: '调整右侧面板宽度' })
  await expect(leftResizer).toBeVisible()
  await expect(rightResizer).toBeVisible()

  const initialSidebarBox = await sidebarEl.boundingBox()
  const leftBox = await leftResizer.boundingBox()
  await page.mouse.move(leftBox!.x + leftBox!.width / 2, leftBox!.y + 180)
  await page.mouse.down()
  await page.mouse.move(leftBox!.x + leftBox!.width / 2 + 64, leftBox!.y + 180, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await sidebarEl.boundingBox())!.width)).toBe(Math.round(initialSidebarBox!.width + 64))
  expect(await page.evaluate(() => localStorage.getItem('boteam:sidebar-width'))).toBe(String(Math.round(initialSidebarBox!.width + 64)))
  await leftResizer.dblclick()
  await expect.poll(async () => Math.round((await sidebarEl.boundingBox())!.width)).toBe(Math.round(initialSidebarBox!.width))
  expect(await page.evaluate(() => localStorage.getItem('boteam:sidebar-width'))).toBeNull()

  const panelEl = page.locator('.workspace-panel')
  const initialPanelBox = await panelEl.boundingBox()
  const rightBox = await rightResizer.boundingBox()
  await page.mouse.move(rightBox!.x + rightBox!.width / 2, rightBox!.y + 220)
  await page.mouse.down()
  await page.mouse.move(rightBox!.x + rightBox!.width / 2 - 80, rightBox!.y + 220, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await panelEl.boundingBox())!.width)).toBe(Math.round(initialPanelBox!.width + 80))
  expect(await page.evaluate(() => localStorage.getItem('boteam:panel-width'))).toBe(String(Math.round(initialPanelBox!.width + 80)))
  await rightResizer.dblclick()
  await expect.poll(async () => Math.round((await panelEl.boundingBox())!.width)).toBe(Math.round(initialPanelBox!.width))
  expect(await page.evaluate(() => localStorage.getItem('boteam:panel-width'))).toBeNull()

  // XLSX multi-sheet spreadsheet preview
  await resourceList.getByRole('button', { name: /metrics\.xlsx/ }).click()
  await expect(activeTab.locator('.fp-sheet-table')).toContainText('基线耗时')
  await activeTab.getByRole('tab', { name: '轮次明细' }).click()
  await expect(activeTab.locator('.fp-sheet-table')).toContainText('中位加速比 1.11x')
  await expectPreviewSelection(activeTab.getByRole('cell', { name: '中位加速比 1.11x' }), {
    file: /metrics\.xlsx$/, text: '中位加速比 1.11x', location: '轮次明细!A9',
  })

  // DOCX rich document preview
  await resourceList.getByRole('button', { name: /spec\.docx/ }).click()
  await expectPreviewSelection(activeTab.locator('.fp-doc-page h1'), {
    file: /spec\.docx$/, text: 'InferRSI 评审设计文档', location: '§1',
    comment: '请说明这份评审文档的目标。',
  })

  // PPTX slide deck preview + slide switching
  await resourceList.getByRole('button', { name: /roadmap\.pptx/ }).click()
  await expect(activeTab.locator('.fp-slide-card')).toContainText('第一页：方案概览')
  await activeTab.getByRole('button', { name: '下一张幻灯片' }).click()
  await expect(activeTab.locator('.fp-slide-card')).toContainText('第二页：CLI 入口扩展')
  await expectPreviewSelection(activeTab.locator('.fp-slide-head h2'), {
    file: /roadmap\.pptx$/, text: '第二页：CLI 入口扩展', location: '幻灯片 2',
  })

  // IPYNB notebook preview (from linked rich artifact card)
  await resourceList.getByRole('button', { name: /analysis\.ipynb/ }).click()
  await expect(activeTab.locator('.fp-ipynb-wrap')).toContainText('In [1]:')
  await expect(activeTab.locator('.fp-ipynb-wrap')).toContainText('median=1.11x')

  // PDF canvas preview via inline Markdown link (verifying pdfjs-dist worker & Electron CSP)
  await log.getByRole('button', { name: 'paper.pdf', exact: true }).click()
  const pdfCanvas = activeTab.locator('canvas.fp-pdf-canvas')
  await expect(pdfCanvas).toBeVisible()
  await expect.poll(() => pdfCanvas.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(100)
  await expectPreviewSelection(activeTab.locator('.fp-pdf-text span').first(), {
    file: /paper\.pdf$/, text: 'InferRSI Paired Report', location: '第 1 页',
  })
  await activeTab.getByRole('button', {name:'下一页',exact:true}).click()
  await expectRegionCapture(page, activeTab, /paper\.pdf$/, '第 2 页')
  await expect(activeTab.locator('.fp-pdf-text span')).toHaveCount(0)
  await log.getByRole('button', {name:'sample.png',exact:true}).click()
  await expect(activeTab.getByRole('img', {name:'sample.png',exact:true})).toBeVisible()
  await activeTab.getByRole('button', {name:'放大预览'}).click()
  await expectRegionCapture(page, activeTab, /sample\.png$/, '')

  // SVG preview + zoom + source toggle
  await log.getByRole('button', { name: 'architecture.svg', exact: true }).click()
  await expect(activeTab.getByRole('img', {name:'architecture.svg',exact:true})).toBeVisible()
  await activeTab.getByRole('button', { name: '放大预览' }).click()
  await expect(activeTab.getByTitle('重置缩放')).toHaveText('125%')
  await activeTab.getByRole('tab', { name: '源码' }).click()
  await expect(activeTab.locator('.fp-code-wrap')).toContainText('<svg')

  // LaTeX (.tex) preview + KaTeX rendering
  await log.getByRole('button', { name: 'notes.tex', exact: true }).click()
  await expect(activeTab.locator('.fp-doc-page h1')).toHaveText('配对加速比推导')
  await expect(activeTab.locator('.fp-doc-page .katex')).toBeVisible()

  // 7. Verify dark mode adaptation cleanly
  await page.emulateMedia({ colorScheme: 'dark' })
  await expect(activeTab.locator('.fp-doc-page')).toBeVisible()

  const statsButton = log.getByRole('button', { name: '回合统计' })
  const stats = page.getByRole('tooltip', { name: '回合统计' })
  await statsButton.hover()
  await expect(stats).toBeVisible()
  await expect(stats.locator('dt')).toHaveText(['Model', 'Elapsed', 'Model time', 'TTFT', 'Steps', 'Tokens', 'Cache', 'Cost'])
  await expect(stats.locator('dd')).toHaveText(['gpt-6.2', '196.0s', '32.1s', '4.5s', '3', '1.6K ↑ · 1.3K ↓', '97%', '$0.140'])
  await stats.hover()
  await expect(stats).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(stats).toBeHidden()
  await log.getByRole('button', { name: '从此回合分叉' }).focus()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Tab')
  await expect(statsButton).toBeFocused()
  await expect(stats).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(stats).toBeHidden()
  await page.keyboard.press('Shift+Tab')
  const forkPopover = page.getByRole('group', { name: '从此回合分叉' })
  await expect(forkPopover).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(forkPopover.getByRole('button').first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(forkPopover).toBeHidden()
  await expect(log.getByRole('button', { name: '运行环境核验信息' })).toHaveCount(0)

  // 8. Verify Antigravity brain/<sessionId>/jinsiwei_interview_questions.md artifact opens & renders without path error
  await page.emulateMedia({ colorScheme: 'light' })
  await page.getByTitle('江苏金思维开发岗位面经生成', { exact: true }).click()
  const agyCard = page.getByLabel('生成与更新的文件').getByRole('button', { name: /jinsiwei_interview_questions\.md/ })
  await expect(agyCard).toBeVisible()
  await agyCard.click()
  const agyPreviewTab = page.getByLabel('右侧工作区').locator('.wp-tab-body:not([hidden])')
  await expectPreviewSelection(agyPreviewTab.locator('.fp-doc-page h1'), {
    file: /jinsiwei_interview_questions\.md$/, text: '江苏金思维开发岗位面经题库',
    comment: '请按岗位整理这些题目。',
  })
  await expect(agyPreviewTab).not.toContainText('只能预览当前会话工作目录内的文件')

  // 9. Verify "重新授权" is hidden on non-auth task failures and shown ONLY on expired auth
  await page.getByTitle('权限与过期校验对话', { exact: true }).click()
  const nonAuthArticle = page.locator('#message-m2')
  const expiredAuthArticle = page.locator('#message-m3')
  await expect(nonAuthArticle).toContainText('连续 10 分钟没有新进展')
  await expect(nonAuthArticle.getByRole('button', { name: '重新授权' })).toHaveCount(0)
  await expect(expiredAuthArticle).toContainText('访问令牌已过期')
  await expect(expiredAuthArticle.getByRole('button', { name: '重新授权' })).toHaveCount(1)

  await expiredAuthArticle.getByRole('button', { name: '回合统计' }).hover()
  await expect(stats.locator('dd').last()).toHaveText('—')
  await page.mouse.move(0, 0)
  await expect(stats).toBeHidden()
  await nonAuthArticle.getByRole('button', { name: '从此回合分叉' }).hover()
  const branchChoices = page.getByRole('group', { name: '从此回合分叉' })
  await expect(branchChoices.getByRole('button', { name: '在新工作树中创建聊天分支' })).toBeVisible()
  await expect(page.locator('.window-title')).toHaveText('权限与过期校验对话')
  await branchChoices.getByRole('button', { name: '在同一工作树中创建聊天分支' }).click()
  await expect(page.locator('.window-title')).toHaveText('权限与过期校验对话 · 分支')
  await expect(log).toContainText('已收到 2 份报告。')
  await expect(log).not.toContainText('令牌过期失败测试')

  await page.getByTitle('群聊文件批注验收', {exact:true}).click()
  const groupFiles = log.locator('#message-group-previews')
  await expect(groupFiles.locator('.md-inline-file-code').filter({hasText:'reports/notes.tex'})).toBeVisible()
  await expect(groupFiles.locator('.md-inline-file-code').filter({hasText:'src/main.ts'})).toHaveCount(0)
  await expect(groupFiles.locator('.md-inline-file-code').filter({hasText:'work-alias/README.md'})).toHaveAttribute('title', externalReadme)
  const externalCard = groupFiles.getByLabel('生成与更新的文件').getByRole('button', {name:/README\.md/})
  await externalCard.click()
  await expect(activeTab.getByRole('heading', { name:'临时目录的评审说明' })).toBeVisible()
  await expect(activeTab.getByRole('button', { name:'编辑页面' })).toHaveCount(0)
  await activeTab.getByRole('button', {name:'查看相邻文件'}).click()
  await expect(activeTab.getByRole('heading', { name:'临时目录的补充说明' })).toBeVisible()
  await expect(activeTab.getByRole('button', { name:'编辑页面' })).toHaveCount(0)
  await externalCard.click()
  await verifyWebLinkMenu(app, page, groupFiles, rightPanel, activeTab)
  await verifyNativeFileMenu(app, page, groupFiles, externalCard, activeTab)
  await rightPanel.getByRole('button', { name:'添加标签页' }).click()
  const externalPath = join(externalDir, 'independent note.md')
  const address = activeTab.getByRole('textbox')
  await address.fill(externalPath)
  await address.press('Enter')
  await expect(activeTab.getByRole('heading', {name:'从绝对路径打开的文件'})).toBeVisible()
  await rm(externalPath)
  await activeTab.getByRole('button', {name:'刷新文件内容'}).click()
  await expect(activeTab.getByRole('alert')).toContainText(/不存在|找不到/)
  for (const [name, locator, text, location] of [
    ['spec.docx', activeTab.locator('.fp-doc-page h1'), 'InferRSI 评审设计文档', '§1'],
    ['metrics.xlsx', activeTab.getByRole('cell', {name:'基线耗时'}), '基线耗时', '汇总指标!A1'],
    ['roadmap.pptx', activeTab.locator('.fp-slide-head h2'), '第一页：方案概览', '幻灯片 1'],
    ['pipeline.py', activeTab.locator('.fp-code-line[data-line="1"] .fp-line-code'), '# line 1 pipeline helper', 'L1'],
    ['paper.pdf', activeTab.locator('.fp-pdf-text span').first(), 'InferRSI Paired Report', '第 1 页'],
  ] as const) {
    await groupFiles.getByRole('button', {name,exact:true}).click()
    await expectPreviewSelection(locator, {
      file: name, text, location, comment: '请在群聊核对此处。',
    })
  }
  await activeTab.getByRole('button', {name:'下一页',exact:true}).click()
  await expectRegionCapture(page,activeTab,/paper\.pdf$/,'第 2 页')
  await expect(activeTab.locator('.fp-pdf-text span')).toHaveCount(0)

  await page.getByRole('button', {name:'聊天概览',exact:true}).click()
  const overview = page.getByRole('dialog', {name:'聊天概览'})
  await overview.getByRole('button', {name:'查看全部'}).click()
  await overview.getByRole('button', {name:'已发送的评审.md'}).click()
  await expect(activeTab.getByLabel('只读快照')).toBeVisible()
  await activeTab.getByRole('link', {name:'附件评审网页'}).click({button:'right'})
  const attachmentLinkMenu = await expectLinkMenu(page)
  await page.keyboard.press('Escape')
  await expect(attachmentLinkMenu).toBeHidden()
  await verifySentAttachmentEdit(page, log)

  expect(pageErrors).toEqual([])
  console.log('Passed: sent message copy and editing, conversation timeline, subagents, tool activity, rich previews, external file navigation, native file menus, web link menus, and group/private text and region comments.')
} finally {
  await app?.close()
  await rm(externalDir, { recursive: true, force: true })
  await rm(root, { recursive: true, force: true })
}
