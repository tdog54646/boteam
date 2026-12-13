import { storedBotConfig } from './bot-config.mts'
import type { Database } from './database.mts'
import type { BotProfileRow } from './bot-types.mts'
import type { SkippedOperation } from './bot-memory-types.mts'
import type { MaintenanceRun } from '../shared/renderer-models.mts'
import { errorCode, errorMessage } from './errors.mts'
import { maintenanceIssues, memorySkipReasons } from '../shared/bot-maintenance-issues.mts'

export type MaintenanceKind = 'patrol' | 'tidy'
type IssueCode = keyof typeof maintenanceIssues
export interface SourceIssue { code: IssueCode, source?: string }
export interface MaintenanceResult {
  checked?: number
  changes?: number
  added?: number
  skipped?: SkippedOperation[]
  issues?: SourceIssue[]
}
type MaintenanceJob = Omit<MaintenanceRun, 'skipped' | 'issues'> & MaintenanceResult

const columns = {patrol:['patrolRuns','lastPatrol'],tidy:['tidyRuns','lastTidy']} as const
const historyLimit = 5
const knownSource = /^(?:Git|GitHub(?: [\w.-]{1,100}\/[\w.-]{1,100})?|Slack|Linear|Composio)$/i

function issue({code,source}: { code?: unknown, source?: unknown } = {}): SourceIssue {
  const label = typeof source==='string' && knownSource.test(source) ? {source} : {}
  return {...label,code:typeof code==='string' && Object.hasOwn(maintenanceIssues,code) ? code as IssueCode : 'source'}
}
export function sourceIssues(failures: { code?: unknown, source?: unknown }[]) {
  return [...new Map(failures.map(entry=>{
    const safe = issue(entry || {})
    return [JSON.stringify(safe),safe]
  })).values()].slice(0,8)
}

// Decode imports as well as local records. Do not pass arbitrary stored text into snapshots.
export function maintenanceRuns(encoded: unknown): MaintenanceRun[] {
  if (!encoded || typeof encoded!=='string' || encoded.length>20000) return []
  let runs
  try { runs = JSON.parse(encoded) } catch { return [] }
  if (!Array.isArray(runs)) return []
  return runs.slice(0,historyLimit).flatMap(run=>{
    if (!Number.isSafeInteger(run?.at) || run.at<=0 || run.at>8640000000000000 ||
        !['auto','manual','recheck','legacy'].includes(run.trigger) ||
        !['done','failed','interrupted','partial','legacy'].includes(run.status)) return []
    const {at,trigger,status} = run
    const safe: MaintenanceRun = {at,trigger,status,issues:Array.isArray(run.issues) ? sourceIssues(run.issues) : []}
    for (const key of ['checked','changes','added'] as const) {
      if (Number.isSafeInteger(run[key]) && run[key]>=0) safe[key]=run[key]
    }
    if (Array.isArray(run.skipped)) {
      const skipped=run.skipped.slice(0,50).flatMap((item: { reason?: string } | string)=>typeof item==='object' && typeof item?.reason==='string' && Object.hasOwn(memorySkipReasons,item.reason) ? [item.reason] :
        typeof item==='string' && Object.hasOwn(memorySkipReasons,item) ? [item] : [])
      if (skipped.length) safe.skipped=skipped
    }
    return [safe]
  })
}

export function installMaintenanceResults(db: Database) {
  const fields = new Set(db.all('PRAGMA table_info(bot_profiles)').map(col=>col.name))
  db.transaction(()=>{
    for (const name of ['tidyCheckedAt','tidyLastSuccess','tidyFailures','tidyStopped','tidyRetryAt']) {
      if (!fields.has(name)) db.db.exec(`ALTER TABLE bot_profiles ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`)
    }
    for (const [column] of Object.values(columns)) {
      if (!fields.has(column)) db.db.exec(`ALTER TABLE bot_profiles ADD COLUMN ${column} TEXT NOT NULL DEFAULT '[]'`)
    }
    if (!fields.has('tidyLastSuccess')) db.db.exec(`UPDATE bot_profiles SET tidyCheckedAt=max(lastTidy,tidyCheckedAt),
      tidyLastSuccess=CASE WHEN json_extract(CASE WHEN json_valid(tidyRuns) THEN tidyRuns ELSE '[]' END,'$[0].status')='failed'
        THEN 0 ELSE lastTidy END`)
    for (const row of db.all<BotProfileRow>(`SELECT * FROM bot_profiles WHERE maintenanceError<>''
      OR (lastPatrol>0 AND patrolRuns='[]') OR (lastTidy>0 AND tidyRuns='[]')`)) {
      // The old field was shared. Only attribute messages that identify a specific job.
      const error = String(row.maintenanceError)
      for (const [kind,[column,time]] of Object.entries(columns)) {
        if (!row[time] || maintenanceRuns(row[column]).length) continue
        const run: MaintenanceRun = {at:row[time],trigger:'legacy',status:'legacy',issues:[]}
        if (kind==='patrol' && error.startsWith('部分巡视来源暂不可用：')) {
          run.status='partial'
          const [,sources='']=error.split('：',2)
          run.issues=sourceIssues(sources.split('、').map(source=>({source,code:'legacy_source'})))
        } else if (kind==='patrol' ? /You are reviewing this bot|巡视/.test(error) : /Review this bot.s long-term memory|记忆整理/.test(error)) {
          run.status='failed'
          run.issues=[{code:'legacy_failed'}]
        }
        db.run(`UPDATE bot_profiles SET ${column}=? WHERE botId=?`,JSON.stringify([run]),row.botId)
      }
      db.run("UPDATE bot_profiles SET maintenanceError='' WHERE botId=?",row.botId)
    }
  })
}

export function recordMaintenance(db: Database, id: string, kind: MaintenanceKind, run: MaintenanceJob, endedAt=run.at) {
  const [column,time] = columns[kind]
  const row = db.get<BotProfileRow>('SELECT * FROM bot_profiles WHERE botId=?',id)
  if (!row) return
  const history = maintenanceRuns(JSON.stringify([run,...maintenanceRuns(row[column])]))
  if (kind!=='tidy' || run.trigger==='recheck') {
    db.run(`UPDATE bot_profiles SET ${column}=?,${time}=max(${time},?) WHERE botId=?`,JSON.stringify(history),run.at,id)
    return
  }
  // Keep attempts separate from successful coverage. A failed weekly pass
  // retries the next night. Interruptions and usage limits are neutral.
  const config=storedBotConfig(row.config)
  const enabled=!!config?.tidyUp.on && run.at>=row.tidySince
  const success=run.status==='done'
  const retry=run.status==='interrupted' || run.issues?.some(issue=>issue.code==='CLAUDE_LIMIT')
  const failed=run.status==='failed' && !retry
  const failures=!enabled ? row.tidyFailures : success ? 0 : row.tidyFailures+Number(failed)
  const stopped=enabled && failures>=10
  if (stopped && config) config.tidyUp.on=false
  // A missed run leaves the night available. Persist the cooldown across restarts
  // without erasing an earlier real run or a no-new-chats check for this night.
  db.run(`UPDATE bot_profiles SET tidyRuns=?,lastTidy=max(lastTidy,?),tidyCheckedAt=max(tidyCheckedAt,?),tidyRetryAt=?,
    tidyLastSuccess=max(tidyLastSuccess,?),tidyFailures=?,tidyStopped=?,config=? WHERE botId=?`,
    JSON.stringify(history),run.at,retry?0:run.at,retry?endedAt+15*60_000:0,success?run.at:0,failures,stopped?1:row.tidyStopped,stopped && config ? JSON.stringify(config) : row.config,id)
}

export function maintenanceFailure(error: unknown): IssueCode {
  const code = errorCode(error)
  if (code?.startsWith('CLAUDE_') && Object.hasOwn(maintenanceIssues,code)) return code as IssueCode
  if ((error instanceof Error && error.name==='TimeoutError') || code==='ETIMEDOUT') return 'timeout'
  const message = errorMessage(error)
  if (/^智能体返回的巡视建议|^巡视未收到有效/.test(message)) return 'patrol_response'
  if (message.startsWith('智能体返回的记忆整理操作')) return 'tidy_response'
  if (/^(整理期间记忆已修改|记忆已修改|记忆归档已移动|记忆归档文件已更改)/.test(message)) return 'changed'
  if (/^(此智能体暂时无法|此 Bot 的智能体暂时不可用|智能体正在更新)/.test(message)) return 'agent'
  if (['EPERM','EACCES','ENOSPC','EROFS'].includes(code ?? '') || /^(整理后的 MEMORY.md|记忆归档文件超过)/.test(message)) return 'storage'
  return 'unknown'
}
