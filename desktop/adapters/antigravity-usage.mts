import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { nativeEnv } from '../native.mts'
import { isGeminiModel } from '../../shared/antigravity-quota.mts'
import { quotaWindow } from './usage.mts'
import type { QuotaBundle, QuotaReport } from './types.mts'

export interface QuotaGroup {
  name: string
  description?: string
  buckets?: {window: string; remaining_fraction: number; reset_time: string}[]
}

export function usageGroups(stdout: string): QuotaGroup[] | undefined {
  const result: {status?: string; num_turns?: number; command?: {name?: string; data?: {groups?: QuotaGroup[]}}} = JSON.parse(stdout)
  if (result?.status !== 'SUCCESS' || result.num_turns !== 0 || result.command?.name !== 'usage') return
  const groups = result.command.data?.groups
  if (!Array.isArray(groups)) return
  return groups.filter(group => typeof group?.name === 'string' && !!group.name.trim() &&
    (group.description == null || typeof group.description === 'string')).slice(0,100)
}

export function groupWindows(group: QuotaGroup) {
  if (!Array.isArray(group.buckets)) return []
  return group.buckets.flatMap(bucket => {
    const minutes = { '5h': 300, weekly: 10080, monthly: 43200 }[bucket?.window]
    return Number.isFinite(bucket?.remaining_fraction)
      ? quotaWindow(minutes, bucket.remaining_fraction * 100, Date.parse(bucket.reset_time)) || []
      : []
  }).sort((a,b) => a.minutes - b.minutes)
}

// The native command already names the pools. Account-level views don't need to
// start an ACP session, select a model or translate the CLI's labels to ACP IDs.
export function reportedUsage(groups: QuotaGroup[], family?: string): QuotaBundle | undefined {
  const now = Date.now()
  const reports: QuotaReport[] = []
  for (const group of groups) {
    const name = group.name.trim().slice(0,120)
    const gemini = isGeminiModel(name,group.description || '')
    if (family === 'gemini' && !gemini) continue
    const windows = groupWindows(group).filter(w => w.resetsAt == null || w.resetsAt > now)
    if (!windows.length) continue
    reports.push({model:name,scope:'model',windows:windows.map(w => ({
      ...w, group:name, ...(gemini && {modelFamily:'gemini'}),
    }))})
  }
  const [first,...related] = reports
  return first && (family === 'all' ? {...first,related} : first)
}

const execute = promisify(execFile)
const pending = new Map<string, {
  controller: AbortController
  readers: number
  result: Promise<QuotaGroup[] | undefined>
}>()

async function readNative(bin: string, signal: AbortSignal) {
  try {
    const {stdout} = await execute('/usr/bin/sandbox-exec', [
      '-p', '(version 1)(allow default)(deny file-write*)(deny process-exec (literal "/usr/bin/open"))',
      bin, '--log-file', '/dev/null', '--output-format', 'json', '-p', '/usage',
    ], {env:nativeEnv({AGY_CLI_DISABLE_AUTO_UPDATE:'true'}), cwd:tmpdir(), signal,
      timeout:40_000, maxBuffer:256*1024})
    return usageGroups(stdout)
  } catch {
    // Never pass a CLI error or its stdout through to the renderer.
    return undefined
  }
}

// Share a running query between the avatar, settings and subscription check.
// No completed report or sign-in state is retained across native login changes.
export async function nativeUsage(bin: string, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!bin || process.platform !== 'darwin') return
  const key = JSON.stringify([homedir(),bin])
  let task = pending.get(key)
  if (!task) {
    const controller = new AbortController()
    const result = readNative(bin,controller.signal).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key)
    })
    task = {controller,readers:0,result}
    pending.set(key,task)
  }
  const running = task
  running.readers++
  const cancelled = Promise.withResolvers<undefined>()
  const abort = () => cancelled.resolve(undefined)
  signal?.addEventListener('abort',abort,{once:true})
  try {
    const groups = await Promise.race([running.result,cancelled.promise])
    signal?.throwIfAborted()
    return groups
  } finally {
    signal?.removeEventListener('abort',abort)
    if (--running.readers === 0 && pending.get(key) === running) {
      pending.delete(key)
      running.controller.abort()
    }
  }
}
