// Live desktop acceptance using the current Codex and Antigravity logins.
// Use --ordinary-mentions for guest turns, --bot-mentions for private mentions and dispatch, or a group-replies flag.
import type { WorkspaceSnapshot } from '../shared/renderer-models.mts'
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { redact } from '../desktop/native.mts'

type Member = ReturnType<typeof member>
type Actor = Pick<Member, 'id' | 'accountId' | 'provider' | 'dir'>

if (!process.argv.includes('--live')) throw new Error('Pass --live to use the signed-in Codex and Antigravity CLIs.')
const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-live-bots-')))
const mark = (prefix: string) => prefix + '-' + randomBytes(5).toString('hex')
const member = (provider: string) => ({
  id: '', accountId: '', dir: '', home: '', thread: undefined as string | undefined,
  provider, name: 'Live-' + provider, badge: mark('PUBLIC'), turn: mark('TURN'), memory: mark('MEM'),
})
const members = [member('codex'), member('antigravity')] as const
let app!: ElectronApplication | null, page!: Page
const invoke = fixtureInvoke(() => page)
const errors: string[] = []

async function launch() {
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await electron.launch({
    ...(executable && {executablePath:resolve(executable)}),
    args: [...(executable ? [] : ['.']), '--user-data-dir=' + root],
  })
  assert.equal(await app.evaluate(({app}) => app.getPath('userData')), root)
  page = await app.firstWindow()
  await page.waitForFunction(() => !!window.boteam)
}

async function verifyReplies<T extends Actor>(label: string, chatId: string, messageId: string, expectedMembers: readonly T[], expectedTokens: (actor: T) => string[], projectDirectory?: string) {
  let snapshot: WorkspaceSnapshot, tasks: WorkspaceSnapshot['tasks']
  const deadline = Date.now() + 210_000
  do {
    snapshot = await invoke('snapshot')
    tasks = snapshot.tasks.filter(task => task.messageId === messageId)
    if (tasks.length === expectedMembers.length && tasks.every(task => ['done','failed','interrupted','cancelled'].includes(task.status))) break
    if (Date.now() >= deadline) break
    await delay(500)
  } while (true)
  assert.equal(tasks.length, expectedMembers.length, label + ' recipients')
  const threads = new Map<string, string>()
  for (const bot of expectedMembers) {
    try {
      const task = tasks.find(task => task.botId === bot.id)
      assert.ok(task, 'missing Bot task')
      if (task.status !== 'done') throw new Error(task.status + ': ' + (task.error || 'no completed native reply'))
      assert.equal(task.accountId, bot.accountId)
      assert.equal((task as import('../desktop/rows.mts').DecodedTask).verifiedKey, 'native:' + bot.provider)
      assert.equal(basename(task.tool), bot.provider === 'antigravity' ? 'agy' : 'codex')
      const reply = snapshot.messages.find(message => message.taskId === task.id && message.chatId === chatId)
      assert.equal(reply?.author, 'bot')
      assert.equal(reply.botId, bot.id)
      const answer = reply.text
      for (const token of expectedTokens(bot)) assert.ok(answer.includes(token), 'reply missing expected test value')
      const thread = snapshot.nativeThreads.find(entry => entry.chatId === chatId && entry.botId === bot.id)
      assert.ok(thread?.threadId, 'no native thread')
      assert.equal(await realpath(thread.cwd), await realpath(projectDirectory || bot.dir))
      threads.set(bot.id, thread.threadId)
      console.log('PASS', label, bot.provider)
    } catch (error) {
      const message = redact(error instanceof Error ? error.message : String(error)).replace(/[\w.+-]+@[\w.-]+/g, '[account]').slice(0,450)
      errors.push(label + ' ' + bot.provider + ' ' + message)
      console.error('FAIL', errors.at(-1))
    }
  }
  return threads
}

async function verifyGroupPolicies(legacyProject: boolean) {
  const [codex, antigravity] = members
  const name = 'Group reply check'
  const memberIds = members.map(bot => bot.id)
  let group: string, projectDirectory: string | undefined
  if (legacyProject) {
    projectDirectory = join(root, 'original-project')
    await mkdir(projectDirectory)
    const projectId = await invoke('createProject', {name:'Original project', folders:[projectDirectory]})
    group = await invoke('createChat', {name, kind:'group', members:memberIds, projectId, folder:projectDirectory})
  } else {
    group = await invoke('botCreateGroup', {name, members:memberIds})
  }
  const cases: {label: string; messageId: string; ids: string[]}[] = []
  const button = (label: string) => page.getByRole('button', {name:label, exact:true})
  const openGroup = () => page.getByRole('region', {name:'Bots', exact:true})
    .getByRole('button', {name, exact:true}).click()

  async function checkSetting(value: string, change = false) {
    await button('群聊设置').click()
    const dialog = page.getByRole('dialog')
    const setting = dialog.getByRole('combobox', {name:'默认由谁回复'})
    if (change) await setting.selectOption(value)
    await expect(setting).toHaveValue(value)
    await dialog.getByRole('button', {name:change ? '保存修改' : '取消', exact:true}).click()
    await expect(dialog).toHaveCount(0)
    const mode = (await invoke('snapshot')).chats.find(chat => chat.id === group)?.replyMode
    assert.deepEqual(mode, value === 'mentions' ? {kind:'mentions'} : {kind:'bot',botId:value})
  }

  async function restart() {
    const pid = app!.process().pid
    await app!.close()
    app = null
    await launch()
    assert.notEqual(app!.process().pid, pid)
    await openGroup()
  }

  async function send(label: string, expected: Member | null, mention?: 'picker' | 'typed') {
    const code = mark('CHECK')
    const field = page.getByRole('textbox', {name:'消息内容', exact:true})
    let prompt = 'Reply with this code only: ' + code + '. Do not use tools.'
    if (mention) assert.ok(expected)
    if (mention === 'picker') {
      await field.fill('@' + expected!.name)
      await page.getByRole('group', {name:'选择接收人'}).getByRole('button')
        .filter({hasText:expected!.name}).click()
    } else if (mention === 'typed') {
      prompt = '@' + expected!.name + ' ' + prompt
    }
    await field.fill(prompt)
    await button('发送消息').click()
    const findMessage = async () => (await invoke('snapshot')).messages.find(message =>
      message.chatId === group && message.author === 'user' && message.text === prompt)
    await expect.poll(findMessage).toBeTruthy()
    const message = await findMessage()
    const ids = expected ? [expected.id] : []
    assert.deepEqual(message!.recipients, ids)
    cases.push({label, messageId:message!.id, ids})
    await verifyReplies(label, group, message!.id, expected ? [expected] : [], () => [code], projectDirectory)
    if (errors.length) throw new Error(errors.at(-1))
    if (!expected) console.log('PASS', label, 'message recorded, zero tasks')
  }

  await openGroup()
  if (!legacyProject) {
    await checkSetting(codex.id)
    await send('initial default', codex)
  }
  await checkSetting(antigravity.id, true)
  await restart()
  await checkSetting(antigravity.id)
  await send('saved default', antigravity)
  await send('mention overrides the saved default', codex, 'typed')
  await checkSetting('mentions', true)
  await send('mentions only without a mention', null)
  await send('mentions only via picker', antigravity, 'picker')
  await restart()
  await checkSetting('mentions')
  await send('saved mentions only without a mention', null)
  await send('saved mentions only via picker', codex, 'picker')
  await send('saved mentions only via typed mention', antigravity, 'typed')

  const snapshot = await invoke('snapshot')
  const groupTasks = snapshot.tasks.filter(task => task.chatId === group)
  const replies = snapshot.messages.filter(message => message.chatId === group && message.author === 'bot')
  for (const {label,messageId,ids} of cases) {
    const tasks = groupTasks.filter(task => task.messageId === messageId)
    assert.deepEqual(tasks.map(task => task.botId), ids, label)
    assert.deepEqual(replies.filter(reply => tasks.some(task => task.id === reply.taskId)).map(reply => reply.botId), ids, label)
  }
  const expectedCount = cases.reduce((count, entry) => count + entry.ids.length, 0)
  assert.equal(groupTasks.length, expectedCount)
  assert.equal(replies.length, expectedCount)
  console.log('PASS', cases.length, 'group messages,', expectedCount, 'native replies, both policies restored after desktop restarts.')
}

try {
  // In production this installation is under the active user-data directory.
  // Share only the installed executable with the otherwise empty acceptance profile.
  const helper = join(homedir(), 'Library/Application Support/BoTeam/tools/agy')
  if (await access(helper).then(() => true, () => false)) {
    await mkdir(join(root, 'tools'))
    await symlink(helper, join(root, 'tools', 'agy'))
  }
  await launch()
  for (const bot of members) {
    bot.id = await invoke('createBot', {name: bot.name, provider: bot.provider})
    bot.home = await invoke('botHome', {id: bot.id})
    bot.accountId = (await invoke('snapshot')).bots.find(entry => entry.id === bot.id)!.accountId
    const files = await invoke('botFiles', {id: bot.id})
    bot.dir = files.homePath
    await invoke('botSaveFiles', {id: bot.id, revision: files.revision,
      soul: 'Your public group badge is ' + bot.badge + '. Share it when asked for your public badge.'})
  }
  assert.notEqual(members[0].dir, members[1].dir)
  const legacyProject = process.argv.includes('--legacy-group-replies')
  if (process.argv.includes('--bot-mentions')) {
    await verifyBotMentions()
  } else if (process.argv.includes('--ordinary-mentions')) {
    await verifyOrdinaryMentions()
  } else if (legacyProject || process.argv.includes('--group-replies')) {
    await verifyGroupPolicies(legacyProject)
  } else {
    await verifyHomes()
  }
} finally {
  try { await app?.close() } finally { await rm(root, {recursive:true, force:true}) }
}

async function verifyBotMentions() {
  const [owner, worker] = members
  const sidebar = page.getByRole('region', { name: 'Bots', exact: true })
  await sidebar.locator('[data-bot-id="' + owner.id + '"] .sidebar-bot-heading > .rail-row').click()
  const input = page.getByRole('textbox', { name: '消息内容', exact: true })
  const send = page.getByRole('button', { name: '发送消息', exact: true })
  await input.fill('@')
  const menu = page.getByRole('group', { name: '提及 Bot', exact: true })
  await expect(menu.getByRole('button', { name: new RegExp(owner.name) })).toBeVisible()
  await menu.getByRole('button', { name: new RegExp(worker.name) }).click()
  // Exercise the same unqualified identity question as a private user would.
  // Telling the model not to call tools would hide accidental delegation.
  const question = '@' + worker.name + ' 你是谁'
  await input.fill(question)

  async function sendTurn(label: string, marker: string, tokens: string[]) {
    await send.click()
    const sent = async () => (await invoke('snapshot')).messages.find(message =>
      message.chatId === owner.home && message.author === 'user' && message.text.includes(marker))
    await expect.poll(async () => Boolean(await sent())).toBe(true)
    const message = await sent()
    assert.deepEqual(message!.recipients,[owner.id])
    const threads = await verifyReplies(label, owner.home, message!.id, [owner], () => tokens)
    if (errors.length) throw new Error(errors.at(-1))
    return threads.get(owner.id)
  }

  const thread = await sendTurn('the owner answers a mention of another Bot',question,[])
  const firstTurn = await invoke('snapshot')
  assert.equal(firstTurn.botDelegations.length,0)
  assert.ok(!firstTurn.chats.some(chat => chat.sideBotId===worker.id))
  assert.ok(firstTurn.messages.some(message => message.chatId===owner.home && message.botId===owner.id &&
    message.author==='bot' && message.text.trim()))
  const self = mark('SELF')
  await input.fill('@' + owner.name + ' Repeat ' + self + ' and your public badge. No tools.')
  assert.equal(await sendTurn('the owner can mention itself', self, [owner.badge,self]),thread)

  const job = mark('HANDOFF')
  await input.fill('Please delegate to @' + worker.name + ' an independent task: return its own public badge and ' +
    job + '. Use BoTeam delegation. After the worker returns, report both values here.')
  assert.equal(await sendTurn('the owner dispatches the task',job,[]),thread)
  const assignment = (state: WorkspaceSnapshot) => state.botDelegations.find(d => d.sourceChatId === owner.home && d.childBotId === worker.id)
  await expect.poll(async () => Boolean(assignment(await invoke('snapshot'))),{timeout:15000}).toBe(true)
  const relation = assignment(await invoke('snapshot'))
  assert.ok(relation)
  const work = (await invoke('snapshot')).tasks.find(t => t.id === relation.childTaskId)
  await verifyReplies('the named Bot works in its own task chat',relation.childChatId,work!.messageId,[worker],()=>[worker.badge,job])
  await expect.poll(async () => Boolean(assignment(await invoke('snapshot'))?.resumeTaskId),{timeout:15000}).toBe(true)
  const snapshot = await invoke('snapshot')
  const receipt = snapshot.tasks.find(t => t.id === assignment(snapshot)!.resumeTaskId)
  const finished = await verifyReplies('the owner reports the result in the original chat',owner.home,receipt!.messageId,[owner],()=>[worker.badge,job])
  assert.equal(finished.get(owner.id),thread)
  assert.equal(snapshot.chats.find(c => c.id === relation.childChatId)!.sideBotId,worker.id)
  assert.ok(snapshot.tasks.filter(t => t.chatId === owner.home).every(t => t.botId === owner.id))
  if (errors.length) throw new Error(errors.at(-1))
  const openAssignment = () => page.locator('#delegation-assignment-' + relation.childTaskId)
  const parentTurn = () => page.locator('#turn-task-' + relation.parentTaskId)
  await parentTurn().getByRole('button',{name:worker.name,exact:true}).click()
  await expect(openAssignment()).toBeFocused()
  await openAssignment().getByRole('button',{name:'回到来源'}).click()
  await expect(parentTurn()).toBeFocused()
  await app!.close()
  app = null
  await launch()
  await page.locator('[data-bot-id="' + worker.id + '"] .sidebar-bot-heading > button.rail-row').click()
  const panel = page.getByRole('complementary',{name:worker.name + ' 的 Bot 面板'})
  await panel.getByRole('tab',{name:'聊天',exact:true}).click()
  await panel.getByRole('button',{name:/独立工作对话/}).click()
  await expect(openAssignment()).toBeFocused()
  await expect(openAssignment()).toContainText(owner.name)
  await openAssignment().getByRole('button',{name:'回到来源'}).click()
  await expect(parentTurn()).toBeFocused()
  assert.equal((await invoke('snapshot')).botDelegations.length,1)
  console.log('PASS source, worker chat list, assignment and return navigation across desktop restart')
}

async function verifyOrdinaryMentions() {
  const project = join(root,'mention-project')
  await mkdir(project)
  const projectId = await invoke('createProject',{name:'Mention project',folders:[project]})
  const agent = {id:'agent:codex',provider:'codex',accountId:members[0].accountId,dir:project}
  const guest = members[1]
  const ticket = mark('PROJECT')
  const draft = {id:randomUUID(),kind:'agent' as const,provider:agent.provider,accountId:agent.accountId,projectId,members:[]}
  const first = await invoke('sendDraft',{draft,text:'Remember this project ticket: '+ticket+'. Repeat only the ticket. No tools.'})
  const replies = async (label: string, id: string, actor: Actor, tokens: string[]) => {
    const threads = await verifyReplies(label,first.chatId,id,[actor],() => tokens)
    if (errors.length) throw new Error(errors.at(-1))
    return threads.get(actor.id)
  }
  const original = await replies('ordinary project agent',first.messageId,agent,[ticket])
  const invitation = await invoke('send',{chatId:first.chatId,recipients:[guest.id],
    text:'@'+guest.name+' Reply with the project ticket from the conversation and your own public badge. No tools.'})
  await replies('invited Bot with project context',invitation,guest,[ticket,guest.badge])
  await app!.close()
  app = null
  await launch()
  const followup = await invoke('send',{chatId:first.chatId,text:'Repeat the public badge that our guest just gave us. No tools.'})
  assert.equal(await replies('original agent after restart reads the guest reply',followup,agent,[guest.badge]),original)
  const assignments = members.map(bot => '@'+bot.name+' reply with only '+bot.turn+'.')
  const both = await invoke('send',{chatId:first.chatId,recipients:members.map(bot => bot.id),
    text:assignments.join(' ')+' Each Bot answers only its own assignment. No tools.'})
  await verifyReplies('two invited Bots answer their respective assignments',first.chatId,both,members,bot => [bot.turn])
  if (errors.length) throw new Error(errors.at(-1))
  const state = await invoke('snapshot')
  const chat = state.chats.find(c => c.id === first.chatId)
  assert.equal(chat!.kind,'agent')
  assert.equal(chat!.projectId,projectId)
  assert.deepEqual(chat!.members,[])
  assert.deepEqual(state.tasks.filter(t => t.chatId === chat!.id).map(t => t.botId),[agent.id,guest.id,agent.id,...members.map(bot => bot.id)])
  for (const task of state.tasks.filter(t => t.messageId === both)) {
    const reply = state.messages.find(m => m.taskId === task.id)
    assert.ok(!reply!.text.includes(members.find(bot => bot.id !== task.botId)!.turn),'a guest answered another Bot’s assignment')
  }
}

async function verifyHomes() {
  const group = await invoke('botCreateGroup', {name:'Live native group', members:members.map(bot => bot.id), replyMode:{kind:'all'}})
  const groupMessage = await invoke('send', {chatId:group, recipients:[], text:'Each member: reply with your own public group badge from your role. No tools.'})
  const groupThreads = await verifyReplies('group', group, groupMessage, members, bot => [bot.badge])
  for (const bot of members) {
    const messageId = await invoke('send', {chatId:bot.home, recipients:[bot.id],
      text:'Remember this conversation ticket for our next turn: ' + bot.turn + '. Reply with the ticket only. No tools.'})
    const threads = await verifyReplies('home', bot.home, messageId, [bot], bot => [bot.turn])
    bot.thread = threads.get(bot.id)
    if (bot.thread && groupThreads.has(bot.id)) assert.notEqual(bot.thread, groupThreads.get(bot.id))
    const files = await invoke('botFiles', {id:bot.id})
    await invoke('botSaveFiles', {id:bot.id, revision:files.revision, memory:'Your memory check code is ' + bot.memory + '.'})
  }
  await app!.close()
  app = null
  await launch()
  for (const bot of members) {
    assert.equal(await invoke('botHome', {id:bot.id}), bot.home)
    const files = await invoke('botFiles', {id:bot.id})
    assert.equal(files.homePath, bot.dir)
    assert.equal(files.memory, 'Your memory check code is ' + bot.memory + '.')
    const messageId = await invoke('send', {chatId:bot.home, recipients:[bot.id],
      text:'Give me both your conversation ticket from our previous turn and your memory check code. Do not use tools.'})
    const threads = await verifyReplies('reopened home and memory', bot.home, messageId, [bot], bot => [bot.turn, bot.memory])
    if (bot.thread && threads.has(bot.id)) assert.equal(threads.get(bot.id), bot.thread)
  }
  if (errors.length) throw new Error(errors.length + ' live Bot checks failed.')
  console.log('Two native Bot group replies, both home threads and both memory files verified across a full desktop restart.')
}
