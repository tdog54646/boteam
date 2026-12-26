import { test } from 'node:test'
import assert from 'node:assert/strict'
import { partial } from './fixtures/partial.mts'
import { builtinPlugins } from './fixtures/plugins/catalog.mts'
import { editorInput } from '../src/composer/input.ts'
import { pluginInsertion } from '../src/plugins/insertion.ts'
import { pluginText } from '../src/plugins/catalog.ts'
import { maxDraftTextLength, type ComposerDraft } from '../src/composerDrafts.ts'
import type { WorkspaceSnapshot, Session } from '../src/model.ts'

const owner={id:'owner',name:'Cedar',accountId:'a'}
const robin={id:'robin',name:'Robin',accountId:'a'}
const state=partial<WorkspaceSnapshot>({bots:[owner,robin],accounts:[{id:'a',provider:'codex',status:'ready'}]})
const session:Session={id:'chat',kind:'direct',members:[owner.id]}
const insert=(value:string,text='',start=0,end=start,additional:Partial<ComposerDraft>={})=>{
  const input=editorInput(partial<ComposerDraft>({text,...additional}))
  return pluginInsertion({session,members:[owner],state,input,start,end},value)
}

test('plugin insertion only replaces the selection and shifts existing picker bindings',()=>{
  const result=insert('Hi', 'Hello @Robin!',0,5,{botMentions:[{...robin,start:6}],attachmentIds:['file'],extensions:{owner:[{id:'x',label:'X'}]}})
  assert.deepEqual(result,{patch:{text:'Hi @Robin!',botMentions:[{...robin,start:3}]},caret:2})
  assert.equal(insert('X','@Robin!',1,5),'routing')
  assert.equal(insert('ok','x'.repeat(maxDraftTextLength)),'length')
  assert.equal(insert('ok','text',2,9),'stale')
})

test('plugin text cannot silently introduce a slash command, mention, delegation, or redirect',()=>{
  for(const value of ['/review check','  /pause','@Robin','派给 Robin：检查','Assign to Robin: check']) {
    assert.equal(insert(value),'routing',value)
  }
  assert.equal(insert('消失','@Robin',0,6),'routing')
  assert.equal(insert('test','/goal ',6),'routing')
  assert.equal(insert('in ','@Rob',4),'routing')
})

test('all bundled commands are safe to insert in either language',()=>{
  for(const plugin of builtinPlugins) for(const command of plugin.contributes.commands) {
    const template=plugin.contributes.templates.find(t=>t.id===command.template)!
    for(const language of ['zh','en'] as const) {
      const value=pluginText(template.text,language)
      const result=insert(value)
      assert.equal(typeof result,'object',plugin.id+' '+command.id+' '+language+' '+result)
    }
  }
})
