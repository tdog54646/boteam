import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { delimiter, dirname } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { agentCatalog, agentsById, agentUpdater } from './agent-catalog.mjs'
import { installationCommand } from './agent-terminal.mjs'
import { probeAgentVersion } from './agent-versions.mjs'
import { redact } from './native.mjs'

const logLimit = 64 * 1024
const unknownVersion = {installed:null, latest:null, available:null}
const versionTTL = 15 * 60_000
const retryTTL = 60_000

// One job per CLI executable, shared by every renderer and agent profile.
export class AgentUpdates {
  constructor({locate, notify, probe = probeAgentVersion}) {
    this.locate = locate
    this.notify = notify
    this.probe = probe
    this.jobs = new Map()
    this.versions = new Map()
    this.versionQueue = []
    this.versionWorkers = new Set()
    this.lifetime = new AbortController()
    this.closed = false
  }

  get busy() {
    return [...this.jobs.values()].some(job => job.state.status === 'running')
  }

  snapshot() {
    return Object.fromEntries([...this.jobs].map(([command, job]) => [command, {...job.state}]))
  }

  versionSnapshot() {
    return Object.fromEntries([...this.versions].map(([command, entry]) => [command, {...entry.state}]))
  }

  async measure(agent) {
    const { signal } = this.lifetime
    signal.throwIfAborted()
    const {bin} = await this.locate(agent.id)
    signal.throwIfAborted()
    if (!bin) return {bin:null, version:unknownVersion}
    const version = await this.probe(agent, bin, {signal})
    signal.throwIfAborted()
    return {bin, version}
  }

  checkVersions({providers = agentCatalog.filter(agent => agent.update).map(agent => agent.id), force = false} = {}) {
    if (this.closed) throw new Error('应用正在关闭。')
    if (typeof force !== 'boolean' || !Array.isArray(providers) || providers.length > agentCatalog.length ||
      providers.some(id => typeof id !== 'string' || !Object.hasOwn(agentsById, id))) throw new Error('版本检测参数无效。')
    const agents = new Set(providers.map(agentUpdater).filter(Boolean))
    for (const agent of agents) {
      if (this.jobs.get(agent.command)?.state.status === 'running') continue
      this.queueVersion(agent, force)
    }
    return this.versionSnapshot()
  }

  queueVersion(agent, force) {
    const last = this.versions.get(agent.command)
    // The user may have installed the offered update in another terminal while Settings was closed.
    if (last?.state.checking || (!force && last?.state.available !== true && last?.expires > Date.now())) return
    this.versions.set(agent.command, {state:{...unknownVersion, checking:true}})
    this.versionQueue.push(agent)
    this.notify()
    this.pumpVersions()
  }

  pumpVersions() {
    while (this.versionQueue.length && this.versionWorkers.size < 3) {
      const worker = this.runVersionQueue()
      this.versionWorkers.add(worker)
      worker.finally(() => {
        this.versionWorkers.delete(worker)
        this.pumpVersions()
      })
    }
  }

  async runVersionQueue() {
    while (!this.closed && this.versionQueue.length) {
      const agent = this.versionQueue.shift()
      let version = unknownVersion
      try { ({version} = await this.measure(agent)) }
      catch { /* Offline, missing CLI or an unavailable version source. */ }
      if (this.closed) return
      const {installed, latest, available} = version
      this.versions.set(agent.command, {
        state:{installed, latest, available, checking:false},
        expires:Date.now() + (available == null ? retryTTL : versionTTL),
      })
      this.notify()
    }
  }

  read(provider) {
    const job = this.jobs.get(agentUpdater(provider)?.command)
    return job ? {...job.state, log:redact(stripVTControlCharacters(job.output))} : null
  }

  start(provider) {
    if (this.closed) throw new Error('应用正在关闭。')
    const agent = agentUpdater(provider)
    if (!agent) throw new Error('此智能体没有可用的更新命令。')
    const current = this.jobs.get(agent.command)
    if (current?.state.status === 'running') return {...current.state}
    if (this.versions.get(agent.command)?.state.available !== true)
      throw new Error('未检测到可更新的版本，请刷新后再试。')
    const job = {state:{id:randomUUID(), status:'running', code:null, error:null}, output:'', child:null}
    this.jobs.set(agent.command, job)
    job.finished = this.run(agent, job)
    this.notify()
    return {...job.state}
  }

  async run(agent, job) {
    try {
      // An external package manager or another app may have changed the CLI since the row was last shown.
      const {bin, version} = await this.measure(agent)
      this.lifetime.signal.throwIfAborted()
      if (!bin || version.available !== true) throw new Error('未能确认有较新的可用版本，请刷新后再试。')
      const program = installationCommand(agent.id, 'update')
      const nativeAction = ['update', 'upgrade'].find(action => agent.update === agent.command + ' ' + action)
      const env = {...program.env, PATH:[dirname(bin), program.env.PATH].join(delimiter)}
      // The catalog owns both forms. For a native updater use the exact detected executable,
      // including user-managed installs and CLI aliases outside the login shell's search path.
      const child = spawn(nativeAction ? bin : program.command, nativeAction ? [nativeAction] : ['-o','pipefail','-c',agent.update], {
        cwd:program.cwd, env, stdio:['ignore','pipe','pipe'], detached:process.platform !== 'win32',
      })
      job.child = child
      const append = data => { job.output = (job.output + data).slice(-logLimit) }
      child.stdout.setEncoding('utf8').on('data', append)
      child.stderr.setEncoding('utf8').on('data', append)
      const {code, signal} = await new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => resolve({code, signal}))
      })
      job.state.code = code
      if (code !== 0) throw new Error(signal ? '更新进程已终止（' + signal + '）。' : '更新命令退出，退出码 ' + code + '。')
      job.state.status = 'success'
    } catch (error) {
      job.state.status = 'failed'
      job.state.error = redact(error.message || String(error))
    } finally {
      clearTimeout(job.killTimer)
      job.child = null
      if (!this.closed) this.queueVersion(agent, true)
    }
  }

  async close() {
    this.closed = true
    this.versionQueue.length = 0
    this.lifetime.abort()
    for (const job of this.jobs.values()) {
      const child = job.child
      if (!child?.pid || job.killTimer) continue
      const stop = signal => {
        try {
          if (process.platform === 'win32') child.kill(signal)
          else process.kill(-child.pid, signal)
        } catch {}
      }
      stop('SIGTERM')
      job.killTimer = setTimeout(() => stop('SIGKILL'), 1000).unref()
    }
    await Promise.all([...this.versionWorkers, ...[...this.jobs.values()].map(job => job.finished)])
  }
}
