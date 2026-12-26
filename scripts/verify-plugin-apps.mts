// Offline desktop acceptance. Each native picker is scoped to an isolated fixture.
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {packPanel} from './plugin-sources.mts'
import {release,signIndex} from './plugin-publisher.mts'
import {encodeKey} from '../desktop/plugins/signed-index.mts'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { pluginEnvironment, seedPluginProfile } from './plugin-fixture.mts'
import { seedLegacy, legacyApps } from '../tests/fixtures/plugins/legacy.mts'

const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-plugins-')))
const profile = join(root,'profile'), home = join(root,'home')
const file = join(root,'sample.json')
const images = process.env.BOTEAM_PLUGIN_SCREENSHOTS
const errors:string[] = []
let app:ElectronApplication | undefined
let page:Page
// This executable talks only to the ephemeral loopback server created by the
// real Claude adapter. Both turns are deterministic, including the negative one.
const offlineClaude=String.raw`
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const write = obj=>console.log(JSON.stringify(obj))
const account={email:'reader@example.invalid',apiProvider:'firstParty',subscriptionType:'Claude Max'}
if (args.includes('auth')) {
  write({...account,loggedIn:true,orgId:'offline',authMethod:'claude.ai'})
  process.exit(0)
}
const session_id=args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id')+1]
let server, model='default'
async function rpc(method,params){
  if(new URL(server.url).hostname!=='127.0.0.1')throw Error('Expected loopback')
  const response=await fetch(server.url,{method:'POST',headers:{...server.headers,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  return (await response.json()).result
}
for await (const line of createInterface({input:process.stdin})) {
  const m=JSON.parse(line)
  if(m.type==='control_request'){
    const r=m.request
    let response={}
    if(r.subtype==='initialize')response={account,commands:[],models:[{value:'default',displayName:'Default',resolvedModel:'offline'}]}
    if(r.subtype==='mcp_set_servers'){server=r.servers.boteam; response={added:['boteam'],errors:{}}}
    if(r.subtype==='mcp_status')response={mcpServers:server?[{name:'boteam',status:'connected',tools:(await rpc('tools/list')).tools}]:[]}
    if(r.subtype==='set_permission_mode')response={mode:r.mode}
    if(r.subtype==='set_model')model=r.model
    if(r.subtype==='get_settings')response={applied:{model}}
    if(r.subtype==='generate_session_title')response={title:'Offline'}
    write({type:'control_response',response:{subtype:'success',request_id:m.request_id,response}})
  }
  if(m.type==='user'){
    write({type:'system',subtype:'init',session_id})
    const selected=server && (await rpc('tools/list')).tools.some(t=>t.name==='plugin_search_library')
    const result=selected?(await rpc('tools/call',{name:'plugin_search_library',arguments:{query:'straw'}})).content[0].text:'No plugin tool attached'
    write({type:'result',subtype:'success',is_error:false,session_id,result})
  }
}
`
async function launch() {
  app=await launchCredentialFixture(profile,{executablePath:process.env.BOTEAM_TEST_EXECUTABLE,env:pluginEnvironment(home)})
  page=await app.firstWindow()
  page.setDefaultTimeout(6500)
  page.on('pageerror',e=>errors.push(e.message))
  await app.evaluate(({dialog,BrowserWindow,app},base)=>{
    app.focus({steal:true})
    const win=BrowserWindow.getAllWindows()[0]!
    win.setContentSize(1230,832)
    win.focus()
    Object.assign(dialog,{
      async showSaveDialog(_:unknown,opts:Electron.SaveDialogOptions){
        if (!opts.defaultPath?.match(/^[A-Za-z0-9-]+\.[a-z]+$/)) throw Error('Unexpected save name')
        return {canceled:false,filePath:base+'/'+opts.defaultPath}
      },
      async showOpenDialog(_:unknown,opts:Electron.OpenDialogOptions){
        const png=opts.filters?.some(f=>f.extensions.includes('png'))
        const registry=opts.filters?.some(f=>f.extensions.includes('boteam-registry'))
        return {canceled:false,filePaths:[base+(png?'/canvas.png':registry?'/catalog.boteam-registry':'/sample.json')]}
      },
      async showMessageBox(_:unknown,opts:Electron.MessageBoxOptions){
        if (!/^(启用插件|卸载插件|允许插件执行本机代码|使用此公钥检查本地索引)/.test(opts.message) || opts.cancelId!==0 || opts.defaultId!==0) throw Error('Unexpected confirmation')
        return {response:1}
      },
    })
  },root)
  await button('插件').click()
}
const button=(name:string)=>page.getByRole('button',{name,exact:true})
const card=(name:string)=>page.locator('.plugin-listing').filter({has:button(name)})
const modal=()=>page.getByRole('dialog')
const capture=async(name:string)=>{
  if(!images)return
  await page.mouse.move(1,1)
  const bytes=await app!.evaluate(async({webContents,BrowserWindow})=>{
    const panel=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-plugin:'))
    const shot=await (panel??BrowserWindow.getAllWindows()[0]!).capturePage()
    return shot.resize({width:1120}).toPNG().toString('base64')
  })
  await writeFile(join(images,name+'.png'),Buffer.from(bytes,'base64'))
}
async function guest(code:string) {
  return app!.evaluate(async({webContents},code)=>{
    const target=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-plugin://'))
    if(!target)throw Error('Panel closed')
    return target.executeJavaScript(code,true)
  },code)
}
async function waitReady() {
  await expect.poll(async()=>guest('document.readyState').catch(()=>''),{timeout:6500}).toBe('complete')
  assert.equal(await guest('[typeof require,typeof process,typeof window.boteam,typeof plugin.info].join(",")'),'undefined,undefined,undefined,function')
}
async function enable(name:string,native=false,scoped=false) {
  if (name==='专注时钟') {
    await card(name).getByRole('button',{name:'审核并安装'}).click()
    await button('安装并保持停用').click()
  } else {
    await page.getByRole('button',{name:/^已安装\s*12$/}).click()
    await card(name).getByRole('button',{name:'管理'}).click()
    await button('设置权限并启用').click()
  }
  if(native){
    const box=modal().getByRole('checkbox',{name:/我信任此版本/})
    await expect(button('启用插件')).toBeDisabled()
    await box.check()
  }
  await button('启用插件').click()
  await expect(modal().locator('.modal-header')).toContainText('已启用')
  if(scoped){
    await button('前往会话').click()
    await button('添加文件或内容').click()
    await page.getByRole('menuitem',{name:/工作台插件/}).click()
    await button('打开 '+name).click()
    await waitReady()
    return
  }
  await button('打开插件').click()
  await waitReady()
}
async function close(){
  await page.locator('.plugin-stage').getByRole('button',{name:'返回'}).click()
  await expect(page.locator('.plugin-stage')).toHaveCount(0)
  await expect.poll(()=>app!.evaluate(({webContents})=>webContents.getAllWebContents().filter(w=>w.getURL().startsWith('boteam-plugin://')).length)).toBe(0)
}
async function verifyOpenWith(scope:{chatId:string;botId:string}){
  const files=await page.evaluate(scope=>window.boteam.invoke('panelFiles',scope),scope)
  const dir=await realpath(files.root)
  assert.ok(dir.startsWith(root+'/'))
  const path=join(dir,'metrics.json')
  const original='{"team":"Cedar","sprints":[12,15,19]}'
  await writeFile(path,original,{flag:'wx'})
  await button('打开右侧栏').click()
  await button('打开工作区工具').click()
  const aside=page.getByLabel('右侧工作区')
  await aside.getByRole('button',{name:'文件',exact:true}).click()
  await app!.evaluate(({Menu})=>{
    const popup=Menu.prototype.popup
    Menu.prototype.popup=function(options){
      Menu.prototype.popup=popup
      const item=this.items.find(entry=>entry.label==='用插件打开副本')
      const target=item?.submenu?.items.find(entry=>entry.label==='系统默认 · JSON 浏览器')
      if(!target)throw Error('Expected a native Open a Copy in Plugin action')
      target.click()
      options?.callback?.()
    }
  })
  await aside.getByRole('button',{name:'metrics.json'}).click({button:'right'})
  await waitReady()
  await expect.poll(()=>guest("document.getElementById('tree').innerText")).toContain('Cedar')
  assert.equal(await guest("document.getElementById('name').innerText"),'metrics.json')
  assert.equal(await guest("plugin.initialFile()"),null)
  await guest("document.getElementById('pretty').click()")
  await capture('from-workspace')
  await app!.evaluate(({dialog})=>{
    const original=dialog.showSaveDialog
    Object.assign(dialog,{async showSaveDialog(){
      dialog.showSaveDialog=original
      return {canceled:true}
    }})
  })
  assert.equal(await guest("plugin.saveFile('metrics.json','{}')"),false)
  assert.equal(await readFile(path,'utf8'),original)
  const opened=app!.waitForEvent('window')
  await page.evaluate(chatId=>window.boteam.invoke('openChatWindow',{chatId}),scope.chatId)
  const other=await opened
  await other.waitForLoadState('domcontentloaded')
  await other.evaluate(async()=>{
    const {entries}=await window.boteam.invoke('pluginList',{})
    const active=entries.find(e=>e.id==='json-lens')?.install
    if(!active?.enabled)throw Error('Expected JSON explorer')
    await window.boteam.invoke('pluginDisable',{id:active.id,revision:active.revision,operationId:crypto.randomUUID()})
  })
  await expect(page.locator('.plugin-stage')).toHaveCount(0)
  await expect.poll(()=>app!.evaluate(({webContents})=>webContents.getAllWebContents().filter(w=>w.getURL().startsWith('boteam-plugin://')).length)).toBe(0)
  await other.close()
  await app!.evaluate(({app,BrowserWindow})=>{app.focus({steal:true});BrowserWindow.getAllWindows()[0]!.focus()})
  await button('关闭右侧工作区').click()
}
async function verifyTurn(scope:{chatId:string;botId:string}){
  const input=page.locator('.composer-wrap textarea').first()
  const workbench=async()=>{
    await button('添加文件或内容').click()
    await page.getByRole('menuitem',{name:/工作台插件/}).click()
  }
  await input.fill('查阅收藏')
  await workbench()
  await button('仅本轮使用 · search_library').click()
  await button('添加到本轮').click()
  await expect(button('移除本轮工具')).toBeVisible()
  await expect(input).toHaveValue('查阅收藏')
  await input.press('Enter')
  await expect(page.locator('.approval')).toContainText('straw',{timeout:12000})
  await expect(button('移除本轮工具')).toHaveCount(0)
  await expect(page.locator('body')).not.toContainText('Seasonal strawberries')
  await capture('approval')
  // An unrelated pending approval must not hide local file actions. Disabling
  // JSON explorer from a second window must leave this search approval intact.
  await verifyOpenWith(scope)
  await button('允许本次操作').click()
  await expect(page.locator('body')).toContainText('Seasonal strawberries')
  await expect(page.locator('body')).not.toContainText('Blueberries')
  await input.fill('新的一轮')
  await input.press('Enter')
  await expect(page.locator('body')).toContainText('No plugin tool attached',{timeout:12000})
  await workbench()
  await button('打开 会话仪表盘').click()
  await waitReady()
  await expect.poll(()=>guest("document.querySelectorAll('#events span').length"),{timeout:9000}).toBe(2)
  await expect.poll(()=>guest("document.getElementById('events').innerText")).toContain('成功')
  await capture('insights')
  await close()
}
async function verifyWorkerRecovery(){
  // Deliberately exit this test utility process. The desktop must stay alive,
  // refuse requests during quarantine, and require fresh approval on recovery.
  await writeFile(file,JSON.stringify({
    manifestVersion:2,apiVersion:2,id:'fixture-exit',name:'Recovery fixture',version:'1.0.0',engines:{boteam:'1.0.0'},
    author:'Desktop test',category:'coding',description:'Deliberate worker exit',execution:'trusted-worker',
    contributes:{},capabilities:['panel.open','worker.run'].map(id=>({id,required:true,reason:'Offline test'})),
    runtime:{scope:'workspace',features:[],panel:{html:'<p>Test</p>',css:'',script:'document.title="Test"'},
      worker:{script:'exports.call=()=>process.exit(1)',events:[]}},
  }))
  await button('添加插件').click()
  await page.getByRole('menuitem',{name:'从本地文件安装'}).click()
  await expect(modal()).toContainText('Recovery fixture')
  await button('安装并保持停用').click()
  await modal().getByRole('checkbox',{name:/我信任此版本/}).check()
  await button('启用插件').click()
  await button('打开插件').click()
  await waitReady()
  for(let n=0;n<3;n++){
    await guest("plugin.worker('stop').then(()=>true,()=>false)").catch(()=>false)
  }
  await expect(page.locator('.plugin-stage')).toHaveCount(0)
  await expect(card('Recovery fixture')).toContainText('已隔离')
  await button('Recovery fixture').click()
  await button('解除隔离').click()
  await expect(modal()).toContainText('未启用')
  await expect(button('打开插件')).toHaveCount(0)
  await button('卸载').click()
  await expect(modal()).toHaveCount(0)
}
async function signedExample(){
  const pair=generateKeyPairSync('ed25519')
  const clock=await packPanel('examples/plugins/focus-clock',join(root,'clock.boteam-plugin.json'))
  const publish=async(sequence:number)=>{
    const signed=signIndex(pair.privateKey,{format:1,publisher:'Desk Lab',sequence,issuedAt:Date.now(),expires:Date.now()+86400000,
      plugins:sequence===1?[release(clock,'Focus clock',true)]:[],
      revoked:sequence>1?[{digest:clock.digest,reason:'This example has been retired'}]:[]})
    await writeFile(join(root,'catalog.boteam-registry'),signed)
  }
  const openSources=async()=>{
    await button('添加插件').click()
    await page.getByRole('menuitem',{name:'插件订阅源'}).click()
  }
  await publish(1)
  await openSources()
  await modal().getByPlaceholder('ed25519:…').fill(encodeKey(pair.publicKey))
  await button('选择本地签名索引').click()
  await expect(modal()).toContainText('Desk Lab')
  await button('浏览插件').click()
  await expect(page.locator('.plugin-listing')).toHaveCount(1)
  await enable('专注时钟')
  await expect.poll(()=>guest("document.getElementById('start').disabled")).toBe(false)
  await guest("document.querySelector('[data-minutes=\"5\"]').click();document.getElementById('start').click()")
  await expect.poll(()=>guest("document.getElementById('time').textContent")).toMatch(/^04:/)
  await guest("document.getElementById('start').click()")
  await expect.poll(()=>guest("plugin.read().then(r=>JSON.parse(r.value).until)")).toBe(0)
  await close()
  await card('专注时钟').getByRole('button',{name:'打开',exact:true}).click()
  await waitReady()
  await expect.poll(()=>guest("document.getElementById('start').textContent")).toBe('继续')
  await capture('clock')
  const pin=page.locator('.workspace-navigation').getByRole('button',{name:'专注时钟',exact:true})
  await page.locator('.plugin-stage').getByRole('button',{name:'固定到左侧导航栏'}).click()
  await expect(pin).toHaveAttribute('aria-current','page')
  await close()
  await expect(pin.locator('svg')).toHaveAttribute('fill','none')
  await pin.click()
  await waitReady()
  await expect(pin.locator('svg')).toHaveAttribute('fill','currentColor')
  await expect.poll(()=>guest("document.getElementById('start').textContent")).toBe('继续')
  await close()
  await publish(2)
  await openSources()
  await button('选择新版索引').click()
  await expect(modal()).toContainText('第 2 版')
  await button('浏览插件').click()
  await expect(card('专注时钟')).toContainText('已停用')
  await expect(pin).toHaveCount(0)
  await button('专注时钟').click()
  await expect(modal()).toContainText('This example has been retired')
  await button('卸载').click()
  await expect(modal()).toHaveCount(0)
}
async function check(){
  await seedPluginProfile(profile,home,async ws=>seedLegacy(ws,legacyApps),offlineClaude)
  await launch()
  await writeFile(file,'{"hello":{"version":23,"ok":true}}')
  await enable('JSON 浏览器')
  await expect(page.locator('.plugin-stage').getByRole('button',{name:'固定到左侧导航栏'})).toHaveCount(0)
  assert.equal(await guest("typeof window.plugin.invoke"),'undefined')
  assert.equal(await guest("fetch('https://example.invalid').then(()=>false,()=>true)"),true)
  assert.equal(await guest("plugin.read().then(()=>false,()=>true)"),true)
  await capture('json')
  await guest("document.getElementById('open').click()")
  await expect.poll(()=>guest("document.getElementById('tree').innerText")).toContain('hello')
  await guest("document.getElementById('pretty').click();document.getElementById('export').click()")
  await expect.poll(()=>readFile(join(root,'document.json'),'utf8').catch(()=>'')).toContain('"version": 23')
  assert.deepEqual(JSON.parse(await readFile(join(root,'document.json'),'utf8')),JSON.parse(await readFile(file,'utf8')))
  const exact=String.raw`{"id":9007199254740993,"n":1.00e-9,"tag":"a \" }, [","tag":"b","22":[-0,{},[]]}`
  await guest("document.getElementById('source').value="+JSON.stringify(exact)+";document.getElementById('pretty').click()")
  assert.match(await guest("document.getElementById('tree').innerText"),/9007199254740993/)
  assert.match(await guest("document.getElementById('source').value"),/\n  "n": 1\.00e-9/)
  await guest("document.getElementById('compact').click()")
  assert.equal(await guest("document.getElementById('source').value"),exact)
  await close()
  await enable('表格编辑器')
  await capture('sheet')
  await guest("document.querySelector('td textarea').value='=12-4';document.querySelector('td textarea').dispatchEvent(new Event('input'));document.getElementById('save').click()")
  await expect.poll(()=>readFile(join(root,'table.csv'),'utf8').catch(()=>'')).toContain("'=12-4")
  await guest("document.querySelector('td textarea').value='A, B';document.querySelector('td textarea').dispatchEvent(new Event('input'));document.getElementById('save').click()")
  await expect.poll(()=>readFile(join(root,'table.csv'),'utf8').catch(()=>'')).toContain('"A, B"')
  await close()
  await enable('自由画板')
  const rect=await app!.evaluate(({BrowserWindow,WebContentsView})=>{
    const view=BrowserWindow.getAllWindows()[0]!.contentView.children.find(c=>c instanceof WebContentsView)
    return view!.getBounds()
  })
  assert.ok(rect.y>=70 && rect.x>=46)
  await app!.evaluate(({webContents},rect)=>{
    const target=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-plugin:'))!
    const input=(type:'mouseDown'|'mouseMove'|'mouseUp',n:number)=>target.sendInputEvent({
      type,button:'left',clickCount:1,x:Math.floor(rect.width*(.35+n*.025)),y:Math.floor(rect.height*(.55+n*.01))})
    input('mouseMove',0);input('mouseDown',0)
    for(let i=1;i<13;i++)input('mouseMove',i)
    input('mouseUp',12)
  },rect)
  await expect.poll(()=>guest("document.getElementById('info').innerText")).toContain('1 ')
  await capture('ink')
  await guest("document.getElementById('png').click()")
  await expect.poll(()=>readFile(join(root,'canvas.png')).then(b=>b.slice(1,4).toString()).catch(()=>'')).toBe('PNG')
  await close()
  await enable('本地看板')
  await guest("document.getElementById('title').value='Ship a new plugin';document.getElementById('add').requestSubmit()")
  await expect.poll(()=>guest('document.body.innerText')).toContain('Ship a new plugin')
  await close()
  await card('本地看板').getByRole('button',{name:'打开',exact:true}).click()
  await waitReady()
  await expect.poll(()=>guest('document.body.innerText')).toContain('Ship a new plugin')
  await guest("document.querySelector('#columns article button:last-child').click()")
  await expect.poll(()=>guest("document.querySelector('#columns section:nth-child(2)').innerText")).toContain('Ship a new plugin')
  await capture('board')
  await close()
  await enable('文本对比')
  await capture('compare')
  await guest("document.getElementById('a').value='was';document.getElementById('b').value='now';document.getElementById('export').click()")
  await expect.poll(()=>readFile(join(root,'changes.diff'),'utf8').catch(()=>'')).toMatch(/-was\s*\n\+now/)
  await close()
  await enable('Markdown 工作台')
  await capture('markdown')
  await guest("const editorEl=document.getElementById('editor');editorEl.value='# Live preview\\n\\n<script>throw Error()</script>';editorEl.dispatchEvent(new Event('input'))")
  await expect.poll(()=>guest("document.querySelector('#page h1')?.innerText")).toBe('Live preview')
  assert.equal(await guest("document.querySelectorAll('#page script').length"),0)
  await close()
  await enable('图片工坊')
  await guest("document.getElementById('open').click()")
  await expect.poll(()=>guest("document.getElementById('save').disabled")).toBe(false)
  await guest("document.getElementById('rotate').click();document.getElementById('save').click()")
  await expect.poll(()=>readFile(join(root,'edited.png')).then(b=>b.slice(1,4).toString()).catch(()=>'')).toBe('PNG')
  const original=await readFile(join(root,'canvas.png')),edited=await readFile(join(root,'edited.png'))
  assert.equal(original.readUInt32BE(16),edited.readUInt32BE(20))
  await close()
  await enable('配色检查器')
  await capture('palette')
  await guest("document.getElementById('fg').value='#FFFFFF';document.getElementById('bg').value='#000000';document.getElementById('bg').dispatchEvent(new Event('input'))")
  assert.equal(await guest("document.getElementById('ratio').textContent"),'21.00 : 1')
  await close()
  await enable('系统监视器',true)
  await expect.poll(()=>guest("document.getElementById('cpu').textContent")).toMatch(/%$/)
  await expect.poll(()=>guest("document.querySelectorAll('#cores label').length")).toBeGreaterThan(0)
  await expect.poll(()=>guest("Number(document.getElementById('cpuChart').getAttribute('data-samples'))"),{timeout:10500}).toBeGreaterThanOrEqual(5)
  await capture('system')
  await close()
  const id=await page.evaluate(()=>window.boteam.invoke('createBot',{name:'Cedar',accountId:'fixture'}))
  const chatId=await page.evaluate(id=>window.boteam.invoke('botHome',{id}),id)
  await enable('会话仪表盘',true,true)
  await expect.poll(()=>guest("document.querySelectorAll('#stats .stat').length")).toBe(6)
  await close()
  await button('插件').click()
  await enable('本地资料库',true,true)
  await guest("document.getElementById('notes').value='Blueberries\\n\\nSeasonal strawberries';document.getElementById('commit').click()")
  await expect.poll(()=>guest("plugin.read().then(r=>r.value)")).toContain('Blueberries')
  await guest("document.getElementById('q').value='straw';document.querySelector('form').requestSubmit()")
  await expect.poll(()=>guest("document.getElementById('hits').innerText")).toContain('Seasonal strawberries')
  assert.equal(await guest("document.querySelectorAll('#hits article').length"),1)
  await capture('library')
  await close()
  await verifyTurn({botId:id,chatId})
  await button('插件').click()
  await page.getByRole('button',{name:/^已安装\s*12$/}).click()
  await button('本地资料库').click()
  await button('权限与 Bot').click()
  await expect(button('更新授权')).toBeDisabled()
  await expect(button('前往会话')).toBeEnabled()
  await button('前往会话').click()
  await button('插件').click()
  await enable('远程文档检索',false,true)
  await expect.poll(()=>guest("document.getElementById('status').innerText")).toContain('未关联')
  await guest("document.getElementById('query').value='Guide';document.querySelector('form').requestSubmit()")
  await expect.poll(()=>guest("document.getElementById('list').innerText")).toContain('Guide')
  await close()
  await button('插件').click()
  await verifyWorkerRecovery()
  await signedExample()
  await page.evaluate(()=>{
    const key='boteam.user-preferences.v1'
    localStorage.setItem(key,JSON.stringify({theme:'dark',fontSize:'large',language:'en'}))
    window.dispatchEvent(new StorageEvent('storage',{key}))
  })
  await app!.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(850,680))
  await expect(button('Plugins')).toBeVisible()
  await button('Home').click()
  await button('Plugins').click()
  await page.getByRole('button',{name:/^Installed\s*12$/}).click()
  await expect(card('Table editor')).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-appearance','dark')
  await capture('plugins-en')
  await card('Table editor').getByRole('button',{name:'Open',exact:true}).click()
  await waitReady()
  assert.deepEqual(await guest("plugin.info().then(i=>[i.dark,i.language,i.scale])"),[true,'en',1.15])
  await capture('sheet-en')
  await page.locator('.plugin-stage').getByRole('button',{name:'Back'}).click()
  assert.deepEqual(errors,[])
  console.log('Verified all 12 legacy installations, native file menu, workers, approval for one turn, task events, signed installation and revocation.')
}
try{await check()}catch(error){
  if(page!)console.error((await page.locator('body').innerText().catch(()=>'')).slice(-175),errors,
    await guest("[document.getElementById('notice')?.textContent,document.hasFocus(),navigator.userActivation?.isActive]").catch(()=>'no panel'),
    await app?.evaluate(({webContents,BrowserWindow})=>[BrowserWindow.getAllWindows().map(w=>w.isFocused()),webContents.getAllWebContents().map(w=>[w.getType(),w.isFocused()])]))
  await capture('apps-failure').catch(()=>{})
  throw error
}finally{await app?.close();await rm(root,{recursive:true,force:true})}
