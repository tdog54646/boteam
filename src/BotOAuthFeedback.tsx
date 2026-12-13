import type { Translate } from "./model.ts";
import { Check, X } from "lucide-react";
import { Spinner, errorText } from "./ui";

export function ConnectorOutcomeBadge({kind}: { kind: string }) {
  const Mark=kind === "done" ? Check : X;
  return <span aria-hidden className="connector-outcome-badge">
    {kind === "waiting" ? <Spinner size={14}/> : <Mark size={16} strokeWidth={3}/>}
  </span>;
}

export function authMessage(error: unknown,t: Translate) {
  const message=errorText(error);
  if (/未授予|access_denied/i.test(message)) return t("未授予访问权限。","Access wasn’t allowed.");
  if (/登录已取消或超时/.test(message)) return t(message,"Sign-in was cancelled or timed out.");
  if (/timeout|timed out/i.test(message)) return t("请求超时，请重试。","The request timed out. Try again.");
  if (/Failed to open|Unable to open|无法打开.*浏览器/i.test(message)) return t("无法打开授权页。请检查默认浏览器设置后重试。","Couldn’t open the sign-in page. Check your default browser settings and try again.");
  if (/无法确认 MCP 服务器/.test(message)) return t(message,"The MCP server couldn’t be verified. Check the address and network, then try again.");
  if (/fetch failed|EAI_AGAIN|ENOTFOUND|ECONNREFUSED/i.test(message)) return t("无法连接服务器，请检查网络后重试。","Couldn’t reach the server. Check the network and try again.");
  if (/服务授权未完成/.test(message)) return t(message,"Authorization did not finish. Check the service settings and try again.");
  if (/回调地址与本次登录不匹配/.test(message)) return t(message,"This callback doesn't match your sign-in. Paste the full address from the browser.");
  return message;
}
