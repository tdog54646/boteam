import type { Bot, Invoke, ItemNavigation, Suggestion } from "./model.ts";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, LoaderCircle, RefreshCw, X } from "lucide-react";
import { appendComposerDraft } from "./composerDrafts";
import { useLanguage } from "./preferences";
import { IconButton, Notice, errorText } from "./ui";
import "./bot-suggestions.css";

export function BotSuggestions({bot, hidden, reveal, invoke, onOpenChat, onOpenItemResource}: ItemNavigation & {bot: Bot, invoke: Invoke, hidden?: boolean, reveal?: boolean}) {
  const t = useLanguage();
  const foldKey = "boteam:bot-suggestions-fold:" + bot.id;
  const [open, setOpen] = useState(() => reveal || localStorage.getItem(foldKey) !== "closed");
  const [pending,setPending] = useState("");
  const [error,setError] = useState("");
  const lock = useRef(false);
  const section = useRef<HTMLElement>(null);
  const items = bot.suggestions || [];
  const unseenThrough = items.reduce((last,item) => item.seen ? last : Math.max(last,item.createdAt),0);
  const looking = pending === "botRunPatrol" || bot.patrolRunning;
  const expanded = open;
  useEffect(() => {
    if (!hidden && expanded && unseenThrough) {
      invoke("botSuggestionsSeen",{id:bot.id,through:unseenThrough}).catch((e: unknown) => setError(errorText(e)));
    }
  },[bot.id,expanded,hidden,invoke,unseenThrough]);
  useEffect(() => {
    if (reveal && !hidden) {
      setOpen(true);
      section.current?.scrollIntoView({block:"nearest"});
    }
  },[reveal,hidden]);
  async function act(...[method, item]: ["botRunPatrol"] | ["botStartSuggestion" | "botDismissSuggestion", Suggestion]) {
    if (lock.current) return;
    lock.current = true;
    setPending(method); setError("");
    try {
      if (method === "botStartSuggestion") {
        const result = await invoke(method,{id:bot.id,suggestionId:item.id});
        appendComposerDraft(result.chatId,result.ask);
        onOpenChat(result.chatId);
      } else if (method === "botDismissSuggestion") await invoke(method,{id:bot.id,suggestionId:item.id});
      else await invoke(method,{id:bot.id});
    } catch (e) { setError(errorText(e)); }
    finally { lock.current = false; setPending(""); }
  }
  async function openResource(item: Suggestion) {
    if (!item.link) return;
    try {
      const chatId = bot.homeChatId || await invoke("botHome",{id:bot.id});
      onOpenItemResource(chatId,{type:"url",url:item.link,botId:bot.id});
    } catch (e) { setError(errorText(e)); }
  }
  if (!items.length && !looking && !error) return null;
  return <section ref={section} className="bot-suggestions" aria-label={t("建议","Suggestions")}>
    <div className="bot-suggestions-heading">
      <button type="button" className="item-group-toggle" aria-expanded={expanded}
        onClick={() => { setOpen(!expanded); localStorage.setItem(foldKey,expanded ? "closed" : "open"); }}>
        {expanded ? <ChevronDown size={13}/> : <ChevronRight size={13}/>} {t("建议","Suggestions")}
        {!expanded && <small>{items.length}</small>}
      </button>
      <IconButton icon={looking ? LoaderCircle : RefreshCw} className={looking ? "looking" : ""}
        label={looking ? t("正在巡视","Looking around") : t("立即巡视","Look now")}
        disabled={!!pending || !!bot.patrolRunning || bot.paused} onClick={() => act("botRunPatrol")}/>
    </div>
    <Notice>{error}</Notice>
    {expanded && <ul>{items.map(item => <li key={item.id}>
      {item.link ? <button type="button" className="bot-suggestion-label" title={item.title+"\n"+item.why+"\n"+item.link}
        onClick={() => openResource(item)}>
        <ExternalLink size={13}/><span>{item.title}</span></button> :
        <span className="bot-suggestion-label" title={item.title+"\n"+item.why}><span>{item.title}</span></span>}
      <div className="bot-suggestion-actions">
        <button type="button" className="bot-suggestion-start" disabled={!!pending || bot.paused}
          onClick={() => act("botStartSuggestion",item)}>{t("开始","Start")}</button>
        <IconButton icon={X} label={t("忽略建议","Dismiss suggestion")} disabled={!!pending}
          onClick={() => act("botDismissSuggestion",item)}/>
      </div>
    </li>)}</ul>}
  </section>;
}
