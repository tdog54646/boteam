// Run after npm run build: node scripts/verify-composer-ui.mts [--screenshot path.png] [--picker-screenshots dir] [--menu-screenshots dir].
// The real desktop IPC and database run against an isolated directory. Adapters below are local fixtures.
import type { AccountRequest, AgentModel, AgentScope, AgentTask, ForkRequest, GoalRequest } from '../desktop/adapters/types.mts'
import type { ElectronApplication, Locator, Page } from '@playwright/test'
import { loadDesktop } from './desktop-runtime.mts'
import { isRecord } from '../shared/guards.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as waitForCatalog } from 'node:timers/promises'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

type FixtureTask = Omit<AgentTask, 'attachments'> & {bot: {id: string; name: string}; attachments: {name: string; path: string; mimeType: string}[]}
type Catalog = {models: AgentModel[]; defaultModel?: string; defaultEffort?: string}
type CatalogChange = {catalog?: Catalog; error?: string | null; paused?: boolean}
type CommandRead = {chatId?: string; botId: string; inProject: boolean}
type CommandChange = {errorChat?: string | null; errorProject?: boolean; teamwork?: boolean; holdFailure?: boolean}
type CatalogFixture = (change?: CatalogChange) => Promise<Record<string, number>>
type CommandFixture = (change?: CommandChange) => Promise<CommandRead[]>
declare global {
  namespace Electron {
    interface App {
      holdDraftReply(hold: boolean): void
      fixtureCommands(change: CommandChange): CommandRead[]
      fixtureModelCatalog(change: CatalogChange): Record<string, number>
    }
  }
}

const groupId = 'design-review'
const first = 'implementation'
const second = 'writing'
const third = 'research'
const project = '工作台设计评审'
const commandProject = '原生命令验收项目'
const commandDirectory = 'native-command-fixture'
const commandError = '测试 CLI 暂时无法读取命令目录'
const noteName = '评审清单.md'
const folderName = '设计备注'
const noteText = '# 评审清单\n检查输入框的键盘操作和窄窗口布局。'
const planPrompt = '请确认这次界面评审的计划。'
const firstDraftMessage = '请在只读模式下检查日志。'
const planQuestions = [
  { id: 'platform', question: '优先复核哪个平台？', options: [{label:'桌面端',description:'先检查桌面窗口'},{label:'移动端'}] },
  { id: 'scope', question: '希望怎样验收？', isOther:true, options:[{label:'使用默认清单'}] },
]
const stamp = () => new Date().toISOString()
const levels = ['low', 'medium', 'high'].map(id => ({ id, label: id[0]!.toUpperCase() + id.slice(1) }))
const codexCatalog: Required<Catalog> = process.env.BOTEAM_TEST_CODEX_CATALOG
  ? JSON.parse(await readFile(process.env.BOTEAM_TEST_CODEX_CATALOG, 'utf8'))
  : {
      defaultModel: 'gpt-5.4', defaultEffort: 'high',
      models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: levels, defaultEffort: 'medium' }],
    }
const claudeCatalog = {
  defaultModel: 'sonnet', defaultEffort: 'medium',
  models: [
    { id: 'sonnet', label: 'Sonnet', efforts: levels, defaultEffort: 'medium' },
    { id: 'single', label: 'Single level', efforts: [{ id: 'fixed', label: 'Fixed' }] },
    { id: 'basic', label: 'Basic', efforts: [] },
  ],
}

async function launchFixtureMain() {
  const { app, dialog, nativeTheme } = await import('electron')
  const { Workspace } = await loadDesktop('workspace')
  const { Accounts } = await loadDesktop('accounts')
  Accounts.prototype.locateSystem = async function(provider) {
    const root = (this.workspace as import('../desktop/workspace.mts').Workspace).root
    return {bin:provider === 'codex' ? join(root,'fixture-codex') : null,source:root,appInstalled:false}
  }
  const original = Workspace.prototype.handle
  let draftReply: PromiseWithResolvers<void> | null
  app.holdDraftReply = hold => {
    if (hold) draftReply = Promise.withResolvers<void>()
    else { draftReply?.resolve(); draftReply = null }
  }
  const { codexCommands } = await loadDesktop('adapters/codex-slash')
  const { sessionSlashCommands } = await loadDesktop('adapters/antigravity-actions')
  const goals = new Map()
  const commandReads: CommandRead[] = []
  let failingChat: string | null = null, failingProject = false, failedReadGate: PromiseWithResolvers<void> | null
  let teamworkAvailable = true
  app.fixtureCommands = ({ errorChat, errorProject, teamwork, holdFailure }) => {
    if (errorChat !== undefined) failingChat = errorChat
    if (errorProject !== undefined) failingProject = errorProject
    if (teamwork !== undefined) teamworkAvailable = teamwork
    if (holdFailure === true) failedReadGate = Promise.withResolvers<void>()
    if (holdFailure === false) { failedReadGate?.resolve(); failedReadGate = null }
    return commandReads
  }
  const modelReads: Record<string, number> = {}
  let liveCodexCatalog: Catalog = codexCatalog
  let catalogError: string | null, catalogGate: PromiseWithResolvers<void> | null
  app.fixtureModelCatalog = ({ catalog, error, paused }) => {
    if (catalog) liveCodexCatalog = catalog
    if (error !== undefined) catalogError = error
    if (paused === true) catalogGate = Promise.withResolvers<void>()
    if (paused === false) { catalogGate?.resolve(); catalogGate = null }
    return modelReads
  }
  let cancelledQuestions = 0
  const consultations=new Set<string>()
  const reviews=new Map<string,string>()
  function adapter(provider: string) {
    const codex = provider === 'codex'
    return {
      managerTools:true,
      permissionModes: codex ? ['default','auto-review','read-only','full'] : ['default','plan'],
      async composerActions({ chatId, bot, cwd }: AgentScope) {
        const inProject = basename(cwd) === commandDirectory
        commandReads.push({ chatId, botId: bot.id!, inProject })
        if (codex) await waitForCatalog(220)
        if ((chatId && chatId === failingChat) || (inProject && failingProject)) {
          if (failedReadGate) await failedReadGate.promise
          throw new Error(commandError)
        }
        const slashCommands = codex ? codexCommands(new Set([
          'mcpServerStatus/list', 'account/rateLimits/read', 'thread/compact/start', 'review/start',
          'model/list', 'thread/start', 'thread/read', 'thread/fork', 'collaborationMode/list', 'thread/goal/set', 'skills/list',
        ]), { plan:true, goal:true, extensions:[{id:'skill-review', label:'代码审查', kind:'skill'}] }) : provider === 'claude'
          ? [{name:'summarize',description:'Summarize the selected passage',action:'prompt',argumentHint:'文章'},
             {name:'context',description:'Inspect context usage',action:'context'}]
          : sessionSlashCommands([{name:'plan',description:'Plan carefully before executing a task.'},
              {name:'goal',description:'Run until the specified goal is completely finished.'},
              ...(teamworkAvailable ? [{name:'teamwork',description:'Invoke a team of agents to tackle large projects.',input:{hint:'任务'}}] : [])], true)
        if (codex && inProject) slashCommands.push({ name:'project-check', description:'检查此项目', action:'prompt' })
        return { slashCommands, plan: true, goal: codex, autoReview: codex, ...(codex ? {} : {note:'部分原生功能列表当前不可用。'}), extensions: codex ? [
          { id: 'app-mail', kind: 'app', label: 'Outlook Email', description: 'Triage Outlook inboxes' },
          { id: 'plugin-design', kind: 'plugin', label: 'Figma', description: 'Create designs, ship to code' },
          { id: 'plugin-work', kind: 'plugin', label: 'Superpowers', description: 'Planning, TDD, and debugging' },
          { id: 'skill-review', kind: 'skill', label: '代码审查', description: '检查实现与需求' },
        ] : [] }
      },
      async forkChat({ bot, account, threadId, chatId }: AgentScope, { destinationChatId }: ForkRequest) {
        assert.deepEqual([bot.id,account.id,threadId,chatId],[first,'account-'+first,'fixture-engineering','engineering-chat'])
        return {threadId:'fixture-branch-'+destinationChatId}
      },
      async slashInfo(_scope: AgentScope, {name}: {name: string}) {
        assert.equal(name, 'mcp')
        return {title:'MCP 服务器',lines:['设计工具 · 3 个工具']}
      },
      async threadGoal({ action, objective, status, onSession, threadId, chatId }: GoalRequest) {
        threadId ||= 'fixture-' + chatId
        if (action !== 'get') onSession!(threadId)
        if (action === 'set') goals.set(threadId,{ objective,status })
        if (action === 'clear') goals.delete(threadId)
        return { threadId, goal: goals.get(threadId) || null }
      },
      async options({ account }: AccountRequest) {
        modelReads[account.id] = (modelReads[account.id] || 0) + 1
        if (!codex) return claudeCatalog
        if (catalogGate) await catalogGate.promise
        if (catalogError) throw new Error(catalogError)
        return liveCodexCatalog
      },
      async quota() {
        const windows = [{ minutes: 10080, remainingPercent: 67, resetsAt: Date.now() + 4 * 86400_000 }]
        if (codex) windows.push({ minutes: 300, remainingPercent: 82, resetsAt: Date.now() + 2 * 3600_000 })
        return { scope: 'account', windows }
      },
      async run({ account, bot, chatId, emit, attachments, extensionIds, permission, planMode, goalObjective, ask, prompt, slashCommand, signal, reviewDelegation, workerTools, onSteer, threadId }: FixtureTask) {
        emit({ type: 'identity', value: account.identity, key: account.identity })
        // Default collaboration adds manager instructions before the user's message.
        const message = prompt.split('\n').at(-1)
        if (message === '开始核对本轮明细') {
          await emit({type:'session',value:threadId || 'quote-'+chatId+'-'+bot.id})
          const finish=Promise.withResolvers<void>()
          assert.ok(onSteer)
          onSteer(async text=>{
            if(text==='错过的指令') throw new Error('本轮暂时无法补充')
            assert.equal(text,'本轮排除退款订单')
            setTimeout(finish.resolve,100)
          })
          signal.addEventListener('abort',()=>finish.resolve(),{once:true})
          await finish.promise
          throw new Error('模拟上一轮失败')
        }
        if(message==='检查更正后的明细') {
          await emit({type:'text',value:'队列已按修改后的内容执行。'})
          return
        }
        if (message === '打开选区验收图片') {
          emit({type:'text', value:'[color-blocks.png](color-blocks.png)'})
          return
        }
        const groupReview = chatId === groupId && prompt.includes('群聊审阅截图')
        if (attachments.length && (groupReview || /检查(红色|蓝色)区域/.test(prompt))) {
          const {nativeImage} = await import('electron')
          assert.equal(attachments.length, 1)
          const image = nativeImage.createFromBuffer(await readFile(attachments[0]!.path))
          const {width, height} = image.getSize()
          assert.ok(width > 4 && width < 75 && height > 4 && height < 95, 'Only cropped pixels reach the adapter')
          const useRed = groupReview || (prompt.includes('检查红色区域') && chatId === 'engineering-chat')
          const [b,g,r] = image.toBitmap().subarray((Math.floor(height / 2) * width + Math.floor(width / 2)) * 4)
          assert.equal(g, 0)
          assert.deepEqual([r,b], useRed ? [255,0] : [0,255])
          if (groupReview) {
            assert.ok([first, second].includes(bot.id), 'Quoted names must not add recipients')
            assert.match(prompt, /额度圆环在聚焦时/)
            assert.match(prompt, /评审清单\.md[\s\S]*检查输入框的键盘操作/)
            assert.match(prompt, /只核对 @研究助手 这个称呼/)
            emit({type:'text',value:bot.name + '已收到群聊选区和红色裁图。'})
          } else {
            emit({type:'text',value:useRed ? '主聊天收到红色裁图。' : '侧聊收到蓝色裁图。'})
          }
          return
        }
        if (chatId === 'engineering-chat' && prompt.includes('评论：核对这一处')) {
          emit({ type: 'text', value: '已收到所选文本和评论。' })
          return
        }
        if (prompt.includes('侧聊待处理验收')) {
          assert.notEqual(chatId,'engineering-chat')
          const answer=await ask!([{id:'one',question:'私有侧聊问题',options:[{label:'了解'}]}])
          assert.equal(answer && answer.one?.answers[0],'了解')
          emit({type:'text',value:'侧聊回答已记录。'})
          return
        }
        if (prompt.includes('侧聊验收问题一') || prompt.includes('侧聊验收问题二') || prompt.includes('群聊侧问验收')) {
          assert.notEqual(chatId, 'engineering-chat')
          assert.notEqual(chatId, groupId)
          if (prompt.includes('群聊侧问验收')) {
            assert.equal(bot.id, second)
            assert.match(prompt, /额度圆环在聚焦时/)
            emit({type:'text', value:'群聊侧问已答复。'})
          } else if (prompt.includes('侧聊验收问题二')) {
            emit({type:'text', value:'侧聊第二轮已答复。'})
          } else {
            assert.match(prompt, /权限、附件和键盘操作/)
            assert.match(prompt, /所选文本[\s\S]*可以先选择批准方式/)
            emit({type:'text', value:'侧聊第一轮已答复。'})
          }
          emit({type:'session', value:'side-test-' + chatId})
          return
        }
        if (message === firstDraftMessage) {
          assert.equal(permission, 'read-only')
          emit({ type: 'text', value: '首条任务已采用只读权限。' })
          return
        }
        const session=()=>emit({type:'session',value:'quote-'+chatId+'-'+bot.id})
        async function call(name: string, args: Record<string,unknown>={}) {
          const tool=workerTools?.find(tool=>tool.definition.name===name)
          assert.ok(tool,'Missing '+name)
          const result=await tool.call(args)
          assert.ok(isRecord(result))
          return result
        }
        if (bot.id.startsWith('worker:')) {
          emit({type:'session',value:'managed-'+bot.id})
          assert.equal(reviewDelegation,undefined)
          assert.equal(account.id,'account-'+first)
          assert.equal(permission,'read-only')
          const review=bot.name.includes('check')
          if (review) assert.match(prompt,/调查数据可信/)
          await call('orchestration_send',{to:'coordinator',type:'worker_done',outcome:'succeeded',verification:'passed',
            body:review ? '校验数据通过' : '调查数据可信',evidence:['本地验收记录']})
          emit({type:'text',value:review ? '完成复核' : '调查已交付'})
          return
        }
        if (chatId && bot.id===first && reviews.has(chatId)) {
          session()
          if (prompt.includes('校验数据通过')) {
            const result=await call('orchestration_run_check')
            assert.equal(result.localComplete,true)
            assert.equal(result.complete,true)
            reviews.delete(chatId)
            emit({type:'text',value:'分阶段核验汇总完毕。'})
          } else {
            assert.match(prompt,/调查数据可信/)
            const report=await call('orchestration_task_list',{status:'awaiting_acceptance'})
            assert.ok(Array.isArray(report.tasks) && report.tasks.length===1)
            const delivery=report.tasks[0]
            assert.match(delivery.result,/本地验收记录/)
            const evidence=await call('orchestration_worker_read',{dispatchId:delivery.dispatchId})
            assert.equal(evidence.citationRequired,true)
            assert.ok(Array.isArray(evidence.reports) && evidence.reports.at(-1)?.evidence.includes('本地验收记录'))
            await call('orchestration_task_review',{taskId:delivery.taskId,dispatchId:delivery.dispatchId,
              verdict:'accept',reason:'已核实本地记录',
              checks:[{criterion:1,evidenceIndex:1,quote:'本地验收记录',reason:'调查报告附有要求的本地记录，已核对阈值。'}]})
            const ready=await call('orchestration_task_list',{ready:true})
            assert.ok(Array.isArray(ready.tasks) && ready.tasks.length===1 && ready.tasks[0].taskId===reviews.get(chatId))
            await call('orchestration_worker_start',{taskId:reviews.get(chatId),name:'check',mode:'review'})
            emit({type:'text',value:'开始独立核验。'})
          }
          return
        }
        if (bot.id===first && prompt.endsWith('先分阶段调查阈值，再独立复核')) {
          assert.ok(chatId)
          session()
          await call('orchestration_run_create',{objective:'分阶段核验'})
          const collect=await call('orchestration_task_create',{spec:'收集本地记录',acceptance:'附本地验收记录',evidenceSource:'report'})
          const check=await call('orchestration_task_create',{spec:'独立核对阈值',deps:[collect.taskId]})
          assert.ok(typeof check.taskId==='string' && !check.ready)
          reviews.set(chatId,check.taskId)
          await call('orchestration_worker_start',{taskId:collect.taskId,name:'collect'})
          emit({type:'text',value:'已登记两项任务，先调查。'})
          return
        }
        if (bot.id===second && workerTools?.some(tool=>tool.definition.name==='orchestration_reply')) {
          session()
          assert.equal(permission,'plan')
          assert.equal(reviewDelegation,undefined)
          const {messages}=await call('orchestration_inbox',{pending:true})
          assert.ok(Array.isArray(messages) && messages.length===1 && messages[0].body==='核对验收阈值的表示方式')
          const body='写作百分比，保留一位小数。'
          await call('orchestration_reply',{messageId:messages[0].messageId,body})
          emit({type:'text',value:body})
          return
        }
        if (chatId && bot.id===first && consultations.has(chatId)) {
          session()
          const {messages}=await call('orchestration_check')
          assert.ok(Array.isArray(messages) && messages.some(m=>m.type==='reply' && m.body.includes('写作百分比')))
          consultations.delete(chatId)
          emit({type:'text',value:'已采纳文案助手的格式建议。'})
          return
        }
        if (bot.id===first && prompt.endsWith('咨询：阈值应该写成什么格式？')) {
          assert.ok(chatId)
          session()
          assert.equal(reviewDelegation,undefined)
          const {bots}=await call('bot_list')
          assert.ok(Array.isArray(bots) && bots.some(b=>b.id===second && b.actions.includes('question')))
          await call('orchestration_send',{to:'bot:'+second,type:'question',body:'核对验收阈值的表示方式',
            reason:'负责文档格式',requestId:'ask-format'})
          consultations.add(chatId)
          emit({type:'text',value:'已咨询 @文案助手。'})
          return
        }
        if (prompt.endsWith('各自确认收到')) {
          session()
          assert.equal(reviewDelegation,undefined)
          const names=workerTools?.map(tool=>tool.definition.name) ?? []
          assert.ok(names.includes('bot_list') && names.includes('orchestration_send'))
          assert.ok(!names.includes('orchestration_worker_start') && !names.includes('orchestration_run_create'))
          const {bots}=await call('bot_list')
          assert.ok(Array.isArray(bots) && bots.some(b=>b.id===bot.id && b.self))
          assert.ok(bots.filter(b=>b.id===first || b.id===second).every(b=>!b.actions.length))
          emit({type:'text',value:bot.name+'确认收到。'})
          return
        }
        if (bot.id===third && prompt.includes('写出本周的验收阈值。') && prompt.includes('请 @研究助手 复核。')) {
          assert.equal(permission,'plan')
          assert.equal(planMode,true)
          emit({type:'text',value:'研究助手已接力，@工程助手 收到。'})
          return
        }
        if (prompt.endsWith('写出本周的验收阈值。') || prompt.endsWith('请检查这个阈值。')) {
          emit({ type: 'session', value: 'quote-' + chatId + '-' + bot.id })
          emit({ type: 'text', value: bot.id === first ? '连续五分钟超过 2% 时，请 @研究助手 复核。' : '阈值已复核。' })
          return
        }
        if (prompt.endsWith('验证模型切换后的上下文')) {
          assert.equal(bot.model, 'basic')
          emit({ type: 'context', value: { model: bot.model, used: 1234, limit: 16000 } })
          emit({ type: 'text', value: '已更新用量。' })
          return
        }
        if (slashCommand) {
          assert.deepEqual([slashCommand, prompt, account.id], ['teamwork', '检查术语 @工程助手', 'account-' + third])
          emit({ type:'text', value:'已由研究助手处理命令参数。' })
          return
        }
        if (message === '/tmp/notes.md' || message === '日志文件为 /tmp/notes.md') {
          emit({ type:'tool', value:'子智能体 · 已完成', agent:{ id:'reader', name:'资料核对', status:'completed' } })
          emit({ type:'tool', value:'搜索网页', source:{ title:'桌面端资料' } })
          emit({ type:'text', value:'普通文本已收到。' })
          return
        }
        if (message === planPrompt) {
          assert.equal(planMode, true)
          const reply = await ask!(planQuestions)
          if (signal.aborted) {
            assert.equal(reply, false)
            cancelledQuestions++
            return
          }
          assert.equal(cancelledQuestions, 1)
          assert.ok(reply)
          assert.deepEqual(reply.platform, {answers:['桌面端']})
          assert.deepEqual(reply.scope, {answers:['用键盘逐项验收']})
          emit({type:'text',value:'已按你的回答选择桌面端，并采用键盘逐项验收。'})
          return
        }
        if (goalObjective) {
          emit({ type: 'text', value: '已收到持续目标。' })
          return
        }
        if (!attachments.length && extensionIds?.[0] === 'plugin-design') {
          emit({ type: 'text', value: '已收到 Figma 扩展。' })
          return
        }
        assert.deepEqual(extensionIds, ['skill-review'])
        assert.equal(planMode, true)
        const drawing = attachments.find(a => a.name === '草图.png')
        assert.equal(drawing?.mimeType, 'image/png')
        assert.deepEqual([...(await readFile(drawing.path)).subarray(0,8)], [137,80,78,71,13,10,26,10])
        const folder = attachments.find(a => a.name === folderName)
        assert.equal(await readFile(join(folder!.path, 'notes.md'),'utf8'), '快照中的文件夹')
        const doc = attachments.find(a => a.name === noteName)
        if (!doc || await readFile(doc.path, 'utf8') !== noteText) throw new Error('未收到原文件快照。')
        const snippet = attachments.find(a => a.name === '添加的文本.txt')
        if (!snippet || !(await readFile(snippet.path, 'utf8')).includes('键盘')) throw new Error('未收到文字片段。')
        emit({ type: 'text', value: '已收到评审清单和文字片段，可以开始检查。' })
      },
    }
  }
  const fixtures = Object.fromEntries(['codex', 'claude', 'antigravity'].map(provider => [provider, adapter(provider)]))
  const warm = Workspace.prototype.warmModelCatalogs
  Workspace.prototype.warmModelCatalogs = function() {
    Object.assign(this.adapters, fixtures)
    return warm.call(this)
  }
  Object.assign(Workspace.prototype, {handle(this: InstanceType<typeof Workspace>, ...args: Parameters<typeof original>) {
    Object.assign(this.adapters, fixtures)
    if (args[0] === 'sendDraft' && draftReply) {
      const reply = draftReply.promise
      return original.apply(this, args).then(async result => { await reply; return result })
    }
    return original.apply(this, args)
  }})
  Object.assign(dialog, {showOpenDialog: async (_window: unknown, options: Electron.OpenDialogOptions) => {
    assert.ok((['openFile','openDirectory','multiSelections'] as const).every(p => options.properties!.includes(p)))
    return { canceled: false, filePaths: [join(app.getPath('userData'), noteName), join(app.getPath('userData'), folderName)] }
  }})
  nativeTheme.themeSource = 'light'
  await loadDesktop('main')
}

async function seed(root: string) {
  const { Database } = await loadDesktop('database')
  const db = new Database(root)
  try {
    db.run("INSERT INTO settings VALUES('onboarded','yes')")
    await writeFile(join(root,'fixture-codex'),'#!/bin/sh\nexit 1\n',{mode:0o700})
    await mkdir(join(root, commandDirectory))
    db.run('INSERT INTO projects(id,name) VALUES(?,?)', 'command-project', commandProject)
    db.run('INSERT INTO project_folders VALUES(?,?,?)', 'command-project', await realpath(join(root, commandDirectory)), 0)
    const people = [
      [first, 'codex', '工程助手', '项目账号', codexCatalog.defaultModel, codexCatalog.defaultEffort],
      [second, 'claude', '文案助手', '编辑账号', 'sonnet', 'medium'],
      [third, 'antigravity', '研究助手', '分析账号', 'sonnet', 'medium'],
    ] as const
    db.run('INSERT INTO chats VALUES(?,?,?,?)', groupId, 'group', project, stamp())
    for (const [id, provider, name, note, model, effort] of people) {
      const accountId = 'account-' + id
      db.run('INSERT INTO accounts VALUES(?,?,?,?,?)', accountId, provider, id + '@example.test',
        JSON.stringify({ status: 'ready', cwd: root }), note)
      db.run('INSERT INTO bots(id,accountId,name,cwd,model,effort) VALUES(?,?,?,?,?,?)',
        id, accountId, name, root, model, effort)
      db.run('INSERT INTO members VALUES(?,?)', groupId, id)
      db.run('INSERT INTO context_usage VALUES(?,?,?,?,?,?)',
        groupId, id, id === first ? 36000 : 8000, 200000, id === third ? '' : model, stamp())
      db.run(
        `INSERT INTO token_metrics(
          chatId,botId,lastTaskId,inputTokens,cachedInputTokens,cacheCreationTokens,
          outputTokens,reasoningTokens,durationMs,tokensPerSecond,cacheHitPercent,
          priorInputTokens,priorCachedTokens,priorOutputTokens,priorDurationMs,
          turnCount,model,updatedAt
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        groupId,
        id,
        'seed-task-' + id,
        id === first ? 20000 : 12000,
        id === first ? 15700 : 8400,
        id === second ? 1200 : 0,
        id === first ? 432 : 310,
        id === first ? 64 : 0,
        5000,
        id === first ? 86.4 : 62,
        id === first ? 78.5 : 70,
        10000,
        7100,
        360,
        5000,
        2,
        id === third ? '' : model,
        stamp(),
      )
    }
    db.run('INSERT INTO chats VALUES(?,?,?,?)', 'engineering-chat', 'direct', '工程助手', stamp())
    db.run('INSERT INTO members VALUES(?,?)', 'engineering-chat', first)
    db.run('INSERT INTO context_usage VALUES(?,?,?,?,?,?)',
      'engineering-chat', first, 46440, 258000, codexCatalog.defaultModel, stamp())
    db.run('INSERT INTO threads VALUES(?,?,?,?,?)','engineering-chat',first,'account-'+first,'fixture-engineering',root)
    db.run('INSERT INTO chats VALUES(?,?,?,?)', 'writing-chat', 'direct', '文案助手', stamp())
    db.run('INSERT INTO members VALUES(?,?)', 'writing-chat', second)
    db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)', 'question', groupId, null, 'user', '我',
      '我们先看聊天输入框，窄窗口和键盘操作分别需要关注什么？', stamp(), JSON.stringify([first,second]), null)
    db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)', 'implementation-reply', groupId, first, 'bot', '工程助手',
      `窄窗口下要把发送按钮留在视口内。模型名称可以缩短，附件仍需显示完整名称的悬停提示。\n\n[评审清单.md](${noteName}) · [color-blocks.png](color-blocks.png)`, stamp(), '[]', null)
    db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)', 'writing-reply', groupId, second, 'bot', '文案助手',
      '我会检查键盘顺序，以及额度圆环在聚焦时能否读到剩余比例和重置时间。', stamp(), '[]', null)
    db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)', 'direct-question', 'engineering-chat', null, 'user', '我',
      '我们开始检查桌面输入框的权限、附件和键盘操作。', stamp(), JSON.stringify([first]), null)
    db.run('INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,?,?,?,?,?,?)', 'direct-answer', 'engineering-chat', first, 'bot', '工程助手',
      '可以先选择批准方式，再用输入框左下角的加号添加文件和草图。', stamp(), '[]', null)
    await mkdir(join(root,folderName))
    await writeFile(join(root,folderName,'notes.md'), '快照中的文件夹')
    await writeFile(join(root, noteName), noteText)
  } finally { db.db.close() }
}

function picker(page: Page) {
  const name = '更换模型和思考强度'
  const card = page.getByRole('dialog', { name, exact: true })
  return {
    trigger: page.getByRole('button', { name, exact: true }),
    card,
    model: card.getByRole('button', { name: '选择模型', exact: true }),
    members: card.getByRole('combobox', { name: '查看群成员设置与用量' }),
    slider: card.getByRole('slider', { name: '思考强度' }),
    reset: card.getByRole('button', { name: '恢复 Bot 默认设置' }),
    menu: card.getByRole('menu', { name: '模型', exact: true }),
  }
}

function modelLabelPattern(model: AgentModel) {
  // The desktop picker displays spaced GPT variant names while preserving the catalog ID.
  return new RegExp(model.label.split(/[- ]/).map(RegExp.escape).join('[- ]'), 'i')
}

async function capturePicker(page: Page, ui: ReturnType<typeof picker>, path: string) {
  // Include the popup and its toolbar anchor at device resolution.
  const popup = await ui.card.boundingBox()
  const trigger = await ui.trigger.boundingBox()
  const { width, height } = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))
  const x = Math.max(0, Math.floor(Math.min(trigger!.x, popup!.x) - 24))
  const y = Math.max(0, Math.floor(popup!.y - 22))
  const right = Math.min(width, Math.ceil(Math.max(trigger!.x + trigger!.width, popup!.x + popup!.width) + 42))
  const bottom = Math.min(height, Math.ceil(trigger!.y + trigger!.height + 36))
  await page.screenshot({ path, clip: { x, y, width: right - x, height: bottom - y }, animations: 'disabled' })
}

async function verifyDirectPicker(page: Page, expect: typeof import('@playwright/test').expect, screenshotDir: string | undefined, catalogFixture: CatalogFixture) {
  const readCount = async () => (await catalogFixture())['account-' + first] ?? 0
  const beforeEntry = await readCount()
  await page.getByTitle('工程助手', { exact: true }).click()
  await expect.poll(readCount).toBe(beforeEntry + 1)
  const ui = picker(page)
  await ui.trigger.click()
  await expect(ui.card).toBeInViewport({ ratio: 1 })
  await expect(ui.members).toHaveCount(0)
  await expect(ui.card.getByRole('button', { name: '应用' })).toHaveCount(0)
  await expect(ui.slider).toBeEnabled()
  const selected = codexCatalog.models.find(model => model.id === codexCatalog.defaultModel)
  assert.ok(selected)
  const stops = await ui.slider.evaluate((input: HTMLInputElement) => ({
    count: Number(input.max) - Number(input.min) + 1,
    index: Number(input.value) - Number(input.min),
  }))
  assert.equal(stops.count, selected.efforts.length)
  assert.equal(selected.efforts[stops.index]!.id, codexCatalog.defaultEffort)
  const fill = () => ui.slider.evaluate(el => getComputedStyle(el.parentElement!, '::after').backgroundImage)
  await ui.slider.press('Home')
  for (let index = 0; index < stops.count; index++) {
    if (index) await ui.slider.press('ArrowRight')
    await expect(ui.slider).toHaveValue(String(index))
    if (index === stops.count - 1) await expect.poll(fill).toContain('linear-gradient')
    else await expect.poll(fill).toBe('none')
    if (screenshotDir && index >= stops.count - 2) {
      await mkdir(screenshotDir, { recursive: true })
      await capturePicker(page, ui, join(screenshotDir, index === stops.count - 1 ? 'effort-maximum.png' : 'effort-below-maximum.png'))
    }
    await expect(ui.slider).toBeEnabled()
  }
  await ui.reset.click()
  await expect(ui.slider).toHaveValue(String(stops.index))
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true })
    await capturePicker(page, ui, join(screenshotDir, 'picker-effort.png'))
  }
  await ui.model.click()
  await page.mouse.move(5, 5)
  await expect(ui.menu).toBeInViewport({ ratio: 1 })
  const current = ui.menu.getByRole('menuitemradio', { name: modelLabelPattern(selected) })
  await expect(current).toBeChecked()
  await expect(current).toBeFocused()
  for (const model of codexCatalog.models) {
    await expect(ui.menu.getByRole('menuitemradio', { name: modelLabelPattern(model) })).toHaveCount(1)
  }
  if (screenshotDir) {
    const preview = codexCatalog.models.find(model => model.id === 'gpt-6-astra') || selected
    await ui.menu.getByRole('menuitemradio', { name: modelLabelPattern(preview) }).hover()
    await capturePicker(page, ui, join(screenshotDir, 'picker-models.png'))
  }
  await page.keyboard.press('Escape')
  await expect(ui.menu).toHaveCount(0)
  await expect(ui.model).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(ui.card).toHaveCount(0)
  await expect(ui.trigger).toBeFocused()
  const afterSelection = await readCount()
  assert.equal(afterSelection, beforeEntry + 1, 'Model and effort selection must reuse the displayed catalog')
  for (let repeat = 0; repeat < 2; repeat++) {
    await ui.trigger.click()
    await ui.model.click()
    await expect(current).toBeEnabled()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(ui.card).toHaveCount(0)
  }
  assert.equal(await readCount(), afterSelection, 'Opening either picker level must reuse the conversation catalog')

  async function returnToChat(change: CatalogChange) {
    await page.getByTitle('文案助手', { exact: true }).click()
    await expect(ui.trigger).toContainText('Sonnet')
    const previousReads = await readCount()
    await catalogFixture(change)
    await page.getByTitle('工程助手', { exact: true }).click()
    await expect.poll(readCount).toBe(previousReads + 1)
  }
  const next = { id: 'native-new', label: 'New native model', efforts: [] }
  await returnToChat({ catalog: { defaultModel: next.id, models: [next] }, paused: true })
  await ui.trigger.click()
  await ui.model.click()
  await expect(current).toBeEnabled()
  await catalogFixture({ paused: false })
  const latest = ui.menu.getByRole('menuitemradio', { name: next.label, exact: true })
  await expect(latest).toBeEnabled()
  await expect(ui.menu.getByText('已保存，当前未列出')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  const failure = '测试目录暂时不可用'
  await returnToChat({ error: failure })
  await ui.trigger.click()
  await ui.model.click()
  const retry = ui.menu.getByRole('button', { name: '重新读取' })
  await expect(ui.menu).toContainText(failure)
  await expect(latest).toBeEnabled()
  const beforeRetry = await readCount()
  await catalogFixture({ catalog: { models: [] }, error: null })
  await retry.click()
  await expect.poll(readCount).toBe(beforeRetry + 1)
  await expect(ui.menu.getByText('原生工具未返回可选模型。')).toBeVisible()
  await expect(latest).toHaveCount(0)
  await catalogFixture({ catalog: codexCatalog })
  await retry.click()
  await expect(current).toBeEnabled()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(ui.card).toHaveCount(0)
}

async function verifyToolbarHints(page: Page, expect: typeof import('@playwright/test').expect, screenshotDir?: string) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const field = page.getByRole('textbox', { name: '消息内容' })
  const hint = page.locator('.composer-hint[role="tooltip"]')
  const plus = button('添加文件或内容')
  const model = button('更换模型和思考强度')
  const context = button('上下文使用情况')
  const bubble = page.getByRole('dialog', { name: '上下文使用情况' })
  async function check(target: Locator, card: Locator, name: string) {
    await expect(card).toBeInViewport({ratio:1})
    await card.evaluate(async node => { await Promise.all(node.getAnimations().map(a => a.finished)) })
    const box = (await card.boundingBox())!, anchor = (await target.boundingBox())!
    assert.ok(Math.abs(box.x + box.width / 2 - anchor.x - anchor.width / 2) < 2, name + ' must be centered')
    assert.ok(box.y + box.height <= anchor.y && box.y + box.height >= anchor.y - 6, name + ' must sit above its control')
    await expect(field).toBeFocused()
    if (screenshotDir) {
      await mkdir(screenshotDir, { recursive: true })
      const x = Math.max(0, Math.floor(Math.min(box.x,anchor.x) - 26)), y = Math.floor(box.y - 20)
      await page.screenshot({ path: join(screenshotDir, 'composer-hint-' + name + '.png'), scale:'device',
        clip:{x, y, width: Math.ceil(Math.max(box.x+box.width,anchor.x+anchor.width)-x+26), height: Math.ceil(anchor.y+anchor.height-y+10)} })
    }
  }
  await field.focus()
  await plus.hover()
  await expect(hint).toHaveText('添加文件等内容@')
  await expect(plus).not.toHaveAttribute('title')
  await check(plus, hint, 'add')
  await page.keyboard.press('Escape')
  await expect(hint).toHaveCount(0)
  await button('更改权限').hover()
  await expect(hint).toHaveText('更改权限')
  await context.hover()
  await expect(hint).toHaveCount(0)
  await expectMetricCopy(expect, bubble, '背景信息窗口：18% 已用（剩余 82%）已用 46k 标记，共 258k')
  await check(context.locator('svg'), bubble, 'context')
  await model.hover()
  await expect(bubble).toHaveCount(0)
  await expect(hint).toHaveText(process.platform === 'darwin' ? '选择推理强度⌃⇧M' : '选择推理强度Ctrl+Shift+M')
  await check(model, hint, 'model')
  await model.click()
  await expect(hint).toHaveCount(0)
  await expect(picker(page).card).toBeVisible()
  await page.keyboard.press('Escape')
  await field.press('Control+Shift+m')
  await expect(picker(page).card).toBeVisible()
  await page.keyboard.press('Escape')
  await field.press('Tab')
  await expect(plus).toBeFocused()
  await expect(hint).toHaveText('添加文件等内容@')
  await plus.press('@')
  await expect(page.getByRole('dialog',{name:'添加文件或内容'})).toBeVisible()
  await expect(hint).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button('发送消息').hover()
  await expect(hint).toContainText('发送消息')
  await field.hover()
  await expect(hint).toHaveCount(0)
  await field.focus()
  const quota = button('模型剩余额度')
  const quotaPanel = page.getByRole('dialog',{name:'模型剩余额度'})
  await quota.hover()
  await expectMetricCopy(expect, quotaPanel, '模型剩余额度 5 小时 剩余 82% 每周 剩余 67%')
  await check(quota.locator('svg'), quotaPanel, 'quota')
  await page.keyboard.insertText('@')
  await expect(page.getByRole('group', {name:'提及 Bot'})).toBeVisible()
  await expect(quotaPanel).toHaveCount(0)
  await field.fill('')
  await context.hover()
  await expect(bubble).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(bubble).toHaveCount(0)

  const saved = await page.evaluate(() => localStorage.getItem('boteam.user-preferences.v1'))
  await page.evaluate(() => {
    const key = 'boteam.user-preferences.v1'
    localStorage.setItem(key, JSON.stringify({theme:'dark',fontSize:'large',language:'en'}))
    dispatchEvent(new StorageEvent('storage', {key}))
  })
  const dark = button('Context usage')
  await dark.hover()
  const details = page.getByRole('dialog', {name:'Context usage'})
  await expectMetricCopy(expect, details, 'Context window: 18% used (82% left) 46k of 258k tokens used')
  await expect(details).toHaveCSS('background-color','rgb(223, 223, 223)')
  await expect(details).toHaveCSS('font-size','14.95px')
  await expect(details).toBeInViewport({ratio:1})
  await dark.click()
  await expect(details).toContainText('46,440 of 258,000 tokens used')
  await page.keyboard.press('Escape')
  await page.evaluate(saved => {
    const key = 'boteam.user-preferences.v1'
    if (saved === null) localStorage.removeItem(key)
    else localStorage.setItem(key, saved)
    dispatchEvent(new StorageEvent('storage', {key}))
  }, saved)
}

async function verifyActionMenus(page: Page, expect: typeof import('@playwright/test').expect, screenshotDir: string | undefined, resize: (width: number, height: number) => Promise<void>) {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const dialog = (name: string) => page.getByRole('dialog', { name, exact: true })
  const approvals = dialog('更改权限')
  const permission = button('更改权限')
  const plus = button('添加文件或内容')
  const add = dialog('添加文件或内容')
  const cmd = (name: string | RegExp) => add.getByRole('menuitem', { name })
  const full = approvals.getByRole('menuitemradio', {name:'完全访问权限'})
  async function capture(panel: Locator, name: string, withComposer = false) {
    if (!screenshotDir) return
    await mkdir(screenshotDir, { recursive:true })
    const card = await panel.boundingBox()
    const anchor = await (withComposer ? page.locator('.composer') : permission).boundingBox()
    const x = Math.floor(Math.min(card!.x,anchor!.x) - 14)
    const y = Math.floor(card!.y - (withComposer ? 4 : 14))
    const clip = { x, y, width: Math.ceil(Math.max(card!.x + card!.width, anchor!.x + anchor!.width) - x + 14),
      height: Math.ceil(anchor!.y + anchor!.height - y + 13) }
    await page.screenshot({path:join(screenshotDir,name),clip,animations:'disabled',scale:'device'})
  }
  await permission.click()
  await expect(approvals.getByRole('menuitemradio',{name:'帮我批准'})).toBeVisible()
  await approvals.getByRole('menuitemradio',{name:'帮我批准'}).click()
  await expect(permission).toHaveText('帮我批准')
  await permission.click()
  await full.click()
  await expect(permission).toHaveText('完全访问')
  await permission.click()
  await expect(full).toBeChecked()
  await expect(approvals.getByRole('menuitemradio',{name:'使用默认权限'})).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(approvals.getByRole('menuitemradio',{name:'请求批准'})).toBeFocused()
  await page.mouse.move(0, 0)
  const pos = await approvals.boundingBox()
  const trigger = await permission.boundingBox()
  assert.ok(Math.abs(pos!.x - trigger!.x) < 2 && pos!.y + pos!.height <= trigger!.y)
  await capture(approvals, 'composer-approvals.png')
  await page.keyboard.press('Escape')
  await expect(permission).toBeFocused()
  const field = page.getByRole('textbox',{name:'消息内容'})
  if (screenshotDir) {
    const image = await readFile(join(screenshotDir,'composer-approvals.png'))
    await field.evaluate((el, bytes) => {
      const clipboardData = new DataTransfer()
      clipboardData.items.add(new File([new Uint8Array(bytes)], '权限菜单.png', {type:'image/png'}))
      el.dispatchEvent(new ClipboardEvent('paste', {bubbles:true,cancelable:true,clipboardData}))
    }, [...image])
    await expect(button('移除附件 权限菜单.png')).toBeVisible()
    await expect(page.locator('.attachment-chips img')).toBeVisible()
    await field.fill('请检查输入框的添加菜单和操作批准。')
  }
  await plus.click()
  await expect(cmd(/^文件和文件夹/)).toBeFocused()
  await expect(cmd(/^Figma/)).toBeVisible()
  const composer = await page.locator('.composer').boundingBox()
  const popup = await add.boundingBox()
  assert.ok(Math.abs(popup!.width - composer!.width) < 2 && popup!.y + popup!.height < composer!.y)
  await capture(add, 'composer-add-menu.png', true)
  await page.keyboard.press('End')
  await expect(cmd(/^代码审查/)).toBeFocused()
  assert.ok(await add.evaluate(el => el.scrollTop > 0))
  await page.keyboard.press('Home')
  await expect(cmd(/^文件和文件夹/)).toBeFocused()
  await resize(800,600)
  await expect(add).toBeInViewport({ratio:1})
  await page.emulateMedia({colorScheme:'dark'})
  await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true)
  await expect(cmd(/^绘图/)).toBeVisible()
  await page.emulateMedia({colorScheme:'light'})
  await resize(1120,760)
  await cmd(/^目标/).click()
  const goal = dialog('目标')
  await goal.getByRole('textbox').fill('复核键盘导航')
  await goal.getByRole('button',{name:'保存为暂停'}).click()
  await expect(goal).toHaveCount(0)
  await plus.click()
  await cmd(/^目标/).click()
  await expect(goal.getByRole('textbox')).toHaveValue('复核键盘导航')
  await expect(goal).toContainText('已暂停')
  await goal.getByRole('button',{name:'清除目标'}).click()
  await expect(goal).toHaveCount(0)
  await plus.click()
  await cmd(/^目标/).click()
  await expect(goal.getByRole('textbox')).toHaveValue('')
  await goal.getByRole('textbox').fill('验证原生目标派活')
  await goal.getByRole('button',{name:'开始目标'}).click()
  await expect(page.getByRole('log')).toContainText('已收到持续目标')
  if (screenshotDir) {
    await button('移除附件 权限菜单.png').click()
    await field.fill('')
  }
  await plus.click()
  await cmd(/^Figma/).click()
  await expect(button('移除 Figma')).toBeVisible()
  await button('发送消息').click()
  await expect(page.getByRole('log')).toContainText('已收到 Figma 扩展。')
}

async function verifyTurnControls(app:ElectronApplication,page:Page,expect:typeof import('@playwright/test').expect) {
  const mac = process.platform === 'darwin'
  const status = () => page.evaluate(async () => (await window.boteam.invoke('snapshot')).taskAwake?.state)
  if (mac) await page.evaluate(() => window.boteam.invoke('setTaskAwake',{enabled:true}))
  const field=page.getByRole('textbox',{name:'消息内容'})
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  for (const text of ['开始核对本轮明细','撤回这一条','修改这一条']) {
    await field.fill(text)
    await field.press('Enter')
    await expect(field).toHaveValue('')
  }
  const queue=page.locator('.turn-controls')
  await expect(queue.locator('li')).toHaveCount(2)
  if (mac) {
    const battery = await app.evaluate(({powerMonitor}) => powerMonitor.isOnBatteryPower())
    await expect.poll(status).toBe(battery ? 'battery' : 'active')
  }
  await button('撤回排队消息').first().click()
  await expect(queue.locator('li')).toHaveCount(1)
  await button('编辑排队消息').click()
  await page.getByRole('textbox',{name:'编辑排队消息'}).fill('检查更正后的明细')
  await button('保存修改').click()
  await expect(queue).toContainText('检查更正后的明细')
  await field.fill('错过的指令')
  await button('补充到本轮').click()
  await expect(page.getByText(/未确认送达，草稿已保留/)).toBeVisible()
  await expect(field).toHaveValue('错过的指令')
  await field.fill('本轮排除退款订单')
  await button('补充到本轮').click()
  await expect(field).toHaveValue('')
  await expect(queue).toContainText('已补充到本轮')
  await expect(queue).toContainText('上一轮失败，队列已暂停')
  if (mac) {
    const battery = await app.evaluate(({powerMonitor}) => powerMonitor.isOnBatteryPower())
    await expect.poll(status).toBe(battery ? 'battery' : 'idle')
    await page.evaluate(() => window.boteam.invoke('setTaskAwake',{enabled:false}))
  }
  await button('继续队列').click()
  await expect(page.getByRole('log')).toContainText('队列已按修改后的内容执行。')
  await expect(queue.locator('li')).toHaveCount(0)
  console.log('Passed queued edits, withdrawal, steering rejection and retry, explicit resume after failure.')
}

async function verifyNativeQuestions(page: Page, expect: typeof import('@playwright/test').expect) {
  const field = page.getByRole('textbox', {name:'消息内容'})
  const button = (name: string) => page.getByRole('button', {name,exact:true})
  const submit = button('提交回答')
  const platform = page.getByRole('group', {name:planQuestions[0]!.question})
  const scope = page.getByRole('group', {name:planQuestions[1]!.question})
  const current = () => page.evaluate(async () => {
    const {tasks} = await window.boteam.invoke('snapshot')
    const task = tasks.find(t => t.approval?.kind === 'questions')
    return {taskId:task!.id, requestId:task!.approval!.id}
  })
  const answer = (payload: import('../shared/ipc.mts').CommandArgs<'answerQuestions'>) => page.evaluate(p => window.boteam.invoke('answerQuestions',p),payload)
  await button('添加文件或内容').click()
  await page.getByRole('menuitem',{name:/^计划模式/}).click()
  await field.fill(planPrompt)
  await field.press('Enter')
  await expect(submit).toBeDisabled()
  const firstRequest = await current()
  const answers = {platform:'桌面端',scope:'用键盘逐项验收'}
  await assert.rejects(answer({...firstRequest,requestId:'stale',answers}), /已结束/)
  await assert.rejects(answer({...firstRequest,answers:{...answers,platform:'陌生选项'}}), /请回答/)
  await button('停止当前对话任务').click()
  await expect(submit).toHaveCount(0)
  await assert.rejects(answer({...firstRequest,answers}), /已结束/)

  await field.fill(planPrompt)
  await field.press('Enter')
  await expect(submit).toBeDisabled()
  assert.notDeepEqual(await current(), firstRequest)
  await platform.getByRole('radio', {name:/桌面端/}).check()
  await expect(submit).toBeDisabled()
  await scope.getByRole('radio',{name:'使用默认清单'}).check()
  await expect(submit).toBeEnabled()
  await scope.getByRole('radio',{name:'其他'}).check()
  await expect(submit).toBeDisabled()
  await scope.getByRole('textbox').fill(answers.scope)
  await submit.click()
  await expect(page.getByRole('log')).toContainText('已按你的回答选择桌面端，并采用键盘逐项验收。')
  await expect(submit).toHaveCount(0)
}

async function verifyCommandCache(page: Page, expect: typeof import('@playwright/test').expect, fixture: CommandFixture) {
  const engineering = page.getByTitle('工程助手', { exact: true })
  const field = page.getByRole('textbox', { name: '消息内容' })
  const menu = page.locator('.slash-menu')
  const mcp = menu.getByRole('option', { name: /MCP/ })
  const count = async () => (await fixture()).filter(read => read.chatId === 'engineering-chat' && read.botId === first).length
  const chatCount = () => page.evaluate(async () => (await window.boteam.invoke('snapshot')).chats.length)

  const chats = await chatCount()
  const beforeEntry = await count()
  await engineering.click()
  await expect.poll(count).toBe(beforeEntry + 1)
  await field.fill('/')
  await expect(mcp).toBeVisible()
  for (const value of ['/mc', '', '/', '', '/']) {
    await field.fill(value)
    if (value) await expect(mcp).toBeVisible()
    else await expect(menu).toHaveCount(0)
  }
  await field.fill('')
  const permission = page.getByRole('button', { name: '更改权限', exact: true })
  await permission.click()
  await expect(page.getByRole('menuitemradio', { name: '帮我批准' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '添加文件或内容', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: /^Figma/ })).toBeVisible()
  await page.keyboard.press('Escape')
  assert.equal(await count(), beforeEntry + 1, 'Slash, permissions and extensions must share one native read')

  await page.getByTitle('文案助手', { exact: true }).click()
  await fixture({ errorChat: 'engineering-chat', holdFailure: true })
  try {
    await engineering.click()
    await field.fill('/')
    await expect(mcp).toBeEnabled()
  } finally { await fixture({ holdFailure: false }) }
  await expect(menu).toContainText(commandError)
  await expect(mcp).toBeEnabled()
  const failed = await count()
  await fixture({ errorChat: null })
  await menu.getByRole('button', { name: '重试', exact: true }).click()
  await expect(menu).not.toContainText(commandError)
  await expect(mcp).toBeVisible()
  await expect.poll(count).toBe(failed + 1)
  await field.fill('')
  assert.equal(await chatCount(), chats)
}

async function verifySlash(page: Page, expect: typeof import('@playwright/test').expect, screenshots: string | undefined, commandFixture: CommandFixture) {
  const field = page.getByRole('textbox', {name:'消息内容'})
  const menu = page.locator('.slash-menu')
  const list = menu.getByRole('listbox')
  const chooseMember = menu.getByRole('combobox',{name:'命令接收人'})
  const read = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  const send = page.getByRole('button',{name:'发送消息',exact:true})
  async function capture(name: string) {
    if (!screenshots) return
    await mkdir(screenshots,{recursive:true})
    const top = await menu.boundingBox(), bottom = await page.locator('.composer').boundingBox()
    const x = Math.floor(top!.x - 8), y = Math.floor(top!.y - 8)
    await page.screenshot({path: join(screenshots,name), animations:'disabled', scale:'device',
      clip:{x,y,width:Math.ceil(bottom!.x+bottom!.width-x+8),height:Math.ceil(bottom!.y+bottom!.height-y+8)}})
  }

  await page.getByTitle('工程助手',{exact:true}).click()
  await field.fill('/')
  await expect(list).toBeVisible()
  await page.reload()
  await expect(field).toHaveValue('/')
  await expect(list.getByRole('option',{name:/MCP/})).toBeVisible()
  const restoredMenu = await menu.boundingBox()
  const composer = await page.locator('.composer').boundingBox()
  assert.ok(restoredMenu!.y >= 0 && restoredMenu!.y + restoredMenu!.height <= composer!.y,
    'The restored slash menu must fit above the composer')
  await expect(chooseMember).toHaveCount(0)
  await capture('slash-codex.png')
  await field.press('ArrowDown')
  await expect(list.getByRole('option',{selected:true})).toContainText('使用情况')
  await field.press('ArrowUp')
  await expect(list.getByRole('option',{selected:true})).toContainText('MCP')
  await field.fill('/mc')
  await expect(list.getByRole('option')).toHaveCount(1)
  await field.dispatchEvent('keydown', {key:'Enter', isComposing:true})
  await expect(list).toBeVisible()
  await field.press('Enter')
  const info = page.getByRole('dialog',{name:'MCP 服务器'})
  await expect(info).toContainText('设计工具 · 3 个工具')
  await info.getByRole('button').press('Escape')
  await field.fill('/goal 追踪兼容性')
  await expect.poll(() => send.isEnabled()).toBe(true)
  await field.press('Enter')
  await expect(page.getByRole('textbox',{name:'目标内容'})).toHaveValue('追踪兼容性')
  await page.getByRole('textbox',{name:'目标内容'}).press('Escape')
  await field.fill('/tmp/notes.md')
  await expect(menu).toHaveCount(0)
  await field.press('Enter')
  await expect(page.getByRole('log')).toContainText('普通文本已收到。')
  await field.fill('/fork')
  await field.press('Enter')
  const origin = page.getByRole('button',{name:'查看原会话'})
  await expect(origin).toBeVisible()
  const branch = (await read()).chats.find(c => c.sourceChatId === 'engineering-chat')
  assert.equal(branch!.kind, 'direct')
  assert.deepEqual(branch!.members, [first])
  await origin.click()
  await expect(page.getByRole('log')).toContainText('普通文本已收到。')
  await expect(field).toHaveValue('')

  const overview = page.getByRole('dialog', { name: '聊天概览' })
  const overviewButton = page.getByRole('button', { name: '聊天概览', exact:true })
  await overviewButton.click()
  await overview.getByRole('button', { name: '1 个已完成' }).click()
  await expect(overview.getByRole('button', { name: /资料核对/ })).toBeVisible()
  await overview.getByRole('button', { name: '查看全部', exact: true }).click()
  await overview.getByRole('searchbox').fill('桌面端')
  await overview.getByRole('button', { name: '桌面端资料' }).click()
  await expect(overview).toHaveCount(0)
  await expect(page.locator('article:focus')).toContainText('/tmp/notes.md')
  await overviewButton.click()
  await expect(overview).toContainText('当前目录未使用 Git')
  await overview.getByRole('button', { name: '当前目录未使用 Git' }).click()
  const workspace = page.getByRole('complementary', { name:'右侧工作区' })
  await expect(workspace.getByRole('tab', { name:'变更' })).toBeVisible()
  await workspace.getByRole('button', { name:'关闭右侧工作区' }).click()
  await page.getByRole('button', { name:'更多聊天操作' }).click()
  await page.getByRole('menuitem', { name:'Fork chat' }).click()
  await expect(origin).toBeVisible()
  await expect(page.getByRole('log')).toContainText('普通文本已收到。')
  await page.reload()
  await expect(origin).toBeVisible()
  await origin.click()
  await expect(origin).toHaveCount(0)

  await page.getByTitle(project,{exact:true}).click()
  await page.getByRole('button',{name:'选择接收人',exact:true}).click()
  await page.getByRole('button',{name:/全体成员/}).click()
  await field.fill('/')
  await expect(list.getByRole('option')).toHaveCount(3)
  await field.press('Enter')
  await expect(chooseMember).toHaveValue(first)
  await chooseMember.selectOption(second)
  await expect(list.getByRole('option',{name:/summarize/})).toBeVisible()
  // The slower Codex response must never replace this member's catalog.
  await page.waitForTimeout(280)
  await expect(list.getByRole('option',{name:/MCP/})).toHaveCount(0)
  await field.fill('/teamwork 不得群发')
  await field.press('Enter')
  await expect(page.getByText('当前成员的原生工具未提供 /teamwork。')).toBeVisible()
  assert.ok(!(await read()).messages.some(m => m.text === '/teamwork 不得群发'))
  await field.fill('/')
  await chooseMember.selectOption(third)
  await expect(list.getByRole('option',{name:/teamwork/})).toBeVisible()
  await expect(list.getByRole('option',{name:/summarize/})).toHaveCount(0)
  const memberReads = async (id: string) => (await commandFixture()).filter(read => read.chatId === groupId && read.botId === id).length
  const secondReads = await memberReads(second), thirdReads = await memberReads(third)
  assert.ok(secondReads > 0 && thirdReads > 0)
  await chooseMember.selectOption(second)
  await expect(list.getByRole('option',{name:/summarize/})).toBeVisible()
  await chooseMember.selectOption(third)
  await expect(list.getByRole('option',{name:/teamwork/})).toBeVisible()
  assert.deepEqual([await memberReads(second), await memberReads(third)], [secondReads, thirdReads])
  await page.emulateMedia({colorScheme:'dark'})
  await expect(page.getByRole('button',{name:'更换模型和思考强度'})).toContainText('研究助手')
  await capture('slash-antigravity-group.png')
  await page.emulateMedia({colorScheme:'light'})
  await page.locator('.window-title').click()
  await expect(menu).toHaveCount(0)
  await field.click()
  await commandFixture({ teamwork: false })
  const retired = '/teamwork 此命令已撤回'
  const beforeRetired = await read()
  await field.fill(retired)
  await field.press('Enter')
  await expect(page.getByRole('alert')).toContainText(/未提供可发送的此项命令/)
  const rejected = await read()
  assert.equal(rejected.messages.length, beforeRetired.messages.length)
  assert.equal(rejected.tasks.length, beforeRetired.tasks.length)
  assert.equal(await memberReads(third), thirdReads + 1, 'Sending must consult the current native command catalog')
  await commandFixture({ teamwork: true })
  await field.fill('/tea')
  await expect(list.getByRole('option')).toHaveCount(1)
  await field.press('Tab')
  await expect(field).toHaveValue('/teamwork ')
  await expect(menu).toHaveCount(0)
  await field.press('End')
  await page.keyboard.insertText('检查术语 @工程助手')
  await field.press('Enter')
  await expect(page.getByRole('log')).toContainText('已由研究助手处理命令参数。')
  const state = await read()
  const sent = state.messages.find(m => m.text === '/teamwork 检查术语 @工程助手')
  assert.deepEqual(sent!.recipients,[third])
  assert.deepEqual(state.tasks.filter(t => t.messageId === sent!.id).map(t => [t.botId,t.accountId,t.status]),[[third,'account-'+third,'done']])
  const beforeHome = (await read()).chats.length
  await page.getByRole('button',{name:'切换工作台'}).click()
  await page.getByRole('menuitemcheckbox',{name:'首页',exact:true}).click()
  const home = page.getByRole('textbox',{name:'新对话消息'})
  const actor = 'agent:codex'
  const sessionAgent = page.getByRole('button',{name:'选择会话智能体'})
  await sessionAgent.click()
  await page.getByRole('menuitemradio',{name:'Codex',exact:true}).click()
  await expect(sessionAgent).toContainText('Codex')
  await home.fill('/')
  await expect(menu).toBeInViewport({ratio:1})
  await expect(list.getByRole('option',{name:/MCP/})).toBeVisible()
  assert.equal((await read()).chats.length,beforeHome)
  const projectCommand = list.getByRole('option', { name: /project-check/ })
  await expect(projectCommand).toHaveCount(0)
  await home.fill('')
  const projectSelector = page.getByRole('button', { name:'选择聊天项目', exact:true })
  await commandFixture({ errorProject: true })
  await projectSelector.click()
  await page.getByRole('option', { name:commandProject, exact:true }).click()
  await home.fill('/')
  await expect(menu).toContainText(commandError)
  await expect(list.getByRole('option')).toHaveCount(0)
  await commandFixture({ errorProject: false })
  await menu.getByRole('button', { name:'重试', exact:true }).click()
  await expect(projectCommand).toBeVisible()
  assert.ok((await commandFixture()).some(read => read.botId === actor && read.inProject))
  await home.fill('')
  await projectSelector.click()
  await page.getByRole('button', { name:'不在项目中工作', exact:true }).click()
  await home.fill('/')
  await expect(list.getByRole('option',{name:/MCP/})).toBeVisible()
  await expect(projectCommand).toHaveCount(0)
  assert.equal((await read()).chats.length, beforeHome)
  await home.fill('/fork')
  await home.press('Enter')
  await expect(page.getByText('请先在此聊天中完成一次原生对话，再创建分支。')).toBeVisible()
  await expect(home).toHaveValue('/fork')
  assert.equal((await read()).chats.length,beforeHome)
  await home.fill('/new')
  await home.press('Enter')
  const newDraft = page.getByRole('textbox', { name: /^(新对话消息|消息内容)$/ })
  await expect(newDraft).toHaveValue('')
  const permission = page.getByRole('button', { name: '更改权限', exact: true })
  await permission.click()
  await page.getByRole('button', { name: '了解更多', exact: true }).click()
  await page.getByRole('button', { name: '使用只读模式', exact: true }).click()
  await expect(permission).toHaveText('只读')
  assert.equal((await read()).chats.length, beforeHome)
  await newDraft.fill(firstDraftMessage)
  await newDraft.press('Enter')
  await expect(page.getByRole('log')).toContainText('首条任务已采用只读权限。')
  const afterHome = await read()
  assert.equal(afterHome.chats.length, beforeHome + 1)
  const newChat = afterHome.chats.find(c => !state.chats.some(previous => previous.id === c.id))
  assert.deepEqual(newChat!.members, [])
  assert.equal(newChat!.kind, 'agent')
  assert.equal(newChat!.actorId, actor)
  assert.equal(newChat!.provider, 'codex')
  assert.equal(afterHome.bots.length, state.bots.length)
  assert.deepEqual(afterHome.messages.filter(m => m.chatId === newChat!.id && m.author === 'user').map(m => m.text), [firstDraftMessage])
  assert.equal(afterHome.composerSettings.find(s => s.chatId === newChat!.id && s.botId === actor)?.permission, 'read-only')
  console.log('Slash palette passed for per-tool catalogs, stale responses, IME, outside click, native argument routing and ordinary paths.')
}

async function verifyComposerAnnotations(page: Page, expect: typeof import('@playwright/test').expect) {
  await page.getByTitle('工程助手', { exact: true }).click()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const field = page.getByRole('textbox', { name: '消息内容', exact: true })
  async function add(messageId: string, excerpt: string) {
    const source = page.locator('[data-annotation-source-id="' + messageId + '"]')
    await source.scrollIntoViewIfNeeded()
    await source.evaluate((el, excerpt) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const index = (node as Text).data.indexOf(excerpt)
        if (index < 0) continue
        const range = document.createRange()
        range.setStart(node, index)
        range.setEnd(node, index + excerpt.length)
        const selection = getSelection()
        selection!.removeAllRanges()
        selection!.addRange(range)
        return
      }
      throw new Error('Fixture excerpt missing: ' + excerpt)
    }, excerpt)
    await button('添加到对话').click()
    await expect(page.getByRole('textbox', { name: '可选评论' })).toBeFocused()
    await button('完成注释').click()
  }
  await add('direct-question', '桌面输入框')
  await add('direct-answer', '输入框左下角的加号')
  await button('2 条注释').click()
  await button('编辑注释 2').click()
  const comment = page.getByRole('textbox', { name: '用户评论' })
  await comment.fill('核对这一处')
  await comment.press('Enter')
  await button('删除注释 1').click()
  await expect(button('1 条注释')).toBeVisible()
  await page.reload()
  await button('1 条注释').click()
  const list = page.getByRole('group', { name: '1 条注释' })
  await expect(list).toContainText('输入框左下角的加号')
  await expect(list).toContainText('核对这一处')
  await expect(list).not.toContainText('桌面输入框')
  await field.focus()
  await expect(field).toHaveValue('')
  await expect(button('发送消息')).toBeEnabled()
  await button('发送消息').click()
  await expect(button('1 条注释')).toHaveCount(0)
  await expect(page.getByRole('log')).toContainText('已收到所选文本和评论。')
  const sent = await page.evaluate(async () => (await window.boteam.invoke('snapshot')).messages.find(message =>
    message.chatId === 'engineering-chat' && message.author === 'user' && message.text.includes('评论：核对这一处')))
  assert.deepEqual(sent!.recipients, [first])
  assert.match(sent!.text, /工程助手[\s\S]*输入框左下角的加号/)
}
async function verifyGroupMessaging(page: Page, expect: typeof import('@playwright/test').expect) {
  const create = (name: string) => page.evaluate(payload => window.boteam.invoke('createChat', payload), {
    kind: 'group' as const, name, members: [first, second, third], projectId: 'command-project',
  })
  const chatId = await create('消息引用验收')
  await create('另一讨论组')
  const open = async (title: string) => {
    await page.getByTitle(title, { exact: true }).click()
    await expect(page.getByRole('region', { name: title, exact: true })).toBeVisible()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const openSettings = () => page.locator('.header-action[aria-label="群聊设置"]').click()
  const field = page.getByRole('textbox', { name: '消息内容' })
  const log = page.getByRole('log')
  const read = () => page.evaluate(() => window.boteam.invoke('snapshot'))
  await open('消息引用验收')
  const legacy = (await read()).chats.find(chat => chat.id === chatId)
  assert.ok(!legacy!.botGroup && legacy!.projectId === 'command-project')
  await openSettings()
  const groupDialog = page.getByRole('dialog', {name:'群聊设置'})
  const respondent = groupDialog.getByRole('combobox', {name:'默认由谁回复'})
  await expect(respondent).toHaveValue('mentions')
  const relay = groupDialog.getByRole('switch',{name:'群内自动接力'})
  const proactive = groupDialog.getByRole('switch',{name:'主动委派'})
  const workerLimit = groupDialog.getByRole('combobox',{name:'每次协作的并行 Worker 上限'})
  const allMentions = groupDialog.getByRole('switch',{name:'正文中的 @ 也立即邀请'})
  await expect(allMentions).toHaveAttribute('aria-checked','false')
  await allMentions.click()
  await expect(relay).toHaveAttribute('aria-checked','true')
  await expect(proactive).toHaveAttribute('aria-checked','true')
  await expect(workerLimit).toHaveValue('4')
  await relay.click()
  await proactive.click()
  await expect(workerLimit).toHaveCount(0)
  await groupDialog.getByRole('button', {name:'保存修改'}).click()
  await expect(groupDialog).toHaveCount(0)
  await openSettings()
  await expect(relay).toHaveAttribute('aria-checked','false')
  await expect(allMentions).toHaveAttribute('aria-checked','true')
  await allMentions.click()
  await expect(proactive).toHaveAttribute('aria-checked','false')
  await expect(workerLimit).toHaveCount(0)
  await proactive.click()
  await expect(workerLimit).toHaveValue('4')
  await workerLimit.selectOption('2')
  const saved = await page.evaluate(()=>localStorage.getItem('boteam.user-preferences.v1'))
  for (const theme of ['light','dark'] as const) {
    await page.evaluate(({theme,saved})=>{
      const key = 'boteam.user-preferences.v1'
      localStorage.setItem(key,JSON.stringify({...JSON.parse(saved || '{}'),theme,fontSize:'large'}))
      dispatchEvent(new StorageEvent('storage',{key}))
    },{theme,saved})
    await expect(page.locator('html')).toHaveAttribute('data-appearance',theme)
    await expect(page.locator('html')).toHaveCSS('--font-scale','1.15')
    await expect(relay).toBeVisible()
    await expect(proactive).toBeVisible()
    await expect(workerLimit).toBeVisible()
    await expect(allMentions).toBeVisible()
    assert.ok(await groupDialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1))
  }
  await page.evaluate(saved=>{
    const key = 'boteam.user-preferences.v1'
    if (saved===null) localStorage.removeItem(key)
    else localStorage.setItem(key,saved)
    dispatchEvent(new StorageEvent('storage',{key}))
  },saved)
  await relay.click()
  await respondent.selectOption(first)
  await groupDialog.getByRole('button', {name:'保存修改'}).click()
  await expect(groupDialog).toHaveCount(0)
  await field.fill('写出本周的验收阈值。')
  await field.press('Enter')
  const original = log.getByRole('article').filter({ has: page.locator('.markdown').filter({ hasText: '连续五分钟超过 2%' }) })
  await expect(original).toContainText('@研究助手')
  await expect(log).toContainText('研究助手已接力')
  await expect.poll(async()=> (await read()).tasks.filter(task=>task.chatId===chatId).map(task=>task.botId).sort())
    .toEqual([first,third].sort())
  await original.hover()
  await expect(log.getByRole('button', { name: '引用', exact: true })).toHaveCount(0)
  await button('添加文件或内容').click()
  await page.getByRole('menuitem', { name: /^目标/ }).click()
  const goal = page.getByRole('dialog', { name: '目标', exact: true })
  await goal.getByRole('textbox').fill('单独验证原生目标')
  await goal.getByRole('button', { name: '开始目标' }).click()
  const goalReply = log.getByRole('article').filter({ hasText: '已收到持续目标。' })
  await expect(goalReply).toBeVisible()
  await expect(goalReply.getByRole('button', { name: '引用' })).toHaveCount(0)
  await button('选择接收人').click()
  await page.getByRole('button', { name: /文案助手.*编辑账号/ }).click()
  await field.fill('请检查这个阈值。')
  // Remove an attachment through IPC while its original composer is still open.
  await button('添加文件或内容').click()
  await page.getByRole('menuitem', { name: /^添加文本/ }).click()
  await page.getByRole('textbox', { name: '文本内容' }).fill('用于验证失败后保留草稿')
  await button('添加到消息').click()
  await expect(button('移除附件 添加的文本.txt')).toBeVisible()
  await page.evaluate(async scope => {
    const [file] = await window.boteam.invoke('listAttachments', { scope })
    await window.boteam.invoke('removeAttachment', { scope, id: file!.id })
  }, chatId)
  await button('发送消息').click()
  await expect(page.getByRole('alert')).toContainText('附件不在当前草稿中')
  await expect(field).toHaveValue('请检查这个阈值。')
  await open('另一讨论组')
  await open('消息引用验收')
  await expect(field).toHaveValue('请检查这个阈值。')
  await button('发送消息').click()
  await expect(log).toContainText('阈值已复核。')
  const state = await read()
  const sent = state.messages.find(m => m.chatId === chatId && m.text === '请检查这个阈值。')
  assert.equal(sent!.replyToMessageId, null)
  assert.deepEqual(sent!.recipients, [second])
  assert.deepEqual(state.tasks.filter(t => t.messageId === sent!.id).map(t => t.botId), [second])
  assert.equal(state.nativeThreads.find(thread => thread.chatId === chatId && thread.botId === second)?.cwd, legacy!.initialProjectCwd)
  await openSettings()
  await expect(respondent).toHaveValue(first)
  await respondent.selectOption('mentions')
  await groupDialog.getByRole('button', {name:'保存修改'}).click()
  await expect(groupDialog).toHaveCount(0)
  await page.reload()
  await openSettings()
  await expect(respondent).toHaveValue('mentions')
  await expect(relay).toHaveAttribute('aria-checked','true')
  await expect(proactive).toHaveAttribute('aria-checked','true')
  await expect(workerLimit).toHaveValue('2')
  await groupDialog.getByRole('button', {name:'取消'}).click()
  const note = '仅记录到旧项目群的讨论中。'
  await field.fill(note)
  await field.press('Enter')
  await expect(log).toContainText(note)
  const reopened = await read()
  const noteId = reopened.messages.find(message => message.chatId === chatId && message.text === note)!.id
  assert.ok(!reopened.tasks.some(task => task.messageId === noteId))
  await field.fill('@工程助手 和 @文案')
  await page.getByRole('button',{name:/文案助手.*编辑账号/}).click()
  await expect(field).toHaveValue('@工程助手 和 @文案助手 ')
  await field.pressSequentially('各自确认收到')
  await expect(page.locator('.slash-caption')).toContainText('首轮收件人 · 工程助手、文案助手 · 各自回复')
  await field.press('Enter')
  await expect(log).toContainText('工程助手确认收到。')
  await expect(log).toContainText('文案助手确认收到。')
  const direct=await read()
  const both=direct.messages.find(m=>m.chatId===chatId && m.text.endsWith('各自确认收到'))
  assert.deepEqual(direct.tasks.filter(t=>t.messageId===both?.id).map(t=>t.botId).sort(),[first,second].sort())
  assert.equal(direct.groupReviews.filter(row=>row.chatId===chatId).length,0)
  await field.fill('@工程助手 请向 @文案')
  await page.getByRole('button',{name:/文案助手.*编辑账号/}).click()
  await field.pressSequentially('咨询：阈值应该写成什么格式？')
  await expect(field).toHaveValue('@工程助手 请向 @文案助手 咨询：阈值应该写成什么格式？')
  await expect(page.locator('.slash-caption')).toHaveText('首轮收件人 · 工程助手')
  await field.press('Enter')
  await expect(log).toContainText('已采纳文案助手的格式建议。')
  const dispatched = await read()
  const request = dispatched.messages.find(m=>m.chatId===chatId && m.text.includes('咨询：阈值应该写成什么格式？'))
  assert.deepEqual(request?.recipients,[first])
  assert.equal(dispatched.groupReviews.filter(row=>row.chatId===chatId && row.mode==='question').length,1)
  assert.equal(dispatched.tasks.filter(task=>task.chatId===chatId && task.botId===second).length,3)
  await log.locator('.delegation-disclosure').first().click()
  await expect(log).toContainText('负责文档格式')
  await field.fill('@工程助手 先分阶段调查阈值，再独立复核')
  await expect(page.locator('.slash-caption')).toHaveText('首轮收件人 · 工程助手')
  await field.press('Enter')
  await expect(log).toContainText('分阶段核验汇总完毕。')
  const cards = log.getByRole('region',{name:'受管 Worker'})
  await expect(cards).toHaveCount(2)
  const progress = cards.filter({has:page.getByRole('button',{name:/评审.*check.*已完成/})})
  const completed = progress.getByRole('button',{name:/评审.*check.*已完成/})
  await expect(completed).toBeVisible()
  await expect(progress.locator('.delegation-event-controls').last()).toHaveCSS('opacity','1')
  await completed.click()
  await expect(progress).toContainText('依赖 · collect')
  await expect(progress).toContainText('本地验收记录')
  const afterPlan = await read()
  assert.equal(afterPlan.tasks.filter(row=>row.chatId===chatId && row.botId.startsWith('worker:')).length,2)
  assert.equal(afterPlan.tasks.filter(row=>row.chatId===chatId && row.workers?.state==='closed').length,2)
  await page.reload()
  await expect(completed).toBeVisible()
  console.log('Group messaging checks passed for recipient selection, delegation, managed workers, automatic relays, and draft recovery.')
}

async function verifyGroupPicker(page: Page, expect: typeof import('@playwright/test').expect, resize: (width: number, height: number) => Promise<void>) {
  const ui = picker(page)
  const setting = (id: string) => page.evaluate(async ({ id, chatId }) => {
    const state = await window.boteam.invoke('snapshot')
    return state.composerSettings.find(row => row.chatId === chatId && row.botId === id) || {}
  }, { id, chatId: groupId })
  await ui.trigger.click()
  await expect(ui.card).toBeInViewport({ ratio: 1 })
  await ui.members.selectOption(second)
  await expect(ui.model).toContainText('Sonnet')
  await resize(800, 600)
  await expect(ui.card).toBeInViewport({ ratio: 1 })
  await ui.model.click()
  const single = ui.menu.getByRole('menuitemradio', { name: 'Single level', exact: true })
  await expect(ui.menu).toBeInViewport({ ratio: 1 })
  await single.click()
  await expect.poll(() => setting(second)).toMatchObject({ model: 'single' })
  await expect(ui.menu).toHaveCount(0)
  await expect(ui.model).toBeFocused()
  await ui.card.getByRole('button', { name: 'Fixed', exact: true }).click()
  await expect.poll(() => setting(second)).toMatchObject({ model: 'single', effort: 'fixed' })
  await expect(ui.card.getByRole('slider', { disabled: false })).toHaveCount(0)
  await expect(ui.model).toBeEnabled()
  await ui.model.press('Enter')
  await expect(single).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(ui.menu.getByRole('menuitemradio', { name: 'Basic', exact: true })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => setting(second)).toMatchObject({ model: 'basic', effort: '' })
  await expect(ui.card.getByRole('slider', { disabled: false })).toHaveCount(0)

  await ui.model.press('Escape')
  for (const [label, rows] of [
    ['Token 输出速度', '本轮速度 — 会话均速 67 tok/s'],
    ['缓存命中率', '本轮命中率 — 会话累计 70.5%'],
  ]) {
    await page.getByRole('button', { name: label, exact: true }).focus()
    await expectMetricCopy(expect, page.getByRole('dialog', { name: label, exact: true }), label + ' ' + rows)
    await page.keyboard.press('Escape')
  }
  const ring = page.getByRole('button', { name: '上下文使用情况', exact: true })
  await ring.click()
  const context = page.getByRole('dialog', { name: '上下文使用情况', exact: true })
  await expect(ui.trigger).toContainText('Basic')
  await expect(ring.locator('.ring-track.unknown')).toHaveCount(1)
  await expectMetricCopy(expect, context, '背景信息窗口：暂无用量数据')
  await page.evaluate(({chatId, botId}) => window.boteam.invoke('send', {
    chatId, recipients: [botId], text: '验证模型切换后的上下文',
  }), {chatId: groupId, botId: second})
  await expectMetricCopy(expect, context, '背景信息窗口：7.7% 已用（剩余 92.3%）已用 1,234 标记，共 16,000')
  await expect(ring.locator('.ring-track.unknown')).toHaveCount(0)
  await context.getByRole('combobox').selectOption(first)
  await expectMetricCopy(expect, context, '背景信息窗口：18% 已用（剩余 82%）已用 36,000 标记，共 200,000')
  await context.getByRole('combobox').selectOption(third)
  await expect(ring.locator('.ring-track.unknown')).toHaveCount(1)
  await expectMetricCopy(expect, context, '背景信息窗口：暂无用量数据')
  await context.getByRole('combobox').selectOption(second)
  await context.getByRole('combobox').press('Escape')
  await ui.trigger.click()
  await ui.reset.click()
  await expect.poll(() => setting(second)).toMatchObject({ model: null, effort: null })
  await expect(ui.model).toContainText('Sonnet')
  await expect(ui.slider).toBeEnabled()
  const track = await ui.slider.boundingBox()
  const fill = () => ui.slider.evaluate(el => getComputedStyle(el.parentElement!, '::after').backgroundImage)
  await ui.slider.click({ position: { x: 1, y: track!.height / 2 } })
  await expect.poll(() => setting(second)).toMatchObject({ effort: 'low' })
  await expect(ui.slider).toBeEnabled()
  await ui.slider.press('ArrowRight')
  await expect.poll(() => setting(second)).toMatchObject({ effort: 'medium' })
  await expect.poll(fill).toBe('none')
  await expect(ui.slider).toBeEnabled()
  await ui.slider.press('End')
  await expect.poll(() => setting(second)).toMatchObject({ effort: 'high' })
  await expect.poll(fill).toContain('linear-gradient')
  await expect(ui.slider).toBeFocused()
  await expect(ui.slider).toBeEnabled()
  const y = track!.y + track!.height / 2
  await page.mouse.move(track!.x + track!.width - track!.height / 2, y)
  await page.mouse.down()
  await page.mouse.move(track!.x + track!.height / 2, y, { steps: 10 })
  await expect.poll(fill).toBe('none')
  await page.mouse.up()
  await expect.poll(() => setting(second)).toMatchObject({ effort: 'low' })
  await expect(ui.slider).toBeEnabled()
  await ui.slider.press('End')
  await expect.poll(() => setting(second)).toMatchObject({ effort: 'high' })
  await expect(ui.trigger).toContainText('Sonnet')
  await expect.poll(() => setting(first)).toMatchObject({ model: null, effort: null, permission: 'read-only' })
  await ui.members.selectOption(first)
  await expect(ui.model).toContainText(modelLabelPattern(codexCatalog.models.find(m => m.id === codexCatalog.defaultModel)!))
  await ui.members.selectOption(second)
  await expect(ui.slider).toBeEnabled()
  await ui.slider.press('Escape')
  await expect(ui.trigger).toBeFocused()
  await expect(ui.card).toHaveCount(0)
  await resize(1120, 760)
}

async function expectMetricCopy(expect: typeof import('@playwright/test').expect, panel: Locator, text: string) {
  // Ignore only the member selector; every visible metric and label counts.
  const lines = panel.locator(':scope > :not(.inspect-member)')
  await expect.poll(async () => (await lines.allInnerTexts()).join('').replace(/\s/g, ''))
    .toBe(text.replace(/\s/g, ''))
}

async function verifyQuotaResetHints(page: Page, expect: typeof import('@playwright/test').expect, panel: Locator, trigger: Locator) {
  const times = await page.evaluate(async id => {
    const { quotas } = await window.boteam.invoke('snapshot')
    const windows = quotas.find(q => q.accountId === id && q.scope === 'account')!.windows
    return Object.fromEntries(windows.map(w => [w.minutes, new Date(w.resetsAt!).toLocaleString('zh-CN', {
      month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit',
    })]))
  }, 'account-' + first)
  const hint = page.getByRole('tooltip')
  const short = panel.getByRole('group', { name: /^5 小时/ })
  const week = panel.getByRole('group', { name: /^每周/ })
  await expect(hint).toHaveCount(0)
  await short.hover()
  await expect(hint).toContainText(times[300]!)
  await expect(hint).toBeInViewport({ratio:1})
  await week.hover()
  await expect(hint).toContainText(times[10080]!)
  await expect(hint).toBeInViewport({ratio:1})
  await trigger.hover()
  await expect(hint).toHaveCount(0)
  await panel.getByRole('combobox').focus()
  await page.keyboard.press('Tab')
  await expect(short).toBeFocused()
  await expect(hint).toContainText(times[300]!)
  await page.keyboard.press('Tab')
  await expect(week).toBeFocused()
  await expect(hint).toContainText(times[10080]!)
  await short.hover()
  await expect(week).toBeFocused()
  await expect(hint).toContainText(times[300]!)
}

async function selectVisibleText(page: Page, expect: typeof import('@playwright/test').expect, body: Locator, excerpt: string) {
  await page.evaluate(async () => { await document.fonts.ready })
  // A fully visible line at the edge of the scroller still triggers native
  // auto-scroll during a drag. Move the source away from that edge first.
  await body.evaluate(node => node.scrollIntoView({ block:'center', inline:'nearest', behavior:'instant' }))
  const measure = () => body.evaluate((node, excerpt) => {
    const walker = document.createTreeWalker(node,NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const start = (text as Text).data.indexOf(excerpt)
      if (start < 0) continue
      const range = document.createRange()
      range.setStart(text,start); range.setEnd(text,start + excerpt.length)
      const rects = [...range.getClientRects()]
      const a = rects[0], b = rects.at(-1)
      const x = a!.left + 2, y = a!.top + a!.height/2
      const endX = b!.right - 2, endY = b!.top + b!.height/2
      const from = document.caretPositionFromPoint(x,y)
      const to = document.caretPositionFromPoint(endX,endY)
      const ready = from?.offsetNode===text && from.offset===start &&
        to?.offsetNode===text && to.offset===start+excerpt.length
      return { x, y, endX, endY, ready }
    }
    throw new Error('Missing selection fixture')
  }, excerpt)
  // Verify both caret positions after hover and layout have settled. Keep
  // the real drag and exact selection check, including for wrapped text.
  let points = await measure()
  await expect.poll(async () => {
    points = await measure()
    await page.mouse.move(points.x,points.y)
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const current = await measure()
    return {
      ready: current.ready,
      stable: current.x === points.x && current.y === points.y && current.endX === points.endX && current.endY === points.endY,
    }
  }, { message:'Drag endpoints for '+excerpt }).toEqual({ready:true,stable:true})
  await page.mouse.down()
  await page.mouse.move(points.endX,points.endY,{steps:8})
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => getSelection()!.toString()), {
    message:'Mouse selection for '+excerpt+' at '+JSON.stringify(points),
  }).toBe(excerpt)
}

async function verifySelectionSideChat(page: Page, expect: typeof import('@playwright/test').expect) {
  const selectMessage = (id: string, excerpt: string) => selectVisibleText(page, expect, page.locator(`#message-${id} [data-annotation-source]`).last(), excerpt)
  const button = (name: string) => page.getByRole('button', {name, exact:true})
  const log = page.getByRole('log', {name:'侧边聊天消息'})
  const field = page.getByRole('textbox', {name:'侧边聊天问题'})
  const main = page.getByRole('textbox', {name:'消息内容', exact:true})
  await page.getByTitle('工程助手', {exact:true}).click()
  await main.fill('主聊天未发送的草稿')
  await selectMessage('direct-answer', '可以先选择批准方式')
  await button('在侧边聊天中提问').click()
  await expect(page.locator('.wp-side-excerpt')).toContainText('可以先选择批准方式')
  await field.fill('侧聊验收问题一')
  await field.press('Enter')
  await expect(log).toContainText('侧聊第一轮已答复。')
  await field.fill('侧聊验收问题二')
  await field.press('Enter')
  await expect(log).toContainText('侧聊第二轮已答复。')
  await expect(page.getByRole('log', {name:'消息记录'})).not.toContainText('侧聊验收问题')
  await expect(main).toHaveValue('主聊天未发送的草稿')
  await page.getByTitle(project, {exact:true}).first().click()
  await selectMessage('writing-reply', '额度圆环在聚焦时')
  await expect(button('添加到对话')).toBeVisible()
  await expect(button('引用')).toHaveCount(0)
  await button('在侧边聊天中提问').click()
  await expect(page.getByRole('combobox', {name:'侧边聊天成员'})).toHaveValue(second)
  await expect(button('在侧边聊天中提问')).toHaveCount(0)
  await expect(log).not.toContainText('侧聊验收问题')
  await field.fill('群聊侧问验收')
  await field.press('Enter')
  await expect(log).toContainText('群聊侧问已答复。')
  await expect(page.getByRole('log', {name:'消息记录'})).not.toContainText('群聊侧问验收')
  await page.getByTitle('工程助手', {exact:true}).click()
  await expect(main).toHaveValue('主聊天未发送的草稿')
  await selectMessage('direct-answer', '可以先选择批准方式')
  await button('在侧边聊天中提问').click()
  await expect(log).toContainText('侧聊第二轮已答复。')
  await expect(log).not.toContainText('群聊侧问验收')
  await field.fill('侧聊待处理验收')
  await field.press('Enter')
  await expect(page.getByRole('radio',{name:'了解'})).toBeVisible()
  await expect(page.locator('.topbar .activity-count')).toHaveText('1')
  await button('活动').click()
  const row=page.locator('.inbox-rows [data-kind=questions]').filter({hasText:'侧边聊天'})
  await expect(row).not.toContainText('私有侧聊问题')
  await row.click()
  await page.getByRole('radio',{name:'了解'}).check()
  await button('提交回答').click()
  await expect(log).toContainText('侧聊回答已记录。')
  await expect(main).toHaveValue('主聊天未发送的草稿')
  await expect(page.locator('.topbar .activity-count')).toHaveCount(0)
}

async function drawImageRegion(page: Page, panel: Locator, left: number, right: number) {
  const img = panel.locator('img[data-annotation-region-source]')
  const box = await img.boundingBox()
  await page.mouse.move(box!.x + left * box!.width, box!.y + 0.2 * box!.height)
  await page.mouse.down()
  await page.mouse.move(box!.x + right * box!.width, box!.y + 0.7 * box!.height, {steps:6})
  await page.mouse.up()
}

async function writeColorBlocks(page: Page, root: string) {
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 160; canvas.height = 100
    const ctx = canvas.getContext('2d')
    ctx!.fillStyle = 'red'; ctx!.fillRect(0,0,80,100)
    ctx!.fillStyle = 'blue'; ctx!.fillRect(80,0,80,100)
    return canvas.toDataURL().split(',')[1]!
  })
  await writeFile(join(root,'color-blocks.png'), Buffer.from(png,'base64'))
}

async function verifyRegionDelivery(page: Page, expect: typeof import('@playwright/test').expect) {
  const main = page.getByRole('textbox', {name:'消息内容', exact:true})
  const log = page.getByRole('log', {name:'消息记录'})
  await main.fill('打开选区验收图片')
  await main.press('Enter')
  const file = log.getByRole('button', {name:'color-blocks.png',exact:true})
  await file.click()
  const panel = page.getByRole('tabpanel').filter({has:page.locator('img[data-annotation-region-source]')})
  const button = (name: string) => page.getByRole('button', {name, exact:true})
  await panel.getByRole('button', {name:'框选区域'}).click()
  await drawImageRegion(page, panel, 0.05,0.4)
  await button('添加到对话').click()
  const comment = page.getByRole('textbox', {name:'可选评论'})
  await comment.fill('检查红色区域')
  await comment.press('Enter')
  await expect(button('原文注释 1')).toBeVisible()
  await button('发送消息').click()
  await expect(log).toContainText('主聊天收到红色裁图。')
  await drawImageRegion(page, panel, 0.59,0.94)
  await button('在侧边聊天中提问').click()
  const question = page.getByRole('textbox', {name:'侧边聊天问题'})
  await question.fill('检查蓝色区域')
  await question.press('Enter')
  await expect(page.getByRole('log', {name:'侧边聊天消息'})).toContainText('侧聊收到蓝色裁图。')
  await expect(log).not.toContainText('检查蓝色区域')
  await expect(button('1 条注释')).toHaveCount(0)
}

async function verifyGroupAnnotations(page: Page, expect: typeof import('@playwright/test').expect) {
  const button = (name: string) => page.getByRole('button', {name, exact:true})
  const main = page.getByRole('textbox', {name:'消息内容', exact:true})
  const log = page.getByRole('log', {name:'消息记录'})
  async function annotate(locator: Locator, excerpt: string, comment: string) {
    await selectVisibleText(page, expect, locator, excerpt)
    await button('添加到对话').click()
    const field = page.getByRole('textbox', {name:'可选评论'})
    if (comment) await field.fill(comment)
    await field.press('Enter')
  }

  await page.getByTitle(project, {exact:true}).first().click()
  await annotate(log.locator('[data-annotation-source-id="question"]'), '窄窗口', '待删除注释')
  await annotate(log.locator('[data-annotation-source-id="writing-reply"]'), '额度圆环在聚焦时', '来源是群聊消息')
  await log.getByRole('button', {name:noteName,exact:true}).click()
  const panel = page.getByLabel('右侧工作区').locator('.wp-tab-body:not([hidden])')
  await annotate(panel.locator('.fp-doc-page p'), '检查输入框的键盘操作', '初稿评论')

  await button('3 条注释').click()
  await button('编辑注释 3').click()
  const edit = page.getByRole('textbox', {name:'用户评论'})
  await edit.fill('只核对 @研究助手 这个称呼')
  await edit.press('Enter')
  await button('删除注释 1').click()
  await expect(button('2 条注释')).toBeVisible()
  await log.getByRole('button', {name:'color-blocks.png',exact:true}).click()
  await panel.getByRole('button', {name:'框选区域'}).click()
  await drawImageRegion(page, panel, 0.05,0.4)
  await button('添加到对话').click()
  const cropComment = page.getByRole('textbox', {name:'可选评论'})
  await cropComment.fill('群聊审阅截图')
  await cropComment.press('Enter')
  await expect(button('原文注释 3')).toBeVisible()

  for (const member of [/工程助手.*项目账号/, /文案助手.*编辑账号/]) {
    await button('选择接收人').click()
    await page.getByRole('button', {name:member}).click()
  }
  await page.getByTitle('工程助手', {exact:true}).click()
  await expect(button('3 条注释')).toHaveCount(0)
  await page.getByTitle(project, {exact:true}).first().click()
  await page.reload()
  await button('3 条注释').click()
  const summary = page.getByRole('group', {name:'3 条注释',exact:true})
  await expect(summary).toContainText('额度圆环在聚焦时')
  await expect(summary).toContainText(noteName)
  await expect(summary).toContainText('只核对 @研究助手 这个称呼')
  await expect(summary).toContainText('群聊审阅截图')
  await expect(summary).not.toContainText('待删除注释')
  await expect(summary.locator('img')).toBeVisible()
  await main.focus()
  await expect(main).toHaveValue('')
  await expect(button('移除接收人 工程助手')).toBeVisible()
  await expect(button('移除接收人 文案助手')).toBeVisible()
  await button('发送消息').click()
  await expect(button('3 条注释')).toHaveCount(0)
  for (const name of ['工程助手','文案助手'])
    await expect(log).toContainText(name + '已收到群聊选区和红色裁图。')
  const snapshot = await page.evaluate(() => window.boteam.invoke('snapshot'))
  const sent = snapshot.messages.find(m => m.chatId === groupId && m.author === 'user' && m.text.includes('群聊审阅截图'))
  assert.deepEqual(sent!.recipients.toSorted(), [first,second].toSorted())
  assert.equal(sent!.attachments.length, 1)
  assert.equal(sent!.replyToMessageId, null)
  assert.deepEqual(snapshot.tasks.filter(t => t.messageId === sent!.id).map(t => t.botId).toSorted(), [first,second].toSorted())
  await expect(log.getByRole('button', {name:'引用',exact:true})).toHaveCount(0)
}

async function verifyDraftRecovery(app: ElectronApplication, page: Page, expect: typeof import('@playwright/test').expect) {
  const field = page.getByRole('textbox', {name:/^(新对话消息|消息内容)$/})
  const button = (name: string) => page.getByRole('button', {name,exact:true})
  const hold = (value: boolean) => app.evaluate(({app}, value) => app.holdDraftReply(value), value)
  const seedDraft = async (committed: boolean, permission: string) => {
    const id = await page.evaluate(async ({bot,committed,permission,message}) => {
      const id = crypto.randomUUID(), key = 'draft:'+id
      const draft = { id,kind:'direct' as const,members:[bot] }
      if (committed) await window.boteam.invoke('sendDraft', {
        draft,text:message,recipients:[bot],settings:{[bot]:{permission:'read-only'}},
      })
      // Load an existing installation's draft, including a possible edit
      // made by a second window while the first reply was still in flight.
      localStorage.setItem('boteam:chat-drafts', JSON.stringify({[key]:draft}))
      localStorage.setItem('boteam:composer-inputs', JSON.stringify({[key]:{
        text:committed ? '下一条待发消息' : message, settingsByBot:{[bot]:{permission}},
        pausedGoals:committed ? {[bot]:'核对用量'} : {},
      }}))
      localStorage.setItem('boteam:page',key)
      return id
    }, {bot:first,committed,permission,message:firstDraftMessage})
    await page.reload()
    return id
  }
  await expect(page.locator('.window-title')).toBeVisible()
  const id = await seedDraft(true, 'default')
  await expect(field).toHaveValue('下一条待发消息')
  const review = page.getByRole('group', {name:'待应用的草稿设置'})
  await expect(review).toContainText('核对用量')
  await expect(button('发送消息')).toBeDisabled()
  await field.press('Enter')
  await expect(field).toHaveValue('下一条待发消息')
  await button('应用草稿设置').click()
  await expect(review).toHaveCount(0)
  await expect(button('发送消息')).toBeEnabled()
  const result = await page.evaluate(async ({chatId,botId}) => {
    const state = await window.boteam.invoke('snapshot')
    return [state.composerSettings.find(s=>s.chatId===chatId && s.botId===botId)?.permission,
      (await window.boteam.invoke('threadGoal',{chatId,botId,action:'get'})).goal,
      state.messages.filter(m=>m.chatId===chatId && m.author==='user').length]
  }, {chatId:id,botId:first})
  assert.deepEqual(result,['default',{objective:'核对用量',status:'paused'},1])
  await seedDraft(true, 'unsupported')
  await button('应用草稿设置').click()
  await expect(page.getByText(/不支持所选权限模式/)).toBeVisible()
  await expect(button('发送消息')).toBeDisabled()
  await button('保留会话设置').click()
  await expect(button('发送消息')).toBeEnabled()
  await expect(field).toHaveValue('下一条待发消息')
  const original = await seedDraft(false, 'read-only')
  await expect(field).toHaveValue(firstDraftMessage)
  await hold(true)
  try {
    await field.press('Enter')
    await expect.poll(() => page.evaluate(async id => {
      const state = await window.boteam.invoke('snapshot')
      return state.messages.some(m=>m.id===id && Boolean(m.draftDigest))
    },original)).toBe(true)
    await page.reload()
    await expect(page.getByRole('log')).toContainText('首条任务已采用只读权限。')
    await expect(field).toHaveValue('')
    await expect(review).toHaveCount(0)
  } finally { await hold(false) }
  console.log('Passed draft migration, pending settings, paused goals and reload before first-send acknowledgement.')
}

async function verify() {
  const { expect } = await import('@playwright/test')
  const { launchCredentialFixture } = await import('./isolated-credential-storage.mts')
  const root = await mkdtemp(join(tmpdir(), 'boteam-composer-ui-'))
  const { values: { screenshot, 'draft-recovery': draftRecovery, 'selection-chat': selectionChat, 'picker-screenshots': pickerScreenshots, 'menu-screenshots': menuScreenshots, 'slash-screenshots': slashScreenshots } } = parseArgs({
    options: { 'draft-recovery': { type: 'boolean' }, 'selection-chat': { type: 'boolean' }, screenshot: { type: 'string' }, 'picker-screenshots': { type: 'string' }, 'menu-screenshots': {type:'string'}, 'slash-screenshots': {type:'string'} },
  })
  let app!: ElectronApplication
  try {
    await seed(root)
    app = await launchCredentialFixture(root, { args: [fileURLToPath(import.meta.url)] })
    const page = await app.firstWindow()
    page.setDefaultTimeout(9_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    async function resize(width: number, height: number) {
      await app.evaluate(({ BrowserWindow }, [w,h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!,h!), [width,height])
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width)
    }
    await resize(1120, 760)
    if (draftRecovery) {
      await verifyDraftRecovery(app, page, expect)
      assert.deepEqual(errors, [])
      return
    }
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const panel = (name: string) => page.getByRole('dialog', { name, exact: true })
    const catalogFixture = (change = {}) => app.evaluate(({ app }, change) => app.fixtureModelCatalog(change), change)
    const commandFixture = (change = {}) => app.evaluate(({ app }, change) => app.fixtureCommands(change), change)
    await writeColorBlocks(page, root)
    if (selectionChat) {
      await verifyComposerAnnotations(page, expect)
      await verifySelectionSideChat(page, expect)
      await verifyRegionDelivery(page, expect)
      await verifyGroupAnnotations(page, expect)
      assert.deepEqual(errors, [])
      console.log('Passed private and group annotation delivery, cropped image pixels, draft recovery, explicit recipients and isolated side chat desktop checks.')
      return
    }
    const fixtureAccounts = [first, second, third].map(id => 'account-' + id)
    await expect.poll(async () => {
      const reads = await catalogFixture()
      return fixtureAccounts.every(id => (reads[id] ?? 0) > 0)
    }).toBe(true)
    await verifyCommandCache(page, expect, commandFixture)
    await verifyGroupMessaging(page, expect)
    await verifyComposerAnnotations(page, expect)
    // Count the group's own asynchronous catalog read separately from the
    // next visit to the direct chat. Neither visit may read the catalog twice.
    const beforeGroup = (await catalogFixture())['account-' + first] ?? 0
    await page.getByTitle(project, { exact: true }).click()
    await expect(page.locator('#message-question')).toBeVisible()
    await expect.poll(async () => (await catalogFixture())['account-' + first]).toBe(beforeGroup + 1)
    await verifyDirectPicker(page, expect, pickerScreenshots, catalogFixture)
    await verifyToolbarHints(page, expect, menuScreenshots)
    await verifyActionMenus(page, expect, menuScreenshots, resize)
    await verifyNativeQuestions(page, expect)
    await verifyTurnControls(app, page, expect)
    await page.getByTitle(project, { exact: true }).click()
    const composer = page.getByRole('textbox', { name: '消息内容' })
    async function pick(menu: string | RegExp) {
      await button('添加文件或内容').click()
      await panel('添加文件或内容').getByRole('menuitem', { name: menu }).click()
    }
    await button('聊天概览').click()
    await button('添加来源').click()
    await expect(button('移除附件 ' + noteName)).toBeVisible()
    await button('聊天概览').click()
    await panel('聊天概览').getByRole('button', { name: folderName, exact:true }).click()
    const workspace = page.getByRole('complementary', { name:'右侧工作区' })
    await workspace.getByRole('button', { name:'notes.md', exact:true }).click()
    await expect(workspace).toContainText('快照中的文件夹')
    await workspace.getByRole('button', { name:'关闭右侧工作区' }).click()
    await pick(/^添加文本/)
    await panel('添加文本').getByRole('textbox', { name: '文本内容' }).fill('请检查键盘的 Tab 顺序。')
    await button('添加到消息').click()
    await expect(button('移除附件 添加的文本.txt')).toBeVisible()
    await pick(/^附加编辑器选区/)
    await panel('附加编辑器选区').getByRole('textbox').fill('const selection = 42;')
    await button('添加到消息').click()
    await expect(button('移除附件 编辑器选区.txt')).toBeVisible()
    await pick(/^绘图/)
    await expect(button('添加到消息')).toBeDisabled()
    const canvas = await page.locator('canvas[aria-label="草图画布"]').boundingBox()
    await page.mouse.move(canvas!.x + 50,canvas!.y + 30)
    await page.mouse.down()
    await page.mouse.move(canvas!.x + 100,canvas!.y + 70,{ steps: 12 })
    await page.mouse.up()
    await button('添加到消息').click()
    await expect(button('移除附件 草图.png')).toBeVisible()
    // Simulate DOM file transfer without changing the user's system clipboard.
    for (const action of ['drop', 'paste']) {
      const filename = action + '.bin'
      await composer.evaluate((field, {action,filename}) => {
        const data = new DataTransfer()
        data.items.add(new File([new Uint8Array([42,0,255])], filename))
        const event = action === 'drop'
          ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
          : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data })
        field.dispatchEvent(event)
      }, {action,filename})
      await button('移除附件 ' + filename).click()
      await expect(button('移除附件 ' + filename)).toHaveCount(0)
    }
    await page.reload()
    await expect(button('移除附件 ' + noteName)).toBeVisible()
    await expect(button('移除附件 添加的文本.txt')).toBeVisible()
    await button('选择接收人').click()
    await page.getByRole('button', { name: /工程助手.*项目账号/ }).click()
    await expect(button('移除接收人 工程助手')).toBeVisible()
    await button('更改权限').click()
    await button('了解更多').click()
    await button('使用只读模式').click()
    await expect(button('更改权限')).toHaveText('只读')
    const closeGroupPanel = button('关闭群组面板')
    if (await closeGroupPanel.isVisible()) await closeGroupPanel.click()
    await verifyGroupPicker(page, expect, resize)
    await expect(button('更改权限')).toHaveText('默认权限')
    await button('添加文件或内容').click()
    await expect(panel('添加文件或内容')).toContainText('部分原生功能列表当前不可用。')
    await expect(panel('添加文件或内容')).not.toContainText('没有可添加的插件或技能')
    await expect(panel('添加文件或内容').getByRole('menuitem',{name:/^文件和文件夹/})).toBeEnabled()
    await page.keyboard.press('Escape')
    const quota = button('模型剩余额度')
    await quota.hover()
    const quotaPanel = panel('模型剩余额度')
    await expectMetricCopy(expect, quotaPanel, '模型剩余额度 5 小时 — 每周 剩余 67%')
    await expect(quota.locator('svg g')).toHaveCount(1)
    await quota.click()
    await quotaPanel.getByRole('combobox').selectOption(first)
    await expectMetricCopy(expect, quotaPanel, '模型剩余额度 5 小时 剩余 82% 每周 剩余 67%')
    await expect(quota.locator('svg g')).toHaveCount(2)
    await verifyQuotaResetHints(page, expect, quotaPanel, quota)
    await quotaPanel.getByRole('combobox').press('Escape')
    await button('Token 输出速度').hover()
    await expectMetricCopy(expect, panel('Token 输出速度'), 'Token 输出速度 本轮速度 86.4 tok/s 会话均速 79.2 tok/s')
    await page.keyboard.press('Escape')
    await button('缓存命中率').hover()
    await expectMetricCopy(expect, panel('缓存命中率'), '缓存命中率 本轮命中率 78.5% 会话累计 76%')
    await page.keyboard.press('Escape')
    await button('上下文使用情况').focus()
    await expectMetricCopy(expect, panel('上下文使用情况'), '背景信息窗口：18% 已用（剩余 82%）已用 36k 标记，共 200k')
    await page.keyboard.press('Escape')
    const [speedBox, cacheBox, contextBox, quotaBox] = await Promise.all([
      button('Token 输出速度').boundingBox(),
      button('缓存命中率').boundingBox(),
      button('上下文使用情况').boundingBox(),
      button('模型剩余额度').boundingBox(),
    ])
    assert.ok(
      speedBox!.x < cacheBox!.x && cacheBox!.x < contextBox!.x && contextBox!.x < quotaBox!.x,
      'Token speed and cache hit icons must sit immediately to the left of context and quota rings',
    )
    await resize(800, 600)
    const controls = ['添加文件或内容','更改权限','选择接收人','Token 输出速度','缓存命中率','上下文使用情况','模型剩余额度','更换模型和思考强度','发送消息']
    for (const name of controls) {
      const control = button(name)
      await expect(control).toBeInViewport({ratio:1})
      const box = await control.boundingBox()
      assert.ok(box!.width > 0, name + ' was collapsed')
    }
    await quota.focus()
    await expect(quotaPanel).toBeInViewport({ratio:1})
    await page.keyboard.press('Escape')
    await resize(1120, 760)
    await pick(/^计划模式/)
    await pick(/^代码审查/)
    await expect(button('移除 代码审查')).toBeVisible()
    await composer.fill('请按清单复核键盘操作，并记录需要调整的地方。')
    if (screenshot) {
      await quota.click()
      await expect(quotaPanel).toContainText('82%')
      await page.screenshot({path: screenshot, animations:'disabled', scale:'device'})
    }
    // File-only messages remain sendable to a single selected group member.
    await composer.fill('')
    await expect(button('移除接收人 工程助手')).toBeVisible()
    await rm(join(root,noteName))
    await rm(join(root,folderName), {recursive:true})
    await button('发送消息').click()
    await expect(page.getByRole('log')).toContainText('已收到评审清单和文字片段')
    const state = await page.evaluate(() => window.boteam.invoke('snapshot'))
    const sent = state.messages.find(m => m.attachments.length)
    assert.equal(sent!.text, '')
    assert.deepEqual(sent!.recipients, [first])
    assert.deepEqual(sent!.attachments.map(a => a.name), [noteName, folderName, '添加的文本.txt', '编辑器选区.txt', '草图.png'])
    assert.deepEqual(state.tasks.filter(t => t.messageId === sent!.id).map(t => [t.botId,t.status]), [[first,'done']])
    assert.equal(state.composerSettings.find(s => s.botId === second)!.effort, 'high')
    await button('设置').click()
    await button('代理').click()
    const agentsHeading = page.getByRole('heading', {name:'代理',level:1})
    await expect(agentsHeading).toBeVisible()
    await page.reload()
    await expect(agentsHeading).toBeVisible()
    await button('首页').click()
    await page.getByTitle(project, {exact:true}).click()
    await expect(button('更换模型和思考强度')).toBeVisible()
    await expect(composer).toBeFocused()
    const restored = picker(page)
    await restored.trigger.click()
    await restored.members.selectOption(second)
    await expect(restored.model).toContainText('Sonnet')
    await expect(restored.slider).toHaveValue((await restored.slider.getAttribute('max'))!)
    await verifySlash(page, expect, slashScreenshots, commandFixture)
    await page.locator('[data-bot-id="'+first+'"] .sidebar-bot-heading > button.rail-row').click({button:'right'})
    await page.getByRole('menuitem',{name:'Bot 设置…',exact:true}).click()
    const botPanel = page.getByRole('complementary',{name:'工程助手 的 Bot 面板'})
    await botPanel.getByRole('button',{name:/^协作/}).click()
    const delegation = botPanel.getByRole('switch',{name:'私聊主动委派'})
    const codeWork = botPanel.getByRole('combobox',{name:'代码工作',exact:true})
    const questions = botPanel.getByRole('combobox',{name:'向我提问',exact:true})
    await expect(codeWork).toHaveValue('workers')
    await expect(questions).toHaveValue('needs-you')
    await codeWork.selectOption('self')
    await expect(codeWork).toHaveValue('self')
    await questions.selectOption('chat')
    await expect(questions).toHaveValue('chat')
    await expect.poll(async()=>page.evaluate(async id=>{
      const bot=(await window.boteam.invoke('snapshot')).bots.find(row=>row.id===id)
      return [bot?.codeWork,bot?.questions]
    },first)).toEqual(['self','chat'])
    await expect(delegation).toBeEnabled()
    await expect(delegation).toHaveAttribute('aria-checked','true')
    await delegation.click()
    await expect(delegation).toHaveAttribute('aria-checked','false')
    await expect.poll(async()=>page.evaluate(async id=>
      (await window.boteam.invoke('snapshot')).bots.find(bot=>bot.id===id)?.proactiveDelegation,first)).toBe(false)
    assert.deepEqual(errors, [])
    console.log('Electron composer checks passed with isolated local fixtures.')
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
}

if (process.versions.electron) await launchFixtureMain()
else await verify()
