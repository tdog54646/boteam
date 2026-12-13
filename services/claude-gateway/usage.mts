import { record, type ClaudeStreamFrame, type UpstreamOptions } from './protocol.mts'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { rateLimits, type QuotaReport, type RateLimitResponse } from './rate-limits.mts'
import { upstreamEnv } from './runner.mts'

const exec = promisify(execFile)

async function readReport({bin = 'claude', cwd, env = process.env, signal}: UpstreamOptions): Promise<RateLimitResponse | undefined> {
  const id = randomUUID()
  try {
    const probe = exec(bin, ['-p','--verbose','--input-format','stream-json','--output-format','stream-json',
      '--setting-sources','','--settings','{"disableAllHooks":true,"autoMemoryEnabled":false}',
      '--tools','','--strict-mcp-config','--disable-slash-commands','--no-session-persistence'], {
      cwd, env:upstreamEnv(env), signal, timeout:7500, killSignal:'SIGKILL', maxBuffer:256*1024,
    })
    probe.child.stdin?.on('error', () => {})
    probe.child.stdin?.end(JSON.stringify({type:'control_request',request_id:id,request:{subtype:'get_usage',skip_behaviors:true}})+'\n')
    const {stdout} = await probe
    for (const line of stdout.trim().split('\n')) {
      const frame: ClaudeStreamFrame = JSON.parse(line)
      if (frame.type === 'control_response' && frame.response?.request_id === id && frame.response.subtype === 'success' && record(frame.response.response))
        return frame.response.response
    }
  } catch { /* Unavailable on older CLIs, unsigned profiles, or if the provider cannot answer. */ }
  return undefined
}

export function createUsageReader(options: UpstreamOptions & {models: string[]}) {
  let cached = new Map<string, QuotaReport | null>(), pending: Promise<void> | undefined, expires = 0
  return async (model: string) => {
    if (Date.now() >= expires) {
      pending ??= readReport(options).then(report => {
        // Cache only public quota windows for advertised model IDs. Native output
        // can also contain account, subscription and session details.
        cached = new Map(options.models.map(id => [id,rateLimits(report,id) ?? null]))
        const resets = [...cached.values()].flatMap(quota => quota?.windows.map(w => w.resetsAt ?? Infinity) ?? [])
        expires = Math.min(Date.now()+30_000, ...resets.filter(time => time > Date.now()))
      }).finally(() => { pending = undefined })
      await pending
    }
    return cached.get(model) ?? null
  }
}
