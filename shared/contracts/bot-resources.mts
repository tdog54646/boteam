export type OwnServer =
  | {name: string; url: string; command?: never; args?: never}
  | {name: string; command: string; args: string[]; url?: never}
export interface OwnToolEdit { revision: string, previous?: string, tool?: OwnServer, activate?: boolean }
export type OwnTools = { revision: string, servers: OwnServer[], active: boolean }

export interface BotSkill {
  name: string
  description: string
  path: string
  folder: string
  own: boolean
  loadedBy: string[]
}
