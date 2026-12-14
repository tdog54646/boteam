import type { NamedEntity } from './common.mts'

export type SlackPostingIdentity = 'computer' | 'person'
export type ManagedSlackAction = { id: string } & (
  | { operation: 'status' | 'disconnect' | 'socketAppPage' | 'tokenPage' }
  | { operation: 'configure', origin: string, token: string }
  | { operation: 'mirror', chatId: string, enabled: boolean }
  | { operation: 'openThread', chatId: string }
  | { operation: 'grant', refreshToken: string }
  | { operation: 'redeem', code: string, open?: boolean }
  | { operation: 'members', teamId: string, cursor?: string }
  | { operation: 'setMember', teamId: string, userId: string, enabled: boolean }
  | { operation: 'handoff' | 'cancelHandoff' | 'forget' | 'remove' | 'openApp', teamId: string }
  | { operation: 'install', teamId: string, open?: boolean, confirmRecreate?: boolean }
  | { operation: 'postAs', teamId: string, open?: boolean, cancel?: boolean, postAs?: SlackPostingIdentity, setupState?: string }
)

export interface ManagedSlackTeam {
  teamId: string
  state: 'installed' | 'created' | 'uncertain' | 'grant_expired' | 'not_created'
  appId?: string
  botUserId?: string
  installerUserId?: string
  postAs?: SlackPostingIdentity
  postAsPending?: SlackPostingIdentity
  teamName: string
  installerName: string
  posterName: string
  computerName: string
  oauthFailure: string
  people?: NamedEntity[]
}

export interface ManagedSlackStatus {
  configured: boolean
  origin?: string
  teams: ManagedSlackTeam[]
  grants: { teamId: string, teamName: string }[]
}

export interface SlackInstallLink {
  authorizeUrl: string
  expiresAt: number
  setupState: string | null
}

export interface ManagedSlackReplies {
  status: ManagedSlackStatus
  configure: ManagedSlackStatus
  disconnect: ManagedSlackStatus
  setMember: ManagedSlackStatus
  cancelHandoff: ManagedSlackStatus
  forget: ManagedSlackStatus
  remove: ManagedSlackStatus
  socketAppPage: void
  tokenPage: void
  mirror: void
  openThread: void
  openApp: void
  grant: { teamId: string }
  redeem: { teamId: string, authorizeUrl: string, expiresAt: number }
  members: { people: NamedEntity[], next: string }
  handoff: { code: string, expiresAt: number }
  install: SlackInstallLink
  postAs: SlackInstallLink | ManagedSlackStatus
}
