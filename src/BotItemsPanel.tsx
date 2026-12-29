import { usePanel } from "./workspace/useQuery";
import type { AnswerChoice, Bot, BotItem, Chat, CommandArgs, Invoke, ItemControls, ItemNavigation, ItemPatch, Labels, MarkdownLinks, NamedEntity, QuestionHandle, RendererState, Translate } from "./model.ts";
import { useFileMenu } from "./fileMenu";
import { BotItemQuestions } from "./BotItemQuestions";
import React, { useEffect, useMemo, useState, useRef } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft, BellRing, Check, ChevronDown, ChevronRight, Clock, ExternalLink, House,
  ListTodo, MessageSquare, Pencil, Plus, UserRound, X,
} from "lucide-react";
import { ActivityRow } from "./ActivityRow.tsx";
import type { ActivityLinks, InboxEntry } from "./inbox.ts";
import { changeItemSelection, defaultFolds, groupOf, groupOrder, homeItemGroups, isClosed, pickerStatuses, visibleGroupRows } from "./botItemGroups";
import { StatusMark, stateLabel } from "./BotItemStatus";
import { BotItemLinks } from "./BotItemLinks";
import { BotAvatar } from "./BotAvatar";
import { MarkdownContent } from "./MarkdownContent";
import { ItemCommentComposer } from "./ItemCommentComposer";
import { SourceAttachmentView } from "./SourceAttachmentView";
import { useLanguage } from "./preferences";
import { Button, IconButton, Modal, Notice, Spinner, errorText } from "./ui";
import "./bot-items.css";

import { isItemStatus } from "../shared/bot-item-status.mts";
import { booleanFlags, readStoredObject } from "./storedValues.ts";

interface ItemsHomeProps extends ItemControls {
  bot: Pick<Bot, "id" | "name" | "items">;
  members?: Bot[];
  chats?: Chat[];
  requests: InboxEntry[];
  openRequest: ActivityLinks["open"];
  needsYouOnly?: boolean;
  hidden?: boolean;
}
interface ItemDetailProps extends ItemControls, ItemNavigation {
  bot: Bot;
  snapshot: RendererState;
  invoke: Invoke;
  itemId: string;
  walkIds?: string[];
  navigationItems?: BotItem[];
  onBack: () => void;
}
interface EventHistoryProps {
  item: BotItem;
  bot: Bot;
  attachments: Map<string, NamedEntity>;
  onOpenAttachment: (file: NamedEntity) => void;
  markdownProps: MarkdownLinks;
  onChooseAnswer: AnswerChoice;
  busy: boolean;
  questionRef: React.RefObject<QuestionHandle | null>;
}

const emptyItems: BotItem[] = [];
const groupNames: Labels = {needs_you:["等我处理","Needs you"], followup:["交付待跟进","Delivery follow-up"], snoozed:["已暂缓","Snoozed"], closed:["已关闭","Closed"]};

function timeLabel(value: number, t: Translate) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return "";
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const locale = t("zh-CN","en-US");
  const time = date.toLocaleTimeString(locale,{hour:"numeric",minute:"2-digit"});
  if (date.toDateString() === today.toDateString()) return time;
  if (date.toDateString() === yesterday.toDateString()) return t("昨天","Yesterday") + " " + time;
  return date.toLocaleString(locale,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
}

function ageLabel(value: number, now: number, t: Translate) {
  const minutes = Math.floor((now - new Date(value).getTime()) / 60000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return t("刚刚","now");
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}

function SnoozeDialog({onClose,onSave}: {onClose: () => void, onSave: (time: number) => void}) {
  const t = useLanguage();
  const [custom,setCustom] = useState("");
  const now = new Date();
  function dateAt(days: number,hours: number) {
    return new Date(now.getFullYear(),now.getMonth(),now.getDate()+days,hours).getTime();
  }
  const late = now.getHours() >= 17;
  const later = late ? dateAt(0,now.getHours()+3+(now.getMinutes() ? 1 : 0)) : dateAt(0,18);
  const week = dateAt(7,9);
  const monday = dateAt((8-now.getDay())%7 || 7,9);
  const choices: [string, number][] = [
    [late ? t("3 小时后","In 3 hours") : t("今天晚些时候","Later today"),later],
    [t("明天","Tomorrow"),dateAt(1,9)], ...(monday === week ? [] : [[t("下周一","Next Monday"),monday] as [string, number]]), [t("一周后","In a week"),week],
  ];
  const when = new Date(custom).getTime();
  return createPortal(<Modal title={t("暂缓至","Snooze until")} onClose={onClose} className="item-snooze-dialog">
    {choices.map(([name,time]) => <button type="button" className="item-snooze-preset" key={time} onClick={() => onSave(time)}>
      {name}<small>{timeLabel(time,t)}</small></button>)}
    <form onSubmit={event => {event.preventDefault(); if (when > Date.now()) onSave(when);}}>
      <label>{t("自选时间","Choose date and time")}<input type="datetime-local" value={custom} onChange={event => setCustom(event.target.value)}/></label>
      <Button type="submit" disabled={!(when > Date.now())}>{t("暂缓","Snooze")}</Button>
    </form>
  </Modal>,document.body);
}

function WaitDialog({items, onClose, onSave, busy}: {items: BotItem[], onClose: () => void, onSave: (note: string) => void, busy: boolean}) {
  const t = useLanguage();
  const item = items.length === 1 ? items[0] : undefined;
  const [note,setNote] = useState(item?.waitNote || "");
  const title = item ? item.title : t(`这 ${items.length} 个事项`,`these ${items.length} items`);
  return createPortal(<Modal title={t(`${title}在等什么？`,`What is ${title} waiting on?`)} onClose={onClose} className="item-wait-dialog">
    <form onSubmit={event => {event.preventDefault(); if (note.trim() && !busy) onSave(note.trim());}}>
      <input data-autofocus value={note} maxLength={200} aria-label={t("等待原因","Waiting on")}
        onChange={event => setNote(event.target.value)} placeholder={t("待办在等什么","Waiting on")}/>
      <div><Button onClick={onClose}>{t("取消","Cancel")}</Button>
        <Button type="submit" disabled={busy || !note.trim()}>{t("设为等待中","Set waiting")}</Button></div>
    </form>
  </Modal>,document.body);
}

function loadFolds(key: string): Record<string, boolean> {
  return {...defaultFolds, ...booleanFlags(readStoredObject(key))};
}

export function BotItemsHome({bot,members,chats,requests,openRequest,needsYouOnly=false,onOpenItem,act,busy,hidden}: ItemsHomeProps) {
  const t = useLanguage();
  const cacheKey = "boteam.item-groups." + bot.id;
  const [folded,setFolded] = useState(() => loadFolds(cacheKey));
  const [expanded,setExpanded] = useState<Record<string, boolean>>({});
  const [selected,setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [snoozing,setSnoozing] = useState<BotItem[] | null>(null);
  const [waiting,setWaiting] = useState<BotItem[] | null>(null);
  const [cancelStale,setCancelStale] = useState(false);
  const [now,setNow] = useState(Date.now);
  const [seenAt] = useState(() => {
    try { return Number(localStorage.getItem(cacheKey + ".seen")) || 0; }
    catch { return 0; }
  });
  const items = bot.items || emptyItems;
  const owners = useMemo(() => new Map(members?.map(member => [member.id,member])),[members]);
  const locations = useMemo(() => new Map(chats?.map(chat => [chat.id,chat])),[chats]);
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (!event.key || event.key === cacheKey) setFolded(loadFolds(cacheKey)); };
    window.addEventListener("storage",sync);
    return () => window.removeEventListener("storage",sync);
  },[cacheKey]);
  useEffect(() => {
    if (hidden || (!items.length && !requests.length)) return;
    const timer = setInterval(() => setNow(Date.now()),30000);
    if (items.length) {
      const last = items.reduce((max,item) => Math.max(max,item.updatedAt),seenAt);
      try { localStorage.setItem(cacheKey + ".seen", String(last)); } catch {}
    }
    return () => clearInterval(timer);
  },[items,cacheKey,hidden,seenAt,requests.length]);
  const groups = useMemo(() => homeItemGroups(items,now,seenAt,needsYouOnly), [items,now,needsYouOnly,seenAt]);
  const needsCount = requests.length + (groups.get("needs_you")?.length ?? 0);
  const ordered = groupOrder.flatMap(key => groups.get(key) || []);
  const checkedItems = ordered.filter(item => selected.has(item.id));
  function toggleGroup(key: string) {
    const next = {...loadFolds(cacheKey), [key]:!folded[key]};
    setFolded(next);
    try { localStorage.setItem(cacheKey, JSON.stringify(next)); } catch {}
  }
  function select(item: BotItem,range: boolean) {
    setSelected(changeItemSelection(selected,ordered,item.id,anchor.current,range,!selected.has(item.id)));
    anchor.current = item.id;
  }
  async function update(rows: BotItem[],patch: ItemPatch) {
    const byOwner = Map.groupBy(rows,item => item.botId || bot.id);
    for (const [id, entries] of byOwner) {
      const [first,...rest] = entries.map(item => ({itemId:item.id,version:item.version}));
      if (!first) continue;
      const change: CommandArgs<"botSetItem"> = rest.length
        ? {id,items:[first,...rest],...patch} : {id,...first,...patch};
      if (!await act("botSetItem",change)) return;
      setSelected(previous => new Set([...previous].filter(id => !entries.some(item => item.id === id))));
    }
    setWaiting(null); setSnoozing(null); setCancelStale(false);
  }
  function move(value: string) {
    const open = checkedItems.filter(item => !isClosed(item));
    if (value === "waiting") setWaiting(checkedItems);
    else if (value === "snooze") setSnoozing(open);
    else if (value === "unsnooze") update(open.filter(item => item.snoozedUntil != null && item.snoozedUntil > now),{snoozedUntil:null});
    else if (isItemStatus(value)) update(checkedItems,{status:value});
  }
  return <section className="item-groups" aria-label={t("事项","Items")} onKeyDown={event => {
    if (event.key === "Escape") setSelected(new Set());
  }}>
    {!items.length && !needsCount ? <div className="item-all-clear"><ListTodo size={20}/>
      <strong>{t("还没有事项","No items yet")}</strong>
      <span>{t(`当 ${bot.name} 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么。`,
        `When ${bot.name} takes on work for you, you’ll see what it’s doing and what it needs from you here.`)}</span>
    </div> : !needsCount && !groups.has("followup") && <p className="item-no-action">{t("暂无事项需要你","Nothing needs you")}</p>}
    {groupOrder.filter(key => groups.has(key) || (key === "needs_you" && needsCount > 0)).map(key => {
      const rows = groups.get(key) || emptyItems;
      const visible = visibleGroupRows(rows,expanded[key] || key === "needs_you" || key === "followup");
      return <section className={'item-group ' + key} key={key}>
        <div className="item-group-heading"><button type="button" className="item-group-toggle" aria-expanded={!folded[key]}
          onClick={() => toggleGroup(key)}>
          {folded[key] ? <ChevronRight size={14}/> : <ChevronDown size={14}/>}
          {groupNames[key] ? t(...groupNames[key]) : stateLabel(key,t)}
          {key === "needs_you" ? <small>{needsCount}</small> : folded[key] && <small>{rows.length}</small>}
        </button>
        {key === "stale" && <button type="button" disabled={busy} className="item-group-action"
          onClick={() => setCancelStale(true)}>{t("全部取消","Cancel all")}</button>}</div>
        {key === "stale" && cancelStale && <div className="item-stale-confirm">
          <span>{t(`取消这 ${rows.length} 个长期无活动的事项？`,`Cancel ${rows.length} stale items?`)}</span>
          <Button onClick={() => setCancelStale(false)}>{t("保留","Keep")}</Button>
          <Button disabled={busy} onClick={() => update(rows,{status:"canceled",reason:t("长期无活动","No recent activity")})}>{t("取消事项","Cancel items")}</Button>
        </div>}
        {key === "needs_you" && !folded[key] && requests.map(request =>
          <ActivityRow key={request.key} entry={request} now={now} open={openRequest} context={members ? "group" : "bot"}/>)}
        {!folded[key] && visible.map(item => {
          const status = item.storedStatus || item.status;
          const chosen = selected.has(item.id);
          const owner = owners.get(item.botId);
          const chat = locations.get(item.chatId);
          const place = chat?.homeBotId ? t("主聊天","Main chat") : chat?.name;
          return <div key={item.id} className={"item-home-row" + (chosen ? " chosen" : "")}>
            <label className={"item-select-row" + (checkedItems.length ? " selecting" : "")}>
              <StatusMark status={key === "followup" ? key : status} muted={key === "stale" || key === "snoozed"}/>
              <input type="checkbox" checked={chosen} aria-label={t("选择","Select") + " " + item.title}
                onChange={event => select(item,"shiftKey" in event.nativeEvent && Boolean(event.nativeEvent.shiftKey))}/>
            </label>
            <button type="button" className="item-open" title={[owner?.name,place,item.waitNote || item.ask || item.title].filter(Boolean).join(" · ")} onClick={() => onOpenItem(item.id,rows.map(row => row.id))}>
              {owner && <BotAvatar bot={owner} size={16}/>}
              <span className="item-number">#{item.number}</span><span className="item-row-title">{item.delivery?.needsReview ? <strong>{t("需复核","Recheck")} · </strong> :
                item.delivery?.reportDue ? <strong>{t("待回报","Report due")} · </strong> : null}{item.title}</span>
            </button>
            <small className="item-age" title={timeLabel(key === "snoozed" ? item.snoozedUntil! : item.updatedAt,t)}>
              {key === "snoozed" ? timeLabel(item.snoozedUntil!,t) : ageLabel(item.updatedAt,now,t)}</small>
            {!isClosed(item) && !checkedItems.length && <div className="item-row-actions">
              <IconButton icon={Check} label={t("完成","Complete")} disabled={busy} onClick={() => update([item],{status:"done"})}/>
              <IconButton icon={key === "snoozed" ? BellRing : Clock} disabled={busy}
                label={key === "snoozed" ? t("取消暂缓","Unsnooze") : t("暂缓","Snooze")}
                onClick={() => key === "snoozed" ? update([item],{snoozedUntil:null}) : setSnoozing([item])}/>
              <IconButton icon={X} label={t("取消事项","Cancel item")} disabled={busy} onClick={() => update([item],{status:"canceled"})}/>
            </div>}
          </div>;
        })}
        {!folded[key] && rows.length > visible.length && <button type="button" className="item-more" onClick={() => setExpanded({...expanded,[key]:true})}>
          {t(`再显示 ${rows.length-visible.length} 项`,`Show ${rows.length-visible.length} more`)}</button>}
      </section>;
    })}
    {checkedItems.length > 0 && <div className="item-selection">
      <strong>{t(`已选 ${checkedItems.length} 项`,`${checkedItems.length} selected`)}</strong>
      <select aria-label={t("移动所选事项","Move selected items")} value="" disabled={busy} onChange={event => move(event.target.value)}>
        <option value="" disabled>{t("移至","Move to")}</option>
        {pickerStatuses.map(key => <option key={key} value={key}>{stateLabel(key,t)}{key === "waiting" ? "…" : ""}</option>)}
        {checkedItems.some(item => !isClosed(item)) && <option value="snooze">{t("暂缓…","Snooze…")}</option>}
        {checkedItems.some(item => !isClosed(item) && item.snoozedUntil != null && item.snoozedUntil > now) && <option value="unsnooze">{t("取消暂缓","Unsnooze")}</option>}
      </select>
      <IconButton icon={X} label={t("清除选择","Clear selection")} onClick={() => setSelected(new Set())}/>
    </div>}
    {snoozing && <SnoozeDialog onClose={() => setSnoozing(null)} onSave={until => update(snoozing,{snoozedUntil:until})}/>}
    {waiting && <WaitDialog items={waiting} busy={busy} onSave={waitNote => update(waiting,{status:"waiting",waitNote})} onClose={() => setWaiting(null)}/>}
  </section>;
}

const fieldLabels: Labels = {
  title:["标题","title"], description:["描述","description"], detail:["描述","description"],
  doneMeans:["完成标准","completion criteria"], waitNote:["等待原因","waiting on"], ask:["问题","question"], options:["选项","options"], status:["状态","status"], snoozedUntil:["暂缓至","snooze time"],
};

function EventHistory({item,bot,attachments,onOpenAttachment,markdownProps,onChooseAnswer,busy,questionRef}: EventHistoryProps) {
  const t = useLanguage();
  const events = item.activity || [];
  const answerHistory = new Map<string, string[]>();
  for (const event of events) {
    const change = event.changes.find(change => change.field === "answers");
    if (!change) continue;
    if (!answerHistory.has(change.askId)) answerHistory.set(change.askId,[]);
    for (const reply of change.after) answerHistory.get(change.askId)![reply.index] = reply.words;
  }
  const latest = events.findLast(event => event.changes.some(change => change.field === "questions"));
  const liveAsk = (item.storedStatus || item.status) === "needs_you" && item.ask
    ? events.findLast(event => event.actor !== "user" && event.kind === "comment" && event.text === item.ask &&
      event.changes.some(change => change.field === "options")) : null;
  return <div className="item-activity"><h3>{t("活动","Activity")}</h3>
    {item.questionsUnavailable && <p role="status">{t("无法读取事项问题。请让 Bot 重新提问，或更改事项状态。", "The question could not be read. Ask the Bot to submit it again or change the item status.")}</p>}
    <ol>{events.map(event => {
      const user = event.actor === "user";
      const name = user ? t("你","You") : event.actor==="usage_limit" ? "BoTeam" : bot.name;
      const time = <time dateTime={new Date(event.createdAt).toJSON() ?? undefined}>{timeLabel(event.createdAt,t)}</time>;
      const questions = event.changes.find(change => change.field === "questions")?.after;
      if (event.changes.some(change => change.field === "answers") && !event.attachmentIds.length) return null;
      if (event.kind === "comment") return <li id={"item-event-" + event.id} className="item-comment-card" key={event.id}>
        {user ? <span className="item-user-face"><UserRound size={13}/></span> : <BotAvatar bot={bot} size={20}/>}
        <div className="item-comment-copy"><header><strong>{name}</strong>{time}</header>
          {!questions && event.text && <MarkdownContent text={event.text} {...markdownProps}/>}
          {questions && <BotItemQuestions ref={item.askId === event.id ? questionRef : undefined} askId={event.id} questions={questions} live={item.askId === event.id} busy={busy}
            ended={latest?.id === event.id ? "skipped" : "replaced"} answers={answerHistory.get(event.id) || []}
            onShowLive={() => document.getElementById("item-event-" + latest?.id)?.scrollIntoView({block:"nearest"})}
            onChoose={onChooseAnswer}/>}
          {!questions && liveAsk?.id === event.id && item.options?.length > 0 && <div className="item-answers">
            {item.options.map(option => <button type="button" key={option} disabled={busy}
              onClick={event => onChooseAnswer(option,event.altKey || event.shiftKey)}>{option}</button>)}</div>}
          {event.attachmentIds.map(id => <button type="button" className="item-attachment-link" key={id}
            onClick={() => onOpenAttachment({id,name:attachments.get(id)?.name || t("附件","Attachment")})}>
            {attachments.get(id)?.name || t("附件","Attachment")}</button>)}
        </div></li>;
      const modified = event.kind === "edited" && event.changes.length > 0;
      const next = event.changes.find(change => change.field === "status")?.after;
      const status = typeof next === "string" ? next : undefined;
      const snooze = event.changes.find(change => change.field === "snoozedUntil")?.after;
      const icon = event.kind === "created" ? <Plus size={13}/> : modified ? <Pencil size={12}/> :
        event.kind === "status" ? <StatusMark status={status}/> : <Clock size={12}/>;
      const summary: Record<string, string> = {created:t("添加了此事项","added this item"),status:status ?
        t("将此事项标记为","marked this item as ") + stateLabel(status,t) : t("更改了状态","changed the status"),
        snoozed:t("暂缓了此事项","snoozed this item") + (typeof snooze === "number" && snooze ? " · " + timeLabel(snooze,t) : ""),
        unsnoozed:t("取消了暂缓","unsnoozed this item"),edited:t("更改了此事项","edited this item")};
      return <li className="item-event" key={event.id}><span className="item-event-icon">{icon}</span>
        <div className="item-event-text">{modified ? event.changes.map(change => <details key={change.field}>
          <summary><b>{name}</b> {t("更改了","changed")}“{t(...(fieldLabels[change.field] || [change.field,change.field]))}” <ChevronRight size={12}/></summary>
          <div className="item-change"><del>{String(change.before || "—")}</del><ins>{String(change.after || "—")}</ins></div>
        </details>) : <><b>{name}</b> {summary[event.kind] || event.text}{event.kind === "status" && event.text && <div className="item-status-note">{event.text}</div>}</>}</div>{time}</li>;
    })}</ol>
  </div>;
}

export function BotItemDetail({itemId,walkIds,navigationItems,bot,snapshot,invoke,act,busy,onBack,onOpenItem,onOpenChat,onOpenItemResource}: ItemDetailProps) {
  const t = useLanguage();
  const fileMenu = useFileMenu(invoke);
  const summary = bot.items?.find(item => item.id === itemId);
  const [loaded,setLoaded] = useState<BotItem | null>(null);
  const [loadError,setLoadError] = useState("");
  const [attempt,setAttempt] = useState(0);
  const [attachment,setAttachment] = useState<NamedEntity | null>(null);
  const [waiting,setWaiting] = useState(false);
  const composerRef = useRef<{choose: AnswerChoice}>(null);
  const questionRef = useRef<QuestionHandle>(null);
  const item = summary?.activity ? summary : loaded;
  const version = summary?.version;
  const hasHistory = Boolean(summary?.activity);
  useEffect(() => {
    if (hasHistory) return;
    let active = true;
    setLoadError("");
    invoke("botItemDetail",{id:bot.id,itemId}).then(value => {if (active) setLoaded(value);})
      .catch((error: unknown) => {if (active) setLoadError(errorText(error));});
    return () => {active = false;};
  },[bot.id,itemId,version,hasHistory,invoke,attempt]);
  const chat = snapshot.chats.find(chat => chat.id === item?.chatId);
  const chatLabel = chat?.homeBotId === bot.id || item?.chatId === bot.homeChatId ? t("主聊天","Main chat")
    : chat?.name || t("聊天","Chat");
  const evidence = usePanel(invoke,snapshot.view && item?.chatId ? {kind:"files",chatId:item.chatId} : null,snapshot.revision);
  const attachments = useMemo(() => {
    if (snapshot.view) return new Map(evidence.data?.files.map(f=>[f.id,f]));
    const files = new Map<string, NamedEntity>();
    for (const message of snapshot.messages) {
      if (message.chatId !== item?.chatId) continue;
      for (const file of message.attachments || []) files.set(file.id,file);
    }
    return files;
  },[snapshot.messages,item?.chatId,!!snapshot.view,evidence.data]);
  const now = Date.now();
  const [siblings,setSiblings] = useState(walkIds);
  if (!siblings && item) {
    const groups = homeItemGroups(navigationItems ?? bot.items ?? [],now,Infinity,false);
    const group = [...groups.values()].find(rows => rows.some(row => row.id === itemId));
    setSiblings(group?.map(other => other.id) ?? [itemId]);
  }
  const index = siblings?.indexOf(itemId) ?? -1;
  const back = <button type="button" className="item-back" onClick={attachment ? () => setAttachment(null) : onBack}>
    <ArrowLeft size={14}/>{attachment ? t("返回事项","Back to item") : t("主页","Home")}</button>;
  if (attachment && item) return <div className="item-file-view">{back}
    <SourceAttachmentView chatId={item.chatId} attachmentId={attachment.id} title={attachment.name} invoke={invoke}/></div>;
  if (!item) return <div className="item-detail">{back}{loadError ? <><Notice>{loadError}</Notice>
    <Button onClick={() => setAttempt(n => n+1)}>{t("重试","Retry")}</Button></> : <Spinner/>}</div>;
  const status = item.storedStatus || item.status;
  const followup = groupOf(item,now) === "followup";
  const markdownProps: MarkdownLinks = {
    onOpenFile:(ref, event) => {
      const file = {type:"file" as const,...ref,allowWorkspaceAbsolute:true,botId:bot.id};
      const preview = () => onOpenItemResource(item.chatId,file);
      if (event) fileMenu(event, {...file,chatId:item.chatId}, preview);
      else preview();
    },
    onOpenUrl:url => onOpenItemResource(item.chatId,{type:"url",url,botId:bot.id}),
    onOpenChatLink:url => act("openChatLink",{url}),
  };
  return <article className="item-detail" aria-label={t("事项详情","Item details")}>
    <header className="item-detail-header">{back}<h2><span>#{item.number}</span> {item.title}</h2>
      <div className="item-meta"><label className="item-status-select"><StatusMark status={followup ? "followup" : status}/>
        <span>{followup ? t("已结案，待跟进","Closed, follow-up due") : stateLabel(status,t)}</span><ChevronDown size={12}/>
        <select aria-label={t("事项状态","Item status")} disabled={busy} value={status}
          onChange={event => event.target.value === "waiting" ? setWaiting(true) :
            isItemStatus(event.target.value) && act("botSetItem",{id:bot.id,itemId,status:event.target.value,version:item.version})}>
          {(pickerStatuses.includes(status) ? pickerStatuses : [status,...pickerStatuses])
            .map(key => <option key={key} value={key}>{stateLabel(key,t)}{key === "waiting" ? "…" : ""}</option>)}
        </select></label>
        <span>{t("事项","Item")} {item.number} · {chatLabel} · {timeLabel(item.createdAt,t)}</span>
      </div></header>
    <div className="item-detail-scroll">
      {(item.description || item.detail) && <div className="item-description"><MarkdownContent text={item.description || item.detail} {...markdownProps}/></div>}
      <dl className="item-fields">
        {chat && <><dt>{t("聊天","Chat")}</dt><dd><button type="button" className="item-chat-link" onClick={() => onOpenChat(item.chatId)}>
          {chat.homeBotId === bot.id ? <House size={13}/> : <MessageSquare size={13}/>} {chatLabel} <ExternalLink size={12}/></button></dd></>}
        {item.delivery && <><dt>{t("交付核对","Delivery")}</dt><dd role="status">
          {item.delivery.needsReview ? <strong>{t("已结案，当前证据需复核","Closed, evidence needs review")}</strong> :
            item.delivery.reportDue ? t("本环节已验收，仍需向原负责人回报。可在下方评论要求补交结论。","Accepted locally. Ask in a comment to send the outstanding report.") :
            item.delivery.localComplete && item.delivery.goalComplete===false ? t("本环节已通过，整体交付仍待验收","Accepted locally, overall review pending") :
            item.delivery.complete && item.delivery.goalComplete ? t("整体交付已通过验收","Overall delivery accepted") :
            item.delivery.complete ? t("已通过验收","Accepted") :
            item.delivery.blockers.includes("handoff_pending") ? t("等待接管方交付","Waiting for the assignee") :
            item.delivery.active ? t("正在执行或等待外部结果","Running or waiting for an external result") :
            item.delivery.readyToClose ? t("等待负责人最终确认","Ready for final review") :
            t("仍有未满足的条件","Conditions remain unmet")}
          {item.delivery.closedBy && <span> · {item.delivery.closedBy==="user" ? t("主人结案","Closed by owner") : t("Bot 结案","Closed by bot")}</span>}
          {item.delivery.checkedAt && <span> · {timeLabel(item.delivery.checkedAt,t)}</span>}
        </dd></>}
        {item.commitments?.map(c=><React.Fragment key={c.criterion}>
          <dt>{c.reviewer==="user"?t("主人验收","Owner review"):t("负责人验收","Manager review")}</dt>
          <dd>{c.criterion}{c.source==="github" && <> · {c.pr} · {c.stopAt==="merge" ? t("已合并才通过","Merge required") : t("须可合并","Mergeable required")}</>}</dd>
        </React.Fragment>)}
        {item.doneMeans && <><dt>{t("完成标准","Completion criteria")}</dt><dd><MarkdownContent text={item.doneMeans} {...markdownProps}/></dd></>}
        {status === "waiting" && <><dt>{t("等待原因","Waiting on")}</dt><dd>{item.waitNote}
          <button type="button" className="item-text-action" disabled={busy} onClick={() => setWaiting(true)}>{t("编辑","Edit")}</button></dd></>}
        {item.snoozedUntil != null && item.snoozedUntil > now && <><dt>{t("暂缓至","Snoozed until")}</dt><dd>{timeLabel(item.snoozedUntil,t)}
          <button type="button" className="item-text-action" disabled={busy} onClick={() => act("botSetItem",
            {id:bot.id,itemId,snoozedUntil:null,version:item.version})}>{t("取消暂缓","Unsnooze")}</button></dd></>}
      </dl>
      <BotItemLinks links={item.links} onOpenChat={onOpenChat} onOpenUrl={markdownProps.onOpenUrl}/>
      {evidence.error && <Notice>{evidence.error}</Notice>}
      <EventHistory {...{item,bot,attachments,markdownProps,busy,questionRef}} onOpenAttachment={setAttachment} onChooseAnswer={(...args) => composerRef.current?.choose(...args)}/>
    </div>
    <ItemCommentComposer ref={composerRef} key={item.id} busy={busy || !!item.questionsUnavailable}
      {...{item,bot,invoke,act,index,siblings,onOpenItem,questionRef}}/>
    {waiting && <WaitDialog items={[item]} busy={busy} onClose={() => setWaiting(false)} onSave={async waitNote => {
      if (await act("botSetItem",{id:bot.id,itemId,status:"waiting",waitNote,version:item.version})) setWaiting(false);
    }}/>}
  </article>;
}
