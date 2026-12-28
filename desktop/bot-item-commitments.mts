import { z } from 'zod'
import { storedJson } from '../shared/guards.mts'
import { pullRequest } from '../shared/pull-request-ref.mts'
import type { ItemCommitment } from '../shared/contracts/bot-items.mts'
import type { Database } from './database.mts'

const fields={criterion:z.string().trim().min(1).max(400).refine(v=>!v.includes('\0')),reviewer:z.enum(['manager','user'])}
const target=z.string().trim().min(1).max(500).transform((value,ctx)=>{
  const ref=pullRequest(value)?.ref
  if (ref) return ref
  ctx.addIssue({code:'custom',message:'请提供包含仓库的 PR 编号。'})
  return z.NEVER
})
export const commitmentsSchema=z.array(z.union([
  z.strictObject({...fields,source:z.literal('github'),pr:target,stopAt:z.enum(['delivery','merge'])}),
  z.strictObject({...fields,source:z.enum(['manager','report','artifact','independent'])}),
])).min(1).max(16).refine(entries=>{
  const keys=entries.map(c=>c.criterion.normalize('NFKC').toLowerCase())
  return new Set(keys).size===keys.length
})

export function commitments(db:Database,itemId:string):ItemCommitment[] {
  const row=db.get<{criteria:string}>('SELECT criteria FROM bot_item_commitments WHERE itemId=?',itemId)
  return row ? readCommitments(row.criteria) : []
}

export function readCommitments(criteria:string) {
  const result=commitmentsSchema.safeParse(storedJson(criteria))
  if (!result.success) throw new Error('事项验收条件损坏，请恢复原记录。')
  return result.data
}

export function addCommitments(db:Database,itemId:string,value:unknown) {
  const current=commitments(db,itemId)
  const parsed=commitmentsSchema.safeParse(Array.isArray(value) && value.length ? [...current,...value] : null)
  if (!parsed.success) throw new Error('请核对验收条件、证据、停止点与验收人，不能重复或覆盖已有条件。')
  db.run(`INSERT INTO bot_item_commitments(itemId,criteria) VALUES(?,?)
    ON CONFLICT(itemId) DO UPDATE SET criteria=excluded.criteria`,itemId,JSON.stringify(parsed.data))
  return parsed.data.slice(current.length)
}

export function needsPurpose(db:Database,itemId:string,pr:string) {
  return !!db.get(`SELECT 1 FROM bot_items i LEFT JOIN bot_item_pr_purposes p ON i.id=p.itemId AND p.ref=?
    LEFT JOIN bot_item_unconfirmed_prs u ON u.itemId=i.id AND u.ref=?
    WHERE i.id=? AND (u.ref IS NOT NULL OR p.ref IS NULL AND i.doneMeans<>'')`,pr,pr,itemId)
}
