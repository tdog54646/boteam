import type { Database } from './database.mts'
import type { BotItem, ItemRow } from './bot-item-types.mts'

// PRs are portable references. A dispatch is resolved through the actual sender or recipient
// before storing the worker's task ID, so later status changes and chat names remain live.
export function pullRequest(ref: string) {
  const match = /^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?|([\w.-]+)\/([\w.-]+)#([1-9]\d*))$/i.exec(ref)
  if (!match) return null
  const [owner,repo,number] = match[1] ? match.slice(1,4) : match.slice(4)
  if (!owner || !repo || !number || [owner,repo].some(name => name==='.' || name==='..')) return null
  return {kind:'pr' as const,ref:owner.toLowerCase()+'/'+repo.toLowerCase()+'#'+number}
}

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
export function checkItemDelivery(db:Database,itemId:string) {
  if (!has(db,'orchestration_run_items')) return
  if (db.get(`SELECT 1 FROM orchestration_pr_watches w WHERE w.itemId=?
      AND w.rowid=(SELECT max(x.rowid) FROM orchestration_pr_watches x WHERE x.itemId=w.itemId AND x.pr=w.pr)
      AND coalesce(w.event,'waiting') NOT IN ('ci_passed','merged')`,itemId))
    throw new Error('PR 尚未确认通过，请先核对结果。')
  const pending=db.get(`SELECT 1 FROM orchestration_tasks t
    LEFT JOIN orchestration_dispatches d ON d.id=(SELECT x.id FROM orchestration_dispatches x
      WHERE x.taskId=t.id ORDER BY x.rowid DESC LIMIT 1)
    LEFT JOIN worker_jobs j ON j.id=d.id
    LEFT JOIN orchestration_criteria c ON c.taskId=t.id
    LEFT JOIN orchestration_reviews v ON v.dispatchId=d.id
    WHERE (t.runId IN (SELECT runId FROM orchestration_run_items WHERE itemId=?) OR t.id IN (
      SELECT a.taskId FROM orchestration_dispatches a JOIN bot_item_links l ON l.ref=a.id
        WHERE l.kind='dispatch' AND l.itemId=?))
      AND (coalesce(j.state,t.state)<>'succeeded' OR d.control IN ('stopped','stopping','abandoned')
        OR c.taskId IS NOT NULL AND (v.verdict IS NOT 'accept' OR v.version IS NOT j.artifact)) LIMIT 1`,itemId,itemId)
  if (pending) throw new Error('关联工作尚未全部通过，请先核对交付、阻塞和验收状态。')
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

export function linkItemRefs(db: Database, item: Pick<ItemRow, 'id' | 'botId' | 'chatId'>, refs: unknown) {
  if (!Array.isArray(refs) || !refs.length || refs.length>50) throw new Error('请提供 1 至 50 条要关联的派工编号或 Pull Request。')
  const additions = []
  for (const ref of refs) {
    if (typeof ref!=='string' || ref.length>500) throw new Error('无效的事项链接。')
    const pr = pullRequest(ref)
    let matches
    if (pr) {
      matches = [pr]
    } else {
      const id = /^dispatch:([\w-]+)$/.exec(ref)?.[1]
      if (id && has(db,'orchestration_run_items') && db.get(`SELECT 1 FROM orchestration_dispatches d
        JOIN orchestration_tasks t ON t.id=d.taskId JOIN orchestration_runs r ON r.id=t.runId
        JOIN worker_jobs j ON j.id=d.id JOIN worker_batches b ON b.id=j.batchId
        WHERE d.id=? AND r.chatId=? AND r.actorId=? AND r.binding=b.binding
          AND b.chatId=r.chatId AND b.actorId=r.actorId AND j.depth=1`,id,item.chatId,item.botId)) {
        const bound=dispatchItem(db,id)
        if (bound && bound!==item.id) throw new Error('该 Worker 已属于其他事项。')
        if (db.run("INSERT OR IGNORE INTO bot_item_links(itemId,kind,ref) VALUES(?,'dispatch',?)",item.id,id).changes)
          additions.push({kind:'dispatch' as const,ref:id})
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

export function attachItemLinks(db: Database, items: Map<string, BotItem>, filters: string, args: string[]) {
  if (!items.size) return
  const taskJoin = has(db,'tasks')
  const managed=taskJoin && has(db,'orchestration_run_items')
  const columns=managed ? 'coalesce(t.status,j.state) AS status,coalesce(t.chatId,r.chatId) AS chatId,coalesce(c.name,w.title) AS name' :
    taskJoin ? 't.status,t.chatId,c.name' : 'NULL AS status,NULL AS chatId,NULL AS name'
  const rows = db.all<{ itemId: string, kind: string, ref: string, status: string | null, chatId: string | null, name: string | null }>(`SELECT l.itemId,l.kind,l.ref,${columns}
    FROM bot_item_links l JOIN bot_items i ON i.id=l.itemId
    ${taskJoin ? "LEFT JOIN tasks t ON l.kind='dispatch' AND t.id=l.ref LEFT JOIN chats c ON c.id=t.chatId" : ''}
    ${managed ? `LEFT JOIN orchestration_dispatches d ON l.kind='dispatch' AND d.id=l.ref
      LEFT JOIN orchestration_tasks w ON w.id=d.taskId
      LEFT JOIN orchestration_runs r ON r.id=w.runId AND r.actorId=i.botId AND r.chatId=i.chatId
      LEFT JOIN worker_jobs j ON j.id=d.id AND r.id IS NOT NULL` : ''}
    ${filters} ORDER BY l.rowid`,...args)
  for (const {itemId,kind,ref,status,chatId,name} of rows) {
    const item = items.get(itemId)
    if (!item) continue
    if (kind==='pr') {
      const pr = pullRequest(ref)
      if (pr) item.links.push({...pr,title:ref,url:'https://github.com/'+pr.ref.replace('#','/pull/')})
    } else if (kind==='dispatch' && chatId) {
      item.links.push({kind,ref,title:name,chatId,state:status})
    }
  }
}
