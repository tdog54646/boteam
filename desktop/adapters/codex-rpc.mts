import type { Awaitable, QuotaWindow } from './types.mts'
import type { CodexError, CodexEventParams, CodexMessage, CodexMethod, CodexParams, CodexReply } from './codex-types.mts'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { findPackageJSON } from 'node:module'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { localAgentEnv, nativeEnv } from '../native.mts'
import { whenProcessClosed } from '../lifecycle.mts'
import { codexFullInvocation } from '../codex-permissions.mts'
import { codexUsageStop } from './usage-limit-stop.mts'
import { inputWindowError } from './usage.mts'

const clientVersion: string = JSON.parse(readFileSync(findPackageJSON('.', import.meta.url)!, 'utf8')).version

export function nativeError(message: unknown, codexErrorInfo?: unknown, windows?: QuotaWindow[]): CodexError {
  const stopped = codexUsageStop(codexErrorInfo,message,windows)
  if (stopped) return stopped
  const overflow = inputWindowError(message, codexErrorInfo)
  if (overflow) return overflow
  const text = String(message || '')
  if (/quota|usage.limit|rate.limit|429|credits|usage_limit_reached/i.test(text))
    return new Error('Codex 订阅额度或速率已达上限，请稍后重试。')
  if (/unauthorized|401|authentication|re-?login|invalid.token|expired|refresh.token/i.test(text))
    return Object.assign(new Error('Codex 登录已失效，请重新授权该账号。'), { authExpired: true })
  if (/model.+(not supported|not found|unavailable)|unsupported.model/i.test(text))
    return new Error('此订阅当前无法使用配置的 Codex 模型。')
  if (/no rollout found|rollout (?:file )?(?:not found|does not exist)|^thread not found:/i.test(text))
    return new Error('Codex 找不到这段会话的本机历史。请检查当前原生账号与会话存储目录。')
  if (/method not found|unknown variant|invalid params|unknown field/i.test(text))
    return new Error('当前 Codex CLI 不支持所请求的方法或参数。')
  if (/network|connect|timeout|timed out|dns|disconnect/i.test(text))
    return new Error('Codex 连接失败，请检查网络后重试。')
  return new Error('Codex 没有完成本次请求，也没有返回可识别的错误原因。')
}

const notifications = new Set([
  'boteam/refreshRejected',
  'account/login/completed',
  'account/rateLimits/updated',
  'thread/started',
  'thread/tokenUsage/updated',
  'thread/name/updated',
  'model/rerouted',
  'thread/compacted',
  'thread/goal/updated',
  'thread/goal/cleared',
  'turn/started',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'item/agentMessage/delta',
  'item/started',
  'item/completed',
  'turn/completed',
  'error',
])

interface CodexRpcOptions {
  bin: string
  source: string
  signal?: AbortSignal
  managed?: boolean
  permissionMode?: string
  protectedPaths?: string[]
  readNativePolicy?: boolean
  systemDefault?: boolean
  sampleDirectory?: string
}

interface Completion<T> {
  resolve(value: T): void
  reject(error: Error): void
}
interface PendingCall extends Completion<unknown> {
  timeout: NodeJS.Timeout
  method: CodexMethod
}
interface IncomingMessage {
  id?: string | number
  method?: string
  params?: CodexEventParams
  error?: {code: number; message: string; data?: {codexErrorInfo?: unknown}}
  result?: unknown
}
type OutgoingMessage =
  | {id: number; method: CodexMethod; params: object}
  | {method: 'initialized'}
  | {id: string | number; result: object}
  | {id: string | number; error: {code: number; message: string}}

export class CodexRpc {
  #child
  #pending = new Map<number, PendingCall>()
  #events: CodexMessage[] = []
  #waiter?: Completion<CodexMessage>
  #failure?: Error
  #nextId = 1
  #signal
  #abort
  #closed = false
  #exited: Promise<void>

  constructor({ bin, source, signal, managed = false, permissionMode, protectedPaths, readNativePolicy = false, systemDefault = false, sampleDirectory }: CodexRpcOptions) {
    if (signal?.aborted) throw new Error('Codex 任务已停止。')
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      ...(sampleDirectory ? [
        '-c', 'sqlite_home=' + JSON.stringify(sampleDirectory),
        '-c', 'log_dir=' + JSON.stringify(sampleDirectory),
        '-c', 'features.hooks=false',
        '-c', 'features.plugins=false',
      ] : []),
      ...(readNativePolicy ? [] : [
        '-c', 'sandbox_workspace_write.network_access=false',
        '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
        '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
        '-c', 'sandbox_workspace_write.writable_roots=[]',
      ]),
      ...(systemDefault ? [] : ['-c',
      'forced_login_method="chatgpt"',
      '-c',
      'model_provider="openai"',
      '-c',
      'openai_base_url="https://chatgpt.com/backend-api/codex"',
      '-c',
      'chatgpt_base_url="https://chatgpt.com/backend-api/"',
      '-c',
      'cli_auth_credentials_store=' + (managed ? '"file"' : '"ephemeral"')]),
    ]
    this.#signal = signal
    const [command, commandArgs] =
      permissionMode === 'full'
        ? codexFullInvocation(bin, args, source, protectedPaths)
        : [bin, args] as const
    if (typeof command !== 'string' || !Array.isArray(commandArgs)) throw new Error('Codex 启动参数无效。')
    // The independent client identifies itself in initialize. A launcher such
    // as Codex Desktop can otherwise mark BoTeam's sessions as its own.
    const env: NodeJS.ProcessEnv = systemDefault ? localAgentEnv(bin,{CODEX_HOME:source}) : nativeEnv({
      CODEX_HOME: source,
      ...(permissionMode === 'full' && { CODEX_CA_CERTIFICATE: '/etc/ssl/cert.pem' }),
    })
    if (sampleDirectory) env.CODEX_SQLITE_HOME = sampleDirectory
    delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
    this.#child = spawn(command, commandArgs, {
      cwd: systemDefault ? tmpdir() : source,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    this.#abort = () => this.close()
    signal?.addEventListener('abort', this.#abort, { once: true })
    this.#child.once('error', () =>
      this.#fail(new Error('无法启动 Codex CLI，请检查安装和执行权限。')),
    )
    this.#exited = whenProcessClosed(this.#child, () => {
      this.#closed = true
      signal?.removeEventListener('abort', this.#abort)
      this.#fail(new Error('Codex 原生进程已退出，任务已停止。'))
    })
    this.#child.stdin.on('error', () => this.#fail(new Error('Codex 原生连接已断开。')))
    const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity })
    lines.on('line', (line) => {
      let msg: IncomingMessage
      try {
        msg = JSON.parse(line)
      } catch {
        this.close(new Error('Codex 返回了无法识别的原生协议数据。'))
        return
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) ||
          (msg.method !== undefined && typeof msg.method !== 'string') ||
          (msg.id !== undefined && typeof msg.id !== 'string' && typeof msg.id !== 'number')) {
        this.close(new Error('Codex 返回了无效的原生协议消息。'))
        return
      }
      if (msg.method) {
        let event: CodexMessage = {...msg, method: msg.method, params: msg.params || {}}
        // A refresh may arrive while another request is awaiting its reply.
        if (msg.method === 'account/chatgptAuthTokens/refresh' && msg.id !== undefined) {
          if (this.#failure) return
          this.unsupported(msg.id)
          event = { method: 'boteam/refreshRejected', params: {} }
        }
        if (event.id === undefined && !notifications.has(event.method)) return
        if (this.#waiter) {
          this.#waiter.resolve(event)
          this.#waiter = undefined
        } else if (!this.#failure) this.#events.push(event)
        return
      }
      if (typeof msg.id !== 'number') return
      const p = this.#pending.get(msg.id)
      if (!p) return
      this.#pending.delete(msg.id)
      clearTimeout(p.timeout)
      if (msg.error) {
        const writer = msg.error.code === -32600 && p.method === 'thread/resume' &&
          /^thread ([0-9a-f-]{36}) already has an active writer$/i.exec(msg.error.message)
        const unavailable = msg.error.code === -32600 && ['thread/goal/get','thread/resume'].includes(p.method) &&
          /^(?:thread not found: ([0-9a-f-]{36})$|session ([0-9a-f-]{36}) is archived\.)/i.exec(msg.error.message)
        let error: CodexError
        if (unavailable) {
          error = new Error('Codex 找不到可继续运行的原生会话。请检查该会话的历史是否仍然存在。')
          error.unavailableThreadId = unavailable[1] || unavailable[2]
        } else if (writer) {
          error = new Error('此 Codex 会话正在另一个进程中打开。请在该进程释放会话后重试。')
          error.writerThreadId = writer[1]
        } else {
          error = nativeError(msg.error.message, msg.error.data?.codexErrorInfo)
          if (Number.isSafeInteger(msg.error.code) && /没有返回可识别|不支持所请求/.test(error.message))
            error.message += '（'+p.method+'，RPC '+msg.error.code+'）'
        }
        const unknown =
          msg.error.code === -32600 &&
          String(msg.error.message).startsWith(
            'Invalid request: unknown variant `' + p.method + '`,',
          )
        error.rpcCode = unknown ? -32601 : msg.error.code
        if ([-32600,-32602].includes(msg.error.code) &&
            ['thread/start','thread/resume','thread/fork'].includes(p.method) &&
            /(?:unknown (?:field|setting)|unsupported (?:field|setting|configuration))[^\n]{0,50}\bmcp_servers(?:\.boteam)?\b/i.test(String(msg.error.message)))
          error.mcpConfigUnsupported = true
        error.goalsDisabled =
          msg.error.code === -32600 && msg.error.message === 'goals feature is disabled'
        p.reject(error)
      } else p.resolve(msg.result)
    })
  }

  #fail(err: Error) {
    if (this.#failure) return
    this.#failure = err
    for (const p of this.#pending.values()) {
      clearTimeout(p.timeout)
      p.reject(err)
    }
    this.#pending.clear()
    this.#waiter?.reject(err)
    this.#waiter = undefined
  }

  send(msg: OutgoingMessage) {
    if (this.#failure) throw this.#failure
    this.#child.stdin.write(JSON.stringify(msg) + '\n')
  }

  request<M extends CodexMethod>(method: M, params: CodexParams<M>, optionalTimeout?: number): Promise<CodexReply<M>>
  request(method: CodexMethod, params: object, optionalTimeout?: number): Promise<unknown> {
    if (this.#failure) return Promise.reject(this.#failure)
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const error: CodexError = new Error('Codex 原生请求超时（'+method+'），请重试。')
        error.code = 'CODEX_RPC_TIMEOUT'
        if (optionalTimeout) {
          this.#pending.delete(id)
          reject(error)
        } else this.close(error)
      }, optionalTimeout || 45_000)
      this.#pending.set(id, { resolve, reject, timeout, method })
      this.send({ id, method, params })
    })
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: { name: 'boteam', title: 'BoTeam', version: clientVersion },
      capabilities: { experimentalApi: true },
    })
    this.send({ method: 'initialized' })
  }

  next(): Promise<CodexMessage> {
    const event = this.#events.shift()
    if (event) return Promise.resolve(event)
    if (this.#failure) return Promise.reject(this.#failure)
    return new Promise((resolve, reject) => {
      this.#waiter = { resolve, reject }
    })
  }

  async decision<A, R>(approve: (input: A) => Awaitable<R>, details: A) {
    if (this.#failure) throw this.#failure
    // A dead child can no longer consume a decision. Release the pending UI approval immediately.
    return await Promise.race([
      approve(details),
      this.#exited.then(() => {
        throw this.#failure
      }),
    ])
  }

  unsupported(id: string | number) {
    this.send({ id, error: { code: -32601, message: 'Unsupported client request' } })
  }

  close(err = new Error('Codex 任务已停止。')) {
    this.#fail(err)
    if (this.#closed) return this.#exited
    this.#closed = true
    this.#signal?.removeEventListener('abort', this.#abort)
    const child = this.#child
    const kill = (sig: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch {
        /* An exited process needs no signal. */
      }
    }
    child.stdin.end()
    kill('SIGTERM')
    const timer = setTimeout(() => kill('SIGKILL'), 1000)
    timer.unref()
    child.once('close', () => clearTimeout(timer))
    return this.#exited
  }
}
