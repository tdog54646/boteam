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

export function switchReasonWords(reason:UsageLimit["reason"],tr:Translate) {
  switch (reason) {
    case "only": return tr("没有其他可切换的账户。可在设置中添加。","Add another account in Settings to switch.");
    case "paused": return tr("其他账户已暂停自动切换。","Automatic switching is paused for the other accounts.");
    case "sign-in": return tr("其他账户需要重新授权。","The other accounts need to sign in again.");
    case "spent": return tr("其他可用账户也已达到用量上限。","All other eligible accounts have reached their limits.");
    case "busy": return tr("其他账户正在更新，暂时无法切换。","Another account is being updated. Try switching again later.");
    case "billing": return tr("单独计费的连接仅支持手动切换。","Separately billed connections can only be switched manually.");
    case "profile": return tr("新会话已切换账户，此会话保留原登录。","New sessions use another account. This session keeps its original login.");
    default: return "";
  }
}
