// Historical script name. Exercise the current host CLI binding end to end using
// an isolated executable and simulated native credentials. Run after npm run build.
import type { ElectronApplication, Page } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(import.meta.url)
const botName = '本机 Antigravity 验收'

async function launchFixtureMain() {
  const { app } = await import('electron')
  const { Workspace } = await loadDesktop('workspace')
  const root = app.getPath('userData')
  assert.match(basename(dirname(root)), /^boteam-agy-local-/)
  const external = join(dirname(root), 'external')
  const original = Workspace.prototype.handle
  Object.assign(Workspace.prototype, {handle(this: InstanceType<typeof Workspace>, ...args: Parameters<typeof original>) {
    Object.assign(this.accounts, {locate: async (provider: string) => ({
      bin: provider === 'antigravity' ? join(external, 'agy') : null,
      source: external,
    })})
    return original.apply(this, args)
  }})
  await loadDesktop('main')
}

async function makeCli(external: string) {
  const signedInFixture = fileURLToPath(new URL('../tests/antigravity-native-fixture.cts', import.meta.url))
  // Force this executable to read only its fixture credentials, even when the
  // parent Electron build was started from a developer's logged-in shell.
  await mkdir(external, { mode: 0o700 })
  await writeFile(join(external, 'agy'), '#!' + process.execPath + '\n' + `
const fs = require('node:fs')
const path = require('node:path')
const home = path.dirname(process.argv[1])
process.env.HOME = home
if (fs.existsSync(path.join(home, 'fixture'))) {
  require(${JSON.stringify(signedInFixture)})
} else {
  require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    const {id, method} = JSON.parse(line)
    if (id == null) return
    const reply = method === 'initialize'
      ? {result:{protocolVersion:1, agentInfo:{name:'Antigravity ACP Server'}, agentCapabilities:{sessionCapabilities:{list:{}}}}}
      : {error:{code:-32000,message:'Authentication required'}}
    console.log(JSON.stringify({jsonrpc:'2.0',id,...reply}))
  })
}
`, {mode:0o700})
}

async function verify() {
  const { expect } = await import('@playwright/test')
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'boteam-agy-local-')))
  const userData = join(dir, 'workspace')
  const external = join(dir, 'external')
  const input = /^(新对话消息|消息内容)$/
  let app!: ElectronApplication, page!: Page
  const errors: string[] = []
  async function launch() {
    app = await launchCredentialFixture(userData, { args: [script] })
    page = await app.firstWindow()
    page.on('pageerror', e => errors.push(e.message))
  }
  const snapshot = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  async function send(text: string, completed: number) {
    const draft = page.getByRole('textbox', {name:input})
    await draft.fill(text)
    await draft.press('Enter')
    await expect.poll(async () => (await snapshot()).tasks.map(task => task.status)).toEqual(Array(completed).fill('done'))
  }
  try {
    await makeCli(external)
    await launch()
    await page.getByRole('button', {name:'设置',exact:true}).click()
    await page.getByRole('navigation', {name:'设置分类'}).getByRole('button', {name:'代理',exact:true}).click()
    await expect(page.locator('[data-provider="antigravity"]').getByRole('switch')).toBeChecked()
    await page.getByRole('button', {name:'我的 Bot',exact:true}).click()
    await page.getByRole('button', {name:'创建 Bot',exact:true}).click()
    const form = page.getByRole('dialog', {name:'创建 Bot'})
    const computer = form.getByRole('combobox', {name:'计算机',exact:true})
    const importFile = form.getByRole('button', {name:'导入分享文件',exact:true})
    const advanced = form.getByRole('button', {name:'高级',exact:true})
    const picture = form.getByRole('button', {name:'选择头像',exact:true})
    const upload = form.getByRole('button', {name:'上传图片',exact:true})
    await expect(upload).toBeHidden()
    await picture.click()
    await expect(upload).toBeVisible()
    await expect(form.locator('input[type="file"]')).toBeHidden()
    await picture.click()
    await expect(computer).toBeHidden()
    await expect(importFile).toBeHidden()
    await expect(advanced).toHaveAttribute('aria-expanded','false')
    await form.getByRole('combobox', {name:/智能体/}).selectOption('system:antigravity')
    await form.getByPlaceholder('例如，代码助手').fill(botName)
    const loadModels = form.getByRole('button', {name:'读取原生模型',exact:true})
    await expect(loadModels).toBeHidden()
    await advanced.click()
    await expect(advanced).toHaveAttribute('aria-expanded','true')
    await expect(computer).toBeVisible()
    await expect(importFile).toBeVisible()
    await loadModels.click()
    await expect(form).toContainText('完成原生 CLI 登录后重试')
    await advanced.click()
    await expect(computer).toBeHidden()
    const submit = form.getByRole('button', {name:'创建 Bot',exact:true})
    await expect(submit).toBeEnabled()
    assert.equal((await snapshot()).accounts.length, 0)
    await submit.click()
    await expect(form).toHaveCount(0)

    const credentials = JSON.stringify({ email:'fixture@example.test', plan:'Google AI Pro',
      listTitle:'验收线程', traceSessions:true, fetchToolCatalog:true, batchPromptResult:true,
      promptUpdates:[{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'本机登录已验证。'}}] })
    await writeFile(join(external,'fixture'), credentials, {mode:0o600})
    await page.getByRole('button', {name:'打开 Bot 专属会话',exact:true}).click()
    await send('验证本机 CLI。',1)
    const before = await snapshot()
    assert.deepEqual(before.accounts.map(a => [a.identity,a.loginState,a.source,a.bin]), [
      ['native:antigravity','native',external,join(external,'agy')]])
    assert.equal(before.bots[0]!.accountId, before.accounts[0]!.id)
    await app.close()
    await launch()
    await send('验证重启后的线程。',2)
    const after = await snapshot()
    assert.deepEqual(after.accounts.map(a=>a.id),[before.accounts[0]!.id])
    assert.deepEqual(after.tasks.map(task=>[task.chatId,task.botId,(task as import('../desktop/rows.mts').DecodedTask).verifiedKey]),Array(2).fill(
      [before.tasks[0]!.chatId,before.bots[0]!.id,'native:antigravity']))
    const trace = (await readFile(join(external,'seen'),'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const resumed = trace.find(entry=>entry.method==='session/resume')
    assert.ok(resumed && trace.some(entry=>entry.method==='session/new' && entry.sessionId===resumed.sessionId))
    assert.ok(resumed.serverCount>0 && trace.some(entry=>entry.method==='session/new' && entry.sessionId===resumed.sessionId && entry.serverCount>0))
    assert.equal(await readFile(join(external,'fixture'),'utf8'), credentials)
    assert.deepEqual(await readdir(join(userData,'profiles')).catch(error=>{
      if (error.code==='ENOENT') return []
      throw error
    }),[])
    assert.deepEqual(errors,[])
    console.log('通过未登录创建 Antigravity Bot、原生模型登录提示、外部登录后在专属会话运行和重启续聊。')
  } finally {
    await app?.close().catch(()=>{})
    await rm(dir,{recursive:true,force:true})
  }
}
if (process.versions.electron) await launchFixtureMain()
else await verify()
