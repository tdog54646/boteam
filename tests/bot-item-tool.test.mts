import type { WorkspaceItemTool } from './fixtures/task.mts'
import type { BotItem } from '../shared/contracts/bot-items.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from '../desktop/database.mts'
import { AttachmentStore } from '../desktop/attachments.mts'
import { BotItems } from '../desktop/bot-items.mts'
import { botItemTool } from '../desktop/bot-item-tool.mts'
import { openReviewBridge } from '../desktop/adapters/group-review-tool.mts'

test('native item calls stay within one chat, survive retries and attach actual deliverables atomically', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(),'boteam-native-item-')))
  const db = new Database(root), items = new BotItems(db), files = new AttachmentStore(root,db)
  t.after(async()=>{ db.db.close(); await rm(root,{recursive:true,force:true}) })
  const cwd = join(root,'workspace')
  await mkdir(cwd)
  db.run("INSERT INTO bots(id,name,accountId,cwd) VALUES('cc','cc','account',?)",cwd)
  for (const chat of ['private','other']) db.run('INSERT INTO chats VALUES(?,?,?,?)',chat,'direct','Bot','')
  db.run("INSERT INTO messages(id,chatId,author,botId,name,text,createdAt,recipients) VALUES('reply','private','bot','cc','cc','','','[]')")
  const foreign = items.create({botId:'cc',chatId:'other',title:'other chat',taskId:'other-task'})
  let verified = true
  const options: Parameters<typeof botItemTool>[1] = {botId:'cc',chatId:'private',taskId:'task',replyId:'reply',notify(){},
    verify(){if (!verified) throw new Error('unverified')},
    attachFiles: (paths,record)=>files.attachBotFiles({chatId:'private',cwd,replyId:'reply'},paths,record)}
  const bridge = await openReviewBridge({itemTool:botItemTool(items,options)})
  t.after(()=>bridge.close())
  const invoke = async (method: string,params: unknown) => (await (await fetch(bridge.config.url,{method:'POST',
    headers:{...bridge.config.headers,'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})).json()).result
  const call = async (args: object)=>{
    const result = await invoke('tools/call',{name:'bot_item',arguments:args})
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  assert.deepEqual((await invoke('tools/list',{})).tools.map((tool: { name: string })=>tool.name),['bot_item'])
  const [definition]=(await invoke('tools/list',{})).tools
  assert.match(definition.description,/comment\(itemId, text, attachmentIds, files\)/)
  assert.match(definition.description,/update\(itemId, version,/)
  assert.match(definition.description,/list\(all\)/)
  assert.match(definition.inputSchema.properties.note.description,/required.*done.*commitments/i)
  const args = {action:'create',title:'Draft a report',doneMeans:'Publish the report'}
  const item = await call(args)
  assert.deepEqual(await call(args),item)
  assert.deepEqual(await call({action:'list'}),[item])
  const ref = {itemId:'#'+item.number}
  await assert.rejects(call({action:'comment',...ref,version:item.version,text:'不能误把旧版本发给 comment'}),
    /comment.*itemId.*text/)
  const update = {action:'update',...ref,title:'Write a short report',version:item.version}
  await call(update)
  await assert.rejects(call({...update,title:'stale title'}),/更新/)
  await assert.rejects(call({action:'get',itemId:foreign.id}),/当前聊天/)
  await assert.rejects(call({action:'list',scope:'bot'}),/无法/)
  const ownerChat = botItemTool(items,{...options,canAccessOwnerChat:target => target==='other'}) as WorkspaceItemTool
  assert.equal((await ownerChat.call({action:'list',scope:'bot'})).length,2)
  const other = await ownerChat.call({action:'get',itemId:foreign.id})
  await ownerChat.call({action:'update',itemId:other.id,version:other.version,status:'done'})
  await ownerChat.call({action:'comment',itemId:other.id,text:'Confirmed in Home'})
  assert.equal(items.get('cc',other.id).activity.at(-1)!.messageId,null)
  await assert.rejects(call({...args,botId:'elsewhere'}),/参数/)
  await writeFile(join(cwd,'report.md'),'The report')
  await symlink(join(cwd,'report.md'),join(cwd,'symlink.md'))
  const comment = {action:'comment',...ref,text:'Ready to review',files:['report.md']}
  for (const path of ['../report.md','symlink.md']) await assert.rejects(call({...comment,files:['report.md',path]}))
  assert.equal(db.get('SELECT count(*) n FROM attachments')!.n,0)
  await Promise.all([call(comment),call(comment)])
  const complete: BotItem = await call({action:'get',...ref})
  const note = complete.activity.find(e=>e.kind==='comment')!
  const attachment = db.get('SELECT * FROM attachments WHERE id=?',note.attachmentIds[0]!)!
  assert.equal(note.messageId,'reply')
  assert.ok(typeof attachment.id === 'string' && typeof attachment.name === 'string')
  assert.equal(attachment.messageId,'reply')
  assert.equal(await readFile(join(files.dir,attachment.id,attachment.name),'utf8'),'The report')
  assert.equal(db.get('SELECT count(*) n FROM attachments')!.n,1)
  await call({action:'update',...ref,version:complete.version,status:'done'})
  verified = false
  await assert.rejects(call(comment),/unverified/)
  verified = true
  const readOnly = botItemTool(items,{...options,readOnly:true})
  await assert.rejects(async()=>readOnly.call(args),/无效/)
  const description=readOnly.definition.description
  assert.ok(description)
  assert.match(description,/get\(itemId\)/)
  assert.doesNotMatch(description,/comment|update|files|create/)
})
