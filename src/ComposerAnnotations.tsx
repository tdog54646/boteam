import type { Annotation } from "./model.ts";
import React, { useEffect, useId, useRef, useState } from "react";
import { MessageSquareText, Pencil, Trash2, X } from "lucide-react";
import { IconButton } from "./ui";
import { AttachmentPreview } from "./AttachmentPreview";
import { useLanguage } from "./preferences";
import "./composer-annotations.css";

interface AnnotationProps {
  annotations: Annotation[];
  scope: string;
  onChange: React.Dispatch<React.SetStateAction<Annotation[]>>;
  onRemove: (items: Annotation[]) => void;
  disabled: boolean;
}

export function ComposerAnnotations({ annotations, scope, onChange, onRemove, disabled }: AnnotationProps) {
  const tr = useLanguage();
  const region = useId();
  const root = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLButtonElement>(null);
  const [hover, setHover] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const visible = open || hover;
  const count = annotations.length;
  const label = tr(count + " 条注释", count + (count === 1 ? " annotation" : " annotations"));

  function close() {
    setHover(false);
    setOpen(false);
    setEditing(null);
  }
  useEffect(() => {
    if (!visible) return;
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) close();
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [visible]);

  function changeComment(id: string, comment: string) {
    onChange(previous => previous.map(item => item.id === id ? { ...item, comment } : item));
  }
  return <div className="composer-annotations" ref={root}
    onPointerEnter={event => { if (event.pointerType === "mouse") setHover(true); }}
    onPointerLeave={() => setHover(false)}
    onKeyDown={event => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
        chip.current?.focus();
      }
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}>
    <div className="composer-annotations-chip">
      <button ref={chip} type="button" aria-expanded={visible} aria-controls={region}
        onClick={() => { setHover(false); setOpen(!open); }}>
        <MessageSquareText size={14} aria-hidden="true" />{label}
      </button>
      <IconButton icon={X} label={tr("移除所有注释", "Remove all annotations")}
        disabled={disabled} onClick={() => onRemove(annotations)} />
    </div>
    {visible && <div id={region} className="composer-annotations-popover" role="group" aria-label={label}>
      <ol>{annotations.map((item, index) => <li key={item.id}>
        <span aria-hidden="true" className="annotation-index">{index + 1}.</span>
        <div className="annotation-entry">
          <small>{item.source}{item.locator && " · " + item.locator}</small>
          {item.imageId && <AttachmentPreview scope={scope} annotation
            file={{ id: item.imageId, name: tr("所选区域", "Selected region"), kind: "file" }} />}
          {item.text && <blockquote>{item.text}</blockquote>}
          {editing === item.id ? <textarea rows={2} autoFocus maxLength={200000} aria-label={tr("用户评论", "Comment")}
            placeholder={tr("添加可选评论…", "Add an optional comment…")} value={item.comment || ""}
            disabled={disabled} onChange={event => changeComment(item.id, event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                setEditing(null);
                chip.current?.focus();
              }
            }} /> : item.comment && <p>{item.comment}</p>}
        </div>
        <div className="annotation-entry-actions">
          <IconButton icon={Pencil} label={tr("编辑注释 ", "Edit annotation ") + (index + 1)}
            disabled={disabled} onClick={() => { setOpen(true); setEditing(item.id); }} />
          <IconButton icon={Trash2} label={tr("删除注释 ", "Delete annotation ") + (index + 1)}
            disabled={disabled} onClick={() => onRemove([item])} />
        </div>
      </li>)}</ol>
    </div>}
  </div>;
}
