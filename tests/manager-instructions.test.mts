import assert from 'node:assert/strict'
import test from 'node:test'
import { managerInstructions, orchestrationGuide } from '../desktop/manager/instructions.mts'

test('manager role instructions are versioned and list the scoped tools once in a stable order', () => {
  for (const role of ['coordinator', 'handoff', 'question', 'worker', 'relay', 'summary', 'participant', 'answer'] as const) {
    const prompt = managerInstructions(role, ['repo_list', 'bot_list', 'repo_list'])
    assert.equal(prompt, managerInstructions(role, ['bot_list', 'repo_list']))
    assert.match(prompt, /BoTeam orchestration v1/)
    assert.ok(prompt.includes(role))
    assert.doesNotMatch(prompt, /worker_plan|delegate_to_member/)
    assert.equal(prompt.split('repo_list').length, 2)
  }
  assert.match(managerInstructions('relay', []), /只读/)
  assert.match(managerInstructions('summary', []), /验收/)
  assert.match(managerInstructions('question', []), /禁止另行派工/)
  assert.match(managerInstructions('question', ['orchestration_worker_start']), /只读助手.*for.*本问题编号/)
})

test('coordinators get actionable discovery, dispatch and wake guidance without name-based task selection', () => {
  const prompt=managerInstructions('coordinator',['bot_list','bot_work_list','orchestration_send'])
  assert.match(prompt,/项目经理/)
  assert.match(prompt,/例外|亲自|自己/)
  assert.match(prompt,/读取.*仓库|仓库.*读取/)
  assert.match(prompt,/dispatch:/)
  assert.match(prompt,/requestId/)
  assert.match(prompt,/就绪/)
  assert.match(prompt,/taskId.*spec/)
  assert.match(prompt,/dispatched.*等待/)
  assert.match(prompt,/执行失败.*worker_start.*retryOf.*changed/)
  assert.match(prompt,/artifactFrom.*写入/)
  for (const role of ['coordinator','handoff'] as const) {
    const instructions=managerInstructions(role,['orchestration_worker_start'])
    assert.match(instructions,/investigate.*定位/)
    assert.match(instructions,/独立复现.*verify/)
    assert.match(instructions,/分别.*worker_read/)
    assert.match(instructions,/答复.*满足.*不再追问/)
    assert.match(instructions,/最终答复.*编号.*单位/)
  }
  assert.match(managerInstructions('answer',['orchestration_reply']),/直属.*问题/)
  assert.match(managerInstructions('participant',[]),/直接回答/)
})

test('formal reports keep computed results with the evidence for each reviewer', () => {
  const worker=managerInstructions('worker',['orchestration_send'])
  assert.match(worker,/evidence.*编号.*原始.*计算.*结果.*单位/)
  assert.match(worker,/只.*body/)
  for (const role of ['coordinator','handoff'] as const)
    assert.match(managerInstructions(role,['orchestration_task_review']),/evidence.*body.*退回/)
})

test('handoffs preserve the public basis of a calculation through sign-off and recovery',()=>{
  for (const role of ['coordinator','handoff','summary','report'] as const) {
    const instructions=managerInstructions(role,[])
    assert.match(instructions,/可共享.*分项.*算式.*结果.*单位/)
    assert.doesNotMatch(instructions,/Q17|星砂|37 份/)
  }
})

test('the lead can distinguish separate reports from a second opinion on the same delivery',()=>{
  for (const role of ['coordinator','handoff'] as const) {
    const instructions=managerInstructions(role,['orchestration_worker_start','orchestration_run_check'])
    assert.match(instructions,/不同.*来源.*mode=verify.*evidenceSource=report/)
    assert.match(instructions,/request_review.*parentId.*reviewDispatchId/)
  }
})

test('on-demand orchestration references expose bounded pages and reject unknown names', () => {
  const index = orchestrationGuide()
  for (const page of ['coordinator-loop', 'messages', 'worker', 'acceptance', 'recovery-and-cleanup']) {
    assert.ok(index.includes(page))
    assert.match(orchestrationGuide(page), /BoTeam orchestration v1/)
    assert.notEqual(orchestrationGuide(page), index)
  }
  assert.throws(() => orchestrationGuide('__proto__'), /指南/)
})
