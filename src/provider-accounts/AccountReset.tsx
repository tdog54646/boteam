import { useState } from "react";
import { ArrowUpRight, RotateCcw } from "lucide-react";
import type { CodexResetResult } from "../../shared/contracts/accounts.mts";
import type { Account, Invoke } from "../model";
import { usePreferences } from "../preferences";
import { Spinner } from "../ui";

interface Props {
  account: Account;
  invoke: Invoke;
  current: boolean;
  busy: boolean;
}

export function AccountReset({account, invoke, current, busy}: Props) {
  const {t, language} = usePreferences();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<CodexResetResult>();
  const [failedLink, setFailedLink] = useState(false);
  const codex = account.provider === "codex";
  const offer = result?.state === "offer" ? result : null;
  const note = () => {
    if (!result) return "";
    switch (result.state) {
      case "offer":
        if (!result.count) return t("暂时没有可用的重置次数。", "No resets available.");
        if (!result.proof) return t("当前用量尚未达到重置条件。", "Current usage does not qualify for a reset.");
        return "";
      case "cancelled": return t("已取消，未使用重置次数。", "Cancelled. No reset used.");
      case "reset": return t("已使用 1 次重置，用量可能稍后更新。", "Used one reset. Usage may take a moment to update.");
      case "alreadyRedeemed": return t("这次重置已完成，没有重复使用。", "This reset has already been applied.");
      case "unavailable": return t("此版本或账户未提供重置详情。", "Reset details are unavailable for this account or CLI version.");
      case "noCredit": return t("提供商未找到可用的重置次数。", "The provider found no available resets.");
      case "nothingToReset": return t("没有符合条件的额度，未使用重置次数。", "No eligible limit. No reset used.");
      case "stale": return t("账户或重置状态已变化，请刷新后再查看。", "The login or offer changed. Refresh and check again.");
      case "busy": return t("正在处理另一项重置。", "Another reset is in progress.");
      case "uncertain": return t("暂时无法确认结果，请先在官方用量页核对记录。", "Result unknown. Check the provider’s usage history before trying again.");
    }
  };
  async function check(proof?: string) {
    setPending(true);
    try { setResult(await invoke("codexReset",{accountId:account.id, language, proof})); }
    catch { setResult({state:proof ? "uncertain" : "unavailable"}); }
    finally { setPending(false); }
  }
  async function open() {
    setFailedLink(false);
    try {
      await invoke("openExternalLink", {url:codex ? "https://chatgpt.com/codex/settings/usage" : "https://claude.ai/settings/usage"});
    } catch { setFailedLink(true); }
  }
  const description=note();
  return <div className="pa-credits">
    {codex && current && <div className="pa-credit-line">
      {pending ? <Spinner size={14}/> : offer?.count ?
        <><span>{t("可用 "+offer.count+" 次重置",offer.count+" reset"+(offer.count===1?"":"s")+" available")}</span>
          {offer.expiresAt && <span>{t("最早到期 ","First expiry ")+new Date(offer.expiresAt).toLocaleString(language,
            {month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})}</span>}
          {offer.proof && <button type="button" disabled={busy} onClick={()=>void check(offer.proof)}>
            {t("使用 1 次重置","Use one reset")}</button>}
          <button type="button" disabled={busy} aria-label={t("刷新重置次数","Refresh resets")} onClick={()=>void check()}>
            <RotateCcw size={12}/></button></>
        : <button type="button" disabled={busy} onClick={()=>void check()}>{t("查看重置次数","Check resets")}</button>}
      {description && !pending && <span role="status">{description}</span>}
    </div>}
    <div className="pa-credit-line">
      <button className="pa-official" type="button" onClick={()=>void open()}>
        {codex ? t("Codex 官方用量页","Codex usage") : t("在 Claude 用量页查看或重置额度","View or reset usage on Claude")}
        <ArrowUpRight size={13}/>
      </button>
      <span>{failedLink ? t("无法打开用量页。","Could not open usage settings.") :
        t("请核对浏览器中的账户和工作区。","Check the login and workspace in your browser.")}</span>
    </div>
  </div>;
}
