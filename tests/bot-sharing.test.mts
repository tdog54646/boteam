import { partial } from './fixtures/partial.mts'
import type { Payload } from '../shared/ipc.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Workspace } from '../desktop/workspace.mts'
import { botShareLink, botTemplate, prepareBotShare, readBotTemplate, templateFromLink, writeBotTemplate } from '../desktop/bot-sharing.mts'
import { isWorkspaceLink } from '../shared/chat-links.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'boteam-bot-sharing-'))
  const app = new Workspace({root,adapters:{}})
  t.after(async () => { await app.close(); await rm(root,{recursive:true,force:true}) })
  for (const id of ['sender', 'recipient']) app.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)', id, 'codex', id,
    JSON.stringify({status:'ready', email:id + '@example.org'}))
  return {app,root}
}

test('Bot export includes only selected content and imports into an independent home and receiving account', async t => {
  const {app,root} = await fixture(t)
  const id = await app.handle('createBot', {accountId:'sender',name:'共享雪松',cwd:root})
  const chat = await app.handle('botHome', {id})
  const before = await app.handle('botFiles',{id})
  const files = await app.handle('botSaveFiles',{id,revision:before.revision,soul:'这是灵魂',memory:'仅我可见'})
  assert.throws(() => prepareBotShare(app,{id,revision:before.revision}),/重新预览/)
  const template = prepareBotShare(app,{id,revision:files.revision,includeSoul:true})
  assert.deepEqual(template,{format:'boteam.bot' as const,version:1 as const,name:'共享雪松',provider:'codex',files:{soul:'这是灵魂'}})
  const url = botShareLink(template)
  assert.ok(isWorkspaceLink(url))
  assert.deepEqual(templateFromLink(url),template)
  const path = join(root,'share.boteambot')
  await writeBotTemplate(path,template)
  assert.deepEqual(await readBotTemplate(path),template)
  const imported = await app.handle('createBot', {accountId:'recipient',name:'新副本',template:await readBotTemplate(path)})
  const copy = await app.handle('botFiles',{id:imported})
  assert.notEqual(copy.homePath,files.homePath)
  assert.equal(copy.soul,'这是灵魂')
  assert.equal(copy.memory,'')
  const received = app.snapshot().bots.find(b => b.id === imported)!
  assert.equal(received.accountId,'recipient')
  assert.deepEqual(received.access,{mode:'owner',members:[]})
  assert.deepEqual(received.connectors,[])
  assert.notEqual(await app.handle('botHome',{id:imported}),chat)
  const withMemory = prepareBotShare(app,{id,revision:files.revision,includeMemory:true})
  assert.deepEqual(withMemory.files,{memory:'仅我可见'})
})

test('malformed, oversized and unsupported sharing payloads are rejected; unrecognized data cannot grant access', async t => {
  const {app,root} = await fixture(t)
  const template = {format:'boteam.bot' as const,version:1 as const,name:'test',provider:'codex',files:{soul:'work'}}
  const ignored = botTemplate({...template,accountId:'sender',permission:'full',connectors:['telegram'],
    files:{soul:'work','../credentials':'secret'}})
  assert.deepEqual(ignored,template)
  assert.equal(templateFromLink('boteam://chat/abc'),null)
  assert.throws(() => templateFromLink('boteam://bot/import#broken'),/分享包/)
  assert.throws(() => botShareLink(partial({...template,files:{soul:randomBytes(16000).toString('base64')}})),/分享文件/)
  const invalid = {...template,files:{memory:123}}
  await assert.rejects(app.handle('createBot',{name:'No bot',accountId:'recipient',template:invalid} as unknown as Payload<'createBot'>),/分享包/)
  assert.equal(app.snapshot().bots.length,0)
  for (const text of ['{}','{',' '.repeat(2*1024*1024 + 1)]) {
    const path = join(root,'bad.boteambot')
    await writeFile(path,text)
    await assert.rejects(readBotTemplate(path),/分享包/)
  }
})
