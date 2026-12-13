import type { OpenChat, Translate } from "./model.ts";
import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, CircleHelp, Pause, Send, X } from "lucide-react";
import { BotAvatar } from "./BotAvatar";
import { BotWorkingIndicator } from "./BotWorkingIndicator";
import { delegationStatusLabel, delegationWorkStatus } from "./botDelegationViews";
import { dispatchModeLabel } from "./botDispatchDraft";
import { useLanguage } from "./preferences";
import { ProviderIcon } from "./ui";
import "./bot-delegation-cards.css";

import type { DelegationView } from "./botDelegationViews.ts";

const previewHeight = 86;
const disclosures = new Map<string, boolean>();

function useDisclosure(key: string, initial: boolean) {
  const [open, setOpen] = useState(() => disclosures.get(key) ?? initial);
  function change(next: boolean) {
    disclosures.delete(key);
    if (next !== initial) disclosures.set(key, next);
    if (disclosures.size > 512) disclosures.delete(disclosures.keys().next().value!);
    setOpen(next);
  }
  return [open, change] as const;
}

function EventTime({ value, tr }: {value?: string, tr: Translate}) {
  if (!value) return null;
  const date = new Date(value);
  if (!Number.isFinite(+date)) return null;
  const label = date.toLocaleTimeString(tr("zh-CN", "en"), {hour: "numeric", minute: "2-digit"});
  return <time dateTime={date.toISOString()}>{label}</time>;
}

// Use the rendered height so a narrow window, a large chat font or a later reply
// can turn a short note into a clipped one without guessing from character count.
function Preview({ children, disclosureKey, id }: {children: React.ReactNode, disclosureKey: string, id: string}) {
  const tr = useLanguage();
  const content = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const [cut, setCut] = useState(false);
  const [full, setFull] = useDisclosure(disclosureKey, false);
  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    const measure = () => setCut(node.getBoundingClientRect().height > previewHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return <div id={id} className="delegation-preview" style={{"--preview-height": previewHeight + "px"}}>
    <div id={bodyId} className="delegation-preview-clip" data-clipped={cut && !full}
      onFocusCapture={() => { if (cut && !full) setFull(true); }}>
      <div className="delegation-preview-copy" ref={content}>{children}</div>
    </div>
    {cut && <button className="delegation-preview-toggle" type="button" aria-expanded={full}
      aria-controls={bodyId} onClick={() => setFull(!full)}>
      {full ? tr("收起", "Show less") : tr("展开", "Show more")}
    </button>}
  </div>;
}

function assignedWords(mode: string, tr: Translate) {
  switch (mode) {
    case "handoff": return [tr("已由", "Handed over to"), tr("接管", "")];
    case "review": return [tr("已请", "Review assigned to"), tr("审查", "")];
    case "question": return [tr("已向", "Asked"), tr("咨询", "for advice")];
    default: return [tr("已交给", "Assigned to"), ""];
  }
}

function StateMark({ status }: {status: string}) {
  let mark: React.ReactNode;
  switch (status) {
    case "running": mark = <BotWorkingIndicator className="delegation-working-ring" />; break;
    case "queued": mark = <i className="delegation-queued-ring" />; break;
    case "approval": mark = <CircleHelp size={9} strokeWidth={3} />; break;
    case "failed": mark = <X size={8} strokeWidth={3} />; break;
    case "quota": case "waiting_parent": case "stopped": case "cancelled": case "interrupted": case "skipped":
      mark = <Pause size={8} strokeWidth={3} />; break;
    default: return null;
  }
  return <span className="delegation-state-mark" data-status={status} aria-hidden="true">{mark}</span>;
}

function OutgoingReceipt({ item, onOpenTask }: {item: DelegationView, onOpenTask?: OpenChat}) {
  const tr = useLanguage();
  const [open, setOpen] = useDisclosure("sent:" + item.childTaskId, false);
  const id = useId();
  const name = item.targetName || tr("已归档 Bot", "Archived bot");
  const [lead, tail] = assignedWords(item.mode, tr);
  const subject = item.instruction?.trim().split(/\r?\n/, 1)[0] || tr("任务", "Task");
  const label = [lead, name, tail].filter(Boolean).join(" ") + " · " + subject;
  const status = delegationWorkStatus(item);
  const statusLabel = delegationStatusLabel(status, tr);
  const problem = item.failureReason || item.deliveryError || item.resumeError;
  const answer = item.result;
  const canVisit = Boolean(onOpenTask && item.targetChat);
  return <li data-status={status}>
    <div className="delegation-event-row" data-open={open} title={label + " · " + statusLabel}>
      <button type="button" className="delegation-disclosure" title={label} aria-expanded={open}
        aria-controls={open ? id : undefined} aria-label={label + " · " + statusLabel}
        onClick={() => setOpen(!open)} />
      <span className="delegation-event-icon" role="img" aria-label={statusLabel}>
        <Send aria-hidden="true" size={14} /><StateMark status={status} />
      </span>
      <span className="delegation-heading">
        <span>{lead}</span>
        {canVisit ? <button type="button" className="delegation-target"
          title={tr("打开 " + name + " 的任务对话", "Open " + name + "'s task chat")}
          onClick={() => onOpenTask?.(item.childChatId, item.childTaskId)}>{name}</button>
          : <span className="delegation-name">{name}</span>}
        {tail && <span>{tail}</span>}
        <span className="delegation-subject">· {subject}</span>
      </span>
      <span className="delegation-event-controls">
        <ChevronRight className="delegation-chevron" size={14} aria-hidden="true" />
        <EventTime value={item.createdAt} tr={tr} />
      </span>
    </div>
    {open && <Preview id={id} disclosureKey={"result:" + item.childTaskId}>
      {(status !== "done" || !answer) && <small className="delegation-preview-status">{statusLabel}
        {!answer && item.instruction && " · " + tr("派工说明", "Assignment")}
      </small>}
      {problem && <div className="delegation-problem">{problem}</div>}
      {answer && answer !== problem && <div>{answer}</div>}
      {!answer && item.instruction && <div>{item.instruction}</div>}
    </Preview>}
  </li>;
}

export function BotDelegationCards({ work, onOpenTask }: {work?: DelegationView[], onOpenTask?: OpenChat}) {
  const tr = useLanguage();
  if (!work?.length) return null;
  return <ul className="delegation-outgoing" aria-label={tr("派工记录", "Delegations")}>
    {work.map(item => <OutgoingReceipt key={item.childTaskId} item={item} onOpenTask={onOpenTask} />)}
  </ul>;
}

export function BotDelegationAssignment({ work, onOpenTask, children }: {work: DelegationView, onOpenTask?: OpenChat, children?: React.ReactNode}) {
  const tr = useLanguage();
  const [open, setOpen] = useDisclosure("received:" + work.childTaskId, true);
  const id = useId();
  const source = work.sourceName || work.sourceChat?.name || tr("原对话", "Original chat");
  const recipient = work.targetName || tr("接单 Bot", "Assigned bot");
  const subject = work.instruction?.trim().split(/\r?\n/, 1)[0];
  const statusLabel = delegationStatusLabel(delegationWorkStatus(work), tr);
  const kind = dispatchModeLabel(work.mode || "task", tr);
  const label = [kind, source + " → " + recipient, statusLabel].join(" · ");
  const canVisit = Boolean(onOpenTask && work.sourceChat);
  const provider = work.sourceProvider || (work.sourceBotId?.startsWith("agent:") ? work.sourceBotId.slice(6) : undefined);
  const body = children || work.instruction;
  return <div className="delegation-assignment">
    <div className="delegation-event-row delegation-incoming-row" data-open={open}>
      <button type="button" className="delegation-disclosure delegation-assignment-toggle"
        aria-label={label} title={label} aria-expanded={open} aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)} />
      <span className="delegation-event-icon" aria-hidden="true">
        {work.sourceBotId && !work.sourceBotId.startsWith("agent:")
          ? <BotAvatar bot={{id: work.sourceBotId}} size={14} />
          : <ProviderIcon provider={provider} size="small" />}
      </span>
      <span className="delegation-heading">
        {canVisit ? <button type="button" className="delegation-source" aria-label={tr("回到来源", "Back to source")}
          title={tr("回到来源", "Back to source") + " · " + source}
          onClick={() => onOpenTask?.(work.sourceChatId, work.parentTaskId)}>{source}</button>
          : <span className="delegation-name">{source}</span>}
        {!open && subject && <span className="delegation-subject">{subject}</span>}
      </span>
      <span className="delegation-event-controls"><ChevronRight size={14} className="delegation-chevron" aria-hidden="true" /></span>
    </div>
    {open && <Preview id={id} disclosureKey={"brief:" + work.childTaskId}>
      {body}
      {work.failureReason && <div className="delegation-problem">{work.failureReason}</div>}
    </Preview>}
  </div>;
}
