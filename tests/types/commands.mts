import type { Invoke, CommandArgs, CommandResult } from '../../shared/ipc.mts'
import { applyReplyUpdates } from '../../shared/workspace-updates.mts'

type WindowRequests = import('../../shared/ipc.mts').WindowRequests
declare const transport: WindowRequests
declare const file: File
await transport['workspace:dropAttachments']('draft', ['/file'])
// @ts-expect-error Preload resolves browser files to paths before sending them to the main process.
transport['workspace:dropAttachments']('draft', [file])
// @ts-expect-error Raw filesystem paths cannot cross the renderer-facing drop interface.
window.boteam.dropAttachments('draft', ['/file'])
// @ts-expect-error Only registered request channels exist on this interface.
transport['workspace:unknown']('snapshot')

declare const invoke: Invoke
await invoke('findMessages',{scope:'messages',query:'term',includeArchived:true,projectId:'p',botId:'b',since:1})
// @ts-expect-error The explicit archive option must be a boolean.
await invoke('findMessages',{scope:'messages',query:'term',includeArchived:'yes'})
await invoke('schedule:save',{botId:'a',name:'n',prompt:'p',rule:{frequency:'daily',time:'09:00'},groupId:'g',condition:'new_commits'})
// @ts-expect-error Schedules cannot run arbitrary preflight commands.
await invoke('schedule:save',{botId:'a',name:'n',prompt:'p',rule:{frequency:'daily',time:'09:00'},condition:'command'})
await invoke('controlQueue',{chatId:'chat',taskId:'task',key:'key',action:'edit',text:'updated'})
// @ts-expect-error Editing a queued turn requires new text.
await invoke('controlQueue',{chatId:'chat',taskId:'task',key:'key',action:'edit'})
await invoke('steerTurn',{chatId:'chat',taskId:'task',key:'live',text:'update'})
// @ts-expect-error Steering must name a live attempt.
await invoke('steerTurn',{chatId:'chat',taskId:'task',text:'update'})
await invoke('chooseDispatchFiles',{taskId:'t',requestId:'r',attachmentIds:['a']})
// @ts-expect-error A recipient cannot be changed in the approval.
await invoke('chooseDispatchFiles',{taskId:'t',requestId:'r',attachmentIds:['a'],recipientId:'other'})
// @ts-expect-error File authorization is bound to one pending request.
await invoke('chooseDispatchFiles',{taskId:'t',attachmentIds:['a']})
await invoke('setTaskAwake',{enabled:true})
// @ts-expect-error The desktop requires an explicit boolean.
await invoke('setTaskAwake',{enabled:'yes'})
// @ts-expect-error The renderer cannot request a display sleep blocker.
await invoke('setTaskAwake',{enabled:true,type:'prevent-display-sleep'})
await invoke('setNotificationSetting',{type:'question',enabled:true})
// @ts-expect-error Notification preferences are boolean.
await invoke('setNotificationSetting',{type:'question',enabled:'yes'})
const outcomes = await invoke('readPanel',{kind:'outcomes',status:'failed'})
outcomes.rows.map(row=>row.chatId)
// @ts-expect-error Pending requests must come from the synchronized activity snapshot.
await invoke('readPanel',{kind:'outcomes',status:'approval'})
const chatPreview = await invoke('readPanel', {kind:'chatPreview',chatId:'chat'})
chatPreview.text.trim()
// @ts-expect-error A sidebar excerpt must be scoped to a chat, even for a Bot.
await invoke('readPanel', {kind:'chatPreview',botId:'bot'})
invoke('send',{chatId:'group',text:'Status?',recipients:[],expectedGroupRecipients:['lead']})
// @ts-expect-error A group routing preview contains member IDs.
invoke('send',{chatId:'group',text:'Status?',expectedGroupRecipients:true})
const delivery={kind:'worker',parentTaskId:'parent',jobId:'job'} as const
const changes = await invoke('panelChanges',{chatId:'c',botId:'b',delivery})
if(changes.comparison?.files) await invoke('panelDiff',{chatId:'c',botId:'b',delivery,path:'one.txt',range:'committed',revision:changes.comparison.revision})
// @ts-expect-error A receipt must identify both the Worker and its parent.
await invoke('panelChanges',{delivery:{kind:'worker',jobId:'unbound'}})
// @ts-expect-error Only the host may choose a Git range.
await invoke('panelChanges',{base:'HEAD~1',head:'HEAD'})
// @ts-expect-error A committed diff must be bound to the comparison on display.
await invoke('panelDiff',{path:'one.txt',range:'committed'})
const navigation=await invoke('pluginNavigation',{})
if(navigation[0])await invoke('pluginPin',{...navigation[0].launch,pinned:true})
// @ts-expect-error Only the installed manifest may choose the icon.
await invoke('pluginPin',{id:'clock',revision:1,pinned:true,icon:'file-text'})
// @ts-expect-error A stale client cannot pin a different version by ID alone.
await invoke('pluginPin',{id:'clock',pinned:true})
const catalog = await invoke('pluginList', {})
const firstPlugin = catalog.entries[0]
if (firstPlugin) await invoke('pluginPick', {builtin:firstPlugin.id})
await invoke('pluginContributions', {botId:'a',chatId:'home'})
// @ts-expect-error Native file paths must come from the main process dialog.
await invoke('pluginPick',{path:'/tmp/untrusted'})
// @ts-expect-error A plugin cannot supply an executable action.
await invoke('pluginAction',{ref:'choice',language:'en',command:'shell'})
// @ts-expect-error Mutations require a concurrency check and a receipt ID.
await invoke('pluginDisable',{id:'a'})
// @ts-expect-error A caller cannot grant filesystem access.
await invoke('pluginReview',{id:'a',revision:0,digest:'b',operationId:'1',capabilities:['filesystem']})
const initial = await invoke('snapshot')
await invoke('channelSave', {id:'telegram', fields:{token:'fixture'}})
// @ts-expect-error Private token fields cannot appear in the public workspace snapshot.
initial.channels[0]!.fields.token
// @ts-expect-error Version metadata belongs to the request, outside the credentials.
invoke('channelSave', {id:'slack', fields:{slackRevision:'r1'}})
// @ts-expect-error Managed Slack state is a flag, never a string credential.
const bogusManaged: string | undefined = initial.channels[0]!.fields.managed
void bogusManaged
const update = await invoke('snapshot', { since: initial.revision })
if (update.replies) applyReplyUpdates(initial, update)
const input: CommandArgs<'cancel'> = { taskId: '123' }
const result: CommandResult<'cancel'> = await invoke('cancel', input)
void result
// @ts-expect-error The app cannot dispatch a misspelled command.
invoke('snapshott')
// @ts-expect-error Only monotonically increasing numeric versions are supported.
invoke('snapshot', { since: '2' })
// @ts-expect-error A cancellation needs a task.
invoke('cancel')
// @ts-expect-error Passing the wrong identifier must fail before IPC.
invoke('cancel', { chatId: 'one' })
// @ts-expect-error A full snapshot is not an incremental update.
applyReplyUpdates(initial, update)

const share: 'menu' | 'saved' | 'cancelled' = await invoke('shareChat', { chatId: 'one' })
void share
// @ts-expect-error Chat copying supports a closed set of formats.
invoke('copyChat', { chatId: 'one', format: 'html' })
// @ts-expect-error Only retained chat terminals can be stopped.
invoke('agentInstallationTerminal', { operation: 'panelTerminalStop', provider: 'claude', id: '1' })
// @ts-expect-error Input must be present on an input operation.
invoke('agentInstallationTerminal', { operation: 'panelTerminalInput', provider: 'claude', id: '1' })

declare const workspace: import('../../desktop/workspace.mts').Workspace
const internal = await workspace.handle('snapshot')
// @ts-expect-error Only a window feed can supply a client revision.
internal.revision
// @ts-expect-error Sharing to the desktop needs a window.
workspace.handle('shareChat', {chatId: 'one'})
// @ts-expect-error The window host owns backup dialogs.
workspace.handle('data:export')
// @ts-expect-error The command id cannot infer its payload from a different operation.
workspace.handle('answerQuestions', {taskId:'id', allow:true})

const service = await invoke('botServices', {action:'status', id:'bot'})
const servicePending: string | null = service.pending
const directService = await workspace.handle('botServices', {action:'status', id:'bot'})
const pending: string | null = directService.pending
const directHook = await workspace.handle('botServices', {id:'bot', action:'webhooks', operation:'url', hookId:'hook'}, {})
const port: number = directHook.port
void [pending, port]
// @ts-expect-error The status reply is not a URL.
directService.port
// @ts-expect-error The URL reply is not a service status.
directHook.pending
const webhook = await invoke('botServices', {id:'bot', action:'webhooks', operation:'url', hookId:'hook'})
const hookPort: number = webhook.port
const install = await invoke('manageAgentInstallation', {provider:'codex', action:'install'})
const cwd: string = install.cwd
const updateJob = await invoke('manageAgentInstallation', {provider:'claude', action:'update'})
const updating: 'running' | 'success' | 'failed' = updateJob.status
const terminal = await invoke('agentInstallationTerminal', {provider:'codex', operation:'panelTerminalRead', id:'one'})
const text: string = terminal.output
void [servicePending, hookPort, cwd, updating, text]
// @ts-expect-error Hook lookup needs a hook identifier.
invoke('botServices', {id:'bot', action:'webhooks', operation:'url'})
// @ts-expect-error Changing a Slack member needs the desired state.
invoke('botServices', {id:'bot', action:'slackManaged', operation:'setMember', teamId:'t', userId:'u'})

const agentChat = await workspace.handle('createChat', {kind: 'agent', provider: 'codex'})
await invoke('createAgentChat', {provider: 'claude'})
await invoke('send', {chatId: agentChat, text: 'Hello'})
await invoke('createChat', {kind: 'direct', members: ['bot']})
await invoke('createChat', {kind: 'group', members: ['one', 'two']})
// @ts-expect-error A local agent session needs a provider.
invoke('createChat', {kind: 'agent', members: []})
// @ts-expect-error Local agents do not take Bot members.
invoke('createChat', {kind: 'agent', provider: 'codex', members: ['bot']})
// @ts-expect-error A direct chat must specify a member.
invoke('createChat', {kind: 'direct'})
await invoke('setAgentSettings', {permission:'ask', defaultAgent:null})
await invoke('setAgentSettings', {provider:'claude', permission:null, enabled:true})
// @ts-expect-error Enablement is always scoped to a provider.
invoke('setAgentSettings', {enabled:false})
// @ts-expect-error The default agent belongs to the workspace.
invoke('setAgentSettings', {provider:'claude', defaultAgent:'claude'})
// @ts-expect-error Only individual agents can inherit a permission.
invoke('setAgentSettings', {permission:null})
// @ts-expect-error Accept-edits is provider-specific and unavailable as a global permission.
invoke('setAgentSettings', {permission:'accept-edits'})
await invoke('detect')
await invoke('checkAgentVersions')
await invoke('login', {provider: 'codex'})
await invoke('login', {accountId: 'one'})
// @ts-expect-error Login needs a known account, a candidate or a provider.
invoke('login', {requestId: 'request'})
await invoke('continueUsageLimit', {taskId:'task'})
const projectId = await invoke('createProject', {folders:['/project']})
await invoke('updateProject', {projectId, name:'Renamed'})
await invoke('archiveProjectChats', {projectId})
// @ts-expect-error Project edits need at least one change.
invoke('updateProject', {projectId})
// @ts-expect-error A stale edit check compares both the project name and folders.
invoke('updateProject', {projectId, name:'next', expected:{name:'previous'}})

declare const LocalWorkspace: typeof import('../../desktop/workspace.mts').Workspace
const headless = new LocalWorkspace({root: '/fixture', adapters: {}})
await headless.handle('snapshot')
// @ts-expect-error Workspace data always needs an explicit root.
new LocalWorkspace({adapters: {}})
// @ts-expect-error The application host must still implement native operations.
const incompleteHost: import('../../desktop/workspace-types.mts').WorkspaceOptions = {root: '/fixture', adapters: {}}
void incompleteHost

declare const optionalOrRequired: 'snapshot' | 'cancel'
declare const accountOrProject: 'removeAccount' | 'archiveProjectChats'
// @ts-expect-error A possible cancel cannot be sent without a task id.
invoke(optionalOrRequired)
// @ts-expect-error An id alone only fits one of these commands.
invoke(accountOrProject, {id:'account'})
// @ts-expect-error Workspace calls must follow the same narrowing rules.
workspace.handle(optionalOrRequired)
// @ts-expect-error Workspace cleanup needs the correct identifier.
workspace.handle(accountOrProject, {id:'account'})
// @ts-expect-error The desktop no longer accepts quoted group messages from the UI.
invoke('send', {chatId:agentChat, text:'hi', replyToMessageId:'msg'})
// @ts-expect-error Plan mode belongs to composer settings, not native extension selection.
invoke('send', {chatId:agentChat, nativeActions:{bot:{planMode:true}}})
// @ts-expect-error Labels alone cannot activate an extension.
invoke('send', {chatId:agentChat, nativeActions:{bot:{labels:['Tool']}}})
// @ts-expect-error Schedule enablement is managed separately via schedule:toggle.
invoke('schedule:save', {name:'task', botId:'bot',prompt:'check',rule:{frequency:'hourly',minute:5},enabled:false})

// @ts-expect-error Only persisted records can have a damaged schedule.
invoke('schedule:save', {name:'task', botId:'bot', prompt:'check', rule:null})
const plan = initial.schedules[0]!
// @ts-expect-error Editing a damaged rule needs a new plan.
invoke('schedule:save', plan)
if (plan.rule) invoke('schedule:save', {...plan, rule:plan.rule})
const sharedPlan = initial.bots[0]!.sharedAutomation?.schedules?.[0]
if (sharedPlan) {
  sharedPlan.rrule.toUpperCase()
  // @ts-expect-error Event properties are available on event suggestions only.
  sharedPlan.source
}

const itemReply = await invoke('botSetItem',{id:'bot',itemId:'x',status:'done'})
const batchReply = await invoke('botSetItem',{id:'bot',items:[{itemId:'x',version:1}],snoozedUntil:null})
const directReply = await workspace.handle('botSetItem',{id:'bot',itemId:'x',status:'working'})
const directBatch = await workspace.handle('botSetItem',{id:'bot',items:[{itemId:'x',version:1}],status:'done'}, {})
const singleIds: string[] = [itemReply.id,directReply.id]
const changedItems: string[] = [...batchReply,...directBatch].map(entry=>entry.id)
void [singleIds,changedItems]
// @ts-expect-error Sending a batch and a single target together is ambiguous.
invoke('botSetItem',{id:'bot',itemId:'x',items:[{itemId:'x',version:1}],status:'done'})
// @ts-expect-error A state change needs a target.
invoke('botSetItem',{id:'bot',status:'done'})
// @ts-expect-error Batch operations require at least one reference.
invoke('botSetItem',{id:'bot',items:[],status:'done'})
// @ts-expect-error Every batch reference needs its own revision.
invoke('botSetItem',{id:'bot',items:[{itemId:'x'}],status:'done'})
// @ts-expect-error The caller must specify a status or a reminder time.
invoke('botSetItem',{id:'bot',itemId:'x'})
// @ts-expect-error A completed batch returns an array.
batchReply.status
// @ts-expect-error A single change has no array length.
itemReply.length

const personScope = {id:'bot', accountId:'account', provider:'linear', action:'nativePeople'} as const
const people = await invoke('botServices', {...personScope, operation:'list'})
const person = await invoke('botServices', {...personScope, operation:'search', query:'name'})
const label: string = person.name
await invoke('botServices', {...personScope, operation:'remove', userId:person.id})
void [people, label]
// @ts-expect-error Removing a member needs a specific user.
invoke('botServices', {...personScope, operation:'remove'})
// @ts-expect-error A search must supply its query.
invoke('botServices', {...personScope, operation:'search'})
// @ts-expect-error Adding a member must supply their handle.
invoke('botServices', {...personScope, operation:'add'})
type Assignment = import('../../desktop/adapters/types.mts').Assignment
// @ts-expect-error A native assignment must use a shared dispatch mode.
const invalidMode: Assignment = {botId:'bot', task:'Review', mode:'typo'}
void invalidMode
type Slash = import('../../desktop/adapters/types.mts').SlashCommand
const extension: Slash = {name:'skill', description:'Run a skill', action:'extension', extensionId:'one'}
void extension
// @ts-expect-error A selectable extension needs a native extension id.
const missingExtension: Slash = {name:'skill', description:'Run', action:'extension'}
void missingExtension
declare const serviceOrEvents: 'botServices' | 'botComposioEvents'
// @ts-expect-error An event command may not be a people request.
invoke(serviceOrEvents, {...personScope, operation:'list'})
// @ts-expect-error The workspace enforces the same operation boundaries.
workspace.handle(serviceOrEvents, {...personScope, operation:'list'})

const selectedPlugin={id:'id',version:'1.0.0',name:'search',ref:'ref'}
invoke('send',{chatId:'chat',text:'query',pluginSelections:[selectedPlugin]})
// @ts-expect-error Only host-issued versioned selections are accepted, never server parameters.
invoke('send',{chatId:'chat',pluginSelections:[{url:'https://example.test'}]})
// @ts-expect-error A first message cannot activate a plugin tool.
invoke('sendDraft',{draft:{id:'a',kind:'direct',members:['bot']},pluginSelections:[selectedPlugin]})
const searchScope={id:'install',revision:2,scope:{botId:'bot',chatId:'chat'}}
invoke('pluginServiceAccess',{...searchScope,operation:'connect',url:'https://example.test',expected:null})
// @ts-expect-error The caller cannot set custom HTTP headers.
invoke('pluginServiceAccess',{...searchScope,operation:'connect',url:'https://example.test',expected:null,headers:{}})
invoke('pluginRegistry',{operation:'subscribe',key:'ed25519:…',location:null})
invoke('pluginReport',{source:'registry:digest',id:'viewer'})
// @ts-expect-error The catalog cannot supply its own trusted public key.
invoke('pluginRegistry',{operation:'subscribe',location:'https://example.test/catalog'})
// @ts-expect-error A file-system path is not a package source.
invoke('pluginPick',{registry:{source:'/tmp/desk',id:'desk'}})

const pluginFrame={key:'instance',id:'plugin',revision:1,language:'zh' as const,scale:1,dark:false,bounds:{x:70,y:90,width:800,height:600}}
invoke('pluginOpenPanel',{...pluginFrame,fileRef:'file'})
invoke('pluginNavigationHint',{key:pluginFrame.key,hint:null})
invoke('pluginNavigationHint',{key:pluginFrame.key,hint:{x:37,y:50,width:60,height:48,pixels:new Uint8Array(60*48*16)}})
// @ts-expect-error Only the trusted rail's bitmap is accepted, never plugin HTML.
invoke('pluginNavigationHint',{key:pluginFrame.key,hint:{html:'<b>label</b>'}})
// @ts-expect-error A hint must belong to a specific panel.
invoke('pluginNavigationHint',{hint:null})
invoke('pluginEditorAction',{key:pluginFrame.key,action:'saveAs'})
invoke('pluginEditorAppearance',{key:pluginFrame.key,dark:true,scale:1})
// @ts-expect-error The native picker owns the path.
invoke('pluginEditorAction',{key:pluginFrame.key,action:'open',path:'/tmp/file.docx'})
// @ts-expect-error The workbench cannot forge the contents of an isolated editor.
invoke('pluginEditorAction',{key:pluginFrame.key,action:'save',bytes:[]})
// @ts-expect-error Only a native selection can authorize reading a file.
invoke('pluginOpenPanel',{...pluginFrame,path:'/tmp/untrusted.json'})
invoke('panelOpenEditor',{path:'draft.excalidraw',chatId:'active'})
// @ts-expect-error The file list cannot grant arbitrary paths to an editor.
invoke('panelOpenEditor',{path:'/secret.docx',allowWorkspaceAbsolute:true})
const fileAction=await invoke('panelFileMenu',{path:'notes.md'})
if(fileAction && fileAction!=='preview'){
  invoke('pluginOpenPanel',{...pluginFrame,...fileAction.launch,fileRef:fileAction.fileRef})
  // @ts-expect-error The window receives an opaque file reference, never its contents.
  fileAction.data
}

await invoke('botConfigure',{id:'lead',proactiveDelegation:true,workerConcurrency:2,publicRole:'Release coordinator'})
await invoke('botSetGroupReply',{id:'room',replyMode:{kind:'mentions',autoRelay:true,proactiveDelegation:false}})
await invoke('editGroup',{id:'room',members:['lead','qa'],replyMode:{kind:'bot',botId:'lead',proactiveDelegation:true,workerConcurrency:1}})
// @ts-expect-error Concurrency must be a number, validated in the main process.
await invoke('botConfigure',{id:'lead',workerConcurrency:'2'})
// @ts-expect-error A renderer cannot configure a chain budget or authorize more hops.
await invoke('botSetGroupReply',{id:'room',replyMode:{kind:'all',autoRelay:true,maxHops:50}})
// @ts-expect-error The public description is text, never a directory of private files.
await invoke('botConfigure',{id:'lead',publicRole:['SOUL.md','MEMORY.md']})
// @ts-expect-error A string cannot enable proactive delegation.
await invoke('botConfigure',{id:'lead',proactiveDelegation:'true'})
