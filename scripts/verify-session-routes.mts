// Verify the real renderer, preload and workspace together using isolated, offline agents.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, type ElectronApplication, type Locator } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

type Bot = import('../shared/renderer-models.mts').WorkspaceSnapshot['bots'][number]
type MentionOptions = { excluded?: Bot; group?: boolean }
interface FixtureInvoke {
  (method: 'fixtureSubmittedMentions', payload: {text: string}): Promise<string[]>
  (method: 'fixtureChannelReceive', payload: {id: string; room: string; group: boolean; name: string; roomName: string; text: string}): Promise<string[]>
  (method: 'fixtureCompleteParent' | 'fixtureStartReport' | 'fixtureFinishHandoff'): Promise<null>
}

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-session-routes-')))
const project = join(root, 'project')
const file = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))
let app!: ElectronApplication
try {
  await mkdir(project)
  const main = join(root, 'main.mjs')
  await writeFile(main, `
    import { app, BrowserWindow, ipcMain } from 'electron'
    import { readFile } from 'node:fs/promises'
    import { Workspace } from ${JSON.stringify(new URL('../dist/desktop/workspace.mjs', import.meta.url).href)}
    app.whenReady().then(async () => {
    const win = new BrowserWindow({ show:false, width:1300, height:860, webPreferences:{
      preload:${JSON.stringify(file('../dist/desktop/preload.cjs'))}, backgroundThrottling:false
    } })
    const parentDispatched = Promise.withResolvers(), startReport = Promise.withResolvers(), finishReport = Promise.withResolvers()
    const handoffBrief = '\\n' + Array.from({length:9},(_,i)=>'第 '+(i+1)+' 项：确认负责人和交付条件。').join('\\n')
    const handoffReport = '\\n' + Array.from({length:9},(_,i)=>'第 '+(i+1)+' 项已核验。').join('\\n')
    const adapter = { permissionModes:['default','ask','full','read-only'], options:async()=>({models:[]}),
      inspectNative:async()=> 'signed-in',
      followupSuggestion:async ({account,bot}) => '请列出下一步（'+bot.name+' / '+account.provider+'）',
      run:async task=>{
        task.emit({type:'identity',key:task.account.identity,value:'Local test CLI'})
        task.emit({type:'session',value:task.chatId+'/'+task.bot.id})
        if (task.prompt.includes('Inbox parallel test')) {
          if (task.bot.name==='Atlas') await new Promise(resolve=>task.signal.addEventListener('abort',()=>resolve(),{once:true}))
          else {
            const answer = await task.ask([{id:'confirm',question:'确认方案 · '+task.bot.name,options:[{label:'继续'}]}])
            if (answer && task.bot.name==='Robin') {
              const ok=await task.approve({title:'确认读取样本',detail:'only-in-the-chat'})
              task.emit({type:'text',value:ok ? 'yes' : '已取消读取'})
            }
          }
          return
        }
        const dispatch = task.prompt.match(/Menu acceptance (task|handoff|review|question)(?:$|\\n)/)
        if (dispatch && task.reviewDelegation?.crossChat) {
          const mode = dispatch[1]
          const tool = task.reviewDelegation
          const selected = mode === 'task' ? tool.members : [tool.members.find(member => member.name==='Robin')]
          const items = selected.map(member => ({botId:member.id,mode,task:'Check sample '+mode+' for '+member.name+(mode==='handoff' ? ' — '+'很长的派工标题'.repeat(18)+handoffBrief : '')}))
          if (items.length>1) await tool.requestBatch(items,'menu-batch')
          else await tool.request(items[0],'menu-single')
          if (mode==='handoff') {
            task.emit({type:'tool',kind:'tool',value:'Assigned to Robin'})
            await parentDispatched.promise
          }
          task.emit({type:'text',value:'Dispatched '+mode})
          return
        }
        const results = [...task.prompt.matchAll(/Receipt (task|handoff|review|question) from ([A-Za-z]+)/g)]
        if (task.prompt.includes('派工已结束。') && results.length) {
          task.emit({type:'text',value:'Delivered: '+results.map(match => match[0]).join(', ')})
          return
        }
        const work = task.prompt.match(/Check sample (task|handoff|review|question) for ([A-Za-z]+)/)
        if (work) {
          if (work[1]==='handoff') {
            if (task.attachments.length!==1 || !task.attachments[0].path.endsWith('/totals.csv') ||
                await readFile(task.attachments[0].path,'utf8')!=='total,105' || task.prompt.includes('other.csv') ||
                task.prompt.includes('internal.png')) throw Error('Unexpected transfer')
            await startReport.promise
            task.emit({type:'text',value:'Receipt handoff'})
            await finishReport.promise
            task.emit({type:'text',value:' from '+task.bot.name+handoffReport})
          } else task.emit({type:'text',value:'Receipt '+work[1]+' from '+task.bot.name})
          return
        }
        if (task.prompt.includes('Inspector search sample')) {
          await task.emit({type:'tool',value:'Worker finished',agent:{id:'worker-atlas',name:'Orchid worker',status:'completed'}})
          await task.emit({type:'agentTranscript',agent:{id:'worker-atlas'},entries:[{id:'reply',role:'assistant',text:'Worker transcript check'}]})
        }
        const recalled = task.prompt.includes('Recall the guest reply') && task.prompt.includes('Reply from Atlas')
        task.emit({type:'text',value:recalled ? 'I saw Atlas reply' : 'Reply from '+task.bot.name})
      } }
    let telegram
    const channelReplies = []
    const submittedMentions = new Map()
    const ws = new Workspace({root:app.getPath('userData'),adapters:{codex:adapter,claude:adapter},
      safeStorage:{isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:data=>Buffer.from(data).toString()},
      channelConnectors:{telegram:async ctx=>{
        telegram = ctx
        ctx.ready('Fixture Telegram')
        await new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{once:true}))
      }},
      locate:async provider=>({ bin:['codex','claude'].includes(provider) ? '/fixture/'+provider : null, source:app.getPath('userData') }),
      notify:()=>{ if (!win.isDestroyed()) win.webContents.send('workspace:changed') }})
    await ws.handle('setAgentSettings',{defaultAgent:'codex'})
    await ws.handle('createProject',{name:'Route project',folders:[${JSON.stringify(project)}]})
    ipcMain.handle('workspace:invoke',async (_event,method,payload)=>{
      if ((method === 'send' || method === 'sendDraft') && payload?.mentionedBotIds)
        submittedMentions.set(payload.text,payload.mentionedBotIds)
      if (method === 'fixtureCompleteParent') { parentDispatched.resolve(); return null }
      if (method === 'fixtureStartReport') { startReport.resolve(); return null }
      if (method === 'fixtureFinishHandoff') { finishReport.resolve(); return null }
      if (method === 'fixtureSubmittedMentions') return submittedMentions.get(payload.text)
      if (method === 'fixtureChannelReceive') {
        await telegram.receive({...payload, sender:'peer', mentioned:true, reply:async text=>channelReplies.push(text)})
        return [...channelReplies]
      }
      return ['claimBotImport','setViewedChat'].includes(method) ? null : ws.handle(method,payload || {})
    })
    await win.loadFile(${JSON.stringify(file('../dist/index.html'))})
    app.on('before-quit',()=>{void ws.close()})
    }).catch(error=>{ console.error(error); app.exit(1) })
  `)
  app = await launchCredentialFixture(join(root, 'profile'), { timeout: 15000, args: [main] })
  const page = await app.firstWindow({timeout:15000})
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(8000)
  const snap = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  const click = (name: string) => page.getByRole('button',{name,exact:true}).click()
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
  assert.equal(ordinary.chats[0]!.kind,'agent')
  assert.equal(ordinary.chats[0]!.provider,'claude')
  assert.deepEqual(ordinary.chats[0]!.members,[])
  assert.equal(ordinary.chats[0]!.projectId,ordinary.projects[0]!.id)
  const followupBox = page.getByRole('textbox',{name:'消息内容',exact:true})
  const prediction = (name: string,provider: string) => '请列出下一步（'+name+' / '+provider+'）'
  const ordinaryHint = prediction('Claude Code','claude')
  await expect(followupBox).toHaveAttribute('placeholder',ordinaryHint)
  await expect(followupBox).toHaveValue('')
  await followupBox.press('Tab')
  await expect(followupBox).toHaveValue(ordinaryHint)
  assert.equal((await snap()).tasks.length,ordinary.tasks.length)
  await followupBox.fill('')
  await page.reload()
  await expect(page.getByText('Reply from Claude Code',{exact:true})).toBeVisible()

  for (const [name,provider] of [['Atlas','codex'],['Robin','claude']] as const) {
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
  const home = (await snap()).bots.find(bot => bot.name==='Atlas')!.homeChatId
  assert.ok(home)
  await bots.getByRole('button',{name:'Atlas',exact:true}).click()
  assert.equal((await snap()).bots.find(bot => bot.name==='Atlas')!.homeChatId,home)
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
  await botPanel.getByRole('tab',{name:'编辑',exact:true}).click()
  const soul = page.getByRole('textbox',{name:'SOUL.md'})
  await soul.fill('Remember this role.')
  await botPanel.getByRole('tab',{name:'阅读',exact:true}).click()
  await expect.poll(async()=>page.evaluate(async()=> {
    const state = await window.boteam.invoke('snapshot')
    return (await window.boteam.invoke('botFiles',{id:state.bots.find(b=>b.name==='Atlas')!.id})).soul
  })).toBe('Remember this role.')
  await botPanel.getByRole('button',{name:'返回',exact:true}).click()
  await botPanel.getByRole('combobox',{name:'多久算长期无活动'}).selectOption('14')
  await expect.poll(async()=>(await snap()).bots.find(b=>b.name==='Atlas')!.itemsStale).toBe(14)
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'设置',exact:true}).click()
  await page.locator('.context-sidebar').getByRole('button',{name:'Atlas',exact:true}).click()
  const full = page.locator('main .bot-settings')
  await expect(full.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('14')
  await full.getByRole('combobox',{name:'多久算长期无活动'}).selectOption('7')
  await expect.poll(async()=>(await snap()).bots.find(b=>b.name==='Atlas')!.itemsStale).toBe(7)
  await page.reload()
  await expect(full.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('7')
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'首页',exact:true}).click()
  await bots.getByRole('button',{name:'Atlas',exact:true}).click()
  await bots.getByRole('button',{name:'Bot 设置',exact:true}).click()
  await expect(botPanel.getByRole('combobox',{name:'多久算长期无活动'})).toHaveValue('7')
  for (const title of ['连接器','聊天','文件','主页']) {
    await botPanel.getByRole('tab',{name:title,exact:true}).click()
    await expect(botPanel.getByRole('tab',{name:title,exact:true})).toHaveAttribute('aria-selected','true')
    await expect(botPanel.getByRole('tabpanel')).not.toBeEmpty()
  }
  const tab = (title: string) => botPanel.getByRole('tab',{name:title,exact:true}).click()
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
  await botPanel.getByRole('button',{name:'添加连接器',exact:true}).click()
  const catalog = page.getByRole('dialog',{name:'向 Atlas 添加应用'})
  await catalog.getByRole('searchbox').fill('Telegram')
  await catalog.getByRole('button',{name:'添加 Telegram',exact:true}).click()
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

  const atlas = (await snap()).bots.find(bot => bot.name === 'Atlas')!
  const robin = (await snap()).bots.find(bot => bot.name === 'Robin')!
  const botRow = (bot: Bot) => bots.locator('[data-bot-id="'+bot.id+'"]')
  const openBot = (bot: Bot) => botRow(bot).locator('.sidebar-bot-heading > .rail-row').click()
  const newSideChat = (bot: Bot) => botRow(bot).getByRole('button',{name:'在 '+bot.name+' 中新建聊天',exact:true})
  await openBot(robin)
  await openBot(atlas)
  const chatsBeforeDraft = (await snap()).chats.length
  await newSideChat(atlas).dblclick()
  assert.equal((await snap()).chats.length,chatsBeforeDraft,'Repeated Bot new-chat clicks should create zero stored chats')
  await expect(botRow(atlas).locator('[data-chat-id]')).toHaveCount(0)
  const firstMessage = 'Keep this Bot draft across entry points'
  await input.fill(firstMessage)
  await newSideChat(atlas).click()
  await expect(input).toHaveValue(firstMessage)
  await openBot(robin)
  await newSideChat(robin).click()
  await expect(input).toHaveValue('')
  await input.fill('Robin only')
  await openBot(atlas)
  await botPanel.getByRole('button',{name:'新建聊天',exact:true}).click()
  await expect(input).toHaveValue(firstMessage)
  await openBot(atlas)
  await tab('聊天')
  await botPanel.getByRole('button',{name:'新建 Bot 聊天',exact:true}).click()
  await expect(input).toHaveValue(firstMessage)
  await page.reload()
  await expect(input).toHaveValue(firstMessage)
  assert.equal((await snap()).chats.length,chatsBeforeDraft,'The workbench and sidebar should share the same unsent draft')
  await click('发送消息')
  await expect.poll(async () => (await snap()).chats.filter(chat => chat.sideBotId === atlas.id).length).toBe(1)
  const sideChat = (await snap()).chats.find(chat => chat.sideBotId === atlas.id)
  assert.notEqual(sideChat!.id,atlas.homeChatId)
  assert.deepEqual(sideChat!.members,[atlas.id])
  await expect.poll(async () => (await snap()).messages.filter(message => message.chatId === sideChat!.id)
    .map(message => message.text)).toContain('Reply from Atlas')
  assert.equal((await snap()).messages.filter(message => message.chatId === sideChat!.id && message.text === firstMessage).length,1)
  await expect(botRow(atlas).locator('[data-chat-id]')).toHaveCount(1)
  await newSideChat(atlas).click()
  await expect(input).toHaveValue('')
  await openBot(robin)
  await newSideChat(robin).click()
  await expect(input).toHaveValue('Robin only')
  assert.equal((await snap()).chats.length,chatsBeforeDraft+1)

  await click('添加 Bot 或群组')
  await page.getByRole('menuitem',{name:'新建群组',exact:true}).click()
  const groupForm = page.getByRole('dialog')
  await groupForm.getByRole('textbox',{name:'群聊名称'}).fill('Editorial')
  await groupForm.getByText('Atlas',{exact:true}).click()
  await groupForm.getByText('Robin',{exact:true}).click()
  // This route exercises the legacy guest picker and explicit delivery.
  for (const name of ['主动委派','群内自动接力']) {
    const toggle=groupForm.getByRole('switch',{name,exact:true})
    await expect(toggle).toHaveAttribute('aria-checked','true')
    await toggle.click()
  }
  await groupForm.getByRole('button',{name:'创建群聊',exact:true}).click()
  await expect(bots.getByRole('button',{name:'Editorial',exact:true})).toBeVisible()
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill('Default respondent')
  await click('发送消息')
  await expect(page.getByText('Reply from Atlas',{exact:true})).toBeVisible()
  const after = await snap()
  assert.equal(after.bots.length,2)
  assert.equal(after.tasks.filter(task=>task.chatId===after.chats.find(c=>c.name==='Editorial')!.id).length,1)

  const projectToggle = page.getByRole('button',{name:'Route project',exact:true})
  if (await projectToggle.getAttribute('aria-expanded') === 'false') await projectToggle.click()
  const ordinaryId = ordinary.chats[0]!.id
  await page.locator('[data-chat-id="'+ordinaryId+'"] .thread-row').first().click()
  const message = page.getByRole('textbox',{name:'消息内容',exact:true})
  async function pickMention(box: Locator, name: string, {excluded, group = false}: MentionOptions = {}) {
    await box.fill('@')
    const picker = page.getByRole('group',{name:/^(提及 Bot|选择接收人)$/})
    await expect(picker).toBeVisible()
    if (excluded) await expect(picker.getByRole('button',{name:new RegExp(excluded.name)})).toHaveCount(0)
    for (const bot of [atlas,robin].filter(bot => bot.id !== excluded?.id))
      await expect(picker.getByRole('button',{name:new RegExp(bot.name)})).toBeVisible()
    if (!group) await expect(picker.getByRole('button',{name:/全体/})).toHaveCount(0)
    await picker.getByRole('button',{name:new RegExp(name)}).click()
    await expect(picker).toHaveCount(0)
  }
  await pickMention(message,'Atlas')
  await message.press('End')
  await message.pressSequentially(' Please help with this conversation.')
  await click('发送消息')
  const log = page.getByRole('log',{name:'消息记录'})
  await expect(log.getByText('Reply from Atlas',{exact:true})).toBeVisible()
  await expect(log.locator('.message-author').getByText('Atlas',{exact:true})).toBeVisible()
  await page.reload()
  await expect(log.getByText('Reply from Atlas',{exact:true})).toBeVisible()
  // The owner generates suggestions even when a different Bot wrote the last reply.
  await expect(message).toHaveAttribute('placeholder',ordinaryHint)
  await message.fill('我自己正在写的草稿')
  await expect(message).not.toHaveAttribute('data-followup','true')
  await message.fill('Recall the guest reply')
  await click('发送消息')
  await expect(log.getByText('I saw Atlas reply',{exact:true})).toBeVisible()
  const mixed = await snap()
  assert.deepEqual(mixed.tasks.filter(t => t.chatId === ordinaryId).map(t => t.botId),['agent:claude',atlas.id,'agent:claude'])
  assert.deepEqual(mixed.chats.find(c => c.id === ordinaryId)!.members,[])
  assert.equal(mixed.chats.length,after.chats.length)

  await page.locator('.sidebar-project-row').hover()
  await click('在 Route project 中新建聊天')
  await pickMention(input,'Robin')
  await input.press('End')
  await input.pressSequentially(' Start with the guest.')
  assert.equal((await snap()).chats.length,mixed.chats.length)
  await click('发送消息')
  await expect(log.getByText('Reply from Robin',{exact:true})).toBeVisible()
  const firstGuest = await snap()
  const saved = firstGuest.chats.find(c => !mixed.chats.some(previous => previous.id === c.id))
  assert.equal(saved!.kind,'agent')
  assert.equal(saved!.projectId,ordinary.projects[0]!.id)
  assert.deepEqual(saved!.members,[])
  assert.deepEqual(firstGuest.tasks.filter(t => t.chatId === saved!.id).map(t => t.botId),[robin.id])

  await pickMention(message,'Atlas')
  await message.press('End')
  await message.pressSequentially(' draft, @')
  await page.getByRole('group',{name:'提及 Bot'}).getByRole('button',{name:/Robin/}).click()
  await message.pressSequentially(' review')
  await expect(message).toHaveValue(/^@Atlas\s+draft, @Robin\s+review$/)
  await click('发送消息')
  await expect(log.getByText('Reply from Robin',{exact:true})).toHaveCount(2)
  await expect(log.getByText('Reply from Atlas',{exact:true})).toBeVisible()
  const shared = (await snap()).messages.find(m => m.chatId === saved!.id && m.text.includes('draft, @Robin') && m.author === 'user')
  assert.deepEqual(shared!.recipients,[atlas.id,robin.id])

  async function sendPicked(box: Locator, target: Bot, marker: string, options?: MentionOptions, recipient = target) {
    await pickMention(box,target.name,options)
    await box.press('End')
    await box.pressSequentially(' ' + marker)
    await click('发送消息')
    const turn = (snapshot: Awaited<ReturnType<typeof snap>>) => snapshot.messages.find(m => m.author === 'user' && m.text.includes(marker))
    await expect.poll(async () => {
      const snapshot = await snap(), sent = turn(snapshot)
      return sent && snapshot.tasks.filter(task => task.messageId === sent.id).map(task => [task.botId, task.status])
    }).toEqual([[recipient.id,'done']])
    const snapshot = await snap(), sent = turn(snapshot)
    assert.ok(sent)
    assert.deepEqual(sent.recipients,[recipient.id])
    if (!options?.group) {
      assert.ok(sent.text.startsWith('@'+target.name))
      assert.deepEqual(await invoke('fixtureSubmittedMentions',{text:sent.text}),[target.id])
    }
    const task = snapshot.tasks.find(task => task.messageId === sent.id)
    assert.ok(snapshot.messages.some(reply => reply.taskId === task!.id && reply.botId === recipient.id && reply.text === 'Reply from '+recipient.name))
    return snapshot.chats.find(chat => chat.id === sent.chatId)
  }
  const invoke = fixtureInvoke(() => page) as import('../shared/ipc.mts').Invoke & FixtureInvoke
  await openBot(atlas)
  await expect(page.locator('main .window-title')).toHaveText('Atlas')
  const homeTurn = await sendPicked(message,robin,'home reference check',undefined,atlas)
  assert.equal(homeTurn!.id,home)
  assert.deepEqual(homeTurn!.members,[atlas.id])
  await sendPicked(message,atlas,'self reference check')
  await newSideChat(atlas).click()
  const newSide = await sendPicked(input,robin,'draft reference check',undefined,atlas)
  assert.equal(newSide!.sideBotId,atlas.id)
  assert.deepEqual(newSide!.members,[atlas.id])
  await page.reload()
  const nextSide = await sendPicked(message,robin,'existing side reference check',undefined,atlas)
  assert.equal(nextSide!.id,newSide!.id)
  await message.fill('Return to the side chat owner')
  await click('发送消息')
  await expect(log.getByText('Reply from Atlas',{exact:true})).toHaveCount(3)
  assert.deepEqual((await snap()).tasks.filter(task => task.chatId === newSide!.id).map(task => task.botId),
    [atlas.id,atlas.id,atlas.id])
  const privateHint = prediction('Atlas','codex')
  await expect(message).toHaveAttribute('placeholder',privateHint)
  await click('发送消息')
  await expect.poll(async () => {
    const state = await snap(), sent = state.messages.find(m => m.chatId === newSide!.id && m.author === 'user' && m.text === privateHint)
    return state.tasks.filter(t => t.messageId === sent?.id && t.status === 'done').map(t => t.botId)
  }).toEqual([atlas.id])

  const wrenId = await invoke('createBot',{name:'Wren',accountId:atlas.accountId})
  const wren = (await snap()).bots.find(bot => bot.id === wrenId)!
  const groupId = after.chats.find(chat => chat.name === 'Editorial')!.id
  await bots.locator('[data-chat-id="'+groupId+'"] .thread-row').click()
  // With multiple possibilities, Enter must not dismiss the in-progress mention.
  await message.fill('保留筛选 @')
  const recipients = page.getByRole('group', {name:'选择接收人'})
  await expect(recipients.getByRole('button',{name:/Atlas/})).toBeVisible()
  await expect(recipients.getByRole('button',{name:/Robin/})).toBeVisible()
  await message.press('Enter')
  await message.press('Enter')
  await expect(message).toHaveValue('保留筛选 @')
  await recipients.getByRole('button',{name:/Atlas/}).click()
  await expect(message).toHaveValue('保留筛选 ')
  await page.getByRole('button',{name:'移除接收人 Atlas'}).click()
  await message.fill('')
  const groupTurn = await sendPicked(message,wren,'guest outside group',{group:true})
  assert.equal(groupTurn!.id,groupId)
  assert.deepEqual(groupTurn!.members.sort(),[atlas.id,robin.id].sort())
  await sendPicked(message,robin,'member inside group',{group:true})
  await expect(message).toHaveAttribute('placeholder',privateHint)
  await message.focus()
  await page.keyboard.down('Enter')
  await expect(message).toHaveValue(privateHint)
  await page.keyboard.down('Enter') // Holding the completion key must not submit the draft.
  await page.keyboard.up('Enter')
  await expect(message).toHaveValue(privateHint)
  await expect(message).toBeEditable()
  assert.equal((await snap()).messages.filter(m => m.chatId === groupId && m.text === privateHint).length,0)
  await message.press('Enter')
  await expect.poll(async () => {
    const state = await snap(), sent = state.messages.find(m => m.chatId === groupId && m.text === privateHint)
    return state.tasks.filter(t => t.messageId === sent?.id && t.status === 'done').map(t => t.botId)
  }).toEqual([atlas.id])
  await expect(message).toHaveAttribute('data-followup','true')
  await message.press('Escape')
  await expect(message).not.toHaveAttribute('data-followup','true')
  await message.fill('@全体成员 All group members only')
  await click('发送消息')
  await expect.poll(async () => {
    const state = await snap()
    const sent = state.messages.find(m => m.chatId === groupId && m.text.endsWith('All group members only'))
    return state.tasks.filter(t => t.messageId === sent?.id && t.status === 'done').map(t => t.botId).sort()
  }).toEqual([atlas.id,robin.id].sort())
  await invoke('botSetGroupReply',{id:groupId,replyMode:{kind:'mentions'}})
  await message.fill('Nobody was mentioned here')
  await click('发送消息')
  await expect(log.getByText('Nobody was mentioned here',{exact:true})).toBeVisible()
  const quiet = await snap()
  const quietMessage = quiet.messages.find(m => m.chatId === groupId && m.text === 'Nobody was mentioned here')
  assert.deepEqual(quiet.tasks.filter(t => t.messageId === quietMessage!.id),[])
  await expect(message).not.toHaveAttribute('data-followup','true')
  await sendPicked(message,robin,'question for the group guest',{group:true})
  // A same-named guest must not capture or invalidate the default member's mention.
  await invoke('editBot',{id:wren.id,name:atlas.name})
  await expect(message).toHaveAttribute('placeholder','@Atlas '+privateHint)
  await message.press('ArrowRight')
  await expect(message).toHaveValue('@Atlas '+privateHint)
  await click('发送消息')
  await expect.poll(async () => {
    const state = await snap(), sent = state.messages.find(m => m.chatId === groupId && m.text === '@Atlas '+privateHint)
    return state.tasks.filter(t => t.messageId === sent?.id && t.status === 'done').map(t => t.botId)
  }).toEqual([atlas.id])
  await invoke('editBot',{id:wren.id,name:wren.name})

  await invoke('channelSave',{id:'telegram',botId:atlas.id,fields:{token:'fixture:offline'}})
  // The menu dispatches below use the legacy private delegation tool.
  await invoke('botConfigure',{id:atlas.id,proactiveDelegation:false,connectors:['telegram'],access:{mode:'allowlist',members:[{channel:'telegram',sender:'peer'}]}})
  const channel = (await snap()).channels.find(c => c.id === 'telegram')
  await invoke('channelSetAccess',{id:'telegram',access:{...channel!.access,dmPolicy:'allowlist',allowFrom:['peer'],
    groups:[{room:'group',allowFrom:['peer'],requireMention:true}]}})
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'频道',exact:true}).click()
  for (const [index,group] of [false,true].entries()) {
    const room = group ? 'group' : 'peer'
    const title = group ? 'Offline room' : 'Offline peer'
    const responses = await invoke('fixtureChannelReceive',{
      id:'inbound-'+room,room,group,name:'Offline peer',roomName:'Offline room',text:'@Wren inbound'
    })
    assert.deepEqual(responses, Array(index+1).fill('Reply from Atlas'))
    await page.getByRole('navigation',{name:'平台会话'}).getByRole('button',{name:title,exact:true}).click()
    const chat = await sendPicked(message,wren,'desktop channel guest '+room,{excluded:atlas,group})
    assert.deepEqual(chat!.members,[atlas.id])
    assert.equal(chat!.kind,group ? 'group' : 'direct')
  }

  // A menu choice edits the current draft. Only sending it can create work.
  await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'首页',exact:true}).click()
  async function dispatchFromMenu(box: Locator, mode: string, targets: Bot[], sourceId: string | null, sourceActor: string, automatic = false) {
    const marker = 'Menu acceptance '+mode
    const digest = createHash('sha256').update('total,105').digest('hex')
    const before = await snap()
    await box.fill('Source note about @Atlas. '+marker)
    await click('添加文件或内容')
    await page.getByRole('menuitem',{name:'派给 Bot',exact:true}).click()
    const form = page.getByRole('dialog',{name:'派给 Bot'})
    await expect(form.getByLabel('协作方式')).toBeFocused()
    await form.getByLabel('协作方式').selectOption(mode)
    if (automatic) await form.getByLabel('接单人').selectOption('auto')
    else for (const bot of targets) await form.getByRole('button',{name:new RegExp(bot.name)}).click()
    await form.getByRole('button',{name:'插入指令'}).press('Enter')
    await expect(box).toBeFocused()
    const command = await box.inputValue()
    assert.ok(command.endsWith('Source note about @Atlas. '+marker), JSON.stringify({mode,command}))
    assert.equal((await snap()).botDelegations.length,before.botDelegations.length)
    if (mode==='handoff') {
      await box.evaluate(el=>{
        const data=new DataTransfer()
        data.items.add(new File(['total,101'],'other.csv'))
        data.items.add(new File(['total,105'],'totals.csv'))
        data.items.add(new File(['unrelated'],'internal.png'))
        el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}))
      })
      await expect(page.locator('.attachment-chips > span')).toHaveCount(3)
    }
    await click('发送消息')
    const expected = targets.map(bot => 'Receipt '+mode+' from '+bot.name)
    if (mode === 'handoff') {
      const picker = page.getByRole('region',{name:'移交附件'})
      await expect(picker).toContainText('Robin')
      const homeRequest=botPanel.locator('.item-group.needs_you .item-request[data-kind=dispatchFiles]')
      await expect(homeRequest).toContainText('Robin')
      await expect(homeRequest).not.toContainText('other.csv')
      await expect(botPanel.locator('.item-all-clear')).toHaveCount(0)
      if (process.env.BOTEAM_REVIEW_SCREENSHOTS)
        await page.screenshot({path:join(process.env.BOTEAM_REVIEW_SCREENSHOTS,'inbox-bot.png')})
      await homeRequest.click()
      await expect(picker).toBeInViewport()
      await click('活动')
      const request = page.locator('.inbox-rows [data-kind=dispatchFiles]')
      await expect(request).toContainText('Robin')
      await expect(request).not.toContainText('other.csv')
      await request.click()
      const share = picker.getByRole('button',{name:/移交所选附件/})
      await expect(share).toBeDisabled()
      await expect(picker.getByRole('checkbox')).toHaveCount(3)
      await picker.getByLabel(/totals.csv/).check()
      await expect(share).toBeEnabled()
      if (process.env.BOTEAM_REVIEW_SCREENSHOTS)
        await page.screenshot({path:join(process.env.BOTEAM_REVIEW_SCREENSHOTS,'file-picker.png')})
      await share.click()
      await expect(picker).toHaveCount(0)
      const receipt = log.locator('.delegation-outgoing li').filter({hasText:'Check sample handoff'})
      await expect(receipt).toHaveAttribute('data-status','queued')
      const elapsed = log.locator('.codex-turn').filter({hasText:'Check sample handoff'}).locator('.delegation-turn-header > button[aria-expanded]')
      await expect(elapsed).toHaveAttribute('aria-expanded','true')
      await elapsed.click()
      await expect(elapsed).toHaveAttribute('aria-expanded','false')
      const toggle = receipt.locator('.delegation-disclosure')
      await expect(toggle).toHaveAttribute('aria-expanded','false')
      await receipt.evaluate(el => { el.style.maxWidth = '260px' })
      const nameFits = await receipt.locator('.delegation-target').evaluate(el => el.clientWidth >= el.scrollWidth)
      const titleClips = await receipt.locator('.delegation-subject').evaluate(el => el.clientWidth < el.scrollWidth)
      assert.ok(nameFits && titleClips, 'A narrow receipt must preserve the recipient and truncate the subject')
      await toggle.press('Enter')
      await expect(receipt.locator('.delegation-preview')).toContainText('第 9 项')
      await invoke('fixtureCompleteParent')
      await expect(receipt.locator('.delegation-working-ring')).toBeVisible()
      await invoke('fixtureStartReport')
      const runningChild = (await snap()).botDelegations.find(row=>row.mode==='handoff')!.childTaskId
      await expect.poll(async ()=>(await snap()).messages.find(m=>m.taskId===runningChild)?.text).toBe('Receipt handoff')
      await expect(receipt.locator('.delegation-preview')).toContainText('派工说明')
      await expect(receipt.locator('.delegation-preview')).not.toContainText('Receipt handoff')
      const worker = page.locator('[data-bot-id="'+targets[0]!.id+'"] .sidebar-bot-heading')
      await expect(worker.getByText('正在回复',{exact:true})).toBeVisible()
      assert.equal(await worker.locator('.bot-mascot').evaluate(el => el.getBoundingClientRect().width),22)
      assert.ok(await worker.locator('.rail-row').evaluate(el => el.getBoundingClientRect().height <= 32))
      await receipt.evaluate(el => { el.style.maxWidth = '' })
      await invoke('fixtureFinishHandoff')
      await expect(receipt).toHaveAttribute('data-status','done')
      await expect(worker.getByText('正在回复',{exact:true})).toHaveCount(0)
    }
    await expect(log.getByText('Delivered: '+expected.join(', '),{exact:true})).toBeVisible()
    const state = await snap()
    const request = state.messages.find(m => m.author==='user' && m.text===command)
    assert.deepEqual(request!.recipients,[sourceActor])
    if (sourceId) assert.equal(request!.chatId,sourceId)
    else assert.ok(!before.chats.some(chat => chat.id===request!.chatId))
    const [parent] = state.tasks.filter(task => task.messageId===request!.id)
    const rows = state.botDelegations.filter(row => row.parentTaskId===parent!.id)
    assert.deepEqual(rows.map(row => row.childBotId).sort(),targets.map(bot => bot.id).sort())
    assert.ok(rows.every(row => row.mode===mode && row.sourceChatId===request!.chatId && row.childStatus==='done'))
    const summaries = [...new Set(rows.map(row => row.resumeTaskId))]
    assert.equal(summaries.length,1)
    const summary = state.tasks.find(task => task.id===summaries[0])
    assert.deepEqual([summary!.chatId,summary!.botId,summary!.status],[request!.chatId,sourceActor,'done'])
    const parentCard = page.locator('#turn-task-'+parent!.id)
    for (const [index,bot] of targets.entries()) {
      const row = rows.find(row => row.childBotId===bot.id)
      assert.equal(state.chats.find(chat => chat.id===row!.childChatId)!.sideBotId,bot.id)
      const result = state.messages.find(m => m.taskId===row!.childTaskId && m.botId===bot.id)
      assert.equal(result!.text.split('\n')[0],expected[index])
      const assignment = page.locator('#delegation-assignment-'+row!.childTaskId)
      const receipt = parentCard.locator('.delegation-outgoing li').filter({hasText:'Check sample '+mode+' for '+bot.name})
      const disclosure = receipt.locator('.delegation-disclosure')
      if (mode === 'handoff') {
        await expect(disclosure).toHaveAttribute('aria-expanded','true')
      } else {
        await expect(disclosure).toHaveAttribute('aria-expanded','false')
        await disclosure.press('Enter')
      }
      await expect(receipt.locator('.delegation-preview')).toContainText(expected[index]!)
      if (mode === 'handoff') {
        await receipt.locator('.dispatch-receipts summary').click()
        await expect(receipt.locator('.dispatch-receipts details > code')).toHaveText(digest)
        await expect(receipt.locator('.dispatch-receipts')).toContainText('totals.csv')
        await receipt.getByRole('button',{name:'展开',exact:true}).click()
        await expect(receipt.locator('.delegation-preview-clip')).toHaveAttribute('data-clipped','false')
        await receipt.getByRole('button',{name:'收起',exact:true}).click()
      } else await expect(receipt.locator('.delegation-preview-toggle')).toHaveCount(0)
      await receipt.locator('.delegation-target').click()
      await expect(assignment).toBeFocused()
      if (mode === 'handoff') {
        await assignment.locator('.dispatch-receipts summary').click()
        await expect(assignment.locator('.dispatch-receipts details > code')).toHaveText(digest)
        await expect(assignment.locator('.dispatch-receipts summary')).toContainText('9 B')
        if (process.env.BOTEAM_REVIEW_SCREENSHOTS)
          await page.screenshot({path:join(process.env.BOTEAM_REVIEW_SCREENSHOTS,'file-receipt.png')})
        await assignment.getByRole('button',{name:'展开',exact:true}).click()
        await expect(assignment.locator('.delegation-preview-clip')).toHaveAttribute('data-clipped','false')
        await assignment.locator('.delegation-assignment-toggle').press('Enter')
        await expect(assignment.locator('.delegation-preview')).toHaveCount(0)
      }
      await openBot(bot)
      const panel = page.getByRole('complementary',{name:bot.name+' 的 Bot 面板'})
      await panel.getByRole('tab',{name:'聊天',exact:true}).click()
      await panel.getByRole('button',{name:/独立工作对话/}).filter({hasText:'Check sample '+mode+' for '+bot.name}).click()
      await expect(assignment).toBeFocused()
      await assignment.getByRole('button',{name:'回到来源'}).click()
      await expect(parentCard).toBeFocused()
    }
    return request!.chatId
  }
  await page.locator('.sidebar-project-row').hover()
  await click('在 Route project 中新建聊天')
  await click('选择会话智能体')
  await page.getByRole('menuitemradio',{name:'Codex',exact:true}).click()
  const dispatchChat = await dispatchFromMenu(input,'task',[atlas,robin],null,'agent:codex')
  await dispatchFromMenu(message,'review',[robin],dispatchChat,'agent:codex')
  await openBot(atlas)
  await expect(page.locator('main .window-title')).toHaveText('Atlas')
  await dispatchFromMenu(message,'handoff',[robin],home,atlas.id)
  await newSideChat(atlas).click()
  await dispatchFromMenu(input,'question',[robin],null,atlas.id,true)
  const members=[atlas.id,robin.id,wren.id]
  const parallel=await invoke('createChat',{kind:'group',name:'两个问题',members})
  const sent=await invoke('send',{chatId:parallel,recipients:members,text:'Inbox parallel test'})
  const jobs=async()=>(await snap()).tasks.filter(task=>task.messageId===sent)
  const room=bots.locator('[data-chat-id="'+parallel+'"]')
  const badge=page.locator('.topbar .activity-count')
  await expect.poll(async()=>(await jobs()).map(t=>t.status).sort(),{timeout:12000}).toEqual(['approval','approval','running'])
  await expect(badge).toHaveText('2')
  await expect(page.locator('.workspace-navigation,.sidebar').getByRole('button',{name:'等我处理',exact:true})).toHaveCount(0)
  await room.click()
  const roomPanel=page.locator('.group-items-panel')
  const groupRequests=roomPanel.locator('.item-group.needs_you .item-request')
  await expect(groupRequests).toHaveCount(2)
  await expect(roomPanel.locator('.item-group.needs_you .item-group-toggle')).toContainText('等我处理')
  await expect(roomPanel.locator('.item-all-clear')).toHaveCount(0)
  await roomPanel.getByRole('button',{name:'筛选事项'}).click()
  await roomPanel.getByLabel('只看需要你的事项').check()
  await roomPanel.getByLabel('Robin',{exact:true}).check()
  await expect(groupRequests).toHaveCount(1)
  await expect(groupRequests).toContainText('Robin')
  await roomPanel.getByRole('button',{name:'清除筛选'}).click()
  await roomPanel.getByRole('button',{name:'筛选事项'}).click()
  await expect(groupRequests).toHaveCount(2)
  const waiting=await jobs()
  await click('活动')
  const questions=page.locator('.inbox-rows [data-kind=questions]')
  await expect(questions).toHaveCount(2)
  await questions.filter({hasText:'Robin'}).click()
  await expect(badge).toHaveText('2')
  const question=page.locator('.native-questions').filter({hasText:'确认方案 · Robin'})
  await question.getByRole('radio',{name:'继续'}).check()
  await question.getByRole('button',{name:'提交回答'}).click()
  await expect(page.getByText('only-in-the-chat')).toBeVisible()
  await expect(groupRequests.first()).toContainText('确认读取样本')
  await expect(groupRequests.first()).not.toContainText('only-in-the-chat')
  if (process.env.BOTEAM_REVIEW_SCREENSHOTS)
    await page.screenshot({path:join(process.env.BOTEAM_REVIEW_SCREENSHOTS,'inbox-prompts.png')})
  await click('活动')
  const approval=page.locator('.inbox-rows [data-kind=approval]')
  await expect(approval).toContainText('确认读取样本')
  await expect(approval).not.toContainText('only-in-the-chat')
  await expect(questions).toHaveCount(1)
  if (process.env.BOTEAM_REVIEW_SCREENSHOTS)
    await page.screenshot({path:join(process.env.BOTEAM_REVIEW_SCREENSHOTS,'inbox-pending.png')})
  const stop=(bot:Bot)=>invoke('cancel',{taskId:waiting.find(t=>t.botId===bot.id)!.id})
  await approval.click()
  await expect(badge).toHaveText('2')
  await click('拒绝')
  await expect(badge).toHaveText('1')
  await expect(log).toContainText('已取消读取')
  await expect(groupRequests).toHaveCount(1)
  await groupRequests.click()
  await expect(page.locator('.native-questions').filter({hasText:'确认方案 · Wren'})).toBeInViewport()
  await click('活动')
  await expect(questions).toContainText('确认方案 · Wren')
  // Cancelling a group collaboration dismisses every remaining request.
  await stop(wren)
  await expect(questions).toHaveCount(0)
  await expect(approval).toHaveCount(0)
  await expect(badge).toHaveCount(0)
  await expect(groupRequests).toHaveCount(0)
  await expect.poll(async()=>(await jobs()).some(t=>t.status==='running' || t.status==='approval')).toBe(false)
  assert.deepEqual(errors,[])
  console.log('Passed session routing, Bot panels and drafts, named mentions, channel delivery, and four dispatch modes. Verified editable and directly sendable follow-ups in ordinary, private and group chats.')
} finally {
  if (app) await app.close()
  await rm(root,{recursive:true,force:true})
}
