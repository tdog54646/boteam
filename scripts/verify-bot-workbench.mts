// Runs against the desktop entry point or BOTEAM_TEST_EXECUTABLE using an isolated profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { Workspace } from '../desktop/workspace.mts'
import { agentCatalog } from '../shared/agent-catalog.mts'

const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-bot-workbench-')))
const profile = join(root,'profile'), home = join(root,'home'), bin = join(home,'.local','bin')
const templateFile = join(root,'export.boteambot')
const soul = 'Summarize every decision in one sentence.'
const memory = 'The fixture project is named Rowan.'
const errors: string[] = []
let app!: ElectronApplication | null, page!: Page, source!: string, other!: string

async function seed() {
  await mkdir(bin,{recursive:true})
  await writeFile(join(bin,'opencode'), '#!/bin/sh\nexit 0\n',{mode:0o700})
  const ws = new Workspace({root:profile,adapters:{}})
  try {
    for (const agent of agentCatalog) if (agent.id !== 'opencode')
      await ws.handle('setAgentSettings',{provider:agent.id,enabled:false})
    await ws.handle('setAgentSettings',{defaultAgent:'opencode'})
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'fixture','opencode','local-fixture',JSON.stringify({status:'ready',source:home,managed:false,bin:join(bin,'opencode')}))
    source = await ws.handle('createBot',{name:'Cedar',accountId:'fixture'})
    other = await ws.handle('createBot',{name:'Robin',accountId:'fixture'})
    const files = await ws.handle('botFiles',{id:source})
    await ws.handle('botSaveFiles',{id:source,revision:files.revision,soul,memory})
    await ws.handle('botCreateGroup',{name:'Local notes',members:[source,other],replyMode:{kind:'mentions'}})
    await ws.handle('finishOnboarding')
  } finally { await ws.close() }
}

async function launch() {
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await launchCredentialFixture(profile, {
    ...(executable && {executablePath:resolve(executable)}),
    env:{HOME:home,USERPROFILE:home,PATH:[bin,'/usr/bin','/bin'].join(delimiter),
      ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))},
  })
  assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),profile)
  await app.evaluate(({clipboard,dialog},path)=>{
    // Replace the clipboard sink before any copy action. Never access the user's clipboard.
    Object.assign(clipboard, {writeText(value: string) { globalThis.fixtureClipboard = value }})
    Object.assign(dialog, {
      async showSaveDialog(_: unknown, options: Electron.SaveDialogOptions) {
        if (!options.defaultPath?.endsWith('.boteambot')) throw Error('Unexpected save dialog')
        return {canceled:false,filePath:path}
      },
      async showOpenDialog(_: unknown, options: Electron.OpenDialogOptions) {
        if (!options.filters?.some(f=>f.extensions.includes('boteambot'))) throw Error('Unexpected open dialog')
        return {canceled:false,filePaths:[path]}
      },
    })
  },templateFile)
  page = await app.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror',error=>errors.push(error.message))
}

const snapshot = () => page.evaluate(()=>window.boteam.invoke('snapshot'))
const bot = async (id: string) => (await snapshot()).bots.find(item=>item.id===id)
const row = (id: string) => page.locator('[data-bot-id="'+id+'"] .sidebar-bot-heading > button.rail-row')
const button = (scope: Page | Locator,name: string) => scope.getByRole('button',{name,exact:true})
const region = () => page.getByRole('region',{name:'Bots',exact:true})
const menu = () => page.getByRole('menu')
async function action(id: string,label: string) {
  await row(id).click({button:'right'})
  await menu().getByRole('menuitem',{name:label,exact:true}).click()
}
async function importPreview(preview: Page,name: string,includesMemory: boolean) {
  const form = preview.getByRole('dialog',{name:'创建 Bot'})
  await expect(form.getByRole('textbox',{name:'Bot 名称'})).toHaveValue('Cedar renamed')
  await expect(button(form,'高级')).toHaveAttribute('aria-expanded','true')
  const doc = form.locator('details').filter({hasText:'SOUL.md'})
  await doc.locator('summary').click()
  await expect(doc.locator('pre')).toHaveText(soul)
  const memoryDoc = form.locator('details').filter({hasText:'MEMORY.md'})
  if (includesMemory) {
    await memoryDoc.locator('summary').click()
    await expect(memoryDoc.locator('pre')).toHaveText(memory)
  } else await expect(memoryDoc).toHaveCount(0)
  await expect(form.getByRole('combobox',{name:'智能体',exact:true})).toHaveValue('')
  await form.getByRole('combobox',{name:'智能体',exact:true}).selectOption('fixture')
  await form.getByRole('textbox',{name:'Bot 名称'}).fill(name)
  await button(form,'创建 Bot').click()
  await expect(form).toHaveCount(0)
  await expect.poll(async()=>(await snapshot()).bots.some(b=>b.name===name)).toBe(true)
  const copy = (await snapshot()).bots.find(b=>b.name===name)
  assert.notEqual(copy!.homePath,(await bot(source))!.homePath)
  assert.deepEqual(copy!.access,{mode:'owner',members:[]})
  assert.deepEqual(copy!.connectors,[])
  const files = await page.evaluate(id=>window.boteam.invoke('botFiles',{id}),copy!.id)
  assert.equal(files.soul,soul)
  assert.equal(files.memory,includesMemory ? memory : '')
  return copy!.id
}

try {
  await seed()
  await launch()
  // Keep Robin open while acting on Cedar. Keyboard opening and focus restoration use the same row.
  await row(other).click()
  await expect(row(other)).toHaveAttribute('aria-current','page')
  const newRobinChat = () => button(region().locator('[data-bot-id="'+other+'"]'),'在 Robin 中新建聊天')
  const chatCount = (await snapshot()).chats.length
  await newRobinChat().dblclick()
  assert.equal((await snapshot()).chats.length,chatCount)
  await page.getByRole('textbox',{name:'新对话消息'}).fill('Unsent Robin note')
  await row(other).click()
  await expect(page.getByRole('textbox',{name:'消息内容',exact:true})).toBeVisible()
  await row(source).focus()
  await row(source).press('Shift+F10')
  await expect(menu().getByRole('menuitem')).toHaveCount(7)
  await expect(menu().getByRole('menuitem',{name:'重命名'})).toBeFocused()
  await page.keyboard.press('End')
  await expect(menu().getByRole('menuitem',{name:'删除 Bot'})).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(row(source)).toBeFocused()
  await row(source).dispatchEvent('contextmenu', {button:2, clientX:10000, clientY:10000})
  const bounded = await menu().evaluate(el=>{
    const b=el.getBoundingClientRect()
    return b.left>=0 && b.top>=0 && b.right<=innerWidth && b.bottom<=innerHeight
  })
  assert.equal(bounded,true)
  await page.keyboard.press('Escape')
  await action(source,'重命名')
  const name = page.getByRole('textbox',{name:'Bot 名称',exact:true})
  await name.fill('Cedar renamed')
  await name.press('Enter')
  await expect(row(source)).toContainText('Cedar renamed')
  await action(source,'暂停 Bot')
  await expect(row(source)).toContainText('已暂停')
  await action(source,'复制路径')
  assert.equal(await app!.evaluate(()=>globalThis.fixtureClipboard),(await bot(source))!.homePath)
  await action(source,'静音通知')
  await expect.poll(async()=>(await bot(source))!.notifications.muted).toBe(true)
  await action(source,'标记为未读')
  await expect(row(source).getByRole('img',{name:'未读'})).toBeVisible()
  assert.equal((await bot(other))!.notifications.muted,false)
  assert.equal((await bot(other))!.paused,false)
  await app!.close()
  app = null
  await launch()
  await expect(row(source)).toContainText('已暂停')
  await expect(row(source).getByRole('img',{name:'未读'})).toBeVisible()
  await row(other).click()
  await newRobinChat().click()
  await expect(page.getByRole('textbox',{name:'新对话消息'})).toHaveValue('Unsent Robin note')
  assert.equal((await snapshot()).chats.filter(chat=>chat.sideBotId===other).length,0)
  await action(source,'标记为已读')
  await expect(row(source).getByRole('img',{name:'未读'})).toHaveCount(0)
  await action(source,'恢复 Bot')
  await expect.poll(async()=>(await bot(source))!.paused).toBe(false)
  await action(source,'取消静音')
  await expect.poll(async()=>(await bot(source))!.notifications.muted).toBe(false)
  await action(source,'Bot 设置…')
  const panel = page.getByRole('complementary',{name:'Cedar renamed 的 Bot 面板'})
  await panel.getByRole('button',{name:/^协作/}).click()
  const privateDelegation = panel.getByRole('switch',{name:'私聊主动委派'})
  await expect(privateDelegation).toBeDisabled()
  await expect(privateDelegation).toHaveAttribute('aria-checked','false')
  await panel.getByRole('textbox',{name:'公开职责'}).fill('只读检查导出结果')
  await button(panel,'保存职责').click()
  await expect.poll(async()=>(await bot(source))!.publicRole).toBe('只读检查导出结果')
  await button(panel,'返回').click()
  await panel.getByRole('button',{name:/^电脑.*本地/}).click()
  const computer = panel.getByRole('article',{name:'Cedar renamed · 电脑'})
  await expect(computer.getByText('Bot 专属目录',{exact:true})).toBeVisible()
  await expect(button(computer,'添加 BoTeam 计算机')).toBeVisible()
  await expect(computer.getByText('共享这台电脑',{exact:true})).toBeVisible()
  await expect(computer.getByRole('heading',{level:3})).toHaveText(['BoTeam 计算机'])
  await button(computer,'返回').click()
  await button(panel,'分享 Bot').click()
  await expect(panel.getByRole('checkbox',{name:/灵魂/})).toBeChecked()
  await expect(panel.getByRole('checkbox',{name:/记忆/})).not.toBeChecked()
  await button(panel,'复制分享链接').click()
  await expect(panel.getByRole('status')).toHaveText('已复制分享链接')
  const link = await app!.evaluate(()=>globalThis.fixtureClipboard)
  assert.match(link,/^boteam:\/\/bot\/import#[A-Za-z0-9_-]+$/)
  await panel.getByRole('checkbox',{name:/记忆/}).check()
  await button(panel,'导出分享文件').click()
  await expect(panel.getByRole('status')).toHaveText('已保存分享文件')
  assert.deepEqual(JSON.parse(await readFile(templateFile,'utf8')).files,{soul,memory})
  // A mentions-only local note exercises the real clickable link without dispatching to any provider.
  await button(region(),'Local notes').click()
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill(link)
  await button(page,'发送消息').click()
  const [preview] = await Promise.all([app!.waitForEvent('window'),
    page.getByRole('link',{name:'导入分享的 Bot',exact:true}).click()])
  preview.on('pageerror',error=>errors.push(error.message))
  await importPreview(preview,'Link copy',false)
  await preview.close()
  await button(region(),'添加 Bot 或群组').click()
  await menu().getByRole('menuitem',{name:'新建群组',exact:true}).click()
  const groupDialog = page.getByRole('dialog',{name:'新建 Bot 群组'})
  for (const name of ['主动委派','群内自动接力'])
    await expect(groupDialog.getByRole('switch',{name,exact:true})).toHaveAttribute('aria-checked','true')
  await button(groupDialog,'取消').click()
  await button(region(),'添加 Bot 或群组').click()
  await menu().getByRole('menuitem',{name:'新建 Bot',exact:true}).click()
  await button(page.getByRole('dialog'),'高级').click()
  await button(page.getByRole('dialog'),'导入分享文件').click()
  const imported = await importPreview(page,'File copy',true)
  await action(imported,'删除 Bot')
  const confirmation = page.getByRole('dialog')
  await button(confirmation,'取消').click()
  await expect(row(imported)).toBeVisible()
  await action(imported,'删除 Bot')
  await button(confirmation,'确认移除').click()
  await expect(row(imported)).toHaveCount(0)
  assert.equal(Boolean((await bot(imported))!.archived),true)
  assert.equal(Boolean((await bot(source))!.archived),false)
  const tasksBefore = (await snapshot()).tasks.length
  await button(region(),'添加 Bot 或群组').click()
  await menu().getByRole('menuitem',{name:'新建 Bot',exact:true}).click()
  const form = page.getByRole('dialog',{name:'创建 Bot'})
  await form.getByRole('combobox',{name:'岗位模板'}).selectOption('reviewer')
  await expect(form.getByRole('textbox',{name:'Bot 名称'})).toHaveValue('独立复核人')
  const rolePreview = form.locator('details').filter({hasText:'SOUL.md'})
  await rolePreview.locator('summary').click()
  await expect(rolePreview.locator('pre')).toContainText('退回条件')
  const reviewedSoul = await rolePreview.locator('pre').innerText()
  assert.match(reviewedSoul,/独立只读复核/)
  const draft = form.getByRole('checkbox',{name:'创建后填入私聊草稿'})
  await expect(draft).not.toBeChecked()
  await draft.check()
  await form.getByRole('combobox',{name:'智能体',exact:true}).selectOption('fixture')
  await button(form,'创建 Bot').click()
  await expect(form).toHaveCount(0)
  await expect(page.getByRole('textbox',{name:'消息内容',exact:true})).toHaveValue(/请只读复核/)
  assert.equal((await snapshot()).tasks.length,tasksBefore)
  const reviewer = (await snapshot()).bots.find(item => item.name === '独立复核人')!
  const installed = await page.evaluate(id => window.boteam.invoke('botFiles',{id}),reviewer.id)
  assert.equal(installed.soul.trim(),reviewedSoul.trim())
  assert.equal(installed.memory,'')
  assert.deepEqual(errors,[])
  console.log('Passed Bot context menu, restart, clipboard path, link preview/import, scoped file export/import, deletion confirmation and a private role draft.')
} finally {
  if (app) await app.close()
  await rm(root,{recursive:true,force:true})
}
