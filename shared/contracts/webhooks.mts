export type WebhookAction = { id: string } & (
  | { operation: 'list' }
  | { operation: 'url' | 'rotate' | 'remove' | 'sample', hookId: string }
  | { operation: 'toggle', hookId: string, enabled: boolean }
  | { operation: 'secret', hookId: string, adapter: string, generate?: boolean, secret?: string, expectedGeneration?: number }
)

export type WebhookFilters = {
  where?: {
    path: string
    op: '=' | '!=' | 'in' | 'contains' | 'exists' | '!exists'
    values?: string[]
  }[]
  pick?: string[]
  subjectFrom?: string
  subject?: string
  textContains?: string
}

export type Webhook = {
  id: string
  name: string
  prompt: string
  textContains: string
  adapter: string | null
  generation: number
  port: number | undefined
  filters: WebhookFilters
  enabled: boolean
  recent: {
    matched: boolean
    at: number
    sample: number
    taskId: string | null
    foldedInto: string | null
    status: string | null
    chatId: string | null
  }[]
}

export interface WebhookReplies {
  list: Webhook[]
  rotate: Webhook[]
  remove: Webhook[]
  sample: Webhook[]
  toggle: Webhook[]
  url: { url: string, port: number }
  secret: { secret: string, saved?: never } | { saved: true, secret?: never }
}
