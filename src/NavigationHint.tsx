import { useLayoutEffect, useRef } from "react";
import type { PluginNavigationHint } from "../shared/contracts/plugins.mts";
import type { Invoke } from "./model.ts";
import { usePreferences } from "./preferences.tsx";

// Paint just the label, with the same measured size, font and theme as the
// DOM tooltip. Keep transparent corners and room for the shadow on either
// side of the native plugin boundary.
function hintBitmap(el: HTMLSpanElement): PluginNavigationHint | null {
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const margin = 9;
  const width = Math.ceil(rect.width) + margin * 2;
  const height = Math.ceil(rect.height) + margin * 2;
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.scale(2, 2);
  context.save();
  context.fillStyle = style.backgroundColor;
  context.shadowColor = "rgb(0 0 0 / 12%)";
  context.shadowBlur = 14;
  context.shadowOffsetY = 4;
  context.beginPath();
  context.roundRect(margin, margin, width - margin * 2, height - margin * 2, height / 2);
  context.fill();
  context.restore();
  context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  context.fillStyle = style.color;
  context.textAlign = "center";
  context.textBaseline = "middle";
  const available = rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  let text = el.textContent;
  if (context.measureText(text).width > available + 1) {
    const chars = Array.from(text);
    while (chars.length && context.measureText(chars.join("") + "…").width > available) chars.pop();
    text = chars.join("") + "…";
  }
  context.fillText(text, width / 2, height / 2);

  // NativeImage expects premultiplied BGRA pixels. The IPC payload has a
  // fixed length, with no HTML, file paths or compressed image to decode.
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i+3]! / 255;
    const red = data[i]!;
    data[i] = data[i+2]! * alpha;
    data[i+1] = data[i+1]! * alpha;
    data[i+2] = red * alpha;
  }
  return { x: Math.round(rect.x) - margin, y: Math.round(rect.y) - margin, width, height, pixels: new Uint8Array(data.buffer) };
}

export function NavigationHint({ anchor, panelKey, invoke }: {
  anchor: HTMLButtonElement; panelKey?: string; invoke: Invoke;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const { appearance, fontScale, language } = usePreferences();
  const label = anchor.getAttribute("aria-label");
  useLayoutEffect(() => {
    const el = ref.current;
    if (!panelKey || !el) return;
    let live = true, sent = false;
    el.style.visibility = "hidden";
    const fallback = () => { if (live) el.style.visibility = ""; };
    // Use the rail's actual CSS delay, including reduced motion mode.
    const timer = window.setTimeout(async () => {
      if (!el.isConnected) return;
      try {
        const hint = hintBitmap(el);
        if (!hint) return fallback();
        sent = true;
        if (!await invoke("pluginNavigationHint", { key: panelKey, hint })) fallback();
      } catch {
        fallback();
      }
    }, el.getAnimations()[0]?.effect?.getTiming().delay ?? 0);
    return () => {
      live = false;
      window.clearTimeout(timer);
      el.style.visibility = "";
      if (sent) void invoke("pluginNavigationHint", { key: panelKey, hint: null }).catch(() => {});
    };
  }, [panelKey, invoke, anchor, label, language, appearance, fontScale]);
  const box = anchor.dataset.pluginId ? anchor.getBoundingClientRect() : null;
  return <span ref={ref} className="workspace-nav-tooltip" aria-hidden="true" style={box ? {
    position:"fixed", left:box.right+2, top:box.top+box.height/2,
  } : undefined}>{label}</span>;
}
