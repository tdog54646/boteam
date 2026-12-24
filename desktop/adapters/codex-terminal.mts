import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { promisify } from 'node:util'
import { terminalTrace } from './terminal-trace.mts'
import { nativeEnv } from '../native.mts'
import { CodexRpc } from './codex-rpc.mts'
import { stageFork, verifyFork } from './codex-fork.mts'
import type { AgentAccount, TerminalRequest, TerminalProgram, TerminalLimitSession } from './types.mts'

const execute = promisify(execFile)
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const readonly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// Only a per-launch TUI trace can distinguish concurrent terminals working in
// the same directory. It gives us candidate IDs, never permission to resume.
// Confirm the native error, latest turn, cwd and goal via app-server separately.
async function submissions(trace:string) {
  const lines=await terminalTrace(path.join(trace,'codex-tui.log'))
  const ids=new Map<string,string>()
  for (const line of lines.reverse()) {
    const match=/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s+INFO session_loop\{thread_id=([a-f0-9-]+)\}:submission_dispatch\{otel\.name="op\.dispatch\.turn_input" submission\.id="([a-f0-9-]+)" codex\.op="turn_input"\}:/.exec(line)
    if (match && uuid.test(match[1]!) && uuid.test(match[2]!) && !ids.has(match[1]!)) ids.set(match[1]!,match[2]!)
    if (ids.size>=4) break
  }
  return [...ids]
}

async function inspect<T>(account:AgentAccount,signal:AbortSignal,fn:(rpc:CodexRpc)=>Promise<T>) {
  const rpc=new CodexRpc({bin:account.bin,source:account.credentialSource!,signal,managed:true})
  try { await rpc.initialize(); return await fn(rpc) }
  finally { await rpc.close() }
}

async function stopped(rpc:CodexRpc, session:string, turn:string, cwd:string, resumed?:string) {
  if (!uuid.test(session) || !uuid.test(turn)) return false
  const {thread}=await rpc.request('thread/read',{threadId:session,includeTurns:false})
  const source:unknown=thread?.source
  if (thread?.id!==session || thread.ephemeral!==false || thread.modelProvider!=='openai' ||
      (source!=='cli' && session!==resumed) || !thread.cwd || await fs.realpath(thread.cwd)!==await fs.realpath(cwd)) return false
  const {goal}=await rpc.request('thread/goal/get',{threadId:session})
  if (goal) return false
  const {data}=await rpc.request('thread/turns/list',{threadId:session,itemsView:'full',sortDirection:'desc',limit:1})
  return data?.[0]?.id===turn && data[0].status==='failed' && data[0].error?.codexErrorInfo==='usageLimitExceeded'
}

// Snapshot one lineage into an empty directory first. A repeated handoff can
// encounter an ancestor from a previous visit. Never overwrite a live rollout.
async function unchanged(file:string, copy:string) {
  const existing=await fs.open(file,readonly)
  try {
    const stat=await existing.stat()
    if (!stat.isFile() || stat.size!==(await fs.stat(copy)).size || stat.size>32*1024*1024) return false
    return (await existing.readFile()).equals(await fs.readFile(copy))
  } finally { await existing.close() }
}

async function publish(stage:string, home:string, relative:string) {
  const file=path.join(home,relative)
  const copy=path.join(stage,relative)
  let directory=home
  for (const part of path.dirname(relative).split(path.sep)) {
    directory=path.join(directory,part)
    try { await fs.mkdir(directory,{mode:0o700}) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='EEXIST' || !(await fs.lstat(directory)).isDirectory()) throw error
    }
  }
  if (await fs.realpath(directory)!==directory) throw new Error('无法核实终端会话目录。')
  try { await fs.link(copy,file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='EEXIST' || !await unchanged(file,copy)) throw error
  }
}

async function forkTerminal(rpc:CodexRpc, request:TerminalRequest, target:AgentAccount,
  session:string, turn:string, current:()=>boolean, signal:AbortSignal):Promise<TerminalLimitSession|undefined> {
  const {account,cwd}=request
  const home=await fs.realpath(target.credentialSource!)
  if (home===await fs.realpath(account.credentialSource!)) return
  const stage=await fs.mkdtemp(path.join(home,'.boteam-transfer-'))
  try {
    const files:string[]=[]
    await stageFork(rpc,{threadId:session,cwd,signal},account.credentialSource!,stage,files)
    if (!current() || !files[0]) return
    for (const file of files.reverse()) {
      signal.throwIfAborted()
      if (!current()) return
      await publish(stage,home,file)
    }
    const forked=await inspect(target,signal,async destination=>{
      if (!current() || !await stopped(rpc,session,turn,cwd,session)) return
      const {thread}=await destination.request('thread/fork',{
        threadId:session,path:path.join(target.credentialSource!,files.at(-1)!),cwd,modelProvider:'openai',
        sandbox:'read-only',approvalPolicy:'never',deferGoalContinuation:true,excludeTurns:true,
      })
      if (!thread?.id || thread.id===session || thread.forkedFromId!==session || !current()) return
      await verifyFork(destination,{threadId:thread.id,parentId:session,home:target.credentialSource!,cwd})
      return {session:thread.id,source:target.credentialSource!,turn}
    })
    // Read from a new server. A fork may exist before its history is durable.
    if (forked && current() && await inspect(target,signal,server=>stopped(server,forked.session,turn,cwd,forked.session)))
      return forked
    return undefined
  } finally { await fs.rm(stage,{recursive:true,force:true}) }
}

export async function launchCodexTerminal(request:TerminalRequest, verify:(account:AgentAccount)=>Promise<void>):Promise<TerminalProgram> {
  const {account,cwd,signal,resumeLimit}=request
  const args=[...request.args]
  const program:TerminalProgram={command:account.bin,args,env:nativeEnv({CODEX_HOME:account.credentialSource})}
  if (resumeLimit) {
    const {session,source,turn}=resumeLimit
    if (!account.managed || source!==account.credentialSource ||
        !await inspect(account,signal,rpc=>stopped(rpc,session,turn,cwd,session)).catch(()=>false))
      throw new Error('Codex 终端历史已变化，请手动恢复会话。')
    args.push('resume',session,'Continue where you left off.')
  }
  if (!request.trackUsage || !account.managed || !account.credentialSource) return program
  const trace=await fs.mkdtemp(path.join(os.tmpdir(),'boteam-codex-terminal-'))
  const close=()=>fs.rm(trace,{recursive:true,force:true})
  const help=await execute(account.bin,['--help'],{env:nativeEnv({CODEX_HOME:trace}),cwd:trace,signal,
    timeout:2000,maxBuffer:128*1024,windowsHide:true}).catch(()=>null)
  if (!help?.stdout.includes('--no-daemon')) {
    await close()
    signal.throwIfAborted()
    return program
  }
  args.unshift('--no-daemon','-c','log_dir='+JSON.stringify(trace))
  program.close=close
  program.handoff=async(target,current)=>{
    if (target.provider!=='codex' || !target.managed || !target.credentialSource || target.identity===account.identity || !current()) return
    const candidates=await submissions(trace)
    if (!candidates.length || !current()) return
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(12000)])
    return inspect(account,timeout,async rpc=>{
      for (const [session,turn] of candidates) {
        // Auxiliary title requests can also appear in the trace. They do
        // not have a persistent CLI thread of their own.
        if (!current()) return
        const verified=await stopped(rpc,session,turn,cwd,resumeLimit?.session).catch(()=>undefined)
        if (verified===undefined) continue
        if (!verified) return
        await verify(target)
        if (!current()) return
        return forkTerminal(rpc,request,target,session,turn,current,timeout)
      }
      return undefined
    })
  }
  return program
}
