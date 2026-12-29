import { ArrowUpRight, Check, ChevronRight, CircleAlert, ClipboardCheck, MessageCircleQuestion, Paperclip, ShieldCheck, UserPlus } from "lucide-react";
import type { ActivityLinks, InboxEntry } from "./inbox.ts";
import type { Translate } from "./model.ts";
import { usePreferences } from "./preferences.tsx";

const icons = { dispatchFiles: Paperclip, questions: MessageCircleQuestion, approval: ShieldCheck, item: ClipboardCheck, review: ClipboardCheck,
  access: UserPlus, done: Check, failed: CircleAlert };

export function activityLabels(t: Translate) {
  return {
    dispatchFiles: t("移交附件", "Share files"), questions: t("待回答", "Answer"), approval: t("待审批", "Approve"), item: t("待回应", "Respond"),
    review: t("待验收", "Review"), access: t("配对申请", "Pairing"), done: t("已完成", "Completed"), failed: t("失败", "Failed"),
  };
}

export function activitySource(entry: InboxEntry, t: Translate, context?: "bot" | "group") {
  if (context === "group") return entry.bot;
  const chat = entry.home ? t("主聊天", "Main chat") : entry.chat;
  if (context === "bot") return chat;
  const location = entry.home ? [entry.bot, chat] : [chat, entry.bot];
  return [entry.project, ...location].filter(Boolean).join(" · ");
}

function when(entry: InboxEntry, now: number, t: Translate) {
  if (!entry.at) return "";
  const diff = entry.kind === "access" ? entry.at - now : now - entry.at;
  const minutes = Math.max(0, Math.floor(diff / 60000));
  const duration = minutes < 1 ? t("不到 1 分钟", "under 1 min")
    : minutes < 60 ? t(minutes + " 分钟", minutes + " min")
    : minutes < 1440 ? t(Math.floor(minutes / 60) + " 小时", Math.floor(minutes / 60) + " hr")
    : t(Math.floor(minutes / 1440) + " 天", Math.floor(minutes / 1440) + " d");
  if (entry.kind === "access") return t(duration + "后过期", "Expires in " + duration);
  if (entry.kind === "done" || entry.kind === "failed") return t(duration + "前", duration + " ago");
  return t(minutes < 1 ? "等待不足 1 分钟" : "已等待 " + duration, "Waiting " + duration);
}

export function ActivityRow({ entry, now, open, context }: {
  entry: InboxEntry; now: number; open: ActivityLinks["open"]; context?: "bot" | "group";
}) {
  const { t, language } = usePreferences();
  const Icon = icons[entry.kind];
  const label = activityLabels(t)[entry.kind];
  const side = entry.target.type === "task" && entry.target.side;
  const title = entry.title || (side ? t("侧边聊天", "Side chat") : entry.chat || label);
  const place = activitySource(entry,t,context);
  const time = <time title={entry.at ? new Date(entry.at).toLocaleString(language) : ""}>{when(entry,now,t)}</time>;
  return context ? <button type="button" className="item-request" data-kind={entry.kind} onClick={() => open(entry.target)}>
    <Icon size={15} aria-hidden/>
    <span><strong>{title}</strong><small>{label}{place && " · " + place} · {time}</small></span>
    <ChevronRight size={14} aria-hidden/>
  </button> : <button type="button" data-kind={entry.kind} onClick={() => open(entry.target)}>
    <span className="inbox-kind"><Icon size={16} aria-hidden/>{label}</span>
    <span className="inbox-copy">
      <strong>{title}</strong>
      {entry.detail && entry.title !== entry.detail && <span>{entry.detail}</span>}
      <small>{place}</small>
    </span>
    {time}
    <ArrowUpRight size={15} aria-hidden/>
  </button>;
}
