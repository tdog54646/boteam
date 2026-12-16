import type { AccountRequest } from '../desktop/adapters/types.mts'
import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { appendFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as claude from '../desktop/adapters/claude.mts'
import { Workspace } from '../desktop/workspace.mts'
import { PanelTerminals } from '../desktop/panel-terminals.mts'

const deviceKey = 'test-terminal-device-key'
const models = ['claude-sonnet-4-6', 'claude-opus-4-6'] as const
const storage = { isEncryptionAvailable:() => true, encryptString:(value: string)=>Buffer.from(value), decryptString:(value: Buffer)=>value.toString() }

async function waitFor<T,>(check: () => T | Promise<T>) {
  const deadline=Date.now()+10000
  while (Date.now()<deadline) {
    const value=await check()
    if (value) return value
    await new Promise(resolve=>setTimeout(resolve,25))
  }
  assert.fail('Timed out waiting for the terminal')
}

test('a bot terminal keeps the selected connection, model and local working tree across reattach, and revokes access on exit',async t=>{
  const root=await mkdtemp(join(tmpdir(),'boteam-gateway-pty-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd=join(root,'project'), bin=join(root,'claude-fixture')
  await mkdir(cwd)
  let catalogOnline=true
  const received: {key?: string | string[], model: string}[]=[]
  const upstream=createServer(async(req,res)=>{
    if (req.url==='/v1/models') {
      if (!catalogOnline) return res.writeHead(503).end()
      return res.end(JSON.stringify({data:models.map(id=>({id}))}))
    }
    const chunks=[]
    for await (const chunk of req) chunks.push(chunk)
    received.push({key:req.headers['x-api-key'],model:JSON.parse(Buffer.concat(chunks).toString()).model})
    return res.end('{}')
  })
  upstream.listen(0,'127.0.0.1')
  await once(upstream,'listening')
  t.after(()=>new Promise(resolve=>{upstream.close(resolve);upstream.closeAllConnections()}))
  const url='http://127.0.0.1:'+(upstream.address()! as import('node:net').AddressInfo).port
  await writeFile(bin,'#!'+process.execPath+'\n'+String.raw`
const fs=require('node:fs');
const args=process.argv.slice(2);
(async()=>{
  const {ANTHROPIC_BASE_URL:url,ANTHROPIC_AUTH_TOKEN:token,CLAUDE_CONFIG_DIR:profile}=process.env;
  const model=args[args.indexOf('--model')+1];
  const response=await fetch(url+'/v1/messages',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({model,messages:[]})});
  fs.writeFileSync('receipt.json',JSON.stringify({url,profile,args,ok:response.ok,env:Object.values(process.env)}));
  process.stdin.once('data',()=>process.exit(0));
})().catch(error=>{ console.error(error);process.exit(1) });`,{mode:0o700})
  const adapter={...claude,options:async({account}: AccountRequest)=>({models:account.gateway!.models,defaultModel:account.model,efforts:[]})}
  const ws=new Workspace(partial({root,safeStorage:storage,adapters:{claude:adapter},locate:async()=>({bin})}))
  t.after(()=>ws.close())
  const {id:accountId}=await ws.handle('claudeGatewaySave',{name:'Remote',url,key:deviceKey,model:models[0]})
  const {id:otherAccount}=await ws.handle('claudeGatewaySave',{name:'Other connection',url,key:deviceKey,model:models[0]})
  const botId=await ws.saveBot({name:'Model B',accountId,model:models[1]},false)
  const source=ws.createChat({kind:'direct',members:[botId]})
  ws.db.run('INSERT INTO chat_projects(chatId,cwd) VALUES(?,?)',source,cwd)
  await ws.handle('setAgentSettings',{provider:'claude',permission:'ask'})
  const blank=await ws.handle('createBotTerminal',{chatId:source})
  assert.equal(ws.db.get('SELECT sourceThreadId FROM agent_terminal_chats WHERE chatId=?',blank)!.sourceThreadId,null)
  const threadId='5e488a16-5dce-412c-89b0-23c14f63ceef'
  const originalCwd=await realpath(cwd)
  const logs=join(ws.db.account(accountId).source,'projects',originalCwd.replace(/[^a-zA-Z0-9]/g,'-'))
  await mkdir(logs,{recursive:true})
  const transcript=join(logs,threadId+'.jsonl')
  const record=(role: string,text: string,entrypoint: string)=>JSON.stringify({type:role,uuid:randomUUID(),sessionId:threadId,cwd:originalCwd,entrypoint,
    timestamp:new Date().toISOString(),isSidechain:false,message:{role,content:[{type:'text',text}]}})+'\n'
  await writeFile(transcript,record('user','Existing chat input','sdk-cli'))
  ws.associateThread(source,botId,accountId,threadId,originalCwd)
  ws.db.run('INSERT INTO composer_settings(chatId,botId,model,effort,permission) VALUES(?,?,?,?,?)',
    source,botId,models[0],'high','edits')
  const chatId=await ws.handle('createBotTerminal',{chatId:source})
  assert.equal(await ws.handle('createBotTerminal',{chatId:source}),chatId)
  const base={chatId,botId}
  const [session,duplicate]=await Promise.all([ws.handle('panelAgentStart',base),ws.handle('panelAgentStart',base)])
  assert.equal(duplicate.id,session.id)
  assert.equal(session.cwd,await realpath(cwd))
  const file=join(cwd,'receipt.json')
  type Receipt = {env: string[], url: string, ok: boolean, args: string[], profile: string}
  const receipt=async (id: string): Promise<Receipt | undefined> => {
    const saved=await readFile(file,'utf8').catch(()=>null)
    if (saved) return JSON.parse(saved)
    const screen=await ws.handle('panelTerminalRead',{...base,id})
    assert.ok(!screen.exited,'Fixture CLI exited without a receipt: '+screen.output)
    return undefined
  }
  const audit=await waitFor(()=>receipt(session.id))
  assert.deepEqual(received,[{key:deviceKey,model:models[0]}])
  assert.equal(audit.args[audit.args.indexOf('--resume')+1],threadId)
  assert.equal(audit.args[audit.args.indexOf('--effort')+1],'high')
  assert.ok(!audit.args.includes('--fork-session'))
  await assert.rejects(ws.handle('send',{chatId:source,text:'busy'}),/终端/)
  assert.equal(ws.db.get('SELECT count(*) AS n FROM messages WHERE chatId=?',source)!.n,0)
  const userRow=record('user','Local terminal input','cli')
  await appendFile(transcript,userRow.slice(0,-4))
  await appendFile(transcript,userRow.slice(-4)+record('assistant','Local terminal answer','cli'))
  await waitFor(()=>ws.db.get('SELECT count(*) AS n FROM messages WHERE chatId=?',source)!.n===2)
  assert.deepEqual(ws.db.all('SELECT text FROM messages WHERE chatId=? ORDER BY rowid',source).map(m=>m.text),['Local terminal input','Local terminal answer'])
  const otherWindow=new PanelTerminals()
  await assert.rejects(ws.panel.handle('panelAgentStart',base,otherWindow),/其他窗口/)
  assert.equal(otherWindow.sessions.size,0)
  assert.equal(audit.ok,true)
  assert.deepEqual(audit.args.slice(audit.args.indexOf('--permission-mode'),audit.args.indexOf('--permission-mode')+2),['--permission-mode','acceptEdits'])
  assert.equal(audit.profile,ws.db.account(accountId).source)
  assert.ok(!JSON.stringify(audit).includes(deviceKey))
  assert.notEqual(audit.url,url)
  await assert.rejects(ws.handle('claudeGatewaySave',{id:accountId,name:'Rotated',url,key:'replacement-key',model:models[0]}),/停止|终端/)
  await assert.rejects(ws.saveBot({id:botId,accountId:otherAccount},true),/终端|任务/)
  catalogOnline=false
  assert.equal((await ws.handle('panelAgentStart',base)).id,session.id)
  await ws.handle('panelTerminalInput',{...base,id:session.id,input:'done\r'})
  await waitFor(async()=>(await ws.handle('panelTerminalRead',{...base,id:session.id})).exited)
  await assert.rejects(fetch(audit.url+'/v1/models'))
  catalogOnline=true
  await rm(file)
  assert.ok(!ws.threadEdits.has(source+'/'+botId))
  const restarted=await ws.handle('panelAgentStart',{...base,restart:true})
  const fresh=await waitFor(()=>receipt(restarted.id))
  assert.notEqual(restarted.id,session.id)
  assert.notEqual(fresh.env.find(v=>v.startsWith('sk-boteam-tmp-')),audit.env.find(v=>v.startsWith('sk-boteam-tmp-')))
  await appendFile(transcript,record('assistant','Last line before closing','cli'))
  await ws.handle('panelTerminalClose',{...base,id:restarted.id})
  await assert.rejects(fetch(fresh.url+'/v1/models'))
  await waitFor(()=>!ws.threadEdits.has(source+'/'+botId))
  assert.equal(ws.db.get('SELECT count(*) AS n FROM messages WHERE chatId=?',source)!.n,3)
  ws.db.run('DELETE FROM threads WHERE chatId=?',source)
  await assert.rejects(ws.handle('panelAgentStart',{...base,restart:true}),/会话/)
  assert.ok(!ws.threadEdits.has(source+'/'+botId))
  ws.db.run('INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,?,?,?,?,?)','old',source,'user','Owner','Earlier chat',new Date().toISOString(),'[]')
  await assert.rejects(ws.handle('createBotTerminal',{chatId:source}),/没有可恢复/)
})
