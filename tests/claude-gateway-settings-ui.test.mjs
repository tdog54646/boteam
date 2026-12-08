import test from 'node:test'
import assert from 'node:assert/strict'
import { newGatewayDraft, editGatewayDraft, verifiedGatewayDraft, gatewayPayload, canSaveGateway, canTestGateway, missingGatewayModel } from '../src/claudeGatewayForm.js'

test('a gateway draft requires a verified endpoint and one of its returned models',()=>{
  let draft = newGatewayDraft()
  draft = editGatewayDraft(draft,'name','Office')
  draft = editGatewayDraft(draft,'url','https://office.example')
  draft = editGatewayDraft(draft,'key','demo-key')
  assert.equal(canSaveGateway(draft),false)
  draft = verifiedGatewayDraft(draft,[{id:'first',label:'First'},{id:'other',label:'Other'}])
  assert.equal(draft.model,'first')
  draft = editGatewayDraft(draft,'model','other')
  assert.equal(canSaveGateway(draft),true)
  assert.deepEqual(gatewayPayload(draft,true),{name:'Office',url:'https://office.example',key:'demo-key',model:'other'})
  assert.equal(canSaveGateway(editGatewayDraft(draft,'model','missing')),false)
  assert.equal(canSaveGateway(editGatewayDraft(draft,'name','Home')),true)
  const changed = editGatewayDraft(draft,'url','https://new.example')
  assert.deepEqual(changed.models,[])
  assert.equal(canSaveGateway(changed),false)
  assert.equal(canSaveGateway(editGatewayDraft(draft,'key','replacement')),false)
})

test('editing a saved connection starts with no exposed key and tests the saved credential by ID',()=>{
  const saved = {id:'account-1',name:'Office',gatewayUrl:'https://office.example',model:'second',status:'ready',key:'must-not-import'}
  let draft = newGatewayDraft(saved)
  assert.equal(draft.key,'')
  assert.equal(canTestGateway(draft),true)
  assert.equal(draft.model,'second')
  assert.deepEqual(gatewayPayload(draft),{id:'account-1',url:'https://office.example'})
  draft = verifiedGatewayDraft(draft,[{id:'first'},{id:'second'}])
  assert.equal(draft.model,'second')
  assert.deepEqual(gatewayPayload(draft,true),{id:'account-1',url:'https://office.example',name:'Office',model:'second'})
  const moved = editGatewayDraft(draft,'url','https://other.example')
  assert.equal(moved.url,'https://office.example')
})

test('a restored gateway requires a new device key before it can be tested',()=>{
  const restored = {id:'account-1',name:'Office',gatewayUrl:'https://office.example',model:'first',status:'login'}
  const draft = newGatewayDraft(restored)
  assert.equal(canTestGateway(draft),false)
  assert.equal(canTestGateway(editGatewayDraft(draft,'key','   ')),false)
  const repaired = editGatewayDraft(draft,'key','new-device-key')
  assert.equal(canTestGateway(repaired),true)
  assert.deepEqual(gatewayPayload(repaired),{id:restored.id,url:restored.gatewayUrl,key:'new-device-key'})
})

test('a delisted saved default requires the owner to choose a replacement before saving',()=>{
  const saved = {id:'account-1',name:'Office',gatewayUrl:'https://office.example',model:'old',status:'ready'}
  const models = [{id:'first'},{id:'chosen'}]
  let draft = verifiedGatewayDraft(newGatewayDraft(saved),models)
  assert.equal(draft.model,'')
  assert.equal(canSaveGateway(draft),false)
  draft = verifiedGatewayDraft(draft,models)
  assert.equal(canSaveGateway(draft),false)
  draft = editGatewayDraft(draft,'model','chosen')
  assert.equal(canSaveGateway(draft),true)
  assert.equal(gatewayPayload(draft,true).model,'chosen')
})

test('Bot binding distinguishes a delisted gateway default from a catalog that could not be read',()=>{
  const catalog = {models:[{id:'new'}]}
  assert.equal(missingGatewayModel(catalog,'removed'),true)
  assert.equal(missingGatewayModel(catalog,'new'),false)
  assert.equal(missingGatewayModel(undefined,'removed'),false)
  assert.equal(missingGatewayModel({models:[],reason:'Offline'},'removed'),false)
})
