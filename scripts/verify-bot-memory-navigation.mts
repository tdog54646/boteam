// Exercise the real editor under slow, failing IPC without touching a desktop profile.
import { chromium, type Page } from '@playwright/test'
import { createServer } from 'vite'
import { join, resolve } from 'node:path'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

interface MemoryState {
  bot: string | null
  quick: string | null
  edit: string | null
  error: string
  rows: string[]
  file: Record<'a' | 'b', { revision: string; facts: {text: string}[] }>
  writes: {id: string}[]
  delayed: number
}
declare global {
  interface Window {
    navigate(id: string | null): void
    snapshot(): MemoryState
    finish(ok: boolean): void
  }
}

const root = resolve(import.meta.dirname, '..')
const cacheDir = mkdtempSync(join(tmpdir(), 'boteam-memory-navigation-'))
const fixture = `
import React from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import './src/style.css'
import './src/settings.css'
import './src/bot-settings.css'
import {BotMemoryPage} from './src/BotMemoryPage.tsx'
const app = createRoot(document.getElementById('root'))
const files = {a:{revision:'a-0',lineCount:1,facts:[{line:0,text:'old a'}]},b:{revision:'b-0',lineCount:1,facts:[{line:0,text:'old b'}]}}
const writes = []
const delayed = []
const invoke = async (method, data) => {
  const id = data.id
  const file = files[id]
  if (method === 'botMemoryFacts') return structuredClone(file)
  if (method === 'botTidyHistory') return []
  if (method !== 'botQuickAddMemory' && method !== 'botEditMemoryFact') throw Error('Unexpected method '+method)
  writes.push({method,...data})
  await new Promise((resolve,reject)=>delayed.push({resolve,reject}))
  if (file.revision !== data.revision) throw Error('Unexpected revision')
  if (method === 'botQuickAddMemory') {
    file.facts.push({line:file.lineCount++, text:data.fact})
  } else {
    if (file.facts[data.line].text !== data.fact) throw Error('Wrong edit')
    file.facts[data.line].text = data.text
  }
  file.revision += '-x'
  return structuredClone(file)
}
window.navigate = id => flushSync(()=>app.render(id ? <div key={id} data-bot={id} className="bot-settings-scroll bot-profile-page embedded">
  <article className="settings-page bot-settings"><BotMemoryPage bot={{id,homePath:'isolated/'+id,memoryVersion:1}} invoke={invoke} onOpenFile={()=>{}}/></article>
</div> : null))
window.finish = ok => {
  if (!delayed.length) throw Error('No pending request to resolve')
  const next = delayed.shift()
  if (ok) next.resolve()
  else next.reject(new Error('isolated write failed'))
}
window.snapshot = () => {
  const quick = document.querySelector('.memory-quick input')
  const edit = document.querySelector('.memory-reword textarea')
  return {
    bot:document.querySelector('[data-bot]')?.dataset.bot || null,
    quick:quick?.value ?? null,edit:edit?.value ?? null,
    error:document.querySelector('[role=alert]')?.textContent || '',
    rows:Array.from(document.querySelectorAll('.memory-text'),node=>node.textContent),
    file:structuredClone(files),writes:structuredClone(writes),delayed:delayed.length
  }
}
window.navigate('a')
`
const server = await createServer({root, cacheDir,server:{host:'127.0.0.1',port:0,watch:null,open:false},logLevel:'error',
  optimizeDeps:{include:['react','react-dom','react-dom/client','lucide-react']},
  plugins:[{name:'memory-fixture',configureServer(s){s.middlewares.use((req,res,next)=>{
    if(req.url!=='/verify.html')return next()
    res.setHeader('Content-Type','text/html');res.end('<html lang="zh-CN"><head><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/memory-fixture.jsx"></script></body></html>')
  })},resolveId(id){if(id==='/memory-fixture.jsx')return join(root,'memory-fixture.jsx');return null},
  load(id){if(id.endsWith('/memory-fixture.jsx'))return fixture;return null}}]})
let browser,failed=0,runs=0
const sleep = (ms: number) => new Promise(resolve=>setTimeout(resolve,ms))
async function check(page: Page, kind: string, via: string, nav: string, result: string) {
  const key=[kind,via,nav,result].join(' / ')
  const ok = result==='success'
  const next = 'new a ' + kind
  const state = ()=>page.evaluate(()=>window.snapshot())
  const go = (id: string | null)=>page.evaluate(id=>window.navigate(id),id)
  const tick = ()=>page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))))
  const errors: string[]=[]
  const listen=(e: Error)=>errors.push(e.message)
  page.on('pageerror',listen)
  try {
    await page.goto(server.resolvedUrls!.local[0]+'verify.html')
    await page.locator('.memory-text').first().waitFor()
    if(kind==='edit')await page.locator('.memory-text').first().click()
    const input = page.getByRole('textbox',{name:kind==='add'?'新记忆':'编辑记忆',exact:true})
    await input.fill(next)
    if(via==='submit')await input.press('Enter')
    await go(nav==='switch'?'b':null)
    await page.waitForFunction(()=>window.snapshot().delayed>0)
    if(nav==='switch'){
      await page.locator('.memory-text').first().waitFor()
      const b=await state()
      if(b.bot!=='b'||b.quick||b.edit||b.rows.join(',')!=='old b'||b.error)errors.push('Bot B displayed a draft or error belonging to A')
    }
    if(nav==='immediate'){
      await go('a')
      await tick()
      if((await state()).writes.length!==1) errors.push('remount sent a duplicate request')
    }
    await page.evaluate(ok=>window.finish(ok),ok)
    await tick()
    if(nav==='switch'){
      const b=await state()
      if(b.bot!=='b'||b.quick||b.edit||b.rows.join(',')!=='old b'||b.error)errors.push('completion for A reached B')
    }
    if(nav!=='immediate')await go('a')
    await tick()
    let s=await state()
    for(let i=0;i<10 && (ok?!s.rows.includes(next):!s.error);i++){await sleep(20);s=await state()}
    if(s.bot!=='a'||s.file.b.revision!=='b-0'||s.writes.some(w=>w.id!=='a'))errors.push('wrong bot')
    if(s.writes.length!==1||s.delayed)errors.push('expected exactly one write')
    if(ok){
      if(s.quick!==''||s.edit!==null||s.error||!s.rows.includes(next)||!s.file.a.facts.some(f=>f.text===next))errors.push('success did not clear the draft and refresh the correct row')
    }else{
      if(s[kind==='add'?'quick':'edit']!==next)errors.push('lost draft')
      if(!s.error)errors.push('missing failure notice')
      if(s.file.a.revision!=='a-0')errors.push('failed write mutated disk')
    }
    if(errors.length)throw Error(errors.join(', ')+' '+JSON.stringify({quick:s.quick,edit:s.edit,error:s.error,rows:s.rows,writes:s.writes.length}))
    console.log('PASS',key)
  }catch(e){
    failed++
    console.log('FAIL',key,e instanceof Error ? e.message : String(e))
  }finally{page.off('pageerror',listen);runs++}
}
try{
  await server.listen()
  const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const executablePath = process.env.CHROME_EXECUTABLE || (existsSync(chrome) ? chrome : undefined)
  browser = await chromium.launch({executablePath,headless:true})
  const page=await browser.newPage({viewport:{width:420,height:775}})
  page.setDefaultTimeout(3500)
  for(const via of ['submit','leave'])for(const kind of ['add','edit'])for(const nav of ['immediate','switch','away'])for(const result of ['failure','success'])await check(page,kind,via,nav,result)
  console.log(JSON.stringify({runs,passed:runs-failed,failed}))
  if(failed) process.exitCode=1
}finally{await browser?.close();await server.close();rmSync(cacheDir,{recursive:true,force:true})}
