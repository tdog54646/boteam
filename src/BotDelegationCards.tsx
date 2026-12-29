import type { OpenChat, Task, Translate, WorkerProgress } from "./model.ts";
import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, CircleHelp, Pause, Send, X } from "lucide-react";
import { DispatchFiles } from "./DispatchFiles.tsx";
import { BotAvatar } from "./BotAvatar";
import { BotWorkingIndicator } from "./BotWorkingIndicator";
import { delegationStatusLabel, delegationWorkStatus } from "./botDelegationViews";
import { dispatchModeLabel } from "./botDispatchDraft";
import { useLanguage } from "./preferences";
import { ProviderIcon, providerName } from "./ui";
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

type ShowMemberDelivery = (item: DelegationView) => void;

function OutgoingReceipt({ item, onOpenTask, onDelivery }: {item: DelegationView, onOpenTask?: OpenChat, onDelivery: ShowMemberDelivery}) {
  const tr = useLanguage();
  const [open, setOpen] = useDisclosure("sent:" + item.childTaskId, false);
  const id = useId();
  const name = item.targetName || tr("已归档 Bot", "Archived bot");
  const [lead, tail] = item.mode === "handoff" && item.handoffAccepted === 0
    ? [tr("已请求", "Asked"), tr("接管", "to take over")] : assignedWords(item.mode, tr);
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
    {open && <DispatchFiles files={item.files} />}
    {open && !!item.deliveryTree && <button type="button" className="text-btn delegation-delivery"
      onClick={() => onDelivery(item)}>{tr("查看交付", "View delivery")}</button>}
    {open && <Preview id={id} disclosureKey={"result:" + item.childTaskId}>
      {(status !== "done" || !answer) && <small className="delegation-preview-status">{statusLabel}
        {!answer && item.instruction && " · " + tr("派工说明", "Assignment")}
      </small>}
      {item.selectionReason && <small className="delegation-preview-status">
        {tr("选人理由", "Reason for selection")} · {item.selectionReason}
      </small>}
      {problem && <div className="delegation-problem">{problem}</div>}
      {answer && answer !== problem && <div>{answer}</div>}
      {!answer && item.instruction && <div>{item.instruction}</div>}
    </Preview>}
  </li>;
}

export function BotDelegationCards({ work, onOpenTask, onDelivery }: {work?: DelegationView[], onOpenTask?: OpenChat, onDelivery: ShowMemberDelivery}) {
  const tr = useLanguage();
  if (!work?.length) return null;
  return <ul className="delegation-outgoing" aria-label={tr("派工记录", "Delegations")}>
    {work.map(item => <OutgoingReceipt key={item.childTaskId} item={item} onOpenTask={onOpenTask} onDelivery={onDelivery}/>)}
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
    {open && <DispatchFiles files={work.files} />}
    {open && <Preview id={id} disclosureKey={"brief:" + work.childTaskId}>
      {body}
      {work.failureReason && <div className="delegation-problem">{work.failureReason}</div>}
    </Preview>}
  </div>;
}

function WorkerStep({job, onDelivery}: {job: WorkerProgress; onDelivery: (job:WorkerProgress)=>void}) {
  const tr = useLanguage();
  const [open,setOpen] = useDisclosure("worker:" + job.id,false);
  const region = useId();
  const action = job.mode === "review" ? tr("评审","Review") : job.mode === "implement" ? tr("实现","Implement")
    : job.mode === "verify" ? tr("验证","Verify") : tr("调查","Investigate");
  const states: Record<string,string> = {
    pending:tr("等待执行","Pending"), queued:tr("已排队","Queued"), running:tr("执行中","Running"),
    waiting:tr("等待子任务","Waiting for subtasks"), resuming:tr("等待续办","Resuming"),
    asking:tr("等待答复","Awaiting reply"), answering:tr("答疑中","Answering"), approval:tr("等待批准","Needs approval"),
    succeeded:tr("已完成","Completed"), failed:tr("失败","Failed"), blocked:tr("已阻塞","Blocked"), cancelled:tr("已停止","Stopped"),
  };
  const status = states[job.status] || tr("状态未知","Unknown status");
  const name = job.reviewer || (job.provider ? providerName(job.provider) : "Worker");
  const label = name + " · " + action + " · " + job.key;
  const mark = job.status === "blocked" ? "failed" : job.status === "pending" ? "queued" : job.status;
  return <li data-status={job.status}>
    <div className="delegation-event-row" data-open={open}>
      <button type="button" className="delegation-disclosure" aria-expanded={open} aria-label={label+" · "+status}
        aria-controls={open ? region : undefined} onClick={()=>setOpen(!open)}/>
      <span className="delegation-event-icon" aria-hidden="true">
        <ProviderIcon provider={job.provider} size="small"/><StateMark status={mark}/>
      </span>
      <span className="delegation-heading">
        <span className="delegation-name">{name} · {action}</span>
        <span className="delegation-subject">{job.key} · {job.task}</span>
      </span>
      <span className="delegation-event-controls">
        <small>{status}</small><ChevronRight className="delegation-chevron" size={14} aria-hidden="true"/>
      </span>
    </div>
    {job.mode === "implement" && job.cwd && <button type="button" className="text-btn delegation-delivery"
      onClick={() => onDelivery(job)}>{tr("查看交付", "View delivery")}</button>}
    {open && <Preview disclosureKey={"worker-detail:"+job.id} id={region}>
      <small className="delegation-preview-status">{tr("第 "+job.depth+" 层","Depth "+job.depth)} · {job.key} · {
        job.reused ? tr("沿用会话","Resumed session") : tr("独立会话","Separate session")}</small>
      <div>{job.task}</div>
      {!!job.dependsOn.length && <div>{tr("依赖","Depends on")} · {job.dependsOn.join(tr("、",", "))}</div>}
      {job.acceptance && <div>{tr("验收条件","Acceptance criteria")} · {job.acceptance}</div>}
      {job.cwd && <div>{tr("工作目录","Working directory")} · {job.cwd}</div>}
      {job.branch && <div>{tr("分支","Branch")} · {job.branch}</div>}
      {job.version && <div>{tr("产物版本","Artifact version")} · {job.version.slice(0,12)}</div>}
      {job.result && <div className={mark==="failed" ? "delegation-problem" : undefined}>{job.result}</div>}
    </Preview>}
  </li>;
}

export function ManagedWorkerCards({plan, busy, stop, onDelivery}: {onDelivery:(job:WorkerProgress)=>void; plan:NonNullable<Task["workers"]>; busy:boolean; stop:()=>void}) {
  const tr = useLanguage();
  const active = ["waiting","active","returning"].includes(plan.state);
  const title = tr("受管 Worker","Managed workers");
  return <section className="worker-plan" aria-label={title}>
    <div className="worker-plan-heading">
      <strong>{title} · {plan.jobs.length}</strong>
      {plan.state==="returning" && <span>{tr("正在汇总","Summarizing")}</span>}
      {active && <button type="button" className="text-btn task-stop" onClick={stop} disabled={busy}>
        {tr("停止本次协作","Stop this collaboration")}
      </button>}
    </div>
    <ul className="delegation-outgoing">
      {plan.jobs.map(job=><WorkerStep job={job} key={job.id} onDelivery={onDelivery}/>)}
    </ul>
    {plan.delivery && ["failed","interrupted"].includes(plan.delivery) &&
      <p className="delegation-problem">{tr("协调者未能送达汇总。","The coordinator could not deliver the summary.")}</p>}
  </section>;
}
