// Slack's App Manifest API requires the signing secret before the Events API URL can be enabled.
export const slackBotScopes = ['app_mentions:read','chat:write','chat:write.customize','channels:history','groups:history','im:history','mpim:history','users:read']

export function appManifest(name, origin, appId) {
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
  constructor(code,status=400) {
    super(code)
    this.status=status
  }
}

export function slackApi(send) {
  return async function call(method, fields={}, token) {
    const body=new URLSearchParams()
    for (const [name,value] of Object.entries(fields)) if(value!=null) body.set(name,typeof value==='object'?JSON.stringify(value):String(value))
    const response=await send('https://slack.com/api/'+method,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
      headers:token?{authorization:'Bearer '+token}:{},body,
    })
    if(!response.ok) throw new SlackFailure('slack_http_'+response.status,response.status===429?429:502)
    const data=await response.json()
    if(!data?.ok) throw new SlackFailure(/^[a-z_]{1,80}$/.test(data?.error)?data.error:'slack_error',400)
    return data
  }
}
