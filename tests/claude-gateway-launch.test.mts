import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gatewayConfig, checkSubscription } from '../services/claude-gateway/launch.mts'

const base = {PATH:process.env.PATH, BOTEAM_GATEWAY_KEY:'a'.repeat(48), BOTEAM_GATEWAY_MODEL:'claude-test'}

test('gateway defaults to loopback and keeps client credentials and endpoint overrides out of the subscription process', () => {
  const config = gatewayConfig({...base, HOME:'/example', ANTHROPIC_BASE_URL:'http://wrong.invalid',
    ANTHROPIC_AUTH_TOKEN:'client-key', CLAUDE_CODE_USE_BEDROCK:'1', BOTEAM_GATEWAY_PORT:'0'})
  assert.equal(config.port, 0)
  assert.equal(config.env.HOME, '/example')
  for (const key of ['ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_USE_BEDROCK','BOTEAM_GATEWAY_KEY']) {
    assert.equal(config.env[key], undefined)
  }
  assert.throws(() => gatewayConfig({...base, BOTEAM_GATEWAY_PORT:'12.5'}))
  assert.throws(() => gatewayConfig({...base, BOTEAM_GATEWAY_KEY:'short'}))
  assert.throws(() => gatewayConfig({...base, BOTEAM_GATEWAY_MODEL:''}))
  assert.deepEqual(gatewayConfig({...base,BOTEAM_GATEWAY_MODELS:'first, second,first'}).models,['first','second'])
  assert.throws(() => gatewayConfig({...base,BOTEAM_GATEWAY_MODELS:'first,'}))
})

test('check the upstream CLI login without passing provider secrets into logs or accepting API-key auth', async t => {
  const dir = await mkdtemp(join(tmpdir(),'boteam-gateway-login-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const bin = join(dir,'claude')
  async function status(info: object) {
    await writeFile(bin, '#!/usr/bin/env node\nprocess.stdout.write(' + JSON.stringify(JSON.stringify(info)) + ')\n',{mode:0o700})
    return checkSubscription(gatewayConfig({...base,BOTEAM_GATEWAY_CLAUDE:bin}), dir)
  }
  await status({loggedIn:true, apiProvider:'firstParty', authMethod:'claude.ai'})
  await assert.rejects(status({loggedIn:true,apiProvider:'firstParty',authMethod:'api_key'}), /login|订阅/i)
  await assert.rejects(status({loggedIn:false}), /login|订阅/i)
})
