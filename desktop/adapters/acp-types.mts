// ACP is shared by the managed Antigravity client and standalone CLIs. The
// latter can also use Pi's distinct framed protocol on the same stdio transport.
import type { Awaitable, InlineImage } from './types.mts'
import type { NativeCommand } from './native-slash.mts'

export interface AcpCapabilities {
  loadSession?: boolean
  sessionCapabilities?: {resume?: object; close?: object; list?: object}
  mcpCapabilities?: {http?: boolean}
  promptCapabilities?: {image?: boolean}
}
export interface AcpInit {
  protocolVersion: number
  authMethods?: {id: string}[]
  agentInfo?: {name?: string; version?: string}
  agentCapabilities?: AcpCapabilities
}
interface ConfigChoice {value: string; name: string; options?: ConfigChoice[]}
export interface AcpConfig {
  id: string
  type?: string
  category?: string
  currentValue?: string
  options?: ConfigChoice[]
}
export interface AcpSession {
  sessionId?: string
  configOptions?: AcpConfig[]
  models?: {availableModels?: {modelId: string}[]}
  modes?: {availableModes?: {id: string}[]; currentModeId?: string}
  _meta?: {antigravity?: {tier?: {name?: string}}}
}
export interface AcpSessionParams {
  cwd: string
  mcpServers: {name: string; url?: string; command?: string; args?: string[]}[]
  sessionId?: string
}
export interface AcpUsage {
  uncachedInputTokens?: number
  input_tokens?: number
  inputTokens?: number
  cachedInputTokens?: number
  cache_read_tokens?: number
  cacheReadInputTokens?: number
  cachedTokens?: number
  cacheCreationTokens?: number
  cache_creation_tokens?: number
  cacheCreationInputTokens?: number
  outputTokens?: number
  output_tokens?: number
  reasoningTokens?: number
  thinking_tokens?: number
  reasoningOutputTokens?: number
  durationMs?: number
}
interface SessionRef {sessionId: string}
interface AcpMethods {
  initialize: [{
    protocolVersion: number
    clientCapabilities: {elicitation?: {form: object}; _meta?: object}
    clientInfo: {name: string; version: string}
  }, AcpInit]
  authenticate: [{methodId: string}, unknown]
  'session/new': [AcpSessionParams, AcpSession & SessionRef]
  'session/load': [AcpSessionParams, AcpSession]
  'session/resume': [AcpSessionParams, AcpSession]
  'session/close': [SessionRef, unknown]
  'session/list': [{cwd: string}, {sessions?: (SessionRef & {title?: string})[]}]
  'session/set_config_option': [SessionRef & {configId: string; value: string}, {configOptions?: AcpConfig[]}]
  'session/set_model': [SessionRef & {modelId: string}, unknown]
  'session/set_mode': [SessionRef & {modeId: string}, unknown]
  'session/prompt': [
    SessionRef & {prompt: ({type: 'text'; text: string} | InlineImage)[]},
    {stopReason?: string; usage?: AcpUsage},
  ]
}
interface PiMethods {
  get_state: [Record<string, never>, {model?: {provider?: string}; sessionFile: string}]
  prompt: [{message: string; images?: InlineImage[]}, {disposition?: string; agentInvoked?: boolean}]
}
type StructuredMethods = AcpMethods & PiMethods
export type AcpResponses = {[M in keyof AcpMethods]: AcpMethods[M][1]}
export type StructuredResponses = {[M in keyof StructuredMethods]: StructuredMethods[M][1]}
type Request<Methods extends keyof StructuredMethods> =
  <M extends Methods>(method: M, params: StructuredMethods[M][0], timeout?: number) => Promise<StructuredMethods[M][1]>
export type AcpRequest = Request<keyof AcpMethods>
export type PiRequest = Request<keyof PiMethods>

export interface AcpQuestion {
  id: string
  question: string
  prompt?: string
  multiSelect?: boolean
  options: {id: string; label: string; name?: string; description?: string}[]
}
interface AcpSchema {
  type: string
  title?: string
  description?: string
  format?: string
  writeOnly?: boolean
  items?: AcpSchema
  oneOf?: {title?: string; const: string}[]
  anyOf?: {title?: string; const: string}[]
  enum?: string[]
}
export interface AcpTool {
  toolCallId: string
  name?: string
  kind?: string
  title?: string
  status?: string
  args?: Record<string, unknown>
  rawInput?: Record<string, unknown>
  rawOutput?: {stdout?: string; exitCode?: number}
  locations?: {path?: string; line?: number}[]
  content?: {content?: {text?: string}}[]
  _meta?: {qwenQuestions?: AcpQuestion[]}
}
export type AcpUpdate =
  | {sessionUpdate: 'agent_message_chunk'; content: {type: string; text: string}; messageId?: string}
  | {sessionUpdate: 'session_info_update'; title?: string}
  | {sessionUpdate: 'config_option_update'; configOptions?: AcpConfig[]}
  | {sessionUpdate: 'current_mode_update'; currentModeId?: string}
  | {sessionUpdate: 'available_commands_update'; availableCommands: NativeCommand[]}
  | ({sessionUpdate: 'usage_update'; used: number; size: number; _meta?: AcpUsage} & AcpUsage)
  | ({sessionUpdate: 'tool_call' | 'tool_call_update'} & AcpTool)
export interface AcpParams {
  sessionId?: string
  update?: AcpUpdate
  message?: string
  mode?: string
  options?: {kind: string; name?: string; optionId: string}[]
  toolCall?: AcpTool
  questions?: AcpQuestion[]
  requestedSchema?: {properties?: Record<string, AcpSchema>}
  plan?: string
  planContent?: string
  _meta?: Record<string, unknown>
}
export interface AcpMessage {id?: number | string; method: string; params?: AcpParams}
export interface AcpError {code: number; message: string; data?: {message?: string; details?: string}}
export interface AcpReply {id: number | string; result?: unknown; error?: AcpError}

export function readAcpFrame(line: string): AcpMessage | AcpReply {
  const frame: (AcpMessage | AcpReply) & {jsonrpc: string} = JSON.parse(line)
  if (frame?.jsonrpc !== '2.0' ||
      ('method' in frame ? typeof frame.method !== 'string' : frame.id === undefined) ||
      (frame.id !== undefined && typeof frame.id !== 'number' && typeof frame.id !== 'string'))
    throw new Error('不兼容的原生智能体协议。')
  return frame
}

export type PiMessage =
  | {type: 'extension_ui_request'; id?: number | string; method: string; options?: string[]; title?: string; message?: string}
  | {type: 'message_start' | 'agent_end'}
  | {type: 'message_update'; assistantMessageEvent?: {type: string; delta: string}}
  | {type: 'message_end'; message?: {role: string; stopReason?: string; errorMessage?: string; content?: {type: string; text: string}[]}}
  | {type: 'tool_execution_start' | 'tool_execution_end'; toolName?: string; toolCallId?: string; isError?: boolean}
export type FrameWriter = (frame: object) => void
export type FrameHandler<Message> = (message: Message, write: FrameWriter) => Awaitable<void>
export type AcpHandler = FrameHandler<AcpMessage>
export type PiHandler = FrameHandler<PiMessage>
