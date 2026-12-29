// An isolated desktop acceptance run. Model turns require the explicit --live-codex switch.
// Use --account-rail to exercise cached quota readings without starting account discovery.
// Use --channel-pairing to exercise desktop approvals with offline IM and agent transports.
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { mkdtemp, readdir, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Workspace } from '../desktop/workspace.mts'

interface PermissionProbe {
  requests: Set<string>
  release(id: string): void
}
declare global {
  var copiedProfile: string
}

const live = process.argv.includes('--live-codex')
const executable = process.env.BOTEAM_TEST_EXECUTABLE
const userData = await mkdtemp(join(tmpdir(), 'boteam-desktop-'))
let app!: ElectronApplication
const botName = '验收工作号'
async function launch(env?: Record<string, string>) {
  app = await launchCredentialFixture(userData, {
    ...(executable ? { executablePath: resolve(executable) } : {}),
    ...(env && { env }),
  })
  const isolated = await app.evaluate(({ app }) => app.getPath('userData'))
  if ((await realpath(isolated)) !== (await realpath(userData)))
    throw new Error('未使用独立的验收目录。')
  const page = await app.firstWindow()
  page.setDefaultTimeout(25_000)
  return page
}
async function seedChannelHistory() {
  const workspace = new Workspace({ root: userData, adapters: {} })
  const chatId = 'fixture-telegram-chat'
  const title = 'Telegram 验收会话'
  const message = '这条历史消息来自隔离工作区。'
  try {
    workspace.db.transaction(() => {
      workspace.db.run("INSERT OR REPLACE INTO settings VALUES ('onboarded','yes')")
      workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
        'fixture-account', 'claude', 'fixture', JSON.stringify({ status: 'blocked' }))
      workspace.db.run('INSERT INTO bots(id,accountId,name,cwd) VALUES(?,?,?,?)',
        'fixture-bot', 'fixture-account', title, '')
      for (const provider of ['codex', 'antigravity']) {
        workspace.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
          provider, provider, 'fixture', JSON.stringify({ status: 'blocked' }))
        workspace.db.run('INSERT INTO bots(id,accountId,name,cwd) VALUES(?,?,?,?)',
          provider, provider, provider, '')
      }
      workspace.insertChat('schedule-group',{kind:'group',members:['codex','antigravity'],name:'发布验收群'})
      // Mimic an existing offline binding without starting an IM transport.
      workspace.db.run('INSERT INTO channels(id,botId,enabled,credentials,generation) VALUES(?,?,0,?,?)',
        'telegram', 'antigravity', Buffer.alloc(0), 'fixture-generation')
      workspace.db.run("UPDATE channel_permissions SET mode='workspace-auto' WHERE channel='telegram'")
      workspace.insertChat(chatId, { kind: 'direct', members: ['antigravity'] })
      workspace.db.run('UPDATE chats SET name=? WHERE id=?', title, chatId)
      workspace.db.run('INSERT INTO channel_chats(channel,identity,room,sender,botId,chatId) VALUES(?,?,?,?,?,?)',
        'telegram', 'fixture', 'room', 'sender', 'antigravity', chatId)
      const now = new Date().toISOString()
      workspace.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
        'fixture-message', chatId, 'user', '频道用户', message, now, JSON.stringify(['antigravity']))
      workspace.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,?,?,?,?,?,?)',
        'old-agy-task', chatId, 'antigravity', 'antigravity', 'fixture-message', 'done', 'agy', now)
      const quote = '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n'
      workspace.db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)',
        'old-agy-reply', chatId, 'antigravity', 'bot', 'Antigravity', quote, now, '[]', 'old-agy-task')
      workspace.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
        'quote-request', chatId, 'user', '频道用户', '请原样引用这条报错。', now, JSON.stringify(['antigravity']))
      workspace.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,?,?,?,?,?,?)',
        'quote-task', chatId, 'antigravity', 'antigravity', 'quote-request', 'done', 'agy', now)
      const yesterday = new Date(now)
      yesterday.setDate(yesterday.getDate() - 1)
      for (const [id, date, tokens] of [['yesterday', yesterday.toISOString(), 100], ['today', now, 12345]] as const) {
        workspace.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
          'usage-message-' + id, chatId, 'user', '', 'Token 验收', date, '["antigravity"]')
        workspace.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt,totalTokens) VALUES(?,?,?,?,?,?,?,?,?)',
          'usage-task-' + id, chatId, 'antigravity', 'antigravity', 'usage-message-' + id, 'done', 'agy', date, tokens)
      }
      // Different pools are lowest in different periods. Combining their
      // minima would produce a 72% / 4% pair that neither pool reported.
      workspace.composer.recordQuota('antigravity', { scope: 'model', model: 'gemini-pro', windows: [
        { minutes: 300, remainingPercent: 72, group: 'Gemini' },
        { minutes: 10080, remainingPercent: 30, group: 'Gemini' },
      ] })
      workspace.composer.recordQuota('antigravity', { scope: 'model', model: 'claude-sonnet', windows: [
        { minutes: 300, remainingPercent: 93, group: 'Claude/GPT' },
        { minutes: 10080, remainingPercent: 4, group: 'Claude/GPT' },
      ] })
      workspace.composer.recordQuota('codex', { scope: 'account', windows: [
        { minutes: 300, remainingPercent: 81 }, { minutes: 10080, remainingPercent: 22 },
      ] })
      workspace.db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId,segments) VALUES(?,?,?,?,?,?,?,?,?,?)',
        'quote-reply', chatId, 'antigravity', 'bot', 'Antigravity', quote, now, '[]', 'quote-task',
        JSON.stringify([{ id: 'agy-seg-0', text: quote, phase: 'final_answer' }]))
    })
    return { title, message }
  } finally {
    await workspace.close()
  }
}

async function verifyChannelPermissions(page: Page) {
  const pending = await app.evaluateHandle(({ app, BrowserWindow }) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json')
    const { Workspace } = load('./dist/desktop/workspace.mjs')
    const original = { snapshot: Workspace.prototype.snapshot, composerActions: Workspace.prototype.composerActions }
    const requests = new Set<string>()
    const providers = new Map(['codex', 'antigravity'].map(id => [id, Promise.withResolvers<{workspaceAuto: boolean; autoReview: boolean}>()]))
    // Only render these isolated fixtures as ready. Their stored accounts stay
    // blocked and their native catalogs are resolved entirely in memory.
    Workspace.prototype.snapshot = function (scope: string) {
      const state = original.snapshot.call(this,scope)
      for (const account of state.accounts) if (providers.has(account.id)) account.status = 'ready'
      return state
    }
    Workspace.prototype.composerActions = function (payload: {botId: string}) {
      const gate = providers.get(payload.botId)
      if (!gate) return original.composerActions.call(this, payload)
      requests.add(payload.botId)
      return gate.promise
    }
    const refresh = () => BrowserWindow.getAllWindows().forEach(window => window.webContents.send('workspace:changed'))
    const release = (id: string) => providers.get(id)!.resolve({ workspaceAuto: id === 'antigravity', autoReview: id === 'codex' })
    refresh()
    return {
      requests, release,
      restore() {
        for (const id of providers.keys()) release(id)
        Object.assign(Workspace.prototype, original)
        refresh()
      },
    }
  })
  try { await verifyChannelPermissionChoices(page, pending) }
  finally {
    await pending.evaluate(fixture => fixture.restore())
    await pending.dispose()
  }
}

async function verifyChannelPairing() {
  // The same profile shape as the reported issue. No real account, IM credential or CLI is used.
  await seedChannelHistory()
  const env = Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
  const page = await launch({ ...env, HOME:userData, USERPROFILE:userData, PATH:'/usr/bin:/bin' })
  const fixture = await app.evaluateHandle(({ app }) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json')
    const { Workspace } = load('./dist/desktop/workspace.mjs')
    const snapshot = Workspace.prototype.snapshot
    let ws: InstanceType<typeof import('../desktop/workspace.mts').Workspace>
    Workspace.prototype.snapshot = function (scope: string) {
      ws = this
      Workspace.prototype.snapshot = snapshot
      return snapshot.call(this,scope)
    }
    const contexts = new Map(), replies: string[] = []
    return {
      async install() {
        // Inject transports after configured channels have been restored. Starting
        // them twice would discard the pending pairing from the first session.
        await ws.startup
        Object.assign(ws.channels, {safeStorage: {isEncryptionAvailable:() => true, decryptString:(bytes: Buffer) => bytes.toString()}})
        Object.assign(ws.adapters, {codex: { permissionModes:['default', 'full'], options:async () => ({models:[], efforts:[]}), run:async ({account, emit}) => {
          emit({type:'identity', key:account.identity, value:'Local fixture'})
          emit({type:'text', value:'Fixture Bot reply'})
        } } satisfies Partial<import('../desktop/adapters/types.mts').AgentAdapter>})
        Object.assign(ws, {showNotification: null})
        ws.db.run("UPDATE accounts SET info=json_set(info,'$.status','ready') WHERE id='codex'")
        ws.botProfiles.configure({id:'codex',access:{mode:'owner',members:[]},connectors:[]})
        ws.db.run("INSERT INTO channels VALUES('wechat','codex',1,?,'fixture-wechat')", Buffer.from('{}'))
        ws.db.run("UPDATE channel_permissions SET mode='full' WHERE channel='wechat'")
        ws.db.run("UPDATE channels SET botId='', enabled=1, credentials=? WHERE id='telegram'", Buffer.from('{}'))
        for (const id of ['wechat','telegram']) {
          Object.assign(ws.channels, {connectors: {...ws.channels.connectors, [id]:async (ctx: import('../desktop/channels/types.mts').ChannelContext) => {
            contexts.set(id,ctx)
            ctx.ready(id+'-fixture')
            await new Promise(resolve => ctx.signal.addEventListener('abort',resolve,{once:true}))
          }}})
          ws.channels.start(id)
        }
        ws.db.run("INSERT INTO channel_access VALUES(?, 'telegram', ?, ?, ?, ?)",
          'before-bot', ws.channels.sessions.get('telegram')!.identity!, 'old-peer', 'old-peer', 'Telegram 验收用户')
        ws.notify()
      },
      receive(id: string, sender = 'fixture-sender', channel = 'wechat') {
        return contexts.get(channel).receive({id, room:sender, sender, name:channel === 'wechat' ? '微信验收用户' : 'Telegram 验收用户',
          text:'Hello', reply:async (text: string) => { replies.push(text) }})
      },
      replies:() => replies.slice(),
    }
  })
  try {
    const snapshot = () => page.evaluate(() => window.boteam.invoke('snapshot'))
    await snapshot()
    await fixture.evaluate(f => f.install())
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'频道',exact:true}).click()
    const config = (id: string) => page.locator('[data-channel="'+id+'"]')
    await expect(config('wechat')).toContainText('Bot 连接器已关闭')
    await expect(config('telegram')).toContainText('未绑定可用 Bot')
    await config('wechat').getByRole('button').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('combobox',{name:'操作权限'})).toHaveValue('full')
    await expect(dialog.getByRole('combobox',{name:'私信策略'})).toHaveValue('pairing')
    await fixture.evaluate(f => f.receive('request'))
    const approve = dialog.getByRole('button',{name:'批准并启用',exact:true})
    await expect(approve).toBeVisible()
    const state = await snapshot(), channel = state.channels.find(c => c.id === 'wechat')
    expect(channel!.chats).toHaveLength(0)
    expect(await fixture.evaluate(f => f.replies())).toEqual([expect.stringContaining(channel!.pending[0]!.code)])
    await dialog.getByRole('button',{name:'关闭',exact:true}).click()
    const inbox = page.getByRole('button',{name:'活动',exact:true})
    await inbox.click()
    const access = page.locator('.inbox-rows [data-kind=access]')
    await expect(access).toHaveCount(1)
    await expect(access).not.toContainText(channel!.pending[0]!.code)
    await access.click()
    await expect(dialog.locator('.setup-access-row[data-selected]')).toBeInViewport()
    await approve.click()
    await expect(approve).toHaveCount(0)
    await expect(inbox.locator('.activity-count')).toHaveCount(0)
    await dialog.getByRole('button',{name:'关闭',exact:true}).click()
    await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'频道',exact:true}).click()
    await config('wechat').getByRole('button').click()
    const approved = await snapshot()
    expect(approved.channels.find(c => c.id === 'wechat')!.allowed.map(row => row.sender)).toEqual(['fixture-sender'])
    const consent = approved.bots.find(bot => bot.id === 'codex')
    expect(consent!.access).toEqual({mode:'allowlist', members:[{channel:'wechat', sender:'fixture-sender'}]})
    expect(consent!.connectors).toEqual(['wechat'])
    await fixture.evaluate(f => f.receive('followup'))
    expect(await fixture.evaluate(f => f.replies())).toEqual([expect.stringContaining(channel!.pending[0]!.code), 'Fixture Bot reply'])
    expect((await snapshot()).channels.find(c => c.id === 'wechat')!.chats).toHaveLength(1)
    await fixture.evaluate(f => f.receive('another-request','another-sender'))
    const another = (await snapshot()).channels.find(c => c.id === 'wechat')
    expect(another!.pending.map(req => req.sender)).toEqual(['another-sender'])
    expect(another!.chats).toHaveLength(1)
    expect((await fixture.evaluate(f => f.replies())).at(-1)).toContain(another!.pending[0]!.code)
    await dialog.getByRole('button',{name:'关闭',exact:true}).click()
    await config('telegram').getByRole('button').click()
    const bot = dialog.getByRole('combobox',{name:'接收消息的 Bot'})
    await expect(bot).toHaveValue('')
    await bot.selectOption('codex')
    await expect.poll(async () => (await snapshot()).bots.find(b => b.id === 'codex')!.connectors).toContain('telegram')
    expect((await snapshot()).channels.find(c=>c.id==='telegram')!.botId).toBe('codex')
    const existingMember = dialog.locator('.setup-access-row').filter({hasText:'Telegram 验收用户'})
    await expect(existingMember).toBeVisible()
    const before = await fixture.evaluate(f => f.replies())
    await fixture.evaluate(f => f.receive('before-consent','old-peer','telegram'))
    expect(await fixture.evaluate(f => f.replies())).toEqual(before)
    await existingMember.getByRole('button',{name:'授权此人',exact:true}).click()
    await expect.poll(async () => (await snapshot()).bots.find(b => b.id === 'codex')!.access.members)
      .toContainEqual({channel:'telegram', sender:'old-peer'})
    await fixture.evaluate(f => f.receive('after-consent','old-peer','telegram'))
    expect(await fixture.evaluate(f => f.replies())).toEqual([...before,'Fixture Bot reply'])
  } finally { await fixture.dispose() }
}

async function verifyChannelPermissionChoices(page: Page, pending: import('@playwright/test').JSHandle<PermissionProbe>) {
  const manage = page.locator('[data-channel="telegram"]').getByRole('button')
  await manage.click()
  const dialog = page.getByRole('dialog')
  const bot = dialog.getByRole('combobox', { name: '接收消息的 Bot' })
  const permission = dialog.getByRole('combobox', { name: '操作权限' })
  const waitForCatalog = (id: string) => expect.poll(() => pending.evaluate((fixture, key) => fixture.requests.has(key), id)).toBe(true)
  await waitForCatalog('antigravity')
  await expect(permission).toHaveValue('workspace-auto')
  await expect(permission.locator('option[value="workspace-auto"]')).toBeEnabled()
  await expect(permission.locator('option[value="auto-review"]')).toHaveCount(0)
  await permission.selectOption('edits')
  const stored = () => page.evaluate(async () =>
    (await window.boteam.invoke('snapshot')).channels.find(c => c.id === 'telegram')?.permission)
  await expect.poll(stored).toBe('edits')
  await expect(dialog.locator('.setup-connection-row strong')).toHaveCSS('font-weight', '400')
  await expect(dialog.getByRole('heading', { name: '访问控制' })).toHaveCSS('font-weight', '400')
  await expect(dialog.locator('.setup-field').first()).toHaveCSS('font-weight', '400')
  for (const [id, mode, excluded] of [
    ['fixture-bot', 'edits', 'workspace-auto'],
    ['codex', 'read-only', 'edits'],
    ['antigravity', 'edits', 'auto-review'],
  ] as const) {
    await bot.selectOption(id)
    if (id === 'codex') {
      await waitForCatalog(id)
      await expect(permission.locator('option[value="auto-review"]')).toBeEnabled()
      await expect(permission.locator('option[value="workspace-auto"]')).toHaveCount(0)
      await pending.evaluate(fixture => fixture.release('antigravity'))
    }
    await expect(permission).toBeEnabled()
    await expect(permission.locator(`option[value="${mode}"]`)).toHaveCount(1)
    await expect(permission.locator(`option[value="${excluded}"]`)).toHaveCount(0)
    if (id !== 'codex') await expect(permission.locator('option[value="full"]')).toBeEnabled()
    await permission.selectOption(mode)
    await expect.poll(stored).toBe(mode)
    if (id === 'codex') await pending.evaluate(fixture => fixture.release('codex'))
  }
  await page.keyboard.press('Escape')
  await manage.click()
  await expect(permission).toHaveValue('edits')
  await page.keyboard.press('Escape')
}

async function verifyKeyboardShortcuts(page: Page, nav: Locator, main: Locator) {
  const destination = nav.getByRole('button', { name: '键盘快捷键', exact: true })
  const activeBackground = await nav.locator('[aria-current="page"]').evaluate(el => getComputedStyle(el).backgroundColor)
  await expect(destination.locator('span')).toHaveCSS('font-weight', '400')
  await destination.click()
  await expect(destination).toHaveAttribute('aria-current', 'page')
  await expect(destination.locator('span')).toHaveCSS('font-weight', '400')
  await expect(destination).toHaveCSS('background-color', activeBackground)
  await expect(destination).toHaveCSS('outline-style', 'none')

  const search = main.getByRole('searchbox', { name: '搜索快捷键' })
  const rows = main.locator('.shortcuts-row')
  const row = rows.filter({ has: page.getByText('搜索聊天', { exact: true }) })
  await search.fill('搜索聊天')
  await expect(rows).toHaveCount(1)
  await expect(row).toBeVisible()
  await search.fill('无匹配的操作')
  await expect(rows).toHaveCount(0)
  await search.fill('')
  await main.getByRole('button', { name: '按组合键搜索' }).click()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(rows).toHaveCount(1)
  await expect(row).toBeVisible()
  await search.fill('')
  await expect(rows).toHaveCount(4)
  const plugins = rows.filter({has:page.getByText('打开插件',{exact:true})})
  await expect(plugins.locator('kbd')).toHaveText(/⌥⌘X|Ctrl\+Alt\+X/)

  const edit = row.getByRole('button', { name: '编辑快捷键 · 搜索聊天' })
  const dialog = page.getByRole('dialog', { name: '搜索对话' })
  const reset = main.getByRole('button', { name: '恢复默认', exact: true })
  await edit.click()
  await page.keyboard.press('ControlOrMeta+Shift+k')
  await expect(row.locator('kbd')).toHaveText(/⇧⌘K|Ctrl\+Shift\+K/)
  await page.reload()
  await expect(row.locator('kbd')).toHaveText(/⇧⌘K|Ctrl\+Shift\+K/)
  await page.keyboard.press('ControlOrMeta+k')
  await expect(dialog).toHaveCount(0)
  await page.keyboard.press('ControlOrMeta+Shift+k')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await row.getByRole('button', { name: '移除快捷键 · 搜索聊天' }).click()
  await expect(row.getByText('未分配', { exact: true })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+Shift+k')
  await expect(dialog).toHaveCount(0)
  await reset.click()
  await expect(reset).toBeDisabled()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
}

async function expectAccountColumn(icons: Locator, avatar: Locator, settings: Locator, collapsedY: number) {
  await expect(async () => {
    const [hub, gear, boxes] = await Promise.all([
      avatar.boundingBox(), settings.boundingBox(),
      icons.evaluateAll(items => items.map(item => {
        const { x, y, width, height } = item.getBoundingClientRect()
        return { x, y, width, height }
      }).sort((a, b) => a.y - b.y)),
    ])
    if (!gear || !hub) throw Error('Account controls are hidden')
    expect(gear.y).toBeLessThan(collapsedY)
    expect(boxes).toHaveLength(3)
    for (const [index, box] of boxes.entries()) {
      expect(Math.abs(box.x + box.width / 2 - hub.x - hub.width / 2)).toBeLessThan(2)
      expect(box.y).toBeGreaterThanOrEqual(index ? boxes[index - 1]!.y + boxes[index - 1]!.height : gear.y + gear.height)
      expect(box.y + box.height).toBeLessThanOrEqual(hub.y)
    }
  }).toPass({ timeout: 3000 })
}

async function verifyAccountRail(page: Page) {
  // The isolated database has no native credentials. Publish the same public
  // evidence shape as the account probe, while exercising the real renderer.
  const evidence = await app.evaluateHandle(({app, BrowserWindow}) => {
    const load = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/package.json')
    const { Workspace } = load('./dist/desktop/workspace.mjs')
    const snapshot = Workspace.prototype.snapshot
    const refresh = () => BrowserWindow.getAllWindows().forEach(win => win.webContents.send('workspace:changed'))
    let verified = false
    Workspace.prototype.snapshot = function (scope: string) {
      const state = snapshot.call(this,scope)
      const codex = state.accounts.find((account: {id: string}) => account.id === 'codex')
      const agy = state.accounts.find((account: {id: string}) => account.id === 'antigravity')
      const proof = (key: string, plan: string) => verified ? {key, email:key + '@example.test', plan, expiresAt:Date.now()+60_000} : undefined
      codex.subscription = proof('first','Plus')
      agy.subscription = proof('google','Google AI Pro')
      state.accounts.push({...codex, id:'alias-of-first'}, {...codex, id:'second-codex', subscription:proof('second','Pro')})
      state.quotas.push({accountId:'second-codex',scope:'account',updatedAt:new Date().toISOString(),
        windows:[{minutes:300,remainingPercent:0}]})
      return state
    }
    refresh()
    return {
      publish() { verified = true; refresh() },
      restore() { Workspace.prototype.snapshot = snapshot; refresh() },
    }
  })
  const owner = await app.browserWindow(page)
  const original = await owner.evaluate(win => win.getBounds())
  const nav = page.getByRole('navigation', { name: '主导航' })
  const avatar = nav.locator('.user-menu-trigger')
  const settings = nav.getByRole('button', { name: '设置', exact: true })
  const rail = nav.getByRole('group', { name: '账号用量', exact: true })
  const icons = rail.getByRole('button')
  const agy = rail.getByRole('button', { name: /Antigravity/ })
  const detail = page.getByRole('tooltip')
  const heading = page.getByRole('main').getByRole('heading', { level: 1 })
  const toggleFullscreen = async (full: boolean) => {
    console.log(full ? '检查全屏账号栏布局' : '检查普通窗口账号栏布局')
    // macOS can finish a transition without delivering the corresponding
    // BrowserWindow event. Check the resulting state with a bounded wait.
    await owner.evaluate((win, value) => {
      if (win.isFullScreen() !== value) win.setFullScreen(value)
    }, full)
    await expect.poll(() => owner.evaluate(win => win.isFullScreen()), { timeout: 10_000 }).toBe(full)
  }
  try {
    // Even with room to the left, the icons must stay in the navigation column.
    const area = await app.evaluate(({ screen }, bounds) => screen.getDisplayMatching(bounds).workArea, original)
    await owner.evaluate((win, area) => win.setBounds({
      x: area.x + 80, y: area.y, width: Math.min(area.width - 80, 900), height: Math.min(area.height, 640),
    }), area)
    await page.keyboard.press('Tab')
    await avatar.focus()
    await expect(avatar).toBeFocused()
    await expect(nav.locator('.account-fan-item')).toHaveCount(0)
    await evidence.evaluate(fixture => fixture.publish())
    await expect(icons).toHaveCount(3)
    await heading.click()
    await expect(rail).toHaveCount(0)
    for (const full of [false, true]) {
      await toggleFullscreen(full)
      await page.bringToFront()
      await expect.poll(()=>page.evaluate(()=>document.hasFocus())).toBe(true)
      await page.emulateMedia({ reducedMotion: full ? 'reduce' : 'no-preference' })
      await expect(nav.locator('.account-rail-slot')).toHaveCSS('visibility', 'hidden')
      const collapsed = (await settings.boundingBox())!.y
      // macOS can move the content after its enter-full-screen event. Hover again
      // when the pointer lands at the previous avatar position during that resize.
      await expect(async () => {
        await avatar.hover()
        await expect(icons).toHaveCount(3, { timeout: 600 })
      }).toPass({ timeout: 5000 })
      await expect(avatar.locator('.workspace-nav-tooltip')).toHaveCount(0)
      if (!full) {
        await heading.hover()
        await avatar.hover()
      } else {
        // The macOS Space transition can move the pointer again after the
        // first hover. Keep keyboard focus in the rail during the CSS checks.
        await avatar.press('ArrowUp')
        await expect(icons.first()).toBeFocused()
      }
      await agy.hover()
      await expectAccountColumn(icons, avatar, settings, collapsed)
      expect(await owner.evaluate(win => win.getChildWindows().length)).toBe(0)
      const short = detail.locator('dl > div').filter({ hasText: '5 小时剩余' })
      const weekly = detail.locator('dl > div').filter({ hasText: '每周剩余' })
      await expect(short.locator('dd')).toHaveText('72%')
      await expect(weekly.locator('dd')).toHaveText('30%')
      await expect(detail).toContainText('Gemini')
      await expect(detail).not.toContainText(/Claude|GPT/i)
      await expect(detail).toContainText('12,345')
      await expect(agy.locator('.ring-value')).toHaveCount(2)
      await expect(agy.locator('.ring-value').first()).toHaveAttribute('stroke-dasharray', '30 100')
      await expect(agy.locator('.ring-value').last()).toHaveAttribute('stroke-dasharray', '72 100')
      for (const circle of await agy.locator('.ring-value').all()) await expect(circle).not.toHaveCSS('stroke', 'none')
      await expect(rail.locator('.provider-icon.codex img')).toHaveCount(2)
      await expect(agy.locator('.provider-icon.antigravity img')).toBeVisible()
      expect(await rail.locator('img').evaluateAll(images => images.every(img => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0))).toBe(true)
      await expect(rail.getByRole('button', { name: /Claude Code/ })).toHaveCount(0)
      if (full) {
        await expect(agy).toHaveCSS('animation-duration', '0s')
        await expect(nav.locator('.account-rail-slot')).toHaveCSS('transition-duration', '0s')
        await rail.getByRole('button', { name: /second@example\.test.*Codex/ }).focus()
        await expect(detail).toContainText('second@example.test')
        await expect(short.locator('dd')).toHaveText('0%')
        await page.keyboard.press('Escape')
        await expect(avatar).toBeFocused()
      } else {
        await rail.getByRole('button', { name: /first@example\.test.*Codex/ }).hover()
        await expect(short.locator('dd')).toHaveText('81%')
        await expect(weekly.locator('dd')).toHaveText('22%')
        await heading.hover()
        await expect(rail).toHaveCount(0)
        await avatar.click()
        await expect(page.getByRole('menuitem', { name: '语言' })).toBeVisible()
        await page.keyboard.press('Escape')
        await heading.click()
      }
      await expect(rail).toHaveCount(0)
      await expect.poll(async () => Math.abs((await settings.boundingBox())!.y - collapsed)).toBeLessThan(1)
    }
  } finally {
    await evidence.evaluate(fixture => fixture.restore())
    await evidence.dispose()
    await page.emulateMedia({ reducedMotion: null })
    await toggleFullscreen(false)
    await owner.evaluate((win, bounds) => win.setBounds(bounds), original)
    await owner.dispose()
  }
}

async function verifyProfile(page: Page, nav: Locator, main: Locator) {
  const link = nav.getByRole('group', { name: '个人资料' }).getByRole('button')
  await link.click()
  await expect(nav).toHaveCount(0)
  await expect(main.getByRole('heading', { name: '用户', level: 1 })).toBeVisible()
  await expect(main.getByText('累计 Token 数', { exact: true })).toBeVisible()
  await expect(main.getByText(/精选作品|个人作品|创建站点/)).toHaveCount(0)
  for (const name of ['每周', '累计总量', '每天']) {
    const mode = main.getByRole('button', { name, exact: true })
    await mode.click()
    await expect(mode).toHaveAttribute('aria-pressed', 'true')
  }
  await main.getByRole('button', { name: '后退' }).click()
  await expect(link).toBeVisible()
  await page.getByRole('button', { name: '前进' }).click()
  const openEdit = main.getByRole('button', { name: '编辑', exact: true })
  const edit = page.getByRole('dialog', { name: '编辑个人资料' })
  const avatarImage = 'img.local-user-avatar, .local-user-avatar img'
  const hero = main.locator('.profile-identity').locator(avatarImage)
  const rail = page.locator('.user-menu-trigger').locator(avatarImage)
  await verifyAccountRail(page)
  const preview = edit.locator(avatarImage)
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 32
    const ctx = canvas.getContext('2d')
    ctx!.fillStyle = '#107ac1'
    ctx!.fillRect(0, 0, 32, 32)
    return canvas.toDataURL('image/png').split(',')[1]!
  })
  const file = { name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') }

  await openEdit.click()
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser'),
    edit.getByRole('button', { name: '更换头像' }).click(),
  ])
  await picker.setFiles(file)
  await expect(preview).toBeVisible()
  await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
  await edit.getByRole('button', { name: '取消' }).click()
  await page.reload()
  await expect(openEdit).toBeVisible()
  await expect(hero).toHaveCount(0)
  await expect(rail).toHaveCount(0)

  await openEdit.click()
  const input = edit.locator('input[type=file]')
  await input.setInputFiles({ ...file, buffer: Buffer.from('invalid image') })
  await expect(edit.getByRole('alert')).toBeVisible()
  await expect(preview).toHaveCount(0)
  await input.setInputFiles(file)
  await expect(preview).toBeVisible()
  await expect(edit.getByRole('alert')).toHaveCount(0)
  await edit.getByLabel('显示名称').fill('验收用户')
  await edit.getByLabel('用户名').fill('@fixture')
  await edit.getByRole('button', { name: '保存' }).click()
  await expect(edit).toHaveCount(0)
  await page.reload()
  await expect(main.getByRole('heading', { name: '验收用户' })).toBeVisible()
  await expect(main.getByText('@fixture', { exact: true })).toBeVisible()
  await expect(hero).toBeVisible()
  await expect.poll(() => hero.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
  const savedAvatar = await hero.getAttribute('src')
  await expect(rail).toHaveAttribute('src', savedAvatar!)
  await main.getByRole('button', { name: '分享' }).click()
  const share = page.getByRole('dialog', { name: '分享个人资料' })
  await expect(share).toContainText('验收用户\n@fixture')
  // Capture the copy action without changing the developer's system clipboard.
  const originalWrite = await app.evaluateHandle(({ clipboard }) => clipboard.writeText)
  await app.evaluate(({ clipboard }) => {
    Object.assign(clipboard, {writeText(text: string) { globalThis.copiedProfile = text }})
  })
  try {
    await share.getByRole('button', { name: '复制摘要' }).click()
    await expect(share.getByRole('button', { name: '已复制' })).toBeVisible()
    expect(await app.evaluate(() => globalThis.copiedProfile)).toContain('累计 Token 数')
  } finally {
    await app.evaluate(({ clipboard }, original) => { clipboard.writeText = original }, originalWrite)
    await originalWrite.dispose()
  }
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(link).toHaveAccessibleName('验收用户')
  await expect(link.locator(avatarImage)).toHaveAttribute('src', savedAvatar!)
}

async function verifySettings(page: Page) {
  const nav = page.getByRole('navigation', { name: '设置分类' })
  const main = page.getByRole('main')
  const search = nav.getByRole('searchbox', { name: '搜索设置' })
  const botNames = await page.evaluate(async () => (await window.boteam.invoke('snapshot')).bots.filter(bot => !bot.archived).map(bot => bot.name))
  const botGroup = nav.getByRole('group', {name:'Bots',exact:true})
  await expect(botGroup.getByRole('button')).toHaveCount(botNames.length)
  for (const name of botNames) await expect(botGroup.getByRole('button', {name,exact:true})).toBeVisible()
  await expect(nav.getByRole('group')).toHaveCount(6 + Number(botNames.length > 0))
  await expect(nav.locator('.settings-category > p').first()).toHaveCSS('font-weight', '400')
  const categoryCount = 17 + botNames.length
  await expect(nav.locator('.rail-row')).toHaveCount(categoryCount)
  const ai = nav.getByRole('group',{name:'AI 能力',exact:true})
  await expect(ai.locator('.rail-row')).toHaveText(['代理','AI 提供商账户','我的 Bot'])
  await search.fill('Telegram 验收会话')
  await expect(botGroup.getByRole('button')).toHaveCount(1)
  await search.press('Enter')
  await expect(main.locator('.bot-settings')).toContainText('Telegram 验收会话')
  await search.fill('')
  await verifyProfile(page, nav, main)
  await search.fill('字号')
  await expect(nav.locator('.rail-row')).toHaveCount(1)
  await search.press('Enter')
  const fontSize = main.getByRole('combobox', { name: '字号' })
  await expect(fontSize).toBeFocused()
  await fontSize.selectOption('large')
  await expect(page.locator('html')).toHaveCSS('--font-scale', '1.15')
  await fontSize.selectOption('standard')
  const theme = main.getByRole('radiogroup', { name: '主题' })
  await theme.getByRole('radio', { name: '深色' }).check()
  await expect(page.locator('html')).toHaveAttribute('data-appearance', 'dark')
  await theme.getByRole('radio', { name: '跟随系统' }).check()
  await page.keyboard.press('ControlOrMeta+f')
  await expect(search).toBeFocused()
  await page.keyboard.insertText('工作目录')
  await expect(search).toHaveValue('工作目录')
  await search.press('Enter')
  await expect(main.getByRole('heading', { name: '工作目录', exact: true })).toBeVisible()
  await expect(main.getByRole('heading', { name: '工作目录', exact: true })).toHaveCSS('font-weight', '400')
  await expect(main.getByText('Bot 工作目录', { exact: true })).toHaveCSS('font-weight', '400')
  await expect(main.getByRole('button', { name: 'Bot 管理', exact: true })).toHaveCSS('font-weight', '400')
  await search.fill('unmatched fixture')
  await expect(nav.getByRole('status')).toHaveText('没有匹配的设置')
  await search.press('Escape')
  await expect(nav.locator('.rail-row')).toHaveCount(categoryCount)
  await verifyKeyboardShortcuts(page, nav, main)
  for (const name of ['代理','常规','设备存储','备份与恢复','频道配置',
    '插件与技能','MCP 服务器','工具审批与文件访问','Git 工作树','通知']) {
    await nav.getByRole('button', { name, exact: true }).click()
    await expect(main.getByRole('heading', { name, level: 1 })).toBeVisible()
    if (name === '代理') {
      const defaultMode = main.getByRole('radiogroup', { name:'智能体打开方式' })
      const permission = main.getByRole('button', { name:'权限', exact:true })
      const initial = await page.evaluate(async () => (await window.boteam.invoke('snapshot')).agentSettings)
      await defaultMode.getByLabel('终端', { exact:true }).check()
      await permission.click()
      await page.getByRole('menuitemradio', { name:'替我批准', exact:true }).click()
      await expect(main.getByRole('button', { name:'其他智能体的权限' })).toBeVisible()
      await page.reload()
      await expect(defaultMode.getByLabel('终端', { exact:true })).toBeChecked()
      await expect(permission).toHaveText('替我批准')
      await main.getByRole('button', { name:'按智能体选择' }).click()
      await expect(main.getByRole('heading', { name:'已安装', exact:true })).toBeFocused()
      // The permissions editor is available even on hosts without an installed CLI.
      const claude = main.locator('[data-provider="claude"]')
      await claude.getByRole('button', { name:'Claude Code 设置' }).click()
      const override = claude.getByRole('button', { name:'Claude Code 权限' })
      await override.click()
      await page.getByRole('menuitemradio', { name:'请求批准', exact:true }).click()
      await expect(claude.locator('.agent-row-name code')).toHaveText('claude --permission-mode default')
      await override.click()
      await page.getByRole('menuitemradio', { name:'跟随默认设置' }).click()
      await expect(override).toHaveText('跟随默认设置')
      await page.evaluate(async settings => {
        await window.boteam.invoke('setAgentSettings', {openMode:settings.openMode, permission:settings.permission as typeof import('../shared/agent-preferences.mts').defaultPermissions[number]})
      }, initial)
      await expect(permission).not.toHaveText('替我批准')
    }
    if (name === '常规' && process.platform === 'darwin') {
      const awake = main.getByRole('switch', { name: '接通电源且有任务执行时保持唤醒' })
      await expect(awake).not.toBeChecked()
      await awake.click()
      await expect(awake).toBeChecked()
      await expect.poll(() => page.evaluate(async () => (await window.boteam.invoke('snapshot')).taskAwake?.enabled)).toBe(true)
      await page.reload()
      await expect(awake).toBeChecked()
    }
    if (name === '频道配置') {
      await expect(main.getByRole('heading', { name })).toHaveCSS('font-weight', '400')
      await expect(main.locator('[data-channel="telegram"] strong')).toHaveCSS('font-weight', '400')
      await expect(main.getByRole('button', { name: '配置 Telegram' })).toHaveCSS('font-weight', '400')
    }
  }
  const toggle = main.getByRole('switch', { name: '运行失败' })
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.reload()
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
}

const scheduleTitle = '周末读物验收'

async function verifyScheduledTask(page: Page) {
  const sidebar = page.locator('.schedule-sidebar')
  const main = page.getByRole('main')
  await expect(sidebar.getByText('暂无任何定时任务')).toBeVisible()
  await expect(main.getByRole('heading', { name: '安排任务' })).toBeVisible()
  const templateNames = ['寻找周末读物', '价格提醒', '查找音乐演出', '帮我安排周末', '每周饮食计划', '每周财务状况更新']
  for (const name of templateNames)
    await expect(main.getByRole('button', { name: new RegExp(name) })).toBeVisible()
  await main.getByRole('button', { name: /寻找周末读物/ }).click()
  const name = page.getByLabel('任务名称', { exact: true })
  await expect(name).toHaveValue('寻找周末读物')
  await expect(page.getByRole('combobox', { name: '频率', exact: true })).toHaveValue('weekly')
  const title = scheduleTitle
  await name.fill(title)
  await page.getByRole('combobox',{name:'发送位置'}).selectOption('schedule-group')
  await page.getByRole('combobox',{name:'执行 Bot'}).selectOption('codex')
  await page.getByRole('combobox',{name:'运行条件'}).selectOption('new_commits')
  await expect(page.getByRole('button',{name:'创建任务',exact:true})).toBeDisabled()
  await page.getByRole('combobox',{name:'运行条件'}).selectOption('pending_review')
  await page.getByRole('button', { name: '创建任务', exact: true }).click()
  await expect(sidebar.getByText(title, { exact: true })).toBeVisible()
  await expect(main.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await page.reload()
  await expect(main.getByRole('heading', { name: title, exact: true })).toBeVisible()
  await expect(main.getByText('发布验收群',{exact:true})).toBeVisible()
  await expect(main.getByText('有待验收事项',{exact:true})).toBeVisible()
  await main.getByRole('button',{name:'立即运行',exact:true}).click()
  await expect(main.getByText('暂无待验收事项。',{exact:true})).toBeVisible()
  await main.getByRole('button', { name: '暂停', exact: true }).click()
  await expect(main.getByRole('button', { name: '启用', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '定时任务', exact: true }).click()
  await expect(main.getByRole('heading', { name: '安排任务' })).toBeVisible()
}

async function verifyScheduleRecovery() {
  await app.close()
  const workspace = new Workspace({ root: userData, adapters: {} })
  try {
    const result = workspace.db.run("UPDATE schedules SET rule='{' WHERE name=? AND enabled=0", scheduleTitle)
    expect(result.changes).toBe(1)
  } finally {
    await workspace.close()
  }
  const page = await launch()
  const main = page.getByRole('main')
  const action = (name: string) => main.getByRole('button', { name, exact: true })
  await page.locator('.schedule-sidebar').getByText(scheduleTitle, { exact: true }).click()
  await expect(main.getByText(/无法读取运行计划/)).toBeVisible()
  await expect(action('立即运行')).toBeDisabled()
  await expect(action('启用')).toBeDisabled()
  await action('编辑').click()
  await expect(page.getByLabel('任务名称', { exact: true })).toHaveValue(scheduleTitle)
  await action('保存').click()
  await expect(action('启用')).toBeEnabled()
  await expect(action('立即运行')).toBeEnabled()
  await page.reload()
  await expect(action('启用')).toBeEnabled()
  return page
}

async function verifySidebarStyles(page: Page, chatTitle: string) {
  const navigation = page.getByRole('navigation', { name: '主导航' })
  const sidebar = page.getByRole('complementary', { name: '侧栏' })
  const visit = (name: string) => navigation.getByRole('button', { name, exact: true }).click()
  const typography = ['fontSize', 'fontWeight', 'lineHeight']
  const rowStyle = [...typography, 'height', 'borderRadius', 'columnGap']
  const read = (locator: Locator, properties: string[]) => locator.evaluate((el, keys) => {
    const style = getComputedStyle(el)
    return Object.fromEntries(keys.map(key => [key, style[key as keyof CSSStyleDeclaration]]))
  }, properties)

  async function sample(title: string, row: Locator) {
    const [primary, secondary, heading, item] = await Promise.all([
      read(navigation, ['backgroundColor', 'width']),
      read(sidebar, ['backgroundColor', 'width']),
      read(sidebar.locator(title), typography),
      read(row, rowStyle),
    ])
    expect(primary.width).toBe('52px')
    expect(primary.backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
    expect(primary.backgroundColor).toBe(secondary.backgroundColor)
    return { primary, secondary, heading, item }
  }

  const initialTheme = await page.locator('html').getAttribute('data-appearance')
  const surfaces = []
  try {
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await expect(page.locator('html')).toHaveAttribute('data-appearance', theme)

      await visit('首页')
      const newChat = sidebar.getByRole('button', { name: '新建对话', exact: true })
      const home = await sample('.workbench-switch', newChat)
      const group = await read(sidebar.locator('.rail-section-heading > button').first(), [...typography, 'color'])
      surfaces.push(home.primary.backgroundColor)
      await sidebar.getByRole('region', {name:'最近',exact:true}).getByRole('button', { name: chatTitle, exact: true }).click()
      await expect(page.getByRole('main').getByRole('log')).toBeVisible()
      expect(await sample('.workbench-switch', newChat), theme + ' 聊天侧栏').toEqual(home)

      await visit('频道')
      const channel = sidebar.getByRole('button', { name: 'Telegram', exact: true })
      expect(await sample('.channel-overview', channel), theme + ' 频道侧栏').toEqual(home)
      await visit('定时任务')
      const task = sidebar.getByRole('button', { name: '新建任务', exact: true })
      expect(await sample('.schedule-nav h1', task), theme + ' 定时任务侧栏').toEqual(home)
      await visit('设置')
      const agents = sidebar.getByRole('button', { name: '代理', exact: true })
      expect(await sample('.settings-navigation h2', agents), theme + ' 设置侧栏').toEqual(home)
      expect(await read(sidebar.locator('.settings-category > p').first(), [...typography, 'color']),
        theme + ' 设置分组标题').toEqual(group)
    }
    expect(surfaces[0]).not.toBe(surfaces[1])
  } finally {
    await page.emulateMedia({ colorScheme: null })
    await expect(page.locator('html')).toHaveAttribute('data-appearance', initialTheme!)
  }
  await visit('定时任务')
}

async function selectNativeSettings(page: Page) {
  const loadModels = page.getByRole('dialog').getByRole('button', {name:'读取原生模型',exact:true})
  if (await loadModels.count()) await loadModels.click()
  await expect.poll(() => page.evaluate(async () => (await window.boteam.invoke('snapshot')).accounts.some(a => a.identity === 'native:codex')), {timeout:80_000}).toBe(true)
  const catalog = await page.evaluate(async () => {
    const { accounts } = await window.boteam.invoke('snapshot')
    const account = accounts.find(a => a.provider === 'codex' && a.status === 'ready')
    return window.boteam.invoke('botOptions', { accountId: account!.id })
  })
  const requested = (name: string) => process.argv.find(arg => arg.startsWith('--' + name + '='))?.split('=')[1]
  const model = requested('model')
    ? catalog.models.find(m => m.id === requested('model'))
    : catalog.models.find(m => m.efforts?.length! > 1)
  expect(model, '原生目录缺少要验收的模型').toBeTruthy()
  const efforts = model!.efforts!.map(e => e.id)
  const target = requested('effort') || (efforts.includes('low') ? 'low' : efforts[0]!)
  expect(efforts).toContain(target)
  const form = page.getByRole('group', {name: '模型与思考强度'})
  const trigger = form.getByRole('button', {name:'选择模型', exact:true})
  await expect(trigger).toBeEnabled({timeout:80_000})
  await trigger.click()
  const choices = form.getByRole('menu', {name:'模型'}).getByRole('menuitemradio')
  await expect(choices.first()).toBeVisible({timeout:80_000})
  const normal = (value: string) => value.toLowerCase().replace(/[-\s]+/g, '')
  const labels = await choices.allTextContents()
  const index = labels.findIndex((label: string) => normal(label.trim()) === normal(model!.label!))
  expect(index).toBeGreaterThanOrEqual(0)
  await choices.nth(index).click()
  const slider = form.getByRole('slider', {name:'思考强度'})
  await expect(slider).toBeEnabled()
  await slider.press('End')
  await slider.press('Home')
  for (let i=0;i<efforts.indexOf(target);i++) await slider.press('ArrowRight')
  return {model:model!.id, effort:target}
}
async function savedBot(page: Page) {
  await expect(page.getByRole('textbox', { name: /^(新对话消息|消息内容)$/ })).toBeVisible()
  return page.evaluate(async (name) => {
    const { bots } = await window.boteam.invoke('snapshot')
    const bot = bots.find((entry) => entry.name === name)
    return bot && { id: bot.id, model: bot.model, effort: bot.effort }
  }, botName)
}
async function send(page: Page, text: string, settings: Awaited<ReturnType<typeof selectNativeSettings>>) {
  const previous = await page.evaluate(
    async () => (await window.boteam.invoke('snapshot')).tasks.length,
  )
  const composer = page.getByRole('textbox', { name: /^(新对话消息|消息内容)$/ })
  await composer.fill(text)
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await expect
    .poll(
      () =>
        page.evaluate(async (previous) => {
          const { tasks } = await window.boteam.invoke('snapshot')
          return (
            tasks.length > previous &&
            ['done', 'failed', 'interrupted'].includes(tasks.at(-1)!.status)
          )
        }, previous),
      { timeout: 150_000, intervals: [150, 400, 750] },
    )
    .toBe(true)
  const outcome = await page.evaluate(async ({ model, effort }) => {
    const { tasks, messages, accounts } = await window.boteam.invoke('snapshot')
    const task = tasks.at(-1)
    return {
      ok: task!.status === 'done',
      verified: accounts.some((a) => a.identity === 'native:codex' && a.id === task!.accountId && (task as import('../desktop/rows.mts').DecodedTask).verifiedKey === a.identity),
      native: task!.tool.endsWith('/codex'),
      settingsConfirmed: task!.events.some((event) =>
        event.text!.includes(model) && event.text!.includes(effort),
      ),
      answer: messages.find((m) => m.taskId === task!.id)?.text,
      error: task!.error,
    }
  }, settings)
  if (!outcome.ok) throw new Error('验收任务失败：' + outcome.error)
  expect(outcome.verified && outcome.native).toBe(true)
  expect(outcome.settingsConfirmed, '原生任务应确认所选的模型和强度').toBe(true)
  return outcome.answer
}
async function verifyLicenseMenu() {
  const { folder, packaged } = await app.evaluate(({ app, Menu, shell }) => {
    const item = Menu.getApplicationMenu()!.items[0]!.submenu!.items.find(entry => entry.label.includes('Licenses'))
    if (!item) throw Error('Missing BoTeam licenses menu')
    // Check the real menu callback without opening a Finder window.
    const original = shell.openPath
    let folder!: string
    try {
      shell.openPath = async (path: string) => { folder = path; return '' }
      item.click()
    } finally {
      shell.openPath = original
    }
    return { folder, packaged: app.isPackaged }
  })
  const files = await readdir(folder)
  expect(files).toEqual(expect.arrayContaining([
    'THIRD_PARTY_NOTICES.md', 'LGPL-3.0.txt', 'libvips.txt', 'lovecast-mascots.txt', 'lobehub-icons.txt',
    ...(packaged ? ['Electron.txt', 'LICENSES.chromium.html'] : []),
  ]))
  const text = (name: string) => readFile(join(folder, name), 'utf8')
  expect(await text('BoTeam.txt')).toBe(await readFile(new URL('../LICENSE', import.meta.url), 'utf8'))
  expect(await text('desktop.txt')).toContain('## libsignal ')
  expect(await text('renderer.txt')).toContain('## react -')
}
async function verifyDesktop() {
  let page = await launch()
  if (process.platform === 'darwin') await verifyLicenseMenu()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('设置').click()
  await page.getByRole('navigation', {name:'设置分类'}).getByRole('button', {name:'代理',exact:true}).click()
  const agents = page.getByRole('heading', { name: '代理', level: 1 })
  await expect(agents).toBeVisible()
  if (live) {
    await button('我的 Bot').click()
    await button('创建 Bot').click()
    const form = page.getByRole('dialog', {name:'创建 Bot'})
    const provider = form.getByRole('combobox', {name:/智能体/})
    await provider.selectOption('system:codex')
    await form.getByPlaceholder('例如，代码助手').fill(botName)
    await form.getByRole('button', {name:'高级',exact:true}).click()
    const settings = await selectNativeSettings(page)
    await form.getByRole('button', {name:'创建 Bot'}).click()
    await expect(form).toHaveCount(0)
    await button('打开 Bot 专属会话').click()
    const original = await savedBot(page)
    expect(original).toMatchObject(settings)
    const word = 'BOTEAM-' + randomBytes(4).toString('hex')
    expect(await send(page, '记住本次会话标记 ' + word + '。只回复该标记。', settings)).toContain(word)
    await app.close()
    page = await launch()
    expect(await savedBot(page)).toEqual(original)
    expect(await send(page, '上一条消息让我记住的标记是什么？只回复标记。', settings)).toContain(word)
    console.log(`通过本机智能体选择、原生选项选择（${settings.model} · ${settings.effort}）、真实 Codex 私聊、运行身份、重启后设置保留及原生续聊。`)
  } else {
    await expect(page.locator('.agent-config-row')).toHaveCount(44)
    await button('首页').click()
    await button('新建对话').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByRole('heading', { name: '选择智能体' })).toBeVisible()
    expect(await page.evaluate(async () => (await window.boteam.invoke('snapshot')).chats.length)).toBe(0)
    await button('设置').click()
    await expect(agents).toBeVisible()
    await app.close()
    page = await launch()
    await expect(page.getByRole('heading', { name: '代理', level: 1 })).toBeVisible()
    await button('首页').click()
    const sidebar = page.locator('.sidebar')
    const sideButton = (name: string) => sidebar.getByRole('button', { name, exact: true })
    await expect(sideButton('新建对话')).toBeVisible()
    const homeWidth = (await sidebar.boundingBox())!.width
    const titlebar = sidebar.locator('.sidebar-titlebar')
    const homeTitlebar = await titlebar.boundingBox()
    const configLink = sidebar.getByRole('button', { name: /频道配置/ })

    await button('频道').click()
    await expect(configLink).toBeVisible()
    await expect(sideButton('新建对话')).toHaveCount(0)
    expect((await sidebar.boundingBox())!.width).toBe(homeWidth)
    expect(await titlebar.boundingBox()).toEqual(homeTitlebar)
    await sideButton('后退').click()
    await expect(button('首页')).toHaveAttribute('aria-current', 'page')
    await expect(sideButton('新建对话')).toBeVisible()
    await sideButton('前进').click()
    await expect(configLink).toBeVisible()

    const cards = page.locator('.channel-card')
    const platformNames = ['WeChat', 'WeCom', 'QQ', 'Feishu / Lark', 'DingTalk', 'Telegram', 'Slack', 'Discord', 'WhatsApp']
    await expect(cards).toHaveCount(platformNames.length)
    await expect(page.locator('.window-title')).toHaveCSS('font-weight', '400')
    await expect(page.getByRole('heading', { name: '平台配置' })).toHaveCSS('font-weight', '400')
    await expect(cards.first().getByRole('heading')).toHaveCSS('font-weight', '400')
    await expect(cards.first().getByRole('button')).toHaveCSS('font-weight', '400')
    for (const name of platformNames) {
      await expect(sideButton(name)).toBeVisible()
      await expect(cards.getByRole('button', { name: '配置 ' + name, exact: true })).toBeVisible()
    }
    const catalogSearch = page.getByRole('searchbox', { name: '搜索频道' })
    await catalogSearch.fill('WeCom')
    await expect(cards).toHaveCount(1)
    await expect(sideButton('Telegram')).toBeVisible()
    await cards.getByRole('button', { name: '配置 WeCom' }).click()
    const channelDialog = page.getByRole('dialog')
    await expect(channelDialog.getByRole('heading', { name: 'WeCom' })).toHaveCSS('font-weight', '400')
    await expect(channelDialog.getByRole('textbox', { name: /Bot ID/i })).toBeVisible()
    await expect(channelDialog.locator('input[type=password]')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(channelDialog).toHaveCount(0)
    await catalogSearch.fill('')
    await sideButton('搜索频道会话').click()
    const chatSearch = sidebar.getByRole('searchbox', { name: '搜索频道会话' })
    await chatSearch.fill('Telegram')
    await expect(sideButton('Telegram')).toBeVisible()
    await expect(sideButton('WeCom')).toHaveCount(0)
    await expect(cards).toHaveCount(platformNames.length)
    await sideButton('搜索频道会话').click()
    await expect(chatSearch).toHaveCount(0)
    await expect(sideButton('WeCom')).toBeVisible()

    await sideButton('有会话').click()
    await expect(sideButton('Telegram')).toHaveCount(0)
    await sideButton('已连接').click()
    await expect(sideButton('Telegram')).toHaveCount(0)
    await sideButton('全部').click()
    const telegramGroup = sideButton('Telegram')
    await telegramGroup.focus()
    await telegramGroup.press('Enter')
    await expect(telegramGroup).toHaveAttribute('aria-expanded', 'true')
    await expect(sidebar.getByText('暂无会话', { exact: true })).toBeVisible()
    await expect(cards).toHaveCount(platformNames.length)
    await telegramGroup.press('Space')
    await expect(telegramGroup).toHaveAttribute('aria-expanded', 'false')
    await sideButton('收起侧栏').click()
    await expect(sidebar).toHaveCount(0)
    await button('展开侧栏').click()
    await expect(configLink).toBeVisible()

    const initialSize = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getSize())
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(800, 560))
    await expect(configLink).toBeInViewport()
    await button('配置 WeCom').click()
    await expect(channelDialog).toBeInViewport()
    await page.keyboard.press('Escape')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await app.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0]!.setSize(width!, height!), initialSize)
    await button('首页').click()
    await expect(sideButton('新建对话')).toBeVisible()
    await expect(configLink).toHaveCount(0)

    await button('频道').click()
    await app.close()
    const history = await seedChannelHistory()
    page = await launch()
    const channelSidebar = page.locator('.sidebar')
    const telegram = channelSidebar.getByRole('button', { name: 'Telegram', exact: true })
    await expect(telegram).toBeVisible()
    if (await telegram.getAttribute('aria-expanded') === 'false') await telegram.click()
    const channelChat = channelSidebar.getByRole('button', { name: history.title, exact: true })
    await channelChat.click()
    await expect(channelChat).toHaveAttribute('aria-current', 'page')
    await expect(button('频道')).toHaveAttribute('aria-current', 'page')
    const main = page.getByRole('main')
    await expect(main.getByRole('log').getByRole('article').filter({ hasText: history.message })).toBeVisible()
    await expect(page.locator('.window-title')).toHaveCSS('font-weight', '400')
    const legacyReply = main.locator('#message-old-agy-reply')
    await expect(legacyReply).toContainText('运行失败')
    await expect(legacyReply.locator('.task-error')).toContainText(/地区|区域/)
    await expect(legacyReply.locator('.turn-final-answer')).toHaveCount(0)
    const quotedReply = main.locator('#message-quote-reply')
    await expect(quotedReply.locator('.turn-final-answer')).toContainText('User location is not supported')
    await expect(quotedReply.locator('.task-error')).toHaveCount(0)
    await legacyReply.getByRole('button', { name: '更换频道 Bot' }).click()
    await expect(page.getByRole('dialog', { name: 'Telegram' }).getByRole('combobox', { name: '接收消息的 Bot' })).toHaveValue('antigravity')
    await page.keyboard.press('Escape')
    await channelSidebar.getByRole('button', { name: /频道配置/ }).click()
    await expect(main.locator('.channel-card')).toHaveCount(platformNames.length)
    await verifyChannelPermissions(page)
    await button('设置').click()
    await button('我的 Bot').click()
    await expect(page.getByRole('heading', { name: 'Bot 管理', exact: true })).toBeVisible()
    await verifySettings(page)
    await button('定时任务').click()
    await expect(page.getByRole('heading', { name: '定时任务', exact: true })).toBeVisible()
    await verifyScheduledTask(page)
    page = await verifyScheduleRecovery()
    await verifySidebarStyles(page, history.title)
    await button('验收用户').click()
    await page.getByRole('menuitem', { name: '语言' }).hover()
    await page.getByRole('menuitemradio', { name: 'English' }).click()
    await page.reload()
    await expect(button('Schedules')).toHaveAttribute('aria-current', 'page')
    await button('Settings').click()
    if (process.platform === 'darwin') {
      await button('General').click()
      const awake = page.getByRole('switch', {name:'Keep Mac awake while tasks run on external power'})
      await expect(awake).toBeChecked()
      await awake.click()
      await expect(awake).not.toBeChecked()
      await expect.poll(() => page.evaluate(async () => (await window.boteam.invoke('snapshot')).taskAwake?.enabled)).toBe(false)
    }
    await button('Archived chats').click()
    await expect(page.getByText('No archived chats', { exact: true })).toBeVisible()
    console.log('通过：首次启动、设置导航与搜索、字号与通知偏好、频道聊天与操作权限、定时任务模板与管理、语言偏好及重启恢复。')
  }
}

try {
  if (process.argv.includes('--channel-pairing')) {
    await verifyChannelPairing()
    console.log('Passed WeChat pairing, single-sender approval and replies, and Telegram routing for a previously paired sender in the isolated desktop app.')
  } else if (process.argv.includes('--account-rail')) {
    await seedChannelHistory()
    const page = await launch()
    await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('navigation', { name: '设置分类' }).getByRole('group', { name: '个人资料' }).getByRole('button').click()
    await expect(page.getByRole('main').getByRole('heading', { name: '用户', level: 1 })).toBeVisible()
    await verifyAccountRail(page)
    console.log('Account rail checks passed with isolated Gemini, Claude/GPT and Codex quota fixtures.')
  } else await verifyDesktop()
} finally {
  await app?.close().catch(() => {})
  await rm(userData, { recursive: true, force: true })
}
