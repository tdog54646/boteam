import type { Database } from '../database.mts'

// Local projections can invalidate a receipt without contacting GitHub or
// accessing the recipient's credentials. Only the owner can refresh it.
export function grantRevision(db:Database,botId:string) {
  const grants=db.all<{revision:string}>(`SELECT revision FROM bot_native_grants WHERE botId=?
    AND provider='github' AND state='connected' AND secret IS NOT NULL LIMIT 2`,botId)
  return grants.length===1 ? grants[0]?.revision : undefined
}
