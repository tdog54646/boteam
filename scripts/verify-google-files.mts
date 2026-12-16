// Exercise the native signed app, local Codex and Claude, and a loopback-only Google issuer and file store.
// node scripts/verify-google-files.mts "/path/to/BoTeam.app"  (omit the path to run from this checkout)
import type { ElectronApplication } from '@playwright/test'
import { fixtureInvoke } from './fixture-invoke.mts'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtemp,realpath,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {setTimeout as sleep} from 'node:timers/promises'
import { launchCredentialFixture } from './isolated-credential-storage.mts'

const testRoot=await realpath(await mkdtemp(join(tmpdir(),'boteam-google-files-')))
const root=join(testRoot,'desktop')
const email='files@example.test', scope=['drive','documents','spreadsheets'].map(s=>'https://www.googleapis.com/auth/'+s).join(' ')
const docId='doc_'+randomUUID(),sheetId='sheet_'+randomUUID()
const track=new Set(),rows: string[][]=[],comments: {content: string; quotedFileContent: {value: string}; resolved: boolean; author: {displayName: string}}[]=[],doc={text:'',title:''}
let sheetTitle='',challenge='',bad,app!: ElectronApplication
const server=createServer(async(req,res)=>{
  const reply=(body: unknown,status=200)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(body))
  try {
    const url=new URL(req.url!,'http://127.0.0.1'),path=decodeURIComponent(url.pathname),chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    const body=Buffer.concat(chunks).toString(),form=new URLSearchParams(body)
    if(path==='/o/oauth2/v2/auth'){
      assert.equal(url.searchParams.get('client_id'),'files-qa.apps.googleusercontent.com')
      for(const s of scope.split(' '))assert.ok(url.searchParams.get('scope')!.split(' ').includes(s))
      assert.equal(url.searchParams.get('code_challenge_method'),'S256')
      challenge=url.searchParams.get('code_challenge')!
      const cb=new URL(url.searchParams.get('redirect_uri')!)
      assert.equal(cb.hostname,'127.0.0.1')
      cb.search=new URLSearchParams({code:'local-grant',state:url.searchParams.get('state')!}).toString()
      return res.writeHead(302,{location:cb.href}).end()
    }
    if(path==='/token'){
      assert.equal(form.get('client_secret'),'loopback-secret')
      assert.equal(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'),challenge)
      return reply({scope,access_token:'local-access',refresh_token:'local-refresh',expires_in:3600})
    }
    if(path==='/revoke')return reply({})
    assert.equal(req.headers.authorization,'Bearer local-access')
    if(path==='/v1/userinfo')return reply({email,sub:'local-required-identity',email_verified:true})
    if(path==='/upload/drive/v3/files' && req.method==='POST'){
      assert.match(body,/text\/markdown/)
      assert.match(body,/Orchid baseline/)
      const metadata=JSON.parse(body.split('\r\n\r\n')[1]!.split('\r\n')[0]!)
      doc.title=metadata.name;doc.text='Orchid baseline'
      assert.equal(metadata.mimeType,'application/vnd.google-apps.document')
      track.add('docs.create')
      return reply({id:docId,name:doc.title,mimeType:metadata.mimeType})
    }
    if(path==='/v1/documents/'+docId && req.method==='GET'){
      assert.equal(url.searchParams.get('suggestionsViewMode'),'SUGGESTIONS_INLINE')
      track.add('docs.get')
      return reply({documentId:docId,title:doc.title,tabs:[{tabProperties:{tabId:'t1',title:'Main'},documentTab:{body:{content:[{startIndex:1,endIndex:doc.text.length+2,paragraph:{elements:[{startIndex:1,textRun:{content:doc.text+'\n'}}]}}]}}}]})
    }
    if(path==='/v1/documents/'+docId+':batchUpdate'){
      const request=JSON.parse(body),replies=request.requests.map((entry: {insertComment?: {range: {tabId: string; startIndex: number; endIndex: number}; content: string}; insertText?: {text: string}; replaceAllText?: {containsText: {text: string}; replaceText: string}})=>{
        if(entry.insertText){doc.text+=entry.insertText.text;track.add('docs.append')}
        if(entry.replaceAllText){
          const op=entry.replaceAllText;assert.ok(doc.text.includes(op.containsText.text))
          doc.text=doc.text.replace(op.containsText.text,op.replaceText);track.add('docs.replace')
          return {replaceAllText:{occurrencesChanged:1}}
        }
        if(entry.insertComment){
          const {range,content}=entry.insertComment
          assert.equal(range.tabId,'t1')
          const quote=doc.text.slice(range.startIndex-1,range.endIndex-1)
          assert.equal(quote,'Orchid final')
          assert.match(content,/Please review/)
          comments.push({content,quotedFileContent:{value:quote},resolved:false,author:{displayName:'Fixture user'}})
          track.add('docs.comment')
        }
        return {}
      })
      return reply({replies,commentUpdateState:'ALL_SAVED'})
    }
    if(path==='/drive/v3/files/'+docId+'/comments' && req.method==='GET'){track.add('docs.read');return reply({comments})}
    if(path==='/v4/spreadsheets' && req.method==='POST'){
      sheetTitle=JSON.parse(body).properties.title;track.add('sheets.create')
      return reply({spreadsheetId:sheetId,properties:{title:sheetTitle},sheets:[{properties:{title:'Sheet1'}}]})
    }
    if(path==='/v4/spreadsheets/'+sheetId && req.method==='GET')
      return reply({spreadsheetId:sheetId,properties:{title:sheetTitle},sheets:[{properties:{title:'Sheet1'}}]})
    if(path==='/v4/spreadsheets/'+sheetId+'/values:batchUpdate'){
      for(const change of JSON.parse(body).data){
        const row=Number(/!A(\d+)$/.exec(change.range)?.[1]);assert.ok(row>0);rows[row-1]=change.values[0]
      }
      track.add('sheets.upsert');return reply({})
    }
    if(path.startsWith('/v4/spreadsheets/'+sheetId+'/values/')){
      const range=path.split('/values/')[1]
      assert.match(range!,/^'Sheet1'/)
      if(req.method==='GET'){track.add('sheets.read');return reply({range:"'Sheet1'!A1:B"+rows.length,values:rows})}
      assert.equal(url.searchParams.get('valueInputOption'),'USER_ENTERED')
      const value=JSON.parse(body)
      if(req.method==='PUT'){track.add('sheets.write');rows.splice(0,rows.length,...value.values);return reply({updatedRange:range})}
      if(range!.endsWith(':append')){track.add('sheets.append');rows.push(...value.values);return reply({updates:{updatedRange:range!.slice(0,-7)}})}
    }
    throw Error('Unexpected fixture operation '+req.method+' '+path)
  } catch(error){bad=error;return reply({error:{status:'INVALID_ARGUMENT'}},400)}
})
try {
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const origin='http://127.0.0.1:'+(server.address() as import('node:net').AddressInfo).port
  const appPath=process.argv.slice(2).find(arg=>!arg.startsWith('--'))
  const options=appPath ? {executablePath:join(resolve(appPath),'Contents/MacOS/BoTeam'),args:[]} : {args:[resolve('.')]}
  app=await launchCredentialFixture(root, {...options,timeout:60000})
  const page=await app.firstWindow({timeout:120000})
  await page.waitForFunction(()=>Boolean(window.boteam),null,{timeout:90000})
  const profile=await app.evaluate(({app})=>app.getPath('userData'));assert.equal(await realpath(profile),root)
  await app.evaluate(({app,shell},{root,origin})=>{
    if(app.getPath('userData')!==root || !root.includes('boteam-google-files-'))throw Error('An empty temporary profile is required')
    const require=process.getBuiltinModule('module').createRequire(app.getAppPath()+'/package.json')
    const {Agent}=require('undici'),local=new Agent(),dispatch=Agent.prototype.dispatch
    const hosts=new Set(['oauth2.googleapis.com','openidconnect.googleapis.com','www.googleapis.com','docs.googleapis.com','sheets.googleapis.com'])
    Agent.prototype.dispatch=function(options: import('undici').Dispatcher.DispatchOptions,handler: import('undici').Dispatcher.DispatchHandler){
      if(hosts.has(new URL(options.origin!).hostname))return dispatch.call(local,{...options,origin:new URL(origin)},handler)
      return dispatch.call(this,options,handler)
    }
    shell.openExternal=async raw=>{
      const u=new URL(raw)
      if(u.origin!=='https://accounts.google.com' || u.pathname!=='/o/oauth2/v2/auth')throw Error('Expected the local Google OAuth fixture')
      const response=await fetch(origin+u.pathname+u.search)
      if(!response.ok)throw Error('Local OAuth callback rejected')
    }
  },{root,origin})
  const invoke=fixtureInvoke(() => page)
  const codex=await invoke('createBot',{provider:'codex',name:'Google QA Codex'})
  const cc=await invoke('createBot',{provider:'claude',name:'Google QA cc'})
  await invoke('botServices',{id:codex,action:'googleClient',clientFile:JSON.stringify({installed:{client_id:'files-qa.apps.googleusercontent.com',client_secret:'loopback-secret',project_id:'isolated-fixture'}})})
  await invoke('botServices',{id:codex,action:'googleLogin',choices:['files']})
  assert.equal((await invoke('botServices',{id:codex,action:'googleStatus'})).accounts[0]!.filesAccess,'write')
  assert.equal((await invoke('botServices',{id:cc,action:'googleStatus'})).accounts[0]!.selected,false)
  await invoke('botServices',{id:cc,action:'googleBind',email,enabled:true})
  async function run(id: string,provider: string,text: string) {
    const chatId=await invoke('botHome',{id})
    const messageId=await invoke('send',{chatId,text})
    const until=Date.now()+240000
    while(Date.now()<until){
      const snap=await invoke('snapshot'), task=snap.tasks.find(t=>t.messageId===messageId)
      if(task && ['done','failed','cancelled','interrupted'].includes(task.status)){
        assert.equal(task.status,'done',provider+' '+task.status+' '+task.error)
        assert.equal((task as import('../desktop/rows.mts').DecodedTask).verifiedKey,'native:'+provider)
        const reply=snap.messages.find(m=>m.taskId===task.id && m.author==='bot')
        assert.ok(reply?.text,provider+' returned no message')
        return {provider,task:task.id,reply:reply.text}
      }
      await sleep(550)
    }
    throw Error(provider+' did not finish in four minutes')
  }
  const guide='Use only the built-in bot_google_* tools with account files@example.test. The owner has authorized these changes to this isolated fixture. No delegation, shell or browser. '
  const d=await run(codex,'codex',guide+'Create Google Doc "QA Doc" from Markdown "Orchid baseline". Append "Review tomorrow", replace the unique text "baseline" with "final", add an anchored comment "Please review" on the exact quote "Orchid final", then read the doc and report its link and final text. Carry out every action.')
  const s=await run(cc,'claude',guide+'Create Google Sheet "QA Sheet". Write these rows at A1: [["Name","Qty"],["Tea",2]]. Append [["Mint",3]], then upsert [["Tea",5]] using key "Name". Read the sheet and report its link and final rows. Do all five actions in the same spreadsheet.')
  assert.ifError(bad)
  assert.deepEqual([...track].sort(),['docs.create','docs.get','docs.append','docs.replace','docs.comment','docs.read','sheets.create','sheets.read','sheets.write','sheets.append','sheets.upsert'].sort(),JSON.stringify([d,s]))
  assert.equal(doc.title,'QA Doc');assert.match(doc.text,/Orchid final[\s\S]*Review tomorrow/)
  assert.equal(comments.length,1);assert.equal(sheetTitle,'QA Sheet');assert.deepEqual(rows,[['Name','Qty'],['Tea',5],['Mint',3]])
  assert.ok(d.reply.includes(docId));assert.ok(s.reply.includes(sheetId))
  console.log(JSON.stringify({runtime:appPath || 'development',credentialStorage:'isolated fixture',codexTask:d.task,claudeTask:s.task,verified:[...track],document:doc.text,comment:comments[0]!.content,anchor:comments[0]!.quotedFileContent.value,rows,unboundBotInitiallyDenied:true}))
} finally {
  await app?.close();server.closeAllConnections();server.close();await rm(testRoot,{recursive:true,force:true})
}
