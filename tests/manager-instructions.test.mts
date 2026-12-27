import assert from 'node:assert/strict'
import test from 'node:test'
import { managerInstructions, orchestrationGuide } from '../desktop/manager/instructions.mts'

test('manager role instructions are versioned and list the scoped tools once in a stable order', () => {
  for (const role of ['coordinator', 'handoff', 'question', 'worker', 'relay', 'summary'] as const) {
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

test('on-demand orchestration references expose bounded pages and reject unknown names', () => {
  const index = orchestrationGuide()
  for (const page of ['coordinator-loop', 'messages', 'worker', 'acceptance', 'recovery-and-cleanup']) {
    assert.ok(index.includes(page))
    assert.match(orchestrationGuide(page), /BoTeam orchestration v1/)
    assert.notEqual(orchestrationGuide(page), index)
  }
  assert.throws(() => orchestrationGuide('__proto__'), /指南/)
})
