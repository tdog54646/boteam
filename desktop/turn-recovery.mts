import type { TaskControl, WorkspaceResources } from './workspace-resources.mts'
import type { TaskRow } from './rows.mts'
import type { Actor } from './workspace-types.mts'
import { errorMessage } from './errors.mts'
import { redact } from './native.mts'
import { turnSettings } from './turn-data.mts'

type RecoveryContext = Pick<WorkspaceResources, 'db'> & Pick<TaskControl, 'queueTask'>

type PendingTurn = Pick<TaskRow, 'id' | 'chatId' | 'botId' | 'accountId' | 'messageId' | 'runSettings' | 'groupCutoff'>
  & {prompt: string; replyId: string}

// Replay only work that never entered an adapter. A damaged assignment cannot
// block startup, skip the original actor check, or inherit default permissions.
export function recoverDelegatedTurn(ws: RecoveryContext, id: string, resolve: (task: PendingTurn) => Actor, independentLane = false) {
  const {db} = ws
  const task = db.get<PendingTurn>(`SELECT t.id,t.chatId,t.botId,t.accountId,t.messageId,t.runSettings,t.groupCutoff,m.text AS prompt,r.id AS replyId
    FROM tasks t JOIN messages m ON m.id=t.messageId JOIN messages r ON r.taskId=t.id
    WHERE t.id=? AND t.status IN ('interrupted','waiting_parent') AND t.startedAt IS NULL`, id)
  if (!task) return
  let actor, account, settings
  try {
    settings = turnSettings(task.runSettings)
    if (settings.requiresPlugin) throw new Error('本轮插件授权已过期，请重新选择工具并发送。')
    actor = resolve(task)
    account = db.account(task.accountId)
  } catch (error) {
    db.run("UPDATE tasks SET status='failed',error=?,completedAt=? WHERE id=?",
      redact(errorMessage(error)), new Date().toISOString(), id)
    return
  }
  const {model, effort, permission, planMode} = settings
  const {chatId, messageId, groupCutoff, prompt, replyId} = task
  db.run("UPDATE tasks SET status='queued',error='',completedAt=NULL WHERE id=?", id)
  ws.queueTask({id, chatId, messageId, groupCutoff, prompt, replyId, bot: {...actor, model, effort}, account,
    permission, planMode, extensionIds: [], attachments: []}, undefined, independentLane)
}
