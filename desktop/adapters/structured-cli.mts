import type { AgentTask, FollowupRequest } from './types.mts'
import type { AcpConfig, AcpInit, AcpMessage, AcpRequest, AcpSession, AcpSessionParams, AcpTool, AcpUpdate, FrameWriter, PiMessage } from './acp-types.mts'
import { isRecord, isErrorCode } from '../../shared/guards.mts'
import { isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { agentsById } from '../../shared/agent-catalog.mts'
import { checkProfile, privateProfile, profileEnvironment } from '../provider-profiles.mts'
import { localAgentEnv } from '../native.mts'
import { contextUsage, inlineImages, turnMetrics } from './usage.mts'
import { withStructuredProcess } from './structured-process.mts'
import { withAcpTurn } from './acp-session-pool.mts'
import { acpClientRequest, piUserInteraction } from './structured-requests.mts'
import { commandActivity, fileActivity, toolCallActivity } from './chat-activity.mts'
import { openReviewBridge, type ReviewBridge } from './group-review-tool.mts'
import { profileUsageStop } from './usage-limit-stop.mts'
import { sampleSuggestion } from './text-suggestion.mts'

// Most ACP-capable CLIs use `acp`; entries below
// capture the other command forms and the environment required for their stdio backend.
const argsByAgent: Record<string, string[]> = {
  aug: ['--acp'],
  cline: ['--acp'],
  codebuddy: ['--acp'],
  copilot: ['--acp'],
  cursor: ['--disable-auto-update', 'acp'],
  devin: ['acp', '--process-model', 'in-process'],
  droid: ['exec', '--output-format', 'acp'],
  kiro: ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'],
  'qwen-code': ['--acp'],
  pi: ['--mode', 'rpc'],
}
const openCodeEnv = { OPENCODE_CLIENT: 'acp', OPENCODE_ENABLE_QUESTION_TOOL: 'false' }
const envByAgent: Record<string, NodeJS.ProcessEnv> = {
  cline: { CLINE_SESSION_BACKEND_MODE: 'local' },
  droid: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' },
  kilo: { KILO_ENABLE_QUESTION_TOOL: 'false' },
  kimi: { KIMI_CODE_NO_AUTO_UPDATE: '1' },
  'mimo-code': { MIMOCODE_ENABLE_QUESTION_TOOL: 'false' },
  omp: { PI_NO_PTY: '1' },
  opencode: openCodeEnv,
  opencode2: openCodeEnv,
}
const nativeModes: Record<string, Record<string, string>> = {
  codebuddy: { ask: 'default', 'accept-edits': 'acceptEdits', auto: 'auto', full: 'fullAccess' },
  devin: { ask: 'ask', 'accept-edits': 'accept-edits', auto: 'smart', full: 'bypass' },
  droid: { ask: 'normal', auto: 'auto-medium', full: 'auto-high' },
  goose: { ask: 'approve', auto: 'smart_approve', full: 'auto' },
  hermes: { ask: 'ask', 'accept-edits': 'workspace_session', full: 'session' },
  kimi: { ask: 'default', auto: 'yolo', full: 'auto' },
  'qwen-code': { ask: 'default', 'accept-edits': 'auto-edit', auto: 'auto', full: 'yolo' },
}

function structuredAgent(id: string) {
  const agent = agentsById[id]
  return agent?.chat && !agent.managedLogin ? agent : undefined
}

export function supportsStructuredCli(id: string) {
  return Boolean(structuredAgent(id))
}

export function structuredCliPermissionModes(id: string): string[] {
  const agent = structuredAgent(id)
  return agent ? ['default', ...agent.chatPermissions] : []
}

export function structuredCliLaunch(id: string, permission: string,
  { account, threadId, bot = {} }: Partial<Pick<AgentTask, 'account' | 'threadId' | 'bot'>> = {}) {
  if (!supportsStructuredCli(id)) throw new Error('此智能体未提供原生聊天协议。')
  const args =
    id === 'grok'
      ? ['agent', ...(permission === 'full' ? ['--always-approve'] : []), 'stdio']
      : [...(argsByAgent[id] || ['acp'])]
  if (id === 'pi' && threadId) {
    if (!isAbsolute(threadId) || !threadId.endsWith('.jsonl')) throw new Error('Pi 的会话文件标识无效。')
    args.push('--session', threadId)
  }
  if ((id === 'pi' || id === 'omp') && bot.model) args.push('--model', bot.model)
  if (id === 'pi' && bot.effort) args.push('--thinking', bot.effort)
  const env: NodeJS.ProcessEnv = privateProfile(account)
    ? {...profileEnvironment(account.provider,account.source,account.bin),...envByAgent[id]}
    : localAgentEnv(account?.bin, envByAgent[id])
  // An inherited override could silently widen a new chat's selected policy.
  if (id === 'copilot' && permission !== 'native') delete env.COPILOT_ALLOW_ALL
  return { args, env }
}

type StructuredTask = AgentTask & {textOnly?: false} |
  (Omit<AgentTask, 'approve'> & {textOnly: true; approve?: never})
type Launch = ReturnType<typeof structuredCliLaunch>
function sessionIdentity(task: StructuredTask, sessionId: unknown, recover = false) {
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    sessionId.length > 512 ||
    /[\x00-\x1f]/.test(sessionId) ||
    (task.threadId && task.threadId !== sessionId && !recover)
  )
    throw new Error('原生智能体返回了不匹配的会话。')
  const agent = structuredAgent(task.account.provider)
  if (!agent) throw new Error('此智能体未提供原生聊天协议。')
  task.emit({
    type: 'identity',
    value: agent.label + ' · 本机 CLI',
    key: task.account.identity,
  })
  const prompt = recover && task.recoverSession ? task.recoverSession(sessionId) : task.prompt
  task.emit({ type: 'session', value: sessionId })
  return prompt
}

function acpUpdate(task: StructuredTask, update: AcpUpdate | undefined, tools: Map<string, AcpTool>) {
  switch (update?.sessionUpdate) {
    case 'agent_message_chunk':
      if (update.content?.type === 'text' && typeof update.content.text === 'string') {
        task.emit({ type: 'text', value: update.content.text, itemId: update.messageId })
      }
      break
    case 'tool_call':
    case 'tool_call_update': {
      const id = update.toolCallId
      if (!id) break
      const call = { ...tools.get(id), ...update }
      tools.set(id, call)
      const path = call.locations?.[0]?.path || call.rawInput?.path
      const info = { callId: id, status: call.status || 'running', path }
      if (call.kind === 'execute') {
        task.emit(
          commandActivity({
            ...info,
            command: call.rawInput?.command || call.title,
            exitCode: call.rawOutput?.exitCode,
            output:
              call.rawOutput?.stdout ||
              call.content
                ?.map((b) => b.content?.text)
                .filter(Boolean)
                .join('\n'),
          }),
        )
      } else if (['read', 'edit', 'search'].includes(call.kind ?? '')) {
        task.emit(fileActivity({ ...info, action: call.kind, query: call.rawInput?.query }))
      } else task.emit(toolCallActivity({ ...info, label: call.title || call.kind || '原生工具' }))
      break
    }
    case 'usage_update': {
      const value = contextUsage(update.used, update.size, task.bot?.model)
      if (value) task.emit({ type: 'context', value })
      break
    }
    case 'session_info_update':
      if (update.title && task.titleRequest?.()) task.emit({ type: 'title', value: update.title })
  }
}

async function configureAcp(request: AcpRequest, sessionId: string, configs: AcpConfig[] | undefined, category: string, value: string) {
  if (!value) return configs
  const configId =
    configs?.find((option) => option.category === category || option.id === category)?.id || category
  const answer = await request('session/set_config_option', { sessionId, configId, value })
  if (answer?.configOptions?.find((option) => option.id === configId)?.currentValue !== value)
    throw new Error(`原生智能体未确认所选${category === 'mode' ? '权限' : '模型'}。`)
  return answer.configOptions
}

const legacyHermesModes: Record<string, string> = { ask: 'default', 'accept-edits': 'accept_edits', full: 'dont_ask' }

function launchFailure(error: unknown, id: string, init: AcpInit) {
  const agent = structuredAgent(id)
  if (!agent?.minChatVersions.length || !isRecord(error) || typeof error.code !== 'number' || ![-32601, -32602, -32603].includes(error.code)) return error
  const current = typeof init.agentInfo?.version === 'string' ? '（当前 ' + init.agentInfo.version + '）' : ''
  return new Error(
    `${error.message} ${agent.label}${current} 的兼容 CLI 版本要求为 ${agent.minChatVersions.join(' / ')} 或更新版本。`,
    { cause: error },
  )
}

async function enableReadOnlySession(request: AcpRequest, sessionId: string, session: AcpSession) {
  const approved = ['read-only','readonly','plan']
  const config = session.configOptions?.find(option => option.category === 'mode' || option.id === 'mode')
  const modes = (config?.options || []).flatMap(option => option.options || [option])
  const choice = approved.find(value => modes.some(mode => mode.value === value))
  if (choice) {
    await configureAcp(request, sessionId, session.configOptions, 'mode', choice)
    return choice
  }
  const legacy = approved.find(value => session.modes?.availableModes?.some(mode => mode.id === value))
  if (!legacy) throw new Error('当前原生会话没有只读模式。')
  if (session.modes?.currentModeId !== legacy) await request('session/set_mode', {sessionId, modeId:legacy})
  return legacy
}

async function runAcp(task: StructuredTask, launch: Launch, permission: string) {
  const { account, threadId, cwd, signal } = task,
    id = account.provider
  let sessionId: string | undefined,
    ready = false,
    bridge: ReviewBridge | undefined,
    confirmedMode: boolean | undefined,
    modeConfigId: string | undefined, suggestionMode: string | undefined
  const tools = new Map<string, AcpTool>(),
    nativeMode = nativeModes[id]?.[permission]
  const cancelFrame = () => sessionId ? { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } } : undefined
  async function onEvent(msg: AcpMessage, write: FrameWriter) {
    const p = msg.params || {}
    const inSession =
      ready &&
      (p.sessionId === sessionId || (id === 'cursor' && !p.sessionId && msg.method?.startsWith('cursor/')))
    if (msg.method === 'session/update' && inSession) {
      const update = p.update
      if (task.textOnly) {
        const change = update?.sessionUpdate === 'config_option_update'
          ? update.configOptions?.find(option => option.category === 'mode' || option.id === 'mode')?.currentValue
          : update?.sessionUpdate === 'current_mode_update' ? update.currentModeId : undefined
        if (['tool_call','tool_call_update'].includes(update?.sessionUpdate ?? '') || (change && change !== suggestionMode))
          throw new Error('建议生成已停止。')
      }
      // A provider can report a mode change mid-turn. Revoke our automatic approvals
      // unless the newly reported session still enforces the requested native mode.
      if (nativeMode && update?.sessionUpdate === 'config_option_update' && modeConfigId) {
        const selected = update.configOptions?.find((o) => o.id === modeConfigId)
        if (selected) confirmedMode = selected.currentValue === nativeMode
      }
      if (nativeMode && update?.sessionUpdate === 'current_mode_update' && !modeConfigId)
        confirmedMode = update.currentModeId === legacyHermesModes[permission]
      acpUpdate(task, update, tools)
    }
    if (msg.id === undefined) return
    if (task.textOnly) throw new Error('生成建议时不接受工具或交互请求。')
    const result = await acpClientRequest(task, msg.method, p, {
      ready: inSession,
      permission: nativeMode && !confirmedMode ? 'ask' : permission,
      nativeMode,
    })
    write({
      jsonrpc: '2.0',
      id: msg.id,
      ...(result === undefined
        ? { error: { code: -32601, message: 'Unsupported client request' } }
        : { result }),
    })
  }
  try {
    return await withAcpTurn(
      task,
      { ...launch, bin: account.bin, cwd, signal, cancelFrame,
        promptStop: privateProfile(account) && !task.textOnly ? error=>profileUsageStop(id,error) : undefined },
      onEvent,
      async (request, lease) => {
        const clientCapabilities: {elicitation?: {form: object}; _meta?: object} = task.textOnly ? {} : { elicitation: { form: {} } }
        if (!task.textOnly && id === 'kiro') clientCapabilities._meta = { kiro: { hooks: { enabled: true, v2: true } } }
        if (id === 'cursor') clientCapabilities._meta = { parameterizedModelPicker: true }
        const init = (lease.init ??= await request('initialize', {
          protocolVersion: 1,
          clientCapabilities,
          clientInfo: { name: 'BoTeam', version: '0.1' },
        }))
        if (init?.protocolVersion !== 1) throw new Error('原生智能体未提供兼容的 ACP 版本。')
        const caps = init.agentCapabilities || {},
          params: AcpSessionParams = { cwd, mcpServers: [] }
        // The MCP endpoint is scoped to this turn; only a reloadable session can replace it next turn.
        if (
          task.reviewDelegation &&
          (caps.loadSession || caps.sessionCapabilities?.resume) &&
          caps.mcpCapabilities?.http &&
          !['cline', 'devin', 'aug'].includes(id)
        ) {
          bridge = await openReviewBridge({ ...task.reviewDelegation, verifyCaller: () => ready }, signal)
          if (signal?.aborted || task.sessionLifetime?.aborted) {
            bridge.close()
            throw new Error('原生智能体任务已停止。')
          }
          params.mcpServers.push(bridge.acpConfig)
        }
        const recover = Boolean(threadId && !lease.session && !caps.loadSession && !caps.sessionCapabilities?.resume && task.recoverSession)
        let method: 'session/new' | 'session/load' | 'session/resume' = 'session/new'
        if (threadId && !lease.session && !recover) {
          params.sessionId = threadId
          if (caps.loadSession) method = 'session/load'
          else if (caps.sessionCapabilities?.resume) method = 'session/resume'
          else throw new Error('此版本的原生智能体只能在原进程中续聊。该进程已退出，请新建聊天。')
        }
        let session: AcpSession
        try {
          session = lease.session || (await request(method, params))
        } catch (error) {
          const auth = init.authMethods?.map((m) => m.id) || []
          const choice =
            launch.env.XAI_API_KEY && auth.includes('xai.api_key')
              ? 'xai.api_key'
              : auth.includes('cached_token') && 'cached_token'
          if (id !== 'grok' || !isErrorCode(error, -32000) || !choice) throw launchFailure(error, id, init)
          await request('authenticate', { methodId: choice })
          session = await request(method, params)
        }
        if (!session || typeof session !== 'object' || Array.isArray(session))
          throw new Error('原生智能体无法恢复或创建此会话。')
        sessionId = session.sessionId ?? (recover ? undefined : threadId ?? undefined)
        if (!sessionId || (threadId && !recover && sessionId !== threadId))
          throw new Error('原生智能体未返回所请求的会话。')
        let configs = session.configOptions
        if (lease.session && permission === 'native' && lease.enforced) {
          const initial = configs?.find((o) => o.category === 'mode' || o.id === 'mode')?.currentValue
          if (initial) configs = await configureAcp(request, sessionId, configs, 'mode', initial)
          else if (session.modes?.currentModeId)
            await request('session/set_mode', { sessionId, modeId: session.modes.currentModeId })
          else throw new Error('此进程无法恢复智能体的初始权限，请新建聊天。')
        }
        lease.session = session
        lease.enforced = Boolean(nativeMode)
        if (task.bot?.model && id !== 'omp') {
          if (
            session.models?.availableModels?.some((m) => m.modelId === task.bot.model) &&
            !configs?.some((o) => o.category === 'model' || o.id === 'model')
          ) {
            await request('session/set_model', { sessionId, modelId: task.bot.model })
          } else configs = await configureAcp(request, sessionId, configs, 'model', task.bot.model)
        }
        if (task.bot?.effort)
          configs = await configureAcp(request, sessionId, configs, 'thought_level', task.bot.effort)
        if (task.textOnly) {
          suggestionMode = await enableReadOnlySession(request, sessionId, {...session, configOptions:configs})
        } else if (nativeMode) {
          const nativeOption = configs?.find((o) => o.category === 'mode' || o.id === 'mode')
          const legacyMode = id === 'hermes' && legacyHermesModes[permission]
          if (
            !nativeOption &&
            legacyMode &&
            session.modes?.availableModes?.some((m) => m.id === legacyMode)
          ) {
            await request('session/set_mode', { sessionId, modeId: legacyMode })
          } else {
            modeConfigId = nativeOption?.id || 'mode'
            try {
              await configureAcp(request, sessionId, configs, 'mode', nativeMode)
            } catch (error) {
              throw launchFailure(error, id, init)
            }
          }
          confirmedMode = true
        }
        const images = caps.promptCapabilities?.image ? await inlineImages(task.attachments) : []
        const prompt = sessionIdentity(task, sessionId, recover)
        ready = true
        const started = performance.now()
        const result = await request(
          'session/prompt',
          { sessionId, prompt: [{ type: 'text', text: prompt }, ...images] },
          0,
        )
        ready = false
        const metrics = turnMetrics({
          totalInputTokens: result?.usage?.inputTokens,
          outputTokens: result?.usage?.outputTokens,
          durationMs: Math.round(performance.now() - started),
          model: task.bot?.model,
        })
        if (metrics) task.emit({ type: 'metrics', value: metrics })
        if (result?.stopReason !== 'end_turn')
          throw new Error('原生智能体未完成本轮请求。' + (result?.stopReason || ''))
      },
    )
  } finally {
    ready = false
    await bridge?.close()
  }
}

async function runPi(task: StructuredTask, launch: Launch) {
  const end = Promise.withResolvers<void>()
  let ready = false,
    streamed = false
  async function onEvent(msg: PiMessage, write: FrameWriter) {
    if (msg.type === 'extension_ui_request') {
      if (ready && msg.method === 'notify' && typeof msg.message === 'string')
        task.emit({ type: 'tool', kind: 'meta', value: msg.message })
      const answer = ready ? await piUserInteraction(task, msg) : { cancelled: true }
      if (answer !== undefined) write({ type: 'extension_ui_response', id: msg.id, ...answer })
      return
    }
    if (!ready) return
    switch (msg.type) {
      case 'message_start':
        streamed = false
        break
      case 'message_update':
        if (msg.assistantMessageEvent?.type === 'text_delta') {
          streamed = true
          task.emit({ type: 'text', value: msg.assistantMessageEvent.delta })
        }
        break
      case 'message_end':
        if (msg.message?.role !== 'assistant') break
        if (msg.message.stopReason === 'error') throw new Error(msg.message.errorMessage || 'Pi 请求失败。')
        if (!streamed)
          for (const part of msg.message.content || []) {
            if (part.type === 'text') task.emit({ type: 'text', value: part.text })
          }
        break
      case 'tool_execution_start':
      case 'tool_execution_end':
        task.emit({
          type: 'tool',
          value: msg.toolName || 'Pi 工具',
          callId: msg.toolCallId,
          status: msg.type === 'tool_execution_start' ? 'in_progress' : msg.isError ? 'failed' : 'completed',
        })
        break
      case 'agent_end':
        end.resolve()
        break
    }
  }
  return withStructuredProcess(
    {
      ...launch,
      bin: task.account.bin,
      cwd: task.cwd,
      signal: task.signal,
      pi: true,
      cancelFrame: () => ({ type: 'abort' }),
    },
    onEvent,
    async (request) => {
      const state = await request('get_state', {})
      if (!state?.model || state.model.provider === 'unknown')
        throw new Error('请先在 Pi CLI 中登录并选择模型。')
      if (!isAbsolute(state.sessionFile || '') || !state.sessionFile.endsWith('.jsonl'))
        throw new Error('Pi 未返回会话文件。')
      const images = await inlineImages(task.attachments)
      sessionIdentity(task, state.sessionFile)
      ready = true
      const ack = await request('prompt', { message: task.prompt, ...(images.length ? { images } : {}) }, 0)
      // Locally handled Pi extension commands acknowledge the request without opening an agent turn.
      if (ack?.disposition !== 'handled' && ack?.agentInvoked !== false) await end.promise
      ready = false
    },
  )
}

export async function runStructuredCli(task: StructuredTask) {
  const { account, permission = 'default' } = task
  const id = account?.provider,
    modes = structuredCliPermissionModes(id)
  const profile = privateProfile(account)
  if (!modes.length || !isAbsolute(account.bin || '') || !profile &&
      (account.identity !== 'native:' + id || account.managed || account.source !== homedir()))
    throw new Error('请重新检测并绑定此本机 CLI。')
  if (profile) await checkProfile(account.provider,account.source)
  if (!modes.includes(permission)) throw new Error('此智能体不支持所选聊天权限。')
  const selected = permission === 'default' ? (modes.includes('ask') ? 'ask' : 'native') : permission
  const launch = structuredCliLaunch(id, selected, task)
  return id === 'pi' ? runPi(task, launch) : runAcp(task, launch, selected)
}

export function structuredFollowupSuggestion({account, bot = {}, prompt, signal}: FollowupRequest) {
  return sampleSuggestion(signal, async (cwd, bound) => {
    const id = account?.provider
    if (!supportsStructuredCli(id) || account.managed || account.identity !== 'native:' + id ||
        account.source !== homedir() || !isAbsolute(account.bin || '')) return null
    if (id === 'pi' || id === 'omp') {
      const args = ['--print','--no-session','--no-tools','--no-extensions','--no-skills','--mode','text']
      args.push(...(id === 'pi' ? ['--no-context-files','--no-mcp'] : ['--no-rules']))
      if (bot.model) args.push('--model', bot.model)
      if (bot.effort) args.push('--thinking', bot.effort)
      return new Promise<string>((resolve, reject) => {
        const child = execFile(account.bin, args, {cwd, env:localAgentEnv(account.bin), signal:bound, maxBuffer:8192},
          (error, stdout) => error ? reject(error) : resolve(stdout))
        child.stdin?.on('error', reject)
        child.stdin?.end(prompt)
      })
    }
    let text = ''
    await runStructuredCli({account, bot, cwd, prompt, signal:bound, textOnly:true, emit(event) {
      if (event.type !== 'text') return
      text += event.value
      if (text.length > 4096) throw new Error('建议过长。')
    }})
    return text
  })
}
