import { errorCode, errorStderr } from './errors.mts'
import type { PanelOperations, FileChange, ChangeList } from '../shared/panel-commands.mts'
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { nativeEnv } from './native.mts'
import { localPath } from './panel-files.mts'
import { withWorktreeRegistry } from './chat-worktrees.mts'

const run = promisify(execFile)
const env = () => nativeEnv({ LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' })
const base = ['--no-pager', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false']
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-renames', '--relative']
async function git(cwd: string, args: string[], { noIndex = false, preview = false, signal }: {noIndex?:boolean; preview?:boolean; signal?:AbortSignal} = {}) {
  try {
    return (await run('git', [...base, ...args], {
      cwd, env: env(), maxBuffer: preview ? 512 * 1024 : 16 * 1024 * 1024,
      timeout: 15_000, windowsHide: true, signal,
    })).stdout
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || !('stdout' in error) || typeof error.stdout !== 'string') throw error
    if (noIndex && error.code === 1) return error.stdout
    if (preview && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return error.stdout + '\n…'
    throw error
  }
}

export async function listGitWorktrees(cwd: string, signal: AbortSignal) {
  let raw
  try {
    raw = await withWorktreeRegistry(cwd, signal, () => git(cwd, ['worktree', 'list', '--porcelain', '-z'], { signal }))
  } catch (error) {
    if (errorStderr(error).includes('not a git repository')) return []
    throw error
  }
  return raw.split('\0\0').filter(Boolean).map(block => {
    const fields = Object.fromEntries(block.split('\0').filter(Boolean).map((field): [string,string] => {
      const space = field.indexOf(' ')
      return space < 0 ? [field, '1'] : [field.slice(0,space), field.slice(space + 1)]
    }))
    if (!fields.worktree) throw new Error('无法解析 Git 工作树路径。')
    return { path: fields.worktree, branch: fields.branch?.replace(/^refs\/heads\//, '') || null,
      commit: fields.HEAD || null, bare: Boolean(fields.bare), locked: 'locked' in fields, prunable: 'prunable' in fields }
  })
}

function numbers(source: string, update: (path: string, added: number, removed: number) => void) {
  for (const row of source.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row)
    if (match?.[3]) update(match[3], Number(match[1]) || 0, Number(match[2]) || 0)
  }
}

async function addedLines(root: string, path: string, signal: AbortSignal) {
  const file = localPath(root, path)
  let handle
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink()) return 1
    if (!info.isFile() || !info.size) return 0
    handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0))
    const current = await handle.stat()
    if (!current.isFile() || !current.size) return 0
    const buffer = Buffer.allocUnsafe(Math.min(current.size, 64 * 1024))
    let lines = 0, last = null, position = 0
    while (position < current.size) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, current.size - position), position)
      if (!bytesRead) break
      const chunk = buffer.subarray(0, bytesRead)
      if (position === 0 && chunk.subarray(0, 8000).includes(0)) return 0
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, i + 1)) lines++
      last = chunk.at(-1)
      position += bytesRead
    }
    return lines + Number(last !== null && last !== 10)
  } catch (error) {
    // The working tree can change while the status is being collected.
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) || '')) return 0
    throw error
  } finally { await handle?.close() }
}

export async function panelChanges(root: string, signal: AbortSignal): Promise<ChangeList> {
  let top
  try {
    top = (await git(root, ['rev-parse', '--show-toplevel'], { signal })).trimEnd()
  } catch (error) {
    if (errorStderr(error).includes('not a git repository'))
      return { root, repo: null, branch: '', added: 0, removed: 0, files: [] }
    throw error
  }
  const prefix = relative(top, root).split(sep).join('/')
  const [status, unstaged, staged, branch] = await Promise.all([
    git(root, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.'], { signal }),
    git(root, ['diff', ...diffOptions, '--numstat', '-z', '--', '.'], { signal }),
    git(root, ['diff', ...diffOptions, '--cached', '--numstat', '-z', '--', '.'], { signal }),
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal }).catch(error => {
      if (error.code !== 1) throw error
      return git(root, ['rev-parse', '--short', 'HEAD'], { signal })
    }),
  ])
  const files = new Map<string, FileChange>()
  const untracked: FileChange[] = []
  for (const row of status.split('\0')) {
    if (!row) continue
    const xy = row.slice(0, 2)
    const path = row.slice(3).slice(prefix ? prefix.length + 1 : 0)
    const conflict = ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(xy)
    const type = xy === '??' ? 'A' : conflict ? 'U' : xy.trim().slice(-1)
    const info = { path, status: type, added: 0, removed: 0 }
    files.set(path, info)
    if (xy === '??') untracked.push(info)
  }
  for (const stats of [unstaged, staged]) numbers(stats, (path, added, removed) => {
    const info = files.get(path)
    if (info) { info.added += added; info.removed += removed }
  })
  // A large new directory should not need one Git process per untracked file.
  const remaining = untracked.values()
  await Promise.all(Array.from({ length: Math.min(untracked.length, 6) }, async () => {
    for (const file of remaining) {
      signal?.throwIfAborted()
      file.added = await addedLines(root, file.path, signal)
    }
  }))
  let added = 0, removed = 0
  for (const file of files.values()) { added += file.added; removed += file.removed }
  return { root, repo: basename(top), branch: branch.trimEnd(), added, removed, files: [...files.values()] }
}

export async function panelDiff(root: string, { path }: PanelOperations['panelDiff'], signal: AbortSignal) {
  localPath(root, path)
  if (!path) throw new Error('请选择要查看的变更。')
  const options = { preview: true, signal }
  const [staged, working] = await Promise.all([
    git(root, ['diff', ...diffOptions, '--cached', '--', path], options),
    git(root, ['diff', ...diffOptions, '--', path], options),
  ])
  const parts = []
  if (staged) parts.push('已暂存\n' + staged)
  if (working) parts.push('工作区\n' + working)
  let diff = parts.join('\n')
  if (!diff) {
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', path], { signal })
    if (!path.endsWith('/') && untracked.split('\0').includes(path)) {
      diff = await git(root, ['diff', '--no-index', '--no-ext-diff', '--no-textconv',
        '--', '/dev/null', path], { ...options, noIndex: true })
    }
  }
  const limit = 512 * 1024
  return { diff: diff.slice(0, limit), truncated: diff.length > limit || diff.endsWith('\n…') || staged.endsWith('\n…') }
}

// Never interpret a branch or a path supplied by the renderer as a revision.
// A delivery is the pinned range, even when the working tree has since moved on.
export const commitId = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)

export async function gitPosition(cwd: string, signal: AbortSignal) {
  // Read all three fields in one Git process. A directory can contain a
  // newline, so only split off the final two lines.
  const result = await git(cwd, ['rev-parse','--absolute-git-dir','HEAD','--abbrev-ref','HEAD'], {signal})
  const fields = result.replace(/\r?\n$/u,'').split(/\r?\n/u)
  const branch = fields.pop(), head = fields.pop(), gitDir = fields.join('\n')
  if (!commitId(head) || !branch || !gitDir) throw new Error('无法确定当前提交。')
  return {head,branch,gitDir}
}

export async function hasNewCommits(cwd:string, base:string, head:string, signal:AbortSignal) {
  if (!commitId(base) || !commitId(head)) throw new Error('无效的 Git 提交编号。')
  if (base===head) return false
  // A rewind to an ancestor changes HEAD without introducing any new commits.
  return !!(await git(cwd,['rev-list','--max-count=1',head,'^'+base,'--'],{signal})).trim()
}

export async function pendingPaths(cwd: string, signal: AbortSignal, root?: string) {
  const top = root ?? (await git(cwd,['rev-parse','--show-toplevel'],{signal})).replace(/\r?\n$/u,'')
  const prefix = relative(top,cwd).split(sep).join('/')
  const raw = await git(cwd, ['status','--porcelain=v1','-z','--no-renames','--untracked-files=all','--','.'], {signal})
  return raw.split('\0').filter(Boolean).map(line => line.slice(3 + (prefix ? prefix.length+1 : 0)))
}

export async function committedChanges(cwd: string, from: string, to: string, signal: AbortSignal) {
  if (!commitId(from) || !commitId(to)) throw new Error('无法确定交付提交。')
  // A force-rewrite or a shallow history must not silently move the starting point.
  const fork = (await git(cwd, ['merge-base', from, to], {signal})).trim()
  if (fork !== from) throw new Error('交付基线不在当前提交历史中。')
  const args = ['diff', ...diffOptions, '-z']
  const range = [from, to, '--', '.']
  const [raw, stats] = await Promise.all([
    git(cwd, [...args,'--name-status',...range], {signal}),
    git(cwd, [...args,'--numstat',...range], {signal}),
  ])
  const parts = raw.split('\0')
  const files = new Map<string, FileChange>()
  for (let i = 0; i < parts.length - 1; i += 2) {
    const status = parts[i], path = parts[i+1]
    if (!status || !path || files.has(path)) throw new Error('提交文件列表无法解析。')
    localPath(cwd, path)
    files.set(path, {path, status, added: 0, removed: 0})
  }
  let added = 0, removed = 0
  numbers(stats, (path, plus, minus) => {
    const file = files.get(path)
    if (!file) throw new Error('提交文件统计无法解析。')
    file.added = plus
    file.removed = minus
    added += plus
    removed += minus
  })
  return {files:[...files.values()], added, removed}
}

export async function committedDiff(cwd: string, from: string, to: string, path: string, signal: AbortSignal) {
  localPath(cwd,path)
  if (!path || !commitId(from) || !commitId(to)) throw new Error('请选择交付中的文件。')
  const diff = await git(cwd, ['diff',...diffOptions,from,to,'--',path], {signal,preview:true})
  return {diff:diff.slice(0,512*1024), truncated:diff.length > 512*1024 || diff.endsWith('\n…')}
}
