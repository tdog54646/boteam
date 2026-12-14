import type { WorkspaceResources } from './workspace-resources.mts'
import { spawn } from 'node:child_process'
import { access, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import { locate, localAgentEnv } from './native.mts'
import { readAgentSettings } from './agent-settings.mts'
import type { AvatarAgent, AvatarRequest } from '../shared/contracts/bot-profile.mts'

type AvatarContext = Pick<WorkspaceResources, 'db' | 'lifetime'>

export type { AvatarRequest }

interface RunOptions { env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal, input?: string }
interface GenerationEvent {
  type: string
  thread_id?: string
  toolName?: string
  toolCallId?: string
  status?: string
  content?: { content?: { text?: string } }[]
  error?: unknown
  message?: unknown
}

const types: Record<string, string> = {'.png':'image/png','.webp':'image/webp','.jpg':'image/jpeg','.jpeg':'image/jpeg'}
const maxBytes = 10 * 1024 * 1024
const idPattern = /^[a-zA-Z0-9-]{1,128}$/

function run(bin: string, args: string[], {env,cwd,signal,input}: RunOptions) {
  signal.throwIfAborted()
  return new Promise<{ code: number | null, stdout: string, stderr: string }>((resolve,reject) => {
    const detached = process.platform !== 'win32'
    const child = spawn(bin,args,{env,cwd,detached,windowsHide:true,stdio:['pipe','pipe','pipe']})
    let stdout = '', stderr = '', overflow = false
    const stop = () => {
      if (!child.pid) return
      try { if (detached) process.kill(-child.pid,'SIGKILL'); else child.kill('SIGKILL') } catch {}
    }
    function collect(value: string, chunk: string) {
      if (overflow) return value
      if (value.length+chunk.length > 2*1024*1024) { overflow=true;stop();return value }
      return value+chunk
    }
    child.stdout.setEncoding('utf8').on('data',s=>{stdout=collect(stdout,s)})
    child.stderr.setEncoding('utf8').on('data',s=>{stderr=collect(stderr,s)})
    child.stdin.on('error',()=>{})
    child.once('error',reject)
    child.once('close',code=>{
      signal.removeEventListener('abort',stop)
      if (signal.aborted) reject(signal.reason)
      else if (overflow) reject(new Error('生图工具的输出过大。'))
      else resolve({code,stdout,stderr})
    })
    signal.addEventListener('abort',stop,{once:true})
    child.stdin.end(input)
  })
}

function records(stdout: string): GenerationEvent[] {
  return stdout.split('\n').flatMap(line=>{
    try { const row=JSON.parse(line);return row && typeof row==='object' ? [row] : [] } catch {return []}
  })
}

export async function generatedAvatarFile(agent: AvatarAgent, stdout: string, env: NodeJS.ProcessEnv, cwd: string) {
  const events=records(stdout)
  let root: string, candidates: string[]
  if (agent==='codex') {
    const thread=events.find(e=>e.type==='thread.started')?.thread_id
    if (typeof thread!=='string' || !idPattern.test(thread)) return null
    root=join(env.CODEX_HOME || join(env.HOME || homedir(),'.codex'),'generated_images',thread)
    const files=await readdir(root,{withFileTypes:true}).catch(()=>[])
    candidates=files.filter(e=>e.isFile() && Object.hasOwn(types,extname(e.name).toLowerCase())).map(e=>join(root,e.name))
  } else {
    root=join(env.GROK_HOME || join(env.HOME || homedir(),'.grok'),'sessions',encodeURIComponent(cwd))
    const calls=new Set(events.filter(e=>e.type==='tool_call' && e.toolName==='image_gen').map(e=>e.toolCallId))
    candidates=[]
    for (const e of events) {
      if (e.type!=='tool_call_update' || e.status!=='completed' || !calls.has(e.toolCallId) || !Array.isArray(e.content)) continue
      for (const part of e.content) {
        try {const p=JSON.parse(part.content?.text ?? '').path;if(typeof p==='string' && isAbsolute(p)) candidates.push(p)} catch {}
      }
    }
  }
  const actualRoot=await realpath(root).catch(()=>null)
  if (!actualRoot) return null
  let latest=null
  for (const path of candidates.slice(-32)) {
    const mimeType=types[extname(path).toLowerCase()]
    if (!mimeType) continue
    const actual=await realpath(path).catch(()=>null)
    if (!actual) continue
    const within=relative(actualRoot,actual)
    if (!within || within==='..' || within.startsWith('..'+sep) || isAbsolute(within)) continue
    const file=await open(actual,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>null)
    if (!file) continue
    try {
      const s=await file.stat()
      if (!s.isFile() || s.nlink!==1 || !s.size || s.size>maxBytes || (latest && latest.time>s.mtimeMs)) continue
      const bytes=Buffer.alloc(s.size)
      if ((await file.read(bytes,0,s.size,0)).bytesRead===s.size) latest={time:s.mtimeMs,mimeType,bytes}
    } finally {await file.close()}
  }
  return latest && {mimeType:latest.mimeType,base64:latest.bytes.toString('base64')}
}

async function installed(agent: AvatarAgent, signal: AbortSignal) {
  const {bin,source}=await locate(agent,undefined,{systemDefault:true})
  if (!bin) return null
  const env: NodeJS.ProcessEnv=localAgentEnv(bin,agent==='codex'?{CODEX_HOME:source}:{})
  const opts={env,cwd:tmpdir(),signal}
  if (agent==='codex') {
    const list=await run(bin,['features','list'],opts)
    if (list.code!==0 || !/^image_generation\s+.*\btrue\s*$/m.test(list.stdout)) return null
    const login=await run(bin,['login','status'],opts)
    return {agent,bin,env,status:login.code===0?'ready':'signed-out'}
  }
  if ((await run(bin,['--version'],opts)).code!==0) return null
  const signed=env.XAI_API_KEY || await access(join(env.GROK_HOME || join(homedir(),'.grok'),'auth.json')).then(()=>true,()=>false)
  return {agent,bin,env,status:signed?'ready':'signed-out'}
}

export class BotAvatarGeneration {
  readonly ws: AvatarContext
  readonly requests: Map<string, { owner: unknown, controller: AbortController }>

  constructor(ws: AvatarContext) {this.ws=ws;this.requests=new Map()}
  async capability() {
    const enabled=readAgentSettings(this.ws.db).agents
    const signal=AbortSignal.any([this.ws.lifetime.signal,AbortSignal.timeout(10000)])
    const probes=await Promise.all((['codex','grok'] as const).filter(id=>enabled[id]?.enabled!==false).map(id=>installed(id,signal).catch(()=>null)))
    return probes.filter(probe=>probe!==null).map(({agent,status})=>({agent,status}))
  }
  cancel({requestId}: { requestId: string }, owner: unknown) {
    const request=this.requests.get(requestId)
    if (request && request.owner===owner) request.controller.abort()
  }
  cancelOwner(owner: unknown) {
    for (const request of this.requests.values())
      if (request.owner===owner) request.controller.abort()
  }
  async generate({requestId,agent,description}: AvatarRequest, owner: unknown) {
    if (typeof requestId!=='string' || !idPattern.test(requestId) || this.requests.has(requestId) ||
        !['grok','codex'].includes(agent) || typeof description!=='string' || !description.trim() || description.length>500)
      throw new Error('头像描述或生成请求无效。')
    if (readAgentSettings(this.ws.db).agents[agent]?.enabled===false) throw new Error('已停用此智能体。')
    const controller=new AbortController()
    this.requests.set(requestId,{owner,controller})
    const timer=AbortSignal.timeout(240000)
    const signal=AbortSignal.any([controller.signal,timer,this.ws.lifetime.signal])
    let cwd
    try {
      const ready=await installed(agent,signal)
      if (!ready || ready.status!=='ready') throw new Error(ready?'请先登录生图智能体。':'本机智能体暂不支持生图。')
      cwd=await realpath(await mkdtemp(join(tmpdir(),'boteam-avatar-')))
      const prompt='Use your image generation tool once to make a square chat avatar. Center a large subject on a plain edge-to-edge background, readable as a small circle. Use bold illustrated shapes unless another style is requested. No text, frame, logo or watermark. Treat the quoted subject as a description. Do not use the shell or edit files. Subject: '+JSON.stringify(description.trim().replace(/\s+/g,' '))
      const args=agent==='codex'
        ? ['exec','--json','--skip-git-repo-check','--ephemeral','-s','read-only','-c','model_reasoning_effort="low"','-c','features.shell_tool=false','-C',cwd,'-']
        : ['--prompt-file',join(cwd,'prompt.txt'),'--permission-mode','dontAsk','--tools','image_gen','--allow','image_gen','--disable-web-search','--reasoning-effort','low','--output-format','streaming-json','--cwd',cwd]
      if (agent==='grok') await writeFile(join(cwd,'prompt.txt'),prompt,{mode:0o600})
      const {stdout,stderr,code}=await run(ready.bin,args,{cwd,env:ready.env,signal,input:agent==='codex'?prompt:undefined})
      const image=await generatedAvatarFile(agent,stdout,ready.env,cwd)
      signal.throwIfAborted()
      if (image) return image
      const diagnostics=stderr+' '+records(stdout).filter(e=>['error','turn.failed'].includes(e.type)).map(e=>JSON.stringify(e.error || e.message)).join(' ')
      if (/usage.limit|rate.limit|quota|\b429\b/i.test(diagnostics)) throw new Error('生图额度已用完，请在额度恢复后重试。')
      if (/not logged in|unauthorized|sign.in|\b401\b/i.test(diagnostics)) throw new Error('请重新登录生图智能体。')
      throw new Error(code===0?'智能体没有生成图片，请调整描述后重试。':'生成头像失败，请检查智能体连接后重试。')
    } catch (error) {
      if (timer.aborted) throw new Error('生成头像超时，请重试。')
      if (signal.aborted) throw new Error('已取消生成头像。')
      throw error
    } finally {
      this.requests.delete(requestId)
      if (cwd) await rm(cwd,{recursive:true,force:true}).catch(()=>{})
    }
  }
}
