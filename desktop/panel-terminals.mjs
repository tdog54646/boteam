import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { createRequire } from 'node:module'
import { nativeEnv } from './native.mjs'

const require = createRequire(import.meta.url)
const historyLimit = 512 * 1024
function dimensions({ cols = 80, rows = 24 }) {
  if (![cols, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 2048))
    throw new Error('终端尺寸无效。')
  return { cols, rows }
}

function stopSession(session) {
  session.close?.()
  if (session.exited || session.stopTimer) return
  const { child } = session
  if (!session.retained || process.platform === 'win32') return child.kill()
  function signal(groupSignal) {
    try { process.kill(-child.pid, groupSignal) }
    catch { child.kill(groupSignal) }
  }
  signal('SIGTERM')
  session.stopTimer = setTimeout(() => signal('SIGKILL'), 1000).unref()
}

export class PanelTerminals {
  sessions = new Map()
  generation = 0
  pendingStarts = new Map()

  async openAgent(scope, launch) {
    const opening = this.pendingStarts.get(scope)
    if (opening) return opening
    const pending = launch()
    this.pendingStarts.set(scope,pending)
    try { return await pending }
    finally { if (this.pendingStarts.get(scope) === pending) this.pendingStarts.delete(scope) }
  }

  retained(scope, restart) {
    for (const [id,session] of this.sessions) {
      if (session.scope===scope && session.retained && (!session.exited || !restart))
        return {id,cwd:session.cwd}
    }
  }

  start(scope, cwd, options, program) {
    let replaceId
    if (program?.retain) {
      for (const [id, session] of this.sessions) {
        if (session.scope !== scope || !session.retained) continue
        if (!session.exited || !options.restart) {
          program.onExit?.()
          program.close?.()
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
    const env = { ...(program?.env || nativeEnv()), TERM:'xterm-256color', COLORTERM:'truecolor' }
    const windows = process.platform === 'win32'
    const shell = windows ? 'powershell.exe' : isAbsolute(env.SHELL || '') ? env.SHELL : '/bin/sh'
    const child = require('node-pty').spawn(program?.command || shell, program?.args || (windows ? ['-NoLogo'] : ['-l']), {
      cwd, env, name: env.TERM, ...dimensions(options),
    })
    const id = randomUUID()
    const session = { child, scope, cwd, close:program?.close, retained:Boolean(program?.retain), history: '', offset: 0, exited: false, code: null }
    if (replaceId) this.sessions.delete(replaceId)
    this.sessions.set(id, session)
    child.onData(data => {
      session.offset += data.length
      session.history = (session.history + data).slice(-historyLimit)
    })
    child.onExit(async ({ exitCode }) => {
      clearTimeout(session.stopTimer)
      session.close?.()
      try { await program?.onExit?.() } finally {
        session.exited = true
        session.code = exitCode
      }
    })
    return { id, cwd }
  }

  handle(method, scope, p) {
    const session = this.sessions.get(p.id)
    if (!session || session.scope !== scope) throw new Error('终端会话已关闭。')
    if (method === 'panelTerminalRead') {
      const from = Math.max(0, Number(p.offset) || 0) - (session.offset - session.history.length)
      return { output: session.history.slice(Math.max(0, from)), offset: session.offset,
        exited: session.exited, code: session.code }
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
    if (session.exited) throw new Error('终端会话已退出。')
    if (method === 'panelTerminalResize') {
      const { cols, rows } = dimensions(p)
      return session.child.resize(cols, rows)
    }
    if (method === 'panelTerminalInterrupt') return session.child.write('\x03')
    if (typeof p.input !== 'string' || p.input.length > 1024 * 1024) throw new Error('终端输入过长。')
    session.child.write(p.input)
  }

  close() {
    this.generation++
    this.pendingStarts.clear()
    for (const session of this.sessions.values()) stopSession(session)
    this.sessions.clear()
  }
  closeChat(chatId, { retainedOnly = false } = {}) {
    for (const [id, session] of this.sessions) {
      if ((retainedOnly && !session.retained) || JSON.parse(session.scope)[0] !== chatId) continue
      this.sessions.delete(id)
      stopSession(session)
    }
  }
  hasLiveChat(chatId) {
    return Array.from(this.sessions.values()).some(session => !session.exited && JSON.parse(session.scope)[0] === chatId)
  }
}
