// Slack's App Manifest API requires the signing secret before the Events API URL can be enabled.
export const slackBotScopes = ['app_mentions:read','chat:write','chat:write.customize','channels:history','groups:history','im:history','mpim:history','users:read']

export function appManifest(name: string, origin: string, appId?: string) {
  return {
    display_information:{name},
    features:{bot_user:{display_name:name,always_online:true},app_home:{messages_tab_enabled:true,messages_tab_read_only_enabled:false}},
    oauth_config:{redirect_urls:[origin+'/slack/oauth/callback'],scopes:{bot:slackBotScopes}},
    settings:appId ? {event_subscriptions:{
      request_url:origin+'/slack/events/'+encodeURIComponent(appId),
      bot_events:['app_mention','message.im','message.mpim','message.channels','message.groups','app_uninstalled','tokens_revoked'],
    }} : {},
  }
}

export class SlackFailure extends Error {
  readonly status: number
  constructor(code: string,status=400) {
    super(code)
    this.status=status
  }
}

export interface SlackCredentials {client_id: string; client_secret: string; signing_secret: string}
interface SlackMember {
  id: string
  name?: string
  real_name?: string
  is_bot?: boolean
  deleted?: boolean
  profile?: {display_name?: string; real_name?: string; image_192?: string; image_72?: string}
}
export interface SlackResponses {
  'tooling.tokens.rotate': {team_id: string; user_id: string; token: string; refresh_token: string; exp: number}
  'apps.manifest.create': {app_id: string; credentials: SlackCredentials}
  'apps.manifest.update': object
  'oauth.v2.access': {
    app_id: string; team: {id: string; name?: string}; access_token: string
    bot_user_id: string; authed_user: {id: string}; scope: string
  }
  'users.info': {user: SlackMember}
  'users.list': {members?: SlackMember[]; response_metadata?: {next_cursor?: string}}
  'chat.postMessage': {ts: string}
  'apps.uninstall': object
}
export function slackApi(send: typeof fetch) {
  return async function call<M extends keyof SlackResponses>(method: M, fields: Record<string,unknown> = {}, token?: string): Promise<SlackResponses[M]> {
    const body=new URLSearchParams()
    for (const [name,value] of Object.entries(fields)) if(value!=null) body.set(name,typeof value==='object'?JSON.stringify(value):String(value))
    const response=await send('https://slack.com/api/'+method,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:token?{authorization:'Bearer '+token}:{},body,
    })
    if(!response.ok) throw new SlackFailure('slack_http_'+response.status,response.status===429?429:502)
    const data: SlackResponses[M] & {ok?: boolean; error?: string} = await response.json()
    if(!data?.ok) throw new SlackFailure(/^[a-z_]{1,80}$/.test(data?.error || '') && data?.error ? data.error:'slack_error',400)
    return data
  }
}
