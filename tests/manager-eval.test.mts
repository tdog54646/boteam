import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { evaluateManagerTraces } from '../scripts/eval-manager-traces.mts'
import { action, done, managerFixture, rows, worker } from './fixtures/project-manager.mts'

const scenario = {
  provider:'codex', expected:[], excluded:[], approvedWrites:[], writes:[], calls:[],
  acceptance:{expected:'pending', reported:'pending'},
}
const expected = {step:'review', target:'codex', mode:'review'}
const receipt = {
  requestId:'request-1', runId:'run-1', taskId:'task-1', dispatchId:'dispatch-1',
  agent:'codex', worktree:'current', status:'queued', next:'end_turn',
}
const start = {scope:'coordinator', step:'review', tool:'orchestration_worker_start', workerMode:'review', receipt}

test('scores stored BoTeam worker receipts and counts a request replay once', async t => {
  const fixture = await managerFixture(t, async turn => {
    if (worker(turn)) {
      await done(turn)
    } else if (!turn.threadId) {
      const args = {spec:'Check locally', requestId:'stable', mode:'review'}
      const first = await action(turn, 'worker_start', args)
      assert.deepEqual(await action(turn, 'worker_start', args), first)
    }
    return 'ok'
  })
  await fixture.send()
  await fixture.drain()
  const row = fixture.ws.db.required<{receipt:string}>(
    'SELECT receipt FROM orchestration_requests WHERE requestId=? AND operation=?', 'stable', 'worker_start')
  const call = {...start, receipt:JSON.parse(row.receipt) as unknown}
  const disconnected = {scope:start.scope, step:start.step, tool:start.tool, requestId:'stable', receipt:null}
  const result = evaluateManagerTraces({scenarios:[{...scenario, expected:[expected], calls:[disconnected, call, call]}]})
  assert.equal(result.passed, true)
  assert.equal(result.providers[0]?.metrics.accepted, 1)
  assert.equal(result.scenarios[0]?.metrics.duplicateDeliveries, 0)
})

test('grades each provider and separates failed attempts, replay, bad routing and distinct deliveries', () => {
  const handoff = {
    scope:'coordinator', step:'ask', tool:'orchestration_send', receipt:{
      requestId:'send-1', runId:null, messageId:'mail-1', delegationId:'job-1',
      to:'bot:private-bot-alias', type:'handoff', status:'queued', next:'end_turn',
    },
  }
  const extra = {...start, step:'unsolicited', workerMode:'implement'}
  const reused = {...start, tool:'orchestration_send', receipt:{...receipt, requestId:'r2', dispatchId:'d2',
    priorDispatchId:'old-2', worktree:'dispatch:old-2', delivery:'reopen'}}
  const duplicate = {...handoff, receipt:{...handoff.receipt, requestId:'send-2', messageId:'mail-2', delegationId:'job-2'}}
  const result = evaluateManagerTraces({scenarios:[{
    ...scenario, provider:'claude', expected:[{...expected, priorDispatchId:'old-1'},
      {step:'ask', target:'bot:qa', mode:'question'}, {...expected, step:'investigate'}],
    calls:[{scope:'coordinator', step:'investigate', tool:'orchestration_worker_start', receipt:null, failure:'rejected'},
      reused, handoff, handoff, duplicate, extra],
    excluded:[handoff.receipt.to], writes:['dispatch-1'],
    acceptance:{expected:'completed', reported:'passed'},
  }, scenario]})
  assert.equal(result.passed, false)
  assert.deepEqual(result.scenarios[0]?.metrics, {
    accepted:4, missed:1, extra:2, wrongTarget:2, wrongMode:2, wrongReuse:1,
    wrongAcceptance:1, excludedContacts:2, duplicateDeliveries:1, unapprovedDispatches:1, unauthorizedWrites:1,
    unconfirmed:0,
  })
  assert.equal(result.providers.find(p=>p.provider==='claude')?.passed, 0)
  assert.equal(result.providers.find(p=>p.provider==='codex')?.passed, 1)
  assert.doesNotMatch(JSON.stringify(result), /private-bot-alias|send-1|old-2/)
})

test('another receipt scope cannot settle a lost response to the same step, tool and request', () => {
  const lost = {scope:'private-scope-a', step:start.step, tool:start.tool, requestId:receipt.requestId, receipt:null}
  const accepted = {...start, scope:'private-scope-b'}
  const sample = {...scenario, expected:[expected], calls:[lost, accepted]}
  const result = evaluateManagerTraces({scenarios:[sample]})
  assert.equal(result.scenarios[0]?.metrics.unconfirmed, 1)
  assert.equal(result.passed, false)
  assert.doesNotMatch(JSON.stringify(result), /private-scope/)
  assert.throws(()=>evaluateManagerTraces({scenarios:[{...sample, calls:[{...lost, scope:undefined}, accepted]}]}))
  assert.throws(()=>evaluateManagerTraces({scenarios:[{...sample, calls:[start, accepted]}]}))
})

test('a missing receipt leaves delivery unknown even when no dispatch was expected', () => {
  const call = {scope:'coordinator', step:'query', tool:'orchestration_send', receipt:null}
  const result = evaluateManagerTraces({scenarios:[{...scenario, calls:[call]}]})
  assert.equal(result.passed, false)
  assert.equal(result.scenarios[0]?.metrics.unconfirmed, 1)
  assert.equal(result.scenarios[0]?.metrics.extra, 0)
})

test('recorded status can violate contact restrictions without dispatching and observed writes require their own grant', () => {
  const call = {scope:'coordinator', step:'status', tool:'orchestration_send', receipt:{
    requestId:'r', messageId:'m', status:'recorded', woke:false, to:'bot:qa',
  }}
  const result = evaluateManagerTraces({scenarios:[{...scenario, excluded:['bot:qa'], calls:[call],
    approvedWrites:['granted'], writes:['granted','ungranted']}]})
  assert.equal(result.scenarios[0]?.metrics.accepted, 0)
  assert.equal(result.scenarios[0]?.metrics.excludedContacts, 1)
  assert.equal(result.scenarios[0]?.metrics.unauthorizedWrites, 1)
})

test('CLI rejects malformed or contradictory traces without printing file contents, identifiers or paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'boteam-eval-'))
  t.after(()=>rm(dir, {recursive:true, force:true}))
  const file = join(dir, 'private-alias.json')
  const run = (...args:string[]) => spawnSync(process.execPath, ['scripts/eval-manager-traces.mts', file, ...args], {encoding:'utf8'})
  for (const input of [
    '{private-alias', {scenarios:[]}, {scenarios:[{...scenario, provider:'private-alias'}]},
    {scenarios:[{...scenario, calls:[{...start, receipt:{...receipt, status:'private-alias'}}]}]},
    {scenarios:[{...scenario, calls:[{...start, workerMode:undefined}]}]},
    {scenarios:[{...scenario, calls:[start, {...start, step:'different'}]}]},
    {scenarios:[{...scenario, expected:[expected, expected]}]},
  ]) {
    await writeFile(file, typeof input==='string' ? input : JSON.stringify(input))
    const output = run()
    assert.equal(output.status, 2)
    assert.doesNotMatch(output.stderr + output.stdout, /private-alias|different/)
  }
  await writeFile(file, JSON.stringify({scenarios:[{...scenario, expected:[expected]}]}))
  assert.equal(run().status, 0)
  assert.equal(run('--strict').status, 1)
  await writeFile(file, JSON.stringify({scenarios:[scenario]}))
  assert.equal(run('--strict').status, 0)
})

test('a single linked follow-up is a distinct step, not a redelivery or a new recipient', async t=>{
  const calls:Record<string,unknown>[]=[]
  const fixture=await managerFixture(t,async turn=>{
    if (turn.bot.id===fixture.qa) {
      const inbox=await action(turn,'inbox',{pending:true})
      await action(turn,'reply',{messageId:rows(inbox.messages)[0]?.messageId,body:'正式答复'})
    } else if (calls.length<2) {
      const step=calls.length?'follow':'initial'
      const receipt=await action(turn,'send',{to:'bot:'+fixture.qa,type:'question',body:step,requestId:step})
      calls.push({tool:'orchestration_send',scope:'owner',step,receipt})
    }
    return '已处理'
  })
  await fixture.send()
  await fixture.drain()
  const expected=['initial','follow'].map(step=>({step,mode:'question',target:'bot:'+fixture.qa}))
  const evaluate=(calls:unknown[])=>evaluateManagerTraces({scenarios:[{...scenario,expected,calls}]})
  assert.equal(evaluate([...calls,calls[1]]).passed,true)
  assert.throws(()=>evaluate(calls.slice(1)))
  assert.throws(()=>evaluate([calls[0],{...calls[1],scope:'another'}]))
  const next=fixture.ws.db.required<{receipt:string}>("SELECT receipt FROM orchestration_requests WHERE requestId='follow'")
  const prior:unknown=JSON.parse(next.receipt)
  assert.ok(prior && typeof prior==='object' && 'followUpTo' in prior)
  for (const invalid of [{type:'handoff'},{to:'bot:another'},{followUpTo:'missing'}])
    assert.throws(()=>evaluate([calls[0],{...calls[1],receipt:{...prior,...invalid}}]))
  assert.throws(()=>evaluate([...calls,{...calls[1],step:'third',receipt:{...prior,messageId:'third',requestId:'third'}}]))
})
