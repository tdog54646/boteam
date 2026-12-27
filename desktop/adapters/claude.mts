import type {
  AccountRequest, AgentBot, AgentExtension, AgentModel, AgentOptions, AgentScope, AgentTask,
  ComposerActions, Detection, DetectRequest, FollowupRequest, LoginRequest, LoginState, NativeRequest,
  PrepareRequest, QuotaReport, QuotaRequest, Subscription, SubscriptionRequest, TerminalProgram, TerminalRequest, ToolActivity,
} from './types.mts'
import type {
  ClaudeAccount, ClaudeApproval, ClaudeControl, ClaudeFrame, ClaudeInit, ClaudeModel,
  ClaudeRequest, ClaudeSettings, ClaudeToolUse, ClaudeUsage,
} from './claude-types.mts'
import { hasKey, isCount, isErrorCode, isSafeInteger } from '../../shared/guards.mts'
import { rateLimits } from '../../services/claude-gateway/rate-limits.mts'
import { ClaudeUsageStop } from './usage-limit-stop.mts'
import { commandActivity, fileActivity, toolCallActivity, webActivity } from './chat-activity.mts'
import { claudeSubagents } from './claude-subagents.mts'
import { claudeReviewTool, dispatchUnavailable, needsWorkerBridge, openReviewBridge, type ReviewBridge } from './group-review-tool.mts'
import { execFile, spawn, type ChildProcess, type ExecFileException } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  access,
  copyFile,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { isClaudeGateway, isSystemAccount } from '../../shared/auth-errors.mts'
import { claudeCustomizations } from './claude-customizations.mts'
import { openClaudeGatewayRelay } from './claude-gateway-relay.mts'
import { observeClaudeLink } from './login-link.mts'
import { localAgentEnv, nativeEnv, redact } from '../native.mts'

import {
  contextUsage,
  disjointTurnMetrics,
  inlineImages,
  inputWindowError,
} from './usage.mts'
import { commandName, nativeSlashCatalog, slashPrompt } from './native-slash.mts'

const permissions = { default:'default', plan:'plan', edits:'acceptEdits', auto:'auto', full:'bypassPermissions', native:null }
export const pluginTools = true
export const managerTools = true
export const permissionModes = Object.keys(permissions)

const defaults = ['--safe-mode', '--setting-sources', '']
const shutdownGraceMs = 1500
const backgroundWaitMs = 10 * 60_000
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const defaultSource = path.join(os.homedir(), '.claude')
const authOverride =
  /^(?:ANTHROPIC_(?:AUTH|API_KEY|BASE_URL|CUSTOM_HEADERS|PROFILE|FOUNDRY|BEDROCK|VERTEX)|CLAUDE_(?:SECURESTORAGE|CONFIG_DIR)|CLAUDE_CODE_(?:OAUTH|USE_|API|HOST_|PROVIDER|SESSION_ACCESS|BASE_URL)|AWS_|GOOGLE_(?:API_KEY|APPLICATION_CREDENTIALS|CLOUD_)|AZURE_|(?:HTTP|HTTPS|ALL)_PROXY$)/i

function environment(source: string): NodeJS.ProcessEnv {
  // On macOS the unqualified default profile uses a different Keychain service
  // from a custom CLAUDE_CONFIG_DIR. Preserve the original lookup for ~/.claude.
  return nativeEnv(
    path.resolve(source) === defaultSource ? {} : { CLAUDE_CONFIG_DIR: path.resolve(source) },
  )
}

function reference(source: string, reason: string): Detection {
  const hash = createHash('sha256').update(path.resolve(source)).digest('hex')
  return { status: 'blocked', identity: 'source:' + hash, loginState: 'unknown', reason }
}

function emailOf(value: unknown) {
  return typeof value === 'string' &&
    value.length <= 254 &&
    /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)
    ? value.toLowerCase()
    : undefined
}

function paidPlan(value: unknown) {
  if (typeof value !== 'string') return undefined
  const match =
    /^(?:claude\s+(?:for\s+)?)?(pro|max|team|teams|enterprise|ultra)(?:\s+(?:plan|\d+x))?$/i.exec(
      value.trim(),
    )
  return match?.[1]?.toLowerCase().replace(/^teams$/, 'team')
}

async function readSettings(source: string): Promise<ClaudeSettings> {
  const file = path.join(source, 'settings.json')
  let info: Stats
  try {
    info = await stat(file)
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return {}
    throw error
  }
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error()
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
}

function systemEnvironment(bin: string, source: string): NodeJS.ProcessEnv {
  return localAgentEnv(bin, path.resolve(source) === defaultSource ? {} : { CLAUDE_CONFIG_DIR:source })
}

function getStatus(bin: string, source: string, signal: AbortSignal | undefined, managed: boolean, systemDefault = false): Promise<ClaudeAccount> {
  return new Promise((resolve) => {
    const args = [...(systemDefault ? [] : defaults), 'auth', 'status', '--json']
    // Even "auth status" can run profile migrations. A read-only macOS probe
    // keeps discovery from touching another application's files.
    const readOnly = process.platform === 'darwin' && !managed && !systemDefault
    const command = readOnly ? '/usr/bin/sandbox-exec' : bin
    const argv = readOnly
      ? ['-p', '(version 1)(allow default)(deny file-write*)', bin, ...args]
      : args
    execFile(
      command,
      argv,
      {
        cwd: os.tmpdir(),
        env: systemDefault ? systemEnvironment(bin, source) : environment(source),
        timeout: 12_000,
        maxBuffer: 128 * 1024,
        signal,
      },
      (error, stdout) => {
        if (error && error.code !== 1)
          return resolve({ failed: true, missing: error.code === 'ENOENT' })
        try {
          resolve(JSON.parse(stdout))
        } catch {
          resolve({ failed: true })
        }
      },
    )
  })
}

export async function inspectNative({ bin, source = defaultSource, signal }: NativeRequest): Promise<LoginState> {
  const info = await getStatus(bin, source, signal, false, true)
  signal?.throwIfAborted()
  if (info?.loggedIn !== false) return info?.loggedIn ? 'signed-in' : 'unknown'
  // Enterprise providers and credential helpers may authenticate only when a model runs.
  const settings = await readSettings(source).catch((): ClaudeSettings => ({}))
  const providerEnv = /^(ANTHROPIC_(?:AUTH_TOKEN|API_KEY|BASE_URL)|CLAUDE_CODE_(?:USE_.+|OAUTH_TOKEN))$/
  if (settings.apiKeyHelper || [...Object.keys(settings.env || {}), ...Object.keys(process.env)]
    .some(key => providerEnv.test(key))) return 'unknown'
  return 'signed-out'
}

export async function subscription({ account, signal, reportEmail }: SubscriptionRequest): Promise<Subscription | null> {
  if (isClaudeGateway(account)) return null
  if (!isSystemAccount(account)) {
    if (!account.managed) return null
    const found = await detect({...account, signal})
    return found.status === 'ready' && found.identity === account.identity
      ? {key:found.identity, email:found.email, plan:found.plan} : null
  }
  const settings = await readSettings(account.source)
  if (settings.apiKeyHelper || Object.keys(settings.env || {}).some(key => authOverride.test(key))) return null
  const info = await getStatus(account.bin, account.source, signal, false, true)
  const email = emailOf(info?.email), plan = paidPlan(info?.subscriptionType)
  if (info?.loggedIn !== true || info.authMethod !== 'claude.ai' || info.apiProvider !== 'firstParty' || !email) return null
  reportEmail?.(email)
  if (!plan) return null
  const orgId = typeof info.orgId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(info.orgId) ? info.orgId : ''
  return { key: JSON.stringify([email, orgId]), email, plan }
}

export async function detect({ source = defaultSource, bin, signal, managed = false }: DetectRequest): Promise<Detection> {
  if (!bin) return { status: 'missing', reason: '未找到 Claude Code 命令行工具。' }
  try {
    await access(source)
  } catch {
    return {
      status: 'login',
      loginState: 'signed-out',
      reason: '该配置目录尚未登录 Claude 订阅账号。',
    }
  }
  let settings: ClaudeSettings
  try {
    settings = await readSettings(source)
  } catch {
    return reference(source, '无法读取 Claude 配置并核验认证方式。')
  }
  if (
    settings?.apiKeyHelper ||
    Object.keys(settings?.env || {}).some((key) => authOverride.test(key))
  ) {
    return reference(
      source,
      '配置包含认证或服务地址覆盖项。请在 BoTeam 中单独登录 Claude 订阅账号。',
    )
  }
  const info = await getStatus(bin, source, signal, managed)
  if (info?.missing) return { status: 'missing', reason: '未找到 Claude Code 命令行工具。' }
  if (info?.failed || typeof info?.loggedIn !== 'boolean')
    return reference(source, 'Claude Code 未返回可验证的登录状态，请检查原生工具版本。')
  if (!info.loggedIn)
    return {
      status: 'login',
      loginState: 'signed-out',
      reason: '该配置目录尚未登录 Claude 订阅账号。',
    }
  if (info.authMethod !== 'claude.ai' || info.apiProvider !== 'firstParty') {
    return reference(source, '当前登录方式无法验证为官方 Claude 订阅授权。')
  }
  const email = emailOf(info.email)
  const plan = paidPlan(info.subscriptionType)
  if (!email || !plan) return reference(source, 'Claude Code 未提供可核验的订阅身份及套餐。')
  if (info.configDirectory && path.resolve(info.configDirectory) !== path.resolve(source)) {
    return reference(source, 'Claude Code 使用的账号目录与所选来源不一致。')
  }
  const orgId =
    typeof info.orgId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(info.orgId) ? info.orgId : ''
  const identity = JSON.stringify([email, orgId])
  const result: Detection = {
    status: managed ? 'ready' : 'blocked',
    identity,
    email,
    plan,
    loginState: 'signed-in',
  }
  if (!managed)
    result.reason =
      '已确认本机 Claude 订阅。请重新授权到 BoTeam 独立目录，避免原生客户端在任务中途切换账号。'
  if (typeof info.orgName === 'string' && info.orgName.length <= 250)
    result.organization = info.orgName
  const model = settings?.model
  if (typeof model === 'string' && model.length <= 100 && /^[a-z0-9][\w.-]*(?:\[[a-z0-9]+\])?$/i.test(model))
    result.model = model
  return result
}

// Migrate only sessions previously recorded for this BoTeam identity. Never
// copy credential files or other native conversations into the new login.
async function transferSessions(from: string, to: string, ids: string[]) {
  if (!ids.length) return
  if (!ids.every((id) => uuid.test(id))) throw new Error('保存的 Claude 会话标识无效。')
  const projects = path.join(from, 'projects')
  const pending = new Set(ids)
  try {
    for (const entry of await readdir(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      for (const id of pending) {
        const old = path.join(projects, entry.name, id)
        const transcript = await lstat(old + '.jsonl').catch(() => null)
        if (!transcript?.isFile()) continue
        const dir = path.join(to, 'projects', entry.name)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await copyFile(old + '.jsonl', path.join(dir, id + '.jsonl'), constants.COPYFILE_EXCL)
        if ((await lstat(old).catch(() => null))?.isDirectory()) {
          await cp(old, path.join(dir, id), {
            recursive: true,
            errorOnExist: true,
            force: false,
            filter: async (file) => !(await lstat(file)).isSymbolicLink(),
          })
        }
        pending.delete(id)
      }
    }
    if (pending.size) throw new Error()
  } catch {
    throw new Error('无法迁移该账号已有的 Claude 会话，已保留原绑定。')
  }
}

export async function prepare({ candidate, existing, threadIds = [], isLogin = false }: PrepareRequest): Promise<Detection> {
  const found = await detect({ ...candidate, managed: isLogin || candidate.managed === true })
  if (!found.identity || (candidate.identity && found.identity !== candidate.identity))
    throw new Error('Claude 账号身份已变化，请重新检测。')
  if (existing?.managed && !isLogin && existing.identity === found.identity) {
    const prior = await detect(existing)
    if (prior.status === 'ready' && prior.identity === existing.identity) {
      return { ...prior, source: existing.source, managed: true }
    }
    return {
      ...found,
      source: existing.source,
      managed: true,
      status: 'blocked',
      reason: 'BoTeam 独立登录已失效，请重新授权以续接此账号已有的会话。',
    }
  }
  if (existing && isLogin && existing.source !== candidate.source) {
    if (existing.identity !== found.identity) throw new Error('重新登录的身份与原账号不匹配。')
    await transferSessions(existing.source, candidate.source, threadIds)
  }
  return { ...found, source: candidate.source, managed: isLogin || candidate.managed === true }
}

export async function login({ source, bin, signal, offerLink }: LoginRequest) {
  if (!bin) throw new Error('请先安装 Claude Code 命令行工具。')
  if (!source || !path.isAbsolute(source) || path.resolve(source) === defaultSource)
    throw new Error('需要独立的 Claude 登录目录。')
  await mkdir(source, { mode: 0o700, recursive: true })
  const dir = await realpath(source)
  if (dir === defaultSource || dir === (await realpath(defaultSource).catch(() => defaultSource))) {
    throw new Error('需要独立的 Claude 登录目录。')
  }
  // The native CLI opens the system browser and exchanges its own callback.
  // OAuth codes, URLs and tokens never pass through the renderer or database.
  const timeout = AbortSignal.timeout(10 * 60_000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  stop.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, [...defaults, 'auth', 'login', '--claudeai'], {
      env: environment(source),
      cwd: dir,
      stdio: offerLink ? ['ignore','pipe','pipe'] : 'ignore',
      detached: process.platform !== 'win32',
    })
    if (offerLink) {
      if (child.stdout) observeClaudeLink(child.stdout,offerLink)
      if (child.stderr) observeClaudeLink(child.stderr,offerLink)
    }
    let reap: NodeJS.Timeout | undefined
    const cancel = () => {
      stopChild(child, 'SIGTERM')
      reap = setTimeout(() => stopChild(child, 'SIGKILL'), 1000)
    }
    stop.addEventListener('abort', cancel, { once:true })
    child.once('error', () => reject(new Error('无法启动 Claude 原生授权。')))
    child.once('close', code => {
      clearTimeout(reap)
      stop.removeEventListener('abort', cancel)
      if (stop.aborted) reject(new Error('Claude 授权已取消或超时。'))
      else if (code !== 0) reject(new Error('Claude 授权未完成，请重新授权。'))
      else resolve()
    })
  })
  const verified = await detect({ source, bin, signal, managed: true })
  if (verified.status !== 'ready') throw new Error(verified.reason)
  return verified
}

function stopChild(child: ChildProcess, how: NodeJS.Signals) {
  if (!child.pid) return
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, how)
    else child.kill(how)
  } catch {
    /* The native process may already have stopped. */
  }
}

function failResult(result: ClaudeFrame) {
  const details = [result.result, ...(Array.isArray(result.errors) ? result.errors : [])].join(' ')
  const overflow = inputWindowError(details)
  if (overflow) return overflow
  if (/rate.?limit|usage.?limit|quota|exhausted|overload|429/i.test(details))
    return new Error('Claude 订阅额度已用尽或服务繁忙，请稍后重试。')
  if (/auth|login|log in|sign.?in|token|401|403/i.test(details))
    return Object.assign(new Error('Claude 订阅授权已失效，请重新授权。'), { authExpired: true })
  if (/session|conversation|resume/i.test(details))
    return new Error('无法恢复此 Claude 原生会话，请检查账号及会话历史。')
  return new Error('Claude Code 未能完成本次任务。')
}

const builtins = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'NotebookEdit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'AskUserQuestion',
  'ExitPlanMode',
])
function toolName(name = '') {
  return builtins.has(name) ? name : '原生工具'
}
function claudeToolEvent(block: ClaudeToolUse, status = 'running'): ToolActivity {
  const name = block?.name
  const input = block?.input || {}
  const callId = typeof block?.id === 'string' ? block.id : undefined
  if (name === 'Bash') {
    return commandActivity({ callId, command: input.command || input.description || '', status })
  }
  if (name === 'Read') {
    return fileActivity({
      callId,
      action: 'read',
      status,
      path: input.file_path,
      line: Number.isInteger(input.offset) ? input.offset : undefined,
    })
  }
  if (name === 'Write') {
    return fileActivity({ callId, action: 'create', status, path: input.file_path })
  }
  if (['Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    return fileActivity({ callId, action: 'edit', status, path: input.file_path || input.notebook_path })
  }
  if (['Glob', 'Grep'].includes(name)) {
    return fileActivity({ callId, action: 'search', status, path: input.path, query: input.pattern })
  }
  if (name === 'LS') {
    return fileActivity({ callId, action: 'list', status, path: input.path })
  }
  if (['WebFetch', 'WebSearch'].includes(name)) {
    return callId
      ? webActivity(input.url, input.query, { callId, status })
      : webActivity(input.url, input.query)
  }
  if (name === 'Skill') {
    return toolCallActivity({ callId, kind: 'loadedTool', status, label: '加载技能', detail: input.skill })
  }
  const isMcp = typeof name === 'string' && name.startsWith('mcp__')
  return toolCallActivity({
    callId,
    kind: isMcp ? 'mcp' : 'tool',
    status,
    label: isMcp ? '调用 MCP 工具' : toolName(name),
    detail: isMcp ? name.slice(5).replace(/__/g, ' · ') : '',
  })
}
function actionDetail(request: ClaudeApproval) {
  const input = request.input || {}
  if (request.tool_name === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : ''
    const preview = redact(command)
      .replace(
        /\b([\w-]*(?:token|secret|password|credential|api[_-]?key)[\w-]*)\s*(?:=|\s+)\s*(?:"[^"\n]*"|'[^'\n]*'|[^;|&\s]+)/gi,
        '$1=[已隐藏]',
      )
      .replace(/\bBasic\s+[a-z0-9+/=]+/gi, 'Basic [已隐藏]')
      .replace(/(?:https?|ssh):\/\/[^/@\s]+:[^/@\s]+@/gi, '[已隐藏连接凭据]@')
      .replace(/([?&](?:key|signature|sig|token|password)=)[^&#\s]+/gi, '$1[已隐藏]')
      .replace(
        /\b(?:gh[pousr]_[a-zA-Z0-9_]+|AIza[\w-]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+)/g,
        '[已隐藏]',
      )
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
    const shortened =
      preview.length > 4500 ? preview.slice(0, 4500) + '\n…（后续参数已省略）' : preview
    return shortened ? '运行终端命令\n' + shortened : null
  }
  if (['Read', 'Edit', 'Write', 'NotebookEdit'].includes(request.tool_name ?? '')) {
    const name = path.basename(String(input.file_path || input.notebook_path || ''))
    return /^[\p{L}\p{N} _.-]{1,80}$/u.test(name) &&
      !/(?:token|secret|key|credential|^\.env|sk-|eyJ)/i.test(name)
      ? '访问文件 ' + name
      : '访问工具请求中的文件'
  }
  return '允许此工具完成当前操作'
}

function modelCatalog(entries: ClaudeModel[] | undefined, configured?: string): AgentOptions {
  const native = Array.isArray(entries) ? entries : []
  const defaultEntry =
    (configured && native.find((m) => m.value === configured || m.resolvedModel === configured)) ||
    native.find((m) => m.value === 'default')
  const levels = (m?: ClaudeModel) =>
    m?.supportsEffort !== false && Array.isArray(m?.supportedEffortLevels)
      ? m.supportedEffortLevels
          .filter((level) => typeof level === 'string')
          .map((id) => ({ id, label: id }))
      : []
  const models: AgentModel[] = []
  // A native alias and "default" can resolve to the same concrete model.
  // Prefer the model's own display name; keep the concrete ID so future alias changes are detectable.
  for (const m of [
    ...native.filter((m) => m.value !== 'default'),
    ...native.filter((m) => m.value === 'default'),
  ]) {
    const id = m.resolvedModel || m.value
    if (typeof id !== 'string' || id === 'default' || models.some((model) => model.id === id))
      continue
    models.push({
      id,
      label: m.displayName && m.displayName !== id ? m.displayName + ' · ' + id : id,
      efforts: levels(m),
    })
  }
  const defaultId = defaultEntry?.resolvedModel || defaultEntry?.value
  return {
    models,
    defaultModel: models.find((m) => m.id === defaultId)?.id,
    efforts: levels(defaultEntry),
    ...(!models.length && { reason: '当前 Claude Code 未提供可选模型列表。' }),
  }
}

export function options({ account, signal }: AccountRequest) {
  return nativeSession({ account, signal, cwd: os.tmpdir() }, 'options')
}

export function quota({ account, model, signal }: QuotaRequest) {
  if (isClaudeGateway(account)) return null
  return nativeSession({ account, bot: { model }, signal, cwd: os.tmpdir() }, 'quota')
}

// The native initialize catalog includes interactive settings, account and
// background commands as well as task skills. These accept a task in print mode.
const taskCommands = new Set(['deep-research', 'design-sync', 'dataviz', 'verify', 'debug',
  'code-review', 'simplify', 'claude-api', 'run-skill-generator', 'review', 'recap', 'design'])

function commandCatalog(init: ClaudeInit, activePlugins: AgentExtension[] = []): AgentExtension[] {
  const pluginNames = new Set(activePlugins.map(plugin => plugin.id.split('@')[0]))
  return (Array.isArray(init.commands) ? init.commands : [])
    .filter(command => commandName.test(command?.name ?? '') &&
      (taskCommands.has(command.name) || /\((?:project|user)\)$/.test(command.description || '') ||
        command.name.includes(':') && pluginNames.has(command.name.split(':')[0])))
    .map(({ name, description }) => ({ id: 'claude:/' + name, kind: 'skill', label: '/' + name,
      description: typeof description === 'string' ? redact(description).slice(0, 300) : '' }))
}

function slashCatalog(init: ClaudeInit) {
  return nativeSlashCatalog(init.commands, name => {
    if (name === 'context') return { action: 'context' }
    if (name === 'usage') return { action: 'quota' }
    if (name === 'model' || name === 'plan') return { action: name }
    if (name === 'permissions') return { action: 'permission' }
    if (['login', 'logout', 'auth', 'account', 'accounts', 'config', 'update-config', 'fewer-permission-prompts'].includes(name))
      return { action: 'unavailable', reason: '此命令会更改原生配置或登录，请在 Claude Code 中使用。' }
    if (['clear', 'resume', 'fork', 'exit', 'quit', 'rewind'].includes(name))
      return { action: 'unavailable', reason: '此命令会重置或更换当前绑定的原生会话。' }
    if (['loop', 'reload-skills'].includes(name))
      return { action: 'unavailable', reason: '此操作需要持续运行的 Claude Code 进程。' }
    if (['agents', 'heapdump'].includes(name))
      return { action: 'unavailable', reason: '请在 Claude Code 终端中使用此管理命令。' }
    return { action: 'prompt' }
  })
}

export function composerActions({ account, cwd, signal }: AgentScope) {
  return nativeSession({ account, cwd, signal }, 'actions')
}

export async function terminal({account,bot,cwd,args,signal}: TerminalRequest): Promise<TerminalProgram> {
  const effortArgs = bot?.effort ? ['--effort',bot.effort] : []
  if (isClaudeGateway(account)) {
    const relay = await openNativeGateway({account,bot,signal})
    try {
      const custom = await claudeCustomizations(account,cwd,signal)
      signal?.throwIfAborted()
      return {command:account.bin,args:[...args,'--model',relay.model,...effortArgs,'--setting-sources','user,project,local',...custom.args],
        env:relay.env,close:relay.close}
    } catch (error) {
      await relay.close()
      throw error
    }
  }
  const verified = await detect({...account,signal})
  if (verified.status !== 'ready' || verified.identity !== account.identity)
    throw new Error(verified.reason || 'Claude 登录身份已变化，请重新绑定。')
  return {command:account.bin,args:[...args,...(bot?.model ? ['--model',bot.model] : []),...effortArgs],env:environment(account.source)}
}

export { singleTextReply as followupSuggestion, singleTextReply as answerPeerQuestion }
async function singleTextReply(task: FollowupRequest) {
  if (!isClaudeGateway(task.account)) return nativeTextReply(task)
  return withClaudeGateway(task, relay => nativeTextReply(task,relay))
}

// execFile's own message contains the whole command, including --system-prompt.
// Only classify the CLI's diagnostics. Never forward argv, stderr or model output.
function textReplyFailure(error: ExecFileException | null, result: ClaudeFrame | null | undefined, stderr: string | null, signal: AbortSignal) {
  const failure = (code: string,message: string) => Object.assign(new Error(message),{code})
  if (signal.aborted && signal.reason?.name !== 'TimeoutError')
    return new DOMException('Claude 请求已取消。','AbortError')
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    return failure('CLAUDE_RESPONSE','Claude Code 返回内容过大，请重试。')
  if (signal.aborted || error?.killed)
    return failure('CLAUDE_TIMEOUT','Claude Code 响应超时，请稍后重试。')
  if (['ENOENT','EACCES','EPERM'].includes(String(error?.code)))
    return failure('CLAUDE_UNAVAILABLE','无法启动 Claude Code，请检查安装和执行权限。')
  const status = Number(result?.api_error_status)
  const text = [result?.api_error,result?.result,...(Array.isArray(result?.errors) ? result.errors : []),stderr]
    .filter(value => typeof value === 'string').join(' ')
  if (status === 429 || /rate.?limit|usage.?limit|quota|hit your .{0,25}limit/i.test(text))
    return failure('CLAUDE_LIMIT','Claude 服务限流或额度不足，请稍后重试。')
  if (status === 401 || status === 403 || /authentication.error|unauthorized|invalid.api.key|not (?:logged|signed) in|please run \/login/i.test(text))
    return failure('CLAUDE_AUTH','Claude 服务拒绝访问，请检查登录或服务凭据。')
  if (inputWindowError(text)) return failure('CLAUDE_CONTEXT','输入内容超过 Claude 模型的上下文限制。')
  if (/unknown option|invalid option|invalid argument for option/i.test(text))
    return failure('CLAUDE_OPTIONS','当前 Claude Code 不支持所需参数，请更新后重试。')
  if (/unknown model|invalid model|model.{0,80}(?:not found|not available|does not exist|not supported)|issue with the selected model/i.test(text))
    return failure('CLAUDE_MODEL','所选 Claude 模型不可用，请检查模型设置。')
  if (status === 408 || /timed? ?out|ETIMEDOUT/i.test(text))
    return failure('CLAUDE_TIMEOUT','Claude Code 响应超时，请稍后重试。')
  if (status >= 500 || /connection (?:error|failed)|ECONN|ENOTFOUND|fetch failed|overloaded/i.test(text))
    return failure('CLAUDE_NETWORK','暂时无法连接 Claude 服务，请稍后重试。')
  return failure('CLAUDE_FAILED','Claude Code 未能完成本次请求，请重试。')
}

async function nativeTextReply({account,bot,instructions,transcript,images=[],signal}: FollowupRequest, relay?: NativeGateway): Promise<string | null> {
  const systemDefault = isSystemAccount(account)
  if (!systemDefault && !relay) {
    if (!account.managed) return null
    const verified = await detect({...account,signal})
    if (verified.status !== 'ready' || verified.identity !== account.identity) return null
  }
  if (signal.aborted) throw textReplyFailure(null,null,null,signal)
  const format = images.length
    ? ['--input-format','stream-json','--output-format','stream-json','--verbose']
    : ['--output-format','json']
  const model = relay?.model || bot.model
  const args = ['--print',...format,'--safe-mode','--setting-sources',systemDefault?'user':'',
    '--tools','','--strict-mcp-config','--disable-slash-commands','--no-session-persistence',
    '--settings','{"disableAllHooks":true}','--permission-mode','dontAsk','--system-prompt',instructions,
    ...(model ? ['--model',model] : [])]
  const env = relay?.env || (systemDefault ? systemEnvironment(account.bin,account.source) : environment(account.source))
  env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION = 'false'
  return new Promise((resolve,reject) => {
    const child = execFile(account.bin,args,{cwd:os.tmpdir(),env,signal,timeout:40_000,
      killSignal:'SIGKILL',maxBuffer:images.length ? 1024*1024 : 256*1024},(error,stdout,stderr) => {
      if (signal.aborted) return reject(textReplyFailure(error,null,null,signal))
      if (relay?.failure) return reject(new Error(relay.failure))
      let result: ClaudeFrame | undefined
      try {
        result = images.length
          ? stdout.trimEnd().split('\n').map(parseFrame).findLast(frame=>frame.type==='result')
          : parseFrame(stdout)
      } catch { /* A failed CLI may provide only stderr. */ }
      if (error || result?.is_error) return reject(textReplyFailure(error,result,stderr,signal))
      if (relay && !relay.accepted) return reject(new Error('无法确认回复来自所选远程 Claude 网关。'))
      resolve(result?.type==='result' && typeof result.result === 'string' ? result.result : null)
    })
    if (!child.stdin) return
    child.stdin.on('error',()=>{})
    if (images.length) {
      const content=[{type:'text',text:transcript},...images.map(({mimeType,data})=>({
        type:'image',source:{type:'base64',media_type:mimeType,data},
      }))]
      child.stdin.end(JSON.stringify({type:'user',message:{role:'user',content},parent_tool_use_id:null})+'\n')
    } else child.stdin.end(transcript)
  })
}

export function run(task: AgentTask) {
  return nativeSession(task, 'run')
}

type GatewayRequest = AccountRequest & {bot?: AgentBot}
type NativeGateway = Awaited<ReturnType<typeof openNativeGateway>>
async function openNativeGateway({account,bot,signal}: GatewayRequest) {
  const model = bot?.model || account.model
  if (!model || !account.gateway?.models?.some(entry => entry.id === model)) throw new Error('所选模型不在远程 Claude 网关目录中。')
  if (!account.source || !path.isAbsolute(account.source) || path.resolve(account.source) === defaultSource)
    throw new Error('远程 Claude 网关需要独立的本机配置目录。')
  const relay = await openClaudeGatewayRelay(account.gateway,model,signal)
  const env: NodeJS.ProcessEnv = nativeEnv({
    CLAUDE_CONFIG_DIR:account.source, ANTHROPIC_BASE_URL:relay.url, ANTHROPIC_AUTH_TOKEN:relay.token,
    ANTHROPIC_DEFAULT_HAIKU_MODEL:model, CLAUDE_CODE_SUBAGENT_MODEL:model,
    CLAUDE_CODE_THINKING_DISPLAY_UPDATES:'0',
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST:'1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1', DISABLE_AUTOUPDATER:'1', ENABLE_TOOL_SEARCH:'false',
  })
  return Object.assign(relay, {env, model, models: account.gateway.models})
}

async function withClaudeGateway<T>(task: GatewayRequest, operation: (relay: NativeGateway) => Promise<T>) {
  const relay = await openNativeGateway(task)
  try {
    return await operation(relay)
  } finally { await relay.close() }
}

type NativeOperation = 'actions' | 'options' | 'quota' | 'run'
type SessionProbe = AccountRequest & Partial<AgentTask> & {cwd: string}
type SessionResult = ComposerActions | AgentOptions | QuotaReport | null | void

function parseFrame(line: string): ClaudeFrame {
  const frame: ClaudeFrame = JSON.parse(line)
  if (typeof frame?.type !== 'string') throw new Error('Claude Code 返回了无法识别的协议数据。')
  return frame
}

function nativeSession(task: AgentTask, operation: 'run'): Promise<void>
function nativeSession(task: SessionProbe, operation: 'actions'): Promise<ComposerActions>
function nativeSession(task: SessionProbe, operation: 'options'): Promise<AgentOptions>
function nativeSession(task: SessionProbe, operation: 'quota'): Promise<QuotaReport | null | undefined>
async function nativeSession(task: SessionProbe, operation: NativeOperation): Promise<SessionResult> {
  if (task.pluginTool && (task.planMode || task.permission==='plan' || task.slashCommand || task.extensionIds?.length ||
    task.goalObjective || task.resumeGoal || isClaudeGateway(task.account))) throw new Error('仅支持本机 Claude 普通私聊中的插件工具。')
  if (!isClaudeGateway(task.account)) return nativeProcess(task,operation)
  if (operation === 'options') {
    const models = task.account.gateway?.models
    if (!models?.[0]) throw new Error('远程 Claude 网关未提供模型目录。')
    // A removed default must remain unselectable. Another advertised ID can
    // initialize the CLI catalog without running inference or changing the Bot.
    const model = models.find(entry => entry.id === task.account.model)?.id || models[0].id
    const probe = {...task,bot:{model}}
    return withClaudeGateway(probe,relay => nativeProcess(probe,operation,relay))
  }
  return withClaudeGateway(task,relay => nativeProcess(task,operation,relay))
}

async function nativeProcess(
  {
    account,
    bot,
    threadId,
    prompt = '',
    attachments,
    titleRequest,
    reviewDelegation, managerInstructions, itemTool, workerTools, requireWorkerTools, pluginTool, ownServers = [],
    extensionIds = [],
    slashCommand,
    cwd,
    legacyBotCwd,
    signal,
    emit,
    approve,
    permission = 'default',
  }: SessionProbe,
  operation: NativeOperation,
  relay?: NativeGateway,
): Promise<SessionResult> {
  if (!hasKey(permissions, permission)) throw new Error('所选 Claude 权限模式无效。')
  const systemDefault = isSystemAccount(account)
  if (!systemDefault && !relay && account.managed !== true) throw new Error('请先将 Claude 订阅授权至 BoTeam 独立目录。')
  if (threadId && !uuid.test(threadId)) throw new Error('Claude 原生会话标识无效。')
  if (!Array.isArray(extensionIds) || extensionIds.length > 1) throw new Error('Claude 每条消息可使用一个原生技能。')
  if (slashCommand && extensionIds.length) throw new Error('请选择一个 Claude 命令或技能。')
  const verified = (systemDefault || relay) ? account : await detect({ ...account, signal })
  if (verified.status !== 'ready') throw new Error(verified.reason)
  if (verified.identity !== account.identity)
    throw new Error('当前 Claude 身份与 Bot 绑定的账号不匹配。')
  const id = threadId || randomUUID()
  const resolvedCwd = cwd ? await realpath(cwd).catch(() => path.resolve(cwd)) : undefined
  const resolveRealTarget = async (targetPath: string, baseDir: string) => {
    const raw = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(baseDir, targetPath)
    let cur = raw
    const tail: string[] = []
    for (;;) {
      try {
        const real = await realpath(cur)
        return tail.length ? path.join(real, ...tail.reverse()) : real
      } catch {
        const parent = path.dirname(cur)
        if (parent === cur) return raw
        tail.push(path.basename(cur))
        cur = parent
      }
    }
  }
  const isWorkspaceEditFile = async (targetPath: unknown) => {
    if (typeof targetPath !== 'string' || !targetPath.trim() || !resolvedCwd) return false
    const abs = await resolveRealTarget(targetPath, resolvedCwd)
    if (abs !== resolvedCwd && !abs.startsWith(resolvedCwd + path.sep)) return false
    const relSegments = path.relative(resolvedCwd, abs).split(path.sep)
    if (relSegments.includes('.git')) return false
    const base = path.basename(abs)
    return !/^(?:\.env(?:\..+)?|.*(?:credential|secret|token|private[_-]?key).*)$/i.test(base)
  }
  const customizations = relay && operation !== 'options'
    ? await claudeCustomizations(account,cwd,signal) : {args:[],activePlugins:[]}
  const args = [
    ...customizations.args,
    ...(relay ? ['--model',relay.model,'--setting-sources', operation === 'options' ? '' : 'user,project,local',
      '--settings',JSON.stringify({availableModels:operation === 'options'
        ? relay.models.map(entry => entry.id) : [relay.model]})]
      : systemDefault ? [] : permission === 'native' ? ['--setting-sources', 'user'] : defaults),
    '-p',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    ...(permission === 'full' ? ['--dangerously-skip-permissions']
      : permission === 'native' ? [] : ['--permission-mode', permissions[permission]]),
    '--permission-prompt-tool',
    'stdio',
    ...(!systemDefault && !relay ? ['--strict-mcp-config'] : []),
    ...(operation === 'run' && resolvedCwd ? ['--add-dir', resolvedCwd] : []),
  ]
  if (requireWorkerTools && !workerTools?.length) throw new Error('本轮缺少必需的 Worker 工具。')
  if (operation === 'run' && managerInstructions !== undefined) {
    args.push('--append-system-prompt', managerInstructions)
  } else if (operation === 'run' && reviewDelegation) {
    const purpose = reviewDelegation.crossChat
      ? ' for collaboration with a listed Bot. Choose the recipient by its ID and select the available action: task for a subtask, handoff to transfer ownership of the whole task, review for a critique, or question for advice. Describe the outcome and include relevant material; the recipient works in its own chat and workspace.'
      : ' when the user assigns work to group members or an independent review would help. Select members by ID. Use task to delegate work to their workspace, or review to have one member inspect your current worktree. When listed, question requests advice and handoff transfers responsibility.'
    args.push('--append-system-prompt', 'Use ' + claudeReviewTool + purpose +
      ' If the tool offers assignments, use a single call with that array to assign parallel tasks to different members. After the queued receipt, end this turn. BoTeam resumes this conversation when all results are ready.')
  }
  if (operation !== 'actions' && !(relay && operation === 'run') && !extensionIds.length && !slashCommand) args.push('--disable-slash-commands')
  if (operation !== 'run') args.push('--no-session-persistence')
  else args.push(threadId ? '--resume' : '--session-id', id)
  if (bot?.effort) {
    if (typeof bot.effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(bot.effort))
      throw new Error('Claude 推理强度无效。')
    args.push('--effort', bot.effort)
  }
  if (signal?.aborted) throw new Error('任务已取消。')
  const group = process.platform !== 'win32'
  const child = spawn(account.bin, args, {
    cwd,
    // Older CLIs ignore this option. Their persisted child transcript is the fallback.
    env: { ...(relay?.env || (systemDefault ? systemEnvironment(account.bin, account.source) : environment(account.source))), ...(operation === 'run' && { CLAUDE_CODE_FORWARD_SUBAGENT_TEXT: '1' }) },
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: group,
  })
  const stop = (how: NodeJS.Signals) => stopChild(child, how)
  const abort = () => stop('SIGKILL')
  signal?.addEventListener('abort', abort, { once: true })
  const onClose = new Promise<boolean>((resolve) => {
    child.once('error', () => {})
    child.once('close', () => resolve(false))
  })
  child.stdin.on('error', () => {})
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n')
  const input = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const messages = (async function* () {
    for await (const line of input) {
      try {
        yield parseFrame(line)
      } catch {
        throw new Error('Claude Code 返回了无法识别的协议数据。')
      }
    }
  })()
  let observeAgents: ReturnType<typeof claudeSubagents>['handle'] | undefined
  let userTurnStarted = false
  let reviewBridge: ReviewBridge | undefined
  let reportWait: NodeJS.Timeout | undefined
  function control<K extends keyof ClaudeControl>(request: ClaudeRequest<K>, failure: string): Promise<ClaudeControl[K]['reply']>
  function control<K extends keyof ClaudeControl>(request: ClaudeRequest<K>, failure: string, optional: boolean): Promise<ClaudeControl[K]['reply'] | null>
  async function control(request: {subtype: keyof ClaudeControl}, failure: string, optional = false): Promise<unknown> {
    const requestId = randomUUID()
    send({ type: 'control_request', request_id: requestId, request })
    for (;;) {
      const { value: message, done } = await messages.next()
      if (done) throw new Error(signal?.aborted ? '任务已取消。' : failure)
      if (message.type !== 'control_response' || message.response?.request_id !== requestId) {
        await observeAgents?.(message)
        continue
      }
      if (message.response.subtype !== 'success') {
        const reason = message.response.error
        if (optional && typeof reason === 'string' && reason.includes(request.subtype) &&
            /^(?:error:\s*)?(?:unsupported|unknown|unrecognized|unimplemented) (?:(?:control )?request|subtype|method)\b/i.test(reason)) return null
        throw new Error(failure)
      }
      return message.response.response
    }
  }
  const timer = setTimeout(() => stop('SIGKILL'), 20_000)
  let streamed = false
  let emittedText = false
  let seenSession = false
  try {
    const init = await control(
      { subtype: 'initialize' },
      bot?.effort
        ? 'Claude 无法启动，请检查所选推理强度及 CLI 版本。'
        : 'Claude 原生协议初始化失败。',
    )
    const info = init?.account
    if (!systemDefault && !relay && (
      !info ||
      info.apiProvider !== 'firstParty' ||
      (info.tokenSource && info.tokenSource !== 'claude.ai') ||
      (info.apiKeySource && info.apiKeySource !== 'none') ||
      emailOf(info.email) !== verified.email ||
      paidPlan(info.subscriptionType) !== verified.plan ||
      (verified.organization && verified.organization !== info.organization)
    ))
      throw new Error('运行中的 Claude 进程无法核验绑定的订阅账号身份。')
    if (operation === 'actions') {
      return { plan: true, goal: false, autoReview: false, extensions: commandCatalog(init,customizations.activePlugins),
        ...(relay && {activePlugins:customizations.activePlugins}),
        slashCommands: slashCatalog(init), maxExtensions: 1 }
    }
    const slash = slashCommand && slashPrompt(slashCatalog(init), slashCommand, '', 'Claude')
    const command = extensionIds.length > 0 ? commandCatalog(init,customizations.activePlugins).find(item => item.id === extensionIds[0]) : undefined
    if (extensionIds.length && !command) throw new Error('当前 Claude 进程未提供所选技能，请重新选择。')
    const catalog = modelCatalog(init.models, verified.model)
    if (relay) {
      // The gateway decides which IDs can be billed. The local CLI supplies any
      // model-specific effort controls and confirms the applied ID before input.
      catalog.models = relay.models.map(entry => ({
        ...entry, efforts:catalog.models.find(native => native.id === entry.id)?.efforts || [],
      }))
      catalog.defaultModel = catalog.models.find(entry => entry.id === account.model)?.id
      catalog.efforts = catalog.models.find(entry => entry.id === catalog.defaultModel)?.efforts || []
      delete catalog.reason
    }
    if (operation === 'options') {
      const settings = await control({ subtype: 'get_settings' }, '').catch(() => undefined)
      const applied = settings?.applied
      const model = catalog.models.find((m) => m.id === applied?.model)
      if (applied?.effort && model?.efforts.some((e) => e.id === applied.effort)) {
        model.defaultEffort = applied.effort
        if (model.id === catalog.defaultModel) catalog.defaultEffort = applied.effort
      }
      return catalog
    }
    const readQuota = async () => relay ? account.gateway?.readQuota?.(bot?.model || account.model,signal) :
      rateLimits(
        await control({ subtype: 'get_usage', skip_behaviors: true }, '无法读取 Claude 订阅额度。'),
        bot?.model || catalog.defaultModel,
      )
    if (operation === 'quota') return await readQuota()
    if (!emit) throw new Error('Claude 任务缺少事件处理器。')
    if (permission !== 'default' && permission !== 'native') {
      const applied = await control(
        { subtype: 'set_permission_mode', mode: permissions[permission] },
        'Claude 未确认所选权限模式。',
      )
      if (applied?.mode !== permissions[permission]) throw new Error('Claude 未确认所选权限模式。')
    }
    const choice = catalog.models.find((m) => m.id === (bot?.model || catalog.defaultModel))
    if (bot?.model && !choice) throw new Error('该订阅当前无法使用所选 Claude 模型，请重新选择。')
    if (bot?.effort && !(choice?.efforts || catalog.efforts).some((e) => e.id === bot.effort))
      throw new Error('当前 Claude 模型不支持所选推理强度，请重新选择。')
    // On a subscription the native catalog is read before setting the model. A
    // gateway run starts with its verified catalog ID in --model; set_model would
    // send an extra billable probe. get_settings below confirms the applied ID.
    if (!relay && choice && (bot?.model || verified.model || threadId)) {
      await control({ subtype: 'set_model', model: choice.id }, 'Claude Code 未能启用所选模型。')
    }
    const identity = relay ? account.name + ' · 远程 Claude 网关' : systemDefault ? (emailOf(info?.email) || 'Claude · 本机 CLI') : verified.email
    if (!identity) throw new Error('运行中的 Claude 进程无法核验绑定的订阅账号身份。')
    const subscription = info?.apiProvider==='firstParty' && (!info.tokenSource || info.tokenSource==='claude.ai') &&
      (!info.apiKeySource || info.apiKeySource==='none') && paidPlan(info.subscriptionType)
    await emit({ type: 'identity', value: identity, key: verified.identity,
      ...((relay || (systemDefault && !subscription)) && {skipAccountSwitch:true}) })
    if (slashCommand) await emit({ type: 'tool', kind: 'meta', value: 'Claude 原生命令 · /' + slashCommand })
    if (command) {
      await emit({ type: 'tool', kind: 'loadedTool', status: 'completed', label: '加载了工具', detail: command.label, value: 'Claude 原生技能 · ' + command.label })
    }
    if (relay || bot?.model || bot?.effort) {
      const failure = 'Claude Code 未确认所选模型或推理强度，请检查 CLI 版本或重新选择。'
      const settings = await control({ subtype: 'get_settings' }, failure)
      const applied = settings?.applied
      if (
        !applied?.model ||
        (choice && applied.model !== choice.id) ||
        (bot?.effort && applied.effort !== bot.effort)
      )
        throw new Error(failure)
      const detail = ['模型 ' + applied.model]
      if (applied.effort) detail.push('思考强度 ' + applied.effort)
      await emit({ type: 'tool', kind: 'meta', value: detail.join(' · ') })
    }
    const custom: Record<string, object> = Object.create(null)
    if (ownServers.length || pluginTool) {
      // Read the effective catalog before adding per-process servers. A Bot override
      // must not replace the owner's existing project or account configuration.
      const existing = await control({subtype:'mcp_status'},'当前 Claude CLI 无法读取已有 MCP 服务器。',true)
      if (pluginTool && (!Array.isArray(existing?.mcpServers) ||
        existing.mcpServers.some(server=>!server?.name || server.name==='boteam') || ownServers.some(server=>server.name==='boteam')))
        throw new Error('无法核对 Claude MCP 服务器或发现同名配置，未挂载插件工具。')
      if (!Array.isArray(existing?.mcpServers)) {
        await emit({type:'tool',kind:'meta',value:'未能核对原生 MCP 配置，此 Bot 的额外工具未加载。'})
      } else {
        const occupied = new Set(existing.mcpServers.map(server=>server.name))
        for (const {name,...entry} of ownServers) {
          if (occupied.has(name))
            await emit({type:'tool',kind:'meta',value:'已有同名原生 MCP 服务器，跳过 Bot 工具 ' + name})
          else custom[name] = {type:entry.url ? 'http' : 'stdio',...entry}
        }
      }
    }
    if (reviewDelegation || itemTool || workerTools?.length || pluginTool)
      reviewBridge = await openReviewBridge({...reviewDelegation,itemTool,workerTools,pluginTool, verifyCaller:() => userTurnStarted}, signal)
    if (reviewBridge || Object.keys(custom).length) {
      const failure = pluginTool ? 'Claude 未确认插件工具连接，已停止发送。'
        : needsWorkerBridge(workerTools,requireWorkerTools) ? 'Claude 未确认受管 Worker 工具连接，已停止发送。'
        : reviewDelegation ? '当前 Claude CLI 未能连接群任务派发工具，请检查 CLI 版本。' : '当前 Claude CLI 未能连接 Bot 事项工具。'
      const optional = !pluginTool && !needsWorkerBridge(workerTools,requireWorkerTools) && (!reviewDelegation || reviewDelegation.crossChat === true)
      const servers = {...custom,...(reviewBridge && {boteam:reviewBridge.config})}
      const registration = await control({ subtype: 'mcp_set_servers', servers }, failure, optional)
      if (registration?.errors?.boteam) throw new Error(failure)
      const status = optional && registration === null ? null : await control({ subtype:'mcp_status' }, failure, optional)
      for (const name of Object.keys(custom)) {
        if (registration?.errors?.[name] || !status?.mcpServers?.some(server=>server.name===name && server.status==='connected'))
          await emit({type:'tool',kind:'meta',value:'Claude 未确认连接 Bot 的 MCP 工具 ' + name})
      }
      const server = status?.mcpServers?.find(server => server.name==='boteam')
      if (reviewBridge && (server?.status!=='connected' || !reviewBridge.toolNames.every(name => server.tools?.some(tool => tool.name === name)))) {
        if (!optional || server && server.status!=='connected') throw new Error(failure)
        reviewBridge.close()
        reviewBridge = undefined
        prompt = await dispatchUnavailable(prompt,emit,{reviewDelegation,itemTool,workerTools})
      } else if (itemTool?.instructions) prompt = itemTool.instructions + '\n\n' + prompt
    }
    // Claude resolves a skill only when its slash command starts the user turn.
    // Bot tools can prepend task instructions while they register above.
    if (command || slash) prompt = [command?.label || slash, prompt].filter(Boolean).join(' ')
    clearTimeout(timer)
    const images = (await inlineImages(attachments, {provider:'claude'})).map(({ data, mimeType }) => ({
      type: 'image',
      source: { type: 'base64', media_type: mimeType, data },
    }))
    userTurnStarted = true
    send({
      type: 'user',
      message: {
        role: 'user',
        content: images.length ? [{ type: 'text', text: prompt }, ...images] : prompt,
      },
      parent_tool_use_id: null,
      session_id: id,
    })
    const agents = claudeSubagents({ source: account.source, cwd, legacyBotCwd:threadId ? legacyBotCwd : undefined, session:id, emit })
    observeAgents = agents.handle
    // Current CLIs wake the parent with a new turn for a background agent's
    // report. Keep the SDK input open so that turn can use tools and ask for
    // permission. Older CLIs flush their remaining transcript at stdin EOF.
    const pendingReports = new Set<string>(), completedReports = new Set<string>()
    let segmentSeq = 0
    let turnHasTool = false
    const pendingTools = new Map<string, ToolActivity>()
    const selectedModel = choice?.id || verified.model || catalog.defaultModel || ''
    let reportedModel = ''
    const stepUsageByMsgId = new Map<string, {input: number; created: number; cached?: number; output: number}>()
    let currentMsgId: string | null = null
    let apiCallStartMs: number | null = performance.now()
    let accumulatedApiMs = 0
    const currentApiDurationMs = () =>
      Math.max(
        1,
        Math.round(
          accumulatedApiMs +
            (apiCallStartMs !== null ? Math.max(0, performance.now() - apiCallStartMs) : 0),
        ),
      )
    const noteStepUsage = (msgKey: string, usage?: ClaudeUsage, modelName?: string) => {
      if (typeof modelName === 'string' && modelName) reportedModel = modelName
      if (!usage || typeof usage !== 'object') return false
      const hasAny = [
        usage.input_tokens,
        usage.cache_read_input_tokens,
        usage.cache_creation_input_tokens,
        usage.output_tokens,
      ].some(isCount)
      if (!hasAny) return false
      const key = msgKey || 'step-' + stepUsageByMsgId.size
      const prev = stepUsageByMsgId.get(key) || { input: 0, created: 0, output: 0 }
      stepUsageByMsgId.set(key, {
        input: isCount(usage.input_tokens) ? usage.input_tokens : prev.input,
        cached:
          isCount(usage.cache_read_input_tokens)
            ? usage.cache_read_input_tokens
            : prev.cached,
        created:
          isCount(usage.cache_creation_input_tokens)
            ? usage.cache_creation_input_tokens
            : prev.created,
        output: isCount(usage.output_tokens) ? usage.output_tokens : prev.output,
      })
      return true
    }
    const usageStop = new ClaudeUsageStop()
    const emitAggregatedMetrics = async (durationOverrideMs = 0) => {
      let uncachedInputTokens = 0
      let cachedInputTokens = 0
      let cacheCreationTokens = 0
      let outputTokens = 0
      let cacheReported = true
      for (const step of stepUsageByMsgId.values()) {
        uncachedInputTokens += step.input
        cachedInputTokens += step.cached ?? 0
        if (step.cached === undefined) cacheReported = false
        cacheCreationTokens += step.created
        outputTokens += step.output
      }
      const metrics = disjointTurnMetrics({
        uncachedInputTokens,
        cachedInputTokens,
        cacheReported,
        cacheCreationTokens,
        outputTokens,
        durationMs: durationOverrideMs > 0 ? durationOverrideMs : currentApiDurationMs(),
        model: reportedModel || selectedModel,
      })
      if (metrics) await emit({ type: 'metrics', value: metrics })
    }
    for await (const message of messages) {
      if (message.session_id && message.session_id !== id)
        throw new Error('Claude 返回了不匹配的原生会话。')
      if (message.session_id === id && !seenSession) {
        seenSession = true
        await emit({ type: 'session', value: id })
      }
      if (relay && !slashCommand && !relay.accepted &&
        ((message.type === 'result' && !message.is_error && message.subtype === 'success') ||
         (message.type === 'assistant' && !message.error) || message.type === 'stream_event' ||
         (message.type === 'control_request' && message.request?.subtype === 'can_use_tool')))
        throw new Error(relay.failure || '未收到所选远程 Claude 网关的回复。')
      usageStop.observe(message)
      await observeAgents(message)
      if (message.type === 'system' && !message.parent_tool_use_id) {
        if (message.subtype === 'task_started' && message.task_type === 'local_agent' &&
            message.spawn_depth === 1 && message.is_backgrounded && message.run_id) pendingReports.add(message.run_id)
        if (message.subtype === 'task_notification' && message.run_id && pendingReports.has(message.run_id))
          completedReports.add(message.run_id)
        if (message.subtype === 'init' && completedReports.size) {
          for (const runId of completedReports) pendingReports.delete(runId)
          completedReports.clear()
          if (!pendingReports.size) clearTimeout(reportWait)
        }
      }
      if (message.type === 'control_request') {
        const req = message.request || {}
        const detail = actionDetail(req)
        const label = toolName(req.tool_name)
        let ok = false
        if (req.subtype === 'can_use_tool') {
          if (reviewBridge?.toolNames.some(name => req.tool_name === 'mcp__boteam__' + name)) {
            // Host-bound actions are scoped to this Bot and chat.
            // A provider subagent cannot act as the root group member.
            ok = !req.agent_id && !message.parent_tool_use_id
          } else if (
            permission === 'plan' &&
            ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(req.tool_name ?? '')
          ) {
            ok = false
          } else if (
            permission === 'edits' &&
            ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(req.tool_name ?? '') &&
            (await isWorkspaceEditFile(req.input?.file_path || req.input?.notebook_path))
          ) {
            ok = true
          } else if (permission === 'full') {
            ok = true
          } else if (detail !== null && approve) {
            const waitStart = performance.now()
            ok = Boolean(
              await Promise.race([
                Promise.resolve(approve({ title: label, detail })),
                onClose,
              ]),
            )
            if (apiCallStartMs !== null) apiCallStartMs += performance.now() - waitStart
          }
        }
        if (child.exitCode !== null || child.signalCode || signal?.aborted) break
        const response = ok
          ? { behavior: 'allow', updatedInput: req.input }
          : {
              behavior: 'deny',
              message: permission === 'plan' ? '计划模式下仅允许只读分析。' : '用户未授权此操作。',
            }
        send({
          type: 'control_response',
          response: { subtype: 'success', request_id: message.request_id, response },
        })
      } else if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const event = message.event
        if (event?.type === 'message_start') {
          if (apiCallStartMs === null) apiCallStartMs = performance.now()
          currentMsgId = event.message?.id || 'stream-' + stepUsageByMsgId.size
          if (noteStepUsage(currentMsgId, event.message?.usage, event.message?.model)) {
            await emitAggregatedMetrics()
          }
          streamed = false
          if (emittedText && turnHasTool) {
            segmentSeq++
            turnHasTool = false
          }
        }
        if (event?.type === 'message_delta') {
          if (noteStepUsage(currentMsgId || 'stream-0', event.usage)) {
            await emitAggregatedMetrics()
          }
        }
        if (event?.type === 'message_stop' && apiCallStartMs !== null) {
          accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
          apiCallStartMs = null
        }
        if (
          event?.type === 'content_block_delta' &&
          event.delta?.type === 'text_delta' &&
          typeof event.delta.text === 'string'
        ) {
          if (emittedText && turnHasTool) {
            segmentSeq++
            turnHasTool = false
          }
          await emit({ type: 'text', value: event.delta.text, itemId: 'claude-seg-' + segmentSeq })
          emittedText = streamed = true
        }
      } else if (message.type === 'assistant' && !message.parent_tool_use_id && !message.error) {
        const msgKey = message.message?.id || currentMsgId || 'assistant-' + stepUsageByMsgId.size
        const updatedUsage = noteStepUsage(msgKey, message.message?.usage, message.message?.model)
        for (const block of Array.isArray(message.message?.content) ? message.message.content : []) {
          if (block?.type === 'tool_use') {
            turnHasTool = true
            if (apiCallStartMs !== null) {
              accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
              apiCallStartMs = null
            }
            if (message.session_id === id && await agents.noteCall(block)) continue
            const event = claudeToolEvent(block, 'running')
            if (event.callId) pendingTools.set(event.callId, event)
            await emit(event)
          }
          if (
            block?.type === 'text' &&
            !streamed &&
            typeof block.text === 'string'
          ) {
            if (emittedText && turnHasTool) {
              segmentSeq++
              turnHasTool = false
            }
            await emit({ type: 'text', value: block.text, itemId: 'claude-seg-' + segmentSeq })
            emittedText = true
          }
        }
        if (updatedUsage) await emitAggregatedMetrics()
        streamed = false
      } else if (message.type === 'user' && !message.parent_tool_use_id && Array.isArray(message.message?.content)) {
        for (const block of message.message.content) {
          if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
          const prior = pendingTools.get(block.tool_use_id)
          if (!prior) continue
          pendingTools.delete(block.tool_use_id)
          await emit({ ...prior, status: block.is_error ? 'failed' : 'completed' })
        }
        if (pendingTools.size === 0 && apiCallStartMs === null) {
          apiCallStartMs = performance.now()
        }
      } else if (message.type === 'result') {
        if (apiCallStartMs !== null) {
          accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
          apiCallStartMs = null
        }
        for (const prior of pendingTools.values()) {
          await emit({ ...prior, status: 'completed' })
        }
        pendingTools.clear()
        if (message.is_error || message.subtype !== 'success') {
          if (relay) throw new Error(relay.failure || '本机 Claude 未能完成远程网关任务，请检查连接、模型及会话。')
          throw usageStop.failure(message) || failResult(message)
        }
        if (!seenSession) throw new Error('Claude 未返回可恢复的原生会话。')
        if (!emittedText && typeof message.result === 'string')
          await emit({ type: 'text', value: message.result, itemId: 'claude-seg-' + segmentSeq })
        const apiDurationMs =
          typeof message.duration_api_ms === 'number' && Number.isFinite(message.duration_api_ms) && message.duration_api_ms > 0
            ? Math.round(message.duration_api_ms)
            : accumulatedApiMs > 0
              ? Math.round(accumulatedApiMs)
              : typeof message.duration_ms === 'number' && Number.isFinite(message.duration_ms) && message.duration_ms > 0
                ? Math.round(message.duration_ms)
                : currentApiDurationMs()
        const u = message.usage
        const modelNames = message.modelUsage && typeof message.modelUsage === 'object'
          ? Object.keys(message.modelUsage) : []
        const model = reportedModel || (modelNames.length === 1 && modelNames[0]) || selectedModel
        const steps = isCount(message.num_turns)
          ? message.num_turns : stepUsageByMsgId.size || undefined
        await emit({ type: 'turnStats', value: {
          ...(model && { model }),
          ...(steps !== undefined && { steps }),
          ...(isCount(message.duration_api_ms) && { modelTimeMs: message.duration_api_ms }),
          ...(typeof message.total_cost_usd === 'number' && Number.isFinite(message.total_cost_usd) && message.total_cost_usd >= 0 && { costUsd: message.total_cost_usd }),
        } })
        const hasResultUsage =
          u &&
          [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens].some(
            isCount,
          )
        if (hasResultUsage) {
          const metrics = disjointTurnMetrics({
            uncachedInputTokens: u.input_tokens || 0,
            cachedInputTokens: u.cache_read_input_tokens,
            cacheCreationTokens: u.cache_creation_input_tokens || 0,
            outputTokens: u.output_tokens || 0,
            durationMs: apiDurationMs,
            model,
          })
          if (metrics) await emit({ type: 'metrics', value: metrics })
        } else if (message.modelUsage && typeof message.modelUsage === 'object') {
          const entries = Object.entries(message.modelUsage)
          let uncached = 0, cached = 0, created = 0, out = 0
          let cacheReported = true
          for (const [, mu] of entries) {
            if (!mu || typeof mu !== 'object') continue
            if (!isCount(mu.cacheReadInputTokens)) cacheReported = false
            uncached += isSafeInteger(mu.inputTokens) ? mu.inputTokens : 0
            cached += isSafeInteger(mu.cacheReadInputTokens) ? mu.cacheReadInputTokens : 0
            created += isSafeInteger(mu.cacheCreationInputTokens) ? mu.cacheCreationInputTokens : 0
            out += isSafeInteger(mu.outputTokens) ? mu.outputTokens : 0
          }
          const metrics = disjointTurnMetrics({
            uncachedInputTokens: uncached,
            cachedInputTokens: cached,
            cacheReported,
            cacheCreationTokens: created,
            outputTokens: out,
            durationMs: apiDurationMs,
            model,
          })
          if (metrics) await emit({ type: 'metrics', value: metrics })
        } else if (stepUsageByMsgId.size > 0) {
          await emitAggregatedMetrics(apiDurationMs)
        }
        if (pendingReports.size) {
          clearTimeout(reportWait)
          reportWait = setTimeout(() => stop('SIGKILL'),backgroundWaitMs).unref()
          segmentSeq++
          streamed = false
          emittedText = false
          turnHasTool = false
          continue
        }
        clearTimeout(reportWait)
        // Older CLIs may lack the metrics controls. A completed native turn
        // stays successful if either optional status request fails or stalls.
        const deadline = setTimeout(() => stop('SIGKILL'), 4000)
        try {
          const raw = await control({ subtype: 'get_context_usage', detail: 'summary' }, '').catch(
            () => null,
          )
          const value = contextUsage(
            raw?.totalTokens,
            raw?.rawMaxTokens || raw?.maxTokens,
            raw?.model,
          )
          if (value) await emit({ type: 'context', value })
          // A gateway quota lookup uses its own network timeout. It must not
          // terminate the local process while a title or background task is pending.
          if (relay) clearTimeout(deadline)
          const quota = await readQuota().catch(() => null)
          if (quota) await emit({ type: 'quota', value: quota })
        } finally {
          clearTimeout(deadline)
        }
        const description = titleRequest?.()
        if (description && child.exitCode === null && !child.signalCode && !signal?.aborted) {
          let deadline: NodeJS.Timeout | undefined
          try {
            const title = control({ subtype: 'generate_session_title', description, persist: false }, '').catch(() => null)
            const result = await Promise.race([title, new Promise<null>(resolve => { deadline = setTimeout(() => resolve(null), 6000) })])
            if (result?.title) await emit({ type: 'title', value: result.title })
          } finally { clearTimeout(deadline) }
        }
        if (agents.hasAgents()) {
          // Print mode can finish the parent turn before a known background
          // agent. Allow Claude's normal wait at EOF, then its usual flush grace.
          child.stdin.end()
          let waitingForBackground = agents.hasBackground()
          let reap = setTimeout(() => stop('SIGKILL'), waitingForBackground ? backgroundWaitMs : shutdownGraceMs)
          try {
            for await (const frame of messages) {
              await observeAgents(frame)
              if (waitingForBackground && !agents.hasBackground()) {
                waitingForBackground = false
                clearTimeout(reap)
                reap = setTimeout(() => stop('SIGKILL'), shutdownGraceMs)
              }
            }
            await onClose
            await agents.settle(child.signalCode === 'SIGKILL')
          } finally { clearTimeout(reap) }
        }
        return
      }
    }
    throw new Error(signal?.aborted ? '任务已取消。' : 'Claude 原生进程已退出，任务未完成。')
  } finally {
    clearTimeout(reportWait)
    reviewBridge?.close()
    clearTimeout(timer)
    child.stdin.end()
    input.close()
    // Give the native client time to flush its session before forcing exit.
    const reap = setTimeout(() => stop('SIGKILL'), shutdownGraceMs)
    await onClose
    clearTimeout(reap)
    signal?.removeEventListener('abort', abort)
  }
}
