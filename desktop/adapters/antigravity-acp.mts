import {
  readAcpFrame, type AcpCapabilities, type AcpError, type AcpMessage, type AcpRequest,
  type AcpResponses,
} from './acp-types.mts'
import type { LoginRequest } from './types.mts'
import { isRecord } from '../../shared/guards.mts'
import { spawn } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { devNull } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { closeServer, whenProcessClosed } from '../lifecycle.mts'
import { invocation, type AntigravityProfile } from './antigravity-profile.mts'
import { agyUsageStop } from './usage-limit-stop.mts'
import { inputWindowError } from './usage.mts'
import { antigravityLocationError, isAntigravityLocationRpcError } from '../../shared/antigravity-errors.mts'

function rpcError(error: AcpError, method: string, configId?: string) {
  if (isAntigravityLocationRpcError(error)) return antigravityLocationError()
  if (method === 'session/prompt') {
    const overflow = inputWindowError(error?.message)
    if (overflow) return overflow
    const stop=agyUsageStop([error?.message,error?.data?.details,error?.data?.message].filter(v=>typeof v==='string').join('\n'))
    if (stop) return stop
  }
  if (error?.code === -32000 || /authenticat|unauthorized|sign in/i.test(error?.message))
    return Object.assign(new Error('Antigravity 原生登录已失效，请重新授权。'), {
      code: 'AGY_AUTH_REQUIRED',
      authExpired: true,
    })
  if (/quota|limit|429|resource.exhausted/i.test(error?.message))
    return new Error('Antigravity 订阅额度或速率已达上限。')
  if (method === 'session/set_config_option' && configId === 'mode' && error?.code === -32602)
    return new Error('当前 Antigravity 会话未接受所选权限模式。请在频道管理或聊天输入框中更改操作权限后重试。')
  if (method === 'session/resume' && (
    error?.code === -32601 || (error?.code === -32603 && /load it with.*session\/load/i.test(error.message))
  ))
    return Object.assign(new Error('Antigravity 需要从本机历史载入此会话。'), { code: 'AGY_LOAD_REQUIRED' })
  if (/session|conversation|trajectory not found/i.test(error?.message))
    return new Error('无法恢复此 Antigravity 原生会话。')
  return new Error('Antigravity 原生请求失败，请检查 CLI 和账号状态。')
}

interface AcpOptions {
  cwd?: string
  textOnly?: boolean
  requestReview?: boolean
  skipPermissions?: boolean
  fullAccess?: boolean
  processPerSession?: boolean
}
interface PendingRequest {
  method: string
  configId?: string
  resolve: (result: unknown) => void
  reject: (error: unknown) => void
  timer?: NodeJS.Timeout
}

export async function withAcp<T>(
  profile: AntigravityProfile,
  signal: AbortSignal | undefined,
  handle: ((message: AcpMessage) => unknown) | null,
  work: (request: AcpRequest, capabilities: AcpCapabilities | undefined, drain: () => Promise<void>) => Promise<T>,
  options: AcpOptions = {},
) {
  signal?.throwIfAborted()
  const realCwd =
    typeof options.cwd === 'string' && options.cwd
      ? await realpath(options.cwd).catch(() => null)
      : null
  const skipPermissions = options.skipPermissions === true
  const acpArgs = [
    'acp',
    ...(!profile.systemDefault || options.textOnly ? ['--include-default-customizations=false'] : []),
    ...(options.textOnly ? ['--sandbox'] : []),
    ...(options.requestReview ? ['--settings', JSON.stringify({toolPermission:'request-review'})] : []),
    ...(options.processPerSession ? ['--process-per-session'] : []),
    '--disable-telemetry',
    '--log-file',
    devNull,
    ...(realCwd && realCwd !== profile.home ? ['--add-dir', realCwd] : []),
    ...(skipPermissions ? ['--dangerously-skip-permissions'] : []),
  ]
  const [command, ...argv] = invocation(profile, acpArgs, {
    ...(realCwd && (options.textOnly || (skipPermissions && !options.fullAccess)) ? { workspaceWriteRoot: realCwd } : {}),
  })
  const child = spawn(command, argv, {
    cwd: profile.home,
    env: profile.env,
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: process.platform !== 'win32',
  })
  const pending = new Map<number, PendingRequest>()
  let seq = 0,
    failure: unknown,
    completedTurn = false,
    events = Promise.resolve(),
    finished = false
  const kill = (sig: NodeJS.Signals) => {
    try {
      if (child.pid && !finished) {
        if (process.platform === 'win32') child.kill(sig)
        else process.kill(-child.pid, sig)
      }
    } catch {}
  }
  const fail = (error: unknown) => {
    if (failure) return
    failure = error
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    pending.clear()
    kill('SIGTERM')
  }
  const abort = () => fail(new Error('Antigravity 任务已停止。'))
  signal?.addEventListener('abort', abort, { once: true })
  const exited: Promise<void> = whenProcessClosed(child, () => {
    finished = true
    fail(new Error('Antigravity 原生进程已退出。'))
  })
  child.once('error', () => fail(new Error('无法启动 Antigravity CLI。')))
  child.stdin.on('error', () => fail(new Error('Antigravity 原生连接已断开。')))
  const write = (message: object) => {
    if (!failure) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('line', (line) => {
    let msg: ReturnType<typeof readAcpFrame>
    try {
      msg = readAcpFrame(line)
    } catch {
      fail(new Error('Antigravity 返回了无效的 ACP 消息。'))
      return
    }
    if ('method' in msg) {
      events = events
        .then(async () => {
          if (failure) return
          const result = await handle?.(msg)
          if (msg.id !== undefined)
            write(
              result === undefined
                ? {
                    id: msg.id,
                    error: {
                      code: -32601,
                      message: 'Unsupported client request',
                    },
                  }
                : { id: msg.id, result },
            )
        })
        .catch(fail)
      return
    }
    if (typeof msg.id !== 'number') return
    const waiter = pending.get(msg.id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    pending.delete(msg.id)
    if (msg.error) waiter.reject(rpcError(msg.error, waiter.method, waiter.configId))
    else if (waiter.method === 'session/load') {
      // ACP replays session/update before the load response. Finish processing
      // those frames while the task is still suppressing history and approvals.
      events.then(() => failure ? waiter.reject(failure) : waiter.resolve(msg.result), waiter.reject)
    } else {
      if (waiter.method === 'session/prompt' && isRecord(msg.result) && msg.result.stopReason === 'end_turn')
        completedTurn = true
      waiter.resolve(msg.result)
    }
  })
  function request<M extends keyof AcpResponses>(method: M, params: object, timeout?: number): Promise<AcpResponses[M]>
  function request(method: string, params: object, optionalTimeout?: number) {
    if (failure) return Promise.reject(failure)
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timeout = method === 'authenticate' ? 30 * 60_000 : 25_000
      const timer =
        method === 'session/prompt'
          ? undefined
          : setTimeout(() => {
            const error = new Error('Antigravity 原生请求超时。')
            if (optionalTimeout) { pending.delete(id); reject(error) } else fail(error)
          }, optionalTimeout || timeout)
      pending.set(id, { resolve, reject, timer, method, configId: isRecord(params) && typeof params.configId === 'string' ? params.configId : undefined })
      write({ id, method, params })
    })
  }
  // Work can drain queued notifications at an operation boundary. RPC
  // responses stay independent so an update handler can make requests.
  const drainEvents = async () => {
    await events
    if (failure) throw failure
  }
  try {
    const init = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'BoTeam', version: '0.1' },
    })
    if (
      init?.protocolVersion !== 1 ||
      init.agentInfo?.name !== 'Antigravity ACP Server' ||
      (!profile.systemDefault && !init.authMethods?.some(m=>m.id===(profile.method || 'oauth-personal')))
    )
      throw new Error('当前 Antigravity CLI 缺少官方 ACP 订阅支持。')
    if (profile.method==='gemini-api-key' || profile.method==='agent-platform')
      await request('authenticate',{methodId:profile.method})
    const value = await work(request, init.agentCapabilities, drainEvents)
    await drainEvents()
    return value
  } finally {
    signal?.removeEventListener('abort', abort)
    lines.close()
    child.stdin.end()
    // agy flushes the conversation archive asynchronously after the ACP client sends EOF.
    const grace = completedTurn && !failure && !options.textOnly ? 20_000 : 250
    const soft = setTimeout(() => kill('SIGTERM'), grace),
      hard = setTimeout(() => kill('SIGKILL'), grace + 1000)
    await exited
    clearTimeout(soft)
    clearTimeout(hard)
  }
}

function googleLoginUrl(input: string) {
  try {
    const url = new URL(input)
    const callback = new URL(url.searchParams.get('redirect_uri') ?? '')
    const localCallback = callback.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(callback.hostname) && callback.port &&
      !callback.username && !callback.password && callback.pathname === '/auth/callback'
    const auth = url.searchParams
    if (
      localCallback && url.origin === 'https://accounts.google.com' && !url.username && !url.password &&
      /^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname) && auth.get('response_type') === 'code' &&
      auth.get('code_challenge_method') === 'S256' && auth.get('code_challenge') && auth.get('state')
    ) return url.href
  } catch {}
  throw new Error('Antigravity 未提供有效的 Google 登录地址及本机回调。')
}

// Only the login process sees this PATH entry. Its "open" forwards the initial
// authorization URL to BoTeam. Google's callback and all credentials go directly to agy.
export async function authenticatePersonal(profile: AntigravityProfile, signal: AbortSignal | undefined, openUrl: LoginRequest['openUrl']) {
  signal?.throwIfAborted()
  if (typeof openUrl !== 'function') throw new Error('无法打开 Google 登录浏览器。')
  const dir = await mkdtemp('/tmp/boteam-agy-open-')
  const address = join(dir, 'browser.sock')
  const stop = new AbortController()
  const loginSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  const clients = new Set<Socket>()
  let launchError: unknown, opened = false
  const server = createServer((client) => {
    clients.add(client)
    client.on('error', () => client.destroy())
    client.on('close', () => clients.delete(client))
    client.setEncoding('utf8')
    let input = ''
    client.on('data', async (part) => {
      input += part
      try {
        if (input.length > 16_384) throw new Error('Antigravity 登录地址过长。')
        if (!input.includes('\n')) return
        if (!opened && !loginSignal.aborted) {
          opened = true
          const url = googleLoginUrl(input.trim())
          try {
            await openUrl(url)
          } catch {
            throw new Error('无法在默认浏览器中打开 Google 登录页。')
          }
        }
        client.end()
      } catch (error) {
        launchError = error
        stop.abort()
        client.destroy()
      }
    })
  })
  try {
    const opener = '#!/bin/sh\nprintf "%s\\n" "$1" | /usr/bin/nc -U "$BOTEAM_LOGIN_SOCKET"\n'
    await writeFile(join(dir, 'open'), opener, { mode: 0o700 })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(address, resolve)
    })
    const env = { ...profile.env, PATH: dir + ':' + profile.env.PATH, BOTEAM_LOGIN_SOCKET: address }
    await withAcp({ ...profile, env }, loginSignal, null, (request) =>
      request('authenticate', { methodId: profile.method || 'oauth-personal' }),
    )
  } catch (error) {
    throw launchError || error
  } finally {
    stop.abort()
    for (const client of clients) client.destroy()
    if (server.listening) await closeServer(server)
    await rm(dir, { recursive: true, force: true })
  }
}
