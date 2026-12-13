import { agentsById } from './agent-catalog.mts'

// Unified account authentication expiration detection across Codex, Claude Code, and Antigravity CLI.

const AUTH_EXPIRED_PATTERNS = [
  /(?:登录|授权|凭据|访问令牌|令牌)(?:已)?(?:失效|过期)/,
  /刷新订阅凭据/,
  /此账号需要重新授权/,
  /请先授权隔离的/,
  /无法核验.*独立配置，请重新授权/,
  /无法确认\s*Codex\s*订阅身份，请用\s*ChatGPT\s*重新授权/,
  /authentication required|not signed in|not authenticated|token expired|invalid_grant/i,
]

export function markAuthExpired<T>(error: T) {
  if (error && typeof error === 'object') {
    Object.assign(error, { authExpired: true })
  }
  return error
}

export function authExpiredError(message: string, code = 'AUTH_EXPIRED') {
  return Object.assign(new Error(message), { code, authExpired: true })
}

export function isAuthExpiredError(value: unknown) {
  const error = value as { authExpired?: boolean; code?: string; message?: string } | string | null
  if (!error) return false
  if (typeof error === 'object') {
    if (error.authExpired === true || error.code === 'AGY_AUTH_REQUIRED' || error.code === 'AUTH_EXPIRED') {
      return true
    }
  }
  const message = typeof error === 'string' ? error : error?.message || ''
  return AUTH_EXPIRED_PATTERNS.some(pattern => pattern.test(message))
}

export function isSystemAccount(account?: {managed?: boolean; identity?: string | null; provider?: string} | null) {
  return Boolean(account && !account.managed && account.identity === 'native:' + account.provider)
}

export function isClaudeGateway(account?: {provider?: string; identity?: string | null} | null) {
  return account?.provider === 'claude' && account.identity?.startsWith('gateway:')
}

export function nativeLoginMessage(provider: string) {
  const commands: Record<string, string> = { claude: 'claude auth login', codex: 'codex login', antigravity: 'agy' }
  const command = commands[provider] || agentsById[provider]?.command || provider
  return '请在本机终端运行 ' + command + '，完成原生 CLI 登录后重试。'
}

export function shouldOfferAccountReauth(
  task?: { status: string; authExpired?: boolean; error?: string } | null,
  account?: { provider: string; identity: string; status: string; loginState?: string; managed?: boolean } | null,
) {
  if (!task || task.status !== 'failed' || !account || isSystemAccount(account) || isClaudeGateway(account)) return false
  if (account.status === 'login' || account.loginState === 'signed-out') return true
  if (task.authExpired === true) return true
  return isAuthExpiredError(task.error)
}
