import type { Message, ShowError, Timer } from "./model.ts";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useLanguage } from "./preferences";
import { Button, errorText, Notice } from "./ui";

interface SentMessageEditorProps {
  message: Message;
  hasLater: boolean;
  disabled: boolean;
  onCancel: () => void;
  onSend: (text: string) => Promise<unknown>;
}

export function MessageCopyButton({ text, reply = false, onError }: {text: string, reply?: boolean, onError?: ShowError}) {
  const tr = useLanguage();
  const [copied, setCopied] = useState(false);
  const timer = useRef<Timer | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    try {
      await window.boteam.invoke("copyMessageText", { text });
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch (error) {
      onError?.(errorText(error));
    }
  }

  const label = reply ? tr("复制回复", "Copy reply") : tr("复制消息", "Copy message");
  const confirmation = reply ? tr("已复制回复", "Reply copied") : tr("已复制消息", "Message copied");
  return (
    <button type="button" className="codex-action-icon" onClick={copy}
      aria-label={copied ? confirmation : label} title={copied ? tr("已复制", "Copied") : tr("复制", "Copy")}>
      {copied ? <Check size={13.5} /> : <Copy size={13.5} />}
    </button>
  );
}

export function SentMessageEditor({ message, hasLater, disabled, onCancel, onSend }: SentMessageEditorProps) {
  const tr = useLanguage();
  const input = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const suffix = message.annotationSuffix || "";
  const [text, setText] = useState(() => message.text.slice(0, message.text.length - suffix.length));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const empty = !text.trim() && !suffix && !message.attachments?.length;

  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    node.setSelectionRange(node.value.length, node.value.length);
    node.form?.scrollIntoView({ block: "nearest" });
  }, []);

  async function send(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current || disabled || empty) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      await onSend(text.trim());
    } catch (error) {
      sending.current = false;
      setBusy(false);
      setError(errorText(error));
      input.current?.focus({ preventScroll: true });
    }
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLFormElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    } else if (event.target === input.current && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) event.currentTarget.requestSubmit();
    }
  }

  return (
    <form className="user-bubble sent-message-editor" onSubmit={send} onKeyDown={onKeyDown}>
      <textarea ref={input} rows={1} maxLength={200000} aria-label={tr("编辑消息", "Edit message")}
        value={text} readOnly={busy} onChange={event => setText(event.target.value)} />
      {suffix && <div className="sent-annotation-context">{suffix.trimStart()}</div>}
      <Notice>{error}</Notice>
      <div className="sent-edit-actions">
        {hasLater && <small>{tr("发送后将移除这条消息之后的对话。", "Sending removes all messages after this one.")}</small>}
        <Button disabled={busy} onClick={onCancel}>{tr("取消", "Cancel")}</Button>
        <Button type="submit" variant="primary" disabled={disabled || empty} busy={busy}>{tr("发送", "Send")}</Button>
      </div>
    </form>
  );
}
