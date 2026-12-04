import React from "react";
import { CircleCheck, CircleDot, CircleSlash } from "lucide-react";

const captions = {
  planned:["已计划","Planned"], working:["进行中","In progress"], waiting:["等待中","Waiting"],
  needs_you:["需要你","Needs you"], done:["已完成","Done"], canceled:["已取消","Canceled"],
  open:["待处理","Open"], stale:["长期无活动","Stale"],
};

export const stateLabel = (status,t) => t(...(captions[status] || [status,status]));

export function StatusMark({status, muted = false}) {
  const Icon = {done:CircleCheck,canceled:CircleSlash,open:CircleDot}[status];
  const className = "item-mark " + status + (muted ? " muted" : "");
  if (Icon) return <Icon size={11} strokeWidth={3} aria-hidden="true" className={className}/>;
  return <i aria-hidden="true" className={className}/>;
}
