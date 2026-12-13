import type { IncomingHttpHeaders } from 'node:http'
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto'
import {webhookSigners} from '../shared/bot-webhook-signers.mts'
import {signingKey,verifyEvent} from './bot-event-webhook.mts'

export function webhookSigningSecret(adapter: string, generate?: boolean, secret?: string) {
  const sender=webhookSigners.find(row=>row.id===adapter)
  if (!sender) throw Error('不支持此 Webhook 签名格式。')
  if (generate===true && sender.generate && secret===undefined) {
    const bytes=randomBytes(32)
    return adapter==='standard' ? 'whsec_'+bytes.toString('base64') : bytes.toString('hex')
  }
  if (generate || !sender.paste || typeof secret!=='string' || !secret.trim() ||
      Buffer.byteLength(secret)>1024 || /[\x00-\x1f\x7f]/.test(secret.trim())) throw Error('Webhook 签名密钥无效。')
  const value=secret.trim()
  if (adapter==='standard') signingKey(value)
  return value
}

const rejected=()=>Object.assign(new Error('Webhook 签名无效或已过期。'),{status:401})
const digest=(bytes: string | Uint8Array)=>createHash('sha256').update(bytes).digest('hex')

function header(headers: IncomingHttpHeaders, name: string) {
  const value=headers[name]
  if (typeof value!=='string' || !value || value.length>4096) throw rejected()
  return value
}

// Only a signed identifier or the signed payload can key a receipt. Delivery IDs sent in
// unsigned headers may change between requests carrying the same valid signature.
export function verifyWebhookRequest(adapter: string, secret: string, headers: IncomingHttpHeaders, raw: Uint8Array, body: unknown, now=Date.now()) {
  const data = body as { webhookTimestamp?: number, id?: unknown, event?: { id?: unknown } } | null
  if (adapter==='standard') return 'standard.'+digest(verifyEvent(secret,headers,raw,now).id)
  const hmac=createHmac('sha256',secret)
  let candidates
  if (adapter==='stripe') {
    const entries=header(headers,'stripe-signature').split(',').map(part=>part.trim())
    const times=entries.filter(part=>part.startsWith('t='))
    const timestamp=times[0]?.slice(2)
    if (times.length!==1 || !timestamp || !/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(now/1000)-Number(timestamp))>300) throw rejected()
    hmac.update(timestamp+'.')
    candidates=entries.filter(part=>part.startsWith('v1=')).map(part=>part.slice(3))
  } else if (adapter==='pagerduty') {
    candidates=header(headers,'x-pagerduty-signature').split(',').map(part=>part.trim())
      .filter(part=>part.startsWith('v1=')).map(part=>part.slice(3))
  } else if (adapter==='github') {
    const value=header(headers,'x-hub-signature-256')
    candidates=value.startsWith('sha256=') ? [value.slice(7)] : []
  } else if (adapter==='sentry') {
    candidates=[header(headers,'sentry-hook-signature')]
  } else if (adapter==='linear') {
    if (typeof data?.webhookTimestamp !== 'number' || !Number.isSafeInteger(data.webhookTimestamp) || Math.abs(now-data.webhookTimestamp)>60_000) throw rejected()
    candidates=[header(headers,'linear-signature')]
  } else throw rejected()
  const expected=hmac.update(raw).digest()
  if (!candidates.some(hex=>/^[\da-f]{64}$/i.test(hex) && timingSafeEqual(expected,Buffer.from(hex,'hex')))) throw rejected()
  const eventId=adapter==='stripe' ? data?.id : adapter==='pagerduty' ? data?.event?.id : null
  return adapter+'.'+digest(typeof eventId==='string' && eventId.length ? eventId : raw)
}
