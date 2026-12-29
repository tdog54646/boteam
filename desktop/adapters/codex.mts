import type {
  AccountRequest, AgentAccount, AgentApprove, AgentModel, AgentOptions, AgentScope, AgentTask, Awaitable,
  Detection, DetectRequest, FollowupRequest, ForkRequest, GoalRequest, LoginRequest, LoginState, NativeRequest,
  PrepareRequest, QuotaReport, QuotaRequest, Subscription, SubscriptionRequest, TerminalProgram, TerminalRequest,
} from './types.mts'
import type {
  CodexConfig, CodexExtensionInput, CodexHints, CodexLimits, CodexMessage, CodexPermissions, CodexSession, CollaborationMode,
} from './codex-types.mts'
import { codexCredits } from './codex-credits.mts'
import { hasKey, isErrorCode, isRecord, isSafeInteger } from '../../shared/guards.mts'
import { isDeepStrictEqual } from 'node:util'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { isSystemAccount, nativeLoginMessage, authExpiredError } from '../../shared/auth-errors.mts'
import { redact } from '../native.mts'
import { CodexRpc, nativeError } from './codex-rpc.mts'
import { dispatchUnavailable, needsWorkerBridge, openReviewBridge, type ReviewBridge } from './group-review-tool.mts'

import {
  allowsAutoReview, checkedGoal, extensionCatalog, goalFields, hasPlanMode,
  nativeFeatures, parkActiveGoal, readGoal, resolveExtensions, respondToQuestions, validateExtensionIds,
} from './codex-composer.mts'
import { sampleCodexFollowup } from './codex-followup.mts'
import { launchCodexTerminal } from './codex-terminal.mts'
import { stageFork, verifyFork } from './codex-fork.mts'
import { codexCommands, compactThread, installedMethods, mcpInfo } from './codex-slash.mts'
import { codexUsageStop } from './usage-limit-stop.mts'
import { contextUsage, imageSnapshots, inclusiveTurnMetrics, quotaWindow, type TokenBreakdown } from './usage.mts'
import { codexActivity, commandActivity, fileActivity, toolCallActivity } from './chat-activity.mts'
import { codexSubagents } from './codex-subagents.mts'

export const pluginTools = true
export const managerTools = true
export const permissionModes = [
  'default',
  'ask',
  'native',
  'auto-review',
  'read-only',
  ...(process.platform === 'darwin' ? ['full'] : []),
]
const paidPlans = new Set([
  'go',
  'plus',
  'pro',
  'prolite',
  'team',
  'business',
  'self_serve_business_usage_based',
  'enterprise',
  'enterprise_cbp_usage_based',
  'edu',
])
// Free ChatGPT accounts can run Codex. Only paid plans get a subscription rail badge.
const supportedPlans = new Set([...paidPlans,'free'])
const invalidIdentity = '无法确认 Codex 订阅身份，请用 ChatGPT 重新授权。'
const mismatch = 'Codex 当前身份与绑定的用户或工作区不一致，已停止派活。'
const expired = 'Codex 访问令牌已过期，请在原客户端刷新登录，或在此重新授权。'

class ProfileError extends Error {
  status: 'blocked' | 'login'
  declare authExpired?: boolean
  constructor(message: string, status: ProfileError['status'] = 'blocked') {
    super(message)
    this.status = status
    if (status === 'login') this.authExpired = true
  }
}

async function plainDir(dir: string, create = false) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir))
    throw new ProfileError('需要 Codex 配置目录的绝对路径。')
  if (create) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(dir)
  if (!info.isDirectory() || info.isSymbolicLink())
    throw new ProfileError('Codex 配置目录必须是独立的本机目录。')
}

// Open the file itself with O_NOFOLLOW. A selected profile must never redirect us to credentials elsewhere.
async function readProfileFile(dir: string, filename: string, maxBytes: number) {
  const file = await fs.open(
    path.join(dir, filename),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const s = await file.stat()
    if (!s.isFile() || s.size > maxBytes || (process.getuid && s.uid !== process.getuid()))
      throw new ProfileError('无法安全读取所选 Codex 配置。')
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

async function configHints(source: string): Promise<CodexHints> {
  let config: string
  try {
    config = await readProfileFile(source, 'config.toml', 1024 * 1024)
  } catch (e) {
    if (isErrorCode(e, 'ENOENT')) return {}
    throw e
  }
  // Only copy a simple native top-level model hint. No arbitrary source configuration enters the runtime.
  const [top = ''] = config.split(/^\s*\[/m, 1)
  const hint = (name: string) =>
    top.match(
      new RegExp('^\\s*' + name + '\\s*=\\s*["\']([^"\'\\r\\n]+)["\']\\s*(?:#.*)?$', 'm'),
    )?.[1]
  const provider = hint('model_provider')
  const model = hint('model')
  const openaiUrl = hint('openai_base_url')?.replace(/\/$/, '')
  const chatgptUrl = hint('chatgpt_base_url')?.replace(/\/$/, '')
  const external =
    (provider && provider !== 'openai') ||
    (openaiUrl && openaiUrl !== 'https://chatgpt.com/backend-api/codex') ||
    (chatgptUrl && chatgptUrl !== 'https://chatgpt.com/backend-api') ||
    /^\s*\[\s*model_providers\.(?:"openai"|'openai'|openai)\s*\]/m.test(config)
  return {
    external: Boolean(external),
    store: hint('cli_auth_credentials_store'),
    model: /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,79}$/.test(model || '') ? model : undefined,
    effort: hint('model_reasoning_effort'),
  }
}

interface Credential {
  token: string
  workspace: string
  workspaceName?: string
  email: string
  identity: string
  expires: number
  plan?: string
}

async function credential(source: string): Promise<Credential> {
  let raw: unknown
  try {
    raw = JSON.parse(await readProfileFile(source, 'auth.json', 128 * 1024))
  } catch (e) {
    if (isErrorCode(e, 'ENOENT'))
      throw new ProfileError(
        '未发现可复用的 Codex 文件登录。使用系统钥匙串的账号可在此重新授权。',
        'login',
      )
    throw new ProfileError('无法安全读取 Codex 原生登录文件。')
  }
  if (!isRecord(raw) || (raw.auth_mode && raw.auth_mode !== 'chatgpt') || raw.OPENAI_API_KEY)
    throw new ProfileError('该配置未使用 ChatGPT 订阅登录。')
  const tokens = raw.tokens
  if (!isRecord(tokens) || typeof tokens.access_token !== 'string') throw new ProfileError(invalidIdentity)
  const token = tokens.access_token
  const [encodedHeader, payload, signature, extra] = token.split('.', 4)
  let claims: unknown
  try {
    if (!encodedHeader || !payload || !signature || extra !== undefined) throw new Error()
    const header: unknown = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
    if (!isRecord(header) || header.alg !== 'RS256') throw new Error()
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    throw new ProfileError(invalidIdentity)
  }
  if (!isRecord(claims)) throw new ProfileError(invalidIdentity)
  const workspace = tokens.account_id
  const auth = claims['https://api.openai.com/auth']
  const profile = claims['https://api.openai.com/profile']
  const email = (isRecord(profile) && profile.email) || claims.email
  if (
    !isRecord(auth) ||
    claims.iss !== 'https://auth.openai.com' ||
    typeof claims.sub !== 'string' ||
    !claims.sub ||
    typeof workspace !== 'string' ||
    !workspace ||
    workspace !== auth.chatgpt_account_id ||
    typeof email !== 'string' ||
    !email ||
    email.length > 320 ||
    /[\r\n\0]/.test(email) ||
    typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)
  )
    throw new ProfileError(invalidIdentity)
  // Labels are display-only. The authenticated subject and workspace ID
  // still determine ownership, including when two workspaces use one email.
  const workspaceName = [auth.workspace_name,isRecord(profile) && profile.workspace_name]
    .find((name):name is string=>typeof name==='string' && !!name.trim() && name.length<=160 &&
      !/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(name))
  const identity =
    'codex:' +
    createHash('sha256')
      .update(JSON.stringify([claims.sub, workspace]))
      .digest('hex')
  return {
    token,
    workspace,
    workspaceName:workspaceName?.trim(),
    email,
    identity,
    expires: claims.exp * 1000,
    plan: typeof auth.chatgpt_plan_type === 'string' ? auth.chatgpt_plan_type : undefined,
  }
}

// Resolve the provider from the actual native configuration, including project and managed layers.
async function verifyTransport(rpc: CodexRpc, cwd: string, store = 'ephemeral') {
  const { config } = await rpc.request('config/read', { cwd, includeLayers: false })
  if (
    !config ||
    config.model_provider !== 'openai' ||
    config.cli_auth_credentials_store !== store ||
    config.forced_login_method !== 'chatgpt' ||
    config.chatgpt_base_url !== 'https://chatgpt.com/backend-api/' ||
    config.model_providers?.openai ||
    config.openai_base_url !== 'https://chatgpt.com/backend-api/codex'
  ) {
    throw new ProfileError('Codex 的有效服务地址或认证方式不匹配，已阻止使用该登录。')
  }
}

async function attest(rpc: CodexRpc, auth: Credential) {
  if (auth.expires <= Date.now()) throw new ProfileError(expired, 'login')
  await rpc.request('account/login/start', {
    type: 'chatgptAuthTokens',
    accessToken: auth.token,
    chatgptAccountId: auth.workspace,
    chatgptPlanType: auth.plan,
  })
  const { account } = await rpc.request('account/read', { refreshToken: false })
  if (
    account?.type !== 'chatgpt' ||
    typeof account.email !== 'string' ||
    account.email.toLowerCase() !== auth.email.toLowerCase()
  )
    throw new ProfileError(invalidIdentity)
  return { identity: auth.identity, email: account.email, plan: account.planType }
}

async function temporary<T>(fn: (source: string) => Promise<T>): Promise<T> {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), 'boteam-codex-'))
  try {
    return await fn(source)
  } finally {
    await fs.rm(source, { recursive: true, force: true })
  }
}

function diagnostic(e: unknown) {
  return e instanceof ProfileError
    ? e.message
    : '无法检查 Codex 原生配置，请检查 CLI、目录权限和登录状态。'
}

function codexQuota(result: CodexLimits, model?: string): QuotaReport | undefined {
  const buckets = result?.rateLimitsByLimitId
  const direct = result?.rateLimits
  const specific = model && (buckets?.[model] || (direct?.limitId === model && direct))
  const limits =
    specific ||
    buckets?.codex ||
    (!direct?.limitId || direct.limitId === 'codex' ? direct : undefined)
  const windows = [limits?.primary, limits?.secondary].flatMap((w) =>
    w && Number.isFinite(w.usedPercent)
      ? quotaWindow(w.windowDurationMins, 100 - w.usedPercent, typeof w.resetsAt === 'number' ? w.resetsAt * 1000 : undefined) || []
      : [],
  )
  if (windows.length)
    return { windows, ...(specific ? { scope: 'model', model } : { scope: 'account' }) }
  return undefined
}

async function readQuota(rpc: CodexRpc, model?: string, wait = 3500) {
  try {
    return codexQuota(await rpc.request('account/rateLimits/read', {}, wait), model)
  } catch {
    // Quota may be unavailable for a verified account.
  }
  return undefined
}

function quotaSummary(quota?: QuotaReport) {
  if (!quota) return
  const parts = quota.windows.map(({ minutes, remainingPercent, resetsAt }) => {
    const label =
      minutes % 1440 === 0
        ? minutes / 1440 + ' 天'
        : minutes % 60 === 0
          ? minutes / 60 + ' 小时'
          : minutes + ' 分钟'
    return (
      label +
      '剩余 ' +
      remainingPercent +
      '%' +
      (resetsAt ? '，' + new Date(resetsAt).toISOString() + ' 重置' : '')
    )
  })
  return parts.join(' · ') + '（读取于 ' + new Date().toISOString() + '）'
}

async function modelCatalog(rpc: CodexRpc, hints: CodexHints): Promise<Pick<AgentOptions, 'models' | 'defaultModel'>> {
  const models: AgentModel[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null | undefined, defaultModel: string | undefined
  do {
    const page = await rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) })
    if (!Array.isArray(page?.data)) throw new Error('Codex 未返回模型列表。')
    for (const item of page.data) {
      if (!item?.model || item.hidden || models.some((m) => m.id === item.model)) continue
      const efforts = (item.supportedReasoningEfforts || [])
        .filter((e) => typeof e.reasoningEffort === 'string')
        .map((e) => ({ id: e.reasoningEffort, label: e.reasoningEffort }))
      models.push({
        id: item.model,
        label: item.displayName || item.model,
        efforts,
        defaultEffort: item.defaultReasoningEffort,
      })
      if (item.isDefault) defaultModel = item.model
    }
    cursor = page.nextCursor
    if (cursor && seenCursors.has(cursor)) throw new Error('Codex 模型列表分页异常。')
    if (cursor) seenCursors.add(cursor)
  } while (cursor)
  // A custom provider can configure a model not present in the hosted OpenAI catalog.
  if (hints.systemDefault && hints.model && !models.some(m => m.id === hints.model))
    models.unshift({id:hints.model,label:hints.model,efforts:hints.effort ? [{id:hints.effort,label:hints.effort}] : [],defaultEffort:hints.effort})
  if (models.some((m) => m.id === hints.model)) defaultModel = hints.model
  return { models, defaultModel }
}

export async function detect({ source, bin, appInstalled, signal }: DetectRequest): Promise<Detection> {
  if (!bin)
    return {
      status: 'missing',
      reason: appInstalled ? '已找到桌面端，但未找到可执行的 Codex CLI。' : '未找到 Codex CLI。',
    }
  try {
    await plainDir(source)
    const hints = await configHints(source)
    if (hints.store === 'keyring' || hints.store === 'auto' || hints.store === 'ephemeral')
      throw new ProfileError('该配置使用独立凭据存储，请通过 BoTeam 的原生登录添加账号。')
    const auth = await credential(source)
    return await temporary<Detection>(async (scratch) => {
      const rpc = new CodexRpc({ bin, source: scratch, signal })
      try {
        await rpc.initialize()
        await verifyTransport(rpc, scratch)
        const info = await attest(rpc, auth)
        const reason = hints.external
          ? '所选配置使用自定义模型服务，请使用官方 ChatGPT 授权。'
          : !supportedPlans.has(info.plan ?? '')
            ? '未能核实该账号具有 ChatGPT 订阅套餐。'
            : undefined
        const { defaultModel } = await modelCatalog(rpc, hints)
        const quota = quotaSummary(await readQuota(rpc, defaultModel, 1500))
        return {
          ...info,
          ...(auth.workspaceName && {organization:auth.workspaceName}),
          model: defaultModel,
          quota,
          status: reason ? 'blocked' : 'ready',
          reason,
        }
      } finally {
        await rpc.close()
      }
    })
  } catch (e) {
    if (isErrorCode(e, 'ENOENT')) return { status: 'login', reason: '尚未找到 Codex 配置目录。' }
    return { status: e instanceof ProfileError ? e.status : 'blocked', reason: diagnostic(e) }
  }
}

export async function prepare({ candidate, profile, existing }: PrepareRequest): Promise<Detection> {
  const verified = await detect(candidate)
  if (
    !verified.identity ||
    verified.identity !== candidate.identity ||
    (existing?.identity && existing.identity !== verified.identity)
  )
    throw new Error(verified.reason || mismatch)
  await plainDir(profile, true)
  if ((await fs.realpath(profile)) === (await fs.realpath(candidate.source)))
    throw new Error('账号登录目录与会话目录必须独立。')
  return {
    provider: 'codex',
    bin: candidate.bin,
    source: profile,
    credentialSource: candidate.source,
    managed: candidate.managed === true,
    ...verified,
  }
}

export async function login({ source, bin, openUrl, signal }: LoginRequest) {
  await plainDir(source, true)
  const rpc = new CodexRpc({ source, bin, signal, managed: true })
  try {
    await rpc.initialize()
    await verifyTransport(rpc, source, 'file')
    const { authUrl, loginId } = await rpc.request('account/login/start', { type: 'chatgpt' })
    let url: URL
    try {
      url = new URL(authUrl ?? '')
    } catch {
      throw new Error('Codex 返回了无效的登录地址。')
    }
    if (
      !loginId ||
      url.protocol !== 'https:' ||
      url.hostname !== 'auth.openai.com' ||
      url.username ||
      url.password ||
      url.port
    )
      throw new Error('Codex 未返回官方授权地址。')
    await openUrl(url.href)
    for (;;) {
      const msg = await rpc.next()
      if (msg.id !== undefined) rpc.unsupported(msg.id)
      else if (msg.method === 'account/login/completed' && msg.params.loginId === loginId) {
        if (!msg.params.success) throw new Error('Codex 登录未完成，请重试。')
        return
      }
    }
  } finally {
    await rpc.close()
  }
}

const refreshes = new Map<string, Promise<Credential>>()
async function managedCredential(account: AgentAccount, source: string, initial: Credential) {
  if (!account.managed || initial.expires > Date.now() + 60000) return initial
  // Refresh belongs solely to the app-owned, signed-in profile. Concurrent bots share this native refresh.
  let job = refreshes.get(source)
  if (!job) {
    job = (async () => {
      const rpc = new CodexRpc({
        bin: account.bin,
        source,
        managed: true,
      })
      try {
        await rpc.initialize()
        await verifyTransport(rpc, source, 'file')
        await rpc.request('account/read', { refreshToken: true })
        return await credential(source)
      } finally {
        await rpc.close()
      }
    })().finally(() => refreshes.delete(source))
    refreshes.set(source, job)
  }
  return await job
}

const toolNames = {
  commandExecution: '执行命令',
  fileChange: '修改文件',
  mcpToolCall: '调用 MCP 工具',
  imageView: '查看图片',
  dynamicToolCall: '调用原生工具',
}
const verbs = new Set([
  'git',
  'ls',
  'pwd',
  'cat',
  'head',
  'tail',
  'find',
  'rg',
  'grep',
  'sed',
  'awk',
  'mkdir',
  'touch',
  'mv',
  'cp',
  'rm',
  'chmod',
  'sh',
  'bash',
  'zsh',
  'npm',
  'pnpm',
  'yarn',
  'node',
  'python',
  'python3',
  'cargo',
  'go',
  'make',
  'echo',
  'curl',
  'wget',
  'open',
])
const subcommands = new Set([
  'add',
  'branch',
  'build',
  'checkout',
  'clean',
  'clone',
  'commit',
  'diff',
  'fetch',
  'install',
  'log',
  'merge',
  'pull',
  'push',
  'rebase',
  'reset',
  'restore',
  'rm',
  'run',
  'status',
  'switch',
  'test',
  'update',
])
const operators = new Set(['&&', '||', '|', ';', '>', '>>', '<', '2>', '2>>', '&'])

function shownPath(value: unknown) {
  if (typeof value !== 'string' || !value || /[\r\n\x00-\x1f]/.test(value)) return '［路径已隐藏］'
  return redact(value).slice(0, 320)
}

function commandSummary(command: unknown) {
  if (typeof command !== 'string') return '执行原生命令（未提供命令文本）'
  // Summarize shell text for display only. Never pass the displayed text to a shell.
  const wrapper = command.trim().match(/^(?:\S*\/)?(?:ba|z)?sh\s+-(?:l?c|cl)\s+(['"])([\s\S]+)\1$/)
  const parts =
    (wrapper?.[2] || command).match(/"[^"\n]*"|'[^'\n]*'|&&|\|\||[12]?>>?|[;<|&]|[^\s;<|&>]+/g) ||
    []
  const result: string[] = []
  let executable = true,
    secret = false,
    literal = false
  for (const raw of parts.slice(0, 48)) {
    const token = raw.replace(/^(['"])(.*)\1$/, '$2')
    if (operators.has(raw)) {
      result.push(raw)
      executable = ['&&', '||', '|', ';', '&'].includes(raw)
      secret = false
      literal = false
    } else if (executable) {
      const verb = path.basename(token)
      result.push(verbs.has(verb) ? verb : '［自定义命令］')
      executable = false
      literal = ['echo', 'printf'].includes(verb)
    } else if (secret || literal) {
      if (result.at(-1) !== '［参数已隐藏］') result.push('［参数已隐藏］')
      secret = false
    } else if (/^--?[a-zA-Z0-9][\w-]{0,50}$/.test(token)) {
      result.push(token)
      secret =
        /token|password|passphrase|secret|authorization|header|cookie|api-key|^-H$|^-u$/i.test(
          token,
        )
    } else if (
      /^(?:[.~]?\/|\.\.\/)[\p{L}\p{N}/._ -]*$/u.test(token) ||
      /^[\w.-]+\.(?:js|mjs|ts|py|json|md|txt|toml|sh|tsx|css|html)$/.test(token)
    ) {
      result.push(shownPath(token))
    } else if (subcommands.has(token)) result.push(token)
    else if (/^https?:\/\//.test(token)) {
      try {
        result.push(new URL(token).origin)
      } catch {
        result.push('［网址已隐藏］')
      }
    } else if (result.at(-1) !== '［参数已隐藏］') result.push('［参数已隐藏］')
  }
  if (parts.length > 48) result.push('…')
  return result.join(' ').slice(0, 1500) || '执行原生命令'
}

function permissionScope(request: CodexPermissions) {
  const rows: string[] = []
  if (request.network?.enabled) rows.push('允许访问网络')
  const file = request.fileSystem
  if (file) {
    for (const [mode, paths] of [
      ['读取', file.read],
      ['写入', file.write],
    ]) {
      if (Array.isArray(paths))
        rows.push(...paths.slice(0, 10).map((p) => mode + ' ' + shownPath(p)))
    }
    for (const e of (file.entries || []).slice(0, 10)) {
      const target = e.path?.path || e.path?.pattern || e.path?.value?.kind
      rows.push(
        (e.access === 'write' ? '写入' : e.access === 'read' ? '读取' : '文件范围') +
          ' ' +
          shownPath(target),
      )
    }
    if (!rows.length) rows.push('额外的文件系统权限')
  }
  return rows.join('\n') || '额外的本地访问权限'
}

async function requestApproval(rpc: CodexRpc, msg: CodexMessage, approve: AgentApprove, changedFiles: Map<string, string[]>) {
  const { method, id, params: p } = msg
  if (id === undefined) return
  const command = method === 'item/commandExecution/requestApproval'
  const files = method === 'item/fileChange/requestApproval'
  const access = method === 'item/permissions/requestApproval'
  if (!command && !files && !access) return rpc.unsupported(id)
  const requested = p.permissions || {}
  const title = command ? '命令执行审批' : files ? '文件修改审批' : '权限审批'
  const lines: string[] = []
  if (command) {
    lines.push(commandSummary(p.command))
    if (p.cwd) lines.push('工作目录 ' + shownPath(p.cwd))
    if (p.networkApprovalContext?.host)
      lines.push('网络主机 ' + shownPath(p.networkApprovalContext.host))
  } else if (files) {
    lines.push(...(p.itemId && changedFiles.get(p.itemId) || []))
    if (p.grantRoot) lines.push('授权目录 ' + shownPath(p.grantRoot))
    if (!lines.length) lines.push('Codex 请求修改文件，原生工具未提供路径。')
  } else lines.push(permissionScope(requested))
  const detail = lines.join('\n')
  const allow = await rpc.decision(approve, { title, detail })
  const result = access
    ? {
        scope: 'turn',
        permissions: allow
          ? {
              ...(requested.network != null && {network: requested.network}),
              ...(requested.fileSystem != null && {fileSystem: requested.fileSystem}),
            }
          : {},
      }
    : { decision: allow ? 'accept' : 'decline' }
  rpc.send({ id, result })
}

function contextHome(parent: string, chatId: string, botId: string) {
  const key = createHash('sha256').update(JSON.stringify([chatId, botId])).digest('hex')
  return path.join(parent, 'contexts', key)
}

async function sessionHome(parent: string, chatId?: string, botId?: string, threadId?: string | null) {
  if (!chatId || !botId) return parent
  const context = contextHome(parent, chatId, botId)
  // Early versions placed all sessions in the account home. Keep an existing thread resumable.
  if (threadId) {
    try {
      await plainDir(context)
      return context
    } catch (e) {
      if (!isErrorCode(e, 'ENOENT')) throw e
    }
    try {
      await plainDir(path.join(parent, 'sessions'))
      return parent
    } catch (e) {
      if (!isErrorCode(e, 'ENOENT')) throw e
    }
  }
  await plainDir(path.dirname(context), true)
  await plainDir(context, true)
  return context
}

async function boundCredential(account: AgentAccount) {
  const {credentialSource} = account
  if (!credentialSource) throw new ProfileError('需要 Codex 配置目录的绝对路径。')
  await plainDir(account.source)
  await plainDir(credentialSource)
  const hints = await configHints(credentialSource)
  if (hints.external || ['keyring', 'auto', 'ephemeral'].includes(hints.store ?? ''))
    throw new Error('原始 Codex 服务或凭据存储已变更，请重新绑定。')
  let auth = await credential(credentialSource)
  if (auth.identity !== account.identity) throw new Error(mismatch)
  auth = await managedCredential(account, credentialSource, auth)
  if (auth.identity !== account.identity) throw new Error(mismatch)
  return { auth, hints, credentialSource }
}

export async function terminal(request: TerminalRequest): Promise<TerminalProgram> {
  const {account,signal}=request
  await withBoundAccount(account,signal,async()=>{})
  return launchCodexTerminal(request,async target=>{await boundCredential(target)})
}

async function boundSession(rpc: CodexRpc, cwd: string, auth: Credential) {
  await rpc.initialize()
  await verifyTransport(rpc, cwd)
  const info = await attest(rpc, auth)
  if (!supportedPlans.has(info.plan ?? '')) throw new Error('未能核实此账号具有 ChatGPT 订阅。')
  return info
}

type SessionWork<T> = (
  rpc: CodexRpc, hints: CodexHints, verified: {email: string; identity?: string}, home: string,
) => Awaitable<T>

async function withSystemAccount<T>(
  account: Pick<AgentAccount, 'bin' | 'source'> & {identity?: string},
  signal: AbortSignal | undefined, cwd: string, permission: string, work: SessionWork<T>, sampleDirectory?: string,
): Promise<T> {
  const rpc = new CodexRpc({source:account.source,bin:account.bin,signal,systemDefault:true,sampleDirectory,
    readNativePolicy:permission === 'native' || permission === 'auto-review'})
  try {
    await rpc.initialize()
    const {config} = await rpc.request('config/read',{cwd,includeLayers:false})
    const authentication = await rpc.request('account/read',{refreshToken:false})
    if (authentication.requiresOpenaiAuth === true && !authentication.account)
      throw authExpiredError(nativeLoginMessage('codex'))
    const hints: CodexHints = {systemDefault:true,provider:config.model_provider || 'openai',
      model:config.model,effort:config.model_reasoning_effort,
      subscriptionTransport:authentication.account?.type==='chatgpt' && !config.model_providers?.openai &&
        (!config.openai_base_url || config.openai_base_url === 'https://chatgpt.com/backend-api/codex') &&
        (!config.chatgpt_base_url || config.chatgpt_base_url.replace(/\/$/,'') === 'https://chatgpt.com/backend-api')}
    applyNativePolicy(hints,config,permission)
    const email = authentication.account?.email
    return await work(rpc,hints,{identity:account.identity,email:typeof email === 'string' && email || 'Codex · 本机 CLI'},account.source)
  } finally { await rpc.close() }
}

export async function inspectNative({bin,source,signal}: NativeRequest): Promise<LoginState> {
  try {
    await withSystemAccount({bin,source},signal,os.tmpdir(),'native',() => {})
    return 'signed-in'
  } catch (error) {
    signal?.throwIfAborted()
    if (isRecord(error) && error.authExpired) return 'signed-out'
    return 'unknown'
  }
}

function applyNativePolicy(hints: CodexHints,config: CodexConfig,permission: string) {
  if (permission === 'native') hints.nativePolicy = {
    sandbox:config.sandbox_mode || 'read-only',
    approvalPolicy:config.approval_policy || 'on-request',
    approvalsReviewer:config.approvals_reviewer || 'user',
  }
  const sandbox = config.sandbox_workspace_write
  if (sandbox && (permission === 'auto-review' || hints.nativePolicy?.sandbox === 'workspace-write'))
    hints.workspaceSandbox = Object.fromEntries(['writable_roots','network_access','exclude_tmpdir_env_var','exclude_slash_tmp']
      .filter(key => sandbox[key] != null).map(key => ['sandbox_workspace_write.' + key,sandbox[key]]))
}

async function withBoundAccount<T>(account: AgentAccount, signal: AbortSignal,
  work: (rpc: CodexRpc, hints: CodexHints, workspace?: string) => Promise<T>): Promise<T> {
  if (isSystemAccount(account)) return withSystemAccount(account,signal,os.tmpdir(),'native',(rpc,hints)=>work(rpc,hints))
  const { auth, hints } = await boundCredential(account)
  return temporary(async (scratch) => {
    const rpc = new CodexRpc({ source: scratch, bin: account.bin, signal })
    try {
      await boundSession(rpc, scratch, auth)
      return await work(rpc, hints, auth.workspace)
    } finally {
      await rpc.close()
    }
  })
}

export { singleTextReply as followupSuggestion, singleTextReply as answerPeerQuestion }
async function singleTextReply(scope: FollowupRequest) {
  const {account,signal}=scope
  return temporary(async dir => {
    const sample=(rpc: CodexRpc,hints: CodexHints)=>sampleCodexFollowup(rpc,hints,scope,dir)
    if (isSystemAccount(account)) return withSystemAccount(account,signal,dir,'read-only',sample,dir)
    const {auth,hints}=await boundCredential(account)
    const rpc=new CodexRpc({source:dir,bin:account.bin,signal,sampleDirectory:dir})
    try {
      await boundSession(rpc,dir,auth)
      return await sample(rpc,hints)
    } finally { await rpc.close() }
  })
}

export function resetCredits(input: import('./types.mts').ResetRequest) {
  return withBoundAccount(input.account,input.signal,(rpc,hints,workspace)=>codexCredits(rpc,hints,workspace,input))
}

export function quota({ account, model, signal }: QuotaRequest) {
  return withBoundAccount(account, signal, (rpc, hints) => readQuota(rpc, model || hints.model))
}

export function subscription({ account, signal, reportEmail }: SubscriptionRequest): Promise<Subscription | null> {
  return withBoundAccount(account, signal, async (rpc, hints) => {
    if (hints.systemDefault && (hints.provider !== 'openai' || !hints.subscriptionTransport)) return null
    const { account: login } = await rpc.request('account/read', { refreshToken: false })
    if (login?.type !== 'chatgpt' || typeof login.email !== 'string') return null
    if (isSystemAccount(account)) reportEmail?.(login.email)
    if (!paidPlans.has(login.planType ?? '')) return null
    const limits = await rpc.request('account/rateLimits/read', {}, 8000)
    const plan = limits?.rateLimits?.planType
    if (!plan || !paidPlans.has(plan)) return null
    // An email may own multiple ChatGPT workspaces. Merge aliases only when the
    // authenticated quota response identifies the same workspace and user.
    const email = login.email.toLowerCase()
    const scope = limits.accountId || account.id
    return { key: createHash('sha256').update(JSON.stringify([email, scope])).digest('hex'), email, plan,
      ...(!limits.accountId ? {unscoped:true} : {}) }
  })
}

export function options({ account, signal }: AccountRequest): Promise<AgentOptions> {
  return withBoundAccount(account, signal, async (rpc, hints) => {
    const { models, defaultModel } = await modelCatalog(rpc, hints)
    for (const model of models) {
      if (model.efforts.some(level => level.id === hints.effort)) model.defaultEffort = hints.effort
    }
    const selected = models.find(model => model.id === defaultModel)
    return {
      models,
      defaultEffort: selected?.defaultEffort,
      defaultModel,
      efforts: selected?.efforts || [],
      ...(!models.length && { reason: '当前 Codex CLI 未提供可选模型列表。' }),
    }
  })
}

async function withTaskSession<T>(scope: AgentScope, work: SessionWork<T>): Promise<T> {
  const {
    account,
    bot,
    chatId,
    threadId,
    protectedPaths,
    signal,
    cwd,
    permission = 'default',
  } = scope
  if (!permissionModes.includes(permission)) throw new Error('所选 Codex 权限模式无效。')
  if (isSystemAccount(account)) return withSystemAccount(account,signal,cwd,permission,work)
  const { auth, hints, credentialSource } = await boundCredential(account)
  if (permission === 'native' || permission === 'auto-review') {
    const original = new CodexRpc({bin:account.bin, source:credentialSource, signal, readNativePolicy:true})
    try {
      await original.initialize()
      const {config} = await original.request('config/read', {cwd,includeLayers:false})
      applyNativePolicy(hints,config,permission)
    } finally { await original.close() }
  }
  const full = permission === 'full' || hints.nativePolicy?.sandbox === 'danger-full-access'
  if (full && (!Array.isArray(protectedPaths) || !protectedPaths.length))
    throw new Error('完全访问需要受保护的账号目录。')
  const source = await sessionHome(account.source, chatId, bot?.id, threadId)
  const rpc = new CodexRpc({
    source,
    bin: account.bin,
    signal,
    ...(full && { permissionMode: 'full', protectedPaths }),
  })
  try {
    const verified = await boundSession(rpc, cwd, auth)
    return await work(rpc, hints, verified, source)
  } finally {
    await rpc.close()
  }
}

// Goal lookup cannot see archived threads, even though thread/read can still
// identify their history. Restore only the thread bound to this chat and cwd.
async function restoreArchivedThread(rpc: CodexRpc, { threadId, cwd }: Pick<AgentScope, 'threadId' | 'cwd'>, home: string, originalError: unknown) {
  if (!threadId) throw originalError
  const { thread } = await rpc.request('thread/read', { threadId, includeTurns:false }).catch((error: unknown) => {
    if (isRecord(error) && error.rpcCode === -32600) throw originalError
    throw error
  })
  if (thread?.id !== threadId || thread.ephemeral !== false || typeof thread.path !== 'string' ||
      !thread.cwd || await fs.realpath(thread.cwd) !== await fs.realpath(cwd))
    throw new Error('Codex 未确认原会话的历史或工作目录。')

  const archive = path.join(await fs.realpath(home), 'archived_sessions')
  const file = await fs.realpath(thread.path)
  const name = path.basename(file)
  if (path.dirname(file) !== archive || !name.startsWith('rollout-') || !name.endsWith('-' + threadId + '.jsonl'))
    throw originalError
  const restored = await rpc.request('thread/unarchive', { threadId }).catch((error: unknown) => {
    if (isRecord(error) && error.rpcCode === -32601)
      throw new Error('原 Codex 会话已归档，当前 CLI 不支持自动恢复。请在 Codex 中取消归档后重试。')
    throw error
  })
  if (restored.thread?.id !== threadId) throw new Error('Codex 未确认恢复原会话。')
}

type ThreadScope = AgentScope & Pick<AgentTask, 'managerInstructions'> & ({ownServers?: undefined} | Pick<AgentTask, 'ownServers' | 'emit'>)
interface ThreadOptions {
  ephemeral?: boolean
  fork?: {parentId: string; path?: string}
  delegation?: ReviewBridge['config'] & Pick<ReviewBridge, 'toolNames'> & {optional: boolean}
}

async function openThread(rpc: CodexRpc, hints: CodexHints, scope: ThreadScope,
  { ephemeral = false, fork, delegation }: ThreadOptions = {}) {
  const { bot, cwd, permission = 'default' } = scope
  const threadId = ephemeral ? null : scope.threadId
  const { models, defaultModel } = await modelCatalog(rpc, hints)
  const choice = models.find((m) => m.id === (bot?.model || defaultModel))
  if (bot?.model && !choice) throw new Error('该订阅当前无法使用所选 Codex 模型，请重新选择。')
  if (bot?.effort && !choice?.efforts.some((e) => e.id === bot.effort))
    throw new Error('当前 Codex 模型不支持所选推理强度，请重新选择。')
  const preferredEffort = choice?.efforts.some((e) => e.id === hints.effort) && hints.effort
  const effort = bot?.effort || preferredEffort || choice?.defaultEffort
  const full = permission === 'full' || hints.nativePolicy?.sandbox === 'danger-full-access'
  const readOnly = permission === 'read-only' || permission === 'ask' || hints.nativePolicy?.sandbox === 'read-only'
  const automatic = permission === 'auto-review'
  const config = { ...hints.workspaceSandbox }
  const needsPlugin = delegation?.toolNames.some(name=>name.startsWith('plugin_'))
  if (needsPlugin && readOnly) throw new Error('只读模式无法挂载本轮插件工具。')
  if ((scope.ownServers?.length || needsPlugin) && !readOnly) {
    const {config:inherited} = await rpc.request('config/read',{cwd,includeLayers:false})
    if (needsPlugin && (!inherited || (inherited.mcp_servers!==undefined && !isRecord(inherited.mcp_servers)) ||
      Object.hasOwn(inherited.mcp_servers || {},'boteam') || scope.ownServers?.some(server=>server.name==='boteam')))
      throw new Error('无法确认插件服务可用，或原生 MCP 已有同名服务器 boteam。')
    for (const {name,...entry} of scope.ownServers??[]) {
      if (Object.hasOwn(inherited.mcp_servers || {},name)) {
        if ('emit' in scope) await scope.emit({type:'tool',kind:'meta',value:'已有同名原生 MCP 服务器，跳过 Bot 工具 ' + name})
      } else config['mcp_servers.' + name] = entry
    }
  }
  if (effort) config.model_reasoning_effort = effort
  if (delegation) {
    // Send the short-lived endpoint and bearer through stdio for this thread only.
    config['mcp_servers.boteam'] = {
      url: delegation.url,
      http_headers: delegation.headers,
      enabled_tools: delegation.toolNames,
      // Only per-turn tools with host-verified scope get this approval.
      tools: Object.fromEntries(delegation.toolNames.map(name => [name,{approval_mode:'approve'}])),
      required: !delegation.optional,
    }
  }
  const options = {
    modelProvider: hints.provider || 'openai',
    cwd,
    sandbox: full ? 'danger-full-access' : readOnly ? 'read-only' : 'workspace-write',
    approvalPolicy: full || permission === 'read-only' ? 'never' : 'on-request',
    ...(!full && {approvalsReviewer: automatic ? 'auto_review' : 'user'}),
    ...hints.nativePolicy,
    ...(choice && { model: choice.id }),
    ...(Object.keys(config).length && { config }),
  }
  const method = fork ? 'thread/fork' : threadId ? 'thread/resume' : 'thread/start'
  const opened = await rpc.request(method, {
    ...options,
    ...(scope.managerInstructions !== undefined && {developerInstructions:scope.managerInstructions}),
    ...(threadId && { threadId }),
    ...(ephemeral && { ephemeral: true }),
    ...(fork && { threadId: fork.parentId, path: fork.path, deferGoalContinuation: true, excludeTurns: true }),
  })
  if (fork && (opened.thread?.id === fork.parentId || opened.thread?.forkedFromId !== fork.parentId))
    throw new Error('Codex 未确认新分支的来源。')
  if (
    !opened.thread?.id ||
    (threadId && opened.thread.id !== threadId) ||
    opened.modelProvider !== (hints.provider || 'openai') ||
    !isDeepStrictEqual(opened.approvalPolicy,options.approvalPolicy) ||
    opened.sandbox?.type !==
      (full ? 'dangerFullAccess' : readOnly ? 'readOnly' : 'workspaceWrite') ||
    (!full && Boolean(opened.sandbox.networkAccess) !== Boolean(hints.workspaceSandbox?.['sandbox_workspace_write.network_access']))
  )
    throw new Error('Codex 未确认预期的原生会话或模型提供方。')
  if (
    ['auto_review','guardian_subagent'].includes(options.approvalsReviewer ?? '')
      ? !['auto_review', 'guardian_subagent'].includes(opened.approvalsReviewer ?? '')
      : options.approvalsReviewer && opened.approvalsReviewer && opened.approvalsReviewer !== options.approvalsReviewer
  )
    throw new Error('Codex 未确认所选原生审批方式。')
  if ((choice && opened.model !== choice.id) || (effort && opened.reasoningEffort !== effort))
    throw new Error('Codex 未确认所选模型或推理强度，请重新选择。')
  return opened
}

export function composerActions(scope: AgentScope) {
  return withTaskSession(scope, async (rpc, hints) => {
    // Opening a picker must never resume a durable thread or restart an active goal.
    const opened = await openThread(rpc, hints, scope, { ephemeral: true })
    const [featureResult, plan, reviewer, methods] = await Promise.allSettled([
      nativeFeatures(rpc, opened.thread.id),
      hasPlanMode(rpc),
      allowsAutoReview(rpc),
      installedMethods(scope.account.bin),
    ])
    const features = featureResult.status === 'fulfilled' ? featureResult.value : new Set<string>()
    const { found, partial } = await extensionCatalog(rpc, scope.cwd, opened, features)
    const actions = {
      plan: plan.status === 'fulfilled' && plan.value === true,
      goal: features.has('goals'),
      autoReview: features.has('guardian_approval') && reviewer.status === 'fulfilled' && reviewer.value === true,
      extensions: [...found.values()].map((item) => item.entry),
      ...((partial || featureResult.status === 'rejected' || methods.status === 'rejected') && {
        note: '部分原生功能列表当前不可用。',
      }),
    }
    return { ...actions, slashCommands: codexCommands(methods.status === 'fulfilled' ? methods.value : undefined, actions) }
  })
}

export async function slashInfo(scope: AgentScope, { name }: {name: string}) {
  if (name !== 'mcp') throw new Error('不支持此 Codex 状态命令。')
  return withTaskSession(scope, async (rpc, hints) => {
    const opened = await openThread(rpc, hints, scope, { ephemeral: true })
    return mcpInfo(rpc, opened.thread.id)
  })
}

export async function forkChat(scope: AgentScope, { destinationChatId, destinationCwd = scope.cwd }: ForkRequest) {
  if (!scope.threadId || !scope.bot?.id || !scope.chatId || !destinationChatId ||
      destinationChatId === scope.chatId)
    throw new Error('请选择已有原生历史的成员，并使用新的聊天创建分支。')
  const parentId = scope.threadId
  const sourceScope = { ...scope, permission: 'read-only' }
  const targetScope = { ...sourceScope, chatId: destinationChatId, threadId: null, cwd: destinationCwd }
  if (isSystemAccount(scope.account)) {
    // The native server owns both histories in its usual CODEX_HOME.
    const opened = await withTaskSession(targetScope, (rpc,hints) =>
      openThread(rpc,hints,targetScope,{fork:{parentId}}))
    const threadId = opened.thread.id
    return {threadId, discard:() => withTaskSession(targetScope,
      rpc => rpc.request('thread/archive',{threadId}))}
  }
  const home = contextHome(scope.account.source, destinationChatId, scope.bot.id)
  await plainDir(scope.account.source)
  await plainDir(path.dirname(home), true)
  try {
    await fs.mkdir(home, { mode: 0o700 })
  } catch (error) {
    if (isErrorCode(error, 'EEXIST')) throw new Error('目标分支的会话目录已存在。')
    throw error
  }
  const created = await fs.lstat(home)
  let discarded = false
  const discard = async () => {
    if (discarded) return
    const current = await fs.lstat(home).catch((error: unknown) => {
      if (!isErrorCode(error, 'ENOENT')) throw error
      return undefined
    })
    if (current?.dev === created.dev && current.ino === created.ino)
      await fs.rm(home, { recursive: true, force: true })
    discarded = true
  }
  try {
    const staged = await withTaskSession(sourceScope, (rpc, _hints, _identity, sourceHome) =>
      stageFork(rpc, scope, sourceHome, home))
    const opened = await withTaskSession(targetScope, (rpc, hints) =>
      openThread(rpc, hints, targetScope, { fork: { parentId, path: staged } }))
    const threadId = opened.thread.id
    // A separate process must resolve the child from its own durable store.
    await withTaskSession(targetScope, rpc => verifyFork(rpc, { threadId, parentId, home, cwd: destinationCwd }))
    return { threadId, discard }
  } catch (error) {
    await discard()
    throw error
  }
}

export function threadGoal(scope: GoalRequest) {
  const { action, objective, status, tokenBudget, onSession } = scope
  const fields = goalFields(objective, tokenBudget)
  if (
    !['get', 'set', 'clear'].includes(action) ||
    (action === 'set' && !['paused', 'complete'].includes(status ?? ''))
  )
    throw new Error('请通过会话任务启动或继续 Codex 目标。')
  return withTaskSession(scope, async (rpc, hints) => {
    let threadId = scope.threadId
    if (!threadId) {
      if (action !== 'set') return { threadId: null, goal: null }
      if (!fields.objective) throw new Error('请输入有效的 Codex 目标。')
      const opened = await openThread(rpc, hints, scope)
      threadId = opened.thread.id
      if (!(await nativeFeatures(rpc, threadId)).has('goals'))
        throw new Error('当前 Codex CLI 未启用原生目标。')
      await onSession?.(threadId)
    }
    if (action === 'get') return { threadId, goal: await readGoal(rpc, threadId) }
    if (action === 'clear') {
      const result = await rpc.request('thread/goal/clear', { threadId, origin: 'user' })
      if (typeof result.cleared !== 'boolean') throw new Error('Codex 未确认清除目标。')
      return { threadId, goal: null }
    }
    const result = await rpc.request('thread/goal/set', {
      threadId,
      ...fields,
      status,
      origin: 'user',
    })
    const goal = checkedGoal(result.goal, threadId)
    if (goal?.status !== status) throw new Error('Codex 未确认目标状态。')
    return { threadId, goal }
  })
}

function collaborationMode(opened: CodexSession, mode: CollaborationMode['mode']): CollaborationMode {
  return {
    mode,
    settings: {
      model: opened.model,
      reasoning_effort: opened.reasoningEffort ?? null,
      developer_instructions: null,
    },
  }
}

export async function run(scope: AgentTask) {
  const {
    threadId,
    bot,
    planMode = false,
    extensionIds = [],
    goalObjective,
    resumeGoal = false,
    tokenBudget,
  } = scope
  if (scope.slashCommand && !['compact', 'review'].includes(scope.slashCommand))
    throw new Error('不支持此 Codex 原生命令。')
  if (scope.slashCommand === 'compact' && !threadId)
    throw new Error('先在此会话中发送一条消息，再压缩上下文。')
  validateExtensionIds(extensionIds)
  const trackGoal = goalObjective !== undefined || resumeGoal
  if (scope.slashCommand && (trackGoal || extensionIds.length || scope.attachments?.length))
    throw new Error('请单独运行此 Codex 原生命令。')
  if (scope.requireWorkerTools && (!scope.workerTools?.length || trackGoal || scope.slashCommand))
    throw new Error('本轮无法挂载必需的 Worker 工具。')
  const fields = goalFields(goalObjective, tokenBudget)
  if (trackGoal && (extensionIds.length || scope.attachments?.length))
    throw new Error('请在单独的消息中使用扩展或附件。')
  let activeSession: string | null | undefined
  let bridge: ReviewBridge | undefined
  let bridgeThread: string | undefined, bridgeTurn: string | null | undefined
  try {
    return await withTaskSession(scope, async (rpc, hints, verified, home) => {
      await scope.emit({ type: 'identity', value: verified.email, key: verified.identity,
        ...(hints.systemDefault && (hints.provider!=='openai' || !hints.subscriptionTransport) && {skipAccountSwitch:true}) })
      if (scope.pluginTool && (trackGoal || scope.planMode || scope.slashCommand || scope.extensionIds?.length))
        throw new Error('本轮插件工具只支持普通私聊。')
      const optional = !scope.pluginTool && !needsWorkerBridge(scope.workerTools,scope.requireWorkerTools) && (!scope.reviewDelegation || scope.reviewDelegation.crossChat === true)
      if ((scope.reviewDelegation || scope.workerTools?.length || scope.itemTool || scope.pluginTool) && !trackGoal && !scope.slashCommand) {
        bridge = await openReviewBridge({
          ...scope.reviewDelegation, workerTools:scope.workerTools, itemTool:scope.itemTool, pluginTool:scope.pluginTool,
          // Codex supplies the native thread ID on MCP calls, including calls made
          // by its own subagents. Only the originating Bot's active turn can send.
          verifyCaller: meta => Boolean(bridgeTurn && meta && meta.threadId === bridgeThread &&
            (meta['x-codex-turn-metadata']?.turn_id ?? meta.turnId) === bridgeTurn),
        }, scope.signal)
      }
      let dispatchMissing = false
      const openWithDelegation = async (target: AgentTask, options: ThreadOptions = {}) => {
        const delegation = bridge && { ...bridge.config, toolNames:bridge.toolNames, optional }
        try {
          return await openThread(rpc, hints, target, { ...options, delegation })
        } catch (error) {
          if (!optional || !bridge || !isRecord(error) || !error.mcpConfigUnsupported || error.authExpired) throw error
          bridge.close()
          bridge = undefined
          dispatchMissing = true
          return openThread(rpc, hints, target, options)
        }
      }
      const openCurrent = async () => {
        if (threadId) await parkActiveGoal(rpc, threadId)
        return openWithDelegation(scope)
      }
      const opened = await openCurrent().catch(async (error: unknown) => {
        if (!threadId || !isRecord(error) || error.unavailableThreadId !== threadId) throw error
        await restoreArchivedThread(rpc, scope, home, error)
        return openCurrent()
      }).catch(async (error: unknown) => {
        if (!threadId || !isRecord(error) || error.writerThreadId !== threadId || !scope.adoptFork ||
            !isSystemAccount(scope.account) || trackGoal || scope.slashCommand) throw error
        // The CLI rejected the resume before any turn was submitted. Read the
        // native history through a verified fork, leaving the other writer alone.
        let child: CodexSession
        try {
          child = await openWithDelegation({ ...scope, threadId:null }, {
            fork:{ parentId:threadId },
          })
        } catch (forkError) {
          if (isRecord(forkError) && forkError.rpcCode === -32601)
            throw new Error('此 Codex 会话已在其他进程中打开，当前 CLI 不支持从历史创建分支。请关闭另一端的会话后重试。')
          throw forkError
        }
        try {
          if (!child.thread.cwd || await fs.realpath(child.thread.cwd) !== await fs.realpath(scope.cwd))
            throw new Error('Codex 未在当前工作目录恢复会话。')
          await scope.adoptFork(threadId, child.thread.id)
        } catch (error) {
          await rpc.request('thread/archive', {threadId:child.thread.id}).catch(() => {})
          throw error
        }
        return child
      })
      const session = opened.thread.id
      if (bridge) {
        bridgeThread = session
        const ready = await confirmBotTools(rpc, session, optional, bridge.toolNames, scope.requireWorkerTools)
        if (!ready) {
          bridge.close()
          bridge = undefined
          dispatchMissing = true
        }
      }
      let runScope = scope
      if (dispatchMissing) runScope = {...scope,prompt:await dispatchUnavailable(scope.prompt,scope.emit,scope)}
      else if (scope.itemTool?.instructions) runScope = {...scope,prompt:scope.itemTool.instructions + '\n\n' + scope.prompt}
      if (scope.slashCommand === 'compact') {
        await scope.emit({ type: 'session', value: session })
        return compactThread(rpc, scope, opened)
      }
      if (bot?.model || bot?.effort) {
        const detail = ['模型 ' + opened.model]
        if (opened.reasoningEffort) detail.push('思考强度 ' + opened.reasoningEffort)
        await scope.emit({ type: 'tool', kind: 'meta', value: detail.join(' · ') })
      }
      if (trackGoal || scope.permission === 'auto-review') {
        const features = await nativeFeatures(rpc, session)
        if (trackGoal && !features.has('goals')) throw new Error('当前 Codex CLI 未启用原生目标。')
        if (
          scope.permission === 'auto-review' &&
          (!features.has('guardian_approval') || !(await allowsAutoReview(rpc)))
        )
          throw new Error('当前 Codex 配置不支持原生自动审查。')
      }
      const plan = !trackGoal && !scope.slashCommand && planMode
      const mode = plan ? 'plan' : opened.collaborationMode?.mode === 'plan' ? 'default' : null
      if (plan && !(await hasPlanMode(rpc))) throw new Error('当前 Codex CLI 不支持计划模式。')
      const collaboration = mode ? collaborationMode(opened, mode) : null
      if (trackGoal && collaboration)
        await rpc.request('thread/settings/update', {
          threadId: session,
          collaborationMode: collaboration,
        })
      const extraInput = await resolveExtensions(rpc, extensionIds, scope.cwd, opened)
      const setGoalActive = (active: boolean) => {
        activeSession = active ? session : null
      }
      await scope.emit({ type: 'session', value: session })
      if (scope.titleRequest?.() && opened.thread.name) await scope.emit({ type: 'title', value: opened.thread.name })
      await runTurns(rpc, runScope, opened, {
        trackGoal,
        fields,
        extraInput,
        collaboration,
        setGoalActive,
        setBridgeTurn: bridge ? id => { bridgeTurn = id } : undefined,
      })
      // The server may persist the title at completion instead of notifying the running client.
      if (scope.titleRequest?.()) {
        const result = await rpc.request('thread/read', { threadId: session, includeTurns: false }, 1200).catch(() => null)
        if (result?.thread?.id === session && result.thread.name)
          await scope.emit({ type: 'title', value: result.thread.name })
      }
    })
  } finally {
    scope.onSteer?.(null)
    bridgeTurn = null
    bridge?.close()
    // Aborting closes the child and its tool children immediately. Park an
    // interrupted goal using an unloaded thread in the same verified account.
    const interrupted = activeSession
    if (interrupted) {
      await withTaskSession(
        { ...scope, threadId: interrupted, signal: AbortSignal.timeout(10000) },
        (rpc) => parkActiveGoal(rpc, interrupted),
      )
    }
  }
}

async function confirmBotTools(rpc: CodexRpc, threadId: string, optional: boolean, names: string[], requiredWorkers?: boolean) {
  const cursors = new Set<string>()
  let cursor: string | null | undefined
  do {
    const page = await rpc.request('mcpServerStatus/list', {
      threadId, detail: 'toolsAndAuthOnly', limit: 100, ...(cursor && { cursor }),
    // A cold CLI may still be discovering other MCP servers after opening the thread.
    // Keep the RPC connection alive on timeout so an optional bridge can be closed
    // without discarding an ordinary chat or submitting a second turn.
    }, 45_000).catch((error: unknown) => {
      if (optional && isRecord(error) && !error.authExpired && (error.rpcCode === -32601 || error.code === 'CODEX_RPC_TIMEOUT')) return null
      throw error
    })
    if (!page && optional) return false
    const server = page?.data?.find(server => server.name==='boteam')
    if (requiredWorkers && server && (server.toolsError ||
        (server.runtimeStatus && !['connected','ready'].includes(server.runtimeStatus))))
      throw new Error('Codex 未确认受管 Worker 工具连接，已停止发送。')
    if (optional && (server?.toolsError || ['failed','authenticationRequired','cancelled'].includes(server?.runtimeStatus ?? '')))
      throw new Error(names.includes('delegate_to_member') ? 'Codex 原生会话未连接 Bot 派工工具。' : 'Codex 原生会话未连接 Bot 事项工具。')
    if (names.some(name=>name.startsWith('plugin_')) && server && (server.toolsError ||
      (server.runtimeStatus && !['connected','ready'].includes(server.runtimeStatus))))
      throw new Error('Codex 未确认插件工具连接。')
    if (!server?.toolsError && names.every(name => Object.hasOwn(server?.tools || {},name))) return true
    cursor = page?.nextCursor
    if (!cursor || cursors.has(cursor)) break
    cursors.add(cursor)
  } while (cursor)
  if (optional) return false
  if (names.some(name=>name.startsWith('plugin_'))) throw new Error('Codex 未确认插件工具连接，已停止发送。')
  if (requiredWorkers || names.some(name=>name.startsWith('worker_'))) throw new Error('Codex 未确认受管 Worker 工具连接，已停止发送。')
  throw new Error('Codex 原生会话未连接群成员委派工具。')
}

interface TurnOptions {
  trackGoal: boolean
  fields: ReturnType<typeof goalFields>
  extraInput: CodexExtensionInput[]
  collaboration: CollaborationMode | null
  setGoalActive(active: boolean): void
  setBridgeTurn?: (id: string | null) => void
}

// The first sample includes prior turns. Subtract its last call to get the
// baseline, then measure every subsequent cumulative sample against it.
function tokenDifference(total: TokenBreakdown, baseline: TokenBreakdown): TokenBreakdown {
  const difference = (value?: number, initial?: number) => Math.max(0, (value || 0) - (initial || 0))
  return {
    inputTokens: difference(total.inputTokens, baseline.inputTokens),
    cachedInputTokens: isSafeInteger(total.cachedInputTokens) && isSafeInteger(baseline.cachedInputTokens)
      ? difference(total.cachedInputTokens, baseline.cachedInputTokens) : undefined,
    cacheWriteInputTokens: difference(total.cacheWriteInputTokens, baseline.cacheWriteInputTokens),
    outputTokens: difference(total.outputTokens, baseline.outputTokens),
    reasoningOutputTokens: difference(total.reasoningOutputTokens, baseline.reasoningOutputTokens),
    totalTokens: difference(total.totalTokens, baseline.totalTokens),
  }
}

async function runTurns(
  rpc: CodexRpc,
  scope: AgentTask,
  opened: CodexSession,
  { trackGoal, fields, extraInput, collaboration, setGoalActive, setBridgeTurn }: TurnOptions,
) {
  const { emit, prompt, attachments, permission = 'default', approve } = scope
  const session = opened.thread.id
  const subagents = codexSubagents({ emit, parentId: session, rpc })
  let currentQuota = await readQuota(rpc, opened.model)
  let terminalQuota: Error | null | undefined
  let retryEvidence: {turn: string; text: string; error: Error} | null | undefined
  let accountQuota = currentQuota?.scope === 'account' ? currentQuota : undefined
  if (currentQuota) await emit({ type: 'quota', value: currentQuota })
  let turn: string | null | undefined,
    usageModel = opened.model,
    goalStatus: string | undefined,
    activationObserved = false
  const review = scope.slashCommand === 'review'
  const publicReview = review && scope.publicReview
  let finalReview: string | undefined
  if (review) {
    const instructions = prompt?.trim()
    const target = instructions ? { type: 'custom' as const, instructions } : { type: 'uncommittedChanges' as const }
    const started = await rpc.request('review/start', { threadId: session, delivery: 'inline', target })
    if (started.reviewThreadId !== session || !started.turn?.id)
      throw new Error('Codex 未确认当前会话的原生审查任务。')
    turn = started.turn.id
  } else if (trackGoal) {
    setGoalActive(true)
    const result = await rpc.request('thread/goal/set', {
      threadId: session,
      ...fields,
      status: 'active',
      origin: 'user',
    })
    const goal = checkedGoal(result.goal, session)
    if (goal?.status !== 'active') throw new Error('Codex 未启动所选目标。')
    goalStatus = goal.status
    await emit({ type: 'goal', value: goal })
  } else {
    const steering = scope.onSteer && !scope.slashCommand &&
      installedMethods(scope.account.bin).then(methods=>methods.has('turn/steer'),()=>false)
    const started = await rpc.request('turn/start', {
      threadId: session,
      ...(opened.model && { model: opened.model }),
      ...(opened.reasoningEffort && { effort: opened.reasoningEffort }),
      ...(collaboration && { collaborationMode: collaboration }),
      input: [
        { type: 'text', text: prompt, text_elements: [] },
        ...imageSnapshots(attachments).map(({ path }) => ({ type: 'localImage' as const, path })),
        ...extraInput,
      ],
    })
    turn = started.turn?.id
    if (!turn) throw new Error('Codex 未返回原生任务标识。')
    setBridgeTurn?.(turn)
    if (await steering) {
      const expectedTurnId = turn
      scope.onSteer?.(async text => {
        scope.signal?.throwIfAborted()
        const receipt = await rpc.request('turn/steer', {
          threadId:session, expectedTurnId, clientUserMessageId:randomUUID(),
          input:[{type:'text',text,text_elements:[]}],
        }, 15000)
        if (receipt?.turnId !== expectedTurnId) throw new Error('Codex 未确认本轮补充指令。')
      })
    }
  }
  const sent = new Map<string | undefined, string>()
  const itemPhases = new Map<string | undefined, string>()
  const changedFiles = new Map<string, string[]>()
  const completedAgentItems = new Set<string>()
  const activeToolItems = new Set<string>()
  let modelCallStartMs = turn ? performance.now() : null
  let accumulatedApiMs = 0
  let baselineTotal: TokenBreakdown | null = null
  let lastReportedTotal = 0
  let steps = 0
  if (Array.isArray(extraInput) && extraInput.length) {
    const names = extraInput.map((item) => item?.name).filter(Boolean)
    if (names.length) {
      await emit(toolCallActivity({ kind: 'loadedTool', status: 'completed', label: '加载了工具', detail: names.join('、') }))
    }
  }
  const append = (id: string | undefined, delta: string, phase?: string) => {
    // A group review publishes the native findings after the turn succeeds.
    if (!delta || publicReview) return
    const resolvedPhase = phase || itemPhases.get(id)
    if (phase) itemPhases.set(id, phase)
    sent.set(id, (sent.get(id) || '') + delta)
    return emit({ type: 'text', value: delta, itemId: turn ? `${turn}:${id}` : id, ...(resolvedPhase && { phase: resolvedPhase }) })
  }
  for (;;) {
    const msg = await rpc.next()
    const p = msg.params || {}
    if (msg.method === 'boteam/refreshRejected') {
      throw Object.assign(new Error('Codex 请求刷新订阅凭据，请刷新原登录或重新授权后重试。'), {authExpired: true})
    }
    if (msg.id !== undefined) {
      const waitStart = performance.now()
      if (!turn || p.threadId !== session || p.turnId !== turn) rpc.unsupported(msg.id)
      else if (msg.method === 'item/tool/requestUserInput')
        await respondToQuestions(rpc, msg, scope.ask)
      else
        await requestApproval(
          rpc,
          msg,
          ['default','ask','native','auto-review'].includes(permission) ? approve : () => false,
          changedFiles,
        )
      if (modelCallStartMs !== null) modelCallStartMs += performance.now() - waitStart
      continue
    }
    if (msg.method === 'account/rateLimits/updated') {
      const update = codexQuota(p, opened.model)
      if (update?.scope==='account') {
        const windows = new Map((accountQuota?.windows || []).map(w => [w.minutes,w]))
        for (const w of update.windows) windows.set(w.minutes,w)
        accountQuota = {...update,windows:[...windows.values()]}
      }
      if (update && (!currentQuota || currentQuota.scope !== 'model' || update.scope === 'model')) {
        const windows = new Map(
          (currentQuota?.scope === update.scope ? currentQuota.windows : []).map((w) => [
            w.minutes,
            w,
          ]),
        )
        for (const w of update.windows) windows.set(w.minutes, { ...windows.get(w.minutes), ...w })
        currentQuota = { ...update, windows: [...windows.values()] }
        await emit({ type: 'quota', value: currentQuota })
      }
      continue
    }
    if (p.threadId !== session) {
      await subagents.childEvent(msg.method, p)
      continue
    }
    if (msg.method === 'thread/name/updated') {
      if (scope.titleRequest?.() && p.threadName) await emit({ type: 'title', value: p.threadName })
      continue
    }
    if (msg.method === 'thread/goal/updated' || msg.method === 'thread/goal/cleared') {
      const goal = checkedGoal(p.goal, session)
      // Resume can queue the previous, parked snapshot ahead of the activation
      // event. Follow message order so a fast turn still delivers its output.
      if (trackGoal && !activationObserved && goal?.status !== 'active') continue
      if (trackGoal) activationObserved = true
      goalStatus = goal?.status
      setGoalActive(goalStatus === 'active')
      await emit({ type: 'goal', value: goal })
      if (trackGoal && !turn && goalStatus !== 'active') return
      continue
    }
    if (trackGoal && msg.method === 'turn/started') {
      if (!p.turn?.id || turn) throw new Error('Codex 原生目标任务顺序异常。')
      activationObserved = true
      turn = p.turn.id
      terminalQuota = retryEvidence = null
      usageModel = opened.model
      sent.clear()
      itemPhases.clear()
      changedFiles.clear()
      completedAgentItems.clear()
      // Several native turns can contribute to one visible goal reply.
      activeToolItems.clear()
      modelCallStartMs = performance.now()
      continue
    }
    if (!turn || (p.turnId || p.turn?.id) !== turn) continue
    if (msg.method === 'error') {
      const err = p.error
      const words = [err?.message,err?.additionalDetails].filter(Boolean).join('\n')
      const stop = codexUsageStop(err?.codexErrorInfo,words,accountQuota?.windows)
      if (p.willRetry) retryEvidence = stop && {turn,text:words,error:stop}
      else terminalQuota = stop || (retryEvidence?.turn===turn && retryEvidence.text===words &&
        (err?.codexErrorInfo==='other' || Object.hasOwn(err?.codexErrorInfo || {},'other')) ? retryEvidence.error : null)
      continue
    }
    if (msg.method === 'model/rerouted' && typeof p.toModel === 'string' && p.toModel)
      usageModel = p.toModel
    if (review) {
      const items = msg.method === 'item/completed' ? [p.item] :
        msg.method === 'turn/completed' ? p.turn?.items || [] : []
      for (const item of items) {
        if (item?.type !== 'exitedReviewMode' || typeof item.review !== 'string') continue
        if (publicReview) finalReview = item.review
        else if (![...sent.values()].includes(item.review)) await append(item.id, item.review)
      }
    }
    if (msg.method === 'item/autoApprovalReview/completed') {
      const labels = { approved: '已批准', denied: '已拒绝', timedOut: '超时', aborted: '已停止' }
      const status = p.review?.status
      if (status && hasKey(labels, status)) await emit({ type: 'tool', value: '原生自动审查 · ' + labels[status] })
    }
    if (
      msg.method === 'item/completed' &&
      p.item?.type === 'plan' &&
      typeof p.item.text === 'string'
    )
      await append(p.item.id, '\n\n' + p.item.text)

    if (msg.method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage
      const value = contextUsage(usage?.last?.totalTokens, usage?.modelContextWindow, usageModel)
      if (value) await emit({ type: 'context', value })
      const now = performance.now()
      if (modelCallStartMs !== null) {
        accumulatedApiMs += Math.max(0, now - modelCallStartMs)
        modelCallStartMs = activeToolItems.size === 0 ? now : null
      }
      const last = usage?.last
      const total = usage?.total
      if ((last?.totalTokens ?? 0) > 0 && isSafeInteger(total?.totalTokens) && total.totalTokens > lastReportedTotal) {
        lastReportedTotal = total.totalTokens
        steps++
      }
      const hasLastBreakdown =
        last && (Number.isSafeInteger(last.inputTokens) || Number.isSafeInteger(last.outputTokens))
      const hasTotalBreakdown =
        total && (Number.isSafeInteger(total.inputTokens) || Number.isSafeInteger(total.outputTokens))
      if (hasLastBreakdown && hasTotalBreakdown && baselineTotal === null) {
        baselineTotal = tokenDifference(total, last)
      }
      const turnBreakdown = baselineTotal && hasTotalBreakdown ? tokenDifference(total, baselineTotal) : last
      const metrics = inclusiveTurnMetrics(
        turnBreakdown,
        Math.max(1, Math.round(accumulatedApiMs)),
        usageModel,
      )
      if (metrics) await emit({ type: 'metrics', value: metrics })
    }
    if (msg.method === 'item/started' || msg.method === 'item/completed') {
      if (!p.item) continue
      const itemType = p.item.type
      const itemId = typeof p.item?.id === 'string' ? p.item.id : null
      if (
        itemId &&
        ['commandExecution', 'mcpToolCall', 'webSearch', 'subAgentActivity', 'collabAgentToolCall', 'fileChange', 'imageView'].includes(itemType)
      ) {
        if (msg.method === 'item/started') {
          if (modelCallStartMs !== null) {
            accumulatedApiMs += Math.max(0, performance.now() - modelCallStartMs)
            modelCallStartMs = null
          }
          activeToolItems.add(itemId)
        } else {
          activeToolItems.delete(itemId)
          if (activeToolItems.size === 0 && modelCallStartMs === null) {
            modelCallStartMs = performance.now()
          }
        }
      }
    }
    if (msg.method === 'item/started' && p.item?.type === 'agentMessage' && p.item.id && p.item.phase) {
      itemPhases.set(p.item.id, p.item.phase)
    }
    if (msg.method === 'item/agentMessage/delta' && typeof p.delta === 'string')
      await append(p.itemId, p.delta)
    if (msg.method === 'item/completed' && p.item?.type === 'agentMessage') {
      const full = p.item.text
      const previous = sent.get(p.item.id) || ''
      if (typeof full === 'string' && full.startsWith(previous))
        await append(p.item.id, full.slice(previous.length), p.item.phase)
    }
    if (msg.method === 'item/started' || msg.method === 'item/completed') {
      if (!p.item) continue
      const completed = msg.method === 'item/completed'
      if (['subAgentActivity', 'collabAgentToolCall'].includes(p.item?.type)) {
        if (completed && typeof p.item.id === 'string') completedAgentItems.add(p.item.id)
        await subagents.parentItem(p.item)
      } else {
        if (p.item?.type === 'webSearch' && !completed && p.item.id) {
          await emit({
            type: 'tool',
            kind: 'webSearch',
            callId: redact(String(p.item.id)).slice(0, 160),
            status: 'running',
            value: '搜索网页',
            source: { title: redact(String(p.item.query || p.item.action?.query || '')).slice(0, 200) },
          })
        }
        for (const activity of codexActivity(p.item, completed)) await emit(activity)
      }
      const item = p.item
      if (hasKey(toolNames, item.type)) {
        const status = !completed
          ? 'running'
          : item.status === 'failed' || (Number.isInteger(item.exitCode) && item.exitCode !== 0) || Boolean(item.error)
            ? 'failed'
            : 'completed'
        if (item.type === 'commandExecution') {
          await emit(commandActivity({
            callId: item.id,
            command: item.command,
            status,
            exitCode: item.exitCode,
            output: completed ? item.aggregatedOutput : undefined,
          }))
        } else if (item.type === 'fileChange') {
          if (Array.isArray(item.changes)) {
            const files = item.changes.slice(0, 15).map(c => shownPath(typeof c === 'string' ? c : c?.path))
            changedFiles.set(item.id, files)
          }
          await emit(fileActivity({
            callId: item.id,
            action: 'edit',
            status,
            files: item.changes,
          }))
        } else if (item.type === 'mcpToolCall') {
          await emit(toolCallActivity({
            callId: item.id,
            kind: 'mcp',
            status,
            label: toolNames.mcpToolCall,
            detail: [item.server, item.tool].filter(Boolean).join(' · '),
          }))
        } else if (item.type === 'imageView') {
          await emit(toolCallActivity({
            callId: item.id,
            kind: 'image',
            status,
            label: toolNames.imageView,
            detail: item.path ? shownPath(item.path) : '',
            path: item.path,
          }))
        } else {
          await emit(toolCallActivity({
            callId: item.id,
            kind: 'tool',
            status,
            label: toolNames[item.type],
            detail: item.tool || item.name || '',
          }))
        }
      }
    }
    if (msg.method === 'turn/completed') {
      if (!p.turn) throw new Error('Codex 未返回原生任务状态。')
      scope.onSteer?.(null)
      setBridgeTurn?.(null)
      await emit({ type: 'turnStats', value: { ...(usageModel && { model: usageModel }), ...(steps && { steps }) } })
      for (const item of Array.isArray(p.turn.items) ? p.turn.items : []) {
        if (['subAgentActivity', 'collabAgentToolCall'].includes(item?.type) && !completedAgentItems.has(item.id))
          await subagents.parentItem(item)
      }
      // The native server can omit child notifications for unloaded threads.
      // Read only children identified by this parent turn, before closing RPC.
      await subagents.recover()
      if (p.turn.status === 'interrupted') throw new Error('Codex 任务已中断。')
      if (p.turn.status !== 'completed') {
        const failure = p.turn.error
        if (terminalQuota && (!failure?.codexErrorInfo || failure.codexErrorInfo==='other')) throw terminalQuota
        throw nativeError([failure?.message,failure?.additionalDetails].filter(Boolean).join('\n'),
          failure?.codexErrorInfo, accountQuota?.windows)
      }
      if (publicReview) {
        if (!finalReview?.trim()) throw new Error('Codex 未返回可在群中发布的最终审查结果。')
        await emit({ type: 'text', value: finalReview })
      }
      if (!trackGoal || goalStatus !== 'active') return
      turn = null
    }
  }
}
