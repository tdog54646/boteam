import type { Database } from './database.mts'
import { errorCode, errorMessage } from './errors.mts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { isAbsolute, normalize } from 'node:path'
import { nativeEnv } from './native.mts'

interface PatrolWorkspace {
  chatId: string
  workspaceId: string | null
  chat: string
  cwd: string
  activeAt: string
  lastRequest: string | null
  unowned: number
}
interface GitHubEntry {
  number: number
  title: string
  url: string
  statusCheckRollup?: { conclusion?: string, state?: string }[]
  failedChecks?: number
}
interface PatrolRepository {
  chats: string[]
  branch?: string
  recentCommits?: string
  repository?: string
  reviews?: GitHubEntry[]
  issues?: GitHubEntry[]
  ownPulls?: GitHubEntry[]
}

const exec = promisify(execFile)
const week = 7*86400000

// Only use workspaces the owner has actually opened in BoTeam. A regular agent chat
// can be offered for adoption; a private chat owned by another bot cannot.
export function patrolWorkspaces(db: Database, botId: string, now: number) {
  const cutoff=new Date(now-week).toISOString()
  return db.all<PatrolWorkspace>(`SELECT c.id AS chatId, p.projectId AS workspaceId, c.name AS chat,
    coalesce(nullif(p.cwd,''),th.cwd) AS cwd, max(t.createdAt) AS activeAt,
    (SELECT substr(m.text,1,220) FROM messages m WHERE m.chatId=c.id AND m.author='user'
      ORDER BY m.rowid DESC LIMIT 1) AS lastRequest,
    EXISTS(SELECT 1 FROM agent_sessions s WHERE s.chatId=c.id) AS unowned
    FROM threads th JOIN chats c ON c.id=th.chatId JOIN tasks t ON t.chatId=c.id AND t.botId=th.botId
    LEFT JOIN chat_projects p ON p.chatId=c.id
    LEFT JOIN chat_organization o ON o.chatId=c.id
    WHERE coalesce(o.archived,0)=0 AND t.inherited=0 AND t.createdAt>=?
    AND NOT EXISTS(SELECT 1 FROM panel_side_chats side WHERE side.chatId=c.id) AND
    ((th.botId=? AND (c.id=(SELECT homeChatId FROM bot_profiles WHERE botId=?) OR
       EXISTS(SELECT 1 FROM bot_side_chats b WHERE b.chatId=c.id AND b.botId=?))) OR
     (EXISTS(SELECT 1 FROM agent_sessions s WHERE s.chatId=c.id AND th.botId='agent:'||s.provider)
       AND NOT EXISTS(SELECT 1 FROM bot_profiles b WHERE b.homeChatId=c.id)
       AND NOT EXISTS(SELECT 1 FROM bot_side_chats b WHERE b.chatId=c.id)))
    GROUP BY th.chatId,th.cwd ORDER BY activeAt DESC LIMIT 12`,cutoff,botId,botId,botId)
}

function githubRepo(origin: string) {
  const match=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i.exec(origin)
  const path=match?.[1]?.replace(/\.git$/i,'')
  return path && !path.split('/').some(segment=>['.','..'].includes(segment)) ? path : null
}

const githubMessages = {
  github_cli_missing: '找不到 GitHub CLI。',
  github_auth: '请检查 GitHub CLI 的登录状态。',
  github_access: '仓库不存在或当前 GitHub CLI 账号无权访问。',
  github_timeout: '读取 GitHub 活动超时。',
  github_unavailable: '无法读取此仓库的 GitHub 活动。',
}

function githubFailureCode(error: unknown, diagnostic: string) {
  if (errorCode(error) === 'ENOENT') return 'github_cli_missing'
  if (errorCode(error) === 'ABORT_ERR' || /timed? out|timeout|deadline exceeded/i.test(diagnostic))
    return 'github_timeout'
  if (/gh auth login|HTTP 401|bad credentials|authentication required/i.test(diagnostic))
    return 'github_auth'
  if (/rate limit/i.test(diagnostic)) return 'github_unavailable'
  if (/HTTP (403|404)|could not resolve to a repository|resource not accessible|repository not found/i.test(diagnostic))
    return 'github_access'
  return 'github_unavailable'
}

async function readCommand(bin: string, args: string[], cwd: string, signal: AbortSignal) {
  const env: NodeJS.ProcessEnv=nativeEnv({GIT_TERMINAL_PROMPT:'0',GH_PROMPT_DISABLED:'1',GH_PAGER:'cat',GH_HOST:'github.com'})
  if (bin==='gh') {
    for (const key of ['GH_TOKEN','GITHUB_TOKEN','GH_CONFIG_DIR']) if (process.env[key]) env[key]=process.env[key]
  }
  const result=await exec(bin,args,{cwd,env,signal:AbortSignal.any([signal,AbortSignal.timeout(4500)]),maxBuffer:60000,windowsHide:true})
  return result.stdout.trim()
}

export async function readPatrolWorkspaces(db: Database, botId: string, now: number, signal: AbortSignal, read=readCommand) {
  const rows=patrolWorkspaces(db,botId,now)
  const workspaces=rows.map(({cwd,...row})=>row)
  const dirs=[...new Set(rows.map(row=>row.cwd).filter(path=>typeof path==='string' && isAbsolute(path) && normalize(path)!==homedir()))].slice(0,5)
  const roots=new Map<string, PatrolRepository>(),failures: { source: string, message: string, code?: string }[]=[]
  const git=['--no-optional-locks','-c','core.fsmonitor=false','--no-pager']
  await Promise.all(dirs.map(async cwd=>{
    // Ordinary workspaces need not be git repositories.
    const root=await read('git',[...git,'rev-parse','--show-toplevel'],cwd,signal).catch(()=>null)
    if (!root || !isAbsolute(root) || roots.has(root)) return
    const record: PatrolRepository={chats:rows.filter(row=>row.cwd===cwd).map(row=>row.chatId)}
    roots.set(root,record)
    try {
      const [log,branch,origin]=await Promise.all([
        read('git',[...git,'log','--no-show-signature','--since=7.days','-3','--format=%h %s','HEAD','--'],root,signal).catch(()=>''),
        read('git',[...git,'branch','--show-current'],root,signal),
        read('git',[...git,'remote','get-url','origin'],root,signal).catch(()=>'')
      ])
      record.branch=branch.slice(0,120);record.recentCommits=log.slice(0,750)
      const repo=githubRepo(origin)
      if (!repo) return
      record.repository=repo
      const fields='number,title,url,updatedAt'
      const queries: ['reviews' | 'issues' | 'ownPulls', string[]][]=[
        ['reviews',['pr','list','--search','review-requested:@me','--state','open']],
        ['issues',['issue','list','--assignee','@me','--state','open']],
        ['ownPulls',['pr','list','--author','@me','--state','open']]
      ]
      await Promise.all(queries.map(async ([key,command])=>{
        try {
          const raw=await read('gh',[...command,'--repo',repo,'--limit','3','--json',fields+(key==='ownPulls'?',statusCheckRollup':'')],root,signal)
          record[key]=(JSON.parse(raw) as GitHubEntry[]).slice(0,3).map(({number,title,url,statusCheckRollup})=>({
            number,title:String(title).slice(0,180),url,
            ...(statusCheckRollup && {failedChecks:statusCheckRollup.filter(c=>['FAILURE','ERROR','TIMED_OUT'].includes(c.conclusion || c.state || '')).length})
          }))
        } catch (error) {
          // gh issue list exits nonzero for forks with Issues disabled. PRs are independent.
          const diagnostic = String((error && typeof error === 'object' && 'stderr' in error && error.stderr) || errorMessage(error))
          if (key === 'issues' && /repository has disabled issues|issues are disabled (?:for|in) this repo/i.test(diagnostic)) {
            record.issues = []
            return
          }
          const source = 'GitHub ' + repo
          const code = githubFailureCode(error, diagnostic)
          if (!failures.some(entry => entry.source === source && entry.code === code))
            failures.push({source, code, message:githubMessages[code]})
        }
      }))
    } catch {failures.push({source:'Git',message:'部分工作区记录暂不可用。'})}
  }))
  signal.throwIfAborted()
  return {workspaces,repositories:[...roots.values()],failures}
}
