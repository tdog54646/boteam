import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { createGateway } from '../services/claude-gateway/server.mts'

const key = 'private-device-key-for-usage-only'
const models = ['claude-sonnet-4-6', 'claude-opus-4-7', 'claude-haiku-4-5']
const reset = '2040-03-12T14:00:00.000Z'
async function host(t: TestContext, bin: string, cwd: string, env: NodeJS.ProcessEnv) {
  const server = createGateway({key, models, bin, cwd, env})
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return (model: string, token=key) => fetch('http://127.0.0.1:' + (server.address()! as import('node:net').AddressInfo).port + '/boteam/usage?model=' + encodeURIComponent(model),
    {headers:{'x-api-key':token}})
}
async function sandbox(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'bt-claude-usage-'))
  t.after(() => rm(cwd, {recursive:true,force:true}))
  return {cwd, env:{HOME:cwd,PATH:process.env.PATH,CLAUDE_CONFIG_DIR:cwd,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}
}
test('authorized usage selects real shared and model-specific windows and coalesces probes across models', async t => {
  const {cwd, env} = await sandbox(t)
  const bin = join(cwd, 'claude')
  const report = {
    session:{email:'private@example.test', accountUuid:'private-account'},subscription_type:'private-subscription',
    rate_limits_available:true, rate_limits:{
      five_hour:{utilization:10, resets_at:reset, unrelated:'private'}, seven_day:{utilization:77},
      seven_day_opus:{utilization:50}, seven_day_sonnet:{utilization:65},
      model_scoped:[{display_name:'Sonnet 4.6',utilization:75}],
    },
  }
  await writeFile(bin,'#!'+process.execPath+'\n'+String.raw`
const assert = require('node:assert/strict')
const fs = require('node:fs')
let input = ''
process.stdin.on('data', part => input+=part)
process.stdin.on('end', () => {
  const frame = JSON.parse(input)
  assert.equal(frame.type, 'control_request')
  assert.equal(frame.request.subtype, 'get_usage')
  assert.equal(frame.request.skip_behaviors, true)
  assert.equal(process.env.BOTEAM_GATEWAY_KEY, undefined)
  assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, undefined)
  fs.appendFileSync('probes','probe\n')
  console.log(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:frame.request_id,response:JSON.parse(fs.readFileSync('report','utf8'))}}))
})
`,{mode:0o700})
  await writeFile(join(cwd,'report'), JSON.stringify(report))
  const request = await host(t,bin,cwd,{...env,BOTEAM_GATEWAY_KEY:key,ANTHROPIC_AUTH_TOKEN:'wrong-provider'})
  assert.equal((await request(models[0]!, 'wrong')).status, 401)
  assert.equal((await request('unlisted')).status, 404)
  const responses = await Promise.all(models.map(async model => {
    const res = await request(model)
    assert.equal(res.status, 200)
    const text = await res.text()
    assert.doesNotMatch(text, /private|subscription|display_name|session|utilization/)
    return JSON.parse(text)
  }))
  const short = {minutes:300, remainingPercent:90, resetsAt:Date.parse(reset)}
  for (let i = 0; i < 2; i++) assert.deepEqual(responses[i], {quota:{model:models[i],scope:'model',
    windows:[{...short,shared:true},{minutes:10080,remainingPercent:[25,50][i]}]}})
  assert.deepEqual(responses[2], {quota:{scope:'account',windows:[short,{minutes:10080,remainingPercent:23}]}})
  assert.deepEqual(await (await request(models[0]!)).json(), responses[0])
  assert.equal((await readFile(join(cwd,'probes'),'utf8')).trim(), 'probe')
})
test('CLI without the usage control returns unknown and cannot expose its diagnostic output', async t => {
  const {cwd, env} = await sandbox(t)
  const bin=join(cwd,'old-cli')
  await writeFile(bin, '#!'+process.execPath+'\nprocess.stderr.write("private-old-cli-message"); process.exitCode = 1\n',{mode:0o700})
  const request=await host(t,bin,cwd,env)
  const res=await request(models[0]!)
  assert.equal(res.status,200)
  assert.deepEqual(await res.json(),{quota:null})
})
const native = process.env.BOTEAM_TEST_UPSTREAM_CLAUDE
test('real isolated Claude Code reports an unavailable subscription without inference', {skip:!native}, async t => {
  const {cwd, env} = await sandbox(t)
  const wrapper=join(cwd,'test-claude')
  await writeFile(wrapper,'#!/bin/sh\nexport ANTHROPIC_API_KEY=fixture-only ANTHROPIC_BASE_URL=http://127.0.0.1:1\nexec "$FIXTURE_CLAUDE" --bare "$@"\n',{mode:0o700})
  const request=await host(t,wrapper,cwd,{...env,FIXTURE_CLAUDE:native})
  const res=await request(models[0]!)
  assert.equal(res.status,200)
  assert.deepEqual(await res.json(),{quota:null})
})
