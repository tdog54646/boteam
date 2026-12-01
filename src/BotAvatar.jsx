import React from "react";

const faces = Object.values(import.meta.glob("../assets/bot-avatars/*.webp", { eager: true, import: "default" }));

export function BotAvatar({ bot, size = 24 }) {
  const seed = Array.from(bot?.id || "").reduce((sum, c) => (sum * 31 + c.codePointAt(0)) >>> 0, 0);
  return <img className="bot-mascot" src={faces[seed % faces.length]} width={size} height={size}
    alt="" draggable={false} style={{ flex: "none", objectFit: "contain" }}/>;
}
