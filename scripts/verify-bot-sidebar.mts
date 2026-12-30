// Exercise the packaged renderer with a disposable Bot workspace and no provider calls.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { expect, type ElectronApplication, type Locator } from '@playwright/test'
import { Workspace } from '../desktop/workspace.mts'
import { agentCatalog } from '../shared/agent-catalog.mts'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-bot-sidebar-')))
const profile = join(root,'profile'), home = join(root,'home'), bin = join(home,'.local','bin')
const ownerName = '研发助手'
const recent = ['核对发布清单','整理接口变更','更新测试记录','梳理迭代需求'] as const
const reply = '已核对发布清单，安装包与更新说明都已就绪。还需要在测试机上确认升级后能保留本地聊天记录。'
const groupName = '产品协作组'
const groupTask = '复核本周交付计划'
const unreadGroupTask = '确认发布窗口'
const delegated = ['确认接口验收条件','检查离线打开流程'] as const
const hidden = ['补全版本说明','核对历史兼容性','归档群内审查记录'] as const
let app!: ElectronApplication

async function seed() {
  await mkdir(bin,{recursive:true})
  await writeFile(join(bin,'opencode'),'#!/bin/sh\nexit 0\n',{mode:0o700})
  const ws = new Workspace({root:profile,adapters:{}})
  try {
    for (const agent of agentCatalog) if (agent.id !== 'opencode')
      await ws.handle('setAgentSettings',{provider:agent.id,enabled:false})
    await ws.handle('setAgentSettings',{defaultAgent:'opencode'})
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)','fixture','opencode','local-fixture',
      JSON.stringify({status:'ready',source:home,managed:false,bin:join(bin,'opencode')}))
    const owner = await ws.handle('createBot',{name:ownerName,accountId:'fixture'})
    const sender = await ws.handle('createBot',{name:'设计助手',accountId:'fixture'})
    const from = await ws.handle('botHome',{id:sender})
    const group = await ws.handle('botCreateGroup',{name:groupName,members:[owner,sender],replyMode:{kind:'mentions'}})
    const date = (order: number) => new Date(Date.now() - order*60_000).toISOString()
    function completedTask(id: string,chat: string,bot: string,text: string,order: number) {
      ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
        id+'-prompt',chat,'user','我',text,date(order),JSON.stringify([bot]))
      ws.db.run('INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,?,?,?,?,?,?)',
        id,chat,bot,'fixture',id+'-prompt','done','opencode',date(order))
      return id
    }
    async function side(title: string,order: number,{unread=false,assignment=false}={}) {
      const id = await ws.handle('botSideChat',{id:owner})
      ws.db.run('UPDATE chats SET name=?,updatedAt=? WHERE id=?',title,date(order),id)
      if (title === recent[0]) {
        const task = completedTask('check-release',id,owner,'请检查发布前还有哪些工作。',order)
        ws.db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)',
          'release-reply',id,owner,'bot',ownerName,reply,date(order),'[]',task)
      }
      if (unread) await ws.handle('setChatUnread',{chatId:id,unread:true})
      if (assignment) {
        const parent = completedTask('parent-'+order,from,sender,title,order)
        const child = completedTask('child-'+order,id,owner,title,order)
        ws.db.run(`INSERT INTO bot_delegations(id,parentTaskId,callId,sourceChatId,threadId,cwd,canonicalCwd,directoryIdentity,stopped)
          VALUES(?,?,?,?,?,?,?,?,1)`,'work-'+order,parent,'call-'+order,from,'thread',root,root,'fixture')
        ws.db.run('INSERT INTO bot_delegation_children(delegationId,childTaskId,position) VALUES(?,?,0)','work-'+order,child)
      }
    }
    for (const [idx,title] of recent.entries()) await side(title,idx+2)
    // A recent and an old unread assignment both stay visible outside the five ordinary rows.
    await side(delegated[0],1,{unread:true,assignment:true})
    await side(delegated[1],10,{unread:true,assignment:true})
    await side(hidden[0],8,{unread:true})
    await side(hidden[1],9,{assignment:true})
    for (const [order,title] of [[6,groupTask],[11,unreadGroupTask],[12,hidden[2]]] as const) {
      const parent = completedTask('group-parent-'+order,group,sender,title,order)
      const child = completedTask('group-child-'+order,group,owner,title,order)
      ws.db.run(`INSERT INTO group_reviews(id,chatId,parentTaskId,callId,reviewTaskId,writerThreadId,cwd,canonicalCwd,directoryIdentity,stopped)
        VALUES(?,?,?,?,?,?,?,?,?,1)`,'review-'+order,group,parent,'call-'+order,child,'thread',root,root,'fixture')
      ws.db.run('INSERT INTO group_review_children(delegationId,taskId,position,unread) VALUES(?,?,0,?)','review-'+order,child,Number(title===unreadGroupTask))
    }
    ws.db.run('INSERT INTO chat_organization(chatId,unread) VALUES(?,1) ON CONFLICT(chatId) DO UPDATE SET unread=1',group)
    await ws.handle('finishOnboarding')
    return owner
  } finally { await ws.close() }
}

try {
  const id = await seed()
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await launchCredentialFixture(profile,{
    ...(executable && {executablePath:resolve(executable)}),
    env:{HOME:home,USERPROFILE:home,PATH:[bin,'/usr/bin','/bin'].join(delimiter),
      ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))},
  })
  const page = await app.firstWindow()
  // Keep the physical cursor from interrupting the fixture's hover timers.
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    win.webContents.setBackgroundThrottling(false)
    win.hide()
  })
  const errors: string[] = []
  page.on('pageerror',error=>errors.push(error.message))
  const sidebar = page.getByRole('complementary',{name:'侧栏',exact:true})
  const bot = sidebar.locator('[data-bot-id="'+id+'"]')
  const header = bot.locator('.sidebar-bot-heading')
  const body = header.locator('button.rail-row')
  const homeChat = bot.getByRole('button',{name:'主聊天',exact:true})
  const pencil = header.getByRole('button',{name:'在 '+ownerName+' 中新建聊天',exact:true})
  const more = bot.getByRole('button',{name:'更多',exact:true})
  const less = bot.getByRole('button',{name:'收起',exact:true})
  const view = () => page.evaluate(()=>window.boteam.invoke('snapshot'))
  const countChats = async () => (await view()).chats.length
  async function compact() {
    await expect(homeChat).toBeVisible()
    for (const title of [...recent,groupTask,unreadGroupTask,...delegated]) await expect(bot.getByText(title,{exact:true})).toBeVisible()
    for (const title of hidden) await expect(bot.getByText(title,{exact:true})).toHaveCount(0)
    for (const label of ['新建 Bot 聊天','设置']) await expect(bot.getByRole('button',{name:label,exact:true})).toHaveCount(0)
    await expect(more).toHaveAttribute('aria-expanded','false')
  }
  const transparent = 'rgba(0, 0, 0, 0)'
  const idle = sidebar.locator('[data-bot-id]').filter({hasText:'设计助手'}).locator('.sidebar-bot-heading')
  const background = (locator: Locator) => locator.evaluate(el=>getComputedStyle(el).backgroundColor)
  const preview = page.locator('.chat-preview-card[role="tooltip"]')
  const bots = sidebar.getByRole('region',{name:'Bots',exact:true})
  const pinned = sidebar.getByRole('region',{name:'置顶',exact:true})
  const row = (section: Locator,title: string) => section.locator('[data-chat-id]').filter({hasText:title})
  await body.click()
  await compact()
  await expect(pencil).toBeVisible()
  const rowBox = await body.boundingBox(), pencilBox = await pencil.boundingBox()
  assert.ok(pencilBox!.x+pencilBox!.width/2 > rowBox!.x+rowBox!.width && Math.abs(
    pencilBox!.y+pencilBox!.height/2-rowBox!.y-rowBox!.height/2)<4,'The pencil occupies the right edge of the Bot heading')
  await homeChat.hover()
  await expect(preview.locator('p')).toHaveText('暂无消息')
  await page.mouse.move(0,0)
  await expect(preview).toHaveCount(0)
  for (const colorScheme of ['dark','light'] as const) {
    await page.emulateMedia({colorScheme})
    await expect(page.locator('html')).toHaveAttribute('data-appearance',colorScheme)
    for (const heading of [header,idle]) {
      const name = heading.locator('button.rail-row'), action = heading.locator('.sidebar-bot-new-chat')
      await name.hover()
      if (heading === header) {
        await expect(preview.locator('header strong')).toHaveText(ownerName)
        await expect(preview.locator('p')).toHaveText(reply)
      }
      await expect(action).toHaveCSS('opacity','1')
      const fill = await background(heading)
      assert.notEqual(fill,transparent,'Hover or selection paints the entire Bot heading')
      await action.hover()
      assert.equal(await background(heading),fill)
      assert.equal(await background(name),transparent)
      assert.equal(await background(action),transparent)
    }
    await row(bot,recent[0]).hover()
    await expect(preview.locator('header strong')).toHaveText(recent[0])
    await expect(preview.locator('p')).toHaveText(reply)
    await expect(preview.locator('time')).toHaveText(/\S/)
    await expect(preview.locator('footer')).toContainText('本地')
    if (colorScheme==='light' && process.env.BOTEAM_CHAT_PREVIEW_SCREENSHOT)
      await page.screenshot({path:resolve(process.env.BOTEAM_CHAT_PREVIEW_SCREENSHOT),animations:'disabled'})
    await page.mouse.move(0,0)
    await expect(preview).toHaveCount(0)
  }
  await sidebar.getByRole('button',{name:'整理侧边栏'}).click()
  await page.getByRole('menuitemcheckbox',{name:'未读',exact:true}).click()
  for (const title of [recent[0],groupName]) {
    const original = row(bots,title), top = row(pinned,title)
    await original.hover()
    await expect(preview.locator('header strong')).toHaveText(title)
    await original.locator('.chat-pin[aria-pressed="false"]').click()
    await expect(original).toHaveCount(0)
    await top.hover()
    await top.locator('.chat-pin[aria-pressed="true"]').click()
    await expect(top).toHaveCount(0)
    await expect(original).toBeVisible()
  }
  await sidebar.getByRole('button',{name:'整理侧边栏'}).click()
  await page.getByRole('menuitemcheckbox',{name:'全部',exact:true}).click()
  if (process.env.BOTEAM_SIDEBAR_SCREENSHOT) {
    await page.mouse.move(0,0)
    await bots.screenshot({
      path:resolve(process.env.BOTEAM_SIDEBAR_SCREENSHOT),animations:'disabled',
    })
  }
  await more.press('Enter')
  await expect(less).toHaveAttribute('aria-expanded','true')
  for (const title of hidden) await expect(bot.getByText(title,{exact:true})).toBeVisible()
  await less.click()
  await compact()
  await more.click()
  await body.press('Space')
  await expect(homeChat).toHaveCount(0)
  await body.press('Enter')
  await compact()
  const assigned = bot.getByRole('button').filter({hasText:unreadGroupTask})
  await expect(assigned.getByRole('img',{name:'未读'})).toBeVisible()
  await assigned.click()
  await expect(page.locator('#delegation-assignment-group-child-11')).toBeFocused()
  await expect.poll(async ()=>(await view()).groupReviews.find(work=>work.reviewTaskId==='group-child-11')!.unread).toBeFalsy()
  await body.click()
  await expect(bot.getByText(unreadGroupTask,{exact:true})).toHaveCount(0)
  await body.click()
  const before = await countChats()
  await pencil.click()
  await expect(page.getByRole('textbox',{name:'新对话消息',exact:true})).toBeVisible()
  assert.equal(await countChats(),before,'The pencil opens a draft without creating a stored chat')
  assert.deepEqual(errors,[])
  console.log('Passed Bot sidebar previews, pinning, folding, five recent private/group entries, exempt unread assignments, More, and the header pencil.')
} finally {
  try { await app?.close() } finally { await rm(root,{recursive:true,force:true}) }
}
