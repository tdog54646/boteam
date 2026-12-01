// Verify the real renderer, preload and workspace together using isolated, offline agents.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron, expect } from '@playwright/test'

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-session-routes-')))
const project = join(root, 'project')
const file = relative => fileURLToPath(new URL(relative, import.meta.url))
let app
try {
  await mkdir(project)
  const main = join(root, 'main.mjs')
  await writeFile(main, `
    import { app, BrowserWindow, ipcMain } from 'electron'
    import { Workspace } from ${JSON.stringify(new URL('../desktop/workspace.mjs', import.meta.url).href)}
    app.whenReady().then(async () => {
    const win = new BrowserWindow({ show:false, width:1300, height:860, webPreferences:{
      preload:${JSON.stringify(file('../desktop/preload.cjs'))}, backgroundThrottling:false
    } })
    const adapter = { permissionModes:['default','ask','full'], options:async()=>({models:[]}),
      inspectNative:async()=> 'signed-in',
      run:async task=>{
        task.emit({type:'identity',key:task.account.identity,value:'Local test CLI'})
        task.emit({type:'session',value:task.chatId+'/'+task.bot.id})
        if (task.prompt.includes('Inspector search sample')) {
          await task.emit({type:'tool',value:'Worker finished',agent:{id:'worker-atlas',name:'Orchid worker',status:'completed'}})
          await task.emit({type:'agentTranscript',agent:{id:'worker-atlas'},entries:[{id:'reply',role:'assistant',text:'Worker transcript check'}]})
        }
        task.emit({type:'text',value:'Reply from '+task.bot.name})
      } }
    const ws = new Workspace({root:app.getPath('userData'),adapters:{codex:adapter,claude:adapter},
      locate:async provider=>({ bin:['codex','claude'].includes(provider) ? '/fixture/'+provider : null, source:app.getPath('userData') }),
      notify:()=>{ if (!win.isDestroyed()) win.webContents.send('workspace:changed') }})
    await ws.handle('setAgentSettings',{defaultAgent:'codex'})
    await ws.handle('createProject',{name:'Route project',folders:[${JSON.stringify(project)}]})
    ipcMain.handle('workspace:invoke',(_event,method,payload)=>['claimBotImport','setViewedChat'].includes(method) ? null : ws.handle(method,payload || {}))
    await win.loadFile(${JSON.stringify(file('../dist/index.html'))})
    app.on('before-quit',()=>{void ws.close()})
    }).catch(error=>{ console.error(error); app.exit(1) })
  `)
  app = await electron.launch({timeout:15000,args:[main,'--user-data-dir='+join(root,'profile')]})
  const page = await app.firstWindow({timeout:15000})
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(8000)
  const snap = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  const click = name => page.getByRole('button',{name,exact:true}).click()
  const input = page.getByRole('textbox',{name:'新对话消息',exact:true})
  await expect(input).toBeVisible()
  await expect(page.getByRole('button',{name:'新建群聊',exact:true})).toHaveCount(0)
  await page.locator('.sidebar-project-row').hover()
  await click('在 Route project 中新建聊天')
  await expect(page.getByRole('heading',{name:/Route project/})).toBeVisible()
  await input.fill('Keep the same draft')
  await click('选择会话智能体')
  await page.getByRole('menuitemradio',{name:'Claude Code',exact:true}).click()
  await expect(page.getByRole('button',{name:'选择会话智能体'})).toContainText('Claude Code')
  await expect(input).toHaveValue('Keep the same draft')
  await click('发送消息')
  await expect(page.getByText('Reply from Claude Code',{exact:true})).toBeVisible()
  const ordinary = await snap()
  assert.equal(ordinary.bots.length,0)
  assert.equal(ordinary.chats.length,1)
  assert.equal(ordinary.chats[0].kind,'agent')
  assert.equal(ordinary.chats[0].provider,'claude')
  assert.deepEqual(ordinary.chats[0].members,[])
  assert.equal(ordinary.chats[0].projectId,ordinary.projects[0].id)
  await page.reload()
  await expect(page.getByText('Reply from Claude Code',{exact:true})).toBeVisible()

  for (const [name,provider] of [['Atlas','codex'],['Robin','claude']]) {
    await click('添加 Bot 或群组')
    await page.getByRole('menuitem',{name:'新建 Bot',exact:true}).click()
    const form = page.getByRole('dialog')
    await form.getByRole('textbox',{name:'Bot 名称'}).fill(name)
    await form.getByRole('combobox',{name:'智能体',exact:true}).selectOption('system:'+provider)
    await form.getByRole('button',{name:'创建 Bot',exact:true}).click()
    await expect(form).toHaveCount(0)
  }
  const bots = page.getByRole('region',{name:'Bots',exact:true})
  await bots.getByRole('button',{name:'Atlas',exact:true}).click()
  const home = (await snap()).bots.find(bot => bot.name==='Atlas').homeChatId
  assert.ok(home)
  await bots.getByRole('button',{name:'Atlas',exact:true}).click()
  assert.equal((await snap()).bots.find(bot => bot.name==='Atlas').homeChatId,home)
  const botPanel = page.getByRole('complementary',{name:'Atlas 的 Bot 面板'})
  await expect(botPanel.getByRole('tab',{name:'主页',exact:true})).toHaveAttribute('aria-selected','true')
  const context = () => bots.getByRole('button',{name:'Atlas',exact:true}).click({button:'right'})
  await context()
  const menu = page.getByRole('menu')
  for (const label of [/重命名/,/Bot 设置/,/暂停/i,/复制路径/,/标记为未读/,/静音通知/,/删除/i]) {
    await expect(menu.getByRole('menuitem',{name:label})).toBeVisible()
  }
  await menu.getByRole('menuitem',{name:/Bot 设置/}).click()
  await expect(page.locator('main .window-title')).toHaveText('Atlas')
  await expect(botPanel.locator('.bot-settings')).toBeVisible()
  await botPanel.getByRole('button',{name:'灵魂',exact:true}).click()
  const soul = page.getByRole('textbox',{name:'SOUL.md'})
  await soul.fill('Remember this role.')
  await click('保存')
  await expect.poll(async()=>page.evaluate(async()=> {
    const state = await window.boteam.invoke('snapshot')
    return (await window.boteam.invoke('botFiles',{id:state.bots.find(b=>b.name==='Atlas').id})).soul
  })).toBe('Remember this role.')
  await botPanel.getByRole('button',{name:'返回',exact:true}).click()
  await botPanel.getByRole('combobox',{name:'多久算长期无活动'}).selectOption('14')
  await expect.poll(async()=>(await snap()).bots.find(b=>b.name==='Atlas').itemsStale).toBe(14)
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'设置',exact:true}).click()
  await page.locator('.context-sidebar').getByRole('button',{name:'Atlas',exact:true}).click()
  const full = page.locator('main .bot-settings')
  await expect(full.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('14')
  await full.getByRole('combobox',{name:'多久算长期无活动'}).selectOption('7')
  await expect.poll(async()=>(await snap()).bots.find(b=>b.name==='Atlas').itemsStale).toBe(7)
  await page.reload()
  await expect(full.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('7')
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'首页',exact:true}).click()
  await bots.getByRole('button',{name:'Atlas',exact:true}).click()
  await bots.getByRole('button',{name:'设置',exact:true}).click()
  await expect(botPanel.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('7')
  for (const title of ['连接器','聊天','文件','主页']) {
    await botPanel.getByRole('tab',{name:title,exact:true}).click()
    await expect(botPanel.getByRole('tab',{name:title,exact:true})).toHaveAttribute('aria-selected','true')
    await expect(botPanel.getByRole('tabpanel')).not.toBeEmpty()
  }
  const tab = title => botPanel.getByRole('tab',{name:title,exact:true}).click()
  await tab('文件')
  await botPanel.getByRole('button',{name:'在此目录新建页面'}).click()
  await botPanel.getByRole('textbox',{name:'页面名称'}).fill('Inspector notes')
  await botPanel.getByRole('textbox',{name:'页面内容'}).fill('A private workspace note.')
  await tab('主页')
  await tab('文件')
  await expect(botPanel.getByRole('textbox',{name:'页面内容'})).toHaveValue('A private workspace note.')
  await botPanel.getByRole('button',{name:'保存',exact:true}).click()
  await expect(botPanel.getByText('A private workspace note.',{exact:true})).toBeVisible()
  await botPanel.getByRole('button',{name:'返回文件'}).click()
  await expect(botPanel.getByRole('button',{name:'Inspector notes.md',exact:true})).toBeVisible()
  await tab('连接器')
  await botPanel.getByRole('button',{name:/Telegram/}).click()
  await expect(page.getByRole('dialog').getByText('连接到 Atlas',{exact:true})).toBeVisible()
  await page.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill('Inspector search sample')
  await click('发送消息')
  await expect(page.getByText('Reply from Atlas',{exact:true}).first()).toBeVisible()
  await tab('聊天')
  const search = botPanel.getByRole('searchbox')
  await search.fill('Inspector search')
  await expect(botPanel.getByRole('button',{name:/主聊天/})).toBeVisible()
  await search.fill('Orchid')
  await botPanel.getByRole('button',{name:/Orchid worker/}).click()
  await expect(page.locator('.subagent-message-log').getByText('Worker transcript check',{exact:true})).toBeVisible()
  await page.getByRole('button',{name:'返回 Bot 主页'}).click()
  await botPanel.getByRole('button',{name:'打开工作区工具'}).click()
  const workspace = page.getByRole('complementary',{name:'右侧工作区'})
  await expect(workspace).toBeVisible()
  await workspace.getByRole('button',{name:'返回 Bot 主页'}).click()
  await botPanel.getByRole('button',{name:'关闭 Bot 面板'}).click()
  await expect(botPanel).toHaveCount(0)

  await click('添加 Bot 或群组')
  await page.getByRole('menuitem',{name:'新建群组',exact:true}).click()
  const groupForm = page.getByRole('dialog')
  await groupForm.getByRole('textbox',{name:'群聊名称'}).fill('Editorial')
  await groupForm.getByText('Atlas',{exact:true}).click()
  await groupForm.getByText('Robin',{exact:true}).click()
  await groupForm.getByRole('button',{name:'创建群聊',exact:true}).click()
  await expect(bots.getByRole('button',{name:'Editorial',exact:true})).toBeVisible()
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill('Default respondent')
  await click('发送消息')
  await expect(page.getByText('Reply from Atlas',{exact:true})).toBeVisible()
  const after = await snap()
  assert.equal(after.bots.length,2)
  assert.equal(after.tasks.filter(task=>task.chatId===after.chats.find(c=>c.name==='Editorial').id).length,1)
  assert.deepEqual(errors,[])
  console.log('Passed ordinary project sessions, Bot context menu, two-way settings edits, all four Bot tabs, workspace navigation, and Bot-only group delivery.')
} finally {
  if (app) await app.close()
  await rm(root,{recursive:true,force:true})
}
