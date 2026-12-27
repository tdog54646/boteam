import { realpath, stat } from 'node:fs/promises'
import { basename, sep } from 'node:path'
import { botHomesRoot } from '../bot-home-storage.mts'
import { protectedNativePaths } from '../codex-permissions.mts'
import { redact } from '../native.mts'
import { identity, repository, sourceDirectory, verifyPath } from '../workers/directory.mts'
import { active, hash, type Manager } from './context.mts'

function overlaps(a:string,b:string) {
  return a===b || a.startsWith(b+sep) || b.startsWith(a+sep) || a===sep
}

// Only a direct coordinator in a private chat can propose a sibling
// folder. Project membership never grants access to another chat's thread.
async function choices(ctx:Manager) {
  const {ws,attempt:{task},cwd}=ctx
  const primary=await sourceDirectory(ws.db,ws.root,task,cwd,false)
  const exists=await stat(primary).then(s=>s.isDirectory(),()=>false)
  const main={source:primary,sourceIdentity:exists?await identity(primary):null,
    repoId:'id:'+hash([ctx.chatId,ctx.actorId,primary]),projectId:null}
  const chain=active(ctx)
  if (ctx.role!=='coordinator' || chain.policy.group || chain.handoffs || chain.policy.initiator!==ctx.actorId ||
      !main.sourceIdentity) return [main]
  const folders=ws.db.all<{projectId:string;path:string}>(`SELECT f.projectId,f.path FROM chat_projects c
    JOIN project_folders f ON f.projectId=c.projectId AND f.path<>c.cwd
    JOIN project_folders p ON p.projectId=c.projectId AND p.path=c.cwd
    WHERE c.chatId=? AND c.cwd=? ORDER BY f.position LIMIT 50`,ctx.chatId,primary)
  if (!folders.length) return [main]
  const excluded=[await realpath(ws.root),await realpath(botHomesRoot(ws.root)),...protectedNativePaths(ws.root,ws.db.accounts())]
  const allowed=await Promise.all(folders.map(async({projectId,path})=>{
    if (excluded.some(dir=>overlaps(path,dir))) return
    try {
      const inode=await identity(path)
      await verifyPath(path,inode)
      return {source:path,sourceIdentity:inode,projectId,repoId:'id:'+hash([ctx.chatId,ctx.actorId,projectId,path,inode])}
    } catch { return }
  }))
  active(ctx)
  return [main,...allowed.filter(row=>row!==undefined)]
}

export async function project(ctx:Manager, repoId?:string, dispatchId?:string) {
  const {attempt:{state},ws}=ctx
  const options=await choices(ctx)
  const main=options[0]!
  const previous=dispatchId && ws.db.get<{source:string}>(`SELECT s.source FROM worker_session_jobs j
    JOIN worker_sessions s ON s.id=j.nativeSessionId JOIN worker_batches b ON b.id=j.batchId
    WHERE j.id=? AND s.ownerId=? AND s.chatId=? AND b.binding=? AND b.actorId=?`,
    dispatchId,ctx.actorId,ctx.chatId,ctx.binding,ctx.actorId)
  const choice=repoId ? options.find(r=>r.repoId===repoId) :
    previous ? options.find(r=>r.source===previous.source) : main
  if (!choice) throw new Error('当前项目未授权该仓库。')
  const repo=choice.sourceIdentity ? await repository(choice.source,state.controller.signal) : null
  active(ctx)
  return {...choice,repo,main}
}

export async function repoList(ctx:Manager) {
  const options=await choices(ctx)
  const repos=await Promise.all(options.map(async row=>{
    const current=!row.projectId
    const repo=row.sourceIdentity && await repository(row.source,ctx.attempt.state.controller.signal)
    const name=basename(row.source)
    return {repoId:row.repoId,current,authorized:current,requiresApproval:!current,
      name:name.startsWith('worker-')?'workspace':redact(name).slice(0,120),kind:repo?'git':'folder'}
  }))
  active(ctx)
  return {repos}
}
