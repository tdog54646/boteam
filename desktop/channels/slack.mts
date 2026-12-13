import type { ChannelContext, ChannelCredentials, SlackApp } from './types.mts'
import { ChannelError, jsonRequest, socketConnection, verifiedUrl } from './transport.mts'

interface SlackResult {
  ok: boolean
  error?: string
  team_id: string
  user_id: string
  bot_id: string
  team?: string
  bot: { deleted?: boolean, id: string, user_id: string, app_id: string, name?: string }
  user: { id: string, team_id: string, deleted?: boolean, is_bot?: boolean, is_app_user?: boolean }
  url: string
  revoked?: boolean
}

interface SlackFrame {
  type: string
  connection_info?: { app_id: string }
  reason?: string
  envelope_id?: string
  payload?: {
    team_id: string
    api_app_id: string
    type: string
    event_id: string
    event?: { type: string, subtype?: string, bot_id?: string, user: string, channel: string, ts: string, thread_ts?: string, text: string }
  }
}

const key = (value: unknown, prefix: string) => typeof value === 'string' && new RegExp('^[' + prefix + '][A-Z0-9]{1,63}$').test(value)
const timestamp = (value: unknown) => typeof value === 'string' && /^\d{1,18}\.\d{1,8}$/.test(value)
const revoked = new Set(['invalid_auth','token_revoked','account_inactive','app_not_found','not_authed'])

function slackAPI(signal: AbortSignal, request: typeof jsonRequest) {
  return async (method: string, credential: string, args: Record<string, string | boolean> = {}, beforeSend?: () => void) => {
    const url = new URL('https://slack.com/api/' + method)
    const read = ['bots.info','users.info'].includes(method)
    if (read) url.search = new URLSearchParams(Object.entries(args).map(([key, value]) => [key, String(value)])).toString()
    const result = await request<SlackResult>(url, {headers:{Authorization:'Bearer ' + credential}, signal,
      method:read ? 'GET' : 'POST', ...(!read && method === 'chat.postMessage' && {body:args}), beforeSend, retry429:method === 'chat.postMessage'})
    if (!result?.ok) {
      const code = result?.error && /^[a-z_]{1,64}$/.test(result.error) ? result.error : 'api_error'
      if (revoked.has(code)) {
        const error = new ChannelError('Slack 授权已失效，请检查凭据并重新连接（' + code + '）。')
        error.slackCode = code
        throw error
      }
      throw new ChannelError('Slack ' + method + ' · ' + code)
    }
    return result
  }
}

export async function slack(ctx: ChannelContext, {token, secret, owner}: ChannelCredentials, {request = jsonRequest, connect = socketConnection} = {}) {
  if (typeof token !== 'string' || typeof secret !== 'string' || !/^xoxb-[\w-]+$/.test(token) || !/^xapp-[\w-]+$/.test(secret))
    throw new ChannelError('请分别填写 Slack 的 Bot Token (xoxb-) 和 App Token (xapp-)。')
  const call = slackAPI(ctx.signal,request)
  const self = await call('auth.test', token)
  if (!key(self.team_id,'T') || !key(self.user_id,'UW') || !key(self.bot_id,'B')) throw new ChannelError('无法识别 Slack 工作区或机器人。')
  const {bot} = await call('bots.info', token, {bot:self.bot_id})
  if (bot?.deleted || bot?.id !== self.bot_id || bot?.user_id !== self.user_id || !key(bot?.app_id,'A'))
    throw new ChannelError('Slack Bot 身份与工作区凭据不匹配。')
  if (owner) {
    if (!key(owner,'UW')) throw new ChannelError('Slack 主人 ID 格式无效。')
    const {user} = await call('users.info', token, {user:owner})
    if (user?.id !== owner || user?.team_id !== self.team_id || user?.deleted || user?.is_bot || user?.is_app_user)
      throw new ChannelError('请选择此 Slack 工作区内有效的主人账号。')
  }
  const app = {appId:bot.app_id, teamId:self.team_id, teamName:String(self.team || self.team_id).slice(0,120),
    botUserId:self.user_id, owner:owner || ''}
  ctx.checkSlackApp(app)
  const opened = await call('apps.connections.open', secret)
  const url = verifiedUrl(opened.url,'slack.com','wss:')
  const post = slackAPI(ctx.deliverySignal || ctx.signal,request)
  let joined = false
  await connect<SlackFrame>(url, ctx, (frame, socket) => {
    if (frame.type === 'hello') {
      if (frame.connection_info?.app_id !== app.appId) throw new ChannelError('Slack 的两个 Token 属于不同应用。')
      ctx.recordSlackApp(app)
      joined = true
      socket.ready(app.teamName + ' · ' + (bot.name || self.user_id), JSON.stringify([app.teamId, app.appId, self.user_id]))
      return
    }
    if (frame.type === 'disconnect') {
      if (frame.reason !== 'warning') socket.fail(new ChannelError('Slack 正在刷新 Socket Mode 连接。'))
      return
    }
    if (!joined || !frame.envelope_id) return
    socket.send({envelope_id:frame.envelope_id})
    if (frame.type !== 'events_api') return
    const body = frame.payload, m = body?.event
    if (body?.team_id !== app.teamId || body.api_app_id !== app.appId || body.type !== 'event_callback' || !body.event_id || !m) return
    if (m.type === 'app_uninstalled') {
      ctx.uninstallSlackApp()
      return
    }
    if (!['app_mention','message'].includes(m.type) || (m.subtype && m.subtype !== 'thread_broadcast') || m.bot_id || m.user === self.user_id ||
        !key(m.user,'UW') || !key(m.channel,'CDG') || !timestamp(m.ts) || (m.thread_ts && !timestamp(m.thread_ts)) || typeof m.text !== 'string') return
    const group = !m.channel.startsWith('D')
    const mentioned = m.type === 'app_mention' || m.text.includes('<@' + self.user_id + '>')
    const thread = m.thread_ts || (group ? m.ts : '')
    const conversation = thread ? m.channel + '/' + thread : m.channel
    ctx.receive({
      id:m.channel + '/' + m.ts, sender:m.user, name:m.user, room:m.channel, conversation, group,
      mentioned:mentioned || !!(m.thread_ts && ctx.hasSlackThread(conversation)),
      text:m.text.replaceAll('<@' + self.user_id + '>', '').trim(),
      reply:(text, options) => post('chat.postMessage', token, {channel:m.channel, ...(thread && {thread_ts:thread}),
        text, unfurl_links:false, unfurl_media:false},options?.beforeSend),
    })
  })
}

export async function revokeSlackInstallation(token: string, installed: SlackApp, signal: AbortSignal, request = jsonRequest) {
  const call = slackAPI(signal,request)
  let self
  try { self = await call('auth.test',token) }
  catch (error) {
    if (error instanceof ChannelError && error.slackCode && revoked.has(error.slackCode)) return
    throw error
  }
  if (self.team_id !== installed.teamId || self.user_id !== installed.botUserId)
    throw new ChannelError('本地 Token 和待撤销的 Slack 身份不一致。')
  const {revoked:confirmed} = await call('auth.revoke',token)
  if (!confirmed) throw new ChannelError('Slack 尚未确认撤销此 Bot Token。')
}
