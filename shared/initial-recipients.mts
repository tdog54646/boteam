import type { BotGroupMode } from './contracts/bot-profile.mts'
import { resolveMentions, unknownLeadingMention } from './member-addressing.mts'
import type { NamedEntity } from './renderer-models.mts'

type AccountBinding = {provider:string;gatewayUrl?:string;loginState?:string}
export function localManagerProvider(account: AccountBinding | undefined) {
  return !!account && !account.gatewayUrl && account.loginState!=='gateway' &&
    ['codex','claude','antigravity'].includes(account.provider)
}

// Only the first public delivery is predictable before the model sees the request.
export function managerInitialRoute(prose: string, {owner, mode, directory, roster, excluded, selected, bindings, picked}: {
  owner?: string | null
  mode?: BotGroupMode | null
  directory: NamedEntity[]
  roster: NamedEntity[]
  excluded: string[]
  selected: string[]
  bindings: string[]
  picked?: (NamedEntity & {start:number})[]
}) {
  const tokens = resolveMentions(prose,directory,bindings,{
    allowEveryone:!!mode,allowGlued:true,foldCase:true,everyoneMembers:roster,picked,
  })
  const allowed = (id:string) => !excluded.includes(id)
  const addressed = [...new Set([...selected,...tokens.flatMap(t=>t.ids)])].filter(allowed)
  const defaults = roster.filter(member=>mode?.kind==='all' || mode?.kind==='bot' && mode.botId===member.id)
  const recipients = owner ? [owner] : addressed.length ? addressed : defaults.map(member=>member.id).filter(allowed)
  return {tokens,addressed,recipients,unknown:!!mode && unknownLeadingMention(prose,tokens)}
}
