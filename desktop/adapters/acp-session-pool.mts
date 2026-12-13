import type { AgentTask, AgentScope } from './types.mts'
import type { AcpHandler, AcpRequest, AcpInit, AcpSession } from './acp-types.mts'
import { openStructuredProcess, type AcpProcess, type ProcessOptions } from './structured-process.mts'

// Some ACP releases keep conversations in memory and advertise neither load nor resume.
// Only those conversations retain a process. Workspace and bot identity are part of each key.
interface Lease {
  child: AcpProcess
  chatId?: string
  launchKey: string
  busy?: boolean
  init?: AcpInit
  session?: AcpSession
  enforced?: boolean
}
interface Pool {sessions: Map<string, Lease>; children: Set<AcpProcess>}
const pools = new WeakMap<AbortSignal, Pool>()

function workspacePool(lifetime?: AbortSignal) {
  if (!lifetime) return null
  lifetime.throwIfAborted()
  let pool = pools.get(lifetime)
  if (!pool) {
    pool = { sessions: new Map<string, Lease>(), children: new Set<AcpProcess>() }
    pools.set(lifetime, pool)
    lifetime.addEventListener(
      'abort',
      () => {
        void closeWorkspaceAcpSessions(lifetime)
      },
      { once: true },
    )
  }
  return pool
}

export function closeChatAcpSessions(lifetime: AbortSignal, chatId: string) {
  const pool = pools.get(lifetime)
  if (!pool) return null
  const closing: Promise<void>[] = []
  for (const [key, lease] of pool.sessions) {
    if (lease.chatId !== chatId) continue
    pool.sessions.delete(key)
    closing.push(lease.child.close())
  }
  return closing.length ? Promise.allSettled(closing) : null
}

export function closeWorkspaceAcpSessions(lifetime: AbortSignal) {
  const pool = pools.get(lifetime)
  return pool?.children.size ? Promise.allSettled([...pool.children].map((child) => child.close())) : null
}

export async function withAcpTurn<T>(task: AgentScope & Pick<AgentTask, 'recoverSession' | 'sessionLifetime'>,
  options: ProcessOptions & {pi?: false}, onEvent: AcpHandler, work: (request: AcpRequest, lease: Lease) => Promise<T>) {
  const { sessionLifetime, chatId, bot, account, threadId, signal } = task
  signal?.throwIfAborted()
  const pool = chatId && bot?.id ? workspacePool(sessionLifetime) : null
  const key = (session?: string | null) => JSON.stringify([chatId, bot.id, account.id || account.identity, session])
  let saved = pool && threadId ? pool.sessions.get(key(threadId)) : null
  const launchKey = JSON.stringify([account.bin, task.cwd, options.args])
  if (saved?.busy) throw new Error('此智能体正在处理上一条消息。')
  if (saved && saved.launchKey !== launchKey) {
    if (!task.recoverSession) throw new Error('此智能体将会话保存在进程内。更改启动命令或工作目录需要新建聊天。')
    pool?.sessions.delete(key(threadId))
    await saved.child.close()
    signal?.throwIfAborted()
    sessionLifetime?.throwIfAborted()
    saved = null
  }
  const child = saved?.child || openStructuredProcess(options)
  const lease: Lease = saved || { child, launchKey, chatId }
  if (!saved && pool) {
    pool.children.add(child)
    child.exited.then(() => {
      pool.children.delete(child)
      if (lease.session && pool.sessions.get(key(lease.session.sessionId)) === lease)
        pool.sessions.delete(key(lease.session.sessionId))
    })
  }
  lease.busy = true
  let retained = false
  try {
    const stop =
      sessionLifetime && signal ? AbortSignal.any([signal, sessionLifetime]) : signal || sessionLifetime
    const result = await child.run({ ...options, signal: stop }, onEvent, (request) => work(request, lease))
    stop?.throwIfAborted()
    const caps = lease.init?.agentCapabilities
    if (pool && lease.session?.sessionId && !caps?.loadSession && !caps?.sessionCapabilities?.resume) {
      pool.sessions.set(key(lease.session.sessionId), lease)
      retained = true
    }
    return result
  } finally {
    lease.busy = false
    if (!retained) await child.close()
  }
}
