// A provider can rate-limit transport, reject a model or just warn about a nearly full window.
// A resumable stop requires evidence that this particular root turn ended on its subscription limit.
const day = 86_400_000
const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec']

function resetAt(ms,now) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= now + 31*day ? ms : null
}

function limitError(provider,at,now) {
  return Object.assign(new Error(provider+' 本轮因订阅额度已用尽而停止。'), {
    code:'USAGE_LIMIT_REACHED', resetsAt:resetAt(at,now),
  })
}

function providerClock(now,{zone,month,date,year,hour,minute,pm},nextDay) {
  if (hour<1 || hour>12 || minute>59) return null
  try {
    const format = new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'numeric',day:'numeric',
      hour:'numeric',minute:'numeric',hourCycle:'h23'})
    const clock = ms => {
      const parts = Object.fromEntries(format.formatToParts(ms).map(part => [part.type,Number(part.value)]))
      return Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute)
    }
    const today = new Date(clock(now))
    const m = month ? months.indexOf(month.toLowerCase()) : today.getUTCMonth()
    if (m<0) return null
    let target = Date.UTC(year || today.getUTCFullYear(),m,date || today.getUTCDate(),hour%12+(pm ? 12:0),minute)
    if (new Date(target).getUTCMonth()!==m) return null
    const toEpoch = wall => {
      let ms = wall
      for (let i=0;i<3;i++) ms += wall-clock(ms)
      return ms
    }
    let at = toEpoch(target)
    if (!month && nextDay && at<=now) at = toEpoch(target+day)
    return at
  } catch { return null }
}

export function codexUsageStop(info,text,windows=[],now=Date.now()) {
  if (info !== 'usageLimitExceeded' && info?.error !== 'usageLimitExceeded' &&
      !Object.hasOwn(info || {},'usageLimitExceeded')) return null
  const full = windows.filter(w => w.remainingPercent===0)
  const live = windows.filter(w => w.resetsAt==null || w.resetsAt>now)
  const lowest = Math.min(...live.map(w => w.remainingPercent))
  const spent = full.length ? full : lowest<=10 ? live.filter(w => w.remainingPercent===lowest) : []
  let at = spent.length && spent.every(w=>w.resetsAt) ? Math.max(...spent.map(w=>w.resetsAt)) : null
  if (!at) {
    const fields = /\btry again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([ap]m)\./i.exec(text || '')
    if (fields) {
      const [,month,date,year,hour,minute,period] = fields
      const start = providerClock(now,{month,date,year,hour:+hour,minute:+minute,pm:/p/i.test(period)},false)
      if (start && start+60_000>now) at = start+60_000
    }
  }
  return limitError('Codex',at,now)
}

function claudeLimitText(text,now) {
  const pooled = /all available accounts have exhausted a shared session or weekly usage limit/i.test(text)
  if (pooled) return {at:Date.parse(/earliest reset at ([\dT:.Z-]+)/i.exec(text)?.[1])}
  const legacy = /^Claude AI usage limit reached\|(\d{9,11})$/i.exec(text.trim())
  if (legacy) return {at:Number(legacy[1])*1000}
  if (!/^You['’]ve hit your (?:[\w-]+ )*limit\b/i.test(text.trim())) return null
  const fields = /\bresets (?:([a-z]{3}) (\d{1,2}), (?:(\d{4}), )?)?(\d{1,2})(?::(\d{2}))? ?(am|pm)\b(?: \(([^)]+)\))?/i.exec(text)
  if (!fields) return {at:null}
  const [,month,date,year,hour,minute='0',period,zone] = fields
  return {at:providerClock(now,{zone,month,date,year,hour:+hour,minute:+minute,pm:/p/i.test(period)},true)}
}

export class ClaudeUsageStop {
  rejected = new Map()
  evidence = null
  record(info) {
    if (!info) return
    const type = info.rateLimitType || 'unknown'
    const overage = ['allowed','allowed_warning'].includes(info.overageStatus) || info.isUsingOverage || info.overageInUse
    if (overage || ['allowed','allowed_warning'].includes(info.status)) this.rejected.delete(type)
    else if (info.status==='rejected') this.rejected.set(type,typeof info.resetsAt==='number' ? info.resetsAt*1000 : null)
  }
  observe(message,now=Date.now()) {
    if (message.parent_tool_use_id) return
    if (message.type==='rate_limit_event') this.record(message.rate_limit_info)
    if (message.type!=='assistant') return
    const text = (message.message?.content || []).filter(b=>b.type==='text').map(b=>b.text).join('\n')
    if (message.api_error==='usage_limit_reached') {
      this.record(message.api_error_params?.rate_limit_info)
      this.evidence = claudeLimitText(text,now) || {at:null}
    } else if (message.api_error || message.error==='authentication_failed') this.evidence = 'other'
    else if (message.error==='rate_limit') this.evidence = claudeLimitText(text,now)
  }
  failure(result,now=Date.now()) {
    if (this.evidence==='other' || (result.api_error_status != null && result.api_error_status!==429)) return null
    const line = claudeLimitText(typeof result.result==='string' ? result.result : '',now)
    const live = [...this.rejected.values()].filter(at => at===null || at>now)
    if (!this.evidence && !line && !(live.length && (result.api_error_status===429 || result.stop_reason==='api_error'))) return null
    const at = live.length ? (live.every(Number.isFinite) ? Math.max(...live) : null) : this.evidence?.at ?? line?.at
    return limitError('Claude',at,now)
  }
}

const agyNoticeLeads = ['⚠ Individual quota reached','⚠ You have exhausted your quota on this model',
  '⚠ You have exhausted your capacity on this model','⚠ agent executor error:']
export function possibleAgyLimitNotice(text) {
  const line = text.trim()
  return text.length<=2048 && !line.includes('\n') && agyNoticeLeads.some(lead=>lead.startsWith(line) || line.startsWith(lead))
}
export function agyUsageStop(text,notice=false,now=Date.now()) {
  if (typeof text!=='string' || notice && (!possibleAgyLimitNotice(text) || !agyNoticeLeads.some(lead=>text.trim().startsWith(lead))))
    return null
  if (!/Individual quota reached|exhausted your (?:quota|capacity) on this model|RESOURCE_EXHAUSTED|exceeded your current quota|quota exceeded for|usage limit reached/i.test(text)) return null
  const lead = /\b(?:resets? (?:in|after)|retry in)\s+/i.exec(text)
  let rest = lead && text.slice(lead.index+lead[0].length)
  let ms = 0
  const part = /^(\d{1,9}(?:\.\d+)?)\s*(milliseconds?|ms|days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])(?:\s*,)?(?:\s*and)?\s*/i
  for (let i=0;rest && i<6;i++) {
    const match=part.exec(rest)
    if (!match) break
    const unit=match[2].toLowerCase()
    const scale=unit==='ms' || unit.startsWith('milli') ? 1 : {d:day,h:3_600_000,m:60_000,s:1000}[unit[0]]
    ms+=scale*Number(match[1])
    rest=rest.slice(match[0].length)
  }
  return limitError('Antigravity',ms>0 ? Math.round(now+ms) : null,now)
}
