import fs from 'node:fs/promises'
import path from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { cloudAccount } from '../../shared/provider-accounts.mts'
import { invocation, type AntigravityProfile } from './antigravity-profile.mts'
import { terminalTrace } from './terminal-trace.mts'
import type { AgentAccount, TerminalProgram, TerminalRequest } from './types.mts'

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const quota=/\b(?:Individual quota reached|exhausted your (?:quota|capacity) on this model|usage limit reached|quota exceeded for)\b/i

async function activeConversation(log:string,cwd:string) {
  const lines=await terminalTrace(log)
  let project='',session='',sent='',limited=false
  for (const line of lines) {
    const match=/^[IWE]\d{4} [\d:.]+ +\d+ ([a-z_]+)\.go:\d+\] (.+)$/.exec(line)
    if (!match) continue
    const [,unit,message='']=match
    if (unit==='manager' && message.startsWith('Initializing CLI store manager for workspace '))
      project=message.slice('Initializing CLI store manager for workspace '.length)
    const stream=unit==='conversation_manager' && /^Streaming conversation ([a-f0-9-]+)$/.exec(message)
    if (stream) session=stream[1]!
    const send=unit==='server' && /^Sending user message to conversation ([a-f0-9-]+) \(/.exec(message)
    if (send) { sent=send[1]!; limited=false }
    if (unit==='run' && /^Run: attempt \d+ failed\b/.test(message) && quota.test(message)) limited=true
  }
  if (!project || await fs.realpath(project)!==await fs.realpath(cwd) || !uuid.test(session) || sent!==session) return
  return {session,limited}
}

async function cliDirectory(source:string) {
  const home=await fs.realpath(source)
  const root=path.join(home,'.gemini','antigravity-cli')
  if (await fs.realpath(root)!==root) throw new Error('无法核实 Antigravity 终端配置目录。')
  return root
}
async function requirePlain(file:string) {
  if (await fs.realpath(file)!==file) throw new Error('无法核实终端会话文件。')
  for (const suffix of ['','-wal','-shm','-journal']) {
    const stat=await fs.lstat(file+suffix).catch(error=>{
      if (!suffix || error.code!=='ENOENT') throw error
    })
    if (stat && (!stat.isFile() || stat.nlink!==1 || process.getuid && stat.uid!==process.getuid()))
      throw new Error('无法核实终端会话文件。')
  }
}
async function readOnly(file:string) {
  await requirePlain(file)
  const db=new DatabaseSync(file,{readOnly:true})
  try { db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON'); return db }
  catch (error) { db.close(); throw error }
}
async function idle(root:string,id:string) {
  const db=await readOnly(path.join(root,'conversation_summaries.db'))
  try {
    const row=db.prepare("SELECT step_count FROM conversation_summaries WHERE conversation_id=? AND status='CASCADE_RUN_STATUS_IDLE' AND not_fully_idle=0 AND killed=0 AND parent_conversation_id=''").get(id)
    return typeof row?.step_count==='number' && row.step_count>0 ? row.step_count : undefined
  } finally { db.close() }
}

function progress(db:DatabaseSync,session:string) {
  const meta=db.prepare('SELECT cascade_id FROM trajectory_meta LIMIT 2').all()
  if (meta.length!==1 || meta[0]?.cascade_id!==session) return
  const row=db.prepare('SELECT idx,substr(error_details,1,65536) AS detail FROM steps ORDER BY idx DESC LIMIT 1').get()
  if (!row || typeof row.idx!=='number') return
  const detail=row.detail instanceof Uint8Array ? Buffer.from(row.detail).toString('utf8') : ''
  return {steps:row.idx+1,limited:quota.test(detail)}
}

// Snapshot only the confirmed native conversation. The SQLite backup API also
// includes committed WAL entries and never copies the account-wide search index.
async function transfer(request:TerminalRequest, file:string,target:AgentAccount,current:()=>boolean,automatic:boolean) {
  const ref=await activeConversation(file,request.cwd)
  if (!ref || !current()) return
  const root=await cliDirectory(request.account.source)
  const count=await idle(root,ref.session)
  if (!count || !current()) return
  const destination=path.join(await cliDirectory(target.source),'conversations')
  try { await fs.mkdir(destination,{mode:0o700}) }
  catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error }
  if (await fs.realpath(destination)!==destination) return
  const name=ref.session+'.db'
  const output=path.join(destination,name)
  for (const suffix of ['','-wal','-shm','-journal']) {
    if (await fs.lstat(output+suffix).catch(error=>{if (error.code!=='ENOENT') throw error})) return
  }
  const db=await readOnly(path.join(root,'conversations',name))
  try {
    const state=progress(db,ref.session)
    if (state?.steps!==count || automatic && !state.limited && !ref.limited || !current()) return
    const temp=await fs.mkdtemp(path.join(destination,'.transfer-'))
    try {
      const copy=path.join(temp,name)
      await backup(db,copy)
      await fs.chmod(copy,0o600)
      if (!current() || progress(db,ref.session)?.steps!==count || await idle(root,ref.session)!==count ||
          (await activeConversation(file,request.cwd))?.session!==ref.session || !current()) return
      await fs.link(copy,output)
      return {session:ref.session,turn:String(count),source:target.source,automatic}
    } finally { await fs.rm(temp,{recursive:true,force:true}) }
  } finally { db.close() }
}

export async function launchAgyTerminal(request:TerminalRequest,profile:AntigravityProfile,verify:(target:AgentAccount)=>Promise<void>):Promise<TerminalProgram> {
  const {account,resumeLimit}=request
  const args=[...request.args]
  if (resumeLimit) {
    const {session,source,turn,automatic}=resumeLimit
    if (!uuid.test(session) || source!==account.source || !account.managed || cloudAccount(account))
      throw new Error('Antigravity 终端账户已变化。')
    const db=await readOnly(path.join(await cliDirectory(source),'conversations',session+'.db'))
    try {
      if (progress(db,session)?.steps!==Number(turn)) throw new Error('Antigravity 终端会话已变化，请手动恢复。')
    } finally { db.close() }
    args.push('--conversation',session)
    if (automatic) args.push('--prompt-interactive','Continue where you left off.')
  }
  const trace=request.trackUsage && account.managed && !cloudAccount(account)
    ? await fs.mkdtemp(path.join(profile.home,'.boteam-terminal-')) : undefined
  const log=trace && path.join(trace,'agy.log')
  if (log) args.unshift('--log-file',log)
  const [command,...argv]=invocation(profile,args)
  const program:TerminalProgram={command,args:argv,env:profile.env}
  if (log && trace) {
    program.close=()=>fs.rm(trace,{recursive:true,force:true})
    program.handoff=async(target,current,automatic=false)=>{
      if (target.provider!=='antigravity' || !target.managed || cloudAccount(target) ||
          account.identity===target.identity || !current()) return
      await verify(target)
      return transfer(request,log,target,current,automatic)
    }
  }
  return program
}
