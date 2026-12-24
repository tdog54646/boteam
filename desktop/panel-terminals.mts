import type { IPty } from 'node-pty'
import type { TerminalSize, TerminalStart, TerminalAction, TerminalSession as SessionRef, TerminalCommands, TerminalOperation } from '../shared/panel-commands.mts'
import type { TerminalProgram } from './adapters/types.mts'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createRequire } from 'node:module'
import { nativeEnv } from './native.mts'

export interface PanelProgram extends TerminalProgram {
  onExit?: (code?:number) => unknown
  onReady?: (restart: (resume?:TerminalContinuation) => void, notice:(message:string)=>void) => void
  onInput?: () => void
  onOutput?: (data:string) => void
  retain?: boolean
}
// A continuation stays in the main process. A renderer can request a restart,
// but it cannot supply a session path, account or command-line arguments.
export interface TerminalContinuation {
  provider:string
  accountId:string|null
  cwd:string
  source:string
  session:string
  turn?:string
  automatic:boolean
}
interface TerminalSession {
  child: IPty | null
  scope: string
  cwd: string
  close?: (() => unknown) | null
  retained: boolean
  history: string
  offset: number
  exited: boolean
  code: number | null
  stopping?: boolean
  restart?: boolean
  resume?: TerminalContinuation
  accountNotice?: string
  onInput?: () => void
  stopTimer?: NodeJS.Timeout
  disconnected?: Promise<void>
}

const require = createRequire(import.meta.url)
const historyLimit = 512 * 1024
function dimensions({ cols = 80, rows = 24 }: TerminalSize) {
  if (![cols, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 2048))
    throw new Error('终端尺寸无效。')
  return { cols, rows }
}

async function cleanup(action?: (() => unknown) | null) {
  try { await action?.() }
  catch { console.warn('终端清理未完成。') }
}

// A stop request and the PTY exit event can arrive in either order. Disconnect
// once, and release the transcript lock only after the process has exited.
function disconnect(session: TerminalSession) {
  return session.disconnected ??= cleanup(session.close)
}

export function releaseTerminalProgram(program?: Pick<PanelProgram,'close' | 'onExit'> | null) {
  return Promise.all([cleanup(program?.close), cleanup(program?.onExit)])
}

function stopSession(session: TerminalSession) {
  if (!session.child || session.stopping) return
  session.stopping = true
  void disconnect(session)
  const { child } = session
  if (!session.retained || process.platform === 'win32') return child.kill()
  function signal(groupSignal: NodeJS.Signals) {
    try { process.kill(-child.pid, groupSignal) }
    catch { child.kill(groupSignal) }
  }
  signal('SIGTERM')
  if (session.child) session.stopTimer = setTimeout(() => signal('SIGKILL'), 1000).unref()
}

export class PanelTerminals {
  readonly sessions = new Map<string, TerminalSession>()
  generation = 0
  readonly pendingStarts = new Map<string, Promise<SessionRef>>()

  async openAgent(scope: string, launch: () => Promise<SessionRef>) {
    const opening = this.pendingStarts.get(scope)
    if (opening) return opening
    const pending = launch()
    this.pendingStarts.set(scope,pending)
    try { return await pending }
    finally { if (this.pendingStarts.get(scope) === pending) this.pendingStarts.delete(scope) }
  }

  retained(scope: string, restart?: boolean) {
    for (const [id,session] of this.sessions) {
      if (session.scope===scope && session.retained && (!session.exited || !restart))
        return {id,cwd:session.cwd}
    }
    return undefined
  }

  continuation(scope:string) {
    for (const session of this.sessions.values())
      if (session.scope===scope && session.retained && session.exited && session.restart) return session.resume
    return undefined
  }

  rejectContinuation(scope:string,attempt:TerminalContinuation) {
    for (const session of this.sessions.values()) {
      if (session.scope!==scope || !session.exited || session.resume!==attempt) continue
      session.resume=undefined
      session.restart=false
    }
  }

  start(scope: string, cwd: string, options: TerminalStart, program?: PanelProgram) {
    let replaceId
    if (program?.retain) {
      for (const [id, session] of this.sessions) {
        if (session.scope !== scope || !session.retained) continue
        if (!session.exited || !options.restart) {
          void releaseTerminalProgram(program)
          return { id, cwd:session.cwd }
        }
        replaceId = id
        break
      }
    }
    if (this.sessions.size >= 32 && !replaceId) {
      for (const [id, session] of this.sessions) {
        if (session.retained && session.exited) { replaceId = id; break }
      }
      if (!replaceId) throw new Error('请先关闭一个终端标签。')
    }
    const env: NodeJS.ProcessEnv = { ...(program?.env || nativeEnv()), TERM:'xterm-256color', COLORTERM:'truecolor' }
    const windows = process.platform === 'win32'
    const shell = windows ? 'powershell.exe' : env.SHELL && isAbsolute(env.SHELL) ? env.SHELL : '/bin/sh'
    const pty: typeof import('node-pty') = require('node-pty')
    const child = pty.spawn(program?.command || shell, program?.args || (windows ? ['-NoLogo'] : ['-l']), {
      cwd, env, name: env.TERM, ...dimensions(options),
    })
    const id = randomUUID()
    const session: TerminalSession = { child, scope, cwd, close:program?.close, retained:Boolean(program?.retain), history: '', offset: 0, exited: false, code: null }
    if (replaceId) this.sessions.delete(replaceId)
    this.sessions.set(id, session)
    session.onInput = program?.onInput
    program?.onReady?.(resume=>{
      if (!session.child || session.stopping || this.sessions.get(id)!==session) return
      session.resume = resume
      session.restart = true
      stopSession(session)
    }, message=>{ session.accountNotice = message })
    child.onData(data => {
      if (!session.stopping) program?.onOutput?.(data)
      session.offset += data.length
      session.history = (session.history + data).slice(-historyLimit)
    })
    child.onExit(async ({ exitCode }) => {
      if (!session.child) return
      session.child = null
      clearTimeout(session.stopTimer)
      await Promise.all([disconnect(session), cleanup(()=>program?.onExit?.(session.stopping ? undefined : exitCode))])
      session.close = null
      session.onInput = undefined
      session.exited = true
      session.code = exitCode
    })
    return { id, cwd }
  }

  handle<K extends TerminalOperation>(method: K, scope: string, payload: TerminalCommands[NoInfer<K>]): import('../shared/panel-commands.mts').TerminalOutput | void
  handle(...[method, scope, p]: TerminalAction) {
    const session = this.sessions.get(p.id)
    if (!session || session.scope !== scope) throw new Error('终端会话已关闭。')
    if (method === 'panelTerminalRead') {
      const from = Math.max(0, Number(p.offset) || 0) - (session.offset - session.history.length)
      return { output: session.history.slice(Math.max(0, from)), offset: session.offset,
        exited: session.exited, code: session.code,
        ...(session.exited && session.restart && {restart:true}),
        ...(session.accountNotice && {accountNotice:session.accountNotice}) }
    }
    if (method === 'panelTerminalClose') {
      this.sessions.delete(p.id)
      stopSession(session)
      return
    }
    if (method === 'panelTerminalStop') {
      if (!session.retained) throw new Error('请选择智能体终端。')
      stopSession(session)
      return
    }
    if (!session.child || session.stopping) throw new Error('终端会话已退出。')
    if (method === 'panelTerminalResize') {
      const { cols, rows } = dimensions(p)
      return session.child.resize(cols, rows)
    }
    if (method === 'panelTerminalInterrupt') return session.child.write('\x03')
    if (typeof p.input !== 'string' || p.input.length > 1024 * 1024) throw new Error('终端输入过长。')
    session.onInput?.()
    session.child.write(p.input)
  }

  close() {
    this.generation++
    this.pendingStarts.clear()
    for (const session of this.sessions.values()) stopSession(session)
    this.sessions.clear()
  }
  closeChat(chatId: string, { retainedOnly = false } = {}) {
    for (const [id, session] of this.sessions) {
      if ((retainedOnly && !session.retained) || JSON.parse(session.scope)[0] !== chatId) continue
      this.sessions.delete(id)
      stopSession(session)
    }
  }
  hasLiveChat(chatId: string) {
    return Array.from(this.sessions.values()).some(session => !session.exited && JSON.parse(session.scope)[0] === chatId)
  }
}
