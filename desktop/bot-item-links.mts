import type { Database } from './database.mts'
import type { BotItem, ItemRow } from './bot-item-types.mts'

// PRs are portable references. A dispatch is resolved through the actual sender or recipient
// before storing the worker's task ID, so later status changes and chat names remain live.
function pullRequest(ref: string) {
  const match = /^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?|([\w.-]+)\/([\w.-]+)#([1-9]\d*))$/i.exec(ref)
  if (!match) return null
  const [owner,repo,number] = match[1] ? match.slice(1,4) : match.slice(4)
  if (!owner || !repo || !number || [owner,repo].some(name => name==='.' || name==='..')) return null
  return {kind:'pr' as const,ref:owner.toLowerCase()+'/'+repo.toLowerCase()+'#'+number}
}

function has(db: Database, name: string) {
  return db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",name) != null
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
  const rows = db.all<{ itemId: string, kind: string, ref: string, status: string | null, chatId: string | null, name: string | null }>(`SELECT l.itemId,l.kind,l.ref,${taskJoin ? 't.status,t.chatId,c.name' : 'NULL AS status,NULL AS chatId,NULL AS name'}
    FROM bot_item_links l JOIN bot_items i ON i.id=l.itemId
    ${taskJoin ? "LEFT JOIN tasks t ON l.kind='dispatch' AND t.id=l.ref LEFT JOIN chats c ON c.id=t.chatId" : ''}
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
