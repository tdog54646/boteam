// The gateway deploys independently of Electron. Its only runtime dependencies
// are the Node standard library and the other modules in this directory.
export interface UpstreamOptions {
  bin?: string
  cwd?: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}

export interface TextBlock {type: 'text'; text: string}
export interface ImageBlock {type: 'image'; source: {type: 'base64'; media_type: string; data: string}}
export interface PdfBlock {type: 'document'; source: {type: 'base64'; media_type: 'application/pdf'; data: string}}
export type InputBlock = TextBlock | ImageBlock | PdfBlock
export type ThinkingBlock =
  | {type: 'thinking'; thinking: string; signature: string}
  | {type: 'redacted_thinking'; data: string}
export type OutputBlock = TextBlock | ThinkingBlock
export interface ToolCall {name: string; input: Record<string, unknown>}
export interface ToolUse extends ToolCall {type: 'tool_use'; id: string}
export interface ToolReply {content: string | InputBlock[]; is_error?: boolean}
export interface ToolResult extends Partial<ToolReply> {type: 'tool_result'; tool_use_id: string}
export interface ToolDefinition {
  name: string
  description: string
  inputSchema: object
  annotations?: {readOnlyHint: boolean}
}

// The server validates the request envelope, then the runner validates each
// history block and supported option before launching a process.
export interface MessagesRequest {
  model: string
  max_tokens: number
  stream?: boolean
  messages: {role: string; content: string | unknown[]}[]
  system?: unknown
  tools?: unknown
  tool_choice?: unknown
  output_config?: unknown
  thinking?: unknown
  context_management?: unknown
  temperature?: unknown
  stop_sequences?: unknown
  metadata?: unknown
  cache_control?: unknown
}
export const usageKeys = ['input_tokens','output_tokens','cache_creation_input_tokens','cache_read_input_tokens'] as const
export type Usage = Partial<Record<typeof usageKeys[number], number>>
export interface RunResult {usage?: Usage; stopReason?: string | null}
export interface RunOptions extends UpstreamOptions {
  body: MessagesRequest
  toolTimeoutMs?: number
  onTool: (call: ToolCall) => Promise<ToolReply>
  onText: (text: string) => void
  onThinking?: (block: ThinkingBlock) => void
  onActivity?: () => void
  onFinish: (result: RunResult) => void
  onError: (error: Error) => void
}
export interface RunHandle {close(): Promise<void> | void}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isInlinePdf(block: unknown): block is PdfBlock {
  return record(block) && block.type === 'document' && record(block.source) && block.source.type === 'base64' &&
    block.source.media_type === 'application/pdf' && typeof block.source.data === 'string'
}

export function isInlineImage(block: unknown): block is ImageBlock {
  return record(block) && block.type === 'image' && record(block.source) && block.source.type === 'base64' &&
    typeof block.source.media_type === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(block.source.media_type) &&
    typeof block.source.data === 'string'
}

export function supportedResultBlock(block: unknown): block is InputBlock {
  return isInlinePdf(block) || isInlineImage(block) ||
    (record(block) && block.type === 'text' && typeof block.text === 'string')
}

// Both the server-side runner and the desktop client consume Claude Code's
// native stream. Consumers inspect different block fields on the same wire.
export interface ClaudeAuthStatus {
  loggedIn?: boolean
  authMethod?: string
  apiProvider?: string
  apiKeySource?: string
  tokenSource?: string
  email?: string
  subscriptionType?: string
  organization?: string
  orgName?: string
  orgId?: string
  configDirectory?: string
}

interface NativeMessage<Block> {
  id?: string
  role?: string
  model?: string
  content?: Block[]
  stop_reason?: string | null
  usage?: Usage
}
export interface ClaudeStreamFrame<Block = OutputBlock | ToolUse | ToolResult> {
  type: string
  subtype?: string
  parent_tool_use_id?: string | null
  message?: NativeMessage<Block>
  event?: {
    type: string
    message?: NativeMessage<Block>
    usage?: Usage
    delta?: {type?: string; text?: string; stop_reason?: string | null}
  }
  response?: {request_id: string; subtype: string; error?: string; response?: unknown}
  errors?: unknown[]
  is_error?: boolean
  result?: string
  stop_reason?: string | null
  usage?: Usage
}

export interface McpRequest<Metadata = unknown> {
  jsonrpc: string
  id?: number | string | null
  method: string
  params?: {protocolVersion?: string; name?: string; arguments?: unknown; _meta?: Metadata}
}
