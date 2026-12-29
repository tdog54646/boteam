import assert from 'node:assert/strict'
import { item } from './manager-github.mts'
import { action, id, rows, type Turn } from './project-manager.mts'

export async function assigned(turn:Turn) {
  const items=rows((await action(turn,'run_check')).items)
  assert.equal(items.length,1)
  return id(items[0]!.itemId)
}

export async function reportDelivery(turn:Turn,conclusion:string) {
  const itemId=await assigned(turn)
  const current=await item(turn,{action:'get',itemId})
  const signed=await item(turn,{action:'update',itemId,version:current.version,status:'done',note:conclusion})
  await action(turn,'handoff_report',{itemId,version:signed.version,conclusion})
}

export async function signDelivery(turn:Turn,forward=false) {
  const check=await action(turn,'run_check')
  const [receipt]=rows(check.handoffs)
  const [origin]=rows(check.items)
  assert.ok(origin && receipt)
  assert.equal(check.readyToClose,true)
  const {itemId,version}=origin
  const signed=await action(turn,'handoff_review',{itemId,version,reason:'已核对接管回报及约定条件'})
  if (forward) await action(turn,'handoff_report',{itemId,version:signed.version,conclusion:'两端交付已核实'})
  return id(receipt.conclusion)
}
