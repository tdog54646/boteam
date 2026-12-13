import type { AutomationSelection, Bot, Invoke, CommandResult, Translate } from "./model.ts";
import { ShareAutomationChoices } from './BotSharedAutomations';
import { useCallback, useEffect, useState } from "react";
import { Copy, Download, RefreshCw } from "lucide-react";
import { usePreferences } from "./preferences";
import { Button, errorText, Notice, providerName } from "./ui";

import { BotCloudSharing } from "./BotCloudSharing";

const documents = [["soul", "SOUL.md"], ["memory", "MEMORY.md"]] as const;

export function TemplatePreview({ files, t }: {files: Record<string, string>, t: Translate}) {
  return <div className="bot-template-preview">
    {documents.filter(([kind]) => Object.hasOwn(files, kind)).map(([kind, filename]) =>
      <details key={kind}><summary>{filename}</summary><pre>{files[kind] || t("空文件", "Empty file")}</pre></details>
    )}
  </div>;
}

export function BotSharing({ bot, provider, invoke }: {bot: Bot, provider?: string, invoke: Invoke}) {
  const { t, language } = usePreferences();
  const [source, setSource] = useState<CommandResult<"botFiles"> | null>(null);
  const [includeSoul, setIncludeSoul] = useState(true);
  const [includeMemory, setIncludeMemory] = useState(false);
  const [automationSelection,setAutomationSelection]=useState<AutomationSelection>({});
  const [revision, setRevision] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const reload = useCallback(() => setRevision(v => v + 1), []);
  useEffect(() => {
    let active = true;
    setSource(null);
    setError("");
    setStatus("");
    invoke("botFiles", {id:bot.id}).then(files => { if (active) setSource(files); })
      .catch((err: unknown) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [invoke, bot.id, revision]);
  async function share(method: "botShareCopy" | "botShareExport") {
    if (!source) return;
    setExporting(true);
    setError("");
    setStatus("");
    try {
      const saved = await invoke(method, {id:bot.id, revision:source.revision, includeSoul, includeMemory, automationSelection, language});
      if (saved) setStatus(method === "botShareCopy" ? t("已复制分享链接", "Share link copied") : t("已保存分享文件", "Share file saved"));
    } catch (err) { setError(errorText(err)); }
    finally { setExporting(false); }
  }
  return <section className="bot-sharing">
    <p className="bot-settings-note">{t("接收者可以在 BoTeam 中查看这份副本，再选择自己的账号创建 Bot。",
      "Recipients can preview this copy in BoTeam and create a bot with their own account.")}</p>
    <div className="bot-inset">
      <div className="bot-option"><div className="bot-option-content"><span className="bot-option-label">{bot.name}</span>
        <span className="bot-option-value">{providerName(provider)}</span></div></div>
      {documents.map(([key, filename]) => <label className="bot-option bot-share-choice" key={key}>
        <span className="bot-option-content"><span className="bot-option-label">{key === "soul" ? t("灵魂", "Soul") : t("记忆", "Memory")}</span>
          <span className="bot-option-value">{filename}</span></span>
        <input type="checkbox" checked={key === "soul" ? includeSoul : includeMemory} disabled={exporting}
          onChange={e => { (key === "soul" ? setIncludeSoul : setIncludeMemory)(e.target.checked); setStatus(""); }}/>
      </label>)}
    </div>
    <ShareAutomationChoices botId={bot.id} invoke={invoke} selection={automationSelection} update={setAutomationSelection} disabled={exporting} revision={revision}/>
    {source && <TemplatePreview t={t} files={{...(includeSoul && {soul:source.soul}), ...(includeMemory && {memory:source.memory})}}/>}
    <Notice>{error}</Notice>
    <div className="bot-share-actions">
      {error && <Button icon={RefreshCw} disabled={exporting} onClick={reload}>{t("重新读取", "Reload")}</Button>}
      <Button icon={Copy} disabled={!source || exporting} onClick={() => share("botShareCopy")}>{t("复制分享链接", "Copy share link")}</Button>
      <Button icon={Download} disabled={!source || exporting} onClick={() => share("botShareExport")}>{t("导出分享文件", "Export file")}</Button>
    </div>
    <BotCloudSharing key={bot.id} invoke={invoke} botId={bot.id} pictureRevision={bot.avatarRevision ?? 0} selection={source && {revision:source.revision,includeSoul,includeMemory,automationSelection}}/>
    {status && <p className="bot-settings-note" role="status">{status}</p>}
  </section>;
}
