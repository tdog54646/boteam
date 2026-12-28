import assert from 'node:assert/strict'
import { isRecord } from '../../shared/guards.mts'
import type { ModelTurn } from '../../scripts/manager-evaluation.mts'

export async function call(turn:ModelTurn,name:string,args:Record<string,unknown>={}) {
  const reply=await fetch(turn.url,{
    method:'POST',headers:{Authorization:turn.authorization,'Content-Type':'application/json'},
    body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}}),
  })
  const json:unknown=await reply.json()
  assert.ok(isRecord(json) && isRecord(json.result) && !json.result.isError && Array.isArray(json.result.content))
  const row:unknown=JSON.parse(json.result.content[0].text)
  assert.ok(isRecord(row))
  return row
}
