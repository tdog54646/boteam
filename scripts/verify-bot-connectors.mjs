// Verify navigation and the per-bot connector inventory in a fresh Electron library.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mjs'

const profile = await realpath(await mkdtemp(join(tmpdir(), 'boteam-qa-connector-ui-')))
const executable = process.env.BOTEAM_TEST_EXECUTABLE
const screenshots = process.env.BOTEAM_CONNECTOR_SCREENSHOTS
const botName = '111'
const toolName = 'books-cache'
const address = 'https://books.example.invalid/mcp'
let app, page
try {
  app = await launchCredentialFixture(profile, {
    ...(executable && { executablePath: resolve(executable) }),
    timeout: 150_000,
  })
  assert.equal(await realpath(await app.evaluate(({app}) => app.getPath('userData'))), profile)
  page = await app.firstWindow({timeout:90_000})
  page.setDefaultTimeout(30_000)
  await page.waitForFunction(() => !!window.boteam)
  const invoke = (command, payload = {}) => page.evaluate(([command, payload]) => window.boteam.invoke(command, payload), [command, payload])
  const capture = async (name, element) => {
    if (!screenshots) return
    await mkdir(screenshots, {recursive:true})
    await element.screenshot({path:join(screenshots, name + '.png')})
  }
  await invoke('finishOnboarding')
  const bot = await invoke('createBot', {name:botName, provider:'codex'})
  await invoke('botHome', {id:bot})
  await page.reload()
  await page.getByRole('button', {name:new RegExp(botName)}).first().click()
  await page.getByRole('tab', {name:/^(连接器|Connectors)$/}).click()
  const surface = page.locator('.bot-connector-surface')
  const dialog = page.getByRole('dialog')
  const empty = surface.locator('.connector-empty')
  const rows = surface.locator('.connector-list .connector-row')
  const allApps = () => dialog.getByRole('button', {name:/^(全部应用|All apps)$/}).click()
  await expect(empty).toHaveAttribute('aria-busy', 'false')
  await expect(surface.getByRole('alert')).toHaveCount(0)
  await expect(empty).toContainText(botName)
  assert.deepEqual(await empty.locator('.connector-brand').evaluateAll(els => els.map(el => [el.dataset.brand, el.getBoundingClientRect().width])),
    [['slack',32],['google',32],['linear',32],['github',32]])
  await expect(surface.locator('input, select, form')).toHaveCount(0)
  await capture('connectors-empty', surface)
  await capture('connectors-empty-panel', page.locator('.bot-workbench'))
  await empty.getByRole('button', {name:/^(添加连接器|Add a connector)$/}).click()

  const search = dialog.getByRole('searchbox')
  await expect(search).toBeFocused()
  await capture('connectors-catalog', dialog)
  await search.fill('no-such-connector')
  await expect(dialog).toContainText(/没有匹配的应用|No matching apps/)
  await dialog.getByRole('button', {name:/查看全部应用|See all apps/}).click()
  await dialog.getByRole('button', {name:/^(通讯|Communication)$/}).click()
  await expect(dialog.getByRole('button', {name:/^(打开|Open) Slack$/})).toBeVisible()
  await expect(dialog.getByRole('button', {name:/^(打开|Open) Google$/})).toHaveCount(0)
  await dialog.getByRole('button', {name:/^(全部|All)$/}).click()
  await search.fill('Google')
  await dialog.getByRole('button', {name:/^(打开|Open) Google$/}).click()
  await expect(dialog).toHaveAccessibleName('Google')
  await expect(dialog.locator('input[type=file]')).toBeHidden()
  await expect(dialog.getByRole('button', {name:/选择文件|Choose file/})).toBeVisible()
  await capture('connectors-google', dialog)
  await allApps()
  await dialog.getByRole('button', {name:/^(打开|Open) Slack$/}).click()
  await expect(dialog).toHaveAccessibleName('Slack')
  await expect(dialog.locator('summary').filter({hasText:/使用自有 Slack 应用|Use your own Slack app/})).toBeVisible()
  await capture('connectors-slack', dialog)
  await allApps()
  await dialog.getByRole('button', {name:/^(打开|Open) Composio$/}).click()
  await expect(dialog.getByRole('button', {name:/添加密钥|Add key/})).toBeVisible()
  await dialog.getByRole('button', {name:/添加密钥|Add key/}).click()
  await expect(dialog.locator('input[type=password]')).toBeVisible()
  await allApps()

  await dialog.getByRole('button', {name:/^(通过 URL 添加|Add by URL)$/}).click()
  await dialog.getByLabel(/^(应用名称|App name)$/).fill(toolName)
  await dialog.getByLabel(/^(MCP 服务器 URL|MCP server URL)$/).fill(address)
  await dialog.getByRole('button', {name:/^(添加应用|Add app)$/}).click()
  await expect(dialog).toHaveCount(0)
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText(toolName)
  await expect(surface.locator('input, form')).toHaveCount(0)
  assert.deepEqual((await invoke('botOwnTools', {id:bot})).servers, [{name:toolName, url:address}])
  await capture('connectors-connected', surface)
  await capture('connectors-connected-panel', page.locator('.bot-workbench'))
  await rows.first().click()
  await expect(surface.locator('code')).toHaveText(address)
  await expect(surface.getByRole('button', {name:/使用 OAuth 登录|Sign in with OAuth/})).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(rows).toHaveCount(1)
  await surface.getByRole('button', {name:/^(添加|Add)$/}).click()
  await dialog.getByRole('button', {name:/已添加 1|Added 1/}).click()
  await dialog.getByRole('button', {name:new RegExp(toolName)}).click()
  await expect(surface.locator('code')).toHaveText(address)
  page.once('dialog', native => native.accept())
  await surface.getByRole('button', {name:/^(移除应用|Remove app)$/}).click()
  await expect(empty).toBeVisible()
  assert.deepEqual((await invoke('botOwnTools', {id:bot})).servers, [])
  console.log('PASS isolated Electron connector empty and connected states, catalog search, filters, Google/Slack/Composio setup, add/manage/remove and keyboard back')
} finally {
  await app?.close().catch(() => {})
  await rm(profile, {recursive:true,force:true})
}
