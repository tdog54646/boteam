import type { Invoke, MenuAnchor, PickId, ShowError } from "./model.ts";
import { useEffect, useState } from "react";
import { ExternalLink, Link, SquarePlus } from "lucide-react";
import { webLinkUrl } from "../shared/web-link.mts";
import { errorText } from "./ui";
import { ActionMenu } from "./ActionMenu";
import { useLanguage } from "./preferences";

import type { ContextMenuEvent } from "electron";
declare global {
  interface DocumentEventMap { "context-menu": ContextMenuEvent }
}
interface LinkMenu extends MenuAnchor { url: string }

export function useWebLinkMenu(scope: string | false | null | undefined) {
  const [menu, setMenu] = useState<LinkMenu | null>(null);
  useEffect(() => {
    setMenu(null);
    if (!scope) return;
    function show(url: string, anchor: Element | null, x?: number, y?: number) {
      document.getSelection()?.removeAllRanges();
      setMenu({ url, anchor: anchor instanceof HTMLElement ? anchor : undefined, x, y });
    }
    function fromLink(event: MouseEvent | KeyboardEvent) {
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLElement>("a[href], [data-web-link]");
      const url = webLinkUrl(anchor?.dataset.webLink || anchor?.getAttribute("href"));
      if (!url) return;
      event.preventDefault();
      const mouse = event instanceof MouseEvent && event.type === "contextmenu" && (event.clientX || event.clientY);
      show(url, anchor, mouse ? event.clientX : undefined, mouse ? event.clientY : undefined);
    }
    function keyboard(event: KeyboardEvent) {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) fromLink(event);
    }
    function fromWebview(event: Electron.ContextMenuEvent) {
      if (!(event.target instanceof HTMLElement) || event.target.tagName !== "WEBVIEW") return;
      const url = webLinkUrl(event.params?.linkURL);
      if (!url) return;
      const rect = event.target.getBoundingClientRect();
      show(url, event.target, rect.left + event.params.x, rect.top + event.params.y);
    }
    // Sandboxed HTML previews have a separate document, so their context event arrives via Electron.
    const unsubscribe = window.boteam.onPreviewLinkMenu?.(({ url, x, y }) => {
      if (webLinkUrl(url)) show(url, document.activeElement, x, y);
    });
    document.addEventListener("contextmenu", fromLink);
    document.addEventListener("keydown", keyboard);
    document.addEventListener("context-menu", fromWebview, true);
    return () => {
      unsubscribe?.();
      document.removeEventListener("contextmenu", fromLink);
      document.removeEventListener("keydown", keyboard);
      document.removeEventListener("context-menu", fromWebview, true);
    };
  }, [scope]);
  return [menu, () => setMenu(null)] as const;
}

export function WebLinkMenu({ menu, onClose, onNewTab, invoke, onError }: {menu: LinkMenu, onClose: () => void, onNewTab: PickId, invoke: Invoke, onError: ShowError}) {
  const tr = useLanguage();
  const groups = [[
    { id: "newTab", text: tr("新标签页", "New tab"), icon: SquarePlus },
    { id: "openExternalLink", text: tr("默认浏览器", "Default browser"), icon: ExternalLink },
  ], [
    { id: "copyWebLink", text: tr("复制链接", "Copy link"), icon: Link },
  ]];
  return <ActionMenu label={tr("链接操作", "Link actions")} variant="context" groups={groups} anchor={menu}
    onClose={onClose} onAction={({ id }) => {
      if (id === "newTab") onNewTab(menu.url);
      else if (id === "copyWebLink" || id === "openExternalLink") invoke(id, { url: menu.url }).catch((error: unknown) => onError(errorText(error)));
    }} />;
}
