import type { BotGroupMode } from './contracts/bot-profile.mts'
import { resolveMentions, unknownLeadingMention } from './member-addressing.mts'
import type { NamedEntity } from './renderer-models.mts'

// Project group drafts must preview the same audience as their first saved turn.
export const defaultGroupMode = {kind:'mentions',proactiveDelegation:true,autoRelay:true} as const satisfies BotGroupMode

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
  // Preserve the leading recipients by default. Groups may explicitly
  // invite all direct mentions at once, including later ones in the brief.
  // Explicit picker recipients remain independent of textual references.
  const leading: string[] = []
  const prefix = prose.trimStart().toLowerCase()
  const courtesy = ['请','please '].find(word=>prefix.startsWith(word) && ['@','＠'].includes(prefix.slice(word.length).trimStart().charAt(0)))
  const start = courtesy ? prose.length-prose.trimStart().length+courtesy.length : 0
  let end = start
  for (const token of tokens) {
    const between = prose.slice(end,token.start).trim().toLowerCase()
    if (leading.length ? !['',',','，','、','和','与','及','以及','and','&',', and'].includes(between) : between) break
    leading.push(...token.ids)
    end = token.end
  }
  const first = leading.length && !mode?.allMentions ? [...new Set([...selected,...leading])].filter(allowed) : addressed
  const recipients = owner ? [owner] : addressed.length || leading.length ? first : defaults.map(member=>member.id).filter(allowed)
  return {tokens,addressed,recipients,unknown:!!mode && unknownLeadingMention(prose,tokens,start)}
}
