import { useState } from "react";
import { Paperclip } from "lucide-react";
import { maxDispatchBytes } from "../shared/chat-commands.mts";
import type { DispatchFileReceipt, DispatchFileRequest } from "../shared/renderer-models.mts";
import { useLanguage } from "./preferences.tsx";
import { Button } from "./ui.tsx";
import "./dispatch-files.css";

function fileSize(size: number) {
  if (size < 1024) return size + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + " KiB";
  return (size / (1024 * 1024)).toFixed(1) + " MiB";
}

export function DispatchFilePicker({ request, busy, submit }: {
  request: DispatchFileRequest; busy: boolean; submit: (ids: string[]) => void;
}) {
  const tr = useLanguage();
  const [selected, setSelected] = useState<string[]>([]);
  const total = request.files.filter(file => selected.includes(file.id)).reduce((sum,file) => sum + file.size, 0);
  const large = total > maxDispatchBytes;
  return <section className="approval dispatch-files" aria-label={tr("移交附件", "Share files")}>
    <strong><Paperclip size={15} aria-hidden/>{tr("移交附件给 ", "Share files with ")}
      <bdi>{request.recipientName}</bdi><small title={request.recipientId}>#{request.recipientId.slice(0,8)}</small>
    </strong>
    {request.item && <p>{request.item}</p>}
    <p className="dispatch-brief">{request.detail}</p>
    <small>{tr("仅移交勾选文件的只读副本。再次转交需要重新确认。",
      "Only checked files are shared as read-only copies. Forwarding requires a new confirmation.")}</small>
    <div className="dispatch-file-choices">
      {request.files.map(file => <label key={file.id}>
        <input type="checkbox" disabled={busy} checked={selected.includes(file.id)}
          onChange={event => setSelected(event.target.checked ? [...selected,file.id] : selected.filter(id => id !== file.id))}/>
        <bdi>{file.name}</bdi><small>{fileSize(file.size)}</small>
      </label>)}
    </div>
    {large && <small role="alert">{tr("每次移交最多 64 MiB，请减少勾选。", "Choose up to 64 MiB per transfer.")}</small>}
    <div className="actions">
      <Button disabled={busy} onClick={() => submit([])}>{tr("仅发送文字", "Send text only")}</Button>
      <Button variant="primary" disabled={busy || !selected.length || large} onClick={() => submit(selected)}>
        {tr("移交所选附件", "Share selected files")}{selected.length > 0 && " · " + selected.length}
      </Button>
    </div>
  </section>;
}

export function DispatchFiles({ files }: { files?: DispatchFileReceipt[] }) {
  const tr = useLanguage();
  if (!files?.length) return null;
  return <div className="dispatch-receipts">
    <small>{tr("已移交只读副本", "Read-only copies shared")}</small>
    {files.map((file,index) => <details key={index}>
      <summary><bdi>{file.name}</bdi> · {fileSize(file.size)} · SHA-256 <code>{file.sha256.slice(0,12)}…</code></summary>
      <code>{file.sha256}</code>
    </details>)}
  </div>;
}
