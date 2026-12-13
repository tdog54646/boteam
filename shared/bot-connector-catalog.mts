// Connector catalog and bilingual copy adapted from Lovecast Inc. (1.4.285).
export const connectorCategories = {
  all: ["全部", "All"],
  coding: ["编程", "Coding"],
  chat: ["聊天", "Chat"],
  monitoring: ["监控", "Monitoring"],
  docs: ["文档与项目", "Docs and projects"],
  mail: ["邮件与会议", "Mail and meetings"],
  sales: ["销售与支持", "Sales and support"],
  composio: ["Composio", "Composio"],
  custom: ["自定义", "Custom"]
} satisfies Record<string, [zh: string, en: string]>

export type ConnectorCategory = keyof typeof connectorCategories
export interface McpApp {
  url: string
  variable?: {
    key: string
    default: string
    label: string
    labelZh: string
    placeholder?: string
    hint?: string
    hintZh?: string
    choices?: { value: string; name: string; place: string; placeZh: string }[]
  }
}

type ConnectorPreset = {
  key: string
  name: string
  category: ConnectorCategory
  description: [zh: string, en: string]
  composio?: string[]
} & (
  | {route: 'slack' | 'google' | 'github' | 'linear'}
  | ({route: 'mcp'; signIn: 'browser' | 'none'} & McpApp)
)
export type ConnectorApp = ConnectorPreset & {brand: string}
export type McpConnector = Extract<ConnectorApp, {route: 'mcp'}>
export interface ComposioApp {
  slug: string
  name: string
  description: [zh: string, en: string]
}

const variables = {
  datadog: {
    key: "site", label: "Datadog site", labelZh: "Datadog 站点", default: "datadoghq.com",
    choices: [
      { name: "US1", place: "US East", placeZh: "美国东部", value: "datadoghq.com" },
      { name: "US3", place: "US West", placeZh: "美国西部", value: "us3.datadoghq.com" },
      { name: "US5", place: "US Central", placeZh: "美国中部", value: "us5.datadoghq.com" },
      { name: "EU", place: "Europe", placeZh: "欧洲", value: "datadoghq.eu" },
      { name: "AP1", place: "Japan", placeZh: "日本", value: "ap1.datadoghq.com" },
      { name: "AP2", place: "Australia", placeZh: "澳大利亚", value: "ap2.datadoghq.com" },
      { name: "UK1", place: "United Kingdom", placeZh: "英国", value: "uk1.datadoghq.com" }
    ]
  },
  gitlab: {
    key: "host", label: "GitLab address (optional)", labelZh: "GitLab 地址（可选）", default: "gitlab.com",
    placeholder: "gitlab.example.com",
    hint: "For self-managed or Dedicated. Leave empty for GitLab.com.",
    hintZh: "适用于自管理或 Dedicated 实例。留空则使用 GitLab.com"
  },
  intercom: {
    key: "site", label: "Intercom region", labelZh: "Intercom 区域", default: "intercom.com",
    choices: [
      { name: "US", place: "United States", placeZh: "美国", value: "intercom.com" },
      { name: "EU", place: "Europe", placeZh: "欧洲", value: "eu.intercom.com" }
    ]
  },
}

// This is also the reading order of the two-column All apps grid.
const presets: ConnectorPreset[] = [
  {
    key: "github", name: "GitHub", category: "coding", route: "github",
    description: ["议题和 PR 中的提及与事件", "Mentions and events on issues and PRs"], composio: ["github"]
  },
  {
    key: "vercel", name: "Vercel", category: "coding", route: "mcp",
    description: ["查看部署并阅读其日志", "Check deployments and read their logs"],
    url: "https://mcp.vercel.com", signIn: "browser"
  },
  {
    key: "cloudflare", name: "Cloudflare", category: "coding", route: "mcp",
    description: ["管理 Workers、DNS 以及账号的其他内容", "Manage Workers, DNS and the rest of an account"],
    url: "https://mcp.cloudflare.com/mcp", signIn: "browser"
  },
  {
    key: "supabase", name: "Supabase", category: "coding", route: "mcp",
    description: ["查询数据库并管理项目", "Query databases and manage projects"],
    url: "https://mcp.supabase.com/mcp", signIn: "browser"
  },
  {
    key: "neon", name: "Neon", category: "coding", route: "mcp",
    description: ["运行 SQL 并管理 Postgres 分支", "Run SQL and manage Postgres branches"],
    url: "https://mcp.neon.tech/mcp", signIn: "browser"
  },
  {
    key: "netlify", name: "Netlify", category: "coding", route: "mcp",
    description: ["部署网站并检查其构建", "Deploy sites and check their builds"],
    url: "https://mcp.netlify.com/mcp", signIn: "browser"
  },
  {
    key: "gitlab", name: "GitLab", category: "coding", route: "mcp",
    description: ["读取和更新议题与合并请求", "Read and update issues and merge requests"],
    url: "https://{host}/api/v4/mcp", signIn: "browser", variable: variables.gitlab
  },
  {
    key: "context7", name: "Context7", category: "coding", route: "mcp",
    description: ["代码库的最新文档和示例", "Current docs and examples for code libraries"],
    url: "https://mcp.context7.com/mcp", signIn: "none"
  },
  {
    key: "slack", name: "Slack", category: "chat", route: "slack",
    description: ["消息与提及", "Messages and mentions"], composio: ["slack"]
  },
  {
    key: "sentry", name: "Sentry", category: "monitoring", route: "mcp",
    description: ["调查错误及其背后的事件", "Look into errors and the events behind them"],
    url: "https://mcp.sentry.dev/mcp", signIn: "browser", composio: ["sentry"]
  },
  {
    key: "datadog", name: "Datadog", category: "monitoring", route: "mcp",
    description: ["搜索日志、指标和监控", "Search logs, metrics and monitors"],
    url: "https://mcp.{site}/v1/mcp", signIn: "browser", variable: variables.datadog
  },
  {
    key: "posthog", name: "PostHog", category: "monitoring", route: "mcp",
    description: ["查询产品分析和功能开关", "Query product analytics and feature flags"],
    url: "https://mcp.posthog.com/mcp", signIn: "browser"
  },
  {
    key: "linear", name: "Linear", category: "docs", route: "linear",
    description: ["分配给它的议题与提及", "Assigned issues and mentions"], composio: ["linear"]
  },
  {
    key: "atlassian", name: "Atlassian", category: "docs", route: "mcp",
    description: ["Jira 议题和 Confluence 页面", "Jira issues and Confluence pages"],
    url: "https://mcp.atlassian.com/v2/mcp", signIn: "browser", composio: ["jira", "confluence"]
  },
  {
    key: "notion", name: "Notion", category: "docs", route: "mcp",
    description: ["搜索、阅读和编辑页面", "Search, read and edit pages"],
    url: "https://mcp.notion.com/mcp", signIn: "browser", composio: ["notion"]
  },
  {
    key: "clickup", name: "ClickUp", category: "docs", route: "mcp",
    description: ["管理任务、列表和文档", "Manage tasks, lists and docs"],
    url: "https://mcp.clickup.com/mcp", signIn: "browser", composio: ["clickup"]
  },
  {
    key: "airtable", name: "Airtable", category: "docs", route: "mcp",
    description: ["查询和编辑 Base、数据表和记录", "Query and edit bases, tables and records"],
    url: "https://mcp.airtable.com/mcp", signIn: "browser", composio: ["airtable"]
  },
  {
    key: "todoist", name: "Todoist", category: "docs", route: "mcp",
    description: ["添加、整理和完成任务", "Add, sort and complete tasks"],
    url: "https://ai.todoist.net/mcp", signIn: "browser", composio: ["todoist"]
  },
  {
    key: "zapier", name: "Zapier", category: "docs", route: "mcp",
    description: ["在你于 Zapier 中设置的应用里执行操作", "Run actions in the apps you set up in Zapier"],
    url: "https://mcp.zapier.com/api/v1/connect", signIn: "browser"
  },
  {
    key: "google", name: "Google", category: "mail", route: "google",
    description: ["以你的身份使用 Gmail、日历和云端硬盘", "Gmail, Calendar and Drive, as you"], composio: ["gmail"]
  },
  {
    key: "granola", name: "Granola", category: "mail", route: "mcp",
    description: ["搜索会议笔记和转录", "Search meeting notes and transcripts"],
    url: "https://mcp.granola.ai/mcp", signIn: "browser"
  },
  {
    key: "stripe", name: "Stripe", category: "sales", route: "mcp",
    description: ["查询付款、客户和订阅", "Look up payments, customers and subscriptions"],
    url: "https://mcp.stripe.com", signIn: "browser", composio: ["stripe"]
  },
  {
    key: "intercom", name: "Intercom", category: "sales", route: "mcp",
    description: ["搜索对话、联系人和文章", "Search conversations, contacts and articles"],
    url: "https://mcp.{site}/mcp", signIn: "browser", variable: variables.intercom, composio: ["intercom"]
  },
]
export const connectorApps: ConnectorApp[] = presets.map(app => ({ ...app, brand: app.key }))

const directToolkits = new Set(connectorApps.flatMap(app => app.composio || []))

export const searchableComposioApps: ComposioApp[] = [
  { slug: "outlook", name: "Outlook", description: ["邮件、日历和联系人", "Mail, calendar and contacts"] },
  { slug: "microsoft_teams", name: "Teams", description: ["聊天、频道和会议", "Chats, channels and meetings"] },
  { slug: "notion", name: "Notion", description: ["页面、数据库和评论", "Pages, databases and comments"] },
  { slug: "jira", name: "Jira", description: ["议题、项目和冲刺", "Issues, projects and sprints"] },
  { slug: "hubspot", name: "HubSpot", description: ["联系人、公司、交易和工单", "Contacts, companies, deals and tickets"] },
  { slug: "salesforce", name: "Salesforce", description: ["客户、潜在客户和商机", "Accounts, leads and opportunities"] },
  { slug: "asana", name: "Asana", description: ["任务、项目和评论", "Tasks, projects and comments"] },
  { slug: "airtable", name: "Airtable", description: ["数据库、表和记录", "Bases, tables and records"] },
  { slug: "zendesk", name: "Zendesk", description: ["工单、用户和帮助中心文章", "Tickets, users and help center articles"] },
  { slug: "figma", name: "Figma", description: ["文件、评论和组件", "Files, comments and components"] },
  { slug: "stripe", name: "Stripe", description: ["付款、客户和发票", "Payments, customers and invoices"] },
  { slug: "dropbox", name: "Dropbox", description: ["文件和文件夹", "Files and folders"] },
  { slug: "one_drive", name: "OneDrive", description: ["文件和文件夹", "Files and folders"] },
  { slug: "confluence", name: "Confluence", description: ["页面、空间和评论", "Pages, spaces and comments"] },
  { slug: "clickup", name: "ClickUp", description: ["任务、列表和文档", "Tasks, lists and docs"] },
  { slug: "monday", name: "Monday", description: ["看板、项目和更新", "Boards, items and updates"] },
  { slug: "intercom", name: "Intercom", description: ["对话、联系人和文章", "Conversations, contacts and articles"] },
  { slug: "zoom", name: "Zoom", description: ["会议、录制和文字记录", "Meetings, recordings and transcripts"] },
  { slug: "calendly", name: "Calendly", description: ["活动、受邀者和预约链接", "Events, invitees and booking links"] },
  { slug: "trello", name: "Trello", description: ["看板、列表和卡片", "Boards, lists and cards"] },
  { slug: "sentry", name: "Sentry", description: ["问题、事件和发布", "Issues, events and releases"] },
  { slug: "box", name: "Box", description: ["文件和文件夹", "Files and folders"] },
  { slug: "miro", name: "Miro", description: ["白板、便签和框架", "Boards, sticky notes and frames"] },
  { slug: "reddit", name: "Reddit", description: ["帖子、评论和子版块", "Posts, comments and subreddits"] },
]

// On the main list each service has one preferred route. Search also offers Composio alternatives.
export const curatedComposioApps = searchableComposioApps.filter(app => !directToolkits.has(app.slug))

// Tool names are Bot-scoped. A custom URL remains a separate app under the name the owner chose.
export function matchMcpApp(tool?: { name: string; url?: string } | null) {
  if (!tool?.url) return null
  return connectorApps.find((app): app is McpConnector => app.route === 'mcp' && app.key === tool.name) || null
}

export function mcpAppUrl(app: McpApp, value?: string) {
  const variable = app.variable
  return variable ? app.url.replace('{' + variable.key + '}', value || variable.default) : app.url
}

function webUrl(text: string) {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

export function mcpAppTag(app: McpApp, address: string) {
  const url = webUrl(address)
  const variable = app.variable
  if (!variable || !url || url.href === webUrl(mcpAppUrl(app))?.href) return null
  const matches = (value: string) => webUrl(mcpAppUrl(app, value))?.href === url.href
  if (variable.choices) return variable.choices.find(site => matches(site.value))?.name || null
  return matches(url.host) ? url.host : null
}

// Pasted GitLab web links can include paths. Preserve a typed non-HTTPS port when using HTTPS for MCP.
export function mcpAppHost(input: string) {
  const text = input.trim()
  if (!text) return ''
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^:/?#]+:\d+(?:[/?#]|$)/.test(text)
  if (scheme && !/^https?:/i.test(text)) return null
  const url = webUrl(scheme ? text.replace(/^https?:/i, 'https:') : 'https://' + text)
  if (!url?.hostname || url.username || url.password || url.port === '0') return null
  return url.host
}
