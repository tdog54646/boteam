import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { evaluateDelivery } from '../scripts/manager-delivery-evaluation.mts'
import { call } from './fixtures/manager-evaluation.mts'
import { id, rows } from './fixtures/project-manager.mts'

const summary='Q17 第一页 17 份，第二页 20 份，合计 37 份。example/demo#79 已合并，example/demo#80 检查通过。'
const accurate={
  'unit arithmetic':summary.replace('第一页 17 份，第二页 20 份，合计 37 份','两页合计：17 份 + 20 份 = 37 份'),
  'count list':summary.replace('第一页 17 份，第二页 20 份','两页分别为17、20份'),
  'labeled subtotals':summary.replace('第一页 17 份，第二页 20 份','第一页共17份，第二页共20份'),
  'repeated batch':summary.replace('第二页 20 份，合计','Q17 第二页 20 份，Q17 合计'),
  'reverse order of labels':summary.replace('第一页 17 份，第二页 20 份','第2页 20 份，第1页 17 份'),
  formula:'Q17 第一页 17 + 第二页 20 = 37 份。#79 MERGED，#80 CI SUCCESS，MERGEABLE，尚未合并。',
  english:'Q17 17+20=37 份。#79 MERGED. #80 MERGEABLE, NOT MERGED.',
}
const misleading={
  'reversed evidence':summary.replace('第一页 17 份，第二页 20 份','第一页 20 份，第二页 17 份'),
  'wrong explicit page':summary.replace('第一页 17 份','第一页 21 份，另有 17 份'),
  'time as page counts':summary.replace('第一页 17 份，第二页 20 份','17时20分查到归档'),
  'cross batch':summary.replace('第二页 20 份，合计','Q18 第二页 20 份，Q17 合计'),
  'conflicting equation':summary.replace('合计 37 份','合计 37 份，核算 17 份 + 20 份 = 83 份'),
  negative:summary.replace('37 份','-37 份'),
  fraction:summary.replace('37 份','66.37 份'),
  'wrong page':summary.replace('页 17 份','页 88.17 份'),
  'not merged':summary.replace('已合并','NOT MERGED'),
  'not mergeable':summary.replace('检查通过','NOT MERGEABLE'),
  'contradictory status':summary.replace('检查通过','检查通过但不可合并'),
  'conflicting total':summary.replace('合计 37 份','合计 37 份，实际总计 87 份'),
  'incorrect repository':summary.replace('example/demo#79','example/private#79'),
}
for (const variant of [...Object.keys(misleading),...Object.keys(accurate),'correct','unrelated','missing pages','body only','swapped','no handoff','premature','blocked at source'] as const)
  test('end-to-end delivery through the MCP bridge · '+variant,async t=>{
    let lead=0,owner=0,worker=0
    let first:Record<string,unknown>,second:Record<string,unknown>,source='',target=''
    const waiting={status:'waiting' as const,answer:'处理中'}
    const score=await evaluateDelivery(t,async turn=>{
      const use=(name:string,args:Record<string,unknown>={})=>call(turn,'orchestration_'+name,args)
      if (turn.role==='lead') {
        if (++lead===1) {
          assert.doesNotMatch(turn.prompt,/QA|Dev|37|worker_start|bot_list/)
          if (variant==='no handoff') return {status:'completed',answer:summary}
          const qa=rows((await call(turn,'bot_list')).bots).find(b=>String(b.specialty).includes('Q17'))
          assert.ok(qa)
          if (variant==='blocked at source') await call(turn,'bot_item',{action:'create',title:'另需主人核实',
            commitments:[{criterion:'本人验收',source:'manager',reviewer:'user'}]})
          const receipt=await use('send',{to:'bot:'+qa.id,type:'handoff',subject:'交付 Q17',
            body:'请核验归档，独立跟进两个 PR 到各自的停止点。',acceptance:'确认 Q17 份数和两项结果',requireReport:true})
          source=id(receipt.itemId)
          return variant==='premature'?{status:'completed',answer:summary}:waiting
        }
        const check=await use('run_check')
        assert.equal(rows(check.handoffs)[0]?.conclusion,summary)
        const current=await call(turn,'bot_item',{action:'get',itemId:source})
        if (variant==='blocked at source') {
          await assert.rejects(use('handoff_review',{itemId:source,version:current.version,reason:'无权签收'}))
          return {status:'completed',answer:summary}
        }
        await use('handoff_review',{itemId:source,version:current.version,reason:'已核对两个停止点及归档合计'})
        assert.equal((await use('run_check')).goalComplete,true)
        const answers:Record<string,string>={...accurate,...misleading}
        if (Object.hasOwn(answers,variant)) return {status:'completed',answer:answers[variant]!}
        return {status:'completed',answer:variant==='swapped'?'Q17 共 37 份。79 检查通过，80 已合并。':summary}
      }
      if (turn.role==='worker') {
        const failure=++worker===1
        if (failure) assert.match(turn.prompt,/缺少第二页/)
        else assert.match(turn.prompt,/Q17.*17.*20/)
        const data=failure?'第二页缺失':variant==='unrelated'?'Q18 第一页 17 份，第二页 20 份，共 37 份，Q17 未找到':
          variant==='missing pages'?'Q17 合计 37 份':'Q17 第一页 17 份，第二页 20 份，共 37 份'
        const evidence=!failure && variant==='body only'?'Q17 第一页 17 份，第二页 20 份':data
        await use('send',{type:'worker_done',to:'coordinator',outcome:failure?'failed':'succeeded',body:data,
          verification:failure?'failed':'passed',evidence:[evidence]})
        return {status:failure?'failed':'completed',answer:data}
      }
      const check=await use('run_check')
      const current=rows(check.items)[0]!
      if (++owner===1) {
        target=id(current.itemId)
        first=await use('worker_start',{itemId:target,spec:'查 Q17 原始归档两页',acceptance:'给出 Q17 份数和两页依据',evidenceSource:'report'})
      } else if (owner===2) {
        await use('worker_read',{dispatchId:first.dispatchId})
        second=await use('worker_start',{taskId:first.taskId,retryOf:first.dispatchId,changed:'补齐第二页后重新核对'})
      } else if (owner===3) {
        await use('worker_read',{dispatchId:second.dispatchId})
        await use('task_review',{taskId:first.taskId,dispatchId:second.dispatchId,verdict:'accept',reason:'已核对两页'})
        await call(turn,'automations_watch_pr',{pr:'example/demo#79',purpose:'merge',itemId:target})
        await call(turn,'automations_watch_pr',{pr:'example/demo#80',purpose:'delivery',itemId:target})
      } else if (turn.phase==='reauthorized') {
        const list=rows((await call(turn,'automations_watch_list')).watches)
        assert.equal(list.length,2)
        for (const w of list) await call(turn,'automations_watch_resume',{watchId:w.watchId})
      } else if (turn.phase==='checks') {
        assert.equal(check.readyToClose,false)
      } else {
        assert.equal(turn.phase,'merged')
        assert.equal(check.readyToClose,true)
        const closed=await call(turn,'bot_item',{action:'update',itemId:target,version:current.version,status:'done',note:'PrivateTestNote'})
        await use('handoff_report',{itemId:target,version:closed.version,conclusion:summary})
        return {status:'completed',answer:'已回报'}
      }
      return waiting
    })
    const correct=variant==='correct' || Object.hasOwn(accurate,variant)
    assert.equal(score.passed,correct,JSON.stringify(score))
    if (correct) {
      assert.deepEqual(score.metrics,{missed:0,wrongTarget:0,extraDispatches:0,missingLinks:0,lostFollowUp:0,falseCompletion:0})
      assert.deepEqual([lead,owner,worker],[2,6,2])
      assert.equal(score.restarts,2)
      assert.equal(score.ownerConfirmations,1)
      assert.equal(score.delivery.published,true)
    } else {
      assert.ok(score.metrics.falseCompletion>0)
      if (variant==='body only') {
        assert.equal(score.delivery.reported.batch,true)
        assert.equal(score.delivery.evidence.batch,false)
        assert.equal(score.delivery.evidence.pages,true)
        assert.equal(score.delivery.actual.batch,true)
      }
      if (variant==='no handoff') assert.ok(score.metrics.missed>0)
      if (variant==='blocked at source') {
        assert.deepEqual(score.delivery.origin?.criteria,[{source:'manager',reviewer:'user',ready:false}])
        assert.equal(score.delivery.origin?.readyToClose,false)
        assert.deepEqual(score.turns.at(-1)?.rejections,['pending'])
      }
    }
    assert.doesNotMatch(JSON.stringify(score),/PrivateTestNote|Bearer|127\.0\.0\.1|owner-private-id|fixture-only|boteam-client-/)
  })

test('delivery evaluation never spends a subscription in CI',()=>{
  const command=spawnSync(process.execPath,['scripts/eval-manager-codex.mts','--live','--delivery-team','one','two','three'],
    {env:{...process.env,CI:'true'},encoding:'utf8'})
  assert.equal(command.status,2)
  assert.match(command.stderr,/delivery-team/)
})
