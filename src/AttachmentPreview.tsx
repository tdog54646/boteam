import type { Attachment } from "./model.ts";
import { useEffect, useRef, useState } from "react";

interface PreviewProps {
  file: Pick<Attachment, "id" | "kind" | "name">;
  scope: string;
  annotation?: boolean;
  defer?: boolean;
}

// Long histories can contain hundreds of attachments. Share the observer per
// scroll area and stop observing each chip before requesting its thumbnail.
const observers = new WeakMap<Element, IntersectionObserver>();
const requests = new WeakMap<Element, () => void>();

function nearViewport(chip: Element, request: () => void) {
  const root = chip.closest(".message-scroll");
  if (!root || !window.IntersectionObserver) {
    request();
    return;
  }
  let observer = observers.get(root);
  if (!observer) {
    observer = new IntersectionObserver((entries, watcher) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        watcher.unobserve(target);
        requests.get(target)?.();
        requests.delete(target);
      }
    }, { root, rootMargin: "960px 0px" });
    observers.set(root, observer);
  }
  requests.set(chip, request);
  observer.observe(chip);
  return () => {
    observer.unobserve(chip);
    requests.delete(chip);
  };
}

export function AttachmentPreview({ file, scope, annotation = false, defer = false }: PreviewProps) {
  const [image, setImage] = useState<string | null>();
  const placeholder = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (file.kind !== "file") return;
    let current = true;
    const request = () => {
      window.boteam.invoke(annotation ? "getAnnotationImageThumbnail" : "attachmentThumbnail", { scope, id: file.id })
        .then(url => { if (current) setImage(url); })
        .catch(() => { if (current) setImage(null); });
    };
    const chip = placeholder.current?.parentElement;
    const stop = chip ? nearViewport(chip, request) : request();
    return () => { current = false; stop?.(); };
  }, [scope, file.id, file.kind, annotation, defer]);
  if (defer && file.kind === "file" && image === undefined) {
    // The suffix is a layout hint only. The main process checks the real bytes.
    const likely = /\.(?:png|jpe?g|gif|webp)$/i.test(file.name);
    return <span ref={placeholder} className={likely ? "attachment-preview" : undefined}
      hidden={!likely} role="img" aria-label={file.name} />;
  }
  return image ? <img src={image} alt={file.name} className="attachment-preview" /> : null;
}
