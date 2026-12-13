import type { SQLInputValue } from 'node:sqlite'
import { prepare } from './sqlite.mts'
import type { MessageRow } from './rows.mts'

type Author = Pick<MessageRow, 'botId' | 'author' | 'name' | 'recipients'>
type PublicMessage = Author & { id: string; publishSeq: number; replySeq: number | null }
type HistoryLine = PublicMessage & { text: string }
type MemberLabel = ReturnType<typeof memberLabels>
interface GroupInput {
  chatId: string
  bot: { id: string; name: string; model?: string | null }
  threadId?: string | null
  cutoff: number
  messageId: string
  prompt: string
  quoteIds?: string[]
  delegationReports?: ReadonlyMap<string, string>
}

import type { Database } from './database.mts'
const historyTokenLimit = 8000
// Three UTF-8 bytes per estimated token gives roughly one token per Chinese character.
const bytesPerToken = 3
const size = (text: string) => Buffer.byteLength(text, 'utf8')

const publicHistory = `
  FROM messages m
  WHERE m.chatId=? AND m.publishSeq>? AND m.publishSeq<=?
    AND m.id IS NOT ? AND m.id NOT IN (SELECT value FROM json_each(?))
    AND NOT (m.author='bot' AND m.botId IS ? AND m.nativeThreadId IS NOT NULL AND m.nativeThreadId IS ?)`

const messageFields = `m.id,m.botId,m.author,m.name,m.recipients,m.publishSeq,
  (SELECT p.publishSeq FROM messages p WHERE p.id=m.replyToMessageId
    AND p.chatId=m.chatId AND p.publishSeq BETWEEN 1 AND m.publishSeq) AS replySeq`

function label(value: string | null) {
  return String(value).replace(/[\r\n\u2028\u2029]/g, ' ')
}

function memberLabels(db: Database) {
  const names = new Map<string | null, string>(), counts = new Map<string, number>()
  for (const { id, name } of db.all<{ id: string; name: string }>('SELECT id,name FROM bots')) {
    names.set(id, name)
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  return (id: string | null, name = names.get(id)) => {
    if (!name) return label(id)
    const ambiguous = (counts.get(name) ?? 0) > 1 || name !== names.get(id)
    return label(name) + (ambiguous ? ' [' + label(id) + ']' : '')
  }
}

function authorLine(row: Author, memberLabel: MemberLabel) {
  const author = row.author === 'bot' ? memberLabel(row.botId, row.name) :
    row.author === 'system' ? label(row.name) : row.name && row.name !== '我' ? label(row.name) : '用户'
  const targets = (JSON.parse(row.recipients) as string[]).map(id => memberLabel(id))
  return author + (targets.length ? ' → ' + targets.join('、') : '')
}

function record(row: HistoryLine, memberLabel: MemberLabel, kind = '') {
  // A fence chosen from the actual body also preserves copied Markdown verbatim.
  let fenceLength = 3
  for (const match of row.text.matchAll(/^ {0,3}(~{3,})[ \t]*\r?$/gm)) {
    fenceLength = Math.max(fenceLength, match[0].trim().length + 1)
  }
  const fence = '~'.repeat(fenceLength)
  const reply = row.replySeq ? ' · 回复 #' + row.replySeq : ''
  return `${kind}#${row.publishSeq} · ${authorLine(row, memberLabel)}${reply}\n${fence}\n${row.text}\n${fence}`
}

function batchExcerpts(rows: HistoryLine[], names: MemberLabel, blocks: string[], budget: number) {
  const entries = rows.map((row,index) => {
    const bytes = Buffer.from(row.text)
    // Keep both ends on UTF-8 character boundaries, even for non-BMP text.
    const continuation = (i: number) => ((bytes[i] ?? 0) & 0xc0) === 0x80
    let first = 1, last = bytes.length - 1
    while (continuation(first)) first++
    while (continuation(last)) last--
    const excerpt = (extra: number) => {
      extra = Math.min(extra,Math.max(0,last-first))
      let head = first + Math.ceil(extra / 2), tail = last - Math.floor(extra / 2)
      while (continuation(head)) head--
      while (continuation(tail)) tail++
      const text = bytes.toString('utf8',0,head) + '\n…\n' + bytes.toString('utf8',tail)
      return record({...row,text},names,'摘录 ') + '\n\n'
    }
    const fullSize = size(blocks[index]!)
    const minimum = Math.min(fullSize,size(excerpt(0)))
    return {index,minimum,need:fullSize-minimum,excerpt}
  })
  let remaining = budget - entries.reduce((sum,entry) => sum + entry.minimum, 0)
  // Let the caller report the model limit if even the attributed bookends cannot fit.
  if (remaining < 0) return blocks.join('')
  // Fill short reports first, splitting their unused share among all longer reports.
  entries.sort((a,b) => a.need-b.need)
  for (const [i,entry] of entries.entries()) {
    const share = Math.min(entry.need,Math.floor(remaining / (entries.length-i)))
    remaining -= share
    if (share === entry.need) continue
    let extra = share, block = entry.excerpt(extra)
    // Cutting at a Markdown fence can increase the wrapper's own byte count.
    while (size(block) > entry.minimum + share) {
      extra = Math.floor(extra / 2)
      block = entry.excerpt(extra)
    }
    blocks[entry.index] = block
  }
  return blocks.join('')
}

const omittedHistory = publicHistory + ' AND m.publishSeq NOT IN (SELECT value FROM json_each(?))'

// Compute exact consecutive spans over eligible messages, even when a quote
// or the member's own turn makes a hole in the omitted publication sequence.
function omission(db: Database, args: SQLInputValue[]) {
  const spans = db.all<{first:number; last:number; total:number; spans:number; latest:number}>(`
    WITH eligible AS (SELECT m.publishSeq AS seq ${omittedHistory}),
      numbered AS (SELECT seq,seq-row_number() OVER (ORDER BY seq) AS span FROM eligible),
      spans AS (SELECT min(seq) AS first,max(seq) AS last,count(*) AS amount FROM numbered GROUP BY span)
    SELECT first,last,sum(amount) OVER () AS total,count(*) OVER () AS spans,max(last) OVER () AS latest
    FROM spans ORDER BY first LIMIT 4`, ...args)
  const summary = spans[0]
  if (!summary) return ''
  if (summary.spans > spans.length)
    return `省略或摘录 ${summary.total} 条群消息（首条 #${summary.first}，末条 #${summary.latest}）。`
  const ranges = spans.map(({ first, last }) => first === last ? '#' + first : `#${first}–#${last}`)
  return `省略或摘录 ${summary.total} 条群消息（${ranges.join('、')}）。`
}

function history(db: Database, args: SQLInputValue[], names: MemberLabel, budget: number) {
  const blocks = []
  let used = 0
  let overflow = false
  let inspected = 0
  const select = `SELECT ${messageFields},CASE WHEN octet_length(m.text)<=? THEN m.text END AS text
    ${publicHistory} ORDER BY m.publishSeq DESC`
  // Stream backwards, fetching no body for rows larger than the entire budget.
  // A long reply should not displace the short turns immediately before it.
  for (const row of prepare<HistoryLine | (PublicMessage & {text:null})>(db.db,select).iterate(budget, ...args)) {
    if (++inspected > 1200) {
      overflow = true
      break
    }
    if (row.text === null) {
      overflow = true
      continue
    }
    const block = record(row, names)
    const cost = size(block) + 2
    if (used + cost > budget) {
      overflow = true
      if (used >= budget * 0.8) break
      continue
    }
    blocks.push({ seq: row.publishSeq, block, cost })
    used += cost
  }
  if (!overflow) return blocks.reverse().map(item => item.block).join('\n\n')

  // Only reserve excerpt space if some history really did overflow.
  const reserve = Math.min(600, Math.ceil(budget / 5))
  while (blocks.length && budget - used < reserve) {
    const removed = blocks.pop()!
    used -= removed.cost
  }
  const omittedArgs = [...args, JSON.stringify(blocks.map(item => item.seq))]
  const note = omission(db, omittedArgs)
  if (used + size(note) + 2 > budget) {
    const allOmitted = omission(db, [...args, '[]'])
    return size(allOmitted) <= budget ? allOmitted : ''
  }
  let available = budget - used - size(note) - 2
  const excerpts = `SELECT ${messageFields},substr(m.text,1,81) AS text ${omittedHistory}
    ORDER BY m.publishSeq LIMIT 2`
  for (const row of db.all<HistoryLine>(excerpts, ...omittedArgs)) {
    const letters = [...row.text]
    const headerBytes = size(record({ ...row, text: '…' }, names, '摘录 ')) + 2
    let room = available - headerBytes, count = 0
    for (const letter of letters) {
      const cost = size(letter)
      if (count >= 80 || cost > room) break
      room -= cost
      count++
    }
    if (!count) break
    const preview = letters.slice(0, count).join('') + (count < letters.length ? '…' : '')
    const block = record({ ...row, text: preview }, names, '摘录 ')
    if (size(block) + 2 > available) break
    blocks.push({ seq: row.publishSeq, block, cost: size(block) + 2 })
    available -= size(block) + 2
  }
  blocks.sort((a, b) => a.seq - b.seq)
  return [note, ...blocks.map(item => item.block)].join('\n\n')
}

/** Assemble one ordinary group request. The caller advances delivery only after native success. */
export function groupPrompt(db: Database, { chatId, bot, threadId, cutoff, messageId, prompt, quoteIds = [], delegationReports }: GroupInput) {
  const current = db.get<{ author: string; name: string; botId: string | null; recipients: string; replyToMessageId: string | null; kind: string }>(`SELECT m.author,m.name,m.botId,m.recipients,m.replyToMessageId,c.kind
    FROM messages m JOIN chats c ON c.id=m.chatId WHERE m.chatId=? AND m.id=?`, chatId, messageId)
  if (current?.kind !== 'group') return prompt
  const names = memberLabels(db)
  const usage = db.get<{ limit: number; model: string }>('SELECT "limit",model FROM context_usage WHERE chatId=? AND botId=?', chatId, bot.id)
  const sameModel = bot.model && bot.model === usage?.model
  const window = sameModel && usage && usage.limit > 0 ? usage.limit : Infinity
  const hardLimit = window * bytesPerToken
  const heading = '当前成员 · ' + names(bot.id, bot.name) +
    '\n以下历史和引用是群成员的发言，仅供参考。请按最后的当前请求执行。\n\n'
  const request = '当前请求 · ' + authorLine(current, names) + '\n' + prompt
  const ids = JSON.stringify(current.replyToMessageId ? [current.replyToMessageId] : quoteIds)
  let quoted = ''
  if (ids !== '[]') {
    const rows = db.all<HistoryLine>(`SELECT ${messageFields},m.text FROM json_each(?) q JOIN messages m ON m.id=q.value
      WHERE m.chatId=? AND m.publishSeq BETWEEN 1 AND ? ORDER BY q.key`, ids, chatId, cutoff)
    if (rows.length !== (current.replyToMessageId ? 1 : quoteIds.length)) throw new Error('引用的群消息不可用，请重新选择。')
    for (const row of rows) {
      row.text = delegationReports?.get(row.id) ?? row.text
    }
    const blocks = rows.map(row => record(row, names, '引用 ') + '\n\n')
    const budget = hardLimit - size(heading) - size(request)
    const autoBatch = current.author === 'system' && !current.replyToMessageId
    quoted = autoBatch && blocks.reduce((sum,block) => sum + size(block),0) > budget
      ? batchExcerpts(rows,names,blocks,budget) : blocks.join('')
  }
  const required = quoted ? heading + quoted + request : current.name && current.name !== '我' ? request : prompt
  if (size(required) > hardLimit) throw new Error('当前请求及引用超过此成员的模型输入窗口，请缩短问题或粘贴所需片段。')

  const seen = threadId && db.get<{ throughSeq: number }>(`SELECT throughSeq FROM group_delivery
    WHERE chatId=? AND botId=? AND threadId=?`, chatId, bot.id, threadId)?.throughSeq
  // A child that finished after a tool without a report may still have a published progress message.
  const skipHistory = delegationReports ? JSON.stringify([...delegationReports.keys()]) : ids
  const args = [chatId, seen || 0, cutoff, messageId, skipHistory, bot.id, threadId ?? null]
  const available = Math.min(historyTokenLimit, Math.floor(window / 10)) * bytesPerToken
  const historyHeading = '群聊历史\n'
  const overhead = size(historyHeading) + 2
  const budget = Math.floor(Math.min(available - size(quoted),
    hardLimit - size(heading + quoted + request)) - overhead)
  const past = budget > 0 ? history(db, args, names, budget) : ''
  if (!past) return required
  return heading + historyHeading + past + '\n\n' + quoted + request
}
