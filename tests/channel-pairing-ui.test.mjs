import test from 'node:test'
import assert from 'node:assert/strict'
import { pairingGrant } from '../src/channelPairing.js'

test('pairing approval offers only the sender and connector permissions shown for this binding', () => {
  const config = {id:'wechat', botId:'cedar', permissionRevision:'current'}
  const grant = (mode, members = [], connectors = ['wechat']) => pairingGrant(config,
    {id:'cedar', access:{mode,members}, connectors}, 'alice')
  const binding = {expectedBotId:'cedar', expectedRevision:'current'}
  const firstGrant = {grantBotId:'cedar', expectedRevision:'current', expectedAccessMode:'owner'}
  const alice = {channel:'wechat', sender:'alice'}
  assert.deepEqual(grant('owner'), firstGrant)
  assert.deepEqual(grant('owner', [], []), {...firstGrant, grantConnector:true})
  assert.equal(grant('owner', [alice]), null) // Switching modes would also reactivate previous members.
  assert.equal(grant('allowlist', [alice], []), null)
  assert.equal(grant('channel', [], []), null)
  assert.deepEqual(grant('channel'), binding)
  assert.deepEqual(grant('allowlist', [alice]), binding)
  assert.deepEqual(grant('allowlist', [{...alice,channel:'qq'}]),
    {grantBotId:'cedar', expectedRevision:'current', expectedAccessMode:'allowlist'})
  assert.equal(pairingGrant(config, null,'alice'), null)
  assert.deepEqual(pairingGrant({...config,botId:''}, null,'alice'), {...binding,expectedBotId:''})
})
