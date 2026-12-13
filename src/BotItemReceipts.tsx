import type { Bot, BotItem, ItemActivity } from "./model.ts";
import { ListChecks } from "lucide-react";
import { StatusMark, stateLabel } from "./BotItemStatus";
import { useLanguage } from "./preferences";
import "./bot-item-receipts.css";

interface ItemReceipt {item: BotItem, event: ItemActivity, bot: Bot}
export type OpenReceipt = (botId: string, itemId: string) => void;

export function chatItemReceipts(bots: Bot[], chatId: string) {
  const tasks = new Map<string, ItemReceipt[]>();
  const comments = new Map<string, ItemReceipt>();
  for (const bot of bots) {
    for (const item of bot.items || []) {
      if (item.chatId !== chatId) continue;
      for (const event of item.activity || []) {
        const receipt = { item, event, bot };
        if (event.actor === "user") {
          if (event.kind === "comment" && event.messageId) comments.set(event.messageId, receipt);
        } else if (event.taskId) {
          const entries = tasks.get(event.taskId) || [];
          entries.push(receipt);
          tasks.set(event.taskId, entries);
        }
      }
    }
  }
  for (const entries of tasks.values()) entries.sort((a, b) => a.event.createdAt - b.event.createdAt);
  return { tasks, comments };
}

function ItemChip({ receipt, onOpen }: {receipt: ItemReceipt, onOpen: OpenReceipt}) {
  const t = useLanguage();
  const { item, event, bot } = receipt;
  const status = event.status || item.status;
  const title = event.title || item.title;
  return <button type="button" className="chat-item-chip" disabled={bot.archived}
    aria-label={t("查看事项", "View item") + " #" + item.number + " " + title} title={"#" + item.number + " " + title}
    onClick={() => onOpen(bot.id, item.id)}>
    <StatusMark status={status}/>
    <span>{title}</span>
  </button>;
}

export function ItemCommentLabel({ receipt, onOpen }: {receipt?: ItemReceipt, onOpen: OpenReceipt}) {
  const t = useLanguage();
  if (!receipt) return null;
  return <div className="chat-item-address"><ItemChip receipt={receipt} onOpen={onOpen} />
    <span>· {t("致", "To")} {receipt.bot.name}</span></div>;
}

export function BotItemReceipts({ entries, onOpen }: {entries?: ItemReceipt[], onOpen: OpenReceipt}) {
  const t = useLanguage();
  if (!entries?.length) return null;
  const verbs: Record<string, string> = {
    created: t("添加了", "Added"), edited: t("更新了", "Updated"), comment: t("评论了", "Commented on"),
    snoozed: t("搁置了", "Snoozed"), unsnoozed: t("恢复了", "Unsnoozed"), status: t("更新了", "Updated"),
  };
  return <div className="chat-item-receipts">{entries.map(receipt => {
    const { event } = receipt;
    return <div className="chat-item-receipt" key={event.id}>
      <ListChecks size={15} aria-hidden="true" /><span>{event.kind === "status" ? t("将","Marked") : verbs[event.kind] || verbs.edited}</span>
      <ItemChip receipt={receipt} onOpen={onOpen} />
      {event.kind === "status" && <span>{t("标记为","as ")}{stateLabel(event.status,t)}</span>}
    </div>;
  })}</div>;
}
