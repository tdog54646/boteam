import assert from 'node:assert/strict'
import test from 'node:test'
import { action, id, managerFixture, worker } from './fixtures/project-manager.mts'

for (const source of ['report',undefined]) {
  test('text-only acceptance requires a real evidence citation, source '+(source ?? 'implicit'),async t=>{
    let stage=0,dispatchId='',taskId=''
    const f=await managerFixture(t,async turn=>{
      if (worker(turn)) {
        await action(turn,'send',{to:'coordinator',type:'worker_done',outcome:'succeeded',body:'导出日志核实',
          verification:'passed',evidence:['上海天气晴','export.log:27 cursor=42 next=43，下一次仍请求 cursor=42']})
        return '报告已提交'
      }
      if (!stage++) {
        const result=await action(turn,'worker_start',{mode:'investigate',spec:'定位导出故障',acceptance:'提供可核对的日志',
          ...(source && {evidenceSource:source})})
        dispatchId=id(result.dispatchId)
        taskId=id(result.taskId)
      } else {
        const report=await action(turn,'worker_read',{dispatchId})
        const accept={taskId,dispatchId,verdict:'accept',reason:'已核对日志'}
        await assert.rejects(action(turn,'task_review',accept),/quote|摘录/)
        assert.equal(report.citationRequired,true)
        const cite={criterion:1,evidenceIndex:2,quote:'export.log:27 cursor=42 next=43',reason:'下一次请求未使用返回的下一页游标'}
        for (const patch of [{evidenceIndex:1},{quote:'export.log:29'},{quote:'导出日志核实'},{criterion:2}])
          await assert.rejects(action(turn,'task_review',{...accept,checks:[{...cite,...patch}]}))
        assert.equal((await action(turn,'run_check')).complete,false)
        await action(turn,'task_review',{...accept,checks:[cite]})
        assert.equal((await action(turn,'run_check')).complete,true)
        f.ws.db.run("UPDATE orchestration_evidence SET checks=NULL WHERE dispatchId=?",dispatchId)
        assert.equal((await action(turn,'run_check')).complete,false)
      }
      return '已核对'
    })
    await f.send('为什么导出大单卡住？给我能验证的依据。')
    await f.drain()
    assert.equal(stage,2)
  })
}
