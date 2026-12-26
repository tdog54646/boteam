// Offline desktop acceptance. Each native picker is scoped to an isolated fixture.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { parsePlugin } from '../desktop/plugins/manifest.mts'
import { pluginEnvironment, seedPluginProfile } from './plugin-fixture.mts'
import { seedLegacy, legacyTemplates } from '../tests/fixtures/plugins/legacy.mts'

const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-plugins-')))
const profile = join(root,'profile'), home = join(root,'home')
const file = join(root,'recap.boteam-plugin.json')
const images = process.env.BOTEAM_PLUGIN_SCREENSHOTS
const errors:string[] = []
let app:ElectronApplication | undefined
let page:Page
async function launch(safeMode=false) {
  app=await launchCredentialFixture(profile,{args:safeMode ? ['.','--disable-workbench-plugins'] : ['.'],env:pluginEnvironment(home)})
  assert.equal(await realpath(await app.evaluate(({app})=>app.getPath('userData'))),profile)
  await app.evaluate(({dialog,BrowserWindow,clipboard},file)=>{
    BrowserWindow.getAllWindows()[0]?.setContentSize(1230,832)
    // Validate a copy without touching the user's clipboard.
    Object.assign(clipboard,{writeText(text:string) {
      if (!text.startsWith('项目名称') || !text.includes('验收条件')) throw Error('Unexpected template')
    }})
    Object.assign(dialog,{
      async showSaveDialog(_:unknown,opts:Electron.SaveDialogOptions) {
        if (!opts.defaultPath?.endsWith('.boteam-plugin.json')) throw Error('Unexpected export')
        return {canceled:false,filePath:file}
      },
      async showOpenDialog(_:unknown,opts:Electron.OpenDialogOptions) {
        if (!opts.filters?.some(f=>f.extensions.includes('json'))) throw Error('Unexpected import')
        return {canceled:false,filePaths:[file]}
      },
      async showMessageBox(_:unknown,opts:Electron.MessageBoxOptions) {
        if (!/^(启用插件|卸载插件)/.test(opts.message) || opts.cancelId!==0 || opts.defaultId!==0) throw Error('Unexpected confirmation')
        return {response:1}
      },
    })
  },file)
  page=await app.firstWindow()
  page.setDefaultTimeout(8000)
  page.on('pageerror',e=>errors.push(e.message))
}
const button=(name:string)=>page.getByRole('button',{name,exact:true})
const dialog=()=>page.getByRole('dialog')
const cards=()=>page.locator('.plugin-listing')
const close=()=>dialog().getByRole('button',{name:'关闭',exact:true}).click()
async function capture(name:string) {
  if (!images) return
  await page.mouse.move(1,1)
  await page.evaluate(()=>document.fonts.ready.then(()=>undefined))
  await page.screenshot({path:join(images,name+'.png'),animations:'disabled',scale:'css'})
}
async function checkPluginIcon(name:string,selected:boolean) {
  const fills=await button(name).evaluate(el=>{
    const color=getComputedStyle(el).color
    const shapes=Array.from(el.querySelectorAll<SVGGeometryElement>('svg path,svg rect'))
    // Sample the four tile centers and the two seams in the 24 × 24 viewBox.
    const filled=(x:number,y:number)=>shapes.some(shape=>
      getComputedStyle(shape).fill===color && shape.isPointInFill(new DOMPoint(x,y)))
    return {tiles:[filled(6,10),filled(6,18),filled(14,18),filled(18,6)],seams:[filled(6,14),filled(10,18)]}
  })
  assert.deepEqual(fills,{tiles:Array(4).fill(selected),seams:[false,false]})
}
async function check() {
  await seedPluginProfile(profile,home,async ws=>seedLegacy(ws,legacyTemplates))
  await launch()
  await expect(page.locator('.workspace-navigation .workspace-destination').nth(1)).toHaveAttribute('aria-label','插件')
  await button('插件').hover()
  await checkPluginIcon('插件',false)
  await page.locator('.workspace-navigation .workspace-destination').first().focus()
  await page.keyboard.press('ControlOrMeta+Alt+x')
  await expect(cards()).toHaveCount(2)
  await expect(page.getByRole('heading',{name:'应用插件'})).toBeVisible()
  await expect(page.getByRole('button',{name:/^目录\s*2$/})).toHaveAttribute('aria-pressed','true')
  await expect(button('需求简报模板')).toHaveCount(0)
  await expect(button('插件')).toHaveAttribute('aria-current','page')
  await page.mouse.move(1,1)
  await checkPluginIcon('插件',true)
  const first=cards().filter({has:button('会话复盘助手')}).first()
  const rects=await cards().evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().toJSON()))
  assert.equal(rects[0].top,rects[1].top)
  assert.ok(rects[1].left>rects[0].right)
  await page.getByRole('heading',{name:'插件',exact:true}).click()
  await capture('plugins')
  assert.equal(await page.evaluate(async()=>(await window.boteam.invoke('snapshot')).bots.length),0)
  await expect(page.getByRole('group',{name:'分类'})).toHaveCount(0)
  await page.getByRole('button',{name:/^已安装\s*2$/}).click()
  await button('效率').click()
  await expect(cards()).toHaveCount(1)
  await expect(first).toBeVisible()
  await button('效率').click()
  await expect(cards()).toHaveCount(2)
  await button('效率').click()
  await page.getByRole('button',{name:/^目录\s*2$/}).click()
  await expect(page.getByRole('group',{name:'分类'})).toHaveCount(0)
  await expect(cards()).toHaveCount(2)
  await page.getByRole('button',{name:/^已安装\s*2$/}).click()
  await expect(cards()).toHaveCount(2)
  await expect(first).toContainText('已下架')
  await button('需求简报模板').click()
  await button('设置权限并启用').click()
  await button('启用插件').click()
  await button('查看并复制模板').click()
  await dialog().getByRole('button',{name:'复制模板'}).first().click()
  await expect(dialog()).toContainText('已复制模板')
  await button('卸载').click()
  await expect(dialog()).toHaveCount(0)
  const id=await page.evaluate(()=>window.boteam.invoke('createBot',{name:'Cedar',accountId:'fixture'}))
  const search=page.getByRole('searchbox',{name:'搜索插件'})
  await search.fill('recap')
  await expect(cards()).toHaveCount(1)
  await search.fill('')
  await first.getByRole('button',{name:'管理'}).click()
  await expect(dialog()).toContainText('会话复盘助手')
  await capture('review')
  await button('下载插件').click()
  await expect.poll(async()=>readFile(file,'utf8').catch(()=>'')).toContain('session-review')
  await expect(dialog()).toContainText('未启用')
  await button('设置权限并启用').click()
  await expect(dialog()).toContainText('Cedar')
  await button('创建主聊天').click()
  await dialog().getByRole('checkbox',{name:/事项数量/}).check()
  await capture('permissions')
  await button('启用插件').click()
  await expect(dialog()).toContainText('已启用')
  await close()
  await page.getByRole('button',{name:/^已安装\s*1$/}).click()
  await expect(cards()).toHaveCount(1)
  await button('添加插件').click()
  await page.getByRole('menuitem',{name:'仅校验清单'}).click()
  await expect(dialog()).toContainText('清单校验通过')
  await expect(button('安装并保持停用')).toHaveCount(0)
  await button('完成').click()
  await expect(cards()).toHaveCount(1)
  await button('添加插件').click()
  await page.getByRole('menuitem',{name:'从本地文件安装'}).click()
  await expect(dialog()).toContainText('未验证')
  await button('安装并保持停用').click()
  await expect(dialog()).toContainText('未启用')
  await close()
  await expect(cards()).toHaveCount(2)
  await cards().filter({hasText:'本地文件'}).getByRole('button',{name:'管理'}).click()
  const {manifest}=parsePlugin(await readFile(file))
  await writeFile(file,JSON.stringify({...manifest,version:'1.1.0',
    capabilities:manifest.capabilities.map(c=>({...c,required:true}))}))
  await button('版本').click()
  await button('从文件更新').click()
  await expect(dialog()).toContainText('可选 → 必需')
  await button('暂存更新').click()
  await expect(dialog()).toContainText('更新待审')
  await button('审核并切换').click()
  await button('切换版本并启用').click()
  await expect(dialog().locator('.modal-header')).toContainText('1.1.0 · 已启用')
  await button('版本').click()
  await button('审核并回退').click()
  await expect(dialog()).toContainText('必需 → 可选')
  await button('切换版本并启用').click()
  await expect(dialog().locator('.modal-header')).toContainText('1.0.0 · 已启用')
  await button('活动').click()
  await expect(dialog()).toContainText('回退')
  await button('卸载').click()
  await expect(cards()).toHaveCount(1)
  await first.getByRole('button',{name:'管理'}).click()
  await button('权限与 Bot').click()
  await button('前往会话').click()
  const input=page.locator('.composer-wrap textarea').first()
  await input.fill('我的草稿')
  await checkPluginIcon('插件',false)
  await input.press('End')
  await button('添加文件或内容').click()
  await page.getByRole('menuitem',{name:/工作台插件/}).click()
  await button('会话事项').click()
  await expect(dialog()).toContainText('进行中')
  await button('查看事项').click()
  await expect(page.locator('.bot-workbench')).toContainText('事项')
  await button('添加文件或内容').click()
  await page.getByRole('menuitem',{name:/工作台插件/}).click()
  await button('会话事项').click()
  await button('复盘本次会话').first().click()
  await capture('insert')
  await button('插入草稿').click()
  await expect(input).toHaveValue(/^我的草稿[\s\S]*请复盘本次会话/)
  await button('撤销插入').click()
  await expect(input).toHaveValue('我的草稿')
  assert.equal(await page.evaluate(async()=>(await window.boteam.invoke('snapshot')).tasks.length),0)
  // Do not change a selection if another interaction moved it during preview.
  const preview=async()=>{
    await button('添加文件或内容').click()
    await page.getByRole('menuitem',{name:/工作台插件/}).click()
    await button('生成交接摘要').click()
    await expect(button('插入草稿')).toBeVisible()
  }
  await preview()
  await input.evaluate(node=>{if (node instanceof HTMLTextAreaElement) node.setSelectionRange(0,2)})
  await button('插入草稿').click()
  await expect(dialog()).toContainText('草稿或选区已变化')
  await expect(input).toHaveValue('我的草稿')
  await close()
  await preview()
  const opened=app!.waitForEvent('window')
  await page.evaluate(async id=>{
    const state=await window.boteam.invoke('snapshot')
    const chatId=state.bots.find(bot=>bot.id===id)?.homeChatId
    if (!chatId) throw Error('Missing home chat')
    await window.boteam.invoke('openChatWindow',{chatId})
  },id)
  const other=await opened
  other.on('pageerror',e=>errors.push(e.message))
  other.setDefaultTimeout(8000)
  await other.getByRole('button',{name:'插件',exact:true}).click()
  await other.getByRole('button',{name:/^已安装\s*1$/}).click()
  await other.locator('.plugin-listing').filter({hasText:'会话复盘助手'}).first().getByRole('button',{name:'管理'}).click()
  await other.getByRole('button',{name:'停用插件',exact:true}).click()
  await expect(other.getByRole('dialog')).toContainText('未启用')
  await expect(dialog()).toHaveCount(0)
  await expect(input).toHaveValue('我的草稿')
  await other.close()
  await button('添加文件或内容').click()
  await expect(page.getByRole('menuitem',{name:/工作台插件/})).toHaveCount(0)
  await page.keyboard.press('Escape')
  await app!.close()
  await launch(true)
  await button('插件').click()
  await page.getByRole('button',{name:/^已安装\s*1$/}).click()
  await cards().filter({has:button('会话复盘助手')}).first().getByRole('button',{name:'管理'}).click()
  await expect(dialog()).toContainText('安全模式')
  await expect(button('设置权限并启用')).toBeDisabled()
  await button('下载插件').click()
  await expect(dialog()).toContainText('插件文件已保存')
  assert.equal(parsePlugin(await readFile(file)).manifest.version,'1.0.0')
  await app!.close()
  await launch()
  await button('插件').click()
  await page.getByRole('button',{name:/^已安装\s*1$/}).click()
  await expect(cards().filter({has:button('会话复盘助手')}).first()).toContainText('未启用')
  await page.evaluate(()=>{
    localStorage.setItem('boteam.user-preferences.v1',JSON.stringify({language:'en',theme:'dark',fontSize:'large'}))
  })
  await app!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(850,770))
  await page.reload()
  await button('Plugins').click()
  await expect(cards()).toHaveCount(2)
  await expect(page.getByRole('button',{name:/^Installed\s*1$/})).toBeVisible()
  await checkPluginIcon('Plugins',true)
  await capture('plugins-dark')
  assert.ok(await cards().evaluateAll(ns=>ns.every(n=>n.scrollWidth<=n.clientWidth && n.getBoundingClientRect().right<=window.innerWidth)))
  assert.deepEqual(errors,[])
  console.log('Verified offline plugin discovery, installation, grants, local import, version rollback, draft insertion, undo, cross-window revocation and restart.')
}
try {await check()}
catch (error) { if (page!) await capture('failure').catch(()=>{}); console.error(errors); throw error }
finally {await app?.close(); await rm(root,{recursive:true,force:true})}
