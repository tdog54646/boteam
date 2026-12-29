import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {validSelectionReason, type DispatchMode} from '../shared/bot-dispatch-intent.mts'
import {workAddress} from '../shared/work-references.mts'
import {storedJson} from '../shared/guards.mts'
import {readBotConfig, readGroupMode} from './bot-config.mts'
import {isReadOnlyItemRun} from './bot-item-tool.mts'
import type {ComposerSettings} from './composer.mts'
import type {Database} from './database.mts'
import {redact} from './native.mts'
import type {DispatchSettings, QueuedTurn, TurnSettings} from './workspace-types.mts'
import type {AgentAdapters} from './adapters/types.mts'
import type {ActorDirectory, WorkspaceResources} from './workspace-resources.mts'
import {initWorkerTables} from './workers/store.mts'
import {maxHandoffs, withdrawn} from './manager/transfer.mts'
import {initManagerTables} from './manager/store.mts'
import {maxParallel, maxSteps} from './workers/plan.mts'
import {readAgentSettings} from './agent-settings.mts'

// Only a local user submission can create a root. Never infer lineage or
// permissions from an agent's text, a restored transcript or an MCP argument.
export const workReference=z.string().regex(workAddress)
const workSelection={workRef:workReference.optional(),prHints:z.array(workReference).optional()}
const workerPolicy = z.object({
  explicit:z.boolean(), disabled:z.boolean(), write:z.boolean(), fresh:z.boolean(), followUp:z.boolean(),
  reviewLast:z.boolean().optional(), provider:z.string().optional(), reviewerId:z.string().optional(),
  ...workSelection,reuseOnly:z.boolean().optional(),
  concurrency:z.number().int().min(1).max(maxParallel).optional(),readOnly:z.boolean().optional(),
})
// Remember what to check even when the user declines Worker execution.
// No worker policy, account preferences or dispatch rights are copied.
export function inspectionHints(worker?:z.infer<typeof workerPolicy>) {
  return {workRef:worker?.workRef,prHints:worker?.prHints}
}
const policySchema = z.object({
  manager:z.object({version:z.literal(1),deadline:z.number().int().positive(),...workSelection}).optional(),
  itemScope:z.uuid().optional(),reportOnly:z.boolean().optional(),worker:workerPolicy.optional(), reviewers:z.array(z.string()).optional(),
  initiator:z.string(), group:z.boolean(), blocked:z.boolean(), excluded:z.array(z.string()), readOnly:z.boolean(),
  proactive:z.boolean(), relay:z.boolean(), explicit:z.boolean(),
})
type Limits = Pick<z.infer<typeof policySchema>, 'blocked'|'excluded'|'readOnly'|'worker'|'reviewers'> & {managerRouting?:boolean;itemScope?:string;reportOnly?:boolean}
type Contact = DispatchMode | 'relay'
interface Link {
  rootId: string
  parentTaskId: string | null
  actorId: string
  kind: Contact | 'initial' | 'return' | 'worker'
  hops: number
  messageId: string
  chatId: string
  ownerId: string | null
  stopped: number
  policy: string
  used: number
  handoffs: number
}
export const maxRelayMembers = 3
export const maxHops = 3
export { maxHandoffs }
const maxActions = maxSteps

export function initCollaboration(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS collaboration_roots(
    id TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    chatId TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, ownerId TEXT, policy TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0, handoffs INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS collaboration_turns(
    taskId TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    rootId TEXT NOT NULL REFERENCES collaboration_roots(id) ON DELETE CASCADE,
    parentTaskId TEXT REFERENCES tasks(id) ON DELETE CASCADE, actorId TEXT NOT NULL, kind TEXT NOT NULL,
    hops INTEGER NOT NULL DEFAULT 0, relayed INTEGER NOT NULL DEFAULT 0, mentionOffsets TEXT,
    reason TEXT NOT NULL DEFAULT ''
  );

  CREATE INDEX IF NOT EXISTS collaboration_parent ON collaboration_turns(parentTaskId);
  CREATE INDEX IF NOT EXISTS collaboration_by_root ON collaboration_turns(rootId);
  CREATE INDEX IF NOT EXISTS collaboration_message ON collaboration_roots(messageId);`)
  // A second verified consultation can revisit a member. All other
  // first contacts retain their uniqueness, including legacy roots.
  const index=db.get<{sql:string}>("SELECT sql FROM sqlite_master WHERE type='index' AND name='collaboration_contact'")
  if (!index?.sql.includes("'question'")) db.transaction(()=>db.db.exec(`
    DROP INDEX IF EXISTS collaboration_contact;
    CREATE UNIQUE INDEX collaboration_contact ON collaboration_turns(rootId,actorId) WHERE kind NOT IN ('return','question');`))
  initWorkerTables(db)
  initManagerTables(db)
}

export function hasDispatch(db: Database, taskId: string, group: boolean) {
  return !!db.get(group ? 'SELECT 1 FROM group_reviews WHERE parentTaskId=? AND stopped=0'
    : 'SELECT 1 FROM bot_delegations WHERE parentTaskId=? AND stopped=0',taskId)
}

export function botPolicy(db: Database, id: string) {
  const row = db.get<{config:string}>('SELECT config FROM bot_profiles WHERE botId=?',id)
  return row && readBotConfig(row.config)
}

function groupPolicy(db: Database, chatId: string) {
  const row = db.get<{replyMode:string}>('SELECT replyMode FROM bot_groups WHERE chatId=?',chatId)
  return row && readGroupMode(row.replyMode)
}

export function startCollaboration(db: Database, turns: QueuedTurn[], limits: Limits | undefined, reference: boolean, hasPeers: boolean,
    managerCapable=false) {
  const first = turns.find(turn=>!turn.guest && !turn.channelInvitation)
  if (!first || !limits || first.requiresPlugin) return
  const {chatId,messageId,bot,dispatchIntent} = first
  if (db.get('SELECT 1 FROM schedule_runs WHERE messageId=?',messageId)) return
  const group = first.groupCutoff != null
  const settings = group ? groupPolicy(db,chatId) : undefined
  const proactive = group ? !!settings?.proactiveDelegation :
    !bot.ordinary && (managerCapable || !reference) && !!botPolicy(db,bot.id)?.proactiveDelegation
  const workers = !limits.reportOnly && !limits.worker?.disabled && !limits.blocked && (proactive || bot.ordinary && limits.worker?.explicit)
  const manager = limits.managerRouting && proactive && !bot.ordinary && !dispatchIntent ?
    {version:1,deadline:Date.now()+2*60*60*1000,...(!workers && inspectionHints(limits.worker))} : undefined
  const relay = !limits.reportOnly && !!settings?.autoRelay
  const worker = workers && limits.worker ? {...limits.worker,
    concurrency:Math.min(limits.worker.concurrency ?? maxParallel,(settings ?? botPolicy(db,bot.id))?.workerConcurrency ?? maxParallel)} : undefined
  if (!workers && !proactive && !relay && !limits.blocked && !limits.readOnly && !limits.excluded.length) return
  const policy = {...limits,worker,manager,initiator:bot.id,group,proactive,relay,explicit:!!dispatchIntent && !dispatchIntent.chooseTargets}
  const id = randomUUID()
  db.run('INSERT INTO collaboration_roots(id,messageId,chatId,ownerId,policy) VALUES(?,?,?,?,?)',
    id,messageId,chatId,!hasPeers && turns.length===1 ? bot.id : null,JSON.stringify(policy))
  for (const turn of turns) db.run(
    "INSERT INTO collaboration_turns(taskId,rootId,actorId,kind) VALUES(?,?,?,'initial')",turn.id,id,turn.bot.id)
}

export function collaboration(db: Database, id: string) {
  if (!id) return
  const row = db.get<Link>(`SELECT t.rootId,t.actorId,t.parentTaskId,t.kind,t.hops,r.messageId,r.chatId,r.ownerId,
    r.stopped,r.policy,r.used,r.handoffs FROM collaboration_turns t JOIN collaboration_roots r ON r.id=t.rootId
    WHERE t.taskId=?`,id)
  if (!row) return
  const parsed = policySchema.safeParse(storedJson(row.policy))
  if (!parsed.success || row.stopped) throw new Error('本次协作已停止或设置无效。')
  const policy = parsed.data
  const blocked = policy.blocked || row.used>=maxActions || (policy.manager?.deadline ?? Infinity)<=Date.now()
  const settings = policy.group ? groupPolicy(db,row.chatId) : undefined
  const proactive = policy.proactive && (policy.group ? !!settings?.proactiveDelegation :
    !!botPolicy(db,row.actorId)?.proactiveDelegation &&
      (!policy.manager && row.kind!=='handoff' || !!botPolicy(db,policy.initiator)?.proactiveDelegation))
  // The original manager may make a new public invitation only from
  // its verified sign-off, never from a partial or intermediate return.
  const signed=policy.relay && row.kind==='return' && row.actorId!==row.ownerId && !!db.get(`
    SELECT 1 FROM orchestration_handoff_results x JOIN tasks t ON t.id=x.taskId
    JOIN orchestration_messages m ON m.sourceId=? AND m.rootId=? AND m.sender=? AND m.type='handoff'
    JOIN orchestration_handoffs h ON h.messageId=m.id AND h.accepted=1
    JOIN bot_items i ON i.id=h.sourceItem AND i.status='done' AND i.botId=m.sender
    WHERE x.taskId=? AND t.status='done' AND t.verifiedKey<>''
      AND NOT EXISTS(SELECT 1 FROM orchestration_handoffs p WHERE p.recipientItem=h.sourceItem)`,
    row.parentTaskId,row.rootId,row.actorId,id)
  const relaySpeaker = policy.relay && (['initial','relay','handoff'].includes(row.kind) ||
    row.kind==='return' && (row.ownerId===row.actorId || signed))
  const relay = relaySpeaker && !blocked && !!settings?.autoRelay && row.hops<maxHops
  const visited = new Set([...policy.excluded,...db.all<{actorId:string}>(
    `SELECT actorId FROM collaboration_turns WHERE rootId=? AND kind<>'return'
    UNION SELECT reviewerId AS actorId FROM worker_jobs WHERE rootId=? AND reviewerId IS NOT NULL`,row.rootId,row.rootId).map(v=>v.actorId)])
  const peer=!!policy.manager && policy.group && proactive && !blocked &&
    (row.kind==='initial' && !row.ownerId || row.kind==='relay' && relay)
  const accepting = row.kind==='handoff' && row.ownerId!==row.actorId
  return {...row,policy,proactive,peer,relaySpeaker,relay,blocked,visited,remaining:maxActions-row.used,
    canHandoff:row.handoffs+Number(accepting)<maxHandoffs && (row.ownerId===row.actorId || accepting || peer && row.kind==='initial')}
}

// A long PR observation extends permission to read that PR only. A
// previously reserved model turn still needs a live execution window.
export function verifyExecutionWindow(chain:ReturnType<typeof collaboration>) {
  if (chain?.kind!=='initial' && chain?.policy.manager && chain.policy.manager.deadline<=Date.now())
    throw new Error('自动跟进的执行授权已过期，请主人确认后继续。')
}

// Recheck at the head of the lane, including after recovery. Never let
// restored settings turn a read-only consultation into an editable task.
export function verifyContact(db: Database, task: QueuedTurn, modes: readonly string[],
  current: (id: string) => string, composer: Pick<ComposerSettings,'read'>) {
  const chain = collaboration(db,task.id)
  verifyExecutionWindow(chain)
  if (chain?.policy.manager && withdrawn(db,task.id,chain.policy.itemScope)) throw new Error('原交付已关闭或取消。')
  if (!chain || chain.kind==='initial' && !chain.policy.readOnly && !chain.policy.reviewers?.includes(chain.actorId)) return
  const {bot,chatId,permission,account,planMode} = task
  if (bot.id!==chain.actorId || !bot.ordinary && current(bot.id)!==account.id ||
      task.groupCutoff!=null && !task.guest && (chatId!==chain.chatId || !db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',chatId,bot.id)))
    throw new Error('协作成员、群组或绑定账号已变更。')
  if (chain.kind==='relay' && (task.groupCutoff==null || !chain.policy.relay || !groupPolicy(db,chatId)?.autoRelay))
    throw new Error('群接力的来源已失效。')
  if (chain.policy.manager && (chain.kind==='question' || chain.kind==='handoff' || chain.kind==='relay')) {
    const parent=chain.parentTaskId && collaboration(db,chain.parentTaskId)
    if (!parent || parent.rootId!==chain.rootId ||
        chain.policy.excluded.includes(bot.id) || chain.kind!=='relay' && !parent.proactive)
      throw new Error('自动联系授权已撤回或过期。')
  }
  if (chain.kind!=='initial' && !bot.ordinary) {
    const live = db.account(account.id)
    if (live.status!=='ready' || live.loginState==='signed-out' || live.identity!==account.identity ||
        live.provider!==account.provider || live.gatewayUrl!==account.gatewayUrl)
      throw new Error('协作账号已更改或不可用。')
    const now = composer.read(chatId,bot)
    if (isReadOnlyItemRun(now) && !isReadOnlyItemRun(task) || permission==='full' && now.permission!=='full')
      throw new Error('接收成员的执行权限已收紧，请重新发起。')
  }
  if (chain.policy.readOnly || chain.policy.reviewers?.includes(bot.id) || chain.kind==='question' || chain.kind==='relay' || chain.kind==='review' ||
      chain.kind==='return' && chain.ownerId!==chain.actorId) {
    if (!(permission==='read-only' || permission==='plan' && planMode) || !modes.includes(permission))
      throw new Error('接收方的只读权限已变更。')
  }
}

export type MemberContext = Pick<WorkspaceResources,'db'|'adapters'|'threadEdits'> & Pick<ActorDirectory,'chatBot'> & {
  accounts: {updating: ReadonlySet<string>}
  running: ReadonlyMap<string,{botId:string}>
}

export function readOnlyMode(modes?: readonly string[]) {
  return ['read-only','plan'].find(mode=>modes?.includes(mode))
}

export const nativeDispatchProviders = ['codex','claude','antigravity']

export function restrictDispatchPermission(settings: DispatchSettings, provider: string, modes: readonly string[], source: string, planMode?: boolean) {
  if (planMode || source==='plan' || source==='read-only') {
    const restricted = readOnlyMode(modes)
    if (!restricted) throw new Error('接单 Bot 无法执行只读派工。')
    settings.permission = restricted
    settings.planMode = restricted==='plan'
    return
  }
  if (source==='full' || settings.planMode || ['read-only','plan','ask'].includes(settings.permission)) return
  // Native defaults are account-specific and can bypass approvals. A worker
  // receiving a manually approved task uses its own provider's interactive mode.
  if (source==='ask' || source==='default' || ['full','native'].includes(settings.permission)) {
    if (modes.includes('ask')) settings.permission = 'ask'
    else if (nativeDispatchProviders.includes(provider)) settings.permission = 'default'
    else throw new Error('接单 Bot 无法执行需要人工审批的派工。')
  }
}

// Keep login details inside the host. A catalog is usable only while its
// account binding and the scope of the chat are unchanged.
export function memberDirectory(ws: MemberContext, chatId?: string, localOnly = false) {
  const {db} = ws
  const settings = readAgentSettings(db)
  const bindings = new Map<string,string>()
  function resolve(id: string, snapshot = false) {
    const bot = ws.chatBot(id,snapshot ? settings : undefined)
    const account = db.account(bot.accountId)
    if (chatId && (!db.get('SELECT 1 FROM members WHERE chatId=? AND botId=?',chatId,id) ||
        ws.threadEdits.has(chatId+'/'+id))) throw new Error('接收成员或原生会话不可用。')
    const adapter = ws.adapters[account.provider]
    if (!adapter || account.status!=='ready' || account.loginState==='signed-out' || ws.accounts.updating.has(account.id) ||
        localOnly && account.gatewayUrl) throw new Error('接收成员的账号当前不可用。')
    const binding = JSON.stringify([account.id,account.provider,account.identity,account.gatewayUrl])
    if (snapshot) bindings.set(id,binding)
    else if (bindings.get(id)!==binding) throw new Error('接收成员的账号已变更。')
    return {bot,account,adapter}
  }
  function candidate(id: string) {
    try { return resolve(id,true) } catch { return undefined }
  }
  return {candidate,verify:(id: string)=>resolve(id)}
}

// Only disclose whether the target has a matching workspace. Raw paths,
// project names, accounts and activity from other chats stay on the host.
export function describeMembers(ws: MemberContext & {botProfiles:{specialty(id:string):string|null}}, chatId: string, proactive: boolean, manager=false) {
  const {db} = ws
  const busy = new Set([...ws.running.values()].map(turn=>turn.botId))
  const linked = new Set(proactive ? db.all<{botId:string}>(`SELECT botId FROM member_worktrees WHERE chatId=?
    UNION SELECT b.id FROM bots b JOIN project_folders f ON f.path=b.cwd
    JOIN chat_projects p ON p.projectId=f.projectId WHERE p.chatId=? AND b.cwd<>''`,chatId,chatId).map(row=>row.botId) : [])
  return (id: string) => {
    const role = manager ? undefined : ws.botProfiles.specialty(id) ?? botPolicy(db,id)?.publicRole
    return {...(role && {publicRole:redact(role)}),...(proactive && {busy:busy.has(id),projectMatch:linked.has(id)})}
  }
}

type Candidate = {id:string;busy?:boolean;projectMatch?:boolean}
export function memberPriority(a: Candidate, b: Candidate) {
  return Number(!!b.projectMatch)-Number(!!a.projectMatch) || Number(!!a.busy)-Number(!!b.busy) ||
    (a.id===b.id ? 0 : a.id<b.id ? -1 : 1)
}

export function memberReason(reason?: string) {
  if (!validSelectionReason(reason)) throw new Error('选人理由应为 240 字以内的公开说明。')
  return reason ? redact(reason.trim()) : ''
}

// A former owner receives a read-only turn to relay the result, never a
// second opportunity to carry out the work in the original workspace.
export function receiptSettings(db: Database, adapters: AgentAdapters, parentId: string, settings: TurnSettings) {
  const chain = collaboration(db,parentId)
  if (!chain || chain.ownerId===chain.actorId) return settings
  const parent = db.required<{accountId:string}>('SELECT accountId FROM tasks WHERE id=?',parentId)
  const {provider} = db.account(parent.accountId)
  const permission = readOnlyMode(adapters[provider]?.permissionModes)
  if (!permission) throw new Error('原发起者无法只读转达接管结果。')
  return {...settings,permission,planMode:permission==='plan',reviewItemWrites:false}
}

// Only the original coordinator can follow up, once, after a verified
// answer. The visited set still fences relays, handoffs and other senders.
export function answeredQuestion(db: Database, chain: NonNullable<ReturnType<typeof collaboration>>, target: string) {
  if (!chain.policy.manager || !chain.proactive || chain.blocked || chain.ownerId!==chain.actorId ||
      !chain.visited.has(target) || chain.policy.excluded.includes(target) || target===chain.actorId) return
  return db.get<{id:string;body:string;targetBinding:string}>(`SELECT q.id,q.body,q.targetBinding
    FROM orchestration_messages q JOIN orchestration_messages a ON a.replyTo=q.id AND a.type='reply'
    JOIN tasks t ON t.id=a.sourceId AND t.status='done' AND t.verifiedKey<>''
    WHERE q.rootId=? AND q.sender=? AND q.recipient=? AND q.type='question' AND q.targetBinding IS NOT NULL
      AND a.sender=q.recipient AND a.recipient=q.sender AND a.rootId=q.rootId
      AND NOT EXISTS(SELECT 1 FROM collaboration_turns c WHERE c.rootId=q.rootId AND c.actorId=q.recipient
        AND c.kind<>'return' AND c.taskId<>q.targetId)`,chain.rootId,chain.actorId,target)
}

// The membership check, budget, task and message commit atomically.
export function bindContact(db: Database, parentId: string, taskId: string, actorId: string, kind: Contact, reason = '', mentionOffsets?: number[]) {
  const chain = collaboration(db,parentId)
  if (!chain) return
  if (kind!=='relay' && !(chain.policy.manager && kind==='question') && db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',parentId))
    throw new Error('本轮已提交 Worker 计划，请等待结果。')
  const manual = chain.kind==='initial' && chain.policy.explicit && kind!=='relay'
  const follow=kind==='question' && answeredQuestion(db,chain,actorId)
  if (chain.policy.blocked || chain.visited.has(actorId) && !follow || (chain.policy.manager?.deadline ?? Infinity)<=Date.now())
    throw new Error('本次协作已联系该成员、用户禁止联系或任务已过期。')
  if (kind==='relay') {
    if (!chain.relay) throw new Error('本次群接力已关闭或达到上限。')
  } else if (!manual && chain.policy.proactive && !chain.proactive) {
    throw new Error('本轮主动委派已关闭。')
  } else if (chain.peer && (kind==='question' || kind==='handoff')) {
    if (kind==='handoff' && (!chain.canHandoff || !db.run(
      'UPDATE collaboration_roots SET ownerId=? WHERE id=? AND ownerId IS NULL AND stopped=0',chain.actorId,chain.rootId).changes))
      throw new Error('该群消息已有负责人或不允许移交。')
  } else if (chain.ownerId!==chain.actorId || (kind==='handoff' && !chain.canHandoff)) {
    throw new Error('本轮无权继续委派或已达到接管上限。')
  }
  if (!manual && !db.run('UPDATE collaboration_roots SET used=used+1 WHERE id=? AND stopped=0 AND used<?',
    chain.rootId,maxActions).changes) throw new Error('本次协作已达到自动委派上限。')
  db.run('INSERT INTO collaboration_turns(taskId,rootId,parentTaskId,actorId,kind,hops,reason,mentionOffsets) VALUES(?,?,?,?,?,?,?,?)',
    taskId,chain.rootId,parentId,actorId,kind,chain.hops+Number(kind==='relay'),reason,mentionOffsets ? JSON.stringify(mentionOffsets) : null)
}

export function bindReturn(db: Database, parentId: string, taskId: string) {
  db.run(`INSERT INTO collaboration_turns(taskId,rootId,parentTaskId,actorId,kind,hops)
    SELECT ?,t.rootId,t.taskId,t.actorId,'return',t.hops FROM collaboration_turns t
    JOIN collaboration_roots r ON r.id=t.rootId WHERE t.taskId=? AND r.stopped=0`,taskId,parentId)
}

// Fence every future admission first, then interrupt live adapters. Returning
// the whole set also lets a completed origin stop work in another chat.
export function stopCollaboration(db: Database, id: string) {
  const root = db.get<{rootId:string}>('SELECT rootId FROM collaboration_turns WHERE taskId=?',id)
  if (!root) return
  return db.transaction(()=>{
    const tasks = db.all<{taskId:string;status:string}>(`SELECT l.taskId,t.status FROM collaboration_turns l
      JOIN tasks t ON t.id=l.taskId WHERE l.rootId=?`,root.rootId)
    if (!tasks.some(row=>['queued','running','approval','waiting_parent','quota'].includes(row.status)) &&
        !db.get("SELECT 1 FROM worker_batches WHERE rootId=? AND state IN ('waiting','active','returning')",root.rootId)) return
    db.run("UPDATE worker_batches SET state='cancelled' WHERE rootId=? AND state NOT IN ('closed','cancelled')",root.rootId)
    db.run(`UPDATE orchestration_pr_watches SET event='cancelled' WHERE event IS NULL
      AND batchId IN (SELECT id FROM worker_batches WHERE rootId=?)`,root.rootId)
    db.run("UPDATE worker_jobs SET state='cancelled',activeTaskId=NULL WHERE rootId=? AND state NOT IN ('succeeded','failed','blocked')",root.rootId)
    db.run('UPDATE collaboration_roots SET stopped=1 WHERE id=?',root.rootId)
    for (const table of ['group_reviews','bot_delegations']) {
      db.run(`UPDATE ${table} SET stopped=1 WHERE parentTaskId IN
        (SELECT taskId FROM collaboration_turns WHERE rootId=?)`,root.rootId)
    }
    return tasks.map(row=>row.taskId)
  })
}

// A handoff is accepted only after the receiving adapter has authenticated.
// The previous owner is a compare-and-swap guard across retries and late events.
export function acceptHandoff(db: Database, taskId: string, verifiedKey: string) {
  const offer = db.get<{rootId:string;actorId:string;fromId:string}>(`SELECT c.rootId,c.actorId,p.actorId AS fromId
    FROM collaboration_turns c JOIN collaboration_turns p ON p.taskId=c.parentTaskId AND p.rootId=c.rootId
    WHERE c.taskId=? AND c.kind='handoff'`,taskId)
  if (!offer) return
  if (withdrawn(db,taskId)) throw new Error('移交已撤销。')
  if (!verifiedKey) throw new Error('接管成员的绑定身份未得到核验。')
  const link=db.get<{messageId:string;status:string|null;source:string}>(`SELECT h.messageId,i.status,s.status AS source
    FROM orchestration_handoffs h JOIN orchestration_messages m ON m.id=h.messageId
    JOIN bot_items s ON s.id=h.sourceItem LEFT JOIN bot_items i ON i.id=h.recipientItem AND i.botId=m.recipient
    WHERE m.targetId=? AND m.rootId=? AND m.recipient=?`,taskId,offer.rootId,offer.actorId)
  if (link && (!link.status || [link.status,link.source].some(s=>s==='done' || s==='canceled')))
    throw new Error('移交事项已关闭或失效。')
  if (db.run(`UPDATE collaboration_roots SET ownerId=?,handoffs=handoffs+1
    WHERE id=? AND ownerId=? AND stopped=0 AND handoffs<?`,offer.actorId,offer.rootId,offer.fromId,maxHandoffs).changes) {
    if (link) db.run('UPDATE orchestration_handoffs SET accepted=1 WHERE messageId=?',link.messageId)
    return
  }
  if (!db.get('SELECT 1 FROM collaboration_roots WHERE id=? AND stopped=0 AND ownerId=?',offer.rootId,offer.actorId))
    throw new Error('接管请求已失效。')
}

// In A → B → C, B's first answer is an acknowledgement. Only its settled
// continuation after C has replied can be delivered to A.
interface Forwarded {
  status: string
  settledTaskId?: string
  error?: string
  text?: string
  segments?: string | null
}
export function forwardedReport(db: Database, taskId: string, remaining=maxActions): Forwarded | undefined {
  if (remaining<0) return {status:'failed',error:'交接链超过协作上限。',text:'',segments:null}
  // An interrupted observation is not a final answer. A scoped owner
  // comment can renew the child's work, never the parent's authority.
  const renewal=renewedHandoff(db,taskId)
  if (renewal) return renewal
  const next = db.get<{stopped:number;resumeTaskId:string|null}>(`SELECT stopped,resumeTaskId FROM bot_delegations
    WHERE parentTaskId=? UNION ALL SELECT stopped,resumeTaskId FROM group_reviews WHERE parentTaskId=?
    UNION ALL SELECT state='cancelled',resumeTaskId FROM worker_batches WHERE parentTaskId=?`,taskId,taskId,taskId)
  if (!next) return
  if (next.stopped) return {status:'failed',error:'下一级交接未完成。',text:'',segments:null}
  if (!next.resumeTaskId) return {status:'waiting_parent'}
  const reply=db.required<{settledTaskId:string;status:string;error:string;events:string;replyId:string;publishSeq:number|null;text:string;segments:string|null}>(
    `SELECT t.id AS settledTaskId,CASE WHEN t.status='interrupted' AND t.startedAt IS NULL AND t.completedAt IS NULL THEN 'waiting_parent'
        ELSE t.status END AS status,t.error,t.events,m.id AS replyId,m.publishSeq,m.text,m.segments
      FROM tasks t JOIN messages m ON m.taskId=t.id WHERE t.id=?`,next.resumeTaskId)
  if (reply.status==='done') return forwardedReport(db,next.resumeTaskId,remaining-1) ?? reply
  return reply
}

function renewedHandoff(db:Database,targetId:string):Forwarded|undefined {
  const row=db.get<{source:string;result:string|null;status:string}>(`SELECT m.sourceId AS source,s.status,
      CASE WHEN t.status='done' AND t.verifiedKey<>'' AND x.taskId IS NOT NULL AND i.status='done'
        THEN p.sourceId END AS result
    FROM orchestration_messages m JOIN orchestration_handoffs h ON h.messageId=m.id
    JOIN bot_items i ON i.id=h.recipientItem AND i.botId=m.recipient
    JOIN bot_items s ON s.id=h.sourceItem AND s.botId=m.sender
    LEFT JOIN orchestration_handoff_reports p ON p.messageId=m.id AND p.version=i.version
    LEFT JOIN tasks t ON t.id=p.sourceId AND t.botId=i.botId AND t.chatId=i.chatId
    LEFT JOIN orchestration_handoff_results x ON x.taskId=t.id
    WHERE m.targetId=? AND h.accepted=1 AND h.requireReport=1 AND (x.taskId IS NOT NULL OR EXISTS(
      SELECT 1 FROM orchestration_pr_watches w JOIN worker_batches b ON b.id=w.batchId
      WHERE w.itemId=i.id AND b.rootId=m.rootId AND w.event IN ('expired','timeout','revoked','unavailable')
    ))`,targetId)
  if (!row) return
  // Closing the original item in the elected return must not turn the
  // same verified receipt back into a wait during publication.
  if (row.result && row.status!=='canceled' && (row.status!=='done' || db.get(`SELECT 1 FROM collaboration_turns c
    JOIN tasks t ON t.id=c.taskId WHERE c.parentTaskId=? AND c.kind='return' AND t.status='running'`,row.source))) {
    const chain=collaboration(db,row.source)
    if (chain?.policy.manager && chain.proactive && chain.policy.manager.deadline>Date.now())
      return {status:'done',settledTaskId:row.result,text:'接管方已提交核验结论，请读取交接回执。',segments:null}
  }
  return {status:'waiting_parent'}
}

// A previous owner may relay a settled handoff. Share a single host decision,
// never the recipient's item data, GitHub grant or native conversation.
export function handoffNotice(db:Database,taskId:string) {
  const offer=db.get<{rootId:string;targetId:string|null}>(`SELECT m.rootId,m.targetId FROM collaboration_turns c
    JOIN orchestration_messages m ON m.rootId=c.rootId AND m.sourceId=c.parentTaskId AND m.sender=c.actorId
    WHERE c.taskId=? AND c.kind='return' AND m.type='handoff'`,taskId)
  if (!offer) return
  const result=offer.targetId && forwardedReport(db,offer.targetId)
  const id=result ? result.status==='done' && result.settledTaskId : offer.targetId
  if (!id || !db.get(`SELECT 1 FROM orchestration_handoff_results h JOIN tasks t ON t.id=h.taskId
    JOIN collaboration_turns c ON c.taskId=h.taskId
    WHERE h.taskId=? AND t.status='done' AND t.verifiedKey<>'' AND (c.rootId=? OR EXISTS(
      SELECT 1 FROM orchestration_handoff_reports p JOIN orchestration_messages m ON m.id=p.messageId
      WHERE p.sourceId=t.id AND m.targetId=? AND m.rootId=? AND m.recipient=t.botId))`,id,offer.rootId,offer.targetId,offer.rootId))
    return 'BoTeam 接管方尚未确认交付，请核实接管回报中的阻塞和待办。'
  return undefined
}

export function confirmHandoffReply(db:Database,taskId:string) {
  db.run(`INSERT INTO orchestration_handoff_results(taskId)
    SELECT c.taskId FROM collaboration_turns c JOIN collaboration_roots r ON r.id=c.rootId
    WHERE c.taskId=? AND r.stopped=0 AND (c.kind IN ('handoff','return') AND r.handoffs>0 OR
      EXISTS(SELECT 1 FROM orchestration_handoff_reports WHERE sourceId=c.taskId))
      AND json_valid(r.policy) AND json_type(r.policy,'$.manager')='object'`,taskId)
}

// A question may be waiting for its authorized read-only helper. Only the
// answer tied to the question (and a completed turn) can cross this boundary.
export function consultationReport(db: Database, taskId: string) {
  const question=db.get<{id:string}>("SELECT id FROM orchestration_messages WHERE targetId=? AND type='question'",taskId)
  if (!question) return
  const reply=db.get<{text:string;replyId:string;publishSeq:number|null}>(`SELECT a.body AS text,m.id AS replyId,m.publishSeq
    FROM orchestration_messages a JOIN tasks t ON t.id=a.sourceId JOIN messages m ON m.taskId=t.id
    WHERE a.replyTo=? AND a.type='reply' AND t.status='done' AND t.verifiedKey<>''`,question.id)
  return reply ? {...reply,status:'done',segments:null,answer:{questionId:question.id,body:reply.text}} : forwardedReport(db,taskId) ??
    {status:'failed',error:'咨询未收到有效回执。',text:'',segments:null}
}

export function joinedWorkerBatch(db: Database, parentId: string) {
  return !!db.get(`SELECT 1 FROM worker_batches b JOIN orchestration_messages m ON m.sourceId=b.parentTaskId
    WHERE b.parentTaskId=? AND m.type='question' AND b.state<>'cancelled'
      AND NOT (b.state='closed' AND b.request='[]' AND b.resumeTaskId IS NULL)`,parentId)
}

export function resumeContact(db: Database, id: string) {
  const renewed=db.get<{targetId:string}>(`SELECT m.targetId FROM orchestration_handoff_reports p
    JOIN orchestration_messages m ON m.id=p.messageId JOIN collaboration_turns c ON c.taskId=p.sourceId
    JOIN orchestration_handoff_results h ON h.taskId=p.sourceId
    WHERE p.sourceId=? AND m.rootId<>c.rootId AND m.recipient=c.actorId`,id)
  if (renewed) return renewed.targetId
  // A coordinator wake may itself start another batch. Propagate the final
  // settlement to the original consultation or handoff, across every wake.
  return db.get<{taskId:string}>(`WITH RECURSIVE ancestors(taskId,rootId,kind,parentTaskId,depth) AS (
    SELECT taskId,rootId,kind,parentTaskId,0 FROM collaboration_turns WHERE taskId=? AND kind='return'
    UNION ALL SELECT c.taskId,c.rootId,c.kind,c.parentTaskId,a.depth+1 FROM ancestors a
    JOIN collaboration_turns c ON c.rootId=a.rootId AND c.taskId=a.parentTaskId WHERE a.kind='return' AND a.depth<?)
    SELECT taskId FROM ancestors WHERE kind IN ('handoff','question')`,id,maxActions)?.taskId
}
