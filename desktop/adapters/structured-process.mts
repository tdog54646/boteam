import {
  readAcpFrame, type AcpError, type AcpHandler, type AcpMessage, type AcpRequest, type FrameHandler,
  type FrameWriter, type PiHandler, type PiMessage, type PiRequest, type StructuredResponses,
} from './acp-types.mts'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { redact } from '../native.mts'
import { whenProcessClosed } from '../lifecycle.mts'

export interface ProcessOptions {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  pi?: boolean
  signal?: AbortSignal
  cancelFrame?: () => object | undefined
  promptStop?: (failure:AcpError)=>Error|null
}
interface ProcessMethods<Handler, Request> {
  exited: Promise<void>
  run<T>(options: ProcessOptions, handle: Handler, work: (request: Request, write: FrameWriter) => Promise<T>): Promise<T>
  close(): Promise<void>
}
export type AcpProcess = ProcessMethods<AcpHandler, AcpRequest>
type PiProcess = ProcessMethods<PiHandler, PiRequest>

interface Reply {
  id?: string | number
  command?: string
  error?: AcpError | string
  result?: unknown
  failed?: boolean
}
type Frame<E> = {event: E} | {reply: Reply}

function acpFrame(line: string): Frame<AcpMessage> {
  const value = readAcpFrame(line)
  return 'method' in value ? {event: value} : {reply: value}
}

function piFrame(line: string): Frame<PiMessage> {
  const value: PiMessage | (Omit<Reply, 'result' | 'failed'> & {type: 'response'; success?: boolean; data?: unknown}) = JSON.parse(line)
  if (typeof value?.type !== 'string') throw new Error('不兼容的原生智能体协议。')
  if (value.type !== 'response') return {event: value}
  const {id, command, error, success, data} = value
  return {reply: {id, command, error, failed: !success, result: data}}
}

// Both protocols multiplex requests, responses and updates over newline-delimited JSON.
// Dispatch in wire order, so transcript replay is fully consumed before a load resolves.
export function openStructuredProcess(options: ProcessOptions & {pi: true}): PiProcess
export function openStructuredProcess(options: ProcessOptions & {pi?: false}): AcpProcess
export function openStructuredProcess(options: ProcessOptions): PiProcess | AcpProcess {
  return options.pi ? openTransport(options, piFrame) : openTransport(options, acpFrame)
}

function openTransport<E extends AcpMessage | PiMessage>(
  { bin, args, cwd, env, pi, promptStop }: ProcessOptions, decode: (line: string) => Frame<E>,
) {
  let onEvent: FrameHandler<E> | null = null
  const grouped = process.platform !== 'win32'
  const child = spawn(bin, args, {
    cwd,
    env,
    detached: grouped,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stopped = Promise.withResolvers<never>()
  // A kept process can exit while no turn is subscribed.
  stopped.promise.catch(() => {})
  const active = new Map<string | number, PromiseWithResolvers<unknown> & {
    timer?: NodeJS.Timeout; method: string
  }>()
  let finished = false,
    failure: unknown,
    seq = 0,
    tail = ''
  function fail(error: unknown) {
    if (failure) return
    failure = error
    for (const entry of active.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    active.clear()
    stopped.reject(error)
  }
  function write(frame: object) {
    if (!failure && !finished && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  function request<M extends keyof StructuredResponses>(method: M, params: object, timeout?: number): Promise<StructuredResponses[M]>
  function request(method: string, params: object, timeout = 30_000) {
    if (failure) return Promise.reject(failure)
    const id = pi ? 'boteam-' + ++seq : ++seq
    const reply = Promise.withResolvers()
    const timer = timeout
      ? setTimeout(() => fail(new Error(`原生智能体未及时响应 ${method}。`)), timeout)
      : undefined
    active.set(id, { ...reply, timer, method })
    write(pi ? { id, type: method, ...params } : { id, jsonrpc: '2.0', method, params })
    return reply.promise
  }
  child.stdin.on('error', () => fail(new Error('原生智能体连接已断开。')))
  child.on('error', (error: NodeJS.ErrnoException) => fail(new Error(`无法启动原生智能体（${error.code || '进程错误'}）。`)))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    tail = (tail + chunk).slice(-1600)
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let events = Promise.resolve()
  lines.on('line', (line) => {
    if (!line.trim() || failure) return
    events = events
      .then(async () => {
        if (failure) return
        let frame: Frame<E>
        try {
          frame = decode(line)
        } catch (error) {
          if (error instanceof SyntaxError) throw new Error('原生智能体返回了无效的协议消息。')
          throw error
        }
        if ('event' in frame) {
          const msg = frame.event
          if (onEvent) return onEvent(msg, write)
          if (!pi && 'method' in msg && msg.id !== undefined)
            write({
              jsonrpc: '2.0',
              id: msg.id,
              ...(msg.method === 'session/request_permission'
                ? { result: { outcome: { outcome: 'cancelled' } } }
                : { error: { code: -32601, message: 'No active turn' } }),
            })
          return
        }
        const msg = frame.reply
        // Some Pi versions leave the ID off prompt acknowledgements (only one prompt in flight).
        const id =
          pi && msg.id == null ? [...active].find(([, entry]) => entry.method === msg.command)?.[0] : msg.id
        if (id === undefined) return
        const entry = active.get(id)
        if (!entry) return
        active.delete(id)
        clearTimeout(entry.timer)
        if (msg.failed || msg.error) {
          if (entry.method==='session/prompt' && msg.error && typeof msg.error==='object') {
            const limit=promptStop?.(msg.error)
            if (limit) { entry.reject(limit); return }
          }
          const detail: unknown =
            typeof msg.error === 'string' ? msg.error : msg.error?.data?.message || msg.error?.message
          const error: Error & {code?: number} = new Error(`原生智能体 ${entry.method} 失败。${redact(detail).slice(0, 600)}`)
          error.code = typeof msg.error === 'object' ? msg.error?.code : undefined
          entry.reject(error)
        } else entry.resolve(msg.result)
      })
      .catch(fail)
  })
  const exited: Promise<void> = whenProcessClosed(child, () => {
    finished = true
    // Reject even when a child dies with an unanswered approval waiting in the UI.
    fail(new Error('原生智能体进程已退出。' + redact(tail.trim()).slice(-600)))
  })
  const kill = (sig: NodeJS.Signals) => {
    if (!finished && child.pid) {
      try {
        if (grouped) process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch {}
    }
  }
  let closing: Promise<void> | undefined
  return {
    exited,
    async run<T>({ signal, cancelFrame }: ProcessOptions, handle: FrameHandler<E>,
      work: (send: typeof request, output: FrameWriter) => Promise<T>) {
      signal?.throwIfAborted()
      if (failure) throw failure
      if (onEvent || closing) throw new Error('此智能体进程已有正在执行的回合。')
      const abort = () => {
        const frame = cancelFrame?.()
        if (frame) write(frame)
        fail(new Error('原生智能体任务已停止。'))
      }
      onEvent = handle
      signal?.addEventListener('abort', abort, { once: true })
      try {
        return await Promise.race([stopped.promise, work(request, write)])
      } finally {
        onEvent = null
        signal?.removeEventListener('abort', abort)
      }
    },
    close() {
      if (closing) return closing
      closing = (async () => {
        lines.close()
        child.stdin.end()
        // EOF lets the native process flush the session file before it exits.
        const grace = failure ? 200 : 1000
        const soft = setTimeout(() => kill('SIGTERM'), grace)
        const hard = setTimeout(() => kill('SIGKILL'), grace + 1000)
        await exited
        clearTimeout(soft)
        clearTimeout(hard)
      })()
      return closing
    },
  }
}

export async function withStructuredProcess<T>(options: ProcessOptions & {pi: true}, onEvent: PiHandler,
  work: (request: PiRequest, write: FrameWriter) => Promise<T>) {
  options.signal?.throwIfAborted()
  const child = openStructuredProcess(options)
  try {
    return await child.run(options, onEvent, work)
  } finally {
    await child.close()
  }
}
