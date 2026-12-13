import type { Attachment } from "./model.ts";
import { useEffect, useState } from "react";

export function AttachmentPreview({ file, scope, annotation = false }: {file: Pick<Attachment, "id" | "kind" | "name">, scope: string, annotation?: boolean}) {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    if (file.kind === "file") {
      window.boteam.invoke(annotation ? "getAnnotationImageThumbnail" : "attachmentThumbnail", { scope, id: file.id })
        .then(url => { if (current) setImage(url); })
        .catch(() => { if (current) setImage(null); });
    }
    return () => { current = false; };
  }, [scope, file.id, file.kind, annotation]);
  return image ? <img src={image} alt={file.name} className="attachment-preview" /> : null;
}
