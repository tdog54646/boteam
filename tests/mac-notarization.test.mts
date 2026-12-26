import assert from 'node:assert/strict'
import { basename } from 'node:path'
import test from 'node:test'
import { prepareNotarization } from '../scripts/mac-notarization.mts'

const sha = 'AB'.repeat(20)
const developer = 'Developer ID Application: Example (123456789A)'
const identity = `  1) ${sha} "${developer}"`
const other = `  2) ${'CD'.repeat(20)} "${developer}"`

// Keep these tests offline, including on a maintainer's Mac with real keys.
function commands(identities = identity, status = 'Accepted') {
  const calls: string[][] = []
  function run(program: string, ...args: string[]) {
    const tool = basename(program)
    calls.push([tool, ...args])
    if (tool === 'security') return identities
    if (args[0] === 'notarytool' && args[1] === 'submit') return JSON.stringify({ id: 'test-id' })
    if (args[0] === 'notarytool' && args[1] === 'wait') return JSON.stringify({ status })
    return ''
  }
  return { run, calls }
}

test('missing, mismatched and ambiguous Developer IDs stop before contacting Apple', () => {
  for (const list of ['', identity.replace('Developer ID Application', 'Apple Development'),
    identity.replace('Application', 'Installer'), identity + '\n' + other]) {
    const { run, calls } = commands(list)
    assert.throws(() => prepareNotarization({}, run), /Developer ID Application/)
    assert.equal(calls.length, 1)
  }
  const { run } = commands(identity + '\n' + other)
  assert.throws(() => prepareNotarization({ BOTEAM_MAC_SIGN_IDENTITY: '-' }, run), /No matching/)
  assert.equal(prepareNotarization({ BOTEAM_MAC_SIGN_IDENTITY: sha.toLowerCase() }, run).identity, sha)
})

test('invalid Keychain credentials stop at the read-only history check', () => {
  const { run, calls } = commands()
  assert.throws(() => prepareNotarization({}, (tool, ...args) => {
    if (args[1] === 'history') {
      assert.ok(args.includes('BoTeam-Notary'))
      throw Error('profile unavailable')
    }
    return run(tool, ...args)
  }), /profile unavailable/)
  assert.ok(!calls.some(call => call.includes('submit')))
})

test('the app and DMG receive separate tickets and the temporary ZIP is never stapled', () => {
  const { run, calls } = commands()
  const apple = prepareNotarization({ BOTEAM_MAC_SIGN_IDENTITY: developer, BOTEAM_MAC_NOTARY_PROFILE: 'Example' }, run)
  assert.equal(apple.identity, sha)
  assert.ok(!calls.some(call => call.includes('submit')))
  apple.notarizeApp('BoTeam.app', 'submission.zip')
  apple.notarizeDmg('BoTeam.dmg')
  const notary = calls.filter(call => call[1] === 'notarytool')
  assert.ok(notary.every(call => call.includes('--keychain-profile') && call.includes('Example')))
  assert.deepEqual(notary.map(call => call.slice(2, 4)), [
    ['history', '--keychain-profile'], ['submit', 'submission.zip'], ['wait', 'test-id'],
    ['submit', 'BoTeam.dmg'], ['wait', 'test-id'],
  ])
  assert.deepEqual(calls.filter(call => call[1] === 'stapler').map(call => call.slice(2)), [
    ['staple', 'BoTeam.app'], ['validate', 'BoTeam.app'], ['staple', 'BoTeam.dmg'], ['validate', 'BoTeam.dmg'],
  ])
  const sign = calls.findIndex(call => call[1] === '--sign' && call[2] === sha && call.includes('--timestamp'))
  assert.ok(sign > 0 && sign < calls.findIndex(call => call[2] === 'submit' && call[3] === 'BoTeam.dmg'))
  assert.deepEqual(calls.filter(call => call[0] === 'spctl').map(call => call.at(-1)), ['BoTeam.app', 'BoTeam.dmg'])
})

test('a rejected submission reports the log ID and never staples a ticket', () => {
  const { run, calls } = commands(identity, 'Invalid')
  const apple = prepareNotarization({}, run)
  assert.throws(() => apple.notarizeApp('BoTeam.app', 'submission.zip'), /Invalid.*test-id/)
  assert.ok(!calls.some(call => call[1] === 'stapler'))
})
