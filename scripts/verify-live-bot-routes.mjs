// Live desktop acceptance using the current Codex and Antigravity logins.
// Pass --group-replies or --legacy-group-replies to exercise the group settings UI.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { access, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { _electron as electron, expect } from '@playwright/test'
import { redact } from '../desktop/native.mjs'

if (!process.argv.includes('--live')) throw new Error('Pass --live to use the signed-in Codex and Antigravity CLIs.')
const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-live-bots-')))
const mark = prefix => prefix + '-' + randomBytes(5).toString('hex')
const members = ['codex', 'antigravity'].map(provider => ({
  provider, name: 'Live-' + provider, badge: mark('PUBLIC'), turn: mark('TURN'), memory: mark('MEM'),
}))
let app, page
const invoke = (method, payload = {}) =>
  page.evaluate(([method, payload]) => window.boteam.invoke(method, payload), [method, payload])
const errors = []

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

async function verifyReplies(label, chatId, messageId, expectedMembers, expectedTokens, projectDirectory) {
  let snapshot, tasks
  const deadline = Date.now() + 210_000
  do {
    snapshot = await invoke('snapshot')
    tasks = snapshot.tasks.filter(task => task.messageId === messageId)
    if (tasks.length === expectedMembers.length && tasks.every(task => ['done','failed','interrupted','cancelled'].includes(task.status))) break
    if (Date.now() >= deadline) break
    await delay(500)
  } while (true)
  assert.equal(tasks.length, expectedMembers.length, label + ' recipients')
  const threads = new Map()
  for (const bot of expectedMembers) {
    try {
      const task = tasks.find(task => task.botId === bot.id)
      assert.ok(task, 'missing Bot task')
      if (task.status !== 'done') throw new Error(task.status + ': ' + (task.error || 'no completed native reply'))
      assert.equal(task.accountId, bot.accountId)
      assert.equal(task.verifiedKey, 'native:' + bot.provider)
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
      const message = redact(error.message).replace(/[\w.+-]+@[\w.-]+/g, '[account]').slice(0,450)
      errors.push(label + ' ' + bot.provider + ' ' + message)
      console.error('FAIL', errors.at(-1))
    }
  }
  return threads
}

async function verifyGroupPolicies(legacyProject) {
  const [codex, antigravity] = members
  const name = 'Group reply check'
  const memberIds = members.map(bot => bot.id)
  let group, projectDirectory
  if (legacyProject) {
    projectDirectory = join(root, 'original-project')
    await mkdir(projectDirectory)
    const projectId = await invoke('createProject', {name:'Original project', folders:[projectDirectory]})
    group = await invoke('createChat', {name, kind:'group', members:memberIds, projectId, folder:projectDirectory})
  } else {
    group = await invoke('botCreateGroup', {name, members:memberIds})
  }
  const cases = []
  const button = label => page.getByRole('button', {name:label, exact:true})
  const openGroup = () => page.getByRole('region', {name:'Bots', exact:true})
    .getByRole('button', {name, exact:true}).click()

  async function checkSetting(value, change = false) {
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
    const pid = app.process().pid
    await app.close()
    app = null
    await launch()
    assert.notEqual(app.process().pid, pid)
    await openGroup()
  }

  async function send(label, expected, mention) {
    const code = mark('CHECK')
    const field = page.getByRole('textbox', {name:'消息内容', exact:true})
    let prompt = 'Reply with this code only: ' + code + '. Do not use tools.'
    if (mention === 'picker') {
      await field.fill('@' + expected.name)
      await page.getByRole('group', {name:'选择接收人'}).getByRole('button')
        .filter({hasText:expected.name}).click()
    } else if (mention === 'typed') {
      prompt = '@' + expected.name + ' ' + prompt
    }
    await field.fill(prompt)
    await button('发送消息').click()
    const findMessage = async () => (await invoke('snapshot')).messages.find(message =>
      message.chatId === group && message.author === 'user' && message.text === prompt)
    await expect.poll(findMessage).toBeTruthy()
    const message = await findMessage()
    const ids = expected ? [expected.id] : []
    assert.deepEqual(message.recipients, ids)
    cases.push({label, messageId:message.id, ids})
    await verifyReplies(label, group, message.id, expected ? [expected] : [], () => [code], projectDirectory)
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
    bot.accountId = (await invoke('snapshot')).bots.find(entry => entry.id === bot.id).accountId
    const files = await invoke('botFiles', {id: bot.id})
    bot.dir = files.homePath
    await invoke('botSaveFiles', {id: bot.id, revision: files.revision,
      soul: 'Your public group badge is ' + bot.badge + '. Share it when asked for your public badge.'})
  }
  assert.notEqual(members[0].dir, members[1].dir)
  const legacyProject = process.argv.includes('--legacy-group-replies')
  if (legacyProject || process.argv.includes('--group-replies')) {
    await verifyGroupPolicies(legacyProject)
  } else {
    await verifyHomes()
  }
} finally {
  try { await app?.close() } finally { await rm(root, {recursive:true, force:true}) }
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
  await app.close()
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
