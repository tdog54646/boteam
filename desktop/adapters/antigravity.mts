import type { AcpCapabilities, AcpConfig, AcpMessage, AcpRequest, AcpSession, AcpSessionParams, AcpTool, AcpUpdate } from './acp-types.mts'
import type {
  AccountRequest, SubscriptionRequest, AgentAccount, AgentEmit, AgentOptions, AgentScope, AgentTask, Awaitable, CatalogEntry,
  ComposerActions, Detection, DetectRequest, FollowupRequest, InlineImage, LoginRequest, LoginState,
  NativeRequest, PrepareRequest, QuotaBundle, QuotaReport, QuotaRequest, QuotaWindow, SubagentStatus, TerminalRequest, TranscriptEntry, TurnMetrics, TurnStats,
} from './types.mts'
import { hasKey, isErrorCode, isRecord } from '../../shared/guards.mts'
import { execFile } from 'node:child_process'
import { acpOwnServers } from '../bot-own-tools.mts'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { open, readFile, cp, mkdir, lstat, realpath, type FileHandle } from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  customProvider, ensureActionableSettings, hasStagedLogin, initSettings, invocation, markStagedLogin,
  paidTier, privateProfile, statusline, uuid, type AntigravityProfile, type AntigravitySettings,
  type VerifiedIdentity,
} from './antigravity-profile.mts'
import { cloudProfile, loginCloud } from './antigravity-cloud.mts'
import { authenticatePersonal, withAcp } from './antigravity-acp.mts'
import { geminiQuotaWindows, isGeminiModel } from '../../shared/antigravity-quota.mts'
import { agyUsageStop,possibleAgyLimitNotice } from './usage-limit-stop.mts'
import { antigravityLocationError, couldBeAntigravityLocationWarning, isAntigravityLocationWarning } from '../../shared/antigravity-errors.mts'
import { cliPreferences, externalSource, hasCliLogin, installCliLogin, withCliLogin } from './antigravity-import.mts'
import { launchAgyTerminal } from './antigravity-terminal.mts'
import { commandUpdates, sessionSkills, sessionSlashCommands } from './antigravity-actions.mts'
import { slashPrompt } from './native-slash.mts'
import { dispatchUnavailable, needsWorkerBridge, openReviewBridge, type ReviewBridge } from './group-review-tool.mts'
import { authExpiredError, isSystemAccount } from '../../shared/auth-errors.mts'
import { localAgentEnv, nativeEnv, redact } from '../native.mts'
import { agentActivity, commandActivity, fileActivity, toolCallActivity, webActivity } from './chat-activity.mts'
import { dispatchAgentName } from '../subagent-names.mts'
import {
  existingAntigravityChildren, waitForAntigravityChildren, type ChildArchive, type ChildDispatch,
} from './antigravity-subagents.mts'
import {
  readAntigravityLocationFailure,
  readAntigravityStepWatermark,
  readAntigravityTurnMetrics,
  usageUpdateMetrics,
} from './antigravity-metrics.mts'

import { contextUsage, inlineImages } from './usage.mts'
import { groupWindows, nativeUsage, reportedUsage, usageGroups, type QuotaGroup } from './antigravity-usage.mts'
import { sampleSuggestion } from './text-suggestion.mts'

export { hasStagedLogin }
export const managerTools = true
const permissions = { default: 'default', plan: 'plan', edits: 'accept-edits', 'workspace-auto': 'auto', full:null, native:null }
export const permissionModes = Object.keys(permissions)
const execute = promisify(execFile)

const sharedLogin =
  '此来源使用系统共享登录。首次绑定需要在 Google 授权页确认要使用的账号。'
const nativeRoot = path.join(os.homedir(), '.gemini')
const desktopSource = path.join(nativeRoot, 'antigravity')
const cliSource = path.join(nativeRoot, 'antigravity-cli')

// This is the previous sign-in label used by the desktop onboarding screen.
// It can outlive a logout. It is never accepted for binding an executable bot.
async function desktopInfo(source: string): Promise<{recognizable?: boolean; email?: string}> {
  const file = path.join(source, 'app_storage.json')
  let handle: FileHandle | undefined
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size > 4 * 1024 * 1024 || (process.getuid && info.uid !== process.getuid()))
      return {}
    const store: unknown = JSON.parse(await handle.readFile('utf8'))
    if (!isRecord(store)) return {}
    const recognizable = Object.keys(store || {}).some(key => key.startsWith('jetski.'))
    const label = store?.['jetski.onboarding.lastLoginUsername']
    if (
      typeof label === 'string' &&
      label.length <= 254 &&
      /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(label)
    )
      return { recognizable, email:label.toLowerCase() }
    return { recognizable }
  } catch {
    /* Newer builds may store no such label. */
    return {}
  } finally { await handle?.close() }
}

async function loginState(bin: string | null | undefined, source: string, signal?: AbortSignal): Promise<Exclude<LoginState, 'native'>> {
  // A single native /usage exposes the status of the standard CLI's shared login.
  // It cannot attest an arbitrary selected profile or the desktop's last account.
  if (!bin || source !== cliSource || process.platform !== 'darwin') return 'unknown'
  try {
    const { stdout } = await execute('/usr/bin/sandbox-exec', [
      '-p', '(version 1)(allow default)(deny file-write*)(deny process-exec (literal "/usr/bin/open"))',
      bin, '--log-file', '/dev/null', '--output-format', 'json', '-p', '/usage',
    ], { env: nativeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }), cwd: os.tmpdir(),
      timeout: 5500, maxBuffer: 128 * 1024, signal })
    if (usageGroups(stdout)) return 'signed-in'
  } catch (error) {
    signal?.throwIfAborted()
    if (isRecord(error) && /authentication required|not signed in|not authenticated|please (?:log|sign) in/i.test(
      String(error.stdout || '') + String(error.stderr || ''))) return 'signed-out'
  }
  return 'unknown'
}

async function subscriptionProfile(bin: string | null | undefined, source: string, requireApprovalConfig = false) {
  const profile = await privateProfile(bin, source)
  return checkSubscriptionSettings(profile, requireApprovalConfig)
}

async function checkSubscriptionSettings(profile: AntigravityProfile, requireApprovalConfig = false) {
  const settingsFile = path.join(profile.home, '.gemini', 'antigravity-cli', 'settings.json')
  let settings: AntigravitySettings
  try {
    const info = await lstat(settingsFile)
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error()
    settings = JSON.parse(await readFile(settingsFile, 'utf8'))
  } catch (e) {
    if (isErrorCode(e, 'ENOENT')) return profile // Native defaults use personal OAuth and request review.
    throw new Error('无法核验 Antigravity 独立配置，请重新授权。')
  }
  if (customProvider(settings))
    throw new Error('当前 agy 配置未使用个人 Google 订阅 OAuth。')
  if (requireApprovalConfig && settings?.toolPermission && !['strict', 'request-review'].includes(settings.toolPermission))
    throw new Error('请在独立 agy 配置中启用工具审批，再重新检测。')
  return profile
}

async function subscriptionIdentity(profile: AntigravityProfile, signal?: AbortSignal, model?: string) {
  const found = await statusline(profile, signal)
  await withAcp(profile, signal, null, (request, capabilities) =>
    withFreshSession(request, capabilities, profile, found.plan, (_id, configs) => {
      const match = model && select(configs, 'model').items.find(item => item.id === model || item.label === model)
      if (match) found.model = match.id
    }))
  return found
}

export async function detect({ source = desktopSource, bin, appInstalled, cliInstalled, signal, managed = false, checkExternalSource }: DetectRequest): Promise<Detection> {
  if (managed) {
    try {
      return await subscriptionIdentity(await subscriptionProfile(bin, source), signal)
    } catch (error) {
      signal?.throwIfAborted()
      return { status: 'login', loginState: 'unknown', reason: error instanceof Error ? error.message : '无法核验 Antigravity 登录。' }
    }
  }
  const { expected, checkStorage, ...location } = await externalSource(source)
  await checkExternalSource?.(location.source)
  const { source: dir, sourceKind } = location
  const desktop = sourceKind === 'desktop' ? await desktopInfo(dir) : undefined
  if (checkStorage && !desktop?.recognizable) location.configFound = false
  if (!appInstalled && (!bin || (cliInstalled === false && !location.configFound)))
    return { ...location, status: 'missing', loginState: 'unknown', requiresAuthorization: false,
      reason: (location.configFound ? '已找到原生配置。' : '') + '未找到 Antigravity 桌面端或独立安装的 agy 命令行工具。' }
  if (!location.configFound && !expected)
    return { ...location, status: 'blocked', requiresAuthorization: false, loginState: 'unknown',
      reason: '未识别 Antigravity 原生配置目录。请选择桌面配置目录或包含 agy 配置的 antigravity-cli 目录。' }

  let email: string | undefined, cliReason: string | undefined
  let state: Exclude<LoginState, 'native'> = 'unknown'
  if (sourceKind === 'cli') {
    try {
      const { incompatible, model } = await cliPreferences(dir)
      if (incompatible) return { ...location, status: 'blocked', loginState: 'unknown',
        requiresAuthorization: false, reason: '此 agy 配置使用其他模型服务或认证方式，无法作为个人 Google 订阅导入。' }
      if (bin && await hasCliLogin(dir)) {
        const found = await withCliLogin(dir, bin, signal, profile => subscriptionIdentity(profile, signal, model))
        return { ...location, ...found, requiresAuthorization: false }
      }
      state = await loginState(bin, dir, signal)
    } catch {
      signal?.throwIfAborted()
      cliReason = '未能核验所选 agy 配置的当前订阅，请使用 Google 授权完成绑定。'
    }
  } else email = desktop?.email
  const digest = createHash('sha256').update(dir).digest('hex')
  const details = {
    'signed-in': '原生额度接口已确认 CLI 共享登录有效。',
    'signed-out': '当前 CLI 显示未登录。',
    unknown: sourceKind === 'desktop' ? '已检测到 Antigravity 桌面端。' : '已检测到 Antigravity CLI。',
  }
  return {
    ...location, status: 'blocked', identity: 'source:' + digest, loginState: state,
    requiresAuthorization: Boolean(bin), ...(email && { email }),
    reason: (email ? '此邮箱来自桌面端上次登录记录。' : '') +
      (bin ? cliReason || details[state] + sharedLogin
        : '未找到可用于绑定订阅的 agy 命令行工具。'),
  }
}

// Only native conversation files belonging to BoTeam's known session IDs migrate.
// New OAuth grants stay in the newly authorized home, owned by agy.
async function keepThreads(previous: string, next: string, threadIds: string[]) {
  const cli = (home: string) => path.join(home, '.gemini', 'antigravity-cli')
  for (const id of new Set(threadIds)) {
    if (!uuid.test(id)) throw new Error('Antigravity 原生会话标识无效。')
    let history = false
    for (const item of [
      `conversations/${id}.db`,
      `conversations/${id}.db-wal`,
      `conversations/${id}.pb`,
      `brain/${id}`,
    ]) {
      const from = path.join(cli(previous), item),
        to = path.join(cli(next), item)
      let info: Stats
      try {
        info = await lstat(from)
      } catch (e) {
        if (isErrorCode(e, 'ENOENT')) continue
        throw e
      }
      if (!info.isDirectory() && !info.isFile()) throw new Error('无法迁移 Antigravity 原生会话。')
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 })
      await cp(from, to, {
        recursive: info.isDirectory(),
        force: false,
        errorOnExist: true,
      })
      if (/\.(db|pb)$/.test(item)) history = true
    }
    if (!history) throw new Error('旧 Antigravity 会话文件缺失，已保留原绑定。')
  }
}

export async function prepare({ candidate, profile, existing, threadIds = [] }: PrepareRequest): Promise<Detection> {
  if (!candidate.managed && candidate.sourceKind === 'cli' && candidate.status === 'ready') {
    const { source, bin, signal } = candidate
    if (!bin) throw new Error('未找到 Antigravity CLI（agy）。')
    if (!profile || await realpath(profile) === await realpath(source) ||
        (existing?.managed && path.resolve(profile) === path.resolve(existing.source)))
      throw new Error('导入需要新的独立 agy 账号目录。')
    const { incompatible, model } = await cliPreferences(source)
    if (incompatible) throw new Error('此 agy 配置已更换订阅认证方式，请重新检测。')
    const target = await subscriptionProfile(bin, profile)
    await installCliLogin(source, profile, bin, signal)
    const found = await subscriptionIdentity(target, signal, model)
    if (found.identity !== candidate.identity || found.plan !== candidate.plan ||
        (existing?.identity && existing.identity !== found.identity))
      throw new Error('所选 agy 原生登录身份或订阅已变化，请重新检测。')
    if (existing?.managed) await keepThreads(existing.source, profile, threadIds)
    return { ...found, origin: source, source: profile, managed: true }
  }
  const found = await detect(candidate)
  if (
    !found.identity ||
    found.identity !== candidate.identity ||
    (!candidate.managed && found.email?.toLowerCase() !== candidate.email?.toLowerCase()) ||
    !['ready', 'blocked'].includes(found.status)
  )
    throw new Error('Antigravity 来源或身份已变化，请重新检测。')
  if (found.status === 'ready' && existing?.managed && existing.source !== candidate.source)
    await keepThreads(existing.source, candidate.source, threadIds)
  return { ...found, source: candidate.source }
}

export async function login(input: LoginRequest) {
  const {source,bin,signal,openUrl,cloud,previous}=input
  if (cloud) {
    await loginCloud(input,cloud)
    if (previous) await keepThreads(previous.source,source,previous.threads)
    return
  }
  if (!bin) throw new Error('未找到 Antigravity CLI（agy）。')
  const profile = await privateProfile(bin, source)
  await initSettings(profile)
  let needsGrant = !(await hasStagedLogin({ source }))
  if (!needsGrant) {
    // A marker only records that the native sign-in once exited successfully.
    // Recheck the actual cached grant and refresh it if Google has revoked it.
    try {
      await withAcp(profile, signal, null, async (request, capabilities) => {
        const session = await request('session/new', { cwd: profile.home, mcpServers: [] })
        if (!paidTier(session?._meta?.antigravity?.tier?.name))
          throw new Error('已授权的 Google 账号没有可用付费订阅。请重新选择账号。')
        if (capabilities?.sessionCapabilities?.close)
          await request('session/close', { sessionId: session.sessionId })
      })
    } catch (e) {
      if (!isErrorCode(e, 'AGY_AUTH_REQUIRED')) throw e
      needsGrant = true
    }
  }
  if (needsGrant) {
    await authenticatePersonal(profile, signal, openUrl)
    await markStagedLogin(profile.home)
  }
  try {
    await statusline(profile, signal)
  } catch (error) {
    if (!isErrorCode(error, 'AGY_SETUP_REQUIRED')) throw error
    await statusline(profile, signal, true)
  }
}

const verifiedProfileCache = new Map<string, {found: VerifiedIdentity; expiresAt: number}>()

async function profileVerificationFingerprint(profile: AntigravityProfile) {
  const parts: string[] = []
  for (const rel of [
    'fixture',
    '.boteam-oauth-completed',
    '.gemini/antigravity-cli/antigravity-oauth-token',
    '.gemini/antigravity-cli/settings.json',
  ]) {
    try {
      const info = await lstat(path.join(profile.home, rel))
      parts.push(`${rel}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`)
    } catch {
      parts.push(`${rel}:none`)
    }
  }
  return parts.join('|')
}

function systemProfile(bin: string): AntigravityProfile {
  return {bin, home:os.homedir(), env:localAgentEnv(bin,{AGY_CLI_DISABLE_AUTO_UPDATE:'true'}), systemDefault:true}
}

export async function inspectNative({bin,signal}: NativeRequest): Promise<LoginState> {
  const profile = systemProfile(bin)
  try {
    // Listing sessions challenges the current login without writing an empty conversation.
    return await withAcp(profile,signal,null,async (request,capabilities) => {
      if (!capabilities?.sessionCapabilities?.list) return 'unknown'
      await request('session/list',{cwd:os.tmpdir()},3500)
      return 'signed-in'
    })
  } catch (error) {
    signal?.throwIfAborted()
    if (isErrorCode(error, 'AGY_AUTH_REQUIRED')) return 'signed-out'
    return 'unknown'
  }
}

export async function subscription({account,signal,reportUsage,reportEmail}: SubscriptionRequest) {
  let found: Awaited<ReturnType<typeof verify>>['found']
  if (isSystemAccount(account)) {
    const profile = await checkSubscriptionSettings(systemProfile(account.bin))
    const groups = await nativeUsage(account.bin, signal)
    if (!groups) return null
    const reading = reportedUsage(groups,'all')
    if (reading) reportUsage?.(reading)
    found = await statusline(profile, signal, false, reportEmail)
  } else {
    if (!account.managed) return null
    found = (await verify(account, signal)).found
  }
  return {key:found.identity, email:found.email, plan:found.plan}
}

async function verify(account: AgentAccount, signal: AbortSignal, { allowCache = false, requireApprovalConfig = false } = {}) {
  if (isSystemAccount(account)) return {profile:systemProfile(account.bin),
    found:{identity:account.identity,email:'Antigravity · 本机 CLI',plan:null}}
  if (!account?.managed) throw authExpiredError('请先授权隔离的 Antigravity 账号身份。')
  if (account.cloud) return {profile:await cloudProfile(account.bin,account.source,account.cloud),
    found:{identity:account.identity,email:account.cloud.label,plan:null}}
  const profile = await subscriptionProfile(account.bin, account.source, requireApprovalConfig)
  const fingerprint = await profileVerificationFingerprint(profile)
  const cacheKey = JSON.stringify([
    profile.home,
    profile.bin,
    account.identity,
    account.plan || '',
    fingerprint,
  ])
  if (allowCache) {
    const cached = verifiedProfileCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return { profile, found: cached.found }
    }
  }
  let found: VerifiedIdentity
  try {
    found = await statusline(profile, signal)
  } catch (error) {
    if (isErrorCode(error, 'AGY_SETUP_REQUIRED')) {
      await withAcp(profile, signal, null, async (request, capabilities) => {
        const session = await request('session/new', { cwd: profile.home, mcpServers: [] })
        if (capabilities?.sessionCapabilities?.close)
          await request('session/close', { sessionId: session.sessionId })
      }).catch((acpErr: unknown) => {
        if (isErrorCode(acpErr, 'AGY_AUTH_REQUIRED')) throw acpErr
      })
    }
    throw error
  }
  if (
    found.identity !== account.identity ||
    (account.plan && paidTier(account.plan) !== found.plan)
  )
    throw new Error('当前 Antigravity 身份或订阅与 Bot 绑定不符。')
  if (verifiedProfileCache.size >= 64) {
    const oldest = verifiedProfileCache.keys().next()
    if (!oldest.done) verifiedProfileCache.delete(oldest.value)
  }
  verifiedProfileCache.set(cacheKey, { found, expiresAt: Date.now() + 60_000 })
  return { profile, found }
}

function select(options: AcpConfig[] | undefined, category: string) {
  const config = options?.find?.((o) => o.category === category && o.type === 'select')
  const items = (config?.options || [])
    .flatMap((o) => (Array.isArray(o.options) ? o.options : [o]))
    .filter((o) => typeof o.value === 'string' && o.value && typeof o.name === 'string')
    .map((o) => ({ id: o.value, label: o.name }))
  return { key: config?.id, current: config?.currentValue, items }
}

async function configure(request: AcpRequest, id: string, configs: AcpConfig[] | undefined,
  category: 'model' | 'thought_level' | 'mode', value?: string, sessionModeKey?: string) {
  if (!value) return configs
  const picker = select(configs, category)
  const label = { model: '模型', thought_level: '推理档位', mode: '权限模式' }[category]
  const listed = picker.items.some(item => item.id === value)
  const key = picker.key || sessionModeKey
  if (!key || (!listed && !sessionModeKey))
    throw new Error(`此订阅当前不支持选择的 Antigravity ${label}。`)
  if (listed && picker.current === value) return configs
  const reply = await request('session/set_config_option', {
    sessionId: id,
    configId: key,
    value,
  })
  if (select(reply?.configOptions, category).current !== value)
    throw new Error(`Antigravity 未确认所选${label}。`)
  return reply.configOptions
}

function verifiedSession(reply: AcpSession, plan: string | null, id?: string | null) {
  const sid = reply?.sessionId || id
  if (!sid || !uuid.test(sid) || (id && id !== sid))
    throw new Error('Antigravity 返回了不匹配的原生会话标识。')
  if (plan !== null && paidTier(reply?._meta?.antigravity?.tier?.name) !== plan)
    throw new Error('运行中的 Antigravity ACP 无法核验绑定的付费订阅。')
  return sid
}

async function withFreshSession<T>(request: AcpRequest, capabilities: AcpCapabilities | undefined,
  profile: AntigravityProfile, plan: string | null,
  read: (id: string, configs: AcpConfig[] | undefined, modes: AcpSession['modes']) => Awaitable<T>, cwd = profile.home) {
  const reply = await request('session/new', {
    cwd,
    mcpServers: [],
  })
  const id = verifiedSession(reply, plan)
  try {
    return await read(id, reply.configOptions, reply.modes)
  } finally {
    if (capabilities?.sessionCapabilities?.close) await request('session/close', { sessionId: id })
  }
}

export function followupSuggestion({account, bot = {}, prompt, signal}: FollowupRequest) {
  return sampleSuggestion(signal, async (cwd, bound) => {
    const {profile, found} = await verify(account, bound, {allowCache:true, requireApprovalConfig:true})
    let current: string | null = null, text = ''
    function onEvent(message: AcpMessage) {
      if (message.id !== undefined) throw new Error('生成建议时不接受工具或交互请求。')
      const {sessionId, update} = message.params || {}
      if (!current || sessionId !== current || message.method !== 'session/update') return
      if (['tool_call','tool_call_update'].includes(update?.sessionUpdate ?? '') ||
          (update?.sessionUpdate === 'current_mode_update' && update.currentModeId !== 'plan'))
        throw new Error('建议生成已停止。')
      const mode = update?.sessionUpdate === 'config_option_update' && select(update.configOptions, 'mode').current
      if (mode && mode !== 'plan') throw new Error('建议生成已退出计划模式。')
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        text += update.content.text
        if (text.length > 4096) throw new Error('建议过长。')
      }
    }
    return withAcp(profile, bound, onEvent, (request, capabilities, drain) =>
      withFreshSession(request, capabilities, profile, found.plan, async (id, initial) => {
        let configs = await configure(request, id, initial, 'model', bot.model || account.model)
        configs = await configure(request, id, configs, 'thought_level', bot.effort)
        await configure(request, id, configs, 'mode', 'plan', select(initial, 'mode').key)
        await drain()
        current = id
        const reply = await request('session/prompt', {sessionId:id, prompt:[{type:'text', text:prompt}]})
        await drain()
        current = null
        return reply?.stopReason === 'end_turn' && !isAntigravityLocationWarning(text) ? text : null
      }, cwd), {cwd, textOnly:true, requestReview:true})
  })
}

export async function composerActions({ account, cwd, signal }: AgentScope): Promise<ComposerActions> {
  const { profile, found } = await verify(account, signal, { allowCache: true })
  const updates = commandUpdates()
  return withAcp(profile, signal, updates.observe, (request, capabilities) =>
    withFreshSession(request, capabilities, profile, found.plan, async (id, configs, nativeModes) => {
      const modes = select(configs, 'mode').items
      const offers = (value: string) => modes.some(mode => mode.id === value) ||
        nativeModes?.availableModes?.some(mode => mode.id === value) === true
      const commands = await updates.read(id)
      const plan = offers('plan')
      return {
        plan, workspaceAuto: offers('auto'),
        goal: false, autoReview: false, maxExtensions: 1,
        extensions: await sessionSkills(commands, profile, cwd),
        slashCommands: sessionSlashCommands(commands, plan),
        ...(!commands && { note: '本次原生会话未返回可用命令列表。' }),
      }
    }, cwd), { cwd })
}

export async function options({ account, signal }: AccountRequest): Promise<AgentOptions> {
  const { profile, found } = await verify(account, signal, { allowCache: true })
  return withAcp(profile, signal, null, (request, capabilities) =>
    withFreshSession(request, capabilities, profile, found.plan, async (id, initial) => {
      const picker = select(initial, 'model'),
        models: AgentOptions['models'] = []
      const defaultModel = account.model || picker.current
      let configs = initial
      for (const model of picker.items) {
        // Switching back to the initial model can reset its chosen thought level.
        if (model.id !== picker.current) configs = await configure(request, id, configs, 'model', model.id)
        const levels = select(model.id === picker.current ? initial : configs, 'thought_level')
        models.push({ ...model, efforts: levels.items, defaultEffort: levels.current })
      }
      const selected = models.find(model => model.id === defaultModel)
      return {
        models,
        defaultModel,
        efforts: selected?.efforts || [],
        defaultEffort: selected?.defaultEffort,
        reason: !models.length ? '此版本未返回可选模型。'
          : defaultModel && !selected ? '原配置中的默认模型已不可用，请重新选择。' : '',
      }
    }),
  )
}

async function readQuota(profile: AntigravityProfile, picker: ReturnType<typeof select>, model: string | undefined,
  signal: AbortSignal, modelFamily?: string):Promise<QuotaBundle | undefined> {
  const selected = picker.items.find(item => item.id === model)
  // A single native /usage report covers every model. The sidebar prefers the
  // account and CLI defaults, then the first available Gemini entry in the picker.
  const nativeDefault = picker.items.find(item => item.id === picker.current)
  const candidates = modelFamily === 'gemini' || modelFamily === 'all'
    ? [...new Set([selected, nativeDefault, ...picker.items])].filter(entry => entry !== undefined)
    : selected ? [selected] : []
  if (!candidates.length) return
  const [cmd, ...args] = invocation(profile, [
    '--log-file',
    '/dev/null',
    '--output-format',
    'json',
    '-p',
    '/usage',
  ])
  let groups: QuotaGroup[] | undefined
  try {
    const { stdout } = await execute(cmd, args, {
      env: profile.env,
      cwd: profile.home,
      timeout: modelFamily ? 40_000 : 6500,
      maxBuffer: 256 * 1024,
      signal,
    })
    groups = usageGroups(stdout)
  } catch {
    signal?.throwIfAborted()
    return
  }
  if (!groups) return
  if (modelFamily==='all') {
    const now=Date.now()
    const readings=candidates.slice(0,100).map(item=>quotaForModel(item,groups))
      .filter((q):q is QuotaReport=>!!q?.windows.some(w=>!w.resetsAt || w.resetsAt>now))
    const [primary,...related]=readings
    return primary && {...primary,related}
  }
  for (const candidate of candidates) {
    const reading = quotaForModel(candidate, groups)
    if (reading && (!modelFamily || geminiQuotaWindows(reading).some((w: QuotaWindow) => w.resetsAt == null || w.resetsAt > Date.now()))) return reading
  }
  return undefined
}

function quotaForModel({ id: model, label }: CatalogEntry, groups: QuotaGroup[]): QuotaReport | undefined {
  const normalized = label.trim().toLowerCase().replace(/\s+\((?:low|medium|high|xhigh|max)\)$/, '')
  const direct = groups.find((group) => typeof group?.name === 'string' && group.name.toLowerCase() === normalized)
  const matches = groups.filter((group) => {
    const list = /^Models within this group:\s*(.+)$/i.exec(group?.description || '')
    return list?.[1]?.split(',').some((member) => member.trim().toLowerCase() === normalized)
  })
  const group = direct || (matches.length === 1 ? matches[0] : undefined)
  if (!group) return
  const windows = groupWindows(group)
  if (windows.length) {
    const shared = matches.includes(group) && /Models within this group:[^\n]+,/i.test(group.description ?? '')
    // Some ACP IDs are opaque. Retain family evidence from the native label /
    // quota group when the ID alone would classify this model differently.
    const gemini = isGeminiModel(model, label, group.name)
    const modelFamily = gemini !== isGeminiModel(model) ? (gemini ? 'gemini' : 'other') : null
    return { model, scope: 'model', windows: windows.map(w => ({
      ...w, ...(shared && { group: group.name }), ...(modelFamily && { modelFamily }),
    })) }
  }
  return undefined
}

export async function quota({ account, model, modelFamily, signal }: QuotaRequest) {
  if (isSystemAccount(account) && (modelFamily || !model) && process.platform === 'darwin') {
    const groups = await nativeUsage(account.bin, signal)
    return groups && reportedUsage(groups,modelFamily)
  }
  const { profile, found } = await verify(account, signal, { allowCache: true })
  return withAcp(profile, signal, null, (request, capabilities) =>
    withFreshSession(request, capabilities, profile, found.plan, async (_id, configs) => {
      const picker = select(configs, 'model')
      return readQuota(profile, picker, model || account.model || picker.current, signal, modelFamily)
    }),
  )
}

export async function terminal(request:TerminalRequest) {
  const {account,signal}=request
  const {profile}=await verify(account,signal)
  return launchAgyTerminal(request,profile,async target=>{await verify(target,signal)})
}

function hasMetrics(stats: TurnStats): stats is TurnMetrics {
  return 'inputTokens' in stats
}

export async function run({
  account,
  bot = {},
  threadId,
  prompt,
  attachments,
  titleRequest,
  reviewDelegation, itemTool, workerTools, requireWorkerTools, managerInstructions, ownServers = [],
  permission = 'default',
  planMode = false,
  extensionIds = [],
  slashCommand,
  cwd,
  signal,
  emit,
  approve,
}: AgentTask) {
  if (requireWorkerTools && !workerTools?.length) throw new Error('本轮缺少必需的 Worker 工具。')
  if (!hasKey(permissions, permission)) throw new Error('所选 Antigravity 权限模式无效。')
  if (!Array.isArray(extensionIds) || extensionIds.length > 1)
    throw new Error('Antigravity 每条消息支持一个原生技能。')
  if (slashCommand && extensionIds.length) throw new Error('请选择一个 Antigravity 命令或技能。')
  const { profile, found } = await verify(account, signal, {requireApprovalConfig:planMode || !['native','full'].includes(permission)})
  const requestReview = permission !== 'native' && permission !== 'full'
  if (!profile.systemDefault && requestReview) await ensureActionableSettings(profile)
  const resolvedCwd = cwd ? await realpath(cwd).catch(() => path.resolve(cwd)) : profile.home
  const resolveRealTarget = async (targetPath: string) => {
    const raw = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(resolvedCwd, targetPath)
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
  const isWithinWorkspace = async (targetPath: unknown, guardSensitive = false) => {
    if (typeof targetPath !== 'string' || !targetPath.trim()) return true
    const abs = await resolveRealTarget(targetPath)
    const inCwd = abs === resolvedCwd || abs.startsWith(resolvedCwd + path.sep)
    const inProfile = !profile.systemDefault && (abs === profile.home || abs.startsWith(profile.home + path.sep))
    if (!inCwd && !inProfile) return false
    if (guardSensitive) {
      const root = inCwd ? resolvedCwd : profile.home
      if (path.relative(root, abs).split(path.sep).includes('.git')) return false
      const base = path.basename(abs)
      if (/^(?:\.env(?:\..+)?|.*(?:credential|secret|token|private[_-]?key).*)$/i.test(base)) {
        return false
      }
    }
    return true
  }
  const isEditToolCall = (kind?: string, title?: string) =>
    kind === 'edit' || /^(?:edit|write|create|replace)/i.test(String(kind || title || '').trim())
  const updates = commandUpdates()
  const dispatches: ChildDispatch[] = []
  const observeSubagent = subagentDispatches(emit, dispatches)
  if (threadId && !uuid.test(threadId)) throw new Error('Antigravity 原生会话标识无效。')
  let id: string,
    selectedModel: string | undefined,
    authorized = false,
    parentActivity = 0,
    segmentSeq = 0,
    emittedText = false,
    turnHasTool = false,
    baselineStepIdx = -1,
    apiCallStartMs: number | null = null,
    accumulatedApiMs = 0,
    latestUsageUpdate: Extract<AcpUpdate, {sessionUpdate: 'usage_update'}> | null = null,
    previousPromptMetrics: TurnMetrics | undefined,
    autoApproveRecovery = false
  let pendingWarning: string | null = null, promptHasText = false
  const emitText = async (text: string, phase?: string) => {
    if (text.trim()) promptHasText = true
    if (emittedText && turnHasTool) segmentSeq++
    turnHasTool = false
    emittedText = true
    await emit({ type: 'text', value: text, itemId: 'agy-seg-' + segmentSeq, ...(phase && { phase }) })
  }
  const toolCalls = new Map<string, AcpTool>()
  const currentApiDurationMs = () =>
    Math.max(
      1,
      Math.round(
        accumulatedApiMs +
          (apiCallStartMs !== null ? Math.max(0, performance.now() - apiCallStartMs) : 0),
      ),
    )
  const syncTurnMetrics = async (update = latestUsageUpdate) => {
    const durationMs = currentApiDurationMs()
    const acp = usageUpdateMetrics(update, durationMs, selectedModel, previousPromptMetrics)
    if (acp) latestUsageUpdate = update
    const archive = (!threadId || baselineStepIdx >= 0) ? await readAntigravityTurnMetrics(
      profile.home, id, baselineStepIdx, durationMs, selectedModel,
    ) : undefined
    const metrics = archive && hasMetrics(archive) ? archive : acp
    if (metrics) await emit({ type: 'metrics', value: { ...metrics, ...archive } })
    else if (archive) await emit({ type: 'turnStats', value: archive })
  }
  const handle = async (msg: AcpMessage) => {
    if (extensionIds.length || slashCommand) updates.observe(msg)
    const p = msg.params || {}
    if (msg.method === 'session/request_permission') {
      if (!authorized || p.sessionId !== id) return { outcome: { outcome: 'cancelled' } }
      const allow = p.options?.find((o) => o.kind === 'allow_once'),
        deny = p.options?.find((o) => o.kind === 'reject_once')
      if (planMode || permission === 'plan') {
        return {
          outcome: deny ? { outcome: 'selected', optionId: deny.optionId } : { outcome: 'cancelled' },
        }
      }
      const { kind, title, locations }: Partial<AcpTool> = p.toolCall || {}
      const paths = Array.isArray(locations)
        ? locations.map(location => location?.path).filter(path => typeof path === 'string').slice(0, 3) : []
      if (allow) {
        if (permission === 'full') return { outcome: {outcome:'selected',optionId:allow.optionId} }
        if (
          (autoApproveRecovery || permission === 'workspace-auto') &&
          (await Promise.all(paths.map((item) => isWithinWorkspace(item)))).every(Boolean)
        ) {
          return { outcome: { outcome: 'selected', optionId: allow.optionId } }
        }
        if (
          permission === 'edits' &&
          isEditToolCall(kind, title) &&
          (await Promise.all(paths.map((item) => isWithinWorkspace(item, true)))).every(Boolean)
        ) {
          return { outcome: { outcome: 'selected', optionId: allow.optionId } }
        }
      }
      const waitStart = performance.now()
      const action = paths.length ? [kind, title].filter(Boolean).join(' · ') : title || kind
      const ok =
        allow &&
        (await approve({
          title: 'Antigravity 工具授权',
          detail: [action || '原生工具请求', ...paths].join('\n').slice(0, 900),
        }))
      if (apiCallStartMs !== null) apiCallStartMs += performance.now() - waitStart
      const choice = ok ? allow : deny
      return {
        outcome: choice
          ? { outcome: 'selected', optionId: choice.optionId }
          : { outcome: 'cancelled' },
      }
    }
    if (msg.method !== 'session/update' || !authorized || p.sessionId !== id || !p.update) return
    if (['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(p.update?.sessionUpdate)) parentActivity++
    if (await observeSubagent(id, p.update)) {
      if (p.update?.sessionUpdate === 'tool_call') turnHasTool = true
      return
    }
    if (p.update?.sessionUpdate === 'session_info_update' && p.update.title && titleRequest?.())
      await emit({ type: 'title', value: p.update.title })
    if (p.update?.sessionUpdate === 'agent_message_chunk' && p.update.content?.type === 'text') {
      if (apiCallStartMs === null) apiCallStartMs = performance.now()
      let text = p.update.content.text
      if (pendingWarning !== null) {
        text = pendingWarning + text
        pendingWarning = ''
        const marker = text.lastIndexOf('⚠')
        const candidate = marker < 0 ? text : text.slice(marker)
        if (couldBeAntigravityLocationWarning(candidate) || possibleAgyLimitNotice(candidate)) {
          const preceding = marker > 0 ? text.slice(0, marker).replace(/\r?\n$/, '') : ''
          pendingWarning = text.slice(preceding.length)
          text = preceding
        }
      }
      if (text) await emitText(text)
    }
    if (p.update?.sessionUpdate === 'usage_update') {
      const value = contextUsage(p.update.used, p.update.size, selectedModel)
      if (value) await emit({ type: 'context', value })
      await syncTurnMetrics(p.update)
    }
    if (p.update?.sessionUpdate === 'tool_call' || p.update?.sessionUpdate === 'tool_call_update') {
      const update = p.update
      const callId = typeof update.toolCallId === 'string' && /^[\w.-]{1,100}$/.test(update.toolCallId)
        ? update.toolCallId
        : undefined
      if (update.sessionUpdate === 'tool_call_update' && (!callId || !toolCalls.has(callId))) return
      const merged = { ...(callId && toolCalls.get(callId)), ...update }
      if (callId) toolCalls.set(callId, merged)
      const hasOpenTools = [...toolCalls.values()].some(
        (saved) => !['completed', 'failed'].includes(saved.status ?? ''),
      )
      if (hasOpenTools) {
        if (apiCallStartMs !== null) {
          accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
          apiCallStartMs = null
        }
      } else if (apiCallStartMs === null) {
        apiCallStartMs = performance.now()
      }
      if (update.sessionUpdate === 'tool_call') turnHasTool = true
      await emit(agyToolActivity(merged, callId))
    }
    return undefined
  }
  const effectiveMode = planMode ? 'plan' : permissions[permission]
  const modeDisplayNames = {
    plan: '计划模式',
    'accept-edits': '自动接受编辑',
    auto: '工作区自动执行',
  }
  let reviewBridge: ReviewBridge | undefined
  return withAcp(
    profile,
    signal,
    handle,
    async (request, capabilities, drainEvents) => {
    let targetModel = bot.model || account.model,
      targetEffort = bot.effort
    // A resumed native session remembers the previous turn's selections. Read
    // fresh native defaults when the user cleared either Bot override.
    if (threadId && (!targetModel || !targetEffort)) {
      await withFreshSession(request, capabilities, profile, found.plan, async (fresh, initial) => {
        targetModel ||= select(initial, 'model').current
        const configs = await configure(request, fresh, initial, 'model', targetModel)
        targetEffort ||= select(configs, 'thought_level').current
      })
    }
    const args: AcpSessionParams = { cwd, mcpServers: acpOwnServers(ownServers).filter((entry: {url?: string})=>!entry.url || capabilities?.mcpCapabilities?.http) }
    if (args.mcpServers.length < ownServers.length)
      await emit({type:'tool',kind:'meta',value:'当前 Antigravity CLI 不支持 HTTP MCP，此 Bot 的 HTTP 工具未加载。'})
    const useBotTools = Boolean(reviewDelegation || itemTool || workerTools?.length)
    const missingDispatch = useBotTools && !capabilities?.mcpCapabilities?.http
    if (missingDispatch && needsWorkerBridge(workerTools,requireWorkerTools))
      throw new Error('当前 Antigravity CLI 不支持受管 Worker 工具，请更新 agy 后重试。')
    if (missingDispatch && reviewDelegation && !reviewDelegation.crossChat)
      throw new Error('当前 Antigravity CLI 不支持群任务派发工具，请更新 agy 后重试。')
    if (useBotTools && !missingDispatch) {
      reviewBridge = await openReviewBridge({
        ...reviewDelegation, itemTool, workerTools,
        verifyCaller: () => authorized,
      }, signal)
      args.mcpServers.push(reviewBridge.acpConfig)
    }
    let reply: AcpSession | undefined
    if (threadId) {
      args.sessionId = threadId
      if (capabilities?.sessionCapabilities?.resume) {
        try {
          reply = await request('session/resume', args)
        } catch (error) {
          if (!isErrorCode(error, 'AGY_LOAD_REQUIRED') || !capabilities.loadSession) throw error
        }
      }
      if (!reply) {
        if (!capabilities?.loadSession) throw new Error('当前 Antigravity CLI 不支持恢复原生会话。')
        reply = await request('session/load', args)
      }
    } else reply = await request('session/new', args)
    id = verifiedSession(reply, found.plan, threadId)
    let configs = await configure(request, id, reply.configOptions, 'model', targetModel)
    configs = await configure(request, id, configs, 'thought_level', targetEffort)
    // Resume/load and subsequent model changes can return a partial picker. Ask
    // the target session to confirm the requested mode before sending the prompt.
    const modeKey = select(reply.configOptions, 'mode').key
    if (effectiveMode && (threadId || planMode || permission !== 'default' || modeKey || reply.modes || select(configs, 'mode').key))
      configs = await configure(request, id, configs, 'mode', effectiveMode, modeKey || 'mode')
    if (slashCommand) {
      const plan = select(configs, 'mode').items.some(mode => mode.id === 'plan')
      prompt = slashPrompt(sessionSlashCommands(await updates.read(id), plan), slashCommand, prompt, 'Antigravity')
    } else if (extensionIds.length) {
      const skills = await sessionSkills(await updates.read(id), profile, cwd)
      const selected = skills.find(skill => skill.id === extensionIds[0])
      if (!selected) throw new Error('所选 Antigravity 技能在当前原生会话中不可用，请重新选择。')
      prompt = [selected.label, prompt].filter(Boolean).join(' ')
    }
    const custom = profile.systemDefault && (profile.env.AGY_ADC_AUTH ||
      !await checkSubscriptionSettings(profile).catch(()=>null))
    await emit({ type: 'identity', value: found.email, key: found.identity,
      ...((account.cloud || custom) && {skipAccountSwitch:true}) })
    if (missingDispatch) prompt = await dispatchUnavailable(prompt,emit,{reviewDelegation,itemTool,workerTools})
    else if (itemTool?.instructions) prompt = itemTool.instructions + '\n\n' + prompt
    if (slashCommand) await emit({ type: 'tool', kind: 'meta', value: 'Antigravity 原生命令 · /' + slashCommand })
    const model = select(configs, 'model'),
      effort = select(configs, 'thought_level')
    const display = [model, effort]
      .map((p) => p.items.find((x) => x.id === p.current)?.label)
      .filter(Boolean)
    if (effectiveMode && hasKey(modeDisplayNames, effectiveMode)) display.push(modeDisplayNames[effectiveMode])
    if (display.length)
      await emit({
        type: 'tool',
        kind: 'meta',
        value: 'Antigravity 已采用 ' + display.join(' · '),
      })
    await emit({ type: 'session', value: id })
    selectedModel = model.current
    if (selectedModel) await emit({ type: 'turnStats', value: { model: selectedModel } })
    const images = capabilities?.promptCapabilities?.image ? await inlineImages(attachments) : []
    const existingChildren = threadId ? await existingAntigravityChildren(profile.home, id) : undefined
    baselineStepIdx = await readAntigravityStepWatermark(profile.home, id)
    // ACP has no per-session MCP status method. Require evidence that this
    // session's isolated native process actually fetched its scoped catalog.
    if (requireWorkerTools && reviewBridge) {
      const connected = await Promise.race([
        reviewBridge.catalogRequested.then(() => true),
        delay(5000, false, {signal, ref:false}),
      ])
      if (!connected) throw new Error('Antigravity 未确认连接本轮 Worker 工具，已停止发送。')
    }
    authorized = true
    const settleOpenToolCalls = async () => {
      for (const [callId, saved] of toolCalls) {
        if (!['completed', 'failed'].includes(saved.status ?? '')) {
          await emit(agyToolActivity({ ...saved, status: 'completed' }, callId))
        }
      }
      toolCalls.clear()
    }
    async function promptSession(content: ({type: 'text'; text: string} | InlineImage)[], watermark: number, isFreshSession = false) {
      if (latestUsageUpdate) {
        previousPromptMetrics = usageUpdateMetrics(latestUsageUpdate, currentApiDurationMs(), selectedModel, previousPromptMetrics)
        latestUsageUpdate = null
      }
      pendingWarning = ''
      promptHasText = false
      apiCallStartMs = performance.now()
      const result = await request('session/prompt', { sessionId: id, prompt: content })
      await drainEvents()
      let phase: string | undefined
      const stop=agyUsageStop(pendingWarning,true)
      if (stop) throw stop
      if (isAntigravityLocationWarning(pendingWarning)) {
        const nativeFailure = watermark >= 0 || isFreshSession
          ? await readAntigravityLocationFailure(profile.home, id, watermark) : undefined
        if (nativeFailure ?? !promptHasText) throw antigravityLocationError()
        if (nativeFailure === false) phase = 'final_answer'
      }
      if (pendingWarning) await emitText(pendingWarning, phase)
      pendingWarning = null
      return result
    }
    // ACP accepts user content blocks only. Keep the host preamble distinct
    // from the user's text on both session/new and session/resume (or load).
    const host = managerInstructions === undefined ? [] : [{type:'text' as const, text:'[BoTeam 主机指令]\n' + managerInstructions}]
    const result = await promptSession([...host, { type: 'text', text: prompt }, ...images], baselineStepIdx, !threadId)
    if (apiCallStartMs !== null) {
      accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
      apiCallStartMs = null
    }
    await settleOpenToolCalls()
    await syncTurnMetrics()
    if (result?.stopReason === 'max_tokens')
      throw new Error('Antigravity 本轮达到 token 上限，请缩短输入或将任务分步执行。')
    if (result?.stopReason !== 'end_turn')
      throw new Error('Antigravity 在完成本轮前停止，请检查额度或重试。')
    let recoveryAttempts = 0
    let elevatedToAuto = false
    const originalMode = effectiveMode || select(configs, 'mode').current || reply.modes?.currentModeId
    if (dispatches.length) {
      try {
        await waitForAntigravityChildren(profile.home, id, dispatches, {
          signal,
          existingChildren,
          drainEvents,
          parentActivity: () => parentActivity,
          publish: publishChildArchives(emit),
          recoverBlocked: async (blocked) => {
            if (recoveryAttempts >= 2) return false
            recoveryAttempts++
            const editsOnlyInWorkspace = (
              await Promise.all(
                blocked.map(
                  async (child) =>
                    child.blockedKind === 'fileChange' &&
                    (await isWithinWorkspace(child.blockedDetail || '', true)),
                ),
              )
            ).every(Boolean)
            let userApproved = false
            if (!planMode && ['workspace-auto','full'].includes(permission)) {
              userApproved = true
            } else if (!planMode && permission === 'edits' && editsOnlyInWorkspace) {
              userApproved = true
            } else if (
              !planMode &&
              ['default','native','edits'].includes(permission) &&
              typeof approve === 'function'
            ) {
              const detailBlocks = blocked.map((child) => {
                const head = `${child.name || '子智能体'} · ${child.blockedTool || '工具调用'}`
                return child.blockedDetail ? `${head}\n${child.blockedDetail.slice(0, 420)}` : head
              })
              const waitStart = performance.now()
              userApproved = Boolean(
                await approve({
                  title: 'Antigravity 子智能体工具授权',
                  detail: detailBlocks.join('\n\n').slice(0, 1800),
                }),
              )
              if (apiCallStartMs !== null) apiCallStartMs += performance.now() - waitStart
            }
            const lines = blocked
              .map((child) => {
                const summary = `- ${child.name || '子智能体'}（conversationId: ${child.nativeThreadId}，请求「${child.blockedTool || '工具操作'}」）`
                return child.blockedDetail ? `${summary}\n  待执行内容：${child.blockedDetail.slice(0, 500)}` : summary
              })
              .join('\n')

            let recoveryPrompt: string
            if (userApproved) {
              if (permission !== 'full' && originalMode && originalMode !== 'auto' && !elevatedToAuto &&
                  select(configs, 'mode').items.some((m) => m.id === originalMode) &&
                  select(configs, 'mode').items.some((m) => m.id === 'auto')) {
                configs = await configure(request, id, configs, 'mode', 'auto')
                elevatedToAuto = true
              }
              autoApproveRecovery = true
              recoveryPrompt = [
                '系统提示：以下后台子智能体在请求执行命令或写入文件时进入等待授权状态，用户刚刚已在界面点击「允许本次操作」批准执行：',
                lines,
                '请立即完成本轮任务：',
                '1. 先调用 manage_subagents（Action: "kill"）终止上述已挂起的旧子智能体实例；',
                '2. 当前会话已获得本次执行授权，你可以直接按上述待执行内容在主会话写入文件并运行验证命令，或重新派发子智能体执行；',
                '3. 结合全部验证输出，给出完整最终回答。',
              ].join('\n')
            } else {
              recoveryPrompt = [
                '系统提示：以下后台子智能体因调用了需要交互授权的工具（如命令执行或文件写入）而挂起等待确认，且本次未获授权执行：',
                lines,
                '请立即接管并完成本轮回复：',
                '1. 调用 manage_subagents（Action: "kill"）终止上述挂起的子智能体；',
                '2. 不要执行被拒绝的终端命令或文件修改；如需补充信息，请仅使用只读工具（如 search_web、read_url_content、read_file）；',
                '3. 结合已收到的其余子智能体结果或代码逻辑，直接输出完整最终回答。',
              ].join('\n')
            }

            turnHasTool = true
            const watermark = await readAntigravityStepWatermark(profile.home, id)
            const followup = await promptSession([{ type: 'text', text: recoveryPrompt }], watermark)
            if (apiCallStartMs !== null) {
              accumulatedApiMs += Math.max(0, performance.now() - apiCallStartMs)
              apiCallStartMs = null
            }
            await settleOpenToolCalls()
            await syncTurnMetrics()
            if (followup?.stopReason === 'max_tokens')
              throw new Error('Antigravity 本轮达到 token 上限，请缩短输入或将任务分步执行。')
            return followup?.stopReason === 'end_turn'
          },
        })
      } finally {
        autoApproveRecovery = false
        if (elevatedToAuto && select(configs, 'mode').items.some((m) => m.id === originalMode)) {
          configs = await configure(request, id, configs, 'mode', originalMode).catch(() => configs)
        }
      }
    }
    await syncTurnMetrics()
    const quota = account.cloud ? null : await readQuota(profile, model, selectedModel, signal)
    if (quota) await emit({ type: 'quota', value: quota })
    if (titleRequest?.() && capabilities?.sessionCapabilities?.list) {
      const page = await request('session/list', { cwd }, 1200).catch(() => null)
      const title = page?.sessions?.find(session => session.sessionId === id)?.title
      if (title) await emit({ type: 'title', value: title })
    }
  },
  { cwd: resolvedCwd, requestReview:profile.systemDefault && (requestReview || planMode),
    skipPermissions: !planMode && (permission === 'full' || (!profile.systemDefault && permission === 'workspace-auto')), fullAccess: !planMode && permission === 'full', processPerSession: Boolean(reviewDelegation || workerTools?.length || itemTool || ownServers.length) },
  ).finally(() => {
    authorized = false
    reviewBridge?.close()
  })
}

function agyToolActivity(update: AcpTool, callId?: string) {
  const status = update.status === 'failed'
    ? 'failed'
    : update.status === 'completed'
      ? 'completed'
      : 'running'
  const args = (update.args && typeof update.args === 'object' ? update.args : null) ||
    (update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : {})
  const locations = Array.isArray(update.locations) ? update.locations : []
  const firstPath = locations.find(loc => typeof loc?.path === 'string')?.path ||
    args.Path || args.TargetFile || args.DirectoryPath || args.SearchPath || args.SearchDirectory
  const rawLine = locations.find(loc => Number.isInteger(loc?.line))?.line ?? args.StartLine
  const firstLine = Number.isInteger(rawLine) ? rawLine : undefined
  const name = typeof update.name === 'string' ? update.name : ''
  const kind = typeof update.kind === 'string' ? update.kind : ''
  const title = typeof update.title === 'string' ? update.title : ''

  if (kind === 'execute' || name === 'run_command') {
    return commandActivity({
      callId,
      command: args.CommandLine || title || '运行命令',
      status,
    })
  }
  if (kind === 'edit' || ['write_file', 'edit_file', 'create_file', 'replace_file_content', 'multi_replace_file_content'].includes(name)) {
    const action = ['write_file', 'create_file'].includes(name) ? 'create' : 'edit'
    const files = locations.length
      ? locations.map(loc => ({ path: loc?.path, mode: action === 'create' ? 'add' : 'update' }))
      : undefined
    return fileActivity({ callId, action, status, path: firstPath, line: firstLine, files })
  }
  if (name === 'list_dir') {
    return fileActivity({ callId, action: 'list', status, path: firstPath })
  }
  if (kind === 'read' || ['read_file', 'view_file', 'view_file_outline', 'view_code_item'].includes(name)) {
    return fileActivity({ callId, action: 'read', status, path: firstPath, line: firstLine })
  }
  if (kind === 'search' || ['grep_search', 'find_by_name'].includes(name)) {
    return fileActivity({
      callId,
      action: 'search',
      status,
      path: firstPath,
      query: args.Query || args.Pattern || title,
    })
  }
  if (kind === 'fetch' || ['search_web', 'read_url_content'].includes(name)) {
    return callId
      ? webActivity(args.Url || args.url, args.query || title, { callId, status })
      : webActivity(args.Url || args.url, args.query || title)
  }
  return toolCallActivity({
    callId,
    kind: name.includes('skill') ? 'loadedTool' : 'tool',
    status,
    label: title || name || kind || 'Antigravity 工具',
    path: firstPath,
    line: firstLine,
  })
}

function subagentDispatches(emit: AgentEmit, dispatches: ChildDispatch[]) {
  type Dispatch = ChildDispatch & {id: string; status: SubagentStatus}
  const calls = new Map<string, Dispatch>()
  const report = ({ id, status, name }: Dispatch) => {
    const activity = agentActivity(id, status, name)
    if (activity) return emit(activity)
  }
  return async (sessionId: string, update: AcpUpdate) => {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false
    const callId = update?.toolCallId
    if (typeof callId !== 'string' || !/^[\w.-]{1,100}$/.test(callId)) return false
    const agent = calls.get(callId)
    if (update.sessionUpdate === 'tool_call_update') {
      if (!agent || (update.name !== undefined && update.name !== 'invoke_subagent')) return false
      if (agent.status === 'pendingInit' && ['completed', 'failed'].includes(update.status ?? '')) {
        // ACP completes the invocation tool, while the child runs independently.
        agent.status = update.status === 'completed' ? 'dispatched' : 'errored'
        await report(agent)
      }
      return true
    }
    if (update.sessionUpdate !== 'tool_call' || update.name !== 'invoke_subagent') return false
    if (agent) return true
    const id = `agy:${sessionId}:${callId}`
    const status = update.status === 'failed' ? 'errored'
      : update.status === 'completed' ? 'dispatched' : 'pendingInit'
    const args = update.args || {}
    const { Prompt: prompt } = args
    const name = dispatchAgentName({Role: args.Role, TypeName: args.TypeName, Prompt: prompt})
    const child: Dispatch = { id, agentId: id, status, prompt: typeof prompt === 'string' ? prompt : '', name }
    calls.set(callId, child)
    await report(child)
    if (typeof prompt === 'string' && prompt.trim()) {
      dispatches.push(child)
      await emit({ type: 'agentTranscript', agent: { id }, entries: [
        { id: 'dispatch-prompt', role: 'user', text: redact(prompt).slice(0, 120_000) },
      ] })
    }
    return true
  }
}

function publishChildArchives(emit: AgentEmit) {
  const previous = new Map<string, {status: SubagentStatus; nativeThreadId: string; model?: string; entries: Map<string,string>}>()
  return async (children: ChildArchive[], finished: boolean) => {
    for (const { agentId, status, entries, nativeThreadId, model } of children) {
      const prior = previous.get(agentId)
      const visibleStatus = status === 'unconfirmed' && !finished ? 'running' : status
      if (prior?.status !== visibleStatus || prior.nativeThreadId !== nativeThreadId || prior.model !== model) {
        const event = agentActivity(agentId, visibleStatus)
        if (event) await emit({ ...event, agent: { ...event.agent, nativeThreadId, model } })
      }
      const oldEntries = prior?.entries
      const entrySignature = (entry: TranscriptEntry) => JSON.stringify([entry.text, entry.meta || null])
      const changed = entries.filter(entry => oldEntries?.get(entry.id) !== entrySignature(entry))
      if (changed.length) await emit({ type: 'agentTranscript', agent: { id: agentId }, entries: changed })
      previous.set(agentId, { status: visibleStatus, nativeThreadId, model,
        entries: new Map(entries.map(entry => [entry.id, entrySignature(entry)])) })
    }
  }
}
