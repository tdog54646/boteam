export interface EventRule {
  id: string
  name: string
  prompt: string
  trigger: string
  textContains: string
  source: string | null
  event: string | null
  enabled: number
}

export type SubscriptionAction =
  | { id: string, action: 'inspect' }
  | { id: string, action: 'register' | 'unregister', expected: string }

export interface TriggerAction { id: string, action: 'activateTrigger', ruleId: string, config: string }

export interface SaveRuleAction {
  id: string
  action: 'saveRule'
  name: string
  prompt: string
  trigger?: string
  allTriggers?: boolean
  textContains?: string
  ruleId?: string
  draftId?: string
  source?: string
  event?: string
  enabled?: boolean
}

export type ComposioAction =
  | { id: string, action: 'state' | 'stop' }
  | { id: string, action: 'prepare', origin: string, port: number }
  | { id: string, action: 'sign', secret: string }
  | { id: string, action: 'removeRule', ruleId: string }
  | SubscriptionAction | TriggerAction | SaveRuleAction

export type ComposioState = {
  hasProject: boolean
  userId: string
  rules: EventRule[]
  listenError: string
  receiver: { url: string, port: number, origin: string, active: boolean, signed: boolean } | null
}

export type SubscriptionView = { place: string, version: string, display: string }

export type AppCatalog = {
  apps: {
    slug: string
    name: string
    description: string | undefined
    signIn: 'none' | 'composio' | 'key' | 'own'
    noAuth: boolean
  }[]
  cursor: string | null
}
export type ComposioAccount = { id: string, app: string, status: string, label: string }
