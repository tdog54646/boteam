import type { Database } from './database.mts'
import type { ActorDirectory, WorkspaceResources } from './workspace-resources.mts'
import type { EventRule } from '../shared/contracts/composio.mts'
import type { Schedules } from './schedules.mts'
import { isRecord, storedJson } from '../shared/guards.mts'
import { storedScheduleRule } from '../shared/schedule-rule.mts'
import type { SharedAutomation, ScheduleRule, AutomationChoices, AutomationSelection, SharedSchedule } from '../shared/renderer-models.mts'
import type { ConfigureSharedSchedule } from './bot-share-types.mts'
import { randomUUID } from 'node:crypto'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type AutomationContext = Pick<WorkspaceResources, 'db'> & Pick<ActorDirectory, 'bot'> & {
  composioEvents: {rulesFor(botId: string): EventRule[]}
}
type ScheduleSetup = Pick<WorkspaceResources, 'db'> & {schedules: Pick<Schedules, 'save' | 'changed'>}

const weekdays=['SU','MO','TU','WE','TH','FR','SA']
const eventKinds: Record<string, string[]> = {
  slack:['mentioned','message','reaction'],
  github:['issue_opened','pr_opened','pr_pushed','pr_merged','comment','review_comment','review','mentioned','review_requested','assigned',
    'ci_failed','ci_passed','ci_finished','pr_conflicted','pr_closed','pr_ready','labeled','issue_closed','deploy_finished','security_alert','workflow_finished'],
  linear:['assigned','mentioned','issue_created','issue_moved'],gmail:['new_email'],calendar:['starting_soon'],
}
const invalid=()=>new Error('分享包中的计划、事件建议或设置说明无效。')
const text=(value: unknown, max: number): value is string=>typeof value==='string' && value.length>0 && value.length<=max && !value.includes('\0')
const results=['chat','slack-channel','linear-issue','none']

export function automationParts(input: unknown): SharedAutomation {
  if (!isRecord(input)) throw invalid()
  const parts: SharedAutomation={}
  for (const key of ['schedules','eventSuggestions'] as const) {
    const list=input[key]
    if (list===undefined) continue
    if (!Array.isArray(list) || list.length>32) throw invalid()
    const ids=new Set<string>()
    for (const entry of list) {
      if (!isRecord(entry) || typeof entry.id!=='string' || !/^[a-z0-9-]{1,32}$/.test(entry.id) || ids.has(entry.id) ||
          !text(entry.name,200) || !text(entry.prompt,20000)) throw invalid()
      ids.add(entry.id)
      const {id,name,prompt,results:target}=entry
      if (typeof target !== 'string') throw invalid()
      if (key==='schedules') {
        if (!text(entry.rrule,512) || (entry.timezone!==undefined && !text(entry.timezone,64)) || !results.includes(target)) throw invalid()
        const schedule={id,name,prompt,rrule:entry.rrule,...(entry.timezone && {timezone:entry.timezone}),results:target}
        parts.schedules ??= []
        parts.schedules.push(schedule)
        continue
      }
      if (typeof entry.source !== 'string' || typeof entry.event !== 'string' || !Object.hasOwn(eventKinds,entry.source) || !eventKinds[entry.source]?.includes(entry.event) ||
          (entry.textContains!==undefined && !text(entry.textContains,200)) || ![...results,'thread'].includes(target)) throw invalid()
      const suggestion={id,name,prompt,source:entry.source,event:entry.event,...(entry.textContains && {textContains:entry.textContains}),results:target}
      parts.eventSuggestions ??= []
      parts.eventSuggestions.push(suggestion)
    }
  }
  if (input.setupNote!==undefined) {
    if (typeof input.setupNote!=='string' || input.setupNote.includes('\0') || input.setupNote.length>2000) throw invalid()
    if (input.setupNote) parts.setupNote=input.setupNote
  }
  return parts
}

function rruleOf(rule: ScheduleRule) {
  if (rule.frequency==='once') return null
  if (rule.frequency==='hourly') return 'FREQ=HOURLY;BYMINUTE='+rule.minute
  const [hour,minute]=rule.time.split(':').map(Number)
  return ['FREQ='+rule.frequency.toUpperCase(),...(rule.frequency==='weekly'?['BYDAY='+rule.days.map(d=>weekdays[d]).join(',')]:[]),
    ...('day' in rule && rule.day?['BYMONTHDAY='+rule.day]:[]),...('month' in rule && rule.month?['BYMONTH='+rule.month]:[]),'BYHOUR='+hour,'BYMINUTE='+minute].join(';')
}

export function localScheduleRule(schedule: SharedSchedule): ScheduleRule | null {
  if (schedule.results!=='chat' || schedule.name.length>120) return null
  if (schedule.timezone) {
    try {
      if (Intl.DateTimeFormat('en',{timeZone:schedule.timezone}).resolvedOptions().timeZone!==Intl.DateTimeFormat().resolvedOptions().timeZone) return null
    } catch {return null}
  }
  const fields=new Map<string, string>()
  for (const pair of schedule.rrule.replace(/^RRULE:/i,'').toUpperCase().split(';')) {
    const match=/^([A-Z]+)=([A-Z0-9,]+)$/.exec(pair)
    if (!match?.[1] || !match[2] || fields.has(match[1])) return null
    fields.set(match[1],match[2])
  }
  const get=(key: string)=>{const v=fields.get(key);fields.delete(key);return v}
  const num=(key: string, min: number, max: number)=>{
    const v=get(key)
    return v && /^\d{1,2}$/.test(v) && +v>=min && +v<=max ? +v : null
  }
  const frequency=get('FREQ')?.toLowerCase()
  if (!frequency || !['hourly','daily','weekly','monthly','yearly'].includes(frequency) ||
      (get('INTERVAL')??'1')!=='1' || (get('BYSECOND')??'0')!=='0') return null
  const minute=num('BYMINUTE',0,59)
  if (minute===null) return null
  let rule: ScheduleRule
  if (frequency==='hourly') rule={frequency,minute}
  else {
    const hour=num('BYHOUR',0,23)
    if (hour===null) return null
    const time=String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0')
    if (frequency==='daily') rule={frequency,time}
    else if (frequency==='weekly') {
      const days=(get('BYDAY') || '').split(',').map(d=>weekdays.indexOf(d))
      if (days.includes(-1) || new Set(days).size!==days.length) return null
      rule={frequency,time,days}
    } else {
      const day=num('BYMONTHDAY',1,31)
      if (!day) return null
      if (frequency==='monthly') rule={frequency,time,day}
      else if (frequency==='yearly') {
        const month=num('BYMONTH',1,12)
        if (!month || day>new Date(2000,month,0).getDate()) return null
        rule={frequency,time,day,month}
      } else return null
    }
  }
  return fields.size ? null : rule
}

export function initSharedAutomation(db: Database) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS bot_shared_automation(
    botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, draft TEXT NOT NULL)`)
}

export function storedAutomation(draft: unknown) {
  const source = typeof draft === 'string' && storedJson(draft)
  if (!isRecord(source)) return
  try {
    const parts = automationParts(source)
    // After the last suggestion is consumed the saved list is explicitly empty.
    if (source.schedules !== undefined) parts.schedules ??= []
    if (source.eventSuggestions !== undefined) parts.eventSuggestions ??= []
    return parts
  } catch { return undefined }
}

export function importedAutomation(db: Database, botId: string): SharedAutomation {
  const row=db.get<{ draft: string }>('SELECT draft FROM bot_shared_automation WHERE botId=?',botId)
  return row ? storedAutomation(row.draft) ?? {} : {}
}

export function stageSharedAutomation(ws: Pick<WorkspaceResources, 'db'>, botId: string, home: string, template: SharedAutomation) {
  const parts=automationParts(template)
  if (!Object.keys(parts).length) return
  const schedules: SharedSchedule[]=[]
  const drafts={...parts,schedules}
  const schedulesOff=[]
  for (const schedule of parts.schedules || []) {
    const rule=localScheduleRule(schedule)
    if (!rule) {drafts.schedules.push(schedule);continue}
    ws.db.run('INSERT INTO schedules(id,name,prompt,botId,projectId,rule,enabled,nextRunAt) VALUES(?,?,?,?,NULL,?,0,NULL)',
      randomUUID(),schedule.name,schedule.prompt,botId,JSON.stringify(rule))
    schedulesOff.push(schedule.name)
  }
  ws.db.run('INSERT INTO bot_shared_automation VALUES(?,?)',botId,JSON.stringify(drafts))
  // Called only for a newly-created home. Failing on an existing path avoids following symlinks.
  const dir=join(home,'import')
  mkdirSync(dir,{mode:0o700})
  writeFileSync(join(dir,'shared-setup.json'),JSON.stringify({schedulesOff,schedulesToConfigure:drafts.schedules,
    eventsSuggested:parts.eventSuggestions || [],...(parts.setupNote && {sharerNote:parts.setupNote})},null,2)+'\n',{flag:'wx',mode:0o600})
}

export function automationChoices(ws: AutomationContext, botId: string): AutomationChoices {
  ws.bot(botId)
  const imported=importedAutomation(ws.db,botId)
  const schedules: AutomationChoices['schedules']=[]
  for (const row of ws.db.all<{ id: string, name: string, prompt: string, rule: string }>('SELECT id,name,prompt,rule FROM schedules WHERE botId=? AND groupId IS NULL AND condition=\'always\' ORDER BY rowid',botId)) {
    const rule=storedScheduleRule(row.rule)
    const rrule=rule && rruleOf(rule)
    if (!rrule || row.name.length>200 || row.prompt.length>20000) continue
    schedules.push({key:row.id,id:'s'+(schedules.length+1),name:row.name,prompt:row.prompt,rrule,
      timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,results:'chat'})
  }
  for (const row of imported.schedules || []) schedules.push({...row,key:'draft:'+row.id,id:'s'+(schedules.length+1)})
  const eventSuggestions: AutomationChoices['eventSuggestions']=[]
  for (const row of ws.composioEvents?.rulesFor(botId) || []) {
    if (!row.source || !row.event || !eventKinds[row.source]?.includes(row.event) || row.name.length>200 || row.prompt.length>20000) continue
    eventSuggestions.push({key:row.id,id:'e'+(eventSuggestions.length+1),name:row.name,source:row.source,event:row.event,
      prompt:row.prompt,...(row.textContains && {textContains:row.textContains}),results:'chat'})
  }
  for (const row of imported.eventSuggestions || []) eventSuggestions.push({...row,key:'draft:'+row.id,id:'e'+(eventSuggestions.length+1)})
  return {schedules,eventSuggestions,setupNote:imported.setupNote || ''}
}

export function selectedAutomation(ws: AutomationContext, botId: string, selected: AutomationSelection) {
  const choices=automationChoices(ws,botId)
  function checked<T extends {key: string; id: string}>(choices: T[], picks?: T[]) {
    if (picks===undefined) return
    if (!Array.isArray(picks) || picks.length>32) throw invalid()
    return picks.map(pick=>{
      const current=choices.find(row=>row.key===(pick?.key??pick?.id))
      if (!current || Object.entries(current).some(([key,value])=>value!==Reflect.get(pick,key)))
        throw new Error('计划或事件建议已更改，请刷新后重新勾选。')
      return current
    })
  }
  // Only the allowlisted fields cross the share boundary, without local keys.
  return automationParts({
    schedules:checked(choices.schedules,selected.schedules),
    eventSuggestions:checked(choices.eventSuggestions,selected.eventSuggestions),
    setupNote:selected.includeSetupNote===true ? selected.setupNote : undefined,
  })
}

export function configureSharedSchedule(ws: ScheduleSetup, {id,partId,name,prompt,rule,projectId}: ConfigureSharedSchedule) {
  const jobId=ws.db.transaction(()=>{
    const setup=importedAutomation(ws.db,id)
    if (!setup.schedules?.some(entry=>entry.id===partId)) throw new Error('该计划草案已配置，请刷新。')
    const job=ws.schedules.save({botId:id,name,prompt,rule,projectId},{startDisabled:true})
    setup.schedules=setup.schedules.filter(entry=>entry.id!==partId)
    ws.db.run('UPDATE bot_shared_automation SET draft=? WHERE botId=?',JSON.stringify(setup),id)
    return job
  })
  ws.schedules.changed()
  return jobId
}

// The caller inserts the configured trigger in the same transaction so a double click,
// lost response or failed provider validation cannot consume the suggestion twice.
export function consumeSharedEvent(db: Database, botId: string, partId: string) {
  const setup=importedAutomation(db,botId)
  const original=setup.eventSuggestions?.find(entry=>entry.id===partId)
  if (!original) throw new Error('该事件建议已配置，请刷新。')
  setup.eventSuggestions=setup.eventSuggestions!.filter(entry=>entry.id!==partId)
  db.run('UPDATE bot_shared_automation SET draft=? WHERE botId=?',JSON.stringify(setup),botId)
  return original
}
