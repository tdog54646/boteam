import { createContext, useCallback, useContext } from "react";
import { useLanguage } from "./preferences";
import { errorText } from "./ui";

export const FileMenuError = createContext(null);

// Keep path resolution and OS actions in the main process. Only a preview
// selection should navigate the current panel or switch to another chat.
export function useFileMenu(call) {
  const tr = useLanguage();
  const onError = useContext(FileMenuError);
  return useCallback((event, file, preview) => {
    event.preventDefault();
    event.stopPropagation();
    onError?.("");
    document.getSelection()?.removeAllRanges();
    const rect = event.currentTarget.getBoundingClientRect();
    const pointer = event.clientX || event.clientY;
    const x = Math.round(pointer ? event.clientX : rect.left);
    const y = Math.round(pointer ? event.clientY : rect.bottom);
    call("panelFileMenu", { ...file, x, y, language: tr("zh", "en") })
      .then(action => { if (action === "preview") preview(); })
      .catch(error => onError?.(errorText(error)));
  }, [call, tr, onError]);
}
