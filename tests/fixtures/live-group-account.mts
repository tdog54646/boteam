import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as codex from '../../desktop/adapters/codex.mts'
import * as claude from '../../desktop/adapters/claude.mts'
import * as antigravity from '../../desktop/adapters/antigravity.mts'
import type { AgentAccount } from '../../desktop/adapters/types.mts'

interface AccountOptions { excludeIdentities?: string[]; optional?: boolean }
export function boundAccount(provider: string, root: string, options?: AccountOptions & { optional?: false }): Promise<AgentAccount>
export function boundAccount(provider: string, root: string, options: AccountOptions): Promise<AgentAccount | null>
export async function boundAccount(provider: string, root: string, { excludeIdentities = [], optional = false }: AccountOptions = {}) {
  const db = new DatabaseSync(join(homedir(), 'Library/Application Support/BoTeam/workspace.sqlite3'), {readOnly:true})
  let rows
  try { rows = db.prepare("SELECT * FROM accounts WHERE provider=? AND json_extract(info,'$.status')='ready' ORDER BY rowid").all(provider) }
  finally { db.close() }
  for (const row of rows) {
    if (typeof row.identity !== 'string' || typeof row.info !== 'string' || typeof row.id !== 'string') continue
    if (excludeIdentities.includes(row.identity)) continue
    const data: AgentAccount = JSON.parse(row.info)
    if (provider === 'codex') {
      // Native session files go to the disposable workbench. The binding's token is read only.
      if (!data.credentialSource) continue
      const found = await codex.detect({bin:data.bin, source:data.credentialSource})
      if (found.status !== 'ready' || found.identity !== row.identity) continue
      data.source = join(root, 'codex')
      data.managed = false
      delete data.model
      await mkdir(data.source, {mode:0o700})
    } else {
      const found = await (provider === 'claude' ? claude : antigravity).detect(data)
      if (found.status !== 'ready' || found.identity !== row.identity) continue
    }
    delete data.cwd
    return {...data, id:row.id, identity:row.identity, provider}
  }
  if (!optional) throw new Error('未找到可核验的 BoTeam ' + provider + ' 订阅绑定。')
  return null
}
