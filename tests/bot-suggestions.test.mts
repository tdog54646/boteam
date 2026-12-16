import { fixtureAdapter } from './fixtures/agent-adapter.mts'
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Workspace } from '../desktop/workspace.mts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(),'boteam-up-next-'))
  const workspace = new Workspace({root,adapters:{codex:fixtureAdapter({})}})
  t.after(async () => { await workspace.close(); await rm(root,{recursive:true,force:true}) })
  workspace.db.run("INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','fixture',?)",JSON.stringify({status:'ready'}))
  const id = await workspace.handle('createBot',{name:'Pine',accountId:'a'})
  const other = await workspace.handle('createBot',{name:'Cedar',accountId:'a'})
  const visible = () => workspace.snapshot().bots.find(bot=>bot.id===id)!.suggestions
  return {workspace,id,other,store:workspace.botProfiles.suggestions,visible}
}
const entry = (title: string) => ({title,why:'The review is due today',ask:'Please review '+title})

test('a look updates a short list, retains repeated identities and respects owner dismissals', async t => {
  const {workspace,id,other,store,visible} = await fixture(t)
  const candidate = {...entry('Review 12'),link:'https://github.com/example/project/pull/12'}
  store.replace(id,[candidate,entry('Read brief'),entry('Later'),entry('Fourth'),entry('Fifth'),entry('Extra')])
  const first = visible()
  assert.equal(first.length,5)
  const [review,brief] = first
  const otherHome = workspace.botProfiles.row(other).homeChatId
  await assert.rejects(workspace.handle('botStartSuggestion',{id:other,suggestionId:brief!.id}))
  assert.equal(workspace.botProfiles.row(other).homeChatId,otherHome)
  await assert.rejects(workspace.handle('botDismissSuggestion',{id:other,suggestionId:brief!.id}))
  await workspace.handle('botDismissSuggestion',{id,suggestionId:brief!.id})
  store.replace(id,[{...candidate,title:'Changed title',link:candidate.link+'/files#thread'},entry('Read brief')])
  assert.equal(visible().length,1)
  assert.equal(visible()[0]!.id,review!.id)
  assert.equal(visible()[0]!.createdAt,review!.createdAt)
  assert.deepEqual(store.history(id).dismissed,['Read brief'])
  assert.equal(workspace.snapshot().bots.find(bot=>bot.id===id)!.items.length,0)
  const result = await workspace.handle('botStartSuggestion',{id,suggestionId:review!.id})
  assert.equal(result.ask,candidate.ask)
  assert.equal(result.chatId,workspace.snapshot().bots.find(bot=>bot.id===id)!.homeChatId)
  assert.equal(workspace.snapshot().tasks.length,0)
  assert.equal(visible().length,0)
  await assert.rejects(workspace.handle('botStartSuggestion',{id,suggestionId:review!.id}))
})
test('invalid suggestions, credential links, expiration, and an empty successful look', async t => {
  const {id,store,visible} = await fixture(t)
  store.replace(id,[{...entry('unsafe'),link:'https://example.org/?token=private'}, {title:'only'},entry('Old')],Date.now()-4*86400000)
  assert.deepEqual(visible(),[])
  store.replace(id,[{...entry('unsafe'),link:'javascript:alert(0)'},entry('Current')])
  assert.deepEqual(visible().map(i=>i.title),['Current'])
  store.replace(id,[])
  assert.deepEqual(visible(),[])
})
