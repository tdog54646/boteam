export type NativeProvider = 'github' | 'linear'

export type NativeEventOperation =
  | 'eventStatus' | 'eventSettingsPage' | 'configureEvents' | 'enableEvents'
  | 'disableEvents' | 'syncEventLabel' | 'toggleEventReplies'

export interface NativeAction {
  id: string
  provider: NativeProvider
  operation: 'status' | 'connect' | 'cancel' | 'reopen' | 'disconnect' | 'register'
    | 'login' | 'install' | 'manageInstall' | 'check' | NativeEventOperation
  accountId?: string
  installationId?: string
  organization?: string
  secret?: string
  labelId?: string
  enabled?: boolean
}

export type NativePeopleOperation =
  | {operation: 'list'; query?: never; userId?: never}
  | {operation: 'remove'; userId: string; query?: never}
  | {operation: 'search'; query: string; userId?: never}
  | {operation: 'add'; query: string; userId?: string}

export type NativePeopleAction = NativePeopleOperation & {
  id: string
  provider: NativeProvider
  accountId: string
  installationId?: string
}

export type NativeAccount = {
  id: string
  label: string
  state: 'connected' | 'expired' | 'install'
  installations: { id: string, login: string, org: boolean, all: boolean }[]
}

export interface NativeView {
  eventsAvailable: boolean
  accounts: NativeAccount[]
  registered: boolean
  pending: NativeAction['operation'] | null
  canReopen: boolean
  failed: boolean
}

export type NativeEventView = {
  replyEnabled: boolean
  enabled: boolean
  configured: boolean
  labelId: string | undefined
  handle: string | null | undefined
  slug: string | undefined
  mention: string
  url?: string
  port?: number
}
