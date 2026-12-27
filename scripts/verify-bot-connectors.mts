// Exercise the catalog in a disposable Electron profile. Vendor HTTP replies and the external
// browser are replaced only in this process. Authorization returns to the live OAuth attempt.
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { expect, type ElectronApplication } from '@playwright/test'
import { connectorApps, curatedComposioApps, mcpAppUrl } from '../shared/bot-connector-catalog.mts'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

declare global {
  var fixtureClipboard: string
  var fixtureTrace: string[]
  var fixtureComposio: {status: string | null; links: number; opens: number}
  var fixtureNativeTrips: Record<'github' | 'linear' | 'google', string[]>
  var fixtureNativePages: string[]
}

const profile = await realpath(await mkdtemp(join(tmpdir(), 'boteam-qa-connector-ui-')))
const appPath = process.env.BOTEAM_TEST_EXECUTABLE
const executable = appPath?.endsWith('.app') ? join(appPath,'Contents/MacOS/BoTeam') : appPath
const screenshots = process.env.BOTEAM_CONNECTOR_SCREENSHOTS
const preset = (key: string) => presets.find(row => row.key === key)!
const alternate: Record<string, string> = {datadog:'datadoghq.eu', gitlab:'git.qa.example.test:8443', intercom:'eu.intercom.com'}
const oauth = 'https://oauth.example.test'
const custom = 'https://books.example.test/mcp'
const unavailable = 'https://unavailable.example.test/mcp'
const presets = connectorApps.filter(item => item.route === 'mcp')
const seen: (string | null)[] = []
const fixtureErrors: string[] = []
let app!: ElectronApplication, issuerOrigin: string
const issuer = createServer(async (req, res) => {
  try {
    const page = new URL(req.url!, issuerOrigin)
    const json=(data: unknown)=>res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data))
    if (page.pathname==='/token') {
      const chunks=[]
      for await (const chunk of req)chunks.push(chunk)
      const form=new URLSearchParams(Buffer.concat(chunks).toString())
      assert.equal(form.get('code'),'google-code')
      assert.ok(form.has('code_verifier'))
      const scope=await app.evaluate(()=>new URL(globalThis.fixtureNativeTrips.google.at(-1)!).searchParams.get('scope'))
      return json({scope,access_token:'google-access',refresh_token:'google-refresh',expires_in:3600})
    }
    if (page.pathname==='/v1/userinfo')return json({sub:'connector-qa',email:'google@example.test',email_verified:true})
    if (page.pathname==='/favicon.ico') return res.writeHead(204).end()
    const callback = new URL(page.searchParams.get('redirect_uri')!)
    assert.equal(callback.hostname, '127.0.0.1')
    assert.equal(callback.pathname, '/oauth/callback')
    assert.equal(page.searchParams.get('code_challenge_method'), 'S256')
    const state = page.searchParams.get('state')
    assert.ok(state)
    if (page.pathname === '/authorize') {
      seen.push(page.searchParams.get('resource'))
      const query = page.searchParams.toString()
      res.writeHead(200, {'content-type':'text/html; charset=utf-8'})
      return res.end('<title>Fixture consent</title><h1>Allow this Bot?</h1>' +
        '<a href="/allow?' + query + '">Allow</a> <a href="/deny?' + query + '">Deny</a>')
    }
    assert.ok(['/allow','/deny'].includes(page.pathname))
    callback.searchParams.set('state', state)
    if (page.pathname === '/deny') callback.searchParams.set('error', 'access_denied')
    else callback.searchParams.set('code','fixture-code')
    return res.writeHead(302, {location:callback.href}).end()
  } catch (error) {
    fixtureErrors.push(error instanceof Error ? error.message : String(error))
    return res.writeHead(400).end()
  }
})

async function capture(name: string, element: import('@playwright/test').Locator) {
  if (!screenshots) return
  await mkdir(screenshots, {recursive:true})
  await element.screenshot({path:join(screenshots, name + '.png')})
}

try {
  issuer.listen(0, '127.0.0.1')
  await once(issuer, 'listening')
  issuerOrigin = 'http://127.0.0.1:' + (issuer.address() as import('node:net').AddressInfo).port
  // The catalog creates a Bot but never sends a model turn. Exercise the
  // installed, signed-out path without relying on a developer's CLI or login.
  const home = join(profile,'home')
  const bin = join(home,'.local','bin')
  await mkdir(bin,{recursive:true})
  await writeFile(join(bin,'codex'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  app = await launchCredentialFixture(profile, {
    ...(executable && {executablePath:resolve(executable)}), timeout:150_000,
    env:{HOME:home,USERPROFILE:home,PATH:[bin,'/usr/bin','/bin'].join(delimiter),
      ...Object.fromEntries(['LANG','LC_ALL','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','TMPDIR','SystemRoot']
        .filter(key=>process.env[key]).map(key=>[key,process.env[key]]))},
  })
  assert.equal(await realpath(await app.evaluate(({app}) => app.getPath('userData'))), profile)
  const page = await app.firstWindow({timeout:90_000})
  page.setDefaultTimeout(12_000)
  const addresses = Object.fromEntries(presets.map(item => [item.key, mcpAppUrl(item, alternate[item.key]!)]))
  await app.evaluate(({app, BrowserWindow, shell, clipboard}, {issuerOrigin, oauth, addresses, custom, unavailable}) => {
    Object.assign(clipboard,{
      writeText:(value: string)=>{globalThis.fixtureClipboard=value},
      readText:()=>globalThis.fixtureClipboard || '',
      clear:()=>{globalThis.fixtureClipboard=''},
    })
    const resources = new Map(Object.entries({...addresses, linear:'https://mcp.linear.app/mcp', books:custom, unavailable}).map(([key,value]) => [new URL(value).origin,{key,url:new URL(value).href}]))
    // Google constructs its request client before the fixture replaces fetch.
    const require=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json')
    const {Agent}=require('undici'), local=new Agent(), dispatch=Agent.prototype.dispatch
    Agent.prototype.dispatch=function(options: import('undici').Dispatcher.DispatchOptions,handler: import('undici').Dispatcher.DispatchHandler){
      if (['oauth2.googleapis.com','openidconnect.googleapis.com'].includes(new URL(options.origin!).hostname))
        return dispatch.call(local,{...options,origin:new URL(issuerOrigin)},handler)
      return dispatch.call(this,options,handler)
    }
    const previous = globalThis.fetch.bind(globalThis)
    const json = (data: unknown, code=200, headers={}) => Response.json(data, {status:code, headers})
    const trace: string[] = globalThis.fixtureTrace = []
    const service: typeof globalThis.fixtureComposio = globalThis.fixtureComposio = {status:null, links:0, opens:0}
    globalThis.fetch = async (input, init={}) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const resource = resources.get(url.origin)
      if (resource || url.origin===oauth) trace.push((init.method || 'GET')+' '+url.pathname)
      if (url.origin === 'https://backend.composio.dev') {
        const path = url.pathname.replace('/api/v3.1','')
        if (path.startsWith('/toolkits/') || path === '/tool_router/session') trace.push((init.method || 'GET')+' '+path)
        if (new Headers(init.headers).get('x-api-key') !== 'local-test-key') return json({},401)
        const toolkits = [
          {slug:'outlook',name:'Outlook',composio_managed_auth_schemes:['OAUTH2']},
          {slug:'manual',name:'Manual OAuth',auth_schemes:['OAUTH2']},
          {slug:'anonymoustool',name:'Anonymous Tool',auth_schemes:['NO_AUTH']},
        ]
        if (path === '/toolkits') return json({items:toolkits.filter(row => row.name.toLowerCase().includes((url.searchParams.get('search') || '').toLowerCase()))})
        if (path === '/toolkits/manual' || path === '/toolkits/anonymoustool') return json(toolkits.find(row=>row.slug===path.slice(10)))
        if (path === '/toolkits/outlook') return json({slug:'outlook',composio_managed_auth_schemes:['OAUTH2']})
        if (path === '/tool_router/session') return json({session_id:'ui-session',mcp:{url:'https://backend.composio.dev/tool_router/ui-session/mcp'}})
        if (path === '/auth_configs') return json({items:[]})
        if (path === '/tool_router/session/ui-session/link') {
          service.status = 'INITIATED'
          service.links++
          return json({redirect_url:'https://connect.example.test/outlook',connected_account_id:'fixture-outlook'})
        }
        if (path === '/connected_accounts') return json({items:service.status ? [{
          id:'fixture-outlook', toolkit:{slug:'outlook'}, status:service.status, state:{val:{displayName:'QA inbox'}},
        }] : []})
        if (path === '/connected_accounts/fixture-outlook' && init.method === 'DELETE') {
          service.status = null
          return json({})
        }
        return json({},404)
      }
      if (resource) {
        const {key} = resource
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
          if (key === 'context7') return json({},404)
          return json({resource:resource.url, authorization_servers:[oauth]})
        }
        if (url.href !== resource.url) return json({},404)
        if (key === 'unavailable') return json({},503)
        if (key === 'context7') return json({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-06-18',capabilities:{},serverInfo:{name:key,version:'1'}}})
        return json({},401,{'www-authenticate':'Bearer resource_metadata="' + url.origin + '/.well-known/oauth-protected-resource"'})
      }
      if (url.origin === oauth) {
        const path = url.pathname
        if (path === '/.well-known/oauth-authorization-server') return json({
          issuer:oauth,authorization_endpoint:oauth+'/authorize', token_endpoint:oauth+'/token', registration_endpoint:oauth+'/register',
          response_types_supported:['code'], code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['none'],
        })
        if (path === '/register') return json({...JSON.parse(String(init.body)),client_id:'fixture-client'},201)
        if (path === '/token' && new URLSearchParams(String(init.body)).get('code') === 'fixture-code') return json({token_type:'Bearer',access_token:'fixture-access',expires_in:3600})
        return json({},404)
      }
      return previous(input,init)
    }
    const external: string[] = globalThis.fixtureNativePages = []
    const nativeTrips: typeof globalThis.fixtureNativeTrips = globalThis.fixtureNativeTrips = {github:[],linear:[],google:[]}
    let browser: Electron.BrowserWindow | undefined
    shell.openExternal = async raw => {
      const url = new URL(raw)
      trace.push('external '+url.origin+url.pathname)
      if (url.href === 'https://dashboard.composio.dev/~/project/auth-configs') {
        external.push('auth-configs')
        return
      }
      if (url.href === 'https://connect.example.test/outlook') {
        service.opens++
        return
      }
      if (url.hostname === '127.0.0.1' && url.pathname.startsWith('/register/')) {
        const manifest = await (await previous(url)).text()
        if (!manifest.includes('method="post" action="https://github.com/settings/apps/new?state=')) throw Error('Missing GitHub app manifest authorization destination')
        nativeTrips.github.push(raw)
        external.push('github')
        return
      }
      if (url.origin==='https://accounts.google.com' && url.pathname==='/AccountChooser') {
        if(url.searchParams.get('continue')!=='https://console.cloud.google.com/auth/clients/create')throw Error('Invalid Google setup destination')
        external.push('google-setup')
        return
      }
      if (url.origin === 'https://accounts.google.com' && url.pathname === '/o/oauth2/v2/auth') {
        if (url.searchParams.get('client_id') !== 'connector-qa.apps.googleusercontent.com' || !url.searchParams.has('state')) throw Error('Invalid Google authorization request')
        nativeTrips.google.push(raw)
        external.push('google')
        return
      }
      if (url.origin === oauth && url.searchParams.get('resource') === 'https://mcp.linear.app/mcp') {
        nativeTrips.linear.push(raw)
        external.push('linear')
        return
      }
      if (url.origin !== oauth || url.pathname !== '/authorize') throw Error('Unexpected external browser destination in the connector fixture')
      if (!browser || browser.isDestroyed()) browser = new BrowserWindow({show:false,webPreferences:{partition:"connector-consent-fixture",sandbox:true,contextIsolation:true,nodeIntegration:false}})
      try {await browser.loadURL(issuerOrigin + '/authorize' + url.search)} catch(e) {trace.push((e as NodeJS.ErrnoException).code || (e as Error).name);throw e}
    }
  }, {issuerOrigin,oauth,addresses,custom,unavailable})

  await page.waitForFunction(() => !!window.boteam)
  const invoke = fixtureInvoke(() => page)
  await invoke('finishOnboarding')
  const bot = await invoke('createBot', {name:'111', provider:'codex'})
  await invoke('botHome', {id:bot})
  await page.reload()
  await page.getByRole('button', {name:/111/}).first().click()
  await page.getByRole('tab', {name:/^(连接器|Connectors)$/}).click()
  const surface = page.locator('.bot-connector-surface')
  const dialog = page.getByRole('dialog')
  const empty = surface.locator('.connector-empty')
  const rows = surface.locator('.connector-list .connector-row')
  const search = dialog.getByRole('searchbox')
  const appsGrid = dialog.getByRole('region',{name:/^(应用|Apps)$/})
  const add = (name: string) => dialog.getByRole('button', {name:new RegExp('^(添加|Add) ' + name + '$')}).click()
  const chooseCategory = (name: string | RegExp) => dialog.getByRole('radio', {name,exact:true}).click()
  const back = () => dialog.getByRole('button', {name:/^(返回|Back)$/}).click()
  const open = () => surface.getByRole('button', {name:/^(添加连接器|Add a connector|添加|Add)$/}).click()
  const done = () => dialog.getByRole('button', {name:/^(完成|Done)$/}).click()
  async function consent(choice: string, address: string, view=dialog) {
    try {
      await expect.poll(() => seen.length).toBeGreaterThan(consentCount)
    } catch (error) {
      throw new Error('Browser authorization was not reached for ' + address + ' (' + fixtureErrors.join(' · ') + '). ' + await dialog.innerText() + ' · ' + await app.evaluate(()=>globalThis.fixtureTrace), {cause:error})
    }
    consentCount = seen.length
    assert.equal(seen.at(-1), new URL(address).href)
    await expect.poll(() => app.evaluate(({BrowserWindow}, origin) =>
      BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(origin+'/authorize?'))?.id, issuerOrigin)).toBeTruthy()
    if (choice==='Paste') {
      const consentUrl=await app.evaluate(({BrowserWindow},origin)=>BrowserWindow.getAllWindows()
        .map(win=>win.webContents.getURL()).find(href=>href.startsWith(origin+'/authorize?')),issuerOrigin)
      const allow=new URL(consentUrl!)
      allow.pathname='/allow'
      const redirect=await fetch(allow,{redirect:'manual'})
      assert.equal(redirect.status,302)
      const callback=redirect.headers.get('location')
      await view.getByRole('button',{name:/在另一台电脑上登录|Sign in on another computer/}).click()
      await view.getByRole('button',{name:/复制登录链接|Copy sign-in link/}).click()
      await expect(view.getByRole('button',{name:/已复制登录链接|Sign-in link copied/})).toBeVisible()
      const copied=await app.evaluate(()=>globalThis.fixtureClipboard)
      assert.equal(new URL(copied).origin,oauth)
      assert.equal(new URL(copied).search,new URL(consentUrl!).search)
      const field=view.getByRole('textbox',{name:/回调地址|Callback address/})
      const finish=view.getByRole('button',{name:/完成登录|Finish sign-in/})
      await field.fill('https://wrong.example.test/')
      await finish.click()
      await expect(view.getByRole('alert')).toContainText(/回调地址/)
      await field.fill(callback!)
      await finish.click()
      return
    }
    await app.evaluate(async ({BrowserWindow}, {issuerOrigin,choice}) => {
      const win = BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().startsWith(issuerOrigin+'/authorize?'))
      await win!.webContents.executeJavaScript(choice==='Allow' ? 'document.links[0].click()' : 'document.links[1].click()')
    }, {issuerOrigin,choice})
  }
  let consentCount = 0
  const hasApps = async (expected: number) => {
    await expect(rows).toHaveCount(expected)
    assert.equal((await invoke('botOwnTools',{id:bot})).servers.length, expected)
  }

  await expect(empty).toHaveAttribute('aria-busy', 'false')
  assert.deepEqual(await surface.getByRole('alert').allTextContents(),[])
  assert.deepEqual(await empty.locator('.connector-brand').evaluateAll(els => els.map(el => el.dataset.brand)), ['slack','google','linear','github'])
  await capture('connectors-empty',surface)
  await open()
  await expect(search).toBeFocused()
  await expect(appsGrid.locator('li')).toHaveCount(23)
  assert.deepEqual(await appsGrid.locator('li strong').allTextContents(), connectorApps.map(a => a.name))
  assert.ok(await appsGrid.locator('li img').evaluateAll(imgs => imgs.length===23 && imgs.every(img=>img instanceof HTMLImageElement && img.complete && img.naturalWidth>0)))
  const layout = await appsGrid.locator('li').evaluateAll(items=>items.slice(0,3).map(el=>({x:(el as HTMLElement).offsetLeft,y:(el as HTMLElement).offsetTop})))
  assert.ok(layout[0]!.y===layout[1]!.y && layout[1]!.x>layout[0]!.x && layout[2]!.y>layout[0]!.y)
  await capture('connectors-catalog',dialog)
  const all = dialog.getByRole('radio',{name:/^(全部|All)$/})
  await all.focus()
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByRole('radio',{name:/^(编程|Coding)$/})).toBeFocused()
  await page.keyboard.press('Space')
  await expect(dialog.getByRole('region',{name:/^(编程|Coding)$/}).locator('li')).toHaveCount(8)
  await chooseCategory(/^(聊天|Chat)$/)
  await expect(dialog.getByRole('region',{name:/^(聊天|Chat)$/}).locator('li')).toHaveCount(1)
  await all.click()
  await search.fill('nOtiOn')
  await expect(appsGrid.locator('li')).toHaveCount(1)
  await expect(appsGrid).toContainText('Notion')
  await expect(dialog.getByRole('region',{name:/通过 Composio|With Composio/}).locator('li')).toHaveCount(1)
  await search.fill('no-such-connector')
  await expect(dialog).toContainText('no-such-connector')
  await dialog.getByRole('button',{name:/清除搜索|Clear search/}).click()
  await expect(search).toHaveValue('')
  const curated = dialog.getByRole('region',{name:/通过 Composio|With Composio/})
  await expect(curated.locator('li')).toHaveCount(6)
  await curated.getByRole('button',{name:/显示更多|Show more/}).click()
  await expect(curated.locator('li')).toHaveCount(curatedComposioApps.length)
  await add('Outlook')
  await expect(dialog.locator('input[type=password]')).toBeVisible()
  await back()
  for (const name of ['Google','Slack','GitHub','Linear']) {
    await add(name)
    await expect(dialog).toHaveAccessibleName(name)
    if (name === 'Google') await expect(dialog.getByRole('button',{name:/选择文件|Choose file/})).toBeVisible()
    else if (name === 'Slack') await expect(dialog.locator('summary').filter({hasText:/使用自有 Slack 应用|Use your own Slack app/})).toBeVisible()
    else await expect(dialog.getByRole('button').filter({hasText:new RegExp(name)}).first()).toBeVisible()
    await capture('connectors-'+name.toLowerCase(),dialog)
    if (name === 'Google') {
      const trips=()=>app.evaluate(()=>globalThis.fixtureNativeTrips.google.length)
      const cancelLogin=()=>dialog.getByRole('button',{name:/取消登录|Cancel sign-in/}).click()
      const googleStatus=()=>invoke('botServices',{id:bot,action:'googleStatus'})
      const checks=dialog.locator('.google-choices input[type=checkbox]')
      await expect.poll(()=>app.evaluate(()=>globalThis.fixtureNativePages)).toContain('google-setup')
      assert.equal(await trips(),0)
      await expect(dialog.getByRole('button',{name:/选择文件|Choose file/})).toBeEnabled()
      const installed = {project_id:'isolated-connector-test', client_id:'connector-qa.apps.googleusercontent.com', client_secret:'fixture-secret'}
      await dialog.locator('input[type=file]').setInputFiles({name:'desktop-client.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({installed}))})
      await expect.poll(trips).toBe(1)
      assert.deepEqual((await googleStatus()).pendingChoices,['gmail','calendar','files'])
      await cancelLogin()
      await checks.nth(2).uncheck()
      await dialog.getByRole('button',{name:/使用 Google 登录|Sign in with Google/}).click()
      await expect.poll(trips).toBe(2)
      await back()
      await add(name)
      await expect(checks.nth(2)).not.toBeChecked()
      await dialog.getByRole('button',{name:/重新打开页面|Open page again/}).click()
      await expect.poll(trips).toBe(3)
      assert.ok(await app.evaluate(()=>globalThis.fixtureNativeTrips.google[1]===globalThis.fixtureNativeTrips.google[2]))
      await cancelLogin()
      await expect(checks.nth(0)).toBeEnabled()
      await back()
      await add(name)
      await expect.poll(trips).toBe(4)
      assert.deepEqual((await googleStatus()).pendingChoices,['gmail','calendar','files'])
      await app.evaluate(async()=>{
        const grant=new URL(globalThis.fixtureNativeTrips.google.at(-1)!)
        const reply=new URL(grant.searchParams.get('redirect_uri')!)
        reply.search=new URLSearchParams({state:grant.searchParams.get('state')!,code:'google-code'}).toString()
        if (!(await fetch(reply)).ok) throw Error('Missing Google callback')
      })
      const unlink=async()=>{
        await done()
        await rows.filter({hasText:'Google'}).click()
        const account=surface.getByRole('checkbox',{name:/google@example.test/})
        await expect(account).toBeChecked()
        await account.click()
        await expect(account).not.toBeChecked()
        await expect.poll(async()=>(await googleStatus()).accounts[0]!.selected).toBe(false)
        await surface.getByRole('button',{name:/^(连接器|Connectors)$/}).click()
        await open()
      }
      await unlink()
      assert.equal(await trips(),4)
      await add(name)
      await expect.poll(trips).toBe(5)
      await capture('connectors-google-reuse',dialog)
      await dialog.getByRole('button',{name:/使用此账号|Use this account/}).click()
      await expect.poll(async()=>(await googleStatus()).pending).toBe(false)
      await unlink()
      assert.equal(await trips(),5)
      continue
    } else if (name !== 'Slack') {
      await dialog.getByRole('button',{name:new RegExp('^(连接|Connect) '+name+'$')}).click()
    }
    if (name !== 'Slack') {
      await expect.poll(()=>app.evaluate(()=>globalThis.fixtureNativePages)).toContain(name.toLowerCase())
      if (name==='GitHub' || name==='Linear') {
        const provider=name.toLowerCase()
        await back()
        await add(name)
        const reopen=dialog.getByRole('button',{name:/重新打开页面|Open page again/})
        await reopen.click()
        assert.ok(await app.evaluate((_electron,provider)=>{
          const urls=globalThis.fixtureNativeTrips[provider as 'linear' | 'github']
          return urls.length===2 && urls[0]===urls[1]
        },provider))
        if (name==='Linear') {
          await page.keyboard.press('Escape')
          await app.evaluate(async()=>{
            const link=new URL(globalThis.fixtureNativeTrips.linear[0]!)
            const reply=new URL(link.searchParams.get('redirect_uri')!)
            reply.search=new URLSearchParams({error:'access_denied',state:link.searchParams.get('state')!}).toString()
            if (!(await fetch(reply)).ok) throw Error('Consent denial was not received')
          })
          await open()
          await add(name)
          await dialog.getByRole('button',{name:/^(重试|Try again)$/}).click()
          await expect.poll(()=>app.evaluate(()=>new Set(globalThis.fixtureNativeTrips.linear).size)).toBe(2)
        }
      }
      await dialog.getByRole('button',{name:/^(取消登录|Cancel sign-in|取消|Cancel)$/}).click()
    }
    await back()
  }
  await chooseCategory(/^(自定义|Custom)$/)
  await expect(dialog.getByRole('region',{name:/^(自定义|Custom)$/})).toContainText(/URL/)
  await all.click()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // The first five recreate the screenshot's added counter and badge states.
  const first = ['vercel','cloudflare','context7','posthog','granola']
  const ordered = [...first.map(preset),...presets.filter(a=>!first.includes(a.key))]
  for (const [index,item] of ordered.entries()) {
    await open()
    if (index === 5) {
      await expect(dialog.getByRole('button',{name:/已添加 5 个|5 added/})).toBeVisible()
      await expect(appsGrid.locator('.connector-check')).toHaveCount(5)
      await capture('connectors-catalog-five-added',dialog)
    }
    await add(item.name)
    if (item.variable) {
      if (item.variable.choices) await dialog.getByRole('combobox').selectOption(alternate[item.key]!)
      else {
        await dialog.getByRole('button',{name:/高级|Advanced/}).click()
        const host = dialog.getByPlaceholder(item.variable.placeholder!)
        await host.fill('file:///invalid')
        await dialog.getByRole('button',{name:/^(添加|Add)$/}).click()
        await expect(dialog.getByRole('alert')).toBeVisible()
        await host.fill(alternate[item.key]!)
      }
      await dialog.getByRole('button',{name:/^(添加|Add)$/}).click()
    }
    if (item.signIn === 'browser') {
      await expect(dialog.getByRole('heading',{name:/在浏览器中完成|Finish in your browser/})).toBeVisible()
      if (!index) {
        await consent('Deny',addresses[item.key]!)
        await expect(dialog.getByRole('alert')).toContainText(/未授予|access/i)
        await dialog.getByRole('button',{name:/重试|Try again/}).click()
      }
      await consent(index===1 ? 'Paste' : 'Allow',addresses[item.key]!)
    }
    await done()
    await hasApps(index+1)
    const saved = (await invoke('botOwnTools',{id:bot})).servers.find(tool=>tool.name===item.key)
    assert.equal(new URL(saved!.url!).href,new URL(addresses[item.key]!).href)
  }
  assert.equal(seen.length,19) // 18 browser-based apps, plus the denied attempt.
  assert.equal((await invoke('botServices',{id:bot,action:'status'})).tools.filter(a=>a.state==='connected').length,18)
  await open()
  await dialog.getByRole('button',{name:/已添加 19 个|19 added/}).click()
  await search.fill('Datadog')
  await expect(dialog.getByRole('region',{name:/^(已添加|Added)$/})).toContainText('EU')
  await dialog.getByRole('button',{name:/^(管理|Manage) Datadog$/}).click()
  await expect(dialog).toHaveCount(0)
  await rows.filter({hasText:'Datadog'}).click()
  await expect(surface.locator('code')).toHaveText(addresses.datadog!)
  await expect(surface.getByRole('button',{name:/退出登录|Sign out/})).toBeVisible()
  await page.keyboard.press('Escape')

  await open()
  await dialog.getByRole('button',{name:/^(通过 URL 添加|Add by URL)$/}).first().click()
  await dialog.getByLabel(/^(应用名称|App name)$/).fill('books-cache')
  await dialog.getByLabel(/^(MCP 服务器 URL|MCP server URL)$/).fill(unavailable)
  await dialog.getByRole('button',{name:/^(添加应用|Add app)$/}).click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  assert.equal((await invoke('botOwnTools',{id:bot})).servers.length,19)
  await dialog.getByRole('button',{name:/重试|Try again/}).click()
  await dialog.getByLabel(/^(MCP 服务器 URL|MCP server URL)$/).fill(custom)
  await dialog.getByRole('button',{name:/^(添加应用|Add app)$/}).click()
  await expect(dialog.getByRole('heading',{name:/在浏览器中完成|Finish in your browser/})).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await consent('Allow',custom)
  await hasApps(20)
  await expect.poll(async()=>(await invoke('botServices',{id:bot,action:'status'})).tools.find(tool=>tool.name==='books-cache')?.state).toBe('connected')
  await rows.filter({hasText:'books-cache'}).click()
  await expect(surface.locator('code')).toHaveText(custom)
  await surface.getByRole('button',{name:/退出登录|Sign out/}).click()
  await surface.getByRole('button',{name:/使用 OAuth 登录|Sign in with OAuth/}).click()
  await surface.getByRole('button',{name:/^(连接器|Connectors)$/}).click()
  await rows.filter({hasText:'books-cache'}).click()
  await consent('Paste',custom,surface)
  await expect(surface.getByRole('button',{name:/退出登录|Sign out/})).toBeVisible()
  page.once('dialog', confirm => confirm.accept())
  await surface.getByRole('button',{name:/移除应用|Remove app/}).click()
  await hasApps(19)
  await open()
  await chooseCategory('Composio')
  await add('Outlook')
  await dialog.locator('input[type=password]').fill('local-test-key')
  await dialog.getByRole('button',{name:/保存并继续|Save and continue/i}).click()
  await expect(dialog.getByRole('heading',{name:/在浏览器中完成|Finish in your browser/})).toBeVisible()
  await dialog.getByRole('button',{name:/重新打开页面|Open page again/i}).click()
  await expect.poll(()=>app.evaluate(()=>globalThis.fixtureComposio.opens)).toBe(2)
  assert.equal(await app.evaluate(()=>globalThis.fixtureComposio.links),1)
  await app.evaluate(()=>{globalThis.fixtureComposio.status='ACTIVE'})
  await expect(dialog).toHaveCount(0,{timeout:10000})
  await rows.filter({hasText:'Outlook'}).click()
  await expect(surface).toContainText('QA inbox')
  page.once('dialog', confirm => confirm.accept())
  await surface.getByRole('button',{name:/^(断开连接|Disconnect)$/}).click()
  await expect(rows).toHaveCount(19)
  assert.equal(await app.evaluate(()=>globalThis.fixtureComposio.status),null)
  await open()
  await chooseCategory('Composio')
  await dialog.getByRole('button',{name:/浏览 Composio 应用|Browse Composio apps/}).click()
  await dialog.getByRole('button',{name:/管理项目密钥|Manage project key/}).click()
  await dialog.getByRole('button',{name:/^(移除工具|Remove tools)$/}).click()
  await expect.poll(async()=>(await invoke('botServices',{id:bot,action:'status'})).hasSession).toBe(false)
  // Back remounts the catalog. Wait for its autofocus before clicking
  // another tile, which can otherwise move while the step is closing.
  await back()
  await expect(search).toBeFocused()
  await add('Manual OAuth')
  await expect(dialog.getByRole('heading',{name:/设置 OAuth 客户端|Set up an OAuth client/})).toBeVisible()
  await expect.poll(()=>app.evaluate(()=>globalThis.fixtureNativePages)).toContain('auth-configs')
  assert.equal((await invoke('botServices',{id:bot,action:'status'})).hasSession,false)
  await back()
  await expect(search).toBeFocused()
  await add('Anonymous Tool')
  // The anonymous app must create a fresh session after Outlook was removed.
  // When a CI assertion fails show only the step and fixture calls, never
  // dialog content, credentials or callback URLs.
  await expect.poll(async () => ({
    requests: await app.evaluate(() => globalThis.fixtureTrace.filter(p =>
      p === 'GET /toolkits/anonymoustool' || p === 'POST /tool_router/session')),
    hasSession: (await invoke('botServices',{id:bot,action:'status'})).hasSession,
    dialogs: await dialog.evaluateAll(nodes => nodes.map(node => ({
      title:node.getAttribute('aria-label'), phase:node.querySelector('h3')?.textContent,
      alert:!!node.querySelector('[role="alert"]'),
    }))),
  })).toEqual({
    requests:['POST /tool_router/session','GET /toolkits/anonymoustool','POST /tool_router/session'],
    hasSession:true, dialogs:[],
  })
  await expect(dialog).toHaveCount(0)
  assert.equal((await invoke('botServices',{id:bot,action:'status'})).hasSession,true)
  assert.equal(await app.evaluate(()=>globalThis.fixtureComposio.links),1)
  // Seed an owner-created rule in the disposable profile, then manage it through the
  // same renderer IPC and signature dialog a user reaches from their bot.
  await app.evaluate(({app,safeStorage},botId)=>{
    const {DatabaseSync}=process.getBuiltinModule('node:sqlite')
    const {createHash,randomBytes,randomUUID}=process.getBuiltinModule('node:crypto')
    const {join}=process.getBuiltinModule('node:path')
    const db=new DatabaseSync(join(app.getPath('userData'),'workspace.sqlite3'))
    const token=randomBytes(32).toString('base64url')
    try {
      db.prepare('INSERT INTO bot_webhooks(id,botId,name,prompt,textContains,enabled,digest,secret) VALUES(?,?,?,?,?,1,?,?)')
        .run(randomUUID(),botId,'QA delivery','Review new deliveries','',createHash('sha256').update(token).digest(),safeStorage.encryptString(token))
    } finally {db.close()}
  },bot)
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')))
  await rows.filter({hasText:/Webhooks?/}).click()
  await surface.getByRole('button',{name:/添加签名密钥|Add signing secret/}).click()
  const sender=dialog.getByRole('combobox',{name:/发送方|Sender/})
  assert.deepEqual(await sender.locator('option').allTextContents(),['Standard Webhooks','GitHub','Sentry','Linear','PagerDuty','Stripe'])
  await dialog.getByRole('radio',{name:/粘贴发送方的|Paste the sender/}).check()
  await expect(dialog.getByRole('button',{name:/^(保存|Save)$/})).toBeDisabled()
  await sender.selectOption('github')
  await dialog.getByRole('button',{name:/生成密钥|Generate secret/}).click()
  await expect(dialog.getByRole('heading',{name:/签名密钥已就绪|Signing secret ready/})).toBeVisible()
  await dialog.getByRole('button',{name:/复制密钥|Copy secret/}).click()
  await expect(dialog.getByRole('button',{name:/已复制密钥|Secret copied/})).toBeVisible()
  assert.ok(await app.evaluate(()=>/^[\da-f]{64}$/.test(globalThis.fixtureClipboard)))
  await done()
  await surface.getByRole('button',{name:/更改签名密钥|Change signing secret/}).click()
  await sender.selectOption('stripe')
  await dialog.locator('input[type=password]').fill('fixture-stripe-secret')
  await dialog.getByRole('button',{name:/^(保存|Save)$/}).click()
  await expect(dialog).toHaveCount(0)
  assert.equal((await invoke('botServices',{id:bot,action:'webhooks',operation:'list'}))[0]!.adapter,'stripe')
  await surface.getByRole('button',{name:/^(暂停|Pause)$/}).click()
  await expect(surface.getByRole('button',{name:/^(启用|Enable)$/})).toBeVisible()
  page.once('dialog',prompt=>prompt.accept())
  await surface.getByRole('button',{name:/^(移除|Remove)$/}).click()
  await expect(rows.filter({hasText:/Webhooks?/})).toHaveCount(0)
  await open()
  await chooseCategory(/^(自定义|Custom)$/)
  await dialog.getByRole('button',{name:/^(设置|Set up) Webhooks?$/}).click()
  await dialog.getByRole('button',{name:/在聊天中设置|Set up in chat/}).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('textbox',{name:/^(消息内容|Message)$/})).toHaveValue(/Webhook/i)
  assert.deepEqual(fixtureErrors,[])
  console.log('PASS Electron catalog, 23 direct apps, keyboard and two-column layout, 16 curated Composio apps, 19 MCP setups, 18 MCP OAuth grants, native browser hand-offs, Google first-time setup, one-click consent and account reuse, Composio managed/owner/anonymous paths, deny/retry, remote callback in the catalog and reopened settings, background callback, Webhook signing, management and chat draft')
} finally {
  await app?.close().catch(() => {})
  issuer.close()
  issuer.closeAllConnections()
  await rm(profile, {recursive:true,force:true})
}
