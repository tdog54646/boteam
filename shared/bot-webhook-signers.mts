// The sender determines who creates the shared signing secret.
export const webhookSigners = [
  {id:'standard',name:'Standard Webhooks',generate:true,paste:true},
  {id:'github',name:'GitHub',generate:true,paste:false},
  {id:'sentry',name:'Sentry',generate:false,paste:true},
  {id:'linear',name:'Linear',generate:false,paste:true},
  {id:'pagerduty',name:'PagerDuty',generate:false,paste:true},
  {id:'stripe',name:'Stripe',generate:false,paste:true},
] as const
