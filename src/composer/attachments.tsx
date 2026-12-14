import React, { useEffect, useRef, useState } from "react";
import { File, Folder, Text, X } from "lucide-react";
import type { FileInput } from "../../shared/chat-commands.mts";
import { AttachmentPreview } from "../AttachmentPreview";
import { SketchDialog } from "../SketchDialog";
import { updateComposerAttachments } from "../composerDrafts";
import type { Attachment, Invoke, Translate } from "../model";
import type { useComposerOperation } from "./useComposerOperation";
import { useLanguage } from "../preferences";
import { Button, errorText, Modal, Notice } from "../ui";

const empty: Attachment[] = [];
type AttachmentMode = "editor" | "text" | "sketch";
interface LoadedFiles { scope: string; revision: string; files: Attachment[] }

async function fileInputs(files: File[], hasFolder: boolean, tr: Translate): Promise<FileInput[]> {
  if (hasFolder)
    throw new Error(tr("请通过加号菜单的「文件和文件夹」选择要附加的文件夹。", "Choose Files and folders in the plus menu to attach a folder."));
  const mib = 1024 * 1024;
  if (files.some(f => f.size > 32 * mib) || files.reduce((sum, f) => sum + f.size, 0) > 64 * mib)
    throw new Error(tr("文件较大，请使用加号菜单中的「添加文件」选择。", "Choose this large file using Add files in the plus menu."));
  return Promise.all(files.map(async file => ({
    name: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
  })));
}

interface AttachmentSource {
  scope: string;
  ids: string[];
  invoke: Invoke;
  enabled: boolean;
  operation: Pick<ReturnType<typeof useComposerOperation>, "isBusy" | "busy" | "setError">;
  closePopup: () => void;
}

export function useAttachments({ scope, ids, invoke, enabled, operation, closePopup }: AttachmentSource) {
  const tr = useLanguage();
  const { busy, isBusy, setError } = operation;
  const [loaded, setLoaded] = useState<LoadedFiles | null>(null);
  const [working, setWorking] = useState(false);
  const [dialog, setDialog] = useState<AttachmentMode | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const locked = useRef(false);
  // Text edits produce new draft snapshots, but only an ID change invalidates a list.
  const revision = JSON.stringify(ids);
  const ready = loaded?.scope === scope && loaded.revision === revision;
  const files = ready ? loaded.files : empty;
  const canPick = enabled && ready && !busy && !working;

  function publish(next: Attachment[]) {
    const nextIds = next.map(file => file.id);
    if (updateComposerAttachments(scope, ids, nextIds))
      setLoaded({ scope, revision: JSON.stringify(nextIds), files: next });
    else setLoaded(null);
  }
  useEffect(() => {
    if (working || ready) return;
    let current = true;
    invoke("listAttachments", { scope }).then(result => {
      if (current) publish(result);
    }).catch((e: unknown) => {
      if (!current) return;
      setError(errorText(e));
      // A failed read is not proof that the saved attachment list is empty.
      setLoaded({ scope, revision, files: empty });
    });
    return () => { current = false; };
  }, [scope, invoke, revision, ready, working, setError]);

  function onStart() {
    closePopup();
    setError("");
  }
  async function modify(change: () => Promise<Attachment[]>) {
    if (!canPick || locked.current || isBusy()) return false;
    locked.current = true;
    setWorking(true);
    onStart();
    try {
      publish(await change());
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      locked.current = false;
      setWorking(false);
    }
  }
  function pickFiles() {
    return modify(async () => [...files, ...await invoke("pickAttachments", { scope })]);
  }
  function remove(id: string) {
    return modify(async () => {
      await invoke("removeAttachment", { scope, id });
      return files.filter(file => file.id !== id);
    });
  }
  function importFiles(list: FileList, dropped = false, hasFolder = false) {
    const incoming = Array.from(list);
    return modify(async () => {
      if (dropped && window.boteam.dropAttachments) {
        const added = await window.boteam.dropAttachments(scope, incoming);
        if (added) return [...files, ...added];
      }
      const inputs = await fileInputs(incoming, hasFolder, tr);
      return [...files, ...await invoke("addAttachments", { scope, files: inputs })];
    });
  }
  const dropEvents: React.DOMAttributes<HTMLDivElement> = {
    onDragEnter(event) {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      dragDepth.current++;
      setDragging(true);
    },
    onDragOver(event) {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave() {
      if (--dragDepth.current <= 0) {
        dragDepth.current = 0;
        setDragging(false);
      }
    },
    onDrop(event) {
      dragDepth.current = 0;
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      const hasFolder = [...event.dataTransfer.items].some(item => item.webkitGetAsEntry?.()?.isDirectory);
      void importFiles(event.dataTransfer.files, true, hasFolder);
    },
    onPaste(event) {
      if (!event.clipboardData.files.length) return;
      event.preventDefault();
      void importFiles(event.clipboardData.files);
    },
  };
  function sent(hasRemainingFiles: boolean) {
    setLoaded(hasRemainingFiles ? null : { scope, revision: "[]", files: empty });
  }
  function open(mode: AttachmentMode) {
    onStart();
    setDialog(mode);
  }
  async function attach(create: () => Promise<FileInput>) {
    const added = await modify(async () =>
      [...files, ...await invoke("addAttachments", { scope, files: [await create()] })]);
    if (added) setDialog(null);
  }
  return {
    files, ready, canPick, working, isWorking: () => locked.current, dragging, dropEvents, remove, sent,
    tools: { onFiles: pickFiles, onEditor: () => open("editor"), onSnippet: () => open("text"), onSketch: () => open("sketch") },
    dialog, attach, close: () => { if (!working) setDialog(null); },
  };
}

interface ChipsProps {
  scope: string;
  files: Attachment[];
  disabled: boolean;
  remove: (id: string) => void;
}

export function AttachmentChips({ scope, files, disabled, remove }: ChipsProps) {
  const tr = useLanguage();
  if (!files.length) return null;
  return <div className="attachment-chips" aria-label={tr("待发送附件", "Attachments to send")}>
    {files.map(file => {
      const Icon = file.kind === "folder" ? Folder : file.kind === "text" ? Text : File;
      return <span key={file.id} title={file.name}>
        {file.kind === "file" && <AttachmentPreview scope={scope} file={file} />}
        <Icon size={14} />
        <span title={file.name}>{file.name}</span>
        {file.kind === "folder" && Number.isInteger(file.fileCount) && <small>
          {file.fileCount} {tr("个文件", " files")}
          {(file.skippedCount ?? 0) > 0
            ? tr(` · 已跳过 ${file.skippedCount} 项`, ` · Skipped ${file.skippedCount}`) : ""}
        </small>}
        <button type="button" disabled={disabled}
          aria-label={tr(`移除附件 ${file.name}`, `Remove attachment ${file.name}`)} onClick={() => remove(file.id)}>
          <X size={12} />
        </button>
      </span>;
    })}
  </div>;
}

interface DialogProps {
  mode: AttachmentMode;
  busy: boolean;
  error: string;
  onClose: () => void;
  attach: (create: () => Promise<FileInput>) => Promise<void>;
}

export function AttachmentDialog({ mode, busy, error, onClose, attach }: DialogProps) {
  const tr = useLanguage();
  const [text, setText] = useState("");
  if (mode === "sketch") return <SketchDialog busy={busy} error={error} onClose={onClose}
    onAdd={canvas => attach(async () => {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      if (!blob) throw new Error(tr("无法导出草图，请重试。", "Could not export the sketch. Try again."));
      return { name: tr("草图.png", "Sketch.png"), bytes: new Uint8Array(await blob.arrayBuffer()) };
    })}/>;
  const editor = mode === "editor";
  return <Modal title={editor ? tr("附加编辑器选区", "Attach editor selection") : tr("添加文本", "Add text")} onClose={onClose}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!text.trim()) return;
      const name = editor ? tr("编辑器选区.txt", "Editor selection.txt") : tr("添加的文本.txt", "Attached text.txt");
      void attach(async () => ({ name, text }));
    }}>
      <textarea className="snippet-input" data-autofocus aria-label={tr("文本内容", "Text content")}
        placeholder={editor ? tr("从编辑器复制选区，然后粘贴到这里", "Copy a selection from your editor and paste it here")
          : tr("输入或粘贴文本", "Type or paste text")}
        value={text} onChange={event => setText(event.target.value)} disabled={busy} rows={8}/>
      <Notice>{error}</Notice>
      <div className="form-actions">
        <Button onClick={onClose} disabled={busy}>{tr("取消", "Cancel")}</Button>
        <Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>
          {tr("添加到消息", "Add to message")}
        </Button>
      </div>
    </form>
  </Modal>;
}
