import type { AnswerChoice, Attachment, Bot, BotItem, Invoke, ItemControls, QuestionHandle } from "./model.ts";
import React, { useCallback, useEffect, useRef, useState, useImperativeHandle } from "react";
import { ArrowUp, ChevronDown, ChevronUp, Paperclip, Plus, X } from "lucide-react";
import { useLanguage } from "./preferences";
import { IconButton, Notice, errorText } from "./ui";

interface ItemCommentProps extends ItemControls {
  ref: React.Ref<{choose: AnswerChoice}>;
  item: BotItem;
  bot: Bot;
  invoke: Invoke;
  index: number;
  siblings?: string[];
  questionRef: React.RefObject<QuestionHandle | null>;
}

const drafts = new Map<string, string>();

export function ItemCommentComposer({ref,item,bot,invoke,act,busy,index,siblings,onOpenItem,questionRef}: ItemCommentProps) {
  const t = useLanguage();
  const [text,setText] = useState(() => drafts.get(item.id) || "");
  const [files,setFiles] = useState<Attachment[]>([]);
  const [fileBusy,setFileBusy] = useState(true);
  const [error,setError] = useState("");
  const [sending,setSending] = useState(false);
  const [plain,setPlain] = useState(false);
  const submitLock = useRef(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const scope = "item:" + item.id;
  useEffect(() => {
    let alive = true;
    invoke("listAttachments",{scope}).then(rows => {if (alive) setFiles(rows);})
      .catch((error: unknown) => {if (alive) setError(errorText(error));})
      .finally(() => {if (alive) setFileBusy(false);});
    return () => {alive = false;};
  },[invoke,scope]);

  const edit = useCallback((value: string) => {
    if (value) drafts.set(item.id,value);
    else drafts.delete(item.id);
    setText(value);
  },[item.id]);
  async function changeFile(removeId?: string) {
    if (fileBusy || sending) return;
    setFileBusy(true); setError("");
    try {
      if (removeId) {
        await invoke("removeAttachment",{scope,id:removeId});
        setFiles(previous => previous.filter(file => file.id !== removeId));
      } else {
        const added = await invoke("pickAttachments",{scope});
        setFiles(previous => [...previous,...added]);
      }
    } catch (error) {setError(errorText(error));}
    finally {setFileBusy(false);}
  }
  useImperativeHandle(ref,(): {choose: AnswerChoice} => ({
    async choose(words,editFirst,submission,attachmentIds,asComment=false) {
      if (submitLock.current || busy) return;
      if (editFirst) { setPlain(asComment); edit(words); textRef.current?.focus(); return; }
      submitLock.current = true;
      setSending(true);
      try { return await act("botItemComment",{id:bot.id,itemId:item.id,version:item.version,text:words,...(attachmentIds && {attachmentIds}),...(submission && {submission})}); }
      finally { submitLock.current = false; setSending(false); }
    }
  }),[busy,act,item.id,item.version,bot.id,edit]);
  function openSibling(position: number) {
    const id = siblings?.[position];
    if (id) onOpenItem(id, siblings);
  }
  const replying = item.askId && (item.storedStatus || item.status) === "needs_you";
  const disabled = busy || fileBusy || sending || (!text.trim() && !files.length);
  async function submit() {
    if (disabled || submitLock.current) return;
    if (replying && !plain && item.questions?.length > 1 && text.trim() && questionRef.current) {
      if (await questionRef.current.type(text.trim(),files.map(file => file.id))) { edit(""); setFiles([]); }
      return;
    }
    submitLock.current = true;
    setSending(true);
    try {
      if (await act("botItemComment",{id:bot.id,itemId:item.id,text:text.trim(),...(replying && item.askId && {askId:item.askId,plain}),attachmentIds:files.map(file => file.id)})) {
        edit(""); setFiles([]);
      }
    } finally {submitLock.current = false; setSending(false);}
  }
  return <footer className="item-footer"><Notice>{error}</Notice>
    <form className="item-comment-box" onSubmit={event => {event.preventDefault(); submit();}}>
      {files.length > 0 && <div className="item-draft-files">{files.map(file => <span key={file.id}><Paperclip size={11}/>
        <span title={file.name}>{file.name}</span>
        <IconButton icon={X} disabled={fileBusy || sending} label={t("移除附件","Remove attachment") + " " + file.name}
          onClick={() => changeFile(file.id)}/></span>)}</div>}
      {replying && <button type="button" className="item-comment-mode" onClick={() => setPlain(!plain)}
        title={plain ? t("切换为答复问题","Switch to answering") : t("切换为普通评论","Switch to commenting")}>
        {plain ? t("仅评论","Comment only") : t("答复问题","Answer the question")}</button>}
      <textarea ref={textRef} rows={2} value={text} disabled={sending} aria-label={t("添加评论","Add comment")}
        placeholder={t("添加评论…","Add a comment…")} onChange={event => edit(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
            event.preventDefault(); submit();
          }
        }}/>
      <div className="item-comment-tools">
        <IconButton icon={Plus} disabled={fileBusy || sending} label={t("添加附件","Attach files")} onClick={() => changeFile()}/>
        {siblings && index >= 0 && <><span className="item-position">{index+1} / {siblings.length}</span>
          <IconButton icon={ChevronUp} disabled={index === 0} label={t("上一个事项","Previous item")}
            onClick={() => openSibling(index - 1)}/>
          <IconButton icon={ChevronDown} disabled={index === siblings.length-1} label={t("下一个事项","Next item")}
            onClick={() => openSibling(index + 1)}/></>}
        <button type="submit" className="item-send" disabled={disabled} aria-label={t("发送评论","Send comment")}
          title={t("发送评论","Send comment")}><ArrowUp size={17}/></button>
      </div>
    </form></footer>;
}
