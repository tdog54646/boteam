import test from 'node:test'
import assert from 'node:assert/strict'
import { pairingGrant } from '../src/channelPairing.ts'
import type { Bot, Channel } from '../shared/renderer-models.mts'
import type { BotAccess } from '../shared/contracts/bot-profile.mts'

test('pairing approval offers only the sender and connector permissions shown for this binding', () => {
  const config = {id:'wechat', botId:'cedar', permissionRevision:'current'} as Channel
  const grant = (mode: BotAccess['mode'], members: BotAccess['members'] = [], connectors = ['wechat']) =>
    pairingGrant(config, {id:'cedar', access:{mode,members}, connectors} as Bot, 'alice')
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
  assert.equal(pairingGrant(config, undefined,'alice'), null)
  assert.deepEqual(pairingGrant({...config,botId:''}, undefined,'alice'), {...binding,expectedBotId:''})
})
