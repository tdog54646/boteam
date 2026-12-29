import type { LocalePair, RendererState, SelectPage } from "./model.ts";
import React, { useLayoutEffect, useRef, useState } from "react";
import {
  Archive, ArrowUpRight, Bell, Blocks, Bot, Cable, DatabaseBackup, FolderTree, GitBranch,
  HardDrive, MessagesSquare, Search, Settings, ShieldCheck, Sun, UserRoundCog, X,
} from "lucide-react";
import { ShortcutSymbol } from "./ui";
import { usePreferences } from "./preferences";
import { ProfileAvatar } from "./ProfileAvatar";
import { BotAvatar } from "./BotAvatar";

type SettingEntry = [string, React.ComponentType<{size: number, className?: string}>, string, string, string, RendererState["bots"][number]?];
interface SettingGroup { title: LocalePair; items: SettingEntry[] }

const groups: SettingGroup[] = [
  { title: ["AI 能力", "AI capabilities"], items: [
    ["local-accounts", Bot, "代理", "Agents", "智能体 打开方式 聊天 终端 权限 请求批准 替我批准 完全访问 已安装 默认 本机配置 检测 更新 原生 CLI 登录 chat terminal agent permissions local configurations scan profiles"],
    ["provider-accounts", UserRoundCog, "AI 提供商账户", "AI provider accounts", "多账户 账号 添加 登录 授权 切换 额度 用量 订阅 优先级 Codex Claude Antigravity Grok OpenCode MiniMax Cursor Copilot Mistral Vibe ZCode DeepSeek Kimi Muse Gemini Devin providers accounts add login authorization usage quota auto switch priority"],
    ["bots", Bot, "我的 Bot", "My bots", "我的 Bot 名称 本机智能体 创建 编辑 移除 默认模型 思考强度 推理强度 私聊 工作目录 name model reasoning effort bot directory"],
  ] },
  { title: ["应用", "App"], items: [
    ["general", Settings, "常规", "General", "界面语言 简体中文 英文 英语 English language 电源 唤醒 空闲休眠 睡眠 电池 power sleep awake battery"],
    ["appearance", Sun, "外观", "Appearance", "视觉样式 配色模式 主题 字号 字体大小 浅色 深色 暗色 夜间 跟随系统 visual style color mode theme font size light dark system"],
    ["notifications", Bell, "通知", "Notifications", "任务完成 运行失败 等待审批 定时任务 桌面提醒 approval failed complete schedule alerts"],
    ["shortcuts", ShortcutSymbol, "键盘快捷键", "Keyboard shortcuts", "新建对话 搜索聊天 展开 收起 侧栏 键位 热键 shortcuts hotkeys sidebar search chat"],
  ] },
  { title: ["数据与隐私", "Data & privacy"], items: [
    ["archived", Archive, "已归档会话", "Archived chats", "聊天 恢复 取消归档 永久删除 archive restore delete"],
    ["storage", HardDrive, "设备存储", "Device storage", "空间 占用 附件 聊天 清理缓存 cache attachments disk space"],
    ["backup", DatabaseBackup, "备份与恢复", "Backup & restore", "工作台数据 导出 导入 迁移 还原 import export backup recovery"],
  ] },
  { title: ["集成", "Integrations"], items: [
    ["integrations-channels", MessagesSquare, "频道配置", "Channels setup", "接入 访问控制 投递设置 配对 飞书 钉钉 企业微信 微信 Discord Telegram WeCom WeChat WhatsApp Feishu Lark QQ DingTalk"],
    ["extensions", Blocks, "插件与技能", "Plugins & skills", "扩展 应用 已安装 plugin skills apps extensions"],
    ["mcp", Cable, "MCP 服务器", "MCP servers", "工具 连接状态 认证 MCP servers tools status"],
  ] },
  { title: ["编码与权限", "Coding & permissions"], items: [
    ["permissions", ShieldCheck, "工具审批与文件访问", "Tool & file permissions", "Bot 项目 默认权限 授权 沙箱 只读 approval sandbox access permissions"],
    ["directories", FolderTree, "工作目录", "Working directories", "Bot 项目 默认目录 实际生效目录 文件夹 文件路径 project folder cwd directory"],
    ["worktrees", GitBranch, "Git 工作树", "Git worktrees", "分支 项目 工作区 Git worktree branch repository"],
  ] },
];
export const settingsPages = groups.flatMap(group => group.items.map(([id]) => id));

export function SettingsNavigation({ page, select, searchRef, bots = [] }: {page: string, select: SelectPage, searchRef: React.RefObject<HTMLInputElement | null>, bots?: RendererState["bots"]}) {
  const { t, profile } = usePreferences();
  const [query, setQuery] = useState("");
  const results = useRef<HTMLDivElement>(null);
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const profileGroup: SettingGroup = { title: ["个人资料", "Profile"], items: [
    ["profile", ProfileAvatar, profile.displayName, profile.displayName, `${profile.username} 头像 用户名 Token 活动 统计 avatar username activity stats`],
  ] };
  const botGroup: SettingGroup = { title: ["Bots", "Bots"], items: bots.filter(bot => !bot.archived).map(bot =>
    ["bot-settings:" + bot.id, Bot, bot.name, bot.name, "设置 灵魂 记忆 权限 巡视 settings soul memory permissions schedule", bot]) };
  const filtered = [profileGroup, ...groups, botGroup].map(({title, items}) => ({
    title,
    items: items.filter(([, , zh, en, keywords]) => {
      const label = [...title, zh, en, keywords].join(" ").toLocaleLowerCase();
      return terms.every(term => label.includes(term));
    }),
  })).filter(group => group.items.length);
  function clear() { setQuery(""); searchRef.current?.focus(); }

  const [focus, setFocus] = useState<{ id: string; query: string; terms: string[] } | null>(null);
  function openResult(id: string) {
    setFocus(terms.length ? { id, query, terms } : null);
    select(id);
  }

  // A lazy settings page may still be loading after the next animation frame.
  // Wait for its commit, unless the user navigates, types or moves focus.
  useLayoutEffect(() => {
    if (!focus) return;
    const main = document.querySelector("main");
    if (!main || focus.id !== page || focus.query !== query) {
      setFocus(null);
      return;
    }
    const origin = document.activeElement;
    const ready = () => {
      if (main.querySelector(":scope > .startup")) return;
      observer.disconnect();
      setFocus(null);
      if (document.activeElement !== origin) return;
      const fields = main.querySelectorAll<HTMLElement>("[data-setting-terms]");
      const field = Array.from(fields).find(el => focus.terms.every(term => el.dataset.settingTerms?.toLocaleLowerCase().includes(term)));
      field?.focus({ preventScroll: true });
      field?.scrollIntoView({ block: "nearest" });
    };
    const observer = new MutationObserver(ready);
    observer.observe(main, { childList: true });
    ready();
    return () => observer.disconnect();
  }, [focus, page, query]);

  function navigateResult(event: React.KeyboardEvent, fromSearch = false) {
    if (event.key === "Escape" && query) { event.preventDefault(); clear(); return; }
    const buttons = Array.from(results.current?.querySelectorAll("button") ?? []);
    const first = buttons[0];
    if (!first) return;
    if (fromSearch && event.key === "Enter" && terms.length) {
      event.preventDefault();
      const exact = buttons.find(button => button.textContent.toLocaleLowerCase() === query.trim().toLocaleLowerCase());
      (exact || first).click();
      return;
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const index = buttons.findIndex(button => button === document.activeElement);
    if (event.key === "ArrowDown") buttons[Math.min(index + 1, buttons.length - 1)]?.focus();
    else if (index > 0) buttons[index - 1]?.focus();
    else searchRef.current?.focus();
  }

  return <nav className="settings-navigation" aria-label={t("设置分类", "Settings categories")}>
    <header>
      <h2>{t("设置", "Settings")}</h2>
      <div className="sidebar-filter">
        <Search size={15} aria-hidden="true"/>
        <input ref={searchRef} autoFocus type="search" value={query} aria-label={t("搜索设置", "Search settings")}
          placeholder={t("搜索", "Search")} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => navigateResult(e, true)}/>
        {query && <button type="button" onClick={clear} aria-label={t("清除搜索", "Clear search")}><X size={13}/></button>}
      </div>
    </header>
    <div ref={results} className="settings-categories" onKeyDown={navigateResult}>
      {filtered.map(({title, items}) => <div key={title[1]} role="group" aria-label={t(...title)} className="settings-category">
        <p aria-hidden="true">{t(...title)}</p>
        {items.map(([id, Icon, zh, en, , bot]) => <button key={id} type="button" className="rail-row"
          aria-current={page === id ? "page" : undefined} onClick={() => openResult(id)}>
          {bot ? <BotAvatar bot={bot} size={18}/> : <Icon size={16} aria-hidden="true"/>}<span>{t(zh, en)}</span>
          {id === "profile" && <ArrowUpRight className="profile-link-arrow" size={14} aria-hidden="true"/>}
        </button>)}
      </div>)}
      {!filtered.length && <p className="settings-no-results" role="status">{t("没有匹配的设置", "No matching settings")}</p>}
    </div>
  </nav>;
}
