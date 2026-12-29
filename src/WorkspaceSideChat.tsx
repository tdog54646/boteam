import { usePanel } from "./workspace/useQuery";
import type { Invoke, Annotation, CommandCall, Participant, PickId, SideChat } from "./model.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, MessageSquare, Square, X } from "lucide-react";
import { NativeQuestions } from "./Conversation";
import { AttachmentPreview } from "./AttachmentPreview";
import { getComposerDraft, maxDraftTextLength, setComposerDraft, subscribeComposerDraft } from "./composerDrafts";
import { MarkdownContent } from "./MarkdownContent";
import { useLanguage } from "./preferences";
import { Button, errorText, IconButton, Spinner } from "./ui";
import "./workspace-side-chat.css";

import type { ComposerDraft } from "./composerDrafts.ts";
import type { PanelCall, PanelTab, OpenPanel, SideAction } from "./panels.ts";
interface SideChatProps {
  tab: PanelTab;
  chatId: string;
  bots: Participant[];
  thread?: SideChat;
  invoke: Invoke;
  revision?: number;
  active: boolean;
  call: PanelCall;
  open: OpenPanel;
  chooseBot: PickId;
}

export const sideChatDraftScope = (parentId: string,botId: string | undefined) => "panel-side/" + parentId + "/" + encodeURIComponent(String(botId));

export function WorkspaceSideChat({ tab, chatId, bots, thread:header, active, call, open, chooseBot, invoke, revision }: SideChatProps) {
  const [visibleCount,setVisibleCount] = useState(1);
  const anchor = useRef<{height:number;top:number} | null>(null);
  const side = usePanel(invoke,revision!==undefined && header ? {kind:"side",chatId:header.chatId,parentId:chatId,
    botId:header.botId,accountId:header.accountId} : null,revision ?? 0,visibleCount);
  const thread = revision!==undefined ? side.data?.thread : header;
  const tr = useLanguage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const locked = useRef(false);
  const byTask = useMemo(()=>new Map(thread?.tasks.map(t=>[t.id,t])),[thread]);
  const task = thread?.tasks.findLast(item => ["queued", "running", "approval"].includes(item.status));
  const scope = sideChatDraftScope(chatId,tab.botId);
  const [draft,setDraft] = useState<ComposerDraft | null | undefined>(() => getComposerDraft(scope));
  const requestId = useRef(crypto.randomUUID());
  const pending = draft?.annotations || [];
  useEffect(() => subscribeComposerDraft(scope, updated => {
    requestId.current = crypto.randomUUID();
    setDraft(updated);
  }), [scope]);
  function writeDraft(value: Partial<ComposerDraft> | null) {
    setComposerDraft(scope,value);
    setDraft(getComposerDraft(scope));
    requestId.current = crypto.randomUUID();
  }
  function changeRecipient(id: string) {
    const destination = sideChatDraftScope(chatId,id);
    if (destination === scope) return;
    const saved = getComposerDraft(destination);
    const annotations = new Map([...(saved?.annotations || []),...pending].map(item => [item.id,item]));
    const text = [saved?.text, draft?.text].filter(Boolean).join("\n");
    if (!setComposerDraft(destination, {...saved, text, annotations: [...annotations.values()]})) {
      setError(tr("合并后超出消息长度限制，已保留两份草稿。", "These drafts exceed the message limit. Both are unchanged."));
      return;
    }
    writeDraft(null);
    chooseBot(id);
  }
  async function remove(item: Annotation) {
    if (item.imageId && !await act("discardAnnotationImage",{scope:chatId,id:item.imageId})) return;
    const previous = getComposerDraft(scope);
    writeDraft({...previous,annotations:previous?.annotations?.filter(entry => entry.id !== item.id)});
  }
  const bot = bots.find(item => item.id === tab.botId);
  const question = draft?.text || "";
  useEffect(() => {
    if (active) input.current?.focus({ preventScroll:true });
  }, [active,tab.focusSeq]);
  useLayoutEffect(() => {
    const log = scroll.current;
    if (!active || !log) return;
    if (anchor.current && thread && thread.messages.length>=visibleCount) {
      log.scrollTop = anchor.current.top + log.scrollHeight-anchor.current.height;
      anchor.current = null;
    } else if (follow.current) log.scrollTop = log.scrollHeight;
  }, [active,thread,visibleCount]);
  function earlier() {
    const log = scroll.current;
    if (!thread || !log) return;
    anchor.current = {height:log.scrollHeight,top:log.scrollTop};
    follow.current = false;
    setVisibleCount(thread.messages.length+1);
  }
  async function act(...[method, payload]: CommandCall<SideAction>) {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    setError("");
    try { await call(method,payload); return true; }
    catch (e) { setError(errorText(e)); return false; }
    finally { locked.current = false; setBusy(false); }
  }
  async function send() {
    if (side.loading || side.error || task || !bot || !question.trim() || locked.current) return;
    follow.current = true;
    if (await act("panelSideChatSend", {chatId, botId:bot.id, text:question, annotations:pending, requestId:requestId.current})) {
      const previous = getComposerDraft(scope);
      const submitted = new Set(pending.map(item => item.id));
      writeDraft({...previous, text:previous?.text === question ? "" : previous?.text,
        annotations:previous?.annotations?.filter(item => !submitted.has(item.id))});
      input.current?.focus();
    }
  }
  const request = task?.approval;
  return <div className="wp-side-chat">
    <header><MessageSquare size={15} aria-hidden="true" />
      {bots.length > 1 ? <select aria-label={tr("侧边聊天成员", "Side chat member")} value={tab.botId} disabled={busy}
        onChange={event => changeRecipient(event.target.value)}>{bots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select> : bot?.name}
    </header>
    <div ref={scroll} className="wp-side-log" role="log" aria-label={tr("侧边聊天消息", "Side chat messages")}
      onScroll={event => { const el=event.currentTarget; follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<72; }}>
      {side.error && <p className="wp-side-error" role="alert">{side.error}</p>}
      {side.loading ? <Spinner/> : !side.error && !thread?.messages.length && <div className="wp-side-empty">{tr("在这里追问，主聊天可以继续。", "Ask a follow-up while the main chat continues.")}</div>}
      {side.data?.next && <button type="button" className="text-btn" onClick={earlier}>
        {tr("查看更早的侧聊消息","Show earlier side messages")}
      </button>}
      {thread?.messages.map(message => {
        const job = message.taskId ? byTask.get(message.taskId) : undefined;
        if (message.author === "user") return <div key={message.id} className="wp-side-user">{message.text}
          {message.attachments?.map(file => <AttachmentPreview key={file.id} file={file} scope={thread.chatId}/>)}</div>;
        return <div key={message.id} className="wp-side-answer">
          {message.text && <MarkdownContent text={message.text}
            onOpenFile={(ref, event) => open({type:"file",...ref,allowWorkspaceAbsolute:true}, event)}
            onOpenUrl={url => open({type:"url",url})} />}
          {job && ["running","queued"].includes(job.status) && <span className="wp-side-status"><Spinner size={13}/>{tr("正在回复", "Replying")}</span>}
          {job?.error && <p className="wp-side-error" role="status">{job.error}</p>}
        </div>;
      })}
      {task && request && request.kind !== "dispatchFiles" && (request.kind === "questions" ? <NativeQuestions key={request.id} request={request} busy={busy}
        submit={answers => act("answerQuestions", {taskId:task.id,requestId:request.id,answers})} /> :
        <section className="approval"><strong>{request.title}</strong>{request.detail && <pre>{request.detail}</pre>}
          <div className="actions">{[false,true].map(allow => <Button key={String(allow)} disabled={busy} variant={allow ? "primary" : undefined}
            onClick={() => act("approve", {taskId:task.id,approvalId:request.id,allow})}>{allow ? tr("允许", "Allow") : tr("拒绝", "Deny")}</Button>)}</div></section>)}
    </div>
    {error && <p className="wp-side-error" role="alert">{error}</p>}
    <form className="wp-side-compose" onSubmit={event => { event.preventDefault(); void send(); }}>
      {!!pending.length && <div className="wp-side-excerpts">{pending.map(item => <div className="wp-side-excerpt" key={item.id}>
        {item.imageId && <AttachmentPreview annotation scope={chatId} file={{id:item.imageId,name:item.source,kind:"file"}}/>}
        <div><small>{[item.source,item.locator].filter(Boolean).join(" · ")}</small><blockquote title={item.text}>{item.text}</blockquote></div>
        <IconButton icon={X} label={tr("移除所选文本", "Remove selected text")} disabled={busy} onClick={() => void remove(item)}/>
      </div>)}</div>}
      <textarea ref={input} value={question} maxLength={maxDraftTextLength} disabled={busy} rows={2}
        aria-label={tr("侧边聊天问题", "Side chat question")} placeholder={tr("在侧边聊天中提问…", "Ask in side chat…")}
        onChange={event => writeDraft({...getComposerDraft(scope),text:event.target.value})}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault(); void send();
          }
        }} />
      <div className="wp-side-compose-actions">{task ? <IconButton icon={Square} disabled={busy} label={tr("停止侧边聊天回复", "Stop side chat reply")} onClick={() => act("cancel",{taskId:task.id})}/> :
        <button type="submit" className="icon-btn" aria-label={tr("发送侧边聊天问题", "Send side chat question")} disabled={!bot || !question.trim() || busy || side.loading || !!side.error}><ArrowUp size={16}/></button>}</div>
    </form>
  </div>;
}
