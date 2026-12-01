import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { delimiter, dirname } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { agentUpdater } from './agent-catalog.mjs'
import { installationCommand } from './agent-terminal.mjs'
import { redact } from './native.mjs'

const logLimit = 64 * 1024

// One job per CLI executable, shared by every renderer and agent profile.
export class AgentUpdates {
  constructor({locate, notify}) {
    this.locate = locate
    this.notify = notify
    this.jobs = new Map()
    this.closed = false
  }

  get busy() {
    return [...this.jobs.values()].some(job => job.state.status === 'running')
  }

  snapshot() {
    return Object.fromEntries([...this.jobs].map(([command, job]) => [command, {...job.state}]))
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
    const job = {state:{id:randomUUID(), status:'running', code:null, error:null}, output:'', child:null}
    this.jobs.set(agent.command, job)
    job.finished = this.run(agent, job)
    this.notify()
    return {...job.state}
  }

  async run(agent, job) {
    try {
      const {bin} = await this.locate(agent.id)
      if (this.closed) throw new Error('应用已关闭。')
      if (!bin) throw new Error(agent.label + ' 的 CLI 未安装。')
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
      this.notify()
    }
  }

  async close() {
    this.closed = true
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
    await Promise.all([...this.jobs.values()].map(job => job.finished))
  }
}
