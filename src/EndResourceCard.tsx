import React from "react";
import { BookOpen, FileCode2, FileSpreadsheet, FileText, Globe2, Image, Music, Presentation, Video } from "lucide-react";
import { classifyPreviewFile, fileBasename } from "../shared/file-preview-rules.mts";
import { useLanguage } from "./preferences";
import "./resource-card.css";

const badges = new Map(Object.entries<[import("lucide-react").LucideIcon, string]>({
  spreadsheet: [FileSpreadsheet, "sheet"],
  presentation: [Presentation, "slide"],
  pdf: [FileText, "pdf"],
  "word-document": [FileText, "word"],
  image: [Image, "image"],
  html: [Globe2, "html"],
  notebook: [BookOpen, "notebook"],
  audio: [Music, "media"],
  video: [Video, "media"],
  code: [FileCode2, "code"],
}));

export function EndResourceCard({ filePath, line, action, onOpen }: {filePath: string, line?: number | null, action?: string | null, onOpen: (event?: React.MouseEvent) => void}) {
  const tr = useLanguage();
  const spec = classifyPreviewFile(filePath || "", tr);
  const [Icon, tone] = badges.get(spec.category) || [FileText, "doc"];
  const name = fileBasename(filePath || "");
  const actionPrefix =
    action === "added" || action === "created" ? tr("已生成", "Created") : action === "modified" ? tr("已更新", "Updated") : "";
  const defaultSub = [actionPrefix, spec.subtitle, line ? tr(`第 ${line} 行`, `Line ${line}`) : ""]
    .filter(Boolean)
    .join(" · ");

  return (
    <button
      type="button"
      className="end-resource-card"
      title={filePath}
      onClick={() => onOpen()}
      onContextMenu={onOpen}
    >
      <span className={`erc-badge erc-tone-${tone}`} aria-hidden="true">
        <Icon size={17} strokeWidth={1.85} />
      </span>
      <span className="erc-copy">
        <strong className="erc-title">{name}</strong>
        <span className="erc-subtitle-stack">
          <span className="erc-subtitle-default">{defaultSub || tr("文件", "File")}</span>
          <span className="erc-subtitle-hover" aria-hidden="true">{tr("打开预览", "Open preview")}</span>
        </span>
      </span>
      <span className="erc-open-pill">{tr("打开", "Open")}</span>
    </button>
  );
}
