// Exercise the desktop entry point or BOTEAM_TEST_EXECUTABLE with disposable credentials.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { expect } from '@playwright/test'
import { agentCatalog } from '../desktop/agent-catalog.mjs'
import { Workspace } from '../desktop/workspace.mjs'
import { launchCredentialFixture } from './isolated-credential-storage.mjs'

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-bot-maintenance-')))
const profile = join(root, 'profile'), home = join(root, 'home'), bin = join(home, '.local', 'bin')
const legacyError = 'Command failed: /fixture/.local/bin/claude --print --output-format json --system-prompt You are reviewing this bot’s open work for its owner. PRIVATE-PATROL-INPUT'
const sensitive = /Command failed|\.local\/bin\/claude|--system-prompt|You are reviewing|PRIVATE-PATROL-INPUT/i
const errors = []
let app

async function seed() {
  await mkdir(bin, {recursive:true})
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 1\n', {mode:0o700})
  const ws = new Workspace({root:profile, adapters:{}})
  try {
    for (const agent of agentCatalog) if (agent.id !== 'claude')
      await ws.handle('setAgentSettings', {provider:agent.id, enabled:false})
    await ws.handle('setAgentSettings', {defaultAgent:'claude'})
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'fixture', 'claude', 'local-fixture', JSON.stringify({status:'ready', source:home, managed:false, bin:join(bin, 'claude')}))
    const id = await ws.handle('createBot', {name:'Cedar', accountId:'fixture'})
    const chatId = await ws.handle('botHome', {id})
    ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      'question', chatId, 'user', 'Owner', '今天是星期几？', new Date().toISOString(), JSON.stringify([id]))
    ws.botProfiles.items.create({botId:id,chatId,title:'Review fixture',status:'planned'})
    await ws.handle('finishOnboarding')
    // Simulate the shared error field left by a previous version, before reopening the database.
    ws.db.run('UPDATE bot_profiles SET lastPatrol=?,maintenanceError=? WHERE botId=?', Date.now(), legacyError, id)
    return id
  } finally { await ws.close() }
}

try {
  const id = await seed()
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await launchCredentialFixture(profile, {
    ...(executable && {executablePath:resolve(executable)}),
    env:{HOME:home, USERPROFILE:home, PATH:[bin, '/usr/bin', '/bin'].join(delimiter),
      ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot']
        .filter(k => process.env[k]).map(k => [k, process.env[k]]))},
  })
  assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),profile)
  const page = await app.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
  const panel = page.getByRole('complementary', {name:'Cedar 的 Bot 面板'})
  const homeTab = panel.getByRole('tab', {name:'主页', exact:true})
  const plan = label => panel.locator('.bwt-row').filter({has:page.getByText(label, {exact:true})})
  const history = panel.locator('.bot-maintenance-history')
  async function openHome() {
    await page.locator('[data-bot-id="' + id + '"] .sidebar-bot-heading > button.rail-row').click({button:'right'})
    await page.getByRole('menuitem', {name:'Bot 设置…', exact:true}).click()
    await homeTab.click()
    await expect(plan('巡视')).toBeVisible()
  }
  async function verifyRedaction() {
    assert.ok(!sensitive.test(await panel.evaluate(el => el.outerHTML)), 'The bot panel leaked the legacy command or prompt')
    const bot = await page.evaluate(async id =>
      (await window.boteam.invoke('snapshot')).bots.find(bot => bot.id === id), id)
    assert.ok(bot && !sensitive.test(JSON.stringify(bot)), 'The bot snapshot must contain only sanitized diagnostics')
  }

  await openHome()
  await verifyRedaction()
  await expect(plan('巡视')).toContainText('未完成')
  await expect(plan('记忆维护')).toContainText('尚未运行')
  const capture = async name => {
    if (process.env.BOTEAM_TEST_ARTIFACTS) await panel.screenshot({path:join(process.env.BOTEAM_TEST_ARTIFACTS,name+'.png')})
  }
  await capture('maintenance-home')
  await plan('巡视').click()
  await expect(history).toContainText('未完成')
  await verifyRedaction()
  // A failed manual retry must add a safe result without raising another global alert.
  await panel.getByRole('article', {name:'Cedar · 巡视'}).getByRole('button', {name:'立即运行', exact:true}).click()
  await expect(history.locator('li')).toHaveCount(2)
  await expect(history.locator('li').first()).toContainText('未完成')
  await expect(history.locator('li').first()).toContainText('手动')
  await expect(panel.getByRole('alert')).toHaveCount(0)
  await verifyRedaction()
  await capture('maintenance-patrol')

  await homeTab.click()
  await plan('记忆维护').click()
  const tidy = panel.getByRole('article', {name:'Cedar · 记忆维护'})
  await expect(tidy).toContainText('尚未运行')
  await verifyRedaction()
  await tidy.getByRole('button', {name:'立即运行', exact:true}).click()
  await expect(history).toContainText('无需整理')
  await expect(history).not.toContainText('未完成')
  await expect(history).toContainText('已检查 1 条消息')
  await capture('maintenance-tidy')
  await verifyRedaction()
  // A no-op must leave the independent patrol failure intact and survive a renderer reload.
  await page.reload()
  await openHome()
  await expect(plan('记忆维护')).toContainText('无需整理')
  await expect(plan('巡视')).toContainText('未完成')
  await verifyRedaction()
  assert.deepEqual(errors, [])
  console.log('Passed Bot maintenance error redaction, independent schedule results and manual no-change memory review.')
} finally {
  try { await app?.close() } finally { await rm(root, {recursive:true, force:true}) }
}
