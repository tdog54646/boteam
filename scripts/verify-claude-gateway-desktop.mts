// Exercise the real desktop entry point against the deterministic --serve fixture.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify, stripVTControlCharacters } from 'node:util'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { createSmokeProject } from './verify-claude-gateway.mts'

type State = Awaited<ReturnType<typeof snapshot>>
type Account = State['accounts'][number]
type Bot = State['bots'][number]
type Thread = State['nativeThreads'][number]

const url = process.env.BOTEAM_GATEWAY_URL
const verifyEffort = process.env.BOTEAM_GATEWAY_TEST_EFFORT
const model = process.env.BOTEAM_GATEWAY_MODEL
const key = process.env.BOTEAM_GATEWAY_KEY_FILE
  ? (await readFile(process.env.BOTEAM_GATEWAY_KEY_FILE,'utf8')).trim() : process.env.BOTEAM_GATEWAY_KEY
if (!url || !model || !key) throw Error('Supply BOTEAM_GATEWAY_URL, BOTEAM_GATEWAY_MODEL and BOTEAM_GATEWAY_KEY_FILE (or BOTEAM_GATEWAY_KEY)')
const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-gateway-desktop-')))
const profile = join(root,'profile'), home = join(root,'home')
const connectionName = 'LINE fixture', botName = 'LINE gateway bot'
const errors: string[] = []
const nonce = () => randomBytes(16).toString('hex')
const note = nonce(), terminalNote = nonce(), personalSkill = nonce(), pluginSkill = nonce()
const receipt = (...values: string[]) => createHash('sha256').update(values.join('/')).digest('hex').slice(0,16)
let app!: ElectronApplication | null, page!: Page
// Optional upgrade run. The old build creates an existing conversation before
// the current build first opens its profile and recovers native terminal turns.
const previousExecutable=process.env.BOTEAM_TEST_PREVIOUS_EXECUTABLE
let executable=previousExecutable || process.env.BOTEAM_TEST_EXECUTABLE
const invoke = fixtureInvoke(() => page)
const button = (label: string,scope: Page | import('@playwright/test').Locator=page) => scope.getByRole('button',{name:label,exact:true})
const snapshot = () => invoke('snapshot')

async function installLocalExtensions() {
  const source = join(home,'.claude'), market = join(root,'market'), plugin = join(market,'line-kit')
  for (const dir of [join(source,'skills','line-personal'),join(market,'.claude-plugin'),
    join(plugin,'.claude-plugin'),join(plugin,'skills','receipt')]) await mkdir(dir,{recursive:true})
  const skill = (name: string, marker: string) => '---\nname: '+name+'\ndescription: Check an isolated local receipt\n---\n'+marker+'\n'
  await writeFile(join(source,'skills','line-personal','SKILL.md'),skill('line-personal','LINE_PERSONAL_SKILL='+personalSkill))
  await writeFile(join(plugin,'skills','receipt','SKILL.md'),skill('receipt','LINE_PLUGIN_SKILL='+pluginSkill))
  await writeFile(join(plugin,'.claude-plugin','plugin.json'),JSON.stringify({name:'line-kit',description:'Desktop test fixture',version:'1.0.0'}))
  await writeFile(join(market,'.claude-plugin','marketplace.json'),JSON.stringify({name:'line-market',owner:{name:'BoTeam tests'},
    plugins:[{name:'line-kit',source:'./line-kit',version:'1.0.0',description:'Desktop test fixture'}]}))
  const cli = process.env.BOTEAM_LOCAL_CLAUDE || 'claude'
  const options = {cwd:home,timeout:30000,env:{HOME:home,CLAUDE_CONFIG_DIR:source,PATH:process.env.PATH,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',DISABLE_AUTOUPDATER:'1'}}
  await promisify(execFile)(cli,['plugin','marketplace','add',market],options)
  await promisify(execFile)(cli,['plugin','install','line-kit@line-market','--scope','user'],options)
}

async function launch() {
  const env: Record<string, string> = {HOME:home,USERPROFILE:home,CLAUDE_CONFIG_DIR:join(home,'.claude')}
  for (const k of ['PATH','LANG','LC_ALL','TMPDIR','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','SystemRoot'])
    if (process.env[k]) env[k] = process.env[k]
  app = await launchCredentialFixture(profile,{env,...(executable && {executablePath:resolve(executable)})})
  page = await app.firstWindow()
  page.setDefaultTimeout(15_000)
  page.on('pageerror',err => errors.push(err.message))
  await page.waitForFunction(() => !!window.boteam)
}

async function setupConnection() {
  await button('设置').click()
  await button('代理',page.getByRole('navigation',{name:'设置分类'})).click()
  await button('添加远程 Claude 连接').click()
  const editor = page.getByRole('dialog',{name:'添加远程 Claude 连接'})
  await editor.getByLabel('连接名称').fill(connectionName)
  await editor.getByLabel('网关地址').fill(url!)
  await editor.getByLabel('网关密钥').fill(randomBytes(32).toString('hex'))
  await button('测试连接',editor).click()
  await expect(editor.getByRole('alert')).toContainText(/401|密钥|认证/)
  await expect(button('保存连接',editor)).toBeDisabled()
  await editor.getByLabel('网关密钥').fill(key!)
  await button('测试连接',editor).click()
  const picker = editor.getByRole('combobox',{name:'默认模型'})
  await expect(picker).toBeVisible()
  assert.ok(await picker.locator('option').count() >= 2,'The desktop fixture must advertise two model IDs')
  assert.notEqual(await picker.inputValue(),model,'Use a non-default model to verify the selection')
  await picker.selectOption(model!)
  await button('保存连接',editor).click()
  await expect(editor).toHaveCount(0)
  return (await snapshot()).accounts.find(account=>account.name===connectionName)
}

async function createBot(account: Account) {
  await button('我的 Bot',page.getByRole('navigation',{name:'设置分类'})).click()
  await button('创建 Bot').click()
  const form = page.getByRole('dialog',{name:'创建 Bot'})
  await form.getByLabel('Bot 名称').fill(botName)
  await form.getByRole('combobox',{name:'智能体',exact:true}).selectOption(account.id)
  if (verifyEffort) {
    const advanced = button('高级',form)
    if (!previousExecutable || await advanced.count()) await advanced.click()
    const slider = form.getByRole('slider',{name:'思考强度'})
    await expect(slider).toHaveAttribute('aria-disabled','false')
    await slider.press('Home')
    const label = () => slider.getAttribute('aria-valuetext').then(value => value?.toLowerCase())
    const wanted = verifyEffort === 'xhigh' ? 'extra high' : verifyEffort
    const last = Number(await slider.getAttribute('max'))
    for (let index=0; index < last && await label() !== wanted; index++) await slider.press('ArrowRight')
    assert.equal(await label(),wanted,'Select an effort offered by the desktop model picker')
  }
  await button('创建 Bot',form).click()
  await expect(form).toHaveCount(0)
  const bot = (await snapshot()).bots.find(item=>item.name===botName)
  assert.equal(bot?.accountId,account.id)
  if (verifyEffort) assert.equal(bot.effort,verifyEffort)
  return bot
}

async function verifyTurn(account: Account,bot: Bot) {
  await button('首页',page.getByRole('navigation',{name:'主导航'})).click()
  await page.locator('[data-bot-id="'+bot.id+'"] .sidebar-bot-heading > .rail-row').click()
  const project = await realpath((await invoke('botFiles',{id:bot.id})).homePath)
  assert.ok(project.startsWith(profile+sep),'Test project must be in the temporary desktop profile')
  const files = await createSmokeProject(project)
  await button('更改权限').click()
  await page.getByRole('menuitemradio',{name:'默认权限',exact:true}).click()
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill(files.prompt+'\nLINE_CHAT_NOTE='+note+'\nDESKTOP_SMOKE_MODEL='+model+(verifyEffort ? '\nDESKTOP_SMOKE_EFFORT='+verifyEffort : ''))
  await button('发送消息').click()
  const deadline = Date.now()+150_000
  const approvals = new Map()
  let task
  while (Date.now()<deadline) {
    const state = await snapshot()
    task = state.tasks.find(item=>item.botId===bot.id)
    if (task?.status==='approval' && !approvals.has(task.approval!.id)) {
      assert.ok(task.approval && 'title' in task.approval && task.approval.title && task.approval.detail)
      const {title,detail,id} = task.approval
      assert.ok(title==='Bash' ? detail.endsWith('\nnode verify.mjs') :
        ['Read','Edit'].includes(title) && detail.endsWith('task.txt'),'Unexpected approval request')
      await button('允许本次操作').click()
      approvals.set(id,title)
    }
    if (task && ['failed','cancelled','interrupted','done'].includes(task.status)) break
    await delay(250)
  }
  assert.equal(task?.status,'done',task?.error || 'Desktop task did not complete')
  assert.equal(task.accountId,account.id)
  assert.equal((task as import('../desktop/rows.mts').DecodedTask).verifiedKey,account.identity)
  assert.ok([...approvals.values()].includes('Edit') && [...approvals.values()].includes('Bash'),
    'Expected both the local edit and the verifier command to be approved')
  await files.verifyFiles()
  const calls = task.events.filter(event => event.callId)
  assert.deepEqual(calls.map(event=>[event.kind,event.status]),[
    ['read','completed'],['fileChange','completed'],['command','completed'],
  ])
  assert.equal(calls[2]!.command,'node verify.mjs')
  const result = await snapshot()
  assert.ok(result.messages.some(message=>message.taskId===task.id && message.author==='bot' && message.text.includes('SMOKE_CHECK_OK')))
  assert.ok(!JSON.stringify(result).includes(key!),'A gateway key reached the renderer snapshot')
  console.log('PASS local Read, Edit and Bash receipt; '+approvals.size+' approved requests.')
  const thread=result.nativeThreads.find(row=>row.chatId===task.chatId && row.botId===bot.id)
  assert.ok(thread?.threadId,'The completed chat must have a native Claude session')
  return thread
}

async function sendChat(chatId: string, text: string, expected: string) {
  const before = new Set((await snapshot()).tasks.map(task=>task.id))
  await page.getByRole('textbox',{name:'消息内容',exact:true}).fill(text)
  await button('发送消息').click()
  await expect.poll(async()=>{
    const state=await snapshot()
    const task=state.tasks.find(item=>item.chatId===chatId && !before.has(item.id))
    if (task && ['failed','interrupted','cancelled'].includes(task.status)) throw new Error(task.error || task.status)
    if (task?.status==='approval') throw new Error('Unexpected approval for '+(task.approval && 'title' in task.approval ? task.approval.title : 'question')+' in '+text)
    if (task?.status!=='done') return false
    const replies=state.messages.filter(message=>message.taskId===task.id && message.author==='bot')
    assert.ok(replies.some(message=>message.text.includes(expected)),
      'Missing '+expected+' in model reply to '+text+': '+replies.map(message=>message.text).join(' ').slice(0,160))
    return true
  },{timeout:45000,message:'The model must receive the selected local instructions and conversation history'}).toBe(true)
}

async function verifyLocalSkills(thread: Thread) {
  const actions=await invoke('composerActions',{chatId:thread.chatId,botId:thread.botId,refresh:true})
  assert.ok(actions.activePlugins?.some(plugin=>plugin.id==='line-kit@line-market'),'Desktop must report the enabled, locally installed plugin')
  for (const [label,stage,marker] of [['/line-personal','PERSONAL',personalSkill],['/line-kit:receipt','PLUGIN',pluginSkill]] as const) {
    await button('添加文件或内容').click()
    await page.getByRole('menuitem',{name:new RegExp(label)}).click()
    await expect(button('移除 '+label)).toBeVisible()
    await sendChat(thread.chatId,'LINE_CHECK_'+stage,stage+'-'+receipt(marker))
  }
  console.log('PASS invoked the personal skill and officially installed plugin skill from the chat menu.')
}

async function openOriginalChat(bot: Bot,thread: Thread) {
  await button('首页',page.getByRole('navigation',{name:'主导航'})).click()
  if ((await snapshot()).chats.find(chat=>chat.id===thread.chatId)?.homeBotId===bot.id) {
    await page.locator('[data-bot-id="'+bot.id+'"] .sidebar-bot-heading > .rail-row').click()
  } else await page.locator('[data-chat-id="'+thread.chatId+'"] .thread-row').first().click()
  await expect(page.getByRole('textbox',{name:'消息内容',exact:true})).toBeVisible()
}

async function verifyTerminalBubbles(chatId: string,previous: string[],question: string,answer: string,stage: string,laterIds: string[]) {
  const log=page.getByRole('log',{name:'消息记录'})
  const bubbles=log.locator('article.message').filter({hasText:new RegExp(question+'|'+answer)})
  await expect(bubbles,stage+' must display exactly two terminal bubbles in the original chat').toHaveCount(2,{timeout:12000})
  await expect(bubbles.nth(0)).toHaveClass(/\buser-message\b/)
  await expect(bubbles.nth(0).getByText(question,{exact:true})).toBeVisible()
  await expect(bubbles.nth(1)).toHaveClass(/\bbot-message\b/)
  await expect(bubbles.nth(1).getByText(answer,{exact:true})).toBeVisible()
  const messages=(await snapshot()).messages.filter(message=>message.chatId===chatId)
  assert.deepEqual(messages.slice(0,previous.length).map(message=>message.id),previous,stage+' changed existing chat history')
  const pair=messages.slice(previous.length,previous.length+2)
  assert.deepEqual(pair.map(({author,text})=>[author,text]),[
    ['user',question],['bot',answer],
  ],stage+' must insert only the two genuine terminal messages in their original position')
  assert.deepEqual(messages.slice(previous.length+2).map(message=>message.id),laterIds,stage+' changed or duplicated the later chat turns')
  const ids=pair.map(message=>message.id)
  const rendered=await log.locator('article.message').evaluateAll(rows=>rows.map(row=>row.id))
  assert.deepEqual(rendered,[...previous,...ids,...laterIds].map(id=>'message-'+id),stage+' rendered messages out of order')
  return ids
}

async function verifyContinuation(bot: Bot,thread: Thread) {
  const previous=(await snapshot()).messages.filter(message=>message.chatId===thread.chatId).map(message=>message.id)
  await button('更多聊天操作').click()
  await page.getByRole('menuitem',{name:'打开方式',exact:true}).hover()
  await page.getByRole('menuitem',{name:'在 Claude Code 终端继续',exact:true}).click()
  await expect(page.getByLabel('终端输入',{exact:true})).toBeAttached()
  const terminal=(await snapshot()).chats.find(chat=>chat.openMode==='terminal' && chat.members.includes(bot.id))
  assert.ok(terminal)
  const scope={chatId:terminal.id,botId:bot.id}
  await expect(button('停止智能体终端')).toBeEnabled()
  const session=await invoke('panelAgentStart',scope)
  assert.equal(await realpath(session.cwd),await realpath(thread.cwd))
  const send = (input: string) => invoke('panelTerminalInput',{...scope,id:session.id,input})
  const read = () => invoke('panelTerminalRead',{...scope,id:session.id,offset:0})
  const seen = new Set()
  await expect.poll(async()=>{
    const {output,exited}=await read()
    const text=stripVTControlCharacters(output).replace(/\s+/g,'')
    if (exited) throw new Error('The Claude terminal exited before accepting the history check')
    for(const [id,marker] of [['theme',/Choosethetextstyle|selectatheme|Chooseatheme/i],['security',/Securitynotes:.*PressEntertocontinue/i],['trust',/Yes,Itrust|trustthisfolder/i]] as const) {
      if (!seen.has(id) && marker.test(text)) {
        seen.add(id)
        if (id==='trust' && /❯No,exit/.test(text)) { await send('\x1b[B');await delay(150) }
        await send('\r')
        return false
      }
    }
    return /forshortcuts|bypasspermissions|shift\+tabtocycle/i.test(text)
  },{timeout:30000,message:'The official Claude terminal must be ready'}).toBe(true)
  const question='LINE_CHECK_TERMINAL LINE_TERMINAL_NOTE='+terminalNote
  const answer='TERMINAL-'+receipt('TERMINAL',note,terminalNote)
  await send(question)
  await delay(200)
  await send('\r')
  await expect.poll(async()=> stripVTControlCharacters((await read()).output),{
    timeout:60000,message:'The terminal must receive the original chat marker',
  }).toContain(answer)
  await openOriginalChat(bot,thread)
  let ids
  let laterIds: string[]=[]
  const bubbles=(stage: string)=>verifyTerminalBubbles(thread.chatId,previous,question,answer,stage,laterIds)
  if (previousExecutable) {
    await expect(page.getByRole('log',{name:'消息记录'}).getByText(question,{exact:true})).toHaveCount(0)
  } else {
    ids=await bubbles('Switching back while Claude is still running')
    assert.equal((await read()).exited,false,'Returning to the original chat must keep the terminal alive')
    console.log('PASS the running terminal turn appeared as one user bubble then one assistant bubble in the original chat.')
  }
  await send('/exit')
  await delay(200)
  await send('\r')
  await expect.poll(async()=> (await read()).exited,{timeout:15000}).toBe(true)
  const resumeChat=()=>sendChat(thread.chatId,'LINE_CHECK_RETURN','RETURN-'+receipt('RETURN',note,terminalNote))
  if (previousExecutable) {
    await resumeChat()
    const messages=(await snapshot()).messages.filter(message=>message.chatId===thread.chatId)
    laterIds=messages.slice(previous.length).map(message=>message.id)
    assert.equal(laterIds.length,2,'The old build must save the later original chat turn but omit the earlier terminal turn')
    await app!.close()
    app=null
    executable=process.env.BOTEAM_TEST_EXECUTABLE
    await launch()
    await openOriginalChat(bot,thread)
    ids=await bubbles('First launch after upgrading from the previous build')
    console.log('PASS upgrade recovered the old terminal exchange before the later desktop exchange in the original chat.')
  } else assert.deepEqual(await bubbles('Terminal exit'),ids)
  for (let restart=1;restart<=2;restart++) {
    await app!.close()
    app=null
    await launch()
    await openOriginalChat(bot,thread)
    assert.deepEqual(await bubbles('App restart '+restart),ids)
  }
  console.log('PASS two desktop restarts preserved both message IDs and did not duplicate any chat turns.')
  await resumeChat()
  const resumed=(await snapshot()).nativeThreads.find(row=>row.chatId===thread.chatId && row.botId===bot.id)
  assert.equal(resumed!.threadId,thread.threadId)
  console.log('PASS original chat → official interactive terminal → original chat preserved history and Claude session UUID.')
}

try {
  await mkdir(home)
  await installLocalExtensions()
  await launch()
  const account = await setupConnection()
  assert.equal(account?.model,model)
  const bot = await createBot(account)
  await app!.close()
  app = null
  await launch()
  const state = await snapshot()
  assert.equal(state.accounts.find(a=>a.id===account.id)?.model,model)
  assert.equal(state.bots.find(b=>b.id===bot.id)?.accountId,account.id)
  console.log('PASS wrong key rejected; two models discovered; selected '+model+' and Bot binding survived restart.')
  const thread=await verifyTurn(account,bot)
  await verifyLocalSkills(thread)
  await verifyContinuation(bot,thread)
  assert.deepEqual(errors,[])
} finally {
  try { await app?.close() } finally { await rm(root,{recursive:true,force:true}) }
}
