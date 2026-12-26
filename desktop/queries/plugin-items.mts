import type { PluginCounts } from '../../shared/contracts/plugins.mts'
import { isItemStatus } from '../../shared/bot-item-status.mts'

interface Reader {
  all<T extends object>(sql: string, botId: string, chatId: string): T[]
}

export function pluginItemCounts(db: Reader, botId: string, chatId: string): PluginCounts {
  const counts: PluginCounts = {planned:0,working:0,waiting:0,needs_you:0,done:0,canceled:0}
  const rows=db.all<{status:string; total:number}>(
    'SELECT status,COUNT(*) AS total FROM bot_items WHERE botId=? AND chatId=? GROUP BY status',botId,chatId)
  for (const row of rows) {
    if (!isItemStatus(row.status) || !Number.isSafeInteger(row.total) || row.total<0) throw new Error('请检查会话事项状态。')
    counts[row.status==='open' ? 'planned' : row.status]+=row.total
  }
  return counts
}
