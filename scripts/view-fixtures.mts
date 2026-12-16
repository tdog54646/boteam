// Synthetic conversations only. The caller owns a disposable workspace.
import type { Database } from '../desktop/database.mts'

export function quantile(rows: readonly number[], q: number) {
  if (!rows.length || !(q > 0 && q <= 1)) throw new RangeError('Expected samples and a quantile in (0, 1]')
  const values = [...rows].sort((a, b) => a - b)
  if (q === 0.5 && values.length % 2 === 0) return (values[values.length / 2 - 1]! + values[values.length / 2]!) / 2
  return values[Math.ceil(values.length * q) - 1]!
}
export const scenarios: Array<[chats: number, turns: number, rich?: boolean]> = [
  [1, 120],
  [1, 5000],
  [100, 50],
  [100, 200],
  [1, 5000, true],
]
export const rounded = (value: number) => +value.toFixed(3)
export function seed(db: Database, root: string, chats: number, turns: number, rich = false) {
  const now = new Date().toISOString()
  db.transaction(() => {
    db.run("INSERT INTO settings VALUES('onboarded','yes')")
    db.run(`INSERT INTO accounts(id,provider,identity,info) VALUES('a','codex','local','{"status":"ready"}')`)
    db.run("INSERT INTO bots(id,accountId,name,cwd) VALUES('b','a','Tester',?)", root)
    const input = db.db.prepare(`INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients,terminalBefore)
      VALUES(?,?,'user','我','检查工作区',?,'["b"]',?)`)
    const answer = db.db
      .prepare(`INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId,terminalBefore)
      VALUES(?,?,'b','bot','Tester',?,?,'[]',?,?)`)
    const task = db.db.prepare(
      "INSERT INTO tasks(id,chatId,botId,accountId,messageId,status,tool,createdAt) VALUES(?,?,'b','a',?,'done','codex',?)"
    )
    const file = db.db.prepare("INSERT INTO attachments VALUES(?,'chat','sample.png',128,'file',?)")
    for (let c = 0; c < chats; c++) {
      const chat = 'c' + c
      db.run("INSERT INTO chats VALUES(?,'direct',?,?)", chat, '会话 ' + c, now)
      db.run("INSERT INTO members VALUES(?,'b')", chat)
      for (let n = 0; n < turns; n++) {
        const id = c + '-' + n,
          prompt = n ? 'p' + id : chat
        const anchor = rich && n >= turns - 3 ? 'p0-' + (n === turns - 3 ? 17 : turns - 70) : null
        input.run(prompt, chat, now, anchor)
        task.run('t' + id, chat, prompt, now)
        let body = '**检查结果** ' + n + '\n\n- 已完成 `build`\n- 验证通过'
        if (rich) {
          file.run('a' + id, prompt)
          if (n % 8 === 0) body += ('\n\n' + '每次变更都要保留原有消息与交互状态。'.repeat(24)).repeat(20)
        }
        answer.run('r' + id, chat, body, now, 't' + id, anchor)
      }
    }
  })
}
