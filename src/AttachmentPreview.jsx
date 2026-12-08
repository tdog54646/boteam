import React, { useEffect, useState } from "react";

export function AttachmentPreview({ file, scope, annotation = false }) {
  const [image, setImage] = useState(null);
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
