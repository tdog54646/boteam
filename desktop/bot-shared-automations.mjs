import { randomUUID } from 'node:crypto'
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'

const weekdays=['SU','MO','TU','WE','TH','FR','SA']
const eventKinds={
  slack:['mentioned','message','reaction'],
  github:['issue_opened','pr_opened','pr_pushed','pr_merged','comment','review_comment','review','mentioned','review_requested','assigned',
    'ci_failed','ci_passed','ci_finished','pr_conflicted','pr_closed','pr_ready','labeled','issue_closed','deploy_finished','security_alert','workflow_finished'],
  linear:['assigned','mentioned','issue_created','issue_moved'],gmail:['new_email'],calendar:['starting_soon'],
}
const invalid=()=>new Error('分享包中的计划、事件建议或设置说明无效。')
const text=(value,max)=>typeof value==='string' && value.length>0 && value.length<=max && !value.includes('\0')
const results=['chat','slack-channel','linear-issue','none']

export function automationParts(input) {
  const parts={}
  for (const key of ['schedules','eventSuggestions']) {
    const list=input[key]
    if (list===undefined) continue
    if (!Array.isArray(list) || list.length>32) throw invalid()
    const ids=new Set()
    const entries=list.map(entry=>{
      if (!entry || typeof entry.id!=='string' || !/^[a-z0-9-]{1,32}$/.test(entry.id) || ids.has(entry.id) ||
          !text(entry.name,200) || !text(entry.prompt,20000)) throw invalid()
      ids.add(entry.id)
      const {id,name,prompt}=entry
      if (key==='schedules') {
        if (!text(entry.rrule,512) || (entry.timezone!==undefined && !text(entry.timezone,64)) || !results.includes(entry.results)) throw invalid()
        return {id,name,prompt,rrule:entry.rrule,...(entry.timezone && {timezone:entry.timezone}),results:entry.results}
      }
      if (!Object.hasOwn(eventKinds,entry.source) || !eventKinds[entry.source].includes(entry.event) ||
          (entry.textContains!==undefined && !text(entry.textContains,200)) || ![...results,'thread'].includes(entry.results)) throw invalid()
      return {id,name,prompt,source:entry.source,event:entry.event,...(entry.textContains && {textContains:entry.textContains}),results:entry.results}
    })
    if (entries.length) parts[key]=entries
  }
  if (input.setupNote!==undefined) {
    if (typeof input.setupNote!=='string' || input.setupNote.includes('\0') || input.setupNote.length>2000) throw invalid()
    if (input.setupNote) parts.setupNote=input.setupNote
  }
  return parts
}

function rruleOf(rule) {
  if (rule.frequency==='once') return null
  if (rule.frequency==='hourly') return 'FREQ=HOURLY;BYMINUTE='+rule.minute
  const [hour,minute]=rule.time.split(':').map(Number)
  return ['FREQ='+rule.frequency.toUpperCase(),...(rule.frequency==='weekly'?['BYDAY='+rule.days.map(d=>weekdays[d]).join(',')]:[]),
    ...(rule.day?['BYMONTHDAY='+rule.day]:[]),...(rule.month?['BYMONTH='+rule.month]:[]),'BYHOUR='+hour,'BYMINUTE='+minute].join(';')
}

export function localScheduleRule(schedule) {
  if (schedule.results!=='chat' || schedule.name.length>120) return null
  if (schedule.timezone) {
    try {
      if (Intl.DateTimeFormat('en',{timeZone:schedule.timezone}).resolvedOptions().timeZone!==Intl.DateTimeFormat().resolvedOptions().timeZone) return null
    } catch {return null}
  }
  const fields=new Map()
  for (const pair of schedule.rrule.replace(/^RRULE:/i,'').toUpperCase().split(';')) {
    const match=/^([A-Z]+)=([A-Z0-9,]+)$/.exec(pair)
    if (!match || fields.has(match[1])) return null
    fields.set(match[1],match[2])
  }
  const get=key=>{const v=fields.get(key);fields.delete(key);return v}
  const num=(key,min,max)=>{
    const v=get(key)
    return v && /^\d{1,2}$/.test(v) && +v>=min && +v<=max ? +v : null
  }
  const frequency=get('FREQ')?.toLowerCase()
  if (!['hourly','daily','weekly','monthly','yearly'].includes(frequency) ||
      (get('INTERVAL')??'1')!=='1' || (get('BYSECOND')??'0')!=='0') return null
  const minute=num('BYMINUTE',0,59)
  if (minute===null) return null
  const rule={frequency}
  if (frequency==='hourly') rule.minute=minute
  else {
    const hour=num('BYHOUR',0,23)
    if (hour===null) return null
    rule.time=String(hour).padStart(2,'0')+':'+String(minute).padStart(2,'0')
    if (frequency==='weekly') {
      rule.days=(get('BYDAY') || '').split(',').map(d=>weekdays.indexOf(d))
      if (rule.days.includes(-1) || new Set(rule.days).size!==rule.days.length) return null
    }
    if (['monthly','yearly'].includes(frequency)) {
      rule.day=num('BYMONTHDAY',1,31)
      if (!rule.day) return null
    }
    if (frequency==='yearly') {
      rule.month=num('BYMONTH',1,12)
      if (!rule.month || rule.day>new Date(2000,rule.month,0).getDate()) return null
    }
  }
  return fields.size ? null : rule
}

export function initSharedAutomation(db) {
  db.db.exec(`CREATE TABLE IF NOT EXISTS bot_shared_automation(
    botId TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE, draft TEXT NOT NULL)`)
}

export function importedAutomation(db,botId) {
  const row=db.get('SELECT draft FROM bot_shared_automation WHERE botId=?',botId)
  return row ? JSON.parse(row.draft) : {}
}

export function stageSharedAutomation(ws,botId,home,template) {
  const parts=automationParts(template)
  if (!Object.keys(parts).length) return
  const drafts={...parts,schedules:[]}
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

export function automationChoices(ws,botId) {
  ws.bot(botId)
  const imported=importedAutomation(ws.db,botId)
  const schedules=[]
  for (const row of ws.db.all('SELECT id,name,prompt,rule FROM schedules WHERE botId=? ORDER BY rowid',botId)) {
    const rrule=rruleOf(JSON.parse(row.rule))
    if (!rrule || row.name.length>200 || row.prompt.length>20000) continue
    schedules.push({key:row.id,id:'s'+(schedules.length+1),name:row.name,prompt:row.prompt,rrule,
      timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,results:'chat'})
  }
  for (const row of imported.schedules || []) schedules.push({...row,key:'draft:'+row.id,id:'s'+(schedules.length+1)})
  const eventSuggestions=[]
  for (const row of ws.composioEvents?.rulesFor(botId) || []) {
    if (!eventKinds[row.source]?.includes(row.event) || row.name.length>200 || row.prompt.length>20000) continue
    eventSuggestions.push({key:row.id,id:'e'+(eventSuggestions.length+1),name:row.name,source:row.source,event:row.event,
      prompt:row.prompt,...(row.textContains && {textContains:row.textContains}),results:'chat'})
  }
  for (const row of imported.eventSuggestions || []) eventSuggestions.push({...row,key:'draft:'+row.id,id:'e'+(eventSuggestions.length+1)})
  return {schedules,eventSuggestions,setupNote:imported.setupNote || ''}
}

export function selectedAutomation(ws,botId,selected) {
  const choices=automationChoices(ws,botId)
  const result={}
  for (const key of ['schedules','eventSuggestions']) {
    if (selected[key]===undefined) continue
    if (!Array.isArray(selected[key]) || selected[key].length>32) throw invalid()
    result[key]=selected[key].map(pick=>{
      const current=choices[key].find(row=>(row.key??row.id)===(pick?.key??pick?.id))
      if (!current || Object.keys(current).some(k=>current[k]!==pick[k])) throw new Error('计划或事件建议已更改，请刷新后重新勾选。')
      const {key:_key,...entry}=current
      return entry
    })
  }
  if (selected.includeSetupNote===true) result.setupNote=selected.setupNote
  return automationParts(result)
}

export function configureSharedSchedule(ws,{id,partId,name,prompt,rule,projectId}) {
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
export function consumeSharedEvent(db,botId,partId) {
  const setup=importedAutomation(db,botId)
  const original=setup.eventSuggestions?.find(entry=>entry.id===partId)
  if (!original) throw new Error('该事件建议已配置，请刷新。')
  setup.eventSuggestions=setup.eventSuggestions.filter(entry=>entry.id!==partId)
  db.run('UPDATE bot_shared_automation SET draft=? WHERE botId=?',JSON.stringify(setup),botId)
  return original
}
