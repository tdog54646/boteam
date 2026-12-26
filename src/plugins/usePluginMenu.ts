import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { PluginMenu, PluginOffer, PluginText } from "../../shared/contracts/plugins.mts";
import type { Invoke, Participant, RendererState, Session, ShowError } from "../model.ts";
import { useLanguage } from "../preferences.tsx";
import { errorText } from "../ui.tsx";
import { getComposerDraft, latestDraft } from "../composerDrafts.ts";
import type { DraftEditor } from "../composer/useDraftEditor.ts";
import { pluginInsertion } from "./insertion.ts";

interface Options {
  session:Session; chatId?:string; members:Participant[]; bot?:Participant; state:RendererState;
  invoke:Invoke; editor:DraftEditor; showMenu:boolean; busy:boolean; setError:ShowError;
}
type Menu = {key:string; entries:PluginMenu[]};
type OpenMenu = Menu & {start:number; end:number; saved:ReturnType<typeof getComposerDraft>};
interface Undo {
  scope:string; saved:ReturnType<typeof getComposerDraft>; before:DraftEditor["input"]; start:number; end:number;
}

export function usePluginMenu({session,chatId,members,bot,state,invoke,editor,showMenu,busy,setError}:Options) {
  const t = useLanguage();
  const {scope,input,edit,textarea} = editor;
  const botId = bot?.id;
  const key = JSON.stringify([scope,session.id,chatId,botId,bot?.accountId,bot?.paused,state.pluginRevision]);
  const [chosen,choose] = useState<{scope:string; name:PluginText; tool:PluginOffer}>();
  const selected = chosen?.scope===scope ? chosen : undefined;
  useLayoutEffect(()=>{if (chosen && !selected) choose(undefined);},[chosen,selected]);
  const [menu,setMenu] = useState<Menu>();
  const [open,setOpen] = useState<OpenMenu>();
  const [undo,setUndo] = useState<Undo>();
  const composing = useRef(false);
  const current = useRef<OpenMenu | undefined>(undefined);
  const eligible = !!state.pluginRevision && !session.channelBotId && !bot?.paused &&
    (session.kind==="direct" || (session.kind==="group" && !!chatId));
  const active = eligible && open?.key===key ? open : undefined;
  useLayoutEffect(()=>{
    current.current = active;
    if (open && !active) setOpen(undefined);
    return ()=>{ current.current=undefined; };
  },[active,open]);
  useEffect(()=>{
    if (!eligible || !showMenu || !botId) { setMenu(undefined); return; }
    let live = true;
    invoke("pluginContributions",{botId,chatId:chatId ?? null}).then(entries=>{
      if (live) setMenu({key,entries});
    }).catch(reason=>{ if (live) setError(errorText(reason)); });
    return ()=>{live=false;};
  },[eligible,showMenu,key,invoke,botId,chatId,setError]);
  const stale = t("草稿或选区已变化，请重新打开插件。","The draft or selection changed. Reopen the plugin.");
  function show() {
    const el = textarea.current;
    const saved = getComposerDraft(scope);
    if (!el || !menu || menu.key!==key || composing.current || busy || saved!==latestDraft(scope) || el.value!==input.text) {
      setError(stale);
      return;
    }
    setOpen({...menu,start:el.selectionStart,end:el.selectionEnd,saved});
  }
  function insert(value:string, apply:boolean) {
    const el = textarea.current;
    if (!active || current.current!==active || !el || !el.isConnected || composing.current || busy ||
        active.saved!==latestDraft(scope) || input.text!==el.value || el.selectionStart!==active.start ||
        el.selectionEnd!==active.end) return stale;
    const change = pluginInsertion({session,members,state,input,start:active.start,end:active.end},value);
    if (change==="stale") return stale;
    if (change==="length") return t("插入后超出消息长度限制。","The result would exceed the message length limit.");
    if (change==="routing") return t("这次插入会影响命令、派工或提及。请调整文字或选区。","This edit affects a command, delegation or mention. Adjust the draft or selection.");
    if (apply) {
      edit(change.patch,change.caret);
      setUndo({scope,before:input,saved:getComposerDraft(scope),start:active.start,end:active.end});
      setOpen(undefined);
    }
    return "";
  }
  function useForTurn(entry:PluginMenu) {
    if (!active || current.current!==active || !entry.tool || !chatId || busy || !active.entries.includes(entry)) return;
    choose({scope,name:entry.name,tool:entry.tool});
    setOpen(undefined);
    requestAnimationFrame(()=>textarea.current?.focus());
  }
  const canUndo = undo && undo.scope===scope && getComposerDraft(scope)===undo.saved;
  useEffect(()=>{ if (undo && !canUndo) setUndo(undefined); },[canUndo,undo]);
  function restore() {
    if (!undo || !canUndo || composing.current || busy || undo.saved!==latestDraft(scope)) return;
    const {text,botMentions} = undo.before;
    edit({text,botMentions},undo.end);
    setUndo(undefined);
    const node = textarea.current;
    requestAnimationFrame(()=>{
      if (node && node===textarea.current && node.value===text) node.setSelectionRange(undo.start,undo.end);
    });
  }
  return {
    composing, active, insert, close:()=>setOpen(undefined), useForTurn, selected,
    removeTool:()=>choose(value=>value===selected?undefined:value),
    show:!busy && eligible && menu?.key===key && menu.entries.length ? show : undefined,
    undo:canUndo ? restore : undefined,
  };
}
