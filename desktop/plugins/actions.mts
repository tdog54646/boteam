import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { PluginButton, PluginCapability, PluginLaunch, PluginOffer, PluginMenu, PluginResult, PluginScope, PluginText } from '../../shared/contracts/plugins.mts'
import type { WindowContext } from '../workspace-types.mts'
import { pluginItemCounts } from '../queries/plugin-items.mts'
import { localize } from './manifest.mts'
import { readGrants, scopeSchema, serviceStatus } from './policy.mts'
import { idSchema, type InstallRow, type PluginStore } from './store.mts'

export type Page = Partial<WindowContext>
type Reference = {
  install: string; revision: number; scope: PluginScope; action: PluginCapability; contribution: string
  document?: number; expires: number; confirmation?: 'zh'|'en'
}
const expired=()=>new Error('插件操作已过期，请重新打开菜单。')

export class PluginActions {
  readonly store: PluginStore
  #pages=new WeakMap<Page,Map<string,Reference>>()
  readonly turnTools?:{offer(page:Page,launch:PluginLaunch):PluginOffer|undefined;forget(page:Page):void}
  constructor(store:PluginStore,turnTools?:PluginActions['turnTools']) {this.store=store;this.turnTools=turnTools}

  forget(page:Page) {this.#pages.delete(page);this.turnTools?.forget(page)}
  clear() {this.#pages=new WeakMap()}

  #reference(page:Page,row:InstallRow,scope:PluginScope,action:PluginCapability,contribution:string,confirmation?:'zh'|'en') {
    const ref=randomUUID()
    let refs=this.#pages.get(page)
    if (!refs) {
      refs=new Map()
      this.#pages.set(page,refs)
    }
    if (refs.size>=8256) throw expired()
    refs.set(ref,{install:row.id,revision:row.revision,scope,action,contribution,document:page.documentRevision,
      expires:Date.now()+300000,confirmation})
    return ref
  }

  menu(page:Page,input:unknown) {
    const scope=scopeSchema.parse(input)
    this.store.ctx.lifetime.throwIfAborted()
    this.#pages.delete(page)
    const result:PluginMenu[]=[]
    if (!this.store.supported || this.store.ctx.safeMode || (page.viewedChatId??null)!==scope.chatId) return result
    const active=this.store.db.all<{id:string}>(`SELECT i.id FROM plugin_installs i JOIN plugin_grants g
      ON g.installId=i.id AND g.digest=i.digest WHERE g.botId=? AND g.chatId=? AND i.enabled=1 AND i.quarantined=0`,
      scope.botId,scope.chatId??'')
    for (const {id} of active) {
      if (this.store.blocked.has(id)) continue
      let row:InstallRow
      try {row=this.store.row(id)} catch {continue}
      const grant=readGrants(this.store.ctx,id,row.digest,scope)[0]
      if (!grant) continue
      let current
      try {current=this.store.version(row)} catch {continue}
      const {name,contributes}=current.manifest
      const buttons=(entries:{id:string;title:PluginText}[],cap:PluginCapability):PluginButton[] =>
        grant.capabilities.includes(cap) ? entries.map(entry=>({
          title:entry.title,ref:this.#reference(page,row,scope,cap,entry.id),
        })) : []
      const tool=current.manifest.runtime?.tool && grant.capabilities.includes('tool.use') ?
        this.turnTools?.offer(page,{id,revision:row.revision,scope}) : undefined
      result.push({id,name,source:row.source,...(tool && {tool}),
        ...(current.manifest.runtime && grant.capabilities.includes('panel.open') && {panel:{id,revision:row.revision,scope}}),
        commands:buttons(contributes.commands,'draft.insert'),
        cards:buttons(contributes.cards,'items.readCounts'),services:buttons(contributes.serviceRefs,'service.check')})
    }
    return result
  }

  run(page:Page,input:unknown):PluginResult {
    const p=z.strictObject({ref:idSchema,language:z.enum(['zh','en']),confirm:z.boolean().optional()}).parse(input)
    const refs=this.#pages.get(page)
    const ref=refs?.get(p.ref)
    if (!ref || this.store.ctx.safeMode || ref.document!==page.documentRevision || ref.expires<=Date.now() ||
      (page.viewedChatId??null)!==ref.scope.chatId || !!p.confirm!==!!ref.confirmation ||
      (ref.confirmation && p.language!==ref.confirmation)) throw expired()
    if (ref.confirmation) refs?.delete(p.ref)
    const row=this.store.row(ref.install,ref.revision)
    const grant=readGrants(this.store.ctx,row.id,row.digest,ref.scope)[0]
    if (!row.enabled || row.quarantined || this.store.blocked.has(row.id) || !grant?.capabilities.includes(ref.action)) throw expired()
    const {manifest}=this.store.version(row)
    const {templates,commands,cards,serviceRefs}=manifest.contributes
    if (ref.action==='draft.insert') {
      const command=commands.find(c=>c.id===ref.contribution)
      const template=templates.find(t=>t.id===command?.template)
      if (!template) throw expired()
      const text=localize(template.text,p.language)
      if (!ref.confirmation) return {text,confirm:this.#reference(page,row,ref.scope,ref.action,ref.contribution,p.language)}
      this.store.audit(row.id,manifest.version,'insert')
      return {text}
    }
    if (ref.action==='items.readCounts') {
      const card=cards.find(c=>c.id===ref.contribution)
      if (!card || !ref.scope.chatId) throw expired()
      const counts=pluginItemCounts(this.store.db,ref.scope.botId,ref.scope.chatId)
      const command=commands.find(c=>c.id===card.command)
      const button=command && grant.capabilities.includes('draft.insert') ?
        {title:command.title,ref:this.#reference(page,row,ref.scope,'draft.insert',command.id)} : undefined
      const showCompleted=!card.showCompleted || this.store.settings(row.id,manifest)[card.showCompleted]===true
      this.store.audit(row.id,manifest.version,'counts')
      return {counts,showCompleted,button,time:Date.now()}
    }
    if (!serviceRefs.some(s=>s.id===ref.contribution)) throw expired()
    const status=serviceStatus(this.store.ctx,grant,ref.contribution)
    this.store.audit(row.id,manifest.version,'check')
    return {status,time:Date.now()}
  }
}
