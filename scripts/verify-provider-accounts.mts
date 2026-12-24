// Run with node scripts/verify-provider-accounts.mts after npm run build.
// Exercise the compiled renderer, preload, SQLite and main process together.
// Only native programs and provider servers are replaced with disposable fixtures.
import type { ElectronApplication, Page } from '@playwright/test'
import type { AgentAdapter } from '../desktop/adapters/types.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadDesktop } from './desktop-runtime.mts'

const script = fileURLToPath(import.meta.url)

async function launchFixtureMain() {
  const {app} = await import('electron')
  const {Workspace} = await loadDesktop('workspace')
  const root = app.getPath('userData')
  assert.match(basename(dirname(root)),/^boteam-providers-/)
  let next = 0
  const installed = ['codex','claude','antigravity']
  const devin=join(dirname(root),'devin-fixture')
  await writeFile(devin,`#!/bin/sh
set -eu
[ "$*" = 'auth login --force-manual-token-flow' ]
[ "$XDG_DATA_HOME" = "$PWD/data" ]
mkdir -p "$XDG_DATA_HOME/devin"
printf '%s\\n' 'windsurf_api_key = "example-fixture"' > "$XDG_DATA_HOME/devin/credentials.toml"
`,{mode:0o700})
  function fixture(provider:string): AgentAdapter {
    return {
      permissionModes:['ask'],
      inspectNative: async () => provider === 'claude' ? 'signed-out' : 'signed-in',
      async login({source}) {
        await writeFile(join(source,'fixture'),['studio','research','backup'][next++] || 'extra')
      },
      async detect({source,bin}) {
        const name = await readFile(join(source,'fixture'),'utf8').catch(()=> 'local')
        return {bin:bin || undefined,source,status:'ready',identity:provider+':'+name,email:name+'@example.org',plan:'Plus'}
      },
      async prepare({candidate}) {
        return {status:'ready',source:candidate.source,managed:candidate.managed,identity:candidate.identity}
      },
      async subscription({account}) {
        if (provider==='antigravity') return null
        return {key:account.identity,email:account.email || 'local@example.org',plan:'Plus'}
      },
      async resetCredits({account,confirmed}) {
        if (provider!=='codex' || account.email!=='studio@example.org') return {state:'unavailable'}
        assert.equal(confirmed,undefined,'Cancelling in the native dialog must never submit a reset')
        return {state:'offer',count:2,email:account.email,workspaceSuffix:'studio',proof:'b'.repeat(64)}
      },
      async quota({account,modelFamily}) {
        const resetsAt = Date.now()+86400000
        if (provider==='antigravity') {
          assert.equal(modelFamily,'all')
          return {scope:'model',model:'Gemini Models',windows:[
            {minutes:300,remainingPercent:94.6,resetsAt},{minutes:10080,remainingPercent:96.2,resetsAt},
          ]}
        }
        const used = account.email?.startsWith('studio') ? 38 : account.email ? 16 : 2
        return {scope:'account',windows:[
          ...(account.email ? [{minutes:300,remainingPercent:100-used,resetsAt:Date.now()+3600000}] : []),
          {minutes:10080,remainingPercent:100-Math.ceil(used/1.2),resetsAt},
        ]}
      },
      async run(task) {
        await task.emit({type:'identity',key:task.account.identity,value:task.account.email || 'local@example.org'})
        await task.emit({type:'session',value:task.threadId || randomUUID()})
        if (task.account.email === 'studio@example.org')
          throw Object.assign(new Error('Fixture quota reached'),{code:'USAGE_LIMIT_REACHED',resetsAt:Date.now()+3600000})
        await task.emit({type:'text',value:'Reply by '+task.account.email})
      },
    }
  }
  const original = Workspace.prototype.handle
  const configured = new WeakSet()
  Object.assign(Workspace.prototype,{handle(this: InstanceType<typeof Workspace>, ...args: Parameters<typeof original>) {
    if (!configured.has(this)) {
      configured.add(this)
      Object.assign(this.accounts,{
        locate:async (provider:string,source?:string)=>({
          source:source || join(dirname(root),provider),bin:provider==='devin'?devin:installed.includes(provider) ? '/fixture/'+provider : null,
        }),
        discoverySources:()=>[undefined],
      })
      Object.assign(this.providerUsage,{request:async(url:string,options:RequestInit)=>{
        assert.equal(url,'https://opencode.ai/inference/go/v1/usage')
        const key=new Headers(options.headers).get('Authorization')
        if (key!=='Bearer fixture-key') return Response.json({},{status:401})
        return Response.json({usage:{weekly:{percent:28,resetsAt:Date.now()+86400000}}})
      }})
      for (const provider of installed) this.adapters[provider] = fixture(provider)
    }
    return original.apply(this,args)
  }})
  await loadDesktop('main')
}

async function verify() {
  const {expect} = await import('@playwright/test')
  const {launchCredentialFixture} = await import('./isolated-credential-storage.mts')
  const dir = await realpath(await mkdtemp(join(tmpdir(),'boteam-providers-')))
  const userData = join(dir,'workspace')
  const captures = process.env.BOTEAM_PROVIDER_CAPTURES
  if (captures) await mkdir(captures,{recursive:true})
  const errors: string[] = []
  let app!: ElectronApplication, page!: Page
  async function launch() {
    app = await launchCredentialFixture(userData,{args:[script]})
    page = await app.firstWindow()
    page.setDefaultTimeout(7500)
    page.on('pageerror',error=>errors.push(error.message))
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(1260,840))
  }
  const button = (name:string) => page.getByRole('button',{name,exact:true})
  const snapshot = () => page.evaluate(()=>window.boteam.invoke('snapshot'))
  const capture = async (name:string) => {
    if (captures) await page.screenshot({path:join(captures,name+'.png'),animations:'disabled',scale:'css'})
  }
  const fit = async()=>{
    const overflow=await page.locator('.pa-page, .pa-provider, .pa-toolbar, .pa-directory, .pa-login-line').evaluateAll(
      elements=>elements.filter(x=>x.scrollWidth-x.clientWidth>2).map(x=>[x.className,x.clientWidth,x.scrollWidth]))
    assert.deepEqual(overflow,[])
  }
  async function open() {
    const navigation = page.getByRole('navigation',{name:'设置分类'})
    if (!await navigation.isVisible()) await button('设置').click()
    await navigation.getByRole('button',{name:'AI 提供商账户',exact:true}).click()
    await expect(page.getByRole('heading',{name:'AI 账户',exact:true})).toBeVisible()
  }
  async function add(email:string) {
    await button('添加 Codex 账户').click()
    await button('登录新账户').click()
    await button('开始授权').click()
    await expect(page.getByText(email,{exact:true}).first()).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(button('添加 Codex 账户')).toBeEnabled()
  }
  try {
    await launch()
    await open()
    const toggle = page.getByRole('switch',{name:'自动切换账户'})
    await expect(toggle).not.toBeChecked()
    await expect(page.getByText('local@example.org',{exact:true}).first()).toBeVisible()
    await expect(page.getByText('已用 2%',{exact:true}).first()).toBeVisible()
    const count = (id:string)=>page.locator('.pa-provider[data-provider="'+id+'"] .pa-count')
    await expect(count('codex')).toHaveText('1')
    await expect(count('antigravity')).toHaveText('1')
    await expect(count('claude')).toHaveText('0')
    const avatar=page.locator('.user-menu-trigger')
    const rail=page.getByRole('group',{name:'账号用量'})
    const agy=rail.getByRole('button',{name:/Antigravity/})
    const detail=page.getByRole('tooltip')
    await avatar.hover()
    await expect(rail.getByRole('button')).toHaveCount(2)
    await expect(page.getByRole('region',{name:'AI 账户用量'})).toHaveCount(0)
    await expect(detail).toHaveCount(0)
    await expect(agy.locator('.ring-value')).toHaveCount(2)
    await capture('avatar-usage')
    await agy.hover()
    await expect(detail).toContainText('94.6%')
    await expect(detail).toContainText('96.2%')
    await expect(detail).toContainText('今日 Token')
    await capture('avatar-usage-detail')
    await rail.getByRole('button',{name:/Codex/}).hover()
    await expect(detail).toContainText('98%')
    await page.keyboard.press('Escape')
    await expect(rail).toHaveCount(0)
    await page.keyboard.press('Tab')
    await avatar.focus()
    await expect(rail).toBeVisible()
    await avatar.press('ArrowUp')
    await expect(detail).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(rail).toHaveCount(0)
    await button('展开 Antigravity').click()
    await expect(page.locator('.pa-provider[data-provider="antigravity"] .pa-usage')).toContainText('已用 5.4%')
    await button('展开 Codex').click()
    await fit()
    await capture('system-default')
    await add('studio@example.org')
    await expect(page.locator('.pa-identity').filter({hasText:'studio@example.org'}).locator('.pa-current')).toBeVisible()
    await add('research@example.org')
    await expect(count('codex')).toHaveText('3')
    const list = await snapshot()
    const a = list.accounts.find(a=>a.email==='studio@example.org')!
    const b = list.accounts.find(a=>a.email==='research@example.org')!
    assert.equal(list.agentSettings.providerAccounts?.selected.codex,a.id)
    const resetAccount=page.locator('.pa-identity').filter({hasText:'studio@example.org'})
    await resetAccount.click()
    await button('查看重置次数').click()
    await expect(page.getByText('可用 2 次重置',{exact:true})).toBeVisible()
    await fit()
    await capture('reset')
    await app.evaluate(({dialog})=>{
      const original=dialog.showMessageBox
      Object.assign(dialog,{showMessageBox:async(_window:unknown,options:Electron.MessageBoxOptions)=>{
        Object.assign(dialog,{showMessageBox:original})
        if (options.defaultId!==0 || options.cancelId!==0 || !options.detail?.includes('studio@example.org') ||
            !options.detail.includes('…studio') || options.buttons?.[1]!=='使用 1 次') throw Error('Incorrect confirmation')
        return {response:0,checkboxChecked:false}
      }})
    })
    await button('使用 1 次重置').click()
    await expect(page.getByText('已取消，未使用重置次数。')).toBeVisible()
    await resetAccount.click()
    await toggle.click()
    await button('开启自动切换').click()
    await expect(toggle).toBeChecked()
    await button('research@example.org 的更多操作').click()
    await page.getByRole('menuitem',{name:'修改备注'}).click()
    await page.getByLabel('账户备注',{exact:true}).fill('研究组')
    await button('保存').click()
    await expect(button('研究组 的更多操作')).toBeVisible()
    await button('Codex 设置').click()
    const include = page.getByRole('switch',{name:'自动切换时使用 研究组'})
    await include.click()
    await expect(include).not.toBeChecked()
    await include.click()
    await expect(include).toBeChecked()
    await button('上移 研究组').click()
    await expect(button('上移 研究组')).toBeDisabled()
    await expect(button('下移 研究组')).toBeEnabled()
    await capture('priority')
    await button('完成').click()
    await button('调整 研究组 顺序').press('ArrowDown')
    await expect.poll(async()=>(await snapshot()).agentSettings.providerAccounts?.order.codex).toEqual([a.id,b.id])
    await button('Claude 设置').click()
    const running = page.getByLabel('切换账户时的终端行为')
    await running.selectOption('keep')
    await expect(running).toHaveValue('keep')
    const claudeUsage=page.getByRole('switch',{name:'查询 Claude 订阅用量'})
    await claudeUsage.click()
    await expect(claudeUsage).not.toBeChecked()
    await claudeUsage.click()
    await expect(claudeUsage).toBeChecked()
    await button('完成').click()
    const query = page.getByRole('searchbox',{name:'搜索所有提供商和账户'})
    await query.fill('研究组')
    await expect(button('Claude 设置')).toHaveCount(0)
    await expect(button('研究组 的更多操作')).toBeVisible()
    await query.fill('unmatched-name')
    await expect(page.getByText('没有匹配的提供商或账户')).toBeVisible()
    await query.fill('Antigravity')
    await button('添加 Antigravity 账户').click()
    await button('其他登录方式').click()
    const method=page.getByRole('combobox',{name:'登录方式',exact:true})
    await method.selectOption('agent-platform')
    await expect(page.getByText(/gcloud auth application-default login/)).toBeVisible()
    await method.selectOption('oauth-business')
    await expect(page.getByLabel('Google Cloud 项目 ID')).toBeVisible()
    await method.selectOption('gemini-api-key')
    await page.getByLabel('账户名称',{exact:true}).fill('QA Gemini')
    await expect(button('连接账户')).toBeDisabled()
    await page.getByLabel('Gemini API 密钥',{exact:true}).fill('example-only-key')
    await capture('cloud')
    await button('连接账户').click()
    await expect(page.locator('.pa-identity').filter({hasText:'QA Gemini'}).locator('.pa-current')).toBeVisible()
    assert.ok(!JSON.stringify(await snapshot()).includes('example-only-key'))
    await button('QA Gemini 的更多操作').click()
    await expect(page.getByRole('menuitem',{name:'暂停自动切换'})).toHaveCount(0)
    await page.getByRole('menuitem',{name:'重新授权'}).click()
    await expect(method).toBeDisabled()
    await expect(page.getByLabel('Gemini API 密钥',{exact:true})).toHaveValue('')
    await button('取消').click()
    await button('QA Gemini 的更多操作').click()
    await page.getByRole('menuitem',{name:'移除账户'}).click()
    await button('确认移除').click()
    await expect(button('QA Gemini 的更多操作')).toHaveCount(0)
    await query.fill('Devin')
    await button('添加 Devin 账户').click()
    await page.getByLabel('账户名称',{exact:true}).fill('QA login')
    await button('打开登录终端').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.pa-identity').filter({hasText:'QA login'}).locator('.pa-current')).toBeVisible()
    await button('QA login 的更多操作').click()
    await page.getByRole('menuitem',{name:'移除账户'}).click()
    await button('确认移除').click()
    await expect(button('QA login 的更多操作')).toHaveCount(0)
    await query.fill('opencode go')
    await button('连接 OpenCode Go').click()
    const secret=page.getByLabel('API Key',{exact:true})
    await secret.fill('bad-key')
    await button('验证并保存').click()
    await expect(page.getByText(/登录已过期或无权查询/)).toBeVisible()
    await expect(secret).toHaveValue('')
    await page.getByLabel('工作区 ID（多工作区时填写）').fill('wrk_StudioTest')
    await secret.fill('fixture-key')
    await button('验证并保存').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.getByText('已用 28%',{exact:true}).first()).toBeVisible()
    assert.ok(!(await page.locator('body').innerText()).includes('fixture-key'))
    await avatar.hover()
    const openCodeUsage=rail.getByRole('button',{name:/OpenCode Go/})
    await expect(openCodeUsage).toBeVisible()
    await openCodeUsage.hover()
    await expect(detail).toContainText('72%')
    await page.keyboard.press('Escape')
    await button('刷新用量').click()
    await capture('usage')
    await query.fill('fixture-key')
    await expect(page.getByText('没有匹配的提供商或账户')).toBeVisible()
    await query.fill('studiotest')
    await expect(page.locator('.pa-provider')).toHaveCount(1)
    await expect(page.locator('.pa-provider')).toHaveAttribute('data-provider','opencode-go')
    await expect(page.getByText(/wrk_StudioTest/)).toBeVisible()
    await query.fill('opencode go')
    await button('移除连接').click()
    await button('确认移除').click()
    await expect(button('连接 OpenCode Go')).toBeVisible()
    await button('清空搜索').click()
    await button('切换到 研究组').click()
    await expect.poll(async()=>(await snapshot()).agentSettings.providerAccounts?.selected.codex).toBe(b.id)
    await button('切换到 studio@example.org').click()
    await expect.poll(async()=>(await snapshot()).agentSettings.providerAccounts?.selected.codex).toBe(a.id)
    await expect(page.locator('.pa-identity').filter({hasText:'studio@example.org'}).locator('.pa-current')).toBeVisible()
    await expect(button('添加 Codex 账户')).toBeEnabled()
    await fit()
    await capture('accounts')
    const studio=page.locator('.pa-identity').filter({hasText:'studio@example.org'})
    await studio.click()
    await expect(page.locator('.pa-details')).toContainText('更新于')
    await expect(page.locator('.pa-details')).toContainText('已用 38%')
    await expect(page.locator('.pa-details')).toContainText('已用 32%')
    await studio.click()
    await avatar.hover()
    const current=page.locator('.account-fan-item[data-current]').filter({has:page.locator('.provider-icon.codex')})
    await expect(current).toBeVisible()
    await expect(current).toHaveAttribute('aria-label',/studio@example.org.+当前使用/)
    await expect(openCodeUsage).toHaveCount(0)
    await current.hover()
    await expect(page.locator('.account-fan-detail')).toContainText('studio@example.org')
    await avatar.click()
    await page.getByRole('menuitem',{name:'AI 提供商账户',exact:true}).click()
    await expect(page.getByRole('heading',{name:'AI 账户',exact:true})).toBeVisible()
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setSize(830,700))
    await fit()
    await capture('narrow')
    await app.close()
    await launch()
    await open()
    await expect(page.getByRole('switch',{name:'自动切换账户'})).toBeChecked()
    const chatId = await page.evaluate(async()=>{
      const id = await window.boteam.invoke('createAgentChat',{provider:'codex'})
      await window.boteam.invoke('send',{chatId:id,text:'fixture request'})
      return id
    })
    await expect.poll(async()=>(await snapshot()).tasks.filter(t=>t.chatId===chatId).map(t=>[t.status,t.accountId])).toEqual([['done',b.id]])
    assert.equal((await snapshot()).agentSettings.providerAccounts?.selected.codex,b.id)
    await expect(button('切换到 studio@example.org')).toBeVisible()
    const stopped=page.locator('.pa-login').filter({hasText:'studio@example.org'})
    await expect(stopped.locator('.pa-usage')).toHaveText('等待重置')
    await expect(stopped.locator('.pa-meter')).toHaveCount(0)
    await capture('automatic')
    await button('首页').click()
    await page.locator('[data-chat-id="'+chatId+'"] .chat-title-text').first().click()
    await expect(page.locator('.turn-account-change')).toHaveText('已达用量上限，已切换账户继续 · 研究组')
    await expect(page.getByText('Reply by research@example.org',{exact:true})).toBeVisible()
    await capture('resumed-chat')
    await open()
    await button('studio@example.org 的更多操作').click()
    await page.getByRole('menuitem',{name:'移除账户'}).click()
    await button('确认移除').click()
    await expect.poll(async()=>(await snapshot()).accounts.some(item=>item.id===a.id)).toBe(false)
    await page.evaluate(()=>{
      const key='boteam.user-preferences.v1'
      localStorage.setItem(key,JSON.stringify({...JSON.parse(localStorage.getItem(key)||'{}'),language:'en',theme:'dark'}))
    })
    await page.reload()
    await expect(page.locator('html')).toHaveAttribute('data-appearance','dark')
    if (!await page.getByRole('navigation',{name:'Settings categories'}).isVisible()) await button('Settings').click()
    await button('AI provider accounts').click()
    await expect(page.getByRole('heading',{name:'AI accounts',exact:true})).toBeVisible()
    await expect(page.getByRole('switch',{name:'Switch accounts automatically'})).toBeChecked()
    await fit()
    await capture('dark')
    assert.deepEqual(errors,[])
    console.log('Provider accounts verified in an isolated Electron profile, including restart and automatic failover.')
  } catch(error) {
    if (page && !page.isClosed()) {
      await capture('failure')
      console.error((await page.locator('body').innerText()).slice(0,1800),errors)
    }
    throw error
  } finally {
    await app?.close().catch(()=>{})
    await rm(dir,{recursive:true,force:true})
  }
}
if (process.versions.electron) await launchFixtureMain()
else await verify()
