import { useEffect, useState } from "react";
import { ListOrdered, MessageSquarePlus, Pencil, Play, X } from "lucide-react";
import type { Invoke, RendererState, Task } from "../model.ts";
import { useLanguage } from "../preferences.tsx";
import type { useComposerOperation } from "./useComposerOperation.ts";

type Operation = ReturnType<typeof useComposerOperation>;
interface Props {
  state: RendererState;
  chatId: string;
  invoke: Invoke;
  operation: Operation;
  hasContent: boolean;
  canSteer: boolean;
  onSteer(task: Task, key: string): Promise<void>;
  onStop(): void;
}

function QueueRow({task, text, invoke, operation}: Pick<Props,"invoke"|"operation"> & {
  task: Task; text: string;
}) {
  const tr = useLanguage();
  const [edit, setEdit] = useState<{key:string; text:string} | null>(null);
  const { queue } = task;
  if (!queue) return null;
  const target = { taskId:task.id, chatId:task.chatId, key:queue.key };
  const { busy, run } = operation;
  return <li>
    {edit ? <div className="turn-edit">
      <textarea autoFocus value={edit.text} disabled={busy} aria-label={tr("编辑排队消息", "Edit queued message")}
        onChange={event => setEdit({...edit, text:event.target.value})}
        onKeyDown={event => { if (event.key === "Escape") setEdit(null); }}/>
      <button type="button" disabled={busy} onClick={() => setEdit(null)}>{tr("取消", "Cancel")}</button>
      <button type="button" disabled={busy || !edit.text.trim()} onClick={() => run(async () => {
        await invoke("controlQueue", {...target, key:edit.key, action:"edit", text:edit.text});
        setEdit(null);
      })}>{tr("保存修改", "Save changes")}</button>
    </div> : <>
      <span title={text}>{text}</span>
      {queue.paused && <button type="button" disabled={busy} onClick={() => run(() =>
        invoke("controlQueue", {...target, action:"resume"}))}><Play size={13}/>{tr("继续队列", "Resume queue")}</button>}
      {queue.editable && <button type="button" disabled={busy} aria-label={tr("编辑排队消息", "Edit queued message")}
        title={tr("编辑排队消息", "Edit queued message")} onClick={() => setEdit({key:queue.key,text})}><Pencil size={14}/></button>}
      <button type="button" disabled={busy} aria-label={tr("撤回排队消息", "Withdraw queued message")}
        title={tr("撤回排队消息", "Withdraw queued message")} onClick={() => run(() =>
          invoke("controlQueue", {...target, action:"withdraw"}))}><X size={15}/></button>
    </>}
  </li>;
}

export function TurnControls({ state, chatId, invoke, operation, hasContent, canSteer, onSteer, onStop }: Props) {
  const tr = useLanguage();
  const [receipt, setReceipt] = useState("");
  const tasks = state.tasks.filter(t => t.chatId === chatId);
  const live = tasks.find(t => t.status === "running" && t.steerKey);
  const queue = tasks.filter(t => t.queue);
  const paused = queue.some(t => t.queue?.paused);
  const key = live?.steerKey;
  useEffect(() => {
    if (!receipt) return;
    const timer = setTimeout(() => setReceipt(""), 5000);
    return () => clearTimeout(timer);
  }, [receipt]);
  const active = tasks.some(t => ["running","approval","queued"].includes(t.status));
  if (!queue.length && !receipt && !(hasContent && active))
    return null;
  const messages = new Map(state.messages.map(m => [m.id,m]));
  const stopLabel = queue.length ? tr("停止全部", "Stop all") : tr("停止", "Stop");
  return <section className="turn-controls" aria-label={tr("本轮与队列", "Current turn and queue")}>
    {queue.length > 0 && <>
      <div className="turn-queue-title"><ListOrdered size={15}/>
        {paused ? tr("上一轮失败，队列已暂停", "Previous turn failed. Queue paused.") : tr("等待执行", "Queued")}
        <span>{queue.length}</span>
      </div>
      <ol>{queue.map(task => <QueueRow key={task.id} task={task} invoke={invoke} operation={operation}
        text={messages.get(task.messageId)?.text ?? ""}/>)}</ol>
    </>}
    {receipt && <div role="status">{tr("已补充到本轮", "Delivered to this turn")}</div>}
    {active && hasContent && <div className="turn-choices">
      <span>{tr("发送将排到下一轮", "Send queues the next turn")}</span>
      {live && key && <button type="button" disabled={!canSteer || operation.busy}
        title={tr("仅补充文字，无法撤销已执行的操作", "Text only. Completed actions cannot be undone.")}
        onClick={() => operation.run(async () => {
          await onSteer(live, key);
          setReceipt(key);
        })}><MessageSquarePlus size={14}/>{tr("补充到本轮", "Add to current turn")}</button>}
      <button type="button" disabled={operation.busy} onClick={onStop}>{stopLabel}</button>
    </div>}
  </section>;
}
