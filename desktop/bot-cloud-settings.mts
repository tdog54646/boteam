import type { SecretStorage, WorkspaceResources } from './workspace-resources.mts'
import type { CloudOptions } from './bot-share-types.mts'
import { selfHostedShareOrigin } from '../shared/bot-share-service.mts'
import { BotShareCloud } from './bot-share-cloud.mts'

type CloudContext = Pick<WorkspaceResources, 'db'> & { channels: Pick<SecretStorage, 'seal' | 'unseal'> }

export class BotCloudSettings {
  readonly workspace: CloudContext
  readonly fetcher: typeof fetch
  readonly env: NodeJS.ProcessEnv

  constructor(workspace: CloudContext, { fetcher = fetch, env = process.env }: CloudOptions = {}) {
    this.workspace = workspace
    this.fetcher = fetcher
    this.env = env
    workspace.db.db.exec('CREATE TABLE IF NOT EXISTS bot_cloud_account (id INTEGER PRIMARY KEY CHECK (id=1), origin TEXT NOT NULL, token BLOB NOT NULL)')
  }
  client({publicOnly = false} = {}) {
    const row = this.workspace.db.get<{ origin: string, token: Uint8Array }>('SELECT origin,token FROM bot_cloud_account WHERE id=1')
    const env = {...this.env}
    if (row) env.BOTEAM_BOT_SHARE_API_URL=row.origin
    if (publicOnly || (row && !row.token.length)) delete env.BOTEAM_BOT_SHARE_TOKEN
    else if (row) env.BOTEAM_BOT_SHARE_TOKEN=this.workspace.channels.unseal(row.token)
    return new BotShareCloud({env,fetcher:this.fetcher})
  }
  receive(link: string, serviceOrigin?: string) {
    if (serviceOrigin && selfHostedShareOrigin(link)!==serviceOrigin) throw new Error('链接与已确认的分享服务不一致。')
    if (!serviceOrigin) return this.client({publicOnly:true}).receive(link)
    const client=new BotShareCloud({env:{BOTEAM_BOT_SHARE_API_URL:serviceOrigin},fetcher:this.fetcher})
    return client.receive(link)
  }
  async connect({origin, token}: { origin: string, token: string }) {
    if (typeof origin !== 'string' || !origin.trim() || typeof token !== 'string' || !token.trim() ||
        token.length > 8192 || /\s/u.test(token.trim())) throw new Error('请填写服务地址及该服务签发的访问令牌。')
    const client = new BotShareCloud({env:{BOTEAM_BOT_SHARE_API_URL:origin.trim(),BOTEAM_BOT_SHARE_TOKEN:token.trim()},fetcher:this.fetcher})
    const encrypted = this.workspace.channels.seal(token.trim())
    const response = await client.request('/v1/bot-shares',{owner:true})
    if (!Array.isArray(response.shares)) throw new Error('此服务未提供 Bot 云分享。')
    this.workspace.db.run('INSERT OR REPLACE INTO bot_cloud_account VALUES(1,?,?)',client.origin,encrypted)
  }
  disconnect() {
    const origin=this.client({publicOnly:true}).origin
    if (!origin) return
    this.workspace.db.run("INSERT OR REPLACE INTO bot_cloud_account VALUES(1,?,X'')",origin)
  }
}
