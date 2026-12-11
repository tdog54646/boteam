// Exercise automatic memory extraction offline in a disposable desktop profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve, sep } from 'node:path'
import { expect } from '@playwright/test'
import { agentCatalog } from '../desktop/agent-catalog.mjs'
import { Workspace } from '../desktop/workspace.mjs'
import { launchCredentialFixture } from './isolated-credential-storage.mjs'

const root = await realpath(await mkdtemp(join(tmpdir(), 'boteam-bot-auto-memory-')))
const profile = join(root, 'profile'), home = join(root, 'home'), bin = join(home, '.local', 'bin')
const preference = '我喜欢用简短的中文回复。'
const initialEntry = '- [自动记忆] ' + preference
const fixtureEmail = 'memory@example.test'
const fixtureIdentity = JSON.stringify([fixtureEmail,''])
const errors = []
let app, page

// Run the native adapter's real auth-status and print/JSON protocol against
// a deterministic local executable. Its only inputs are the disposable profile
// and the transcript BoTeam actually sends over stdin.
function fixtureClaude(email,preference) {
  const args=process.argv.slice(2)
  if (args.includes('auth') && args.includes('status')) {
    console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email,subscriptionType:'max'}))
    return
  }
  if (!args.includes('--print') || !args.includes('--system-prompt')) process.exit(1)
  const fs=process.getBuiltinModule('node:fs')
  const prompt=args[args.indexOf('--system-prompt')+1]
  const input=JSON.parse(fs.readFileSync(0,'utf8'))
  let result
  if (prompt.startsWith('Distill durable memory')) {
    const candidate=input.candidates.find(item=>item.text===preference)
    result=candidate ? [{op:'learn',ref:candidate.ref}] : []
  } else if (prompt.startsWith('Classify the work') && input.messages.some(item=>item.title==='湿地观鸟导师')) {
    result={voice:'concise'}
  } else if (prompt.startsWith('Review this bot')) {
    result=[]
  } else process.exit(1)
  console.log(JSON.stringify({type:'result',is_error:false,result:JSON.stringify(result)}))
}

async function capture(locator,name) {
  if (!process.env.BOTEAM_MEMORY_SCREENSHOTS) return
  const folder=resolve(process.env.BOTEAM_MEMORY_SCREENSHOTS)
  await mkdir(folder,{recursive:true})
  await locator.screenshot({path:join(folder,name+'.png'),animations:'disabled'})
}

async function seed() {
  await mkdir(bin, {recursive:true})
  const cli='#!'+process.execPath+'\n('+fixtureClaude.toString()+')('+[fixtureEmail,preference].map(value=>JSON.stringify(value)).join(',')+')\n'
  await writeFile(join(bin, 'claude'), cli, {mode:0o700})
  const ws = new Workspace({root:profile, adapters:{}})
  try {
    for (const agent of agentCatalog) if (agent.id !== 'claude')
      await ws.handle('setAgentSettings', {provider:agent.id, enabled:false})
    await ws.handle('setAgentSettings', {defaultAgent:'claude'})
    ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
      'fixture', 'claude', fixtureIdentity, JSON.stringify({status:'ready', source:home, managed:true, bin:join(bin, 'claude')}))
    const id = await ws.handle('createBot', {name:'Cedar', accountId:'fixture'})
    const chatId = await ws.handle('botHome', {id})
    ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      'preference', chatId, 'user', 'Owner', preference, new Date().toISOString(), JSON.stringify([id]))
    await ws.handle('finishOnboarding')
    const files = await ws.handle('botFiles', {id})
    const path = await realpath(join(files.homePath, 'MEMORY.md'))
    assert.ok(path.startsWith(profile + sep), 'Memory must belong to the disposable fixture')
    // Keep this separate from Cedar's single-message extraction and undo checks.
    const soulId = await ws.handle('createBot', {name:'Willow', accountId:'fixture'})
    await ws.handle('botConfigure', {id:soulId, lookAround:{on:false}, tidyUp:{on:false}})
    const soulChat = await ws.handle('botHome', {id:soulId})
    const initial = '# Willow\n\n请保留这段手写说明。\n\n## Never\n\n- 不得代我对外发言。\n'
    const soulFile = await ws.handle('botFiles', {id:soulId})
    await ws.handle('botSaveFiles', {id:soulId, revision:soulFile.revision, soul:initial})
    ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      'soul-role', soulChat, 'user', 'Owner', '你是我的湿地观鸟导师，请帮我辨认鸟类。', new Date().toISOString(), JSON.stringify([soulId]))
    const soulPath = await realpath(join(soulFile.homePath, 'SOUL.md'))
    assert.ok(soulPath.startsWith(profile + sep), 'Soul must belong to the disposable fixture')
    const reviewId = await ws.handle('createBot', {name:'Maple', accountId:'fixture'})
    await ws.handle('botConfigure', {id:reviewId, lookAround:{on:false}, tidyUp:{on:false}})
    const reviewChat = await ws.handle('botHome', {id:reviewId})
    const reviewPath = join(ws.botProfiles.files(reviewId).homePath, 'MEMORY.md')
    const entries = ['请把周报改成中文列表。','把周报整理为中文列表。'].map((text,i)=>({text,id:'review-'+i}))
    for (const row of entries) ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)',
      row.id,reviewChat,'user','Owner',row.text,new Date().toISOString(),JSON.stringify([reviewId]))
    ws.botProfiles.maintenance.memory.propose(reviewId,Date.now(),['周报偏好使用中文列表。','使用中文整理周报。']
      .map(text=>({text,messageIds:entries.map(row=>row.id)})),entries)
    const turnId=await ws.handle('createBot',{name:'Birch',accountId:'fixture'})
    await ws.handle('botConfigure',{id:turnId,lookAround:{on:false},tidyUp:{on:false}})
    const turnChat=await ws.handle('botHome',{id:turnId})
    const doc=ws.botProfiles.files(turnId)
    assert.ok(doc.homePath.startsWith(profile+sep))
    let first=true
    ws.adapters.claude={permissionModes:['default','full'],run:async({emit})=>{
      emit({type:'identity',key:fixtureIdentity,value:'Fixture'})
      emit({type:'session',value:'browser-test-thread'})
      if (!first) { emit({type:'text',value:'继续跟进审查。'}); return }
      first=false
      await writeFile(join(doc.homePath,'MEMORY.md'),doc.memory+'- 后端代码审查由自己完成。\n')
      await writeFile(join(doc.homePath,'memory','roles.md'),'# 分工\n- 后端代码审查由自己完成。\n')
      emit({type:'text',value:'收到分工。'})
    }}
    await ws.handle('send',{chatId:turnChat,recipients:[turnId],text:'你记住如果要审查后端代码，你就要亲自去',permission:'full'})
    await Promise.all([...ws.lanes.values()])
    assert.match(ws.botProfiles.files(turnId).memory,/后端代码审查由自己完成/)
    const current=ws.botProfiles.files(turnId)
    await ws.handle('botSaveFiles',{id:turnId,revision:current.revision,soul:'# Birch\n\n请核对任务。',memory:current.memory+'- 报告用中文。\n'})
    for (const text of ['接下来核对任务','再检查一次']) {
      await ws.handle('send',{chatId:turnChat,recipients:[turnId],text,permission:'full'})
      await Promise.all([...ws.lanes.values()])
    }
    const archiveBot=await ws.handle('createBot',{name:'Pine',accountId:'fixture'})
    await ws.handle('botConfigure',{id:archiveBot,lookAround:{on:false},tidyUp:{on:false}})
    const archivedChat=await ws.handle('botSideChat',{id:archiveBot})
    const archiveFile=ws.botProfiles.files(archiveBot)
    ws.adapters.claude.run=async ({emit})=>{
      emit({type:'identity',key:fixtureIdentity,value:'Fixture'})
      await writeFile(join(archiveFile.homePath,'MEMORY.md'),archiveFile.memory+'- 我习惯使用简体中文。\n')
      emit({type:'text',value:'收到。'})
    }
    await ws.handle('send',{chatId:archivedChat,recipients:[archiveBot],text:'请记住：我习惯使用简体中文。',permission:'full'})
    await Promise.all([...ws.lanes.values()])
    assert.match(ws.botProfiles.files(archiveBot).memory,/简体中文/)
    await ws.handle('setChatArchived',{chatId:archivedChat,archived:true})
    return {archivedChat,turnPath:join(doc.homePath,'MEMORY.md'),turnId,id, path, before:await readFile(path, 'utf8'), soulId, soulPath, initial, reviewId, reviewPath}
  } finally { await ws.close() }
}

async function launch() {
  const executable = process.env.BOTEAM_TEST_EXECUTABLE
  app = await launchCredentialFixture(profile, {
    ...(executable && {executablePath:resolve(executable)}),
    env:{HOME:home, USERPROFILE:home, PATH:[bin, '/usr/bin', '/bin'].join(delimiter),
      ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot']
        .filter(k => process.env[k]).map(k => [k, process.env[k]]))},
  })
  page = await app.firstWindow()
  page.setDefaultTimeout(10000)
  page.on('pageerror', error => errors.push(error.message))
}

async function openTidy(id, name='Cedar') {
  const panel = page.getByRole('complementary', {name:name+' 的 Bot 面板'})
  await page.locator('[data-bot-id="' + id + '"] .sidebar-bot-heading > button.rail-row').click({button:'right'})
  await page.getByRole('menuitem', {name:'Bot 设置…', exact:true}).click()
  await panel.getByRole('tab', {name:'主页', exact:true}).click()
  await panel.locator('.bwt-row').filter({has:page.getByText('记忆维护', {exact:true})}).click()
  const tidy = panel.getByRole('article', {name:name+' · 记忆维护'})
  return {
    tidy,
    auto:tidy.getByRole('switch', {name:'自动提取记忆', exact:true}),
    schedule:tidy.getByRole('switch', {name:'自动运行', exact:true}),
    run:tidy.getByRole('button', {name:'立即运行', exact:true}),
    runs:tidy.locator('.bot-maintenance-history li'),
    changes:tidy.locator('.bot-tidy-row'),
  }
}

async function verifyNoReplay(view, count, path, before) {
  await view.run.click()
  await expect(view.runs).toHaveCount(count)
  await expect(view.runs.first()).toContainText('无需整理')
  await expect(view.changes).toHaveCount(1)
  await expect(view.changes).toContainText('已撤销')
  await view.tidy.getByRole('button',{name:'查看历史',exact:true}).click()
  await expect(view.changes).toHaveCount(2)
  await expect(view.changes.first()).toContainText('已撤销之前的变更')
  await expect(view.changes.last()).toContainText('已撤销')
  await view.tidy.getByRole('button',{name:'收起历史',exact:true}).click()
  assert.equal(await readFile(path, 'utf8'), before)
}

async function verifySoul(id, path, initial) {
  await page.locator('[data-bot-id="' + id + '"] .sidebar-bot-heading > button.rail-row').click({button:'right'})
  await page.getByRole('menuitem', {name:'Bot 设置…', exact:true}).click()
  const panel = page.getByRole('complementary', {name:'Willow 的 Bot 面板'})
  await panel.getByRole('button', {name:'灵魂', exact:true}).click()
  const editor = panel.getByRole('article', {name:'Willow · 灵魂'})
  const text = editor.getByRole('textbox', {name:'SOUL.md', exact:true})
  const suggest = editor.getByRole('button', {name:'根据私聊生成建议', exact:true})
  const save = editor.getByRole('button', {name:'保存', exact:true})
  await expect(editor.locator('.bot-soul-reader h1')).toHaveText('Willow')
  await editor.locator('.bot-soul-reader').dblclick()
  await expect(text).toHaveValue(initial)
  await suggest.click()
  await expect(text).toHaveValue(/湿地观鸟导师/)
  await expect(save).toBeEnabled()
  assert.equal(await readFile(path, 'utf8'), initial)
  await editor.getByRole('button', {name:'还原原文', exact:true}).click()
  await expect(text).toHaveValue(initial)
  await expect(save).toBeDisabled()
  assert.equal(await readFile(path, 'utf8'), initial)
  await suggest.click()
  await expect(text).toHaveValue(/湿地观鸟导师/)
  const draft = await text.inputValue()
  assert.match(draft,/先给结论和下一步/)
  assert.match(draft, /请保留这段手写说明。/)
  assert.ok(draft.endsWith(initial.slice(initial.indexOf('## Never'))))
  await save.click()
  await expect.poll(() => readFile(path, 'utf8')).toBe(draft)
  await expect(suggest).toBeEnabled()
  await expect(save).toBeDisabled()
  const revised=draft.replace('## Never','## How I work\n\n- 用简短的中文回答，先给结论，再说明依据。\n- 观察记录按日期保存在 `notes/`。\n\n## Never')
  await text.fill(revised)
  await text.press('Escape')
  await expect.poll(() => readFile(path,'utf8')).toBe(revised)
  await expect(editor.locator('.soul-top')).toContainText('已保存')
  await expect(editor.locator('.bot-soul-reader')).toContainText('观察记录')
  await capture(panel,'soul')
  await editor.getByRole('tab',{name:'编辑'}).click()
  await text.fill('本地草稿')
  await writeFile(path,revised+'\n新版本')
  await text.press('Escape')
  await expect(editor.getByRole('alert')).toContainText('其他位置')
  assert.equal(await readFile(path,'utf8'),revised+'\n新版本')
  await expect(text).toHaveValue('本地草稿')
  await editor.getByRole('button',{name:'使用磁盘版本'}).click()
  await expect(text).toHaveValue(revised+'\n新版本')
  await editor.getByRole('button',{name:'作为文件打开'}).click()
  await expect(panel.locator('.wp-tool-title')).toContainText('SOUL.md')
  await expect(panel.locator('.wp-scroll')).toContainText('新版本')
  console.log('Passed Soul Markdown reading, double-click edit, Escape save, disk conflict and open as file.')
}

try {
  const {archivedChat,turnId,turnPath,id, path, before, soulId, soulPath, initial, reviewId, reviewPath} = await seed()
  await launch()
  let view = await openTidy(id)
  await expect(view.auto).toBeChecked()
  await expect(view.schedule).toBeChecked()
  await view.run.click()
  await expect(view.runs.first()).toContainText('1 条记忆变更')
  await expect(view.runs.first()).toContainText('手动')
  await expect(view.changes).toHaveCount(1)
  const learned = await readFile(path, 'utf8')
  assert.deepEqual(learned.split(/\r?\n/).filter(line => line.includes(preference)), [initialEntry])
  await view.tidy.getByRole('button', {name:/编辑记忆.*MEMORY\.md/}).click()
  await expect(page.locator('.memory-text').filter({hasText:preference})).toBeVisible()
  const tidyLink=page.locator('.bot-tidy-note button').filter({hasText:'1 项更改'})
  await expect(tidyLink).toHaveCount(1)
  await tidyLink.click()
  await expect(page.locator('.memory-change [aria-expanded=true]')).toContainText('整理了 1 行')
  await expect(page.locator('.memory-lines ins')).toHaveText(preference)
  await capture(page.locator('.bot-workbench'),'memory-tidy')
  await capture(page.locator('.bot-tidy-note').first(),'tidy-receipt')
  view = await openTidy(id)
  await view.changes.click()
  const details = page.getByRole('dialog', {name:'记忆整理详情'})
  await expect(details.getByRole('heading', {name:'自动提取的记忆'})).toBeVisible()
  await expect(details.getByRole('listitem')).toHaveText(preference)
  await details.locator('.bot-memory-proof summary').click()
  await expect(details.locator('blockquote')).toContainText(preference)
  const undo = details.getByRole('button', {name:'撤销本次整理'})
  await undo.click()
  await expect(details).toContainText('已撤销本次整理。')
  await expect(undo).toBeDisabled()
  await details.getByRole('button', {name:'完成', exact:true}).click()
  await expect(view.changes).toContainText('已撤销')
  assert.equal(await readFile(path, 'utf8'), before)
  await verifyNoReplay(view, 2, path, before)

  // Check persistence independently of the scheduled-run switch and any in-memory renderer state.
  await view.auto.click()
  await expect(view.auto).not.toBeChecked()
  await expect(view.schedule).toBeChecked()
  await app.close()
  app = null
  await launch()
  view = await openTidy(id)
  await expect(view.auto).toHaveAttribute('aria-checked', 'false')
  await expect(view.schedule).toBeChecked()
  await view.auto.click()
  await expect(view.auto).toBeChecked()
  await page.reload()
  view = await openTidy(id)
  await expect(view.auto).toBeChecked()
  await verifyNoReplay(view, 3, path, before)
  await view.tidy.getByRole('button',{name:'重新检查最近 100 条',exact:true}).click()
  await expect(view.runs.first()).toContainText('重新检查')
  await expect(view.changes).toHaveCount(1)
  assert.equal(await readFile(path,'utf8'),before)
  await verifySoul(soulId, soulPath, initial)
  assert.equal(await readFile(path, 'utf8'), before)
  const review = await openTidy(reviewId,'Maple')
  const suggestions = review.tidy.locator('.bot-memory-proposal')
  await expect(suggestions).toHaveCount(2)
  const keep = suggestions.filter({hasText:'周报偏好使用中文列表。'})
  await keep.locator('summary').click()
  await expect(keep.locator('blockquote')).toHaveCount(2)
  await suggestions.filter({hasText:'使用中文整理周报。'}).getByRole('button',{name:'忽略',exact:true}).click()
  await expect(suggestions).toHaveCount(1)
  assert.doesNotMatch(await readFile(reviewPath,'utf8'),/周报/)
  await keep.getByRole('button',{name:'记住',exact:true}).click()
  await expect(suggestions).toHaveCount(0)
  await expect(review.changes).toContainText('已确认的建议')
  assert.match(await readFile(reviewPath,'utf8'),/周报偏好使用中文列表。/)
  assert.doesNotMatch(await readFile(reviewPath,'utf8'),/使用中文整理周报。/)
  await page.locator('[data-bot-id="'+turnId+'"] .sidebar-bot-heading > button.rail-row').click()
  const notice=page.locator('.bot-context-note')
  await expect(notice).toHaveCount(1)
  await expect(notice).toContainText('已应用更新后的灵魂 · 记忆已在此聊天之外编辑')
  await capture(notice,'chat-update')
  await notice.getByRole('button').click()
  await expect(page.locator('.bot-settings-crumb')).toContainText('设置')
  const receipt=page.locator('details.memory-receipt').filter({hasText:'记忆已更新'})
  await expect(receipt.locator('summary')).toContainText('新增 1 条')
  await receipt.locator('summary').click()
  await expect(receipt).toContainText('后端代码审查由自己完成。')
  await expect(receipt).toContainText('memory/roles.md')
  await receipt.getByRole('button',{name:'查看记忆'}).click()
  const panel=page.getByRole('complementary',{name:'Birch 的 Bot 面板'})
  const memory=panel.locator('.bot-memory-page')
  const facts=memory.locator('.memory-text')
  await expect(facts.filter({hasText:'后端代码审查由自己完成'})).toHaveCount(1)
  const fact=memory.getByRole('textbox',{name:'新记忆',exact:true})
  const quick=memory.getByRole('button',{name:'保存',exact:true})
  const history=memory.getByRole('tab',{name:'历史记录'})
  const known=memory.getByRole('tab',{name:/它知道的事/})
  const count=await facts.count()
  const entry='验收使用独立测试目录。'
  await fact.fill(entry)
  await quick.click()
  await expect(facts).toHaveCount(count+1)
  await expect(known.locator('span')).toHaveText(String(count+1))
  const disk=()=>readFile(turnPath,'utf8')
  const physical=(await disk()).trimEnd().split(/\r?\n/).length
  await expect(memory.locator('.memory-file-bar')).toContainText(physical+' / 200 行')
  await fact.fill(entry)
  await fact.press('Enter')
  await expect(memory.getByRole('status')).toHaveText('这条记忆已存在。')
  assert.equal((await disk()).split(entry).length,2)
  await history.click()
  const changes=memory.locator('.memory-change')
  await expect(changes.first()).toContainText('已添加：'+entry)
  await expect(changes.first()).toContainText('你，在设置中')
  await capture(panel,'memory-history')
  await known.click()
  const row=value=>memory.locator('.memory-fact').filter({hasText:value})
  const original=row(entry)
  // The isolated Electron window can be inactive. Keyboard and pointer users
  // must both be able to reveal the controls and click them.
  await original.hover()
  await original.getByRole('button',{name:'编辑',exact:true}).focus()
  await expect(original.locator('.memory-options')).toHaveCSS('opacity','1')
  await capture(panel,'memory-facts')
  await original.getByRole('button',{name:'编辑',exact:true}).click()
  const edit=memory.getByRole('textbox',{name:'编辑记忆',exact:true})
  await edit.fill('这是未保存草稿')
  await edit.press('Escape')
  assert.ok((await disk()).includes(entry))
  await facts.filter({hasText:entry}).click()
  const changed='验收使用全新的临时目录。'
  await edit.fill(changed)
  await edit.press('Enter')
  await expect(row(changed)).toHaveCount(1)
  assert.ok((await disk()).includes(changed))
  await history.click()
  await expect(changes.first()).toContainText('已编辑：'+changed)
  await changes.first().getByRole('button').first().click()
  await expect(changes.first().locator('del')).toHaveText(entry)
  await expect(changes.first().locator('ins')).toHaveText(changed)
  await capture(panel,'memory-diff')
  await known.click()
  await row(changed).getByRole('button',{name:'忘记'}).focus()
  await row(changed).getByRole('button',{name:'忘记'}).click()
  await expect(row(changed)).toHaveCount(0)
  assert.ok(!(await disk()).includes(changed))
  await history.click()
  await expect(changes.first()).toContainText('已忘记：'+changed)
  await changes.first().getByRole('button').first().click()
  await changes.first().getByRole('button',{name:'撤销',exact:true}).click()
  await expect(changes.first()).toContainText('已撤销')
  await known.click()
  await expect(row(changed)).toHaveCount(1)
  assert.ok((await disk()).includes(changed))
  const externalSave=line=>page.evaluate(async({id,line})=>{
    const {memory,revision}=await window.boteam.invoke('botFiles',{id})
    await window.boteam.invoke('botSaveFiles',{id,revision,memory:memory+'- '+line+'\n'})
  },{id:turnId,line})
  await externalSave('第一处修改')
  await expect(row('第一处修改')).toHaveCount(1)
  await facts.filter({hasText:changed}).click()
  await edit.fill('尚未保存的编辑')
  await expect(fact).toBeDisabled()
  await externalSave('第二处修改')
  await expect(memory.getByText(/文件已更新，保留了你的草稿/)).toBeVisible()
  await expect(edit).toHaveValue('尚未保存的编辑')
  await memory.getByRole('button',{name:'取消',exact:true}).click()
  await expect(row('第二处修改')).toHaveCount(1)
  await expect(row(changed)).toHaveCount(1)
  await externalSave('密码是 FIXTURE_HIDDEN')
  const protectedRow=row('FIXTURE_HIDDEN')
  await protectedRow.getByRole('button',{name:'忘记'}).focus()
  await protectedRow.getByRole('button',{name:'忘记'}).click()
  await expect(protectedRow.getByRole('alert')).toContainText('无法撤销')
  await protectedRow.getByRole('button',{name:'取消'}).click()
  await expect(protectedRow).toHaveCount(1)
  await protectedRow.getByRole('button',{name:'忘记'}).focus()
  await protectedRow.getByRole('button',{name:'忘记'}).click()
  await protectedRow.getByRole('button',{name:'确认忘记'}).click()
  await expect(protectedRow).toHaveCount(0)
  await history.click()
  await expect(changes.first()).toContainText('无法撤销')
  await expect(memory).not.toContainText('FIXTURE_HIDDEN')
  await known.click()
  await fact.fill('切换页面时写入')
  await history.click()
  await expect(changes.first()).toContainText('切换页面时写入')
  await known.click()
  await expect(row('切换页面时写入')).toHaveCount(1)
  await memory.getByRole('button',{name:'作为文件打开'}).click()
  await expect(panel.locator('.wp-tool-title')).toContainText('MEMORY.md')
  await expect(panel.locator('.wp-scroll')).toContainText('第二处修改')
  await app.close()
  app=null
  await launch()
  await page.locator('[data-bot-id="'+turnId+'"] .sidebar-bot-heading > button.rail-row').click({button:'right'})
  await page.getByRole('menuitem',{name:'Bot 设置…',exact:true}).click()
  const reopened=page.getByRole('complementary',{name:'Birch 的 Bot 面板'})
  await reopened.getByRole('button',{name:/^记忆\s*1 个文件/}).click()
  await expect(reopened.locator('.memory-text').filter({hasText:changed})).toHaveCount(1)
  await expect(reopened.locator('.memory-text').filter({hasText:'第二处修改'})).toHaveCount(1)
  await reopened.getByRole('textbox',{name:'新记忆'}).fill('退出页面时写入')
  await reopened.getByRole('button',{name:'返回',exact:true}).click()
  await expect.poll(disk).toContain('退出页面时写入')
  await expect(page.locator('.bot-context-note')).toHaveCount(1)
  await page.evaluate(id=>localStorage.setItem('boteam:page',id),archivedChat)
  await page.reload()
  await expect(page.locator('.archived-composer')).toBeVisible()
  const archivedReceipt=page.locator('details.memory-receipt')
  await archivedReceipt.locator('summary').click()
  await archivedReceipt.getByRole('button',{name:'查看记忆'}).click()
  const pine=page.getByRole('complementary',{name:'Pine 的 Bot 面板'})
  await expect(pine.locator('.bot-memory-page')).toContainText('简体中文')
  console.log('Passed opening the correct Bot from an archived private memory receipt.')
  console.log('Passed protected removal, history redaction and save on tab and page changes.')
  console.log('Passed combined update and tidy notices, receipt deep links, quick add, edit, cancel, delete, history, diff, undo, disk conflict, file view and restart.')
  assert.deepEqual(errors, [])
  console.log('Passed automatic memory defaults, extraction through the isolated model CLI, file review, undo, persistence, repeat run, Soul preview, restore and save, and suggestion sources, dismissal and confirmation.')
} finally {
  try { await app?.close() } finally { await rm(root, {recursive:true, force:true}) }
}
