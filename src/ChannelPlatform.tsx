import type { Bot, Channel, Labels, Translate } from "./model.ts";
import { Hash } from "lucide-react";
import { platformType } from "../shared/channel-catalog.mts";

const icons = import.meta.glob<string>("./channel-icons/*", { eager: true, import: "default" });

export function PlatformIcon({ id }: {id: string}) {
  if (platformType(id) === "slack") return <Hash className="channel-icon" color="#4a154b" aria-hidden="true"/>;
  const extension = id === "discord" ? "svg" : "jpg";
  return <img className={"channel-icon " + id} alt="" draggable={false} src={icons[`./channel-icons/${id}.${extension}`]} />;
}

export function statusLabel(status: string, t: Translate) {
  const labels: Labels = {
    connected: ["已连接", "Connected"],
    connecting: ["连接中", "Connecting"],
    disconnected: ["未连接", "Disconnected"],
    pairing: ["等待扫码", "Waiting for scan"],
    scanned: ["已扫码", "Scanned"],
    expired: ["二维码已过期", "QR code expired"],
    pin: ["等待验证码", "Waiting for verification"],
    error: ["连接失败", "Connection failed"],
  };
  return t(...(labels[status] || ["未配置", "Not configured"]));
}

export function channelBotRestriction(channel: Channel, bot: Bot | undefined, t: Translate) {
  if (!bot || bot.archived) return t("未绑定可用 Bot", "No available bot assigned");
  if (bot.paused) return t("Bot 已暂停", "Bot paused");
  if (!bot.connectors?.includes(channel.id)) return t("Bot 连接器已关闭", "Bot connector off");
  if (bot.access?.mode === "owner") return t("Bot 仅限本人提问", "Owner-only bot");
  if (bot.access?.mode === "allowlist" && !bot.access.members.some(member => member.channel === channel.id))
    return t("尚未授权频道成员", "No channel members authorized");
  return "";
}
