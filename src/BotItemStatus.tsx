import type { Labels, Translate } from "./model.ts";
import { CircleCheck, CircleDot, CircleSlash } from "lucide-react";

const captions: Labels = {
  planned:["已计划","Planned"], working:["进行中","In progress"], waiting:["等待中","Waiting"],
  needs_you:["需要你","Needs you"], done:["已完成","Done"], canceled:["已取消","Canceled"],
  open:["待处理","Open"], stale:["长期无活动","Stale"],
};

export const stateLabel = (status: string,t: Translate) => t(...(captions[status] || [status,status]));

export function StatusMark({status, muted = false}: {status?: string, muted?: boolean}) {
  const Icon = status === "done" ? CircleCheck : status === "canceled" ? CircleSlash : status === "open" ? CircleDot : undefined;
  const className = "item-mark " + status + (muted ? " muted" : "");
  if (Icon) return <Icon size={11} strokeWidth={3} aria-hidden="true" className={className}/>;
  return <i aria-hidden="true" className={className}/>;
}
