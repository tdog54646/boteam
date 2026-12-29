import { reviewParallel } from './manager/criteria.mts'
import type { Task } from './manager/store.mts'
import type { Database } from './database.mts'
import type { BotItem, ItemRow } from './bot-item-types.mts'

import { needsPurpose, readCommitments } from './bot-item-commitments.mts'
import { pullRequest } from '../shared/pull-request-ref.mts'
import { deliveryTasks, deliveryVerdict, itemDelivery, recordSignOff, taskOutcome } from './manager/delivery.mts'

export { pullRequest }

function has(db: Database, name: string) {
  return db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name) != null
}

// The root job, retries and follow-ups form one lineage. UNION is deliberate:
// a cycle in restored data must not hang an item lookup.
export function dispatchItem(db:Database, dispatchId:string) {
  const links=db.all<{itemId:string}>(`WITH RECURSIVE family(id) AS (
    SELECT id FROM orchestration_dispatches WHERE id=?
    UNION SELECT d.priorId FROM orchestration_dispatches d JOIN family f ON f.id=d.id WHERE d.priorId IS NOT NULL
    UNION SELECT d.id FROM orchestration_dispatches d JOIN family f ON f.id=d.priorId)
    SELECT DISTINCT itemId FROM (
      SELECT l.itemId FROM family f JOIN bot_item_links l ON l.kind='dispatch' AND l.ref=f.id
      UNION SELECT b.itemId FROM family f JOIN orchestration_dispatches d ON d.id=f.id
        JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_run_items b ON b.runId=t.runId
    ) LIMIT 2`,dispatchId)
  if (links.length>1) throw new Error('同一工作已经关联其他事项。')
  return links[0]?.itemId
}

// An owner may close an item manually. An agent cannot certify pending work,
// a failed verification or an unreviewed result as a finished commitment.
export function recordItemSignOff(db:Database,itemId:string) {
  if (has(db,'orchestration_handoffs')) recordSignOff(db,itemId)
}

export function checkItemDelivery(db:Database,itemId:string,status:'done'|'canceled',confirm?:()=>void) {
  if (!has(db,'orchestration_run_items')) return
  const record=itemDelivery(db,itemId)
  if (status==='canceled') {
    if (record.active) throw new Error('仍有在途执行或 PR 等待，请先停止并核对结果。')
    return
  }
  if (record.pullRequests.some(pr=>!pr.passed)) throw new Error('PR 尚未确认通过，请先核对结果。')
  if (record.blockers.includes('missing_contract')) throw new Error('请先用 commitments 登记验收条件、证据来源与验收人。')
  if (!record.readyToClose) throw new Error('关联工作尚未全部通过，请先核对交付、阻塞和验收状态。')
  if (record.handoff.count || record.pullRequests.length || deliveryTasks(db,itemId).length) {
    if (!confirm) throw new Error('请由当前负责人复核交付后再关闭事项。')
    confirm()
  }
}

function workers(db: Database) {
  const families = []
  if (has(db,'bot_delegation_children')) families.push(
    'SELECT c.childTaskId AS worker,d.id AS delegation,d.parentTaskId AS principal FROM bot_delegation_children c JOIN bot_delegations d ON d.id=c.delegationId')
  if (has(db,'group_review_children')) families.push(
    'SELECT c.taskId AS worker,d.id AS delegation,d.parentTaskId AS principal FROM group_review_children c JOIN group_reviews d ON d.id=c.delegationId')
  return families.join(' UNION ALL ')
}

export function recordItemWorker(db: Database, item: Pick<ItemRow, 'id' | 'botId' | 'chatId' | 'taskId'>) {
  if (!item.taskId) return
  const source = workers(db)
  if (source && db.get('SELECT 1 FROM ('+source+') r JOIN tasks t ON t.id=r.worker WHERE t.id=? AND t.botId=? AND t.chatId=?',item.taskId,item.botId,item.chatId))
    db.run("INSERT OR IGNORE INTO bot_item_links(itemId,kind,ref) VALUES(?,'dispatch',?)",item.id,item.taskId)
}

export function linkItemRefs(db: Database, item: Pick<ItemRow, 'id' | 'botId' | 'chatId'>, refs: unknown, purpose?:'delivery'|'reference'|'merge') {
  if (purpose!==undefined && !['delivery','reference','merge'].includes(purpose)) throw new Error('未知的 PR 用途。')
  if (!Array.isArray(refs) || !refs.length || refs.length>50) throw new Error('请提供 1 至 50 条要关联的派工编号或 Pull Request。')
  const additions = []
  for (const ref of refs) {
    if (typeof ref!=='string' || ref.length>500) throw new Error('无效的事项链接。')
    const pr = pullRequest(ref)
    let matches
    if (pr) {
      const current=db.get<{purpose:string;pending:number}>(`SELECT coalesce(p.purpose,'delivery') AS purpose,
          u.ref IS NOT NULL AS pending FROM bot_item_links l
        LEFT JOIN bot_item_pr_purposes p ON p.itemId=l.itemId AND p.ref=l.ref
        LEFT JOIN bot_item_unconfirmed_prs u ON u.itemId=l.itemId AND u.ref=l.ref
        WHERE l.itemId=? AND l.kind='pr' AND l.ref=?`,item.id,pr.ref)
      if (current && purpose==='reference' && current.purpose!=='reference' && !(current.pending && current.purpose==='delivery'))
        throw new Error('不能将已关联的交付 PR 降级为参考资料。')
      const unconfirmed=needsPurpose(db,item.id,pr.ref)
      const target=purpose==='merge' || current?.purpose==='merge' ? 'merge' : purpose ?? current?.purpose ?? 'delivery'
      if (!current) db.run("INSERT INTO bot_item_links(itemId,kind,ref) VALUES(?,'pr',?)",item.id,pr.ref)
      if (target!==current?.purpose || unconfirmed && purpose) {
        db.run(`INSERT INTO bot_item_pr_purposes(itemId,ref,purpose) VALUES(?,?,?)
          ON CONFLICT(itemId,ref) DO UPDATE SET purpose=excluded.purpose`,item.id,pr.ref,target)
        if (purpose) db.run('DELETE FROM bot_item_unconfirmed_prs WHERE itemId=? AND ref=?',item.id,pr.ref)
        else if (unconfirmed) db.run('INSERT OR IGNORE INTO bot_item_unconfirmed_prs VALUES(?,?)',item.id,pr.ref)
        additions.push(pr)
      }
      continue
    } else {
      const id = /^dispatch:([\w-]+)$/.exec(ref)?.[1]
      if (id && has(db,'orchestration_run_items') && db.get(`SELECT 1 FROM orchestration_dispatches d
        JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_runs r ON r.id=t.runId
        JOIN worker_jobs j ON j.id=d.id JOIN worker_batches b ON b.id=j.batchId
        WHERE d.id=? AND r.chatId=? AND r.actorId=? AND r.binding=b.binding
          AND b.chatId=r.chatId AND b.actorId=r.actorId AND j.depth=1`,id,item.chatId,item.botId)) {
        const bound=dispatchItem(db,id)
        if (bound && bound!==item.id) throw new Error('该 Worker 已属于其他事项。')
        const {runId}=db.required<{runId:string}>('SELECT t.runId FROM orchestration_tasks t JOIN orchestration_dispatches d ON d.taskId=t.id WHERE d.id=?',id)
        // An explicit Task or a later item link adopts the whole Run. Check
        // every sibling before recording any of them, including old chains.
        const siblings=db.all<{id:string}>(`SELECT d.id FROM orchestration_dispatches d
          JOIN orchestration_tasks t ON t.id=d.taskId WHERE t.runId=? ORDER BY d.rowid`,runId)
        for (const sibling of siblings) {
          const owner=dispatchItem(db,sibling.id)
          if (owner && owner!==item.id) throw new Error('同一计划已关联其他事项。')
        }
        db.run('INSERT OR IGNORE INTO orchestration_run_items(runId,itemId) VALUES(?,?)',runId,item.id)
        const added=[]
        for (const sibling of siblings) {
          if (db.run("INSERT OR IGNORE INTO bot_item_links(itemId,kind,ref) VALUES(?,'dispatch',?)",item.id,sibling.id).changes) {
            additions.push({kind:'dispatch' as const,ref:sibling.id})
            added.push(sibling.id)
          }
        }
        reviewParallel(db,item.id,added)
        continue
      }
      const source = id && workers(db)
      if (!source || !id) throw new Error('请使用 dispatch:编号 或 GitHub Pull Request 链接。')
      matches = db.all<{ kind: 'dispatch', ref: string }>(`SELECT 'dispatch' AS kind,t.id AS ref FROM (${source}) r JOIN tasks t ON t.id=r.worker
        JOIN tasks p ON p.id=r.principal WHERE (r.delegation=? OR r.worker=?) AND
        ((p.botId=? AND p.chatId=?) OR (t.botId=? AND t.chatId=?))`,
        id,id,item.botId,item.chatId,item.botId,item.chatId)
      if (!matches.length) throw new Error('找不到属于该事项聊天的派工。')
    }
    for (const entry of matches) {
      if (db.run('INSERT OR IGNORE INTO bot_item_links(itemId,kind,ref) VALUES(?,?,?)',item.id,entry.kind,entry.ref).changes)
        additions.push(entry)
    }
  }
  return additions
}

export function attachItemLinks(db: Database, items: Map<string, BotItem>, filters: string, args: string[],detail=false) {
  if (!items.size) return
  const taskJoin = has(db,'tasks')
  const managed=taskJoin && has(db,'orchestration_run_items')
  const columns=managed ? 'coalesce(t.status,j.state) AS status,coalesce(t.chatId,r.chatId) AS chatId,coalesce(c.name,w.title) AS name' :
    taskJoin ? 't.status,t.chatId,c.name' : 'NULL AS status,NULL AS chatId,NULL AS name'
  const rows = db.all<{ itemId: string, kind: string, ref: string, purpose:string|null, status: string | null, chatId: string | null, name: string | null }>(`SELECT l.itemId,l.kind,l.ref,CASE WHEN u.ref IS NOT NULL THEN 'unconfirmed' ELSE p.purpose END AS purpose,${columns}
    FROM bot_item_links l JOIN bot_items i ON i.id=l.itemId
    LEFT JOIN bot_item_pr_purposes p ON l.kind='pr' AND p.itemId=l.itemId AND p.ref=l.ref
    LEFT JOIN bot_item_unconfirmed_prs u ON u.itemId=p.itemId AND u.ref=p.ref
    ${taskJoin ? "LEFT JOIN tasks t ON l.kind='dispatch' AND t.id=l.ref LEFT JOIN chats c ON c.id=t.chatId" : ''}
    ${managed ? `LEFT JOIN orchestration_dispatches d ON l.kind='dispatch' AND d.id=l.ref
      LEFT JOIN orchestration_tasks w ON w.id=d.taskId
      LEFT JOIN orchestration_runs r ON r.id=w.runId AND r.actorId=i.botId AND r.chatId=i.chatId
      LEFT JOIN worker_jobs j ON j.id=d.id AND r.id IS NOT NULL` : ''}
    ${filters} ORDER BY l.rowid`,...args)
  for (const row of db.all<{itemId:string;criteria:string}>(`SELECT c.itemId,c.criteria
    FROM bot_item_commitments c JOIN bot_items i ON i.id=c.itemId ${filters}`,...args)) {
    const item=items.get(row.itemId)
    if (item) item.commitments=readCommitments(row.criteria)
  }
  if (managed) {
    // Keep ordinary items cheap. Follow the same read model on the card,
    // in the detail view, on the board and in a patrol.
    const tracked=new Set(detail?items.keys():db.all<{id:string}>(`SELECT itemId AS id FROM orchestration_run_items
      UNION SELECT itemId FROM orchestration_item_projects
      UNION SELECT itemId FROM orchestration_verdicts UNION SELECT sourceItem FROM orchestration_handoffs
      UNION SELECT recipientItem FROM orchestration_handoffs WHERE recipientItem IS NOT NULL`).map(r=>r.id))
    for (const row of rows) if (row.kind==='pr') tracked.add(row.itemId)
    for (const item of items.values()) if (item.commitments || tracked.has(item.id))
      item.delivery=deliveryVerdict(db,itemDelivery(db,item.id))
  }
  for (const {itemId,kind,ref,purpose,status,chatId,name} of rows) {
    const item = items.get(itemId)
    if (!item) continue
    if (kind==='pr') {
      const pr = pullRequest(ref)
      if (pr) item.links.push({...pr,purpose:purpose==='reference'||purpose==='merge'||purpose==='unconfirmed'?purpose:'delivery',title:ref,url:'https://github.com/'+pr.ref.replace('#','/pull/')})
    } else if (kind==='dispatch' && chatId) {
      const task=managed && status==='succeeded' ? db.get<Task>(`SELECT t.* FROM orchestration_tasks t
        JOIN orchestration_dispatches d ON d.taskId=t.id WHERE d.id=? AND d.rowid=(
          SELECT max(rowid) FROM orchestration_dispatches WHERE taskId=t.id)`,ref) : undefined
      item.links.push({kind,ref,title:name,chatId,state:task?taskOutcome(db,task):status})
    }
  }
}
