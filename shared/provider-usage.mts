// Usage-only connections never become agent logins or account-switch targets.
export const usageDirectory = [
  {id:'grok', name:'Grok (xAI)', icon:'grok', auth:['cli']},
  {id:'opencode-go', name:'OpenCode Go', icon:'opencode', auth:['key','cookie','environment']},
  {id:'minimax', name:'MiniMax', icon:'minimax', auth:['key','cookie','environment']},
  {id:'cursor', name:'Cursor', icon:'cursor', auth:['cookie']},
  {id:'copilot', name:'GitHub Copilot', icon:'copilot', auth:['cli']},
  {id:'mistral-vibe', name:'Mistral Vibe', icon:'mistral-vibe', auth:['key','environment']},
  {id:'zcode', name:'ZCode', icon:'zcode', auth:['key','environment']},
  {id:'deepseek', name:'DeepSeek API', icon:'deepseek', auth:['key','environment']},
  {id:'kimi', name:'Kimi Code', icon:'kimi', auth:['key','environment']},
  {id:'muse', name:'Muse Code', icon:'muse', auth:['cli']},
  {id:'gemini', name:'Gemini CLI', icon:'gemini', auth:['local']},
] as const

export type UsageService = typeof usageDirectory[number]
export type UsageProvider = UsageService['id']
export type UsageAuth = UsageService['auth'][number]
// The renderer can only select an existing source. It cannot name an
// arbitrary environment variable or choose the HTTP destination.
export const usageEnvironment: Partial<Record<UsageProvider,string>> = {
  'opencode-go':'OPENCODE_API_KEY',minimax:'MINIMAX_API_KEY','mistral-vibe':'MISTRAL_API_KEY',
  zcode:'ZAI_API_KEY',deepseek:'DEEPSEEK_API_KEY',kimi:'KIMI_API_KEY',
}

export type UsageRegion = 'global' | 'cn'

export interface UsageMeter {
  minutes: number
  used: number
  resetsAt?: number
  label?: string
}

export interface UsageValues {
  windows: UsageMeter[]
  balances?: string[]
  plan?: string
}
export interface UsageInfo extends UsageValues {
  provider: UsageProvider
  status: 'unconfigured' | 'ready' | 'expired' | 'unavailable' | 'error' | 'missing'
  auth?: UsageAuth
  region?: UsageRegion
  workspace?: string
  updatedAt?: number
  cached?: boolean
  login?: string
}

export type UsageInput =
 | {action:'save';provider:UsageProvider;auth:Exclude<UsageAuth,'cli'>;secret?:string;region?:UsageRegion;workspace?:string}
 | {action:'clear'|'refresh';provider:UsageProvider}
