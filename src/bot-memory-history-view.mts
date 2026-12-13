import type { MemoryHistoryRow, Translate } from "./model.ts";
// Earlier ledgers stored the operation summary only. New entries also carry
// the exact, redacted MEMORY.md delta, independent of the kind of writer.
function changes(row: MemoryHistoryRow) {
  if (row.change) return row.change
  return {
    added: [...row.learned || [], ...row.automatic || [], ...(row.replaced || []).map(item => item.after)],
    removed: [...row.removed || [], ...(row.replaced || []).map(item => item.before),
      ...(row.retired || []).map(item => item.line), ...(row.mergedFacts || []).flatMap(item => item.archived || []),
      ...Object.values(row.topicLines || {}).flat()],
  }
}

export function memoryHistoryItem(row: MemoryHistoryRow, t: Translate) {
  const {added, removed} = changes(row)
  const total = added.length + removed.length || row.merged || 0
  const chat = row.chatTitle ? t('聊天「' + row.chatTitle + '」', 'Chat “' + row.chatTitle + '”') : t('私聊','Private chat')
  const kind: "tidy" | "undo" | "edit" | "forget" | "add" = row.source === 'tidy' || !row.source ? 'tidy' : row.source === 'undo' ? 'undo' :
    removed.length ? added.length ? 'edit' : 'forget' : 'add'
  const authors: Record<string, string> = {
    manual: t('你，在设置中','You, in Settings'), turn: chat, undo: t('撤销','Undo'),
    suggestion: t('你确认的建议','Confirmed suggestion'),
  }
  let by = authors[row.source || "tidy"] || t('整理 · 撤销会还原本次仍有效的更改','Tidy-up · Undo reverts changes still in effect')
  if (row.undone) by += t(' · 已撤销',' · Undone')
  else if (row.undoable === false && kind !== 'undo') by += t(' · 内容受保护，无法撤销',' · Protected content, cannot undo')
  let title: string
  if (kind === 'undo') title = t('已撤销之前的更改','Previous changes undone')
  else if (!total) title = t('已更新记忆文件','Memory file updated')
  else if (kind === 'tidy') title = t('整理了 ' + total + ' 行','Tidied ' + total + (total === 1 ? ' line' : ' lines'))
  else if (added.length === 1 && !removed.length) title = t('已添加：','Added: ') + added[0]
  else if (added.length === 1 && removed.length === 1) title = t('已编辑：','Edited: ') + added[0]
  else if (!added.length && removed.length === 1) title = t('已忘记：','Forgot: ') + removed[0]
  else if (!removed.length) title = t('添加了 ' + total + ' 行','Added ' + total + ' lines')
  else if (!added.length) title = t('忘记了 ' + total + ' 行','Forgot ' + total + ' lines')
  else title = t('更改了 ' + total + ' 行','Changed ' + total + ' lines')
  return {title, by, kind, added, removed}
}

export function memoryDateLabel(value: string | Date | undefined,t: Translate) {
  if (!value) return ''
  const date = typeof value === 'string' ? new Date(value + 'T12:00:00') : value
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleDateString(t('zh-CN','en-US'),{month:'short',day:'numeric'})
}

export function groupMemoryHistory(rows: MemoryHistoryRow[],t: Translate,now=new Date()) {
  const today = now.toDateString()
  const previous = new Date(now)
  previous.setDate(now.getDate() - 1)
  const yesterday = previous.toDateString()
  const groups = new Map<string, {key: string, label: string, rows: MemoryHistoryRow[]}>()
  for (const row of rows) {
    const date = new Date(row.at)
    const key = date.toDateString()
    if (!groups.has(key)) {
      const label = key === today ? t('今天','Today') : key === yesterday ? t('昨天','Yesterday') : memoryDateLabel(date,t)
      groups.set(key,{key,label,rows:[]})
    }
    groups.get(key)!.rows.push(row)
  }
  return [...groups.values()]
}
