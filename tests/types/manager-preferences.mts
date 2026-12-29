import type { Invoke } from '../../shared/ipc.mts'

declare const invoke: Invoke
await invoke('botConfigure',{id:'lead',codeWork:'self',questions:'chat'})
await invoke('botConfigure',{id:'lead',codeWork:'workers',questions:'needs-you'})
// @ts-expect-error Code preferences cannot select an execution provider.
await invoke('botConfigure',{id:'lead',codeWork:'codex'})
// @ts-expect-error External destinations are not question preferences.
await invoke('botConfigure',{id:'lead',questions:'external'})

await invoke('botSetGroupReply',{id:'group',replyMode:{kind:'mentions',allMentions:true}})
// @ts-expect-error The entire group must never become a recipient through a truthy string.
await invoke('botSetGroupReply',{id:'group',replyMode:{kind:'mentions',allMentions:'false'}})
