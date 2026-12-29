// Offline, with disposable Git repositories. The UI reopens the receipts
// produced by normal workspace turns after a full process restart.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { expect, type ElectronApplication } from '@playwright/test'
import { Workspace } from '../desktop/workspace.mts'
import { isRecord } from '../shared/guards.mts'
import { fixtureAdapter } from '../tests/fixtures/agent-adapter.mts'
import type { WorkspaceTask } from '../tests/fixtures/task.mts'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-delivery-')))
const profile=join(root,'profile'), project=join(root,'project'), home=join(root,'home'), bin=join(home,'.local','bin')
const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=Tests','-c','user.email=test@example.invalid',
  '-c','commit.gpgSign=false','-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8'}).trim()
const errors:string[]=[]
let app:ElectronApplication|undefined
const captureDir=process.env.BOTEAM_REVIEW_SCREENSHOTS
const decision='选择发布窗口'
const privateAsk='确认首页配色'
const groupName='产品交付'
const byName=new Map<string,string>()

async function seed() {
  await mkdir(bin,{recursive:true})
  await writeFile(join(bin,'codex'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  await mkdir(project)
  git(project,'init','-q')
  await writeFile(join(project,'release.txt'),'before\n')
  git(project,'add','.')
  git(project,'commit','-qm','base')
  const adapter=fixtureAdapter({permissionModes:['default','ask','read-only','full'],async run(turn:WorkspaceTask){
    const {bot,cwd,workerTools}=turn
    turn.emit({type:'identity',key:turn.account.identity,value:'fixture'})
    turn.emit({type:'session',value:turn.threadId || randomUUID()})
    const plan=workerTools?.find(t=>t.definition.name==='worker_plan')
    const report=workerTools?.find(t=>t.definition.name==='worker_report')
    if(plan) {
      await plan.call({steps:[{key:'build',task:'修复导出文件',mode:'implement'}]})
    } else if (report || bot.name!=='负责人') {
      const label=report?'Worker':bot.name
      byName.set(label,cwd)
      await writeFile(join(cwd,'release.txt'),label+' delivered\n')
      git(cwd,'add','.')
      git(cwd,'commit','-qm',label)
      if(report) {
        const schema=report.definition.inputSchema
        assert.ok(isRecord(schema) && isRecord(schema.properties))
        const field=(key:string)=>{
          const property=isRecord(schema.properties) && schema.properties[key]
          assert.ok(isRecord(property)&&Array.isArray(property.enum))
          return property.enum[0]
        }
        await report.call({taskId:field('taskId'),dispatchId:field('dispatchId'),type:'worker_done',outcome:'succeeded',
          body:'已提交导出修复',evidence:['checked release.txt']})
      }
    }
    turn.emit({type:'text',value:'交付完成'})
  }})
  const ws=new Workspace({root:profile,adapters:{codex:adapter},locate:async()=>({bin:join(bin,'codex'),source:home,appInstalled:true})})
  try {
    ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('local','codex','fixture',?)",JSON.stringify({status:'ready',source:home,managed:false,bin:join(bin,'codex')}))
    const create=(name:string)=>ws.handle('createBot',{name,accountId:'local',cwd:project})
    const a=await create('前端'), b=await create('接口'), lead=await create('负责人')
    const projectId=await ws.handle('createProject',{name:'发布项目',folders:[project]})
    const chatId=await ws.handle('createChat',{kind:'group',name:groupName,projectId,members:[a,b]})
    const drain=async()=>{
      while(ws.lanes.size) await Promise.all([...ws.lanes.values()])
      assert.deepEqual(ws.db.all("SELECT error FROM tasks WHERE status<>'done'"),[])
    }
    await ws.handle('send',{chatId,text:'分别更新发布文件',recipients:[a,b]})
    await drain()
    ws.botProfiles.items.create({chatId,botId:a,title:decision,status:'needs_you',ask:'周三还是周四？',options:['周三','周四']})
    const personal=await ws.handle('botHome',{id:a})
    ws.botProfiles.items.create({chatId:personal,botId:a,title:privateAsk,status:'needs_you',ask:'沿用现有配色吗？',options:['沿用','调整']})
    await ws.handle('botConfigure',{id:lead,proactiveDelegation:true})
    const direct=await ws.handle('botHome',{id:lead})
    await ws.handle('send',{chatId:direct,text:'修复导出模块',recipients:[lead]})
    await drain()
    assert.equal(byName.size,3)
    await ws.handle('finishOnboarding')
    return {chatId,direct,a}
  } finally { await ws.close() }
}

try {
  const {direct}=await seed()
  app=await launchCredentialFixture(profile,{env:{HOME:home,USERPROFILE:home,PATH:[bin,'/usr/bin','/bin'].join(delimiter),
    ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]))}})
  const page=await app.firstWindow()
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(9000)
  const capture=async(name:string)=>{
    if(captureDir) await page.screenshot({path:join(captureDir,name+'.png')})
  }
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const inbox=button('活动')
  await expect(page.locator('.workspace-navigation').getByRole('button',{name:'等我处理'})).toHaveCount(0)
  await expect(inbox.locator('.activity-count')).toHaveText('2')
  await inbox.click()
  const activity=page.getByRole('dialog',{name:'活动',exact:true})
  await expect(activity).toBeVisible()
  await expect(activity.getByRole('button',{name:/等我处理/})).toHaveAttribute('aria-pressed','true')
  const entries=page.locator('.inbox-rows [data-kind=item]')
  const item=entries.filter({hasText:decision})
  await expect(entries).toHaveCount(2)
  await expect(item).toContainText(decision)
  await expect(item).toContainText('发布项目')
  const search=page.getByRole('searchbox',{name:'搜索动态'})
  await expect(entries.filter({hasText:privateAsk}).locator('.inbox-copy small')).toHaveText('前端 · 主聊天')
  await search.fill('主聊天')
  await expect(entries).toHaveCount(1)
  await expect(entries).toContainText(privateAsk)
  await search.fill('不存在的项目')
  await expect(item).toHaveCount(0)
  await search.fill('发布项目')
  await expect(entries).toHaveCount(1)
  await search.fill('前端')
  await expect(entries).toHaveCount(2)
  await expect(item).toBeVisible()
  await search.clear()
  await capture('inbox')
  await item.click()
  await expect(page.locator('.item-detail h2')).toContainText(decision)
  await expect(activity).toHaveCount(0)
  await expect(inbox.locator('.activity-count')).toHaveText('2')
  const groupHome=page.locator('.group-items-panel')
  await expect(groupHome.locator('.item-position')).toHaveText('1 / 1')
  await expect(groupHome.getByRole('button',{name:'下一个事项'})).toBeDisabled()
  await groupHome.getByRole('button',{name:'主页',exact:true}).click()
  const needs=groupHome.locator('.item-group.needs_you')
  await expect(needs.getByRole('button',{name:/等我处理/})).toContainText('1')
  await expect(groupHome.locator('.item-open').filter({hasText:decision})).toHaveCount(1)
  // A cold start can open a group without ever loading an individual Bot's workbench.
  await expect(groupHome.locator('.bot-workbench-bar')).toHaveCSS('display','flex')
  await expect(groupHome.locator('.bwt-scroll')).toHaveCSS('overflow-y','auto')
  await expect(groupHome).toHaveCSS('display','flex')
  await expect(groupHome).not.toContainText(privateAsk)
  await capture('inbox-group')
  await groupHome.getByRole('button',{name:'筛选事项'}).click()
  const scope=groupHome.getByRole('combobox',{name:'事项范围'})
  await expect(scope).toHaveValue('group')
  await scope.selectOption('all')
  await expect(needs.locator('.item-open')).toHaveCount(2)
  await expect(needs).toContainText(privateAsk)
  await groupHome.getByRole('checkbox',{name:/主聊天/}).check()
  await expect(needs.locator('.item-open')).toHaveCount(1)
  await expect(needs).not.toContainText(decision)
  await groupHome.getByRole('button',{name:'清除筛选'}).click()
  await expect(scope).toHaveValue('group')
  await groupHome.getByRole('button',{name:'筛选事项'}).click()
  await expect(needs).not.toContainText(privateAsk)
  await needs.locator('.item-open').filter({hasText:decision}).click()
  await expect(page.locator('.item-detail h2')).toContainText(decision)
  const deliveries=page.locator('.delivery-link')
  await expect(deliveries).toHaveCount(2)
  await deliveries.first().click()
  const panel=page.getByRole('tabpanel').filter({has:page.locator('.wp-review-tabs')})
  const committed=panel.getByRole('button',{name:/从基线到提交/})
  const working=panel.getByRole('button',{name:/当前未提交/})
  const file=panel.locator('.wp-list-row').filter({hasText:'release.txt'})
  await expect(committed).toHaveAttribute('aria-pressed','true',{timeout:15000}).catch(async error=>{
    console.log(await page.locator('.workspace-panel').allTextContents(),errors)
    await capture('delivery-debug')
    throw error
  })
  await expect(working).toHaveText(/0$/)
  await expect(panel.locator('.wp-overlap')).toContainText(/前端|接口/)
  await file.click()
  const added=panel.locator('.wp-add').filter({hasText:'delivered'})
  await expect(added).toBeVisible()
  const version=await panel.locator('.wp-review-info code').textContent()
  assert.match(version || '',/^[a-f0-9]{10} → [a-f0-9]{10}$/)
  const label=(await added.innerText()).includes('前端')?'前端':'接口'
  await capture('delivery')
  await added.evaluate(element=>{
    const range=document.createRange()
    range.selectNodeContents(element)
    const selection=window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await button('添加到对话').click()
  const comment=page.getByRole('textbox',{name:'可选评论'})
  await comment.fill('请复核这一行')
  await comment.press('Enter')
  await button('1 条注释').click()
  const annotation=page.getByRole('group',{name:'1 条注释'})
  await expect(annotation).toContainText('请复核这一行')
  await expect(annotation).toContainText(version!.split(' → ')[1]!)
  await button('移除所有注释').click()
  const cwd=byName.get(label)!
  await writeFile(join(cwd,'release.txt'),'after delivery\n')
  await panel.getByRole('button',{name:'刷新变更'}).click()
  await expect(panel.locator('.wp-review-info [role=status]')).toContainText('当前版本与交付时不同')
  await expect(added).toBeVisible()
  await working.click()
  await file.click()
  await expect(panel.locator('.wp-diff')).toContainText('+after delivery')
  await capture('delivery-changed')
  const opened=app.waitForEvent('window')
  await page.evaluate(chatId=>window.boteam.invoke('openChatWindow',{chatId}),direct)
  const other=await opened
  other.on('pageerror',e=>errors.push(e.message))
  await other.locator('.worker-plan .delegation-delivery').click()
  const worker=other.getByRole('tabpanel').filter({has:other.locator('.wp-review-tabs')})
  await worker.getByText('release.txt',{exact:true}).click()
  await expect(worker.locator('.wp-diff')).toContainText('+Worker delivered',{timeout:15000})
  if (captureDir) await other.screenshot({path:join(captureDir,'delivery-worker.png')})
  await other.close()
  await inbox.click()
  await page.evaluate(()=>localStorage.setItem('boteam.user-preferences.v1',JSON.stringify({language:'en',theme:'dark',fontSize:'large'})))
  await page.reload()
  await expect(page.locator('html')).toHaveAttribute('data-appearance','dark')
  await button('Activity').click()
  await expect(entries.filter({hasText:privateAsk}).locator('.inbox-copy small')).toHaveText('前端 · Main chat')
  await expect(item).toBeVisible()
  await capture('inbox-dark')
  await item.click()
  await deliveries.first().click()
  await expect(panel.getByRole('button',{name:/Committed/})).toBeVisible()
  await capture('delivery-dark')
  assert.deepEqual(errors,[])
  console.log('Inbox item navigation, member and Worker delivery, pinned diff annotation and changed version passed after restart.')
} finally {
  try {await app?.close()} finally {await rm(root,{recursive:true,force:true})}
}
