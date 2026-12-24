// API field mappings follow the native services and Orca's provider parsers
// (stablyai/orca@61a98bbf, MIT). Return a narrow view, never an API response.
import type { UsageProvider, UsageValues, UsageMeter } from '../../shared/provider-usage.mts'
import { isRecord } from '../../shared/guards.mts'

const week = 10080, month = 43200
const record = (value:unknown):Record<string,unknown> => isRecord(value) ? value : {}
const list = (value:unknown):unknown[] => Array.isArray(value) ? value.slice(0,60) : []
const label = (value:unknown) => typeof value==='string' && /^[\p{L}\d .()/_+-]{1,60}$/u.test(value) ? value : undefined
function num(raw:unknown) {
  const value = typeof raw === 'string' && /^\d+(?:\.\d+)?%?$/.test(raw.trim()) ? Number(raw.trim().replace(/%$/,'')) : raw
  if (typeof value==='number' && Number.isFinite(value) && value>=0) return value
  return undefined
}
function reset(value:unknown) {
  const number = num(value)
  const ms = number!==undefined ? number<1e11 ? number*1000 : number : typeof value==='string' ? Date.parse(value) : NaN
  return Number.isSafeInteger(ms) && ms>0 && ms<8640000000000000 ? ms : undefined
}
function ratio(used:unknown,limit:unknown,remaining?:unknown) {
  const total=num(limit), count=num(used), left=num(remaining)
  if (!total) return undefined
  return count!==undefined ? count*100/total : left!==undefined ? (total-left)*100/total : undefined
}
function invert(remaining:unknown) {
  const left=num(remaining)
  return left!==undefined && left<=100 ? 100-left : undefined
}
function miniMaxPercent(item:Record<string,unknown>,prefix:string) {
  const remaining=invert(item[prefix+'_remaining_percent'])
  if (remaining!==undefined) return remaining
  const used=num(item[prefix+'_used_percent']), total=num(item[prefix+'_total_percent'])
  if (item[prefix+'_total_percent']!=null && total===undefined) return undefined
  return used!==undefined ? used*100/(total || 100) : ratio(item[prefix+'_usage_count'],item[prefix+'_total_count'],item[prefix+'_remaining_count'])
}

export function parseProviderUsage(provider:UsageProvider, raw:unknown): UsageValues|null {
  const body=record(raw)
  const windows:UsageMeter[]=[], balances:string[]=[]
  let plan:string|undefined
  const add=(minutes:number,used:unknown,at?:unknown,group?:unknown)=>{
    const value=num(used), resetsAt=reset(at), name=label(group)
    if (value===undefined || !Number.isSafeInteger(minutes) || minutes<0 || minutes>525600) return
    windows.push({minutes,used:Math.min(100,Math.round(value*10)/10),...(resetsAt && {resetsAt}),...(name && {label:name})})
  }
  switch (provider) {
    case 'grok':
      if (body.status==='ok') {
        add(/^month(?:ly)?$/i.test(String(body.period).trim()) ? month : week,body.usedPercent,body.resetsAt)
        plan=label(body.plan)
      }
      break
    case 'opencode-go': {
      const usage=record(body.usage), consoleUsage=record(record(body.access).meters)
      for (const [name,legacy,period] of [['rolling','fiveHour',300],['weekly','week',week],['monthly','month',month]] as const) {
        const meter=record(usage[name] || consoleUsage[legacy])
        add(period,meter.percent ?? ratio(meter.usedMicroCents,meter.limitMicroCents),meter.resetsAt)
      }
      break
    }
    case 'minimax':
      if (Number(record(body.base_resp).status_code ?? 0)!==0) break
      for (const raw of list(body.model_remains || record(body.data).model_remains)) {
        const item=record(raw)
        add(300,miniMaxPercent(item,'current_interval'),item.end_time,item.model_name)
        add(week,miniMaxPercent(item,'current_weekly'),item.weekly_end_time,item.model_name)
      }
      break
    case 'deepseek':
      for (const raw of list(body.balance_infos)) {
        const {currency,total_balance}=record(raw)
        if (typeof currency==='string' && /^[A-Z]{3}$/.test(currency) &&
            (typeof total_balance==='number'||typeof total_balance==='string') && /^-?\d{1,15}(\.\d{1,12})?$/.test(String(total_balance)))
          balances.push(currency+' '+total_balance)
      }
      break
    case 'cursor': {
      const usage=record(body.individualUsage)
      // A disabled individual pool can mask the active team allowance. Never
      // use the organization's spending cap as an individual member's quota.
      const included=[usage.plan,usage.overall,body.planUsage].filter(isRecord).find(pool=>pool.enabled!==false)
      if (included) {
        add(month,included.totalPercentUsed ?? ratio(included.used,included.limit),body.billingCycleEnd,'Plan')
        add(month,included.autoPercentUsed,body.billingCycleEnd,'Cursor Models')
        add(month,included.apiPercentUsed,body.billingCycleEnd,'Other Models')
      }
      const extra=record(usage.onDemand)
      if (extra.enabled!==false)
        add(month,ratio(extra.used,extra.limit) ?? extra.totalPercentUsed,body.billingCycleEnd,'On-demand')
      plan=label(body.membershipType)
      break
    }
    case 'copilot': {
      const snapshots=record(body.quota_snapshots)
      for (const [key,title] of [['premium_interactions','Premium'],['chat','Chat'],['completions','Completions']] as const) {
        const pool=record(snapshots[key])
        if (pool.unlimited===true) {
          if (key==='premium_interactions' && pool.has_quota===false)
            add(month,100,body.quota_reset_date_utc ?? body.quota_reset_date,title)
          continue
        }
        if (num(pool.entitlement)===0) continue
        add(month,invert(pool.percent_remaining) ?? ratio(pool.credits_used,pool.entitlement,pool.remaining ?? pool.quota_remaining),
          body.quota_reset_date_utc ?? body.quota_reset_date,title)
      }
      plan=label(body.copilot_plan)
      break
    }
    case 'mistral-vibe': {
      const budget=record(body.vibe_budget)
      for (const row of list(budget.windows)) {
        const item=record(row)
        const key=String(item.period || item.window || item.kind)
        if (['5h','week','month','seat_month'].includes(key))
          add(key==='5h'?300:key==='week'?week:month,item.usage_percentage,item.reset_at)
      }
      if (!windows.length && num(budget.initial_budget)) add(month,budget.usage_percentage,budget.reset_at)
      break
    }
    case 'zcode':
      for (const row of list(record(body.data).limits)) {
        const item=record(row)
        const unit=num(item.unit), count=num(item.number)
        const multiplier=unit && ({1:1440,3:60,5:1,6:week} as Record<number,number>)[unit]
        if (!multiplier || !count) continue
        const isMcp=item.type==='TIME_LIMIT'
        add(isMcp && unit===5 && count===1 ? month : multiplier*count,
          ratio(item.currentValue,item.usage,item.remaining) ?? item.percentage,item.nextResetTime,isMcp?'MCP':undefined)
      }
      break
    case 'kimi': {
      const usage=record(body.usage), monthly=record(record(body.usages).limit_month_total)
      const fraction=num(monthly.used_ratio)
      if (fraction!==undefined) add(month,fraction*100,monthly.reset_time)
      add(week,ratio(usage.used,usage.limit,usage.remaining),usage.resetTime ?? usage.resetAt)
      for (const row of list(body.limits)) {
        const {window,detail}=record(row), meter=record(detail), duration=num(record(window).duration)
        const unit=String(record(window).timeUnit).toUpperCase()
        const scale=unit.includes('HOUR')?60:unit.includes('DAY')?1440:unit.includes('SECOND')?1/60:1
        const minutes=duration===undefined ? 300 : Math.round(duration*scale)
        if (minutes>0) add(minutes,ratio(meter.used,meter.limit,meter.remaining),meter.resetTime ?? meter.resetAt)
      }
      break
    }
    case 'muse': {
      if (body.schemaVersion!==1) break
      const pool=record(body.allowance), session=record(pool.window), weekly=record(pool.weekly)
      add(300,session.usedPercent,session.resetsAtMs)
      add(week,weekly.usedPercent,weekly.resetsAtMs)
      plan=label(pool.tier)
      break
    }
    case 'gemini':
      for (const row of list(body.buckets)) {
        const bucket=record(row), remaining=num(bucket.remainingFraction)
        if (remaining!==undefined && remaining<=1) add(0,(1-remaining)*100,bucket.resetTime,bucket.modelId)
      }
      break
  }
  return windows.length || balances.length ? {windows,...(balances.length && {balances}),...(plan && {plan})} : null
}
