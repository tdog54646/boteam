import type { WorkspaceTask } from './fixtures/task.mts'
import type { OwnServer } from '../shared/contracts/bot-resources.mts'
import type { Payload } from '../shared/ipc.mts'
import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

test('the settings editor scopes stdio and HTTP servers to the Bot and verifies file edits before launching them',async t=>{
  const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-own-tools-')))
  const turns: ({ id: string | undefined; servers: OwnServer[] | undefined; })[] = []
  const ws = new Workspace({root,adapters:{codex:fixtureAdapter({async run({account,bot,emit,ownServers}: WorkspaceTask) {
    turns.push({id:bot.id,servers:ownServers})
    emit({type:'identity',key:account.identity,value:bot.name})
    emit({type:'session',value:bot.id})
    emit({type:'text',value:'done'})
  }})}})
  t.after(async()=>{await ws.close();await rm(root,{recursive:true,force:true})})
  ws.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','owner',?)",JSON.stringify({status:'ready'}))
  const bots=[]
  for (const name of ['A','B']) bots.push(await ws.handle('createBot',{name,accountId:'a'}))
  const [id,other]=bots
  const read=()=>ws.handle('botOwnTools',{id} as Payload<'botOwnTools'>)
  const save=(revision: string,p: object)=>ws.handle('botSetOwnTool',{id,revision,...p} as Payload<'botSetOwnTool'>)
  const send=async (botId: string | undefined)=>{
    const chatId=await ws.handle('botHome',{id:botId} as Payload<'botHome'>)
    await ws.handle('send',{chatId,recipients:[botId],text:'Hello'} as Payload<'send'>)
    while(ws.lanes.size) await Promise.all(ws.lanes.values())
  }
  let config=await read()
  const stdio={name:'notes',command:'local-mcp-fixture',args:['two words']}
  const http={name:'search',url:'http://127.0.0.1:5277/mcp'}
  const initial=config.revision
  config=await save(initial,{tool:stdio})
  assert.deepEqual(config.servers,[stdio])
  await assert.rejects(save(initial,{tool:http}),/已更新/)
  await assert.rejects(save(config.revision,{tool:{...http,headers:{Authorization:'fake'}}}),/凭据/)
  config=await save(config.revision,{previous:'notes',tool:http})
  assert.equal(config.active,true)
  await send(id)
  await send(other)
  assert.deepEqual(turns,[{id,servers:[http]},{id:other,servers:[]}])
  const path=join(ws.botProfiles.home(id!),'.boteam','bot-tools.json')
  await writeFile(path,JSON.stringify({servers:[stdio]}))
  config=await read()
  assert.equal(config.active,false)
  await assert.rejects(save(config.revision,{tool:http}),/核对/)
  await send(id)
  assert.deepEqual(turns.at(-1)!.servers,[])
  config=await save(config.revision,{activate:true})
  await send(id)
  assert.deepEqual(turns.at(-1)!.servers,[stdio])
  config=await save(config.revision,{previous:stdio.name})
  assert.deepEqual(config.servers,[])
  await send(id)
  assert.deepEqual(turns.at(-1)!.servers,[])
  assert.deepEqual(JSON.parse(await readFile(path,'utf8')),{servers:[]})
})
