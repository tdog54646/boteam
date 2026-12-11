import React, { useEffect, useState } from "react";
import { ExternalLink, Link, SquarePlus } from "lucide-react";
import { webLinkUrl } from "../shared/web-link.mjs";
import { ActionMenu } from "./ActionMenu";
import { useLanguage } from "./preferences";

export function useWebLinkMenu(scope) {
  const [menu, setMenu] = useState(null);
  useEffect(() => {
    setMenu(null);
    if (!scope) return;
    function show(url, anchor, x, y) {
      document.getSelection()?.removeAllRanges();
      setMenu({ url, anchor, x, y });
    }
    function fromLink(event) {
      const anchor = event.target.closest?.("a[href], [data-web-link]");
      const url = webLinkUrl(anchor?.dataset.webLink || anchor?.getAttribute("href"));
      if (!url) return;
      event.preventDefault();
      const mouse = event.type === "contextmenu" && (event.clientX || event.clientY);
      show(url, anchor, mouse ? event.clientX : undefined, mouse ? event.clientY : undefined);
    }
    function keyboard(event) {
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) fromLink(event);
    }
    function fromWebview(event) {
      if (event.target.tagName !== "WEBVIEW") return;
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
  return [menu, () => setMenu(null)];
}

export function WebLinkMenu({ menu, onClose, onNewTab, invoke, onError }) {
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
      else invoke(id, { url: menu.url }).catch(error => onError(error.message));
    }} />;
}
