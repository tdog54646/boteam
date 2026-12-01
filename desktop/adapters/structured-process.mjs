import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { redact } from '../native.mjs'

// Both protocols multiplex requests, responses and updates over newline-delimited JSON.
// Dispatch in wire order, so transcript replay is fully consumed before a load resolves.
export function openStructuredProcess({ bin, args, cwd, env, pi }) {
  let onEvent
  const grouped = process.platform !== 'win32'
  const child = spawn(bin, args, {
    cwd,
    env,
    detached: grouped,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stopped = Promise.withResolvers()
  // A kept process can exit while no turn is subscribed.
  stopped.promise.catch(() => {})
  const active = new Map()
  let finished = false,
    failure,
    seq = 0,
    tail = ''
  function fail(error) {
    if (failure) return
    failure = error
    for (const entry of active.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    active.clear()
    stopped.reject(error)
  }
  function write(frame) {
    if (!failure && !finished && !child.stdin.writableEnded) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  function request(method, params, timeout = 30_000) {
    if (failure) return Promise.reject(failure)
    const id = pi ? 'boteam-' + ++seq : ++seq
    const reply = Promise.withResolvers()
    const timer = timeout
      ? setTimeout(() => fail(new Error(`原生智能体未及时响应 ${method}。`)), timeout)
      : null
    active.set(id, { ...reply, timer, method })
    write(pi ? { id, type: method, ...params } : { id, jsonrpc: '2.0', method, params })
    return reply.promise
  }
  child.stdin.on('error', () => fail(new Error('原生智能体连接已断开。')))
  child.on('error', (error) => fail(new Error(`无法启动原生智能体（${error.code || '进程错误'}）。`)))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    tail = (tail + chunk).slice(-1600)
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let events = Promise.resolve()
  lines.on('line', (line) => {
    if (!line.trim() || failure) return
    events = events
      .then(async () => {
        if (failure) return
        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          throw new Error('原生智能体返回了无效的协议消息。')
        }
        if (!msg || typeof msg !== 'object' || (!pi && msg.jsonrpc !== '2.0'))
          throw new Error('不兼容的原生智能体协议。')
        const response = pi ? msg.type === 'response' : !msg.method && msg.id !== undefined
        if (!response) {
          if (onEvent) return onEvent(msg, write)
          if (!pi && msg.id !== undefined)
            write({
              jsonrpc: '2.0',
              id: msg.id,
              ...(msg.method === 'session/request_permission'
                ? { result: { outcome: { outcome: 'cancelled' } } }
                : { error: { code: -32601, message: 'No active turn' } }),
            })
          return
        }
        // Some Pi versions leave the ID off prompt acknowledgements (only one prompt in flight).
        const id =
          pi && msg.id == null ? [...active].find(([, entry]) => entry.method === msg.command)?.[0] : msg.id
        const entry = active.get(id)
        if (!entry) return
        active.delete(id)
        clearTimeout(entry.timer)
        if ((pi && !msg.success) || msg.error) {
          const detail =
            typeof msg.error === 'string' ? msg.error : msg.error?.data?.message || msg.error?.message
          const error = new Error(`原生智能体 ${entry.method} 失败。${redact(detail).slice(0, 600)}`)
          error.code = msg.error?.code
          entry.reject(error)
        } else entry.resolve(pi ? msg.data : msg.result)
      })
      .catch(fail)
  })
  const exited = new Promise((resolve) =>
    child.once('close', () => {
      finished = true
      // Reject even when a child dies with an unanswered approval waiting in the UI.
      fail(new Error('原生智能体进程已退出。' + redact(tail.trim()).slice(-600)))
      resolve()
    }),
  )
  const kill = (sig) => {
    if (!finished && child.pid) {
      try {
        if (grouped) process.kill(-child.pid, sig)
        else child.kill(sig)
      } catch {}
    }
  }
  let closing
  return {
    exited,
    async run({ signal, cancelFrame }, handle, work) {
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

export async function withStructuredProcess(options, onEvent, work) {
  options.signal?.throwIfAborted()
  const child = openStructuredProcess(options)
  try {
    return await child.run(options, onEvent, work)
  } finally {
    await child.close()
  }
}
