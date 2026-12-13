import type { Translate, UsageLimit } from "./model.ts";
export function usageLimitWords(cut: UsageLimit,tr: Translate) {
  if (!cut?.resetsAt) return tr("订阅额度已用尽","Usage limit reached");
  const date = new Date(cut.resetsAt);
  const anotherDay = date.toDateString() !== new Date().toDateString();
  const time = date.toLocaleString(tr("zh-CN","en"), {
    ...(anotherDay && {month:"short",day:"numeric"}),hour:"numeric",minute:"2-digit",
  });
  return cut.automatic ? tr(`将于 ${time} 继续`,`Continues at ${time}`)
    : tr(`已达限额 · ${time} 重置`,`Hit limit · resets ${time}`);
}
