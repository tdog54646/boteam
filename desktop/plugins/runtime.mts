import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { EditorAction, PluginNavigation, PluginNavigationHint, PluginFileOpen, PluginCapability, PluginEvent, PluginLaunch, PluginPanelRequest, PluginBounds } from '../../shared/contracts/plugins.mts'
import type { WindowContext } from '../workspace-types.mts'
import type { Page } from './actions.mts'
import { pluginSubject, readGrants, scopeSchema } from './policy.mts'
import { idSchema, revision, type PluginStore } from './store.mts'
import { digest,localize } from './manifest.mts'
import { editorDocument, editorSuffix, maxDocument, type EditorDocument } from './editor-files.mts'
import { pluginExtensions } from '../../shared/plugin-file-types.mts'
import { fileType,maxFile,readPanelCopy } from './panel-files.mts'
import { pluginRevision } from './schema.mts'

export const launchFields={id:idSchema,revision,scope:scopeSchema.optional()}
const unavailable=()=>new Error('插件未启用、已更改或授权已失效，请重新打开。')
const stored=z.strictObject({revision:z.number().int().positive(),value:z.string().max(65536)})

export function authorizeLaunch(store:PluginStore, launch:PluginLaunch) {
  const row=store.row(launch.id,launch.revision)
  if (store.ctx.safeMode || !row.enabled || row.quarantined || store.blocked.has(row.id) ||
      store.registries.blocked(row.source,row.pluginId,row.digest)) throw unavailable()
  const {manifest}=store.version(row)
  const spec=manifest.runtime
  if (!spec || !!launch.scope!==(spec.scope==='private')) throw unavailable()
  const {scope}=launch
  let partition=''
  if (scope) {
    const subject=pluginSubject(store.ctx,scope)
    const grant=readGrants(store.ctx,row.id,row.digest,scope)[0]
    if (subject.kind!=='private' || !grant || !manifest.capabilities.every(cap=>grant.capabilities.includes(cap.id)))
      throw unavailable()
    partition=digest(JSON.stringify([scope.botId,scope.chatId,subject.binding]))
  }
  if (spec.worker && !store.db.get('SELECT 1 FROM plugin_code_approvals WHERE installId=? AND digest=?',row.id,row.digest))
    throw unavailable()
  return {launch,row,manifest,spec,partition}
}

export type Authority=ReturnType<typeof authorizeLaunch>
type FileCopy=ReturnType<typeof readPanelCopy>
type FileTicket={fileRef:string; copy?:FileCopy; editorFile?:EditorDocument; expires:number; access:PanelSession; chat?:string|null}
export type PanelSession=Authority & {page:Page; document?:number; lifetime:AbortSignal; initial?:FileCopy; editorFile?:EditorDocument}
export type PluginPanelHost={
  open(page:WindowContext, request:PluginPanelRequest, access:PanelSession):Promise<void>
  editorAction?:(page:WindowContext,key:string,action:EditorAction)=>Promise<boolean>
  appearance?:(page:WindowContext,key:string,dark:boolean,scale:number)=>void
  prepareQuit?:()=>Promise<boolean>
  layout(page:WindowContext,key:string,bounds:PluginBounds):void
  navigationHint?(page:WindowContext,key:string,hint:PluginNavigationHint | null):boolean
  close(page:Page,key?:string):void
}
export class PluginRuntime {
  readonly store:PluginStore
  panels?:PluginPanelHost
  observe?:(access:Authority,kind:PluginEvent,status?:'completed'|'failed')=>void
  shutdown?:()=>Promise<void>
  workerTool?:(access:Authority,query:string,signal:AbortSignal,verify:()=>void)=>Promise<unknown>
  remote?:{
    binding(access:Authority):{revision:string;destination:string}|undefined
    search(access:Authority,revision:string,query:string,signal:AbortSignal):Promise<unknown>
  }
  workerCall?:(access:Authority,action:string,input:unknown,signal:AbortSignal)=>Promise<unknown>
  #views=new Map<Page,PanelSession>()
  #epoch=new AbortController()
  #files=new WeakMap<Page,FileTicket>()
  #revision=-1
  readonly onRefresh=new Set<()=>void>()
  readonly onClear=new Set<()=>void>()
  constructor(store:PluginStore) {this.store=store}

  authorize(page:Page,input:unknown):PanelSession {
    const launch=z.strictObject(launchFields).parse(input)
    if (launch.scope && page.viewedChatId!==launch.scope.chatId) throw unavailable()
    return {...authorizeLaunch(this.store,launch),page,document:page.documentRevision,lifetime:this.#epoch.signal}
  }

  check(access:PanelSession,cap:PluginCapability='panel.open') {
    const {launch,page,document,lifetime}=access
    if (lifetime.aborted || page.documentRevision!==document || (launch.scope && page.viewedChatId!==launch.scope.chatId) ||
        !access.manifest.capabilities.some(c=>c.id===cap)) throw unavailable()
    const current=authorizeLaunch(this.store,launch)
    if (access.row.digest!==current.row.digest || current.partition!==access.partition) throw unavailable()
  }

  navigation(input:unknown) {
    z.strictObject({}).parse(input)
    const items:PluginNavigation[]=[]
    const {store}=this
    if (!store.supported || store.ctx.safeMode || store.ctx.lifetime.aborted) return items
    const rows=store.db.all<{id:string;revision:number;pinned:number}>(`SELECT i.id,i.revision,p.installId IS NOT NULL AS pinned
      FROM plugin_installs i JOIN plugin_versions v ON v.installId=i.id AND v.digest=i.digest
      LEFT JOIN plugin_pins p ON p.installId=i.id
      WHERE i.enabled=1 AND i.quarantined=0 AND (p.installId IS NOT NULL OR
        json_extract(CASE WHEN json_valid(v.summary) THEN v.summary END,'$.navigation.icon') IS NOT NULL)
      ORDER BY p.rowid IS NULL,p.rowid,i.rowid`)
    for (const {id,revision,pinned} of rows) {
      try {
        const {spec,launch,manifest,row}=authorizeLaunch(store,{id,revision})
        if (!spec.navigation) continue
        items.push({launch,source:row.source,name:manifest.name,pinned:!!pinned,icon:spec.navigation.icon,
          ...('editor' in spec.panel && {editor:spec.panel.editor,openWith:spec.openWith})})
      } catch { /* A damaged or suspended package must never hide the other shortcuts. */ }
    }
    return items
  }
  pin(input:unknown) {
    const {id,revision:expected,pinned}=z.strictObject({id:idSchema,revision,pinned:z.boolean()}).parse(input)
    const {store}=this
    const {spec}=authorizeLaunch(store,{id,revision:expected})
    if (!spec.navigation) throw unavailable()
    store.db.transaction(()=>{
      const result=store.db.run(pinned?'INSERT OR IGNORE INTO plugin_pins(installId) VALUES(?)':'DELETE FROM plugin_pins WHERE installId=?',id)
      if (result.changes) store.publish()
    })
  }
  read(access:PanelSession) {
    this.check(access,'storage.local')
    return this.localData(access)
  }
  localData(access:Authority) {
    if (!access.spec.features.includes('storage.local')) throw unavailable()
    const row=this.store.db.get('SELECT revision,value FROM plugin_storage WHERE installId=? AND digest=? AND scope=?',
      access.row.id,access.row.digest,access.partition)
    return row ? stored.parse(row) : {revision:0,value:null}
  }
  write(access:PanelSession,previous:number,value:string) {
    this.check(access,'storage.local')
    if (!Number.isSafeInteger(previous) || previous<0 || typeof value!=='string' || !value.isWellFormed() ||
        Buffer.byteLength(value)>65536) throw new Error('插件保存内容超出限制。')
    const {db}=this.store
    return db.transaction(()=>{
      if (this.read(access).revision!==previous) throw new Error('内容已在另一个窗口修改，请重新打开面板。')
      db.run('INSERT OR REPLACE INTO plugin_storage(installId,digest,scope,revision,value) VALUES(?,?,?,?,?)',
        access.row.id,access.row.digest,access.partition,previous+1,value)
      // A selected local tool binds the exact library revision the owner reviewed.
      if (access.spec.tool?.backend==='worker') db.afterCommit(()=>this.refresh())
      return previous+1
    })
  }
  // One native selection, one opaque ticket. The workbench never nominates
  // paths. Only verified document editors can save back to the selected file.
  fileTargets(page:Page,file:{absolute:string;size:number;isDirectory:boolean},language?:string) {
    const targets:{label:string;document:boolean;preferred:boolean;open:()=>PluginFileOpen}[]=[]
    const {store}=this
    const ext=fileType(file.absolute)
    const suffixes=pluginExtensions.filter(value=>file.absolute.toLowerCase().endsWith('.'+value))
    if (!suffixes.length || file.isDirectory || file.size>maxDocument || !store.supported || store.ctx.safeMode || store.ctx.lifetime.aborted) return targets
    const rows=store.db.all<{id:string;revision:number}>(`SELECT i.id,i.revision FROM plugin_installs i
      JOIN plugin_versions v ON v.installId=i.id AND v.digest=i.digest
      JOIN json_each(CASE WHEN json_valid(v.summary) THEN v.summary END,'$.openWith') AS f
      WHERE i.enabled=1 AND i.quarantined=0 AND f.value IN (SELECT value FROM json_each(?))
      GROUP BY i.id ORDER BY max(length(f.value)) DESC,i.rowid`,JSON.stringify(suffixes))
    const chat=page.viewedChatId
    for (const {id,revision} of rows) {
      try {
        const access=this.authorize(page,{id,revision})
        const panel=access.spec.panel
        const editor='editor' in panel?panel.editor:undefined
        if (editor ? !editorSuffix(editor,file.absolute) :
          !ext || !access.spec.openWith?.includes(ext) || file.size>maxFile) continue
        const {source}=access.row
        const {name}=access.manifest
        const en=language==='en'
        const label=source==='builtin'?(en?'System default':'系统默认'):source==='local'?(en?'Local · Unverified':'本地 · 未验证'):(en?'Signed ':'已签名 ')+source.slice(9,19)
        targets.push({document:!!editor,preferred:!!editor && source==='builtin',label:label+' · '+localize(name,language).replaceAll('&','&&'),open:()=>{
          this.check(access,'file.open')
          if (chat!==page.viewedChatId) throw unavailable()
          const fileRef=randomUUID()
          const initial=editor?{editorFile:editorDocument(editor,file.absolute)}:{copy:readPanelCopy(file.absolute)}
          this.#files.set(page,{fileRef,...initial,expires:Date.now()+60000,access,chat})
          return {launch:{id,revision},name,source,fileRef,...(editor && {editor})}
        }})
      } catch { /* A bad plugin cannot disable the native file menu. */ }
    }
    return targets
  }
  initialFile(access:PanelSession) {
    this.check(access,'file.open')
    const copy=access.initial
    delete access.initial
    return copy??null
  }
  async open(page:WindowContext,p:PluginPanelRequest) {
    const access=this.authorize(page,{id:p.id,revision:p.revision,scope:p.scope})
    if (!this.panels) throw new Error('请在桌面应用中打开插件。')
    if (p.fileRef) {
      const ticket=this.#files.get(page)
      if (!ticket || ticket.fileRef!==p.fileRef || ticket.expires<=Date.now() || ticket.chat!==page.viewedChatId ||
          ticket.access.row.id!==p.id || ticket.access.row.revision!==p.revision) throw unavailable()
      this.check(ticket.access,'file.open')
      access.initial=ticket.copy
      access.editorFile=ticket.editorFile
    }
    this.closeView(page)
    this.store.audit(p.id,access.manifest.version,'open')
    this.#views.set(page,access)
    try {await this.panels.open(page,p,access)}
    catch (error) {
      if (this.#views.get(page)===access) this.closeView(page)
      throw error
    }
  }
  forget(access:PanelSession) {
    if (this.#views.get(access.page)===access) this.#views.delete(access.page)
  }
  leaveChat(page:Page) {
    // Invalidate the chat's unclaimed file ticket. An open document is a
    // workspace editor and may contain unsaved edits when the chat changes.
    this.#files.delete(page)
    const current=this.#views.get(page)
    if(current && 'editor' in current.spec.panel && current.spec.scope==='workspace')return
    this.closeView(page)
  }
  closeView(page:Page) {
    this.#files.delete(page)
    this.panels?.close(page)
    this.#views.delete(page)
  }
  finished(taskId:string,status:'completed'|'failed') {
    if (!this.observe || !this.store.supported || this.store.ctx.safeMode || this.store.ctx.lifetime.aborted) return
    const {db}=this.store
    try {
      const rows=db.all<{id:string; revision:number; chatId:string; botId:string}>(`SELECT i.id,i.revision,t.botId,t.chatId
        FROM tasks t JOIN plugin_grants g ON g.chatId=t.chatId AND g.botId=t.botId AND g.accountId=t.accountId
        JOIN plugin_installs i ON i.id=g.installId AND i.digest=g.digest AND i.enabled=1
        JOIN plugin_code_approvals a ON a.installId=i.id AND a.digest=i.digest WHERE t.id=?
        AND json_valid(t.runSettings) AND coalesce(json_extract(t.runSettings,'$.guestMention'),0)=0`,taskId)
      for (const {id,revision,botId,chatId} of rows) {
        try {
          const access=authorizeLaunch(this.store,{id,revision,scope:{botId,chatId}})
          this.observe(access,'task.finished',status)
        } catch { /* Observation has no effect on the original task. */ }
      }
    } catch { /* Failed observation must never change a delivered reply. */ }
  }
  // Grant triggers also run outside plugin commands (archive, pause, member
  // removal). Reconcile after commit, skipping stream chunks and idle hosts.
  sync() {
    if ((!this.#views.size && !this.onRefresh.size) || !this.store.supported || this.store.ctx.lifetime.aborted) return
    try {
      if (pluginRevision(this.store.db)!==this.#revision) this.refresh()
    } catch {this.clear()}
  }
  refresh(settingsId?:string) {
    this.#revision=pluginRevision(this.store.db)
    for (const [page,access] of this.#views) {
      try {this.check(access)} catch {this.closeView(page)}
    }
    for (const notify of this.onRefresh) notify()
    if (settingsId && this.observe) {
      try {
        const row=this.store.row(settingsId)
        if (!row.enabled || !this.store.version(row).manifest.runtime?.worker) return
        const scopes=readGrants(this.store.ctx,row.id,row.digest).map(g=>g.scope)
        for(const scope of scopes.length ? scopes : [undefined]) {
          const access=authorizeLaunch(this.store,{id:row.id,revision:row.revision,scope})
          this.observe(access,'settings.changed')
        }
      } catch { /* A stale event is discarded. */ }
    }
  }
  clear() {
    this.#epoch.abort()
    this.#files=new WeakMap()
    this.#epoch=new AbortController()
    for (const page of this.#views.keys()) this.closeView(page)
    for (const stop of this.onClear) stop()
  }
}
