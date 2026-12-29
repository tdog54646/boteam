// Offline end-to-end acceptance for the shipped document editors and navigation.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { launchCredentialFixture } from './isolated-credential-storage.mts'
import { buildZipBuffer } from './openxml-fixture.mts'
import { pluginEnvironment, seedPluginProfile } from './plugin-fixture.mts'

const root=await realpath(await mkdtemp(join(tmpdir(),'boteam-editors-')))
const profile=join(root,'profile'),home=join(root,'home')
const images=process.env.BOTEAM_PLUGIN_SCREENSHOTS
let app:ElectronApplication
let page:Page
const errors:string[]=[]
const button=(name:string)=>page.getByRole('button',{name,exact:true})
const nav=()=>page.locator('.workspace-navigation')
const stage=()=>page.locator('.plugin-stage')
const guest=async(code:string)=>app.evaluate(async({webContents},script)=>{
  const target=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-editor://'))
  if(!target)throw Error('No live document')
  return target.executeJavaScript(script,true)
},code)
async function capture(name:string,editor=false,keepPointer=false) {
  if(!images)return
  if(!keepPointer)await page.mouse.move(1,1)
  // macOS's native window snapshot includes the child WebContentsView. Never
  // request screen recording or capture other windows in the fixture.
  if(!editor && process.platform==='darwin'){
    const source=await app.evaluate(({systemPreferences,BrowserWindow})=>systemPreferences.getMediaAccessStatus('screen')==='granted'?
      BrowserWindow.getAllWindows()[0]!.getMediaSourceId():'')
    const id=/^window:(\d+):/.exec(source)?.[1]
    if(id){
      try {
        execFileSync('/usr/sbin/screencapture',['-x','-o','-l'+id,join(images,name+'.png')],{stdio:'pipe'})
        return
      } catch { /* A headless session may only support capturePage. */ }
    }
  }
  const bytes=await app.evaluate(async({webContents,BrowserWindow},inside)=>{
    const panel=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-editor:'))
    const shot=await (inside && panel?panel:BrowserWindow.getAllWindows()[0]!).capturePage()
    return shot.resize({width:1170}).toPNG().toString('base64')
  },editor)
  await writeFile(join(images,name+'.png'),Buffer.from(bytes,'base64'))
}
async function launch(){
  app=await launchCredentialFixture(profile,{executablePath:process.env.BOTEAM_TEST_EXECUTABLE,env:pluginEnvironment(home)})
  page=await app.firstWindow()
  page.setDefaultTimeout(8000)
  page.on('pageerror',err=>errors.push(err.message))
  app.on('console',event=>{if(event.text().includes('[guest]'))console.log(event.text().slice(0,300))})
  await app.evaluate(({dialog,BrowserWindow,app},base)=>{
    app.focus({steal:true})
    const win=BrowserWindow.getAllWindows()[0]!
    win.setContentSize(1260,840)
    win.focus()
    app.on('web-contents-created',(_,contents)=>{
      contents.on('console-message',(_event,level,message)=>{if(level>=2)console.log('[guest]',message.slice(0,300))})
    })
    Object.assign(dialog,{
      async showSaveDialog(_:unknown,options:Electron.SaveDialogOptions){
        const file=process.env.TEST_SAVE || options.defaultPath
        if(!file || /[\\/]/.test(file))throw Error('Unexpected save')
        return {canceled:false,filePath:base+'/'+file}
      },
      async showOpenDialog(){
        const file=process.env.TEST_OPEN
        if(!file || /[\\/]/.test(file))return {canceled:true,filePaths:[]}
        return {canceled:false,filePaths:[base+'/'+file]}
      },
      async showMessageBox(_:unknown,options:Electron.MessageBoxOptions){
        if(options.message.startsWith('保存对') || options.message.startsWith('覆盖磁盘')){
          process.env.TEST_CONFIRM_COUNT=String(Number(process.env.TEST_CONFIRM_COUNT??0)+1)
          return {response:Number(process.env.TEST_CLOSE??2)}
        }
        if(!/^(启用插件|卸载插件|Enable plugin|Uninstall plugin)/.test(options.message))throw Error('Unexpected dialog')
        return {response:1}
      },
    })
  },root)
  await expect(nav().getByRole('button',{name:'插件',exact:true})).toBeVisible()
}
const file=(name:string)=>join(root,name)
const bar=(name:string)=>stage().getByRole('button',{name,exact:true})
async function picker(input='',output='',close=2){
  await app.evaluate((_,settings)=>{
    process.env.TEST_OPEN=settings.input
    process.env.TEST_SAVE=settings.output
    process.env.TEST_CLOSE=String(settings.close)
  },{input,output,close})
}
async function waitFor(code:string){
  await expect.poll(()=>guest("Boolean("+code+")").catch(()=>false),{timeout:10000,message:code}).toBe(true)
}
async function open(name:string){
  await picker(name)
  await bar('打开文件').click()
  await expect(stage().locator('small')).toContainText(name)
  await expect(bar('打开文件')).toBeEnabled()
}
async function save(name:string) {
  await picker('',name)
  await bar('保存').click()
  await expect.poll(()=>stat(file(name)).then(s=>s.size,()=>-1)).toBeGreaterThan(0)
  await expect(stage().locator('i')).toHaveCount(0)
  await expect(bar('保存')).toBeEnabled()
}
async function drag(key:string,x=340,y=250) {
  await app.evaluate(async({webContents},{key,x,y})=>{
    const c=webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-editor://'))!
    const frame=()=>c.executeJavaScript('new Promise(resolve=>requestAnimationFrame(()=>resolve(1)))')
    c.focus()
    if(await c.executeJavaScript("!!document.querySelector('.excalidraw')")){
      const selector=key==='O'?'toolbar-ellipse':'toolbar-rectangle'
      await c.executeJavaScript("document.querySelector('[data-testid="+selector+"]').click()",true)
    }else{
      c.sendInputEvent({type:'keyDown',keyCode:key})
      c.sendInputEvent({type:'keyUp',keyCode:key})
    }
    await frame()
    c.sendInputEvent({type:'mouseMove',x,y})
    c.sendInputEvent({type:'mouseDown',button:'left',x,y,clickCount:1})
    await frame()
    for(let i=1;i<=9;i++){
      c.sendInputEvent({type:'mouseMove',button:'left',modifiers:['leftbuttondown'],x:x+20*i,y:y+10*i,clickCount:1})
      await frame()
    }
    c.sendInputEvent({type:'mouseUp',button:'left',x:x+180,y:y+90,clickCount:1})
  },{key,x,y})
}
async function exportDrawing(){
  const click=async(selector:string)=>{
    const query="document.querySelector("+JSON.stringify(selector)+")"
    await waitFor(query)
    await guest(query+".click()")
  }
  await click('label.sidebar-trigger__label-element input')
  await click('.sidebar .library-unit__dragger')
  await waitFor("localStorage.getItem('orca-excalidraw-library')?.includes('rectangle')")
  await picker('','collection.excalidrawlib')
  await click('.sidebar .dropdown-menu-button')
  await click('[data-testid=lib-dropdown--export]')
  const exported=(name:string)=>expect.poll(()=>stat(file(name)).then(s=>s.size,()=>0),{message:'Export '+name}).toBeGreaterThan(0)
  await exported('collection.excalidrawlib')
  const library=JSON.parse(await readFile(file('collection.excalidrawlib'),'utf8'))
  assert.equal(library.libraryItems[0].elements[0].type,'rectangle')
  await click('[data-testid=sidebar-close]')
  await picker('','scene.excalidraw')
  await click('.main-menu-trigger')
  await click('[data-testid=json-export-button]')
  await click('.Card-button')
  await exported('scene.excalidraw')
  assert.equal(JSON.parse(await readFile(file('scene.excalidraw'),'utf8')).elements[0].type,'rectangle')
  for(const type of ['PNG','SVG']){
    await bar('重新载入文件').click()
    await expect(bar('保存')).toBeEnabled()
    await waitFor("document.querySelector('canvas.excalidraw__canvas.interactive')")
    await waitFor("localStorage.getItem('orca-excalidraw-library')?.includes('rectangle')")
    const name='drawing.'+type.toLowerCase()
    await picker('',name)
    await click('.main-menu-trigger')
    await click('[data-testid=image-export-button]')
    const selector="[...document.querySelectorAll('button')].find(button=>button.innerText==='"+type+"')"
    await waitFor(selector)
    await guest(selector+".click()")
    await exported(name)
    const bytes=await readFile(file(name))
    if(type==='PNG')assert.equal(bytes.readUInt32BE(0),0x89504e47)
    else assert.ok(bytes.includes('<svg'))
  }
  console.log('Verified exports from the drawing menu and library')
}
async function drawing(){
  await waitFor("document.querySelector('canvas.excalidraw__canvas')")
  await drag('R')
  await expect(stage().locator('i')).toHaveCount(1)
  await picker('','',0)
  const confirms=()=>app.evaluate(()=>Number(process.env.TEST_CONFIRM_COUNT??0))
  await nav().getByRole('button',{name:'首页'}).click()
  await expect.poll(confirms).toBe(1)
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(confirms).toBe(2)
  await app.evaluate(({app})=>app.quit())
  await expect.poll(confirms).toBe(3)
  await expect(bar('保存')).toBeEnabled()
  await expect(stage().locator('i')).toHaveCount(1)
  await save('plan.excalidraw')
  const drawing=JSON.parse(await readFile(file('plan.excalidraw'),'utf8'))
  assert.equal(drawing.elements[0].type,'rectangle')
  await capture('drawn',true)
  await exportDrawing()
  await guest("localStorage.setItem('orca-excalidraw-theme','dark')")
  await bar('新建文件').click()
  await expect(stage().locator('small')).toHaveText('未命名.excalidraw')
  await waitFor("localStorage.getItem('orca-excalidraw-theme')==='dark'")
  await open('plan.excalidraw')
  await waitFor("document.querySelector('canvas.excalidraw__canvas')")
  await drag('O',580,370)
  await expect(stage().locator('i')).toHaveCount(1)
  const auto=stage().getByRole('checkbox',{name:'自动保存'})
  await auto.click()
  await expect(auto).toBeChecked()
  await expect.poll(async()=>JSON.parse(await readFile(file('plan.excalidraw'),'utf8')).elements.length).toBe(2)
  await auto.click()
  await expect(auto).not.toBeChecked()
  await drag('R',420,510)
  await expect(stage().locator('i')).toHaveCount(1)
  await picker('','',1)
  await bar('重新载入文件').click()
  await expect(stage().locator('i')).toHaveCount(0)
  await expect(bar('保存')).toBeEnabled()
  const plan=async()=>JSON.parse(await readFile(file('plan.excalidraw'),'utf8'))
  assert.equal((await plan()).elements.length,3)
  await waitFor("document.querySelector('canvas.excalidraw__canvas.interactive')")
  await drag('O',780,210)
  await expect(stage().locator('i')).toHaveCount(1)
  await save('plan.excalidraw')
  assert.equal((await plan()).elements.length,4)
  await drag('R',810,490)
  await expect(stage().locator('i')).toHaveCount(1)
  const outside=await plan()
  outside.elements[0].backgroundColor='#ffc9c9'
  outside.elements[0].version++
  await writeFile(file('plan.excalidraw'),JSON.stringify(outside))
  // An externally changed element and this tab's new shape must both survive.
  await expect.poll(async()=>{
    if(await bar('保存').isEnabled())await bar('保存').click()
    const merged=await plan()
    return [merged.elements.length,merged.elements[0].backgroundColor]
  },{timeout:6500}).toEqual([5,'#ffc9c9'])
  for(const suffix of ['json','md','svg','png']){
    const name='note.excalidraw.'+suffix
    console.log('Round trip',name)
    await writeFile(file(name),'')
    await open(name)
    await waitFor("document.querySelector('canvas.excalidraw__canvas.interactive')")
    await drag('R')
    await expect(stage().locator('i')).toHaveCount(1)
    await save(name)
    const bytes=await readFile(file(name))
    if(suffix==='json')assert.equal(JSON.parse(bytes.toString()).elements[0].type,'rectangle')
    if(suffix==='md')assert.match(bytes.toString(),/## Drawing\s+```compressed-json/)
    if(suffix==='svg')assert.match(bytes.toString(),/<svg[\s\S]*payload-start/)
    if(suffix==='png'){
      assert.ok(bytes.includes('application/vnd.excalidraw+json'))
      assert.ok(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
    }
    await bar('新建文件').click()
    await expect(stage().locator('small')).toHaveText('未命名.excalidraw')
    await open(name)
    await waitFor("document.querySelector('canvas.excalidraw__canvas.interactive')")
    await drag('O',650,460)
    await expect(stage().locator('i')).toHaveCount(1)
    await save(name)
    assert.notDeepEqual(await readFile(file(name)),bytes)
  }
}
async function markup(){
  await waitFor("document.getElementById('info')?.textContent.includes('PNG')")
  await drag('R',320,340)
  await expect(stage().locator('i')).toHaveCount(1)
  await save('art.png')
  const data=await readFile(file('art.png'))
  assert.ok(data.includes('orCA'))
  await bar('重新载入文件').click()
  await waitFor("document.getElementById('info').innerText.includes('1 mark')")
  await picker('','export.png')
  await guest("[...document.querySelectorAll('button')].find(el=>el.textContent.includes('Export')).click()")
  await expect.poll(()=>stat(file('export.png')).then(s=>s.size,()=>-1)).toBeGreaterThan(500)
  assert.ok(!(await readFile(file('export.png'))).includes('orCA'))
  await capture('markup-saved',true)
  const original=await readFile('public/plugin-covers/excalidraw/cover.png')
  await guest("document.querySelector('[aria-label=\"Clear all markup\"]').click()")
  await expect(stage().locator('i')).toHaveCount(1)
  await save('art.png')
  assert.deepEqual(await readFile(file('art.png')),original)
  await drag('X',440,340)
  await expect(stage().locator('i')).toHaveCount(1)
  await writeFile(file('art.png'),data)
  await expect(bar('覆盖磁盘版本')).toBeVisible()
  await picker('','',0)
  await bar('覆盖磁盘版本').click()
  await expect(bar('覆盖磁盘版本')).toBeEnabled()
  assert.deepEqual(await readFile(file('art.png')),data)
  await picker('','',1)
  await bar('覆盖磁盘版本').click()
  await expect(stage().locator('i')).toHaveCount(0)
  const redacted=await readFile(file('art.png'))
  assert.ok(!redacted.equals(original) && !redacted.equals(data) && !redacted.includes(original))
}
const names=['Excalidraw','图片标注']
const rail=(name:string)=>nav().getByRole('button',{name,exact:true})
const pins=()=>nav().locator('[data-plugin-id]')
const listing=(name:string)=>page.locator('.plugin-listing').getByRole('button',{name,exact:true})
async function workspaceFiles(){
  const scope=await page.evaluate(async()=>{
    const botId=await window.boteam.invoke('createBot',{name:'Cedar',accountId:'fixture'})
    const chatId=await window.boteam.invoke('botHome',{id:botId})
    return {chatId,botId}
  })
  const files=await page.evaluate(p=>window.boteam.invoke('panelFiles',p),scope)
  const dir=await realpath(files.root)
  assert.ok(dir.startsWith(root+'/'))
  // These two file types have native previews even when all shipped plugins
  // are enabled. Exercise the same file-list action as a drawing below.
  const doc=buildZipBuffer([['word/document.xml',
    '<w:document><w:body><w:p><w:r><w:t>画布设计评审</w:t></w:r></w:p></w:body></w:document>']])
  const sheet=(value:string)=>'<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>'+value+'</t></is></c></row></sheetData></worksheet>'
  const book=buildZipBuffer([
    ['xl/workbook.xml','<workbook><sheets><sheet name="汇总" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels','<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>'],
    ['xl/worksheets/sheet1.xml',sheet('预算总额')],['xl/worksheets/sheet2.xml',sheet('绘图材料')],
  ])
  await writeFile(join(dir,'review.docx'),doc,{flag:'wx'})
  await writeFile(join(dir,'budget.xlsx'),book,{flag:'wx'})
  const filename='design.excalidraw.png',path=join(dir,filename)
  await writeFile(path,await readFile(file('note.excalidraw.png')),{flag:'wx'})
  await rail('首页').click()
  await page.locator('.sidebar-bot-heading button.rail-row').filter({hasText:'Cedar'}).click()
  await button('主聊天').first().click()
  await button('添加文件或内容').click()
  await page.getByText('新建 Excalidraw 画布',{exact:true}).click()
  await expect(stage().locator('small')).toHaveText('未命名.excalidraw')
  await bar('返回').click()
  await expect(stage()).toHaveCount(0)
  const aside=page.getByLabel('右侧工作区')
  await button('打开工作区工具').click()
  await aside.getByRole('button',{name:'文件',exact:true}).click()
  const fileTab=aside.getByRole('tab',{name:'文件',exact:true})
  await aside.getByRole('button',{name:'review.docx'}).click()
  await expect(aside.locator('.fp-doc-page')).toContainText('画布设计评审')
  await expect(stage()).toHaveCount(0)
  await capture('native-word')
  await fileTab.click()
  await aside.getByRole('button',{name:'budget.xlsx'}).click()
  await expect(aside.getByRole('cell',{name:'预算总额'})).toBeVisible()
  await aside.getByRole('tab',{name:'明细'}).click()
  await expect(aside.getByRole('cell',{name:'绘图材料'})).toBeVisible()
  await expect(stage()).toHaveCount(0)
  await capture('native-sheet')
  assert.deepEqual(await readFile(join(dir,'review.docx')),doc)
  assert.deepEqual(await readFile(join(dir,'budget.xlsx')),book)
  console.log('Verified built-in DOCX and multi-sheet XLSX previews with both plugins enabled')
  await fileTab.click()
  await aside.getByRole('button',{name:filename}).click()
  // Longest suffix wins over the .png handler. Changes go back to the selected file.
  await expect(rail('Excalidraw')).toHaveAttribute('aria-current','page')
  await expect(stage().locator('small')).toHaveText(filename)
  await waitFor("document.querySelector('canvas.excalidraw__canvas.interactive')")
  await drag('R',750,180)
  await expect(stage().locator('i')).toHaveCount(1)
  await page.evaluate(()=>window.boteam.invoke('setViewedChat',{chatId:null}))
  await page.evaluate(chatId=>window.boteam.invoke('setViewedChat',{chatId}),scope.chatId)
  await expect(stage().locator('i')).toHaveCount(1)
  await bar('保存').click()
  await expect(stage().locator('i')).toHaveCount(0)
  assert.notDeepEqual(await readFile(path),await readFile(file('note.excalidraw.png')))
  await rail('插件').click()
  await expect(stage()).toHaveCount(0)
  await capture('pinned-catalog')
  const opened=app.waitForEvent('window')
  await page.evaluate(chatId=>window.boteam.invoke('openChatWindow',{chatId}),scope.chatId)
  const other=await opened
  other.on('pageerror',e=>errors.push(e.message))
  const otherPins=other.locator('.workspace-navigation [data-plugin-id]')
  await expect(otherPins).toHaveCount(names.length)
  const otherRail=other.locator('.workspace-navigation')
  await otherRail.getByRole('button',{name:'图片标注',exact:true}).click()
  await expect(other.locator('.plugin-stage').getByRole('button',{name:'打开文件'})).toBeEnabled()
  await checkBackgroundHint(other)
  await other.locator('.plugin-stage').getByRole('button',{name:'从左侧导航栏取消固定'}).click()
  await expect(pins()).toHaveCount(names.length-1)
  await other.locator('.plugin-stage').getByRole('button',{name:'固定到左侧导航栏'}).click()
  await expect(pins()).toHaveCount(names.length)
  await expect(otherPins).toHaveCount(names.length)
  await other.locator('.plugin-stage').getByRole('button',{name:'返回'}).click()
  await other.close()
  console.log('Verified cross-window pins')
  console.log('Verified the composer command and direct workspace editing')
}
async function checkBackgroundHint(editor:Page){
  const front=await app.browserWindow(page)
  const owner=await app.browserWindow(editor)
  const visible=()=>owner.evaluate((w:Electron.BrowserWindow)=>w.getChildWindows().filter(child=>child.isVisible()).length)
  await front.evaluate(w=>w.focus())
  await expect.poll(()=>front.evaluate(w=>w.isFocused())).toBe(true)
  const home=editor.locator('.workspace-navigation').getByRole('button',{name:'首页',exact:true})
  await home.hover()
  const tip=home.locator('.workspace-nav-tooltip')
  await expect(tip).toHaveCSS('opacity','1')
  await expect(tip).toHaveCSS('visibility','hidden')
  assert.equal(await visible(),0)
  assert.ok(await front.evaluate(w=>w.isFocused()))
  await owner.evaluate(w=>w.focus())
  await expect.poll(visible,{message:'Reactivating a hovered plugin window restores the hint'}).toBe(1)
  await editor.mouse.move(120,135)
  await expect.poll(()=>owner.evaluate(w=>w.getChildWindows().length)).toBe(0)
  await owner.dispose()
  await front.dispose()
}
// A DOM tooltip can have the right geometry while a native WebContentsView
// covers it. Check the composited layer relative to its owning window.
const nativeHints=()=>app.evaluate(({BrowserWindow,ImageView})=>{
  const owner=BrowserWindow.getAllWindows()[0]!
  const origin=owner.getContentBounds()
  return owner.getChildWindows().filter(child=>child.isVisible() && child.contentView instanceof ImageView).map(child=>{
    const {x,y,width,height}=child.getBounds()
    return {x:x-origin.x,y:y-origin.y,width,height,focusable:child.isFocusable()}
  })
})
async function checkNavHint(name:string,shot:string){
  // Drive the same foreground hover with and without optional screenshots.
  await app.evaluate(({app,BrowserWindow})=>{
    const owner=BrowserWindow.getAllWindows()[0]!
    if(!owner.isFocused()){app.focus({steal:true});owner.focus()}
  })
  await page.mouse.move(1,1)
  const anchor=rail(name)
  await expect(anchor).toBeEnabled()
  await anchor.hover()
  await expect(anchor.locator('.workspace-nav-tooltip')).toHaveText(name)
  const box=await anchor.boundingBox()
  assert.ok(box)
  await expect.poll(nativeHints,{message:'Navigation hint above plugin: '+name,timeout:2500}).toHaveLength(1)
  const [tip]=await nativeHints()
  assert.ok(tip && !tip.focusable)
  assert.ok(tip.x+tip.width>box.x+box.width+26)
  assert.ok(Math.abs(tip.y+tip.height/2-box.y-box.height/2)<2)
  await capture(shot,false,true)
  // Move into the area occupied by the hint. It must not hold the pointer.
  await page.mouse.move(tip.x+tip.width/2,tip.y+tip.height/2)
  await expect.poll(nativeHints).toHaveLength(0)
}
async function checkHintDismissal(){
  const home=rail('首页')
  const tip=home.locator('.workspace-nav-tooltip')
  await home.hover()
  await page.mouse.move(120,135)
  await expect(tip).toHaveCount(0)
  await page.waitForTimeout(320) // Beyond the delayed appearance.
  await expect.poll(nativeHints).toHaveLength(0)
  await app.evaluate(({webContents})=>{
    webContents.getAllWebContents().find(w=>w.getURL().startsWith('boteam-editor://'))!.focus()
  })
  await home.hover()
  await expect.poll(nativeHints).toHaveLength(1)
  const focused=await app.evaluate(({webContents})=>{
    const editor=webContents.getFocusedWebContents()
    if(!editor?.getURL().startsWith('boteam-editor://'))return false
    editor.sendInputEvent({type:'keyDown',keyCode:'Escape'})
    editor.sendInputEvent({type:'keyUp',keyCode:'Escape'})
    return true
  })
  assert.ok(focused,'The navigation hint must not steal focus from the editor')
  await expect.poll(nativeHints,{message:'Escape in the editor dismisses the navigation hint',timeout:2000}).toHaveLength(0)
  await expect(stage()).toBeVisible()
  await page.mouse.move(120,135)
}
async function pinned(){
  await expect(pins()).toHaveCount(names.length)
  const labels=()=>pins().evaluateAll(list=>list.map(item=>item.getAttribute('aria-label')))
  assert.deepEqual(await labels(),names)
  const channels=await rail('频道').boundingBox()
  const first=await pins().first().boundingBox()
  assert.ok(channels && first && first.y>channels.y+channels.height && channels.x===first.x)
  await app.close()
  await launch()
  await expect(pins()).toHaveCount(names.length)
  assert.deepEqual(await labels(),names)
  await rail('Excalidraw').hover()
  await expect(rail('Excalidraw').locator('.workspace-nav-tooltip')).toBeVisible()
  await expect.poll(nativeHints).toHaveLength(0)
  await expect(rail('Excalidraw').locator('svg')).toHaveAttribute('fill','none')
  await rail('Excalidraw').click()
  await waitFor("document.querySelector('canvas.excalidraw__canvas')")
  await capture('pinned-drawing')
  await checkNavHint('首页','hint-home')
  await checkHintDismissal()
  await expect(rail('等我处理')).toHaveCount(0)
  await checkNavHint('定时任务','hint-schedules')
  await checkNavHint('Excalidraw','hint-pinned')
  await rail('图片标注').click()
  await waitFor("document.getElementById('info')?.textContent.includes('PNG')")
  await expect(nav().locator('[aria-current="page"]')).toHaveCount(1)
  await expect(rail('Excalidraw').locator('svg')).toHaveAttribute('fill','none')
  await expect(rail('图片标注').locator('svg')).toHaveAttribute('fill','currentColor')
  await checkNavHint('频道','hint-markup')
  await bar('从左侧导航栏取消固定').click()
  await expect(rail('图片标注')).toHaveCount(0)
  await expect(rail('插件')).toHaveAttribute('aria-current','page')
  await bar('固定到左侧导航栏').click()
  await expect(rail('图片标注')).toHaveAttribute('aria-current','page')
  await rail('插件').click()
  await listing('图片标注').click()
  await button('停用插件').click()
  await expect(rail('图片标注')).toHaveCount(0)
  await expect(button('固定到左侧导航栏')).toHaveCount(0)
  await button('启用插件').click()
  await button('固定到左侧导航栏').click()
  await expect(rail('图片标注')).toBeVisible()
  await button('卸载插件').click()
  await expect(rail('图片标注')).toHaveCount(0)
  await page.evaluate(()=>localStorage.setItem('boteam.user-preferences.v1',JSON.stringify({language:'en',theme:'dark',fontSize:'large'})))
  await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0]!.setContentSize(860,700))
  await page.reload()
  await rail('Plugins').click()
  await listing('Excalidraw').click()
  await expect(page.locator('.editor-detail')).toContainText('System default')
  await expect(page.locator('.editor-detail-side')).not.toContainText(/Orca|stablyai|View original|Repository|README/i)
  await capture('detail-dark')
  await rail('Excalidraw').click()
  await waitFor("document.querySelector('canvas.excalidraw__canvas') && document.documentElement.classList.contains('dark')")
  await expect(rail('Excalidraw').locator('svg')).toHaveAttribute('fill','currentColor')
  assert.equal(await rail('Excalidraw').locator('svg').evaluate(el=>getComputedStyle(el).fill),
    await rail('Excalidraw').evaluate(el=>getComputedStyle(el).color))
  assert.ok(await stage().evaluate(el=>el.scrollWidth<=el.clientWidth))
  await capture('pinned-dark')
  await checkNavHint('Plugins','hint-dark')
  await bar('Close plugin').click()
  console.log('Verified pin order, persistence, switching, removal, theme, language and large fonts')
}
async function check(){
  await seedPluginProfile(profile,home)
  await launch()
  await button('插件').click()
  await expect(page.locator('.plugin-listing')).toHaveCount(names.length)
  await capture('catalog')
  const search=page.getByRole('searchbox',{name:'搜索插件'})
  await search.fill('.xlsx')
  await expect(page.locator('.plugin-listing')).toHaveCount(0)
  await search.fill('.excalidraw.md')
  await expect(listing('Excalidraw')).toBeVisible()
  await expect(page.locator('.plugin-listing')).toHaveCount(1)
  await search.clear()
  for(const [i,name] of names.entries()){
    await button(name).click()
    const details=page.locator('.editor-detail')
    await expect(details.locator('h1')).toHaveText(name)
    await expect(details).toContainText('系统默认')
    await expect.poll(()=>details.locator('.editor-cover img').evaluate(img=>img instanceof HTMLImageElement && img.naturalWidth)).toBeGreaterThan(100)
    await expect(details.locator('.editor-detail-side')).not.toContainText(/Orca|stablyai|查看原作|仓库|README/i)
    await expect(details.locator('.editor-detail-side')).toContainText('MIT')
    if(!i)await capture('detail')
    await button('安装并启用').click()
    await button('固定到左侧导航栏').click()
    const pin=nav().getByRole('button',{name,exact:true})
    await expect(pin).toBeVisible()
    await expect(pin.locator('svg')).toHaveAttribute('fill','none')
    await pin.click()
    await expect(pin).toHaveAttribute('aria-current','page')
    await expect(pin.locator('svg')).toHaveAttribute('fill','currentColor')
    await expect(stage().getByRole('button',{name:'打开文件'})).toBeEnabled()
    await expect.poll(async()=>guest('document.body.innerText.slice(0,200)').catch(()=>''),{timeout:8000}).not.toBe('')
    console.log('Running',name)
    await [drawing,markup][i]!()
    await capture('pin-'+i)
    await capture('guest-'+i,true)
    console.log('Verified',name)
    await stage().getByRole('button',{name:'返回',exact:true}).click()
    await expect(stage()).toHaveCount(0)
    await expect(pin.locator('svg')).toHaveAttribute('fill','none')
    await button('返回插件列表').click()
  }
  await workspaceFiles()
  await pinned()
  assert.deepEqual(errors,[])
}
try {await check()} catch(error){
  if(page!){
    console.error('renderer',errors,(await page.locator('body').innerText().catch(()=>'')).slice(-450))
    console.error('editor',await guest('document.body.innerText.slice(0,350)').catch(()=>null))
    await capture('failure').catch(()=>{})
    await capture('failure-panel',true).catch(()=>{})
  }
  throw error
}finally{await app!?.close();await rm(root,{recursive:true,force:true})}
