import type { CommandArgs, SettingsProps, Translate } from "./model.ts";
import { hasKey } from "../shared/guards.mts";
import React, { useState } from "react";
import { choices, preferenceLabels, usePreferences } from "./preferences";
import { Select, Notice, errorText } from "./ui";
import { KeyboardShortcuts } from "./KeyboardShortcuts";

type NotificationKind = CommandArgs<"setNotificationSetting">["type"];

const headings = {
  general: ["常规", "General", "设置工作台的显示语言和任务运行偏好。", "Choose the display language and how tasks run."],
  appearance: ["外观", "Appearance", "选择工作台的主题和文字大小。", "Choose your workspace theme and text size."],
  notifications: ["通知", "Notifications", "选择哪些任务动态发送桌面通知。", "Choose which task updates appear as desktop notifications."],
} satisfies Record<string, [string, string, string, string]>;
const events: [NotificationKind, string, string, string, string][] = [
  ["completed", "任务完成", "Task completed", "Bot 完成一次对话任务时提醒。", "When a bot finishes a chat task."],
  ["failed", "运行失败", "Task failed", "对话任务执行失败时提醒。", "When a chat task fails."],
  ["approval", "等待审批", "Approval needed", "Bot 等待你批准工具或文件操作时提醒。", "When a bot needs approval to use a tool or access a file."],
  ["question", "等待回答", "Answer needed", "原生工具提出问题，等待你回答时提醒。", "When a native tool needs your answer."],
  ["schedule", "定时任务结果", "Scheduled task results", "定时任务完成或失败时提醒。", "When a scheduled task finishes or fails."],
];

function SettingRow({ label, description, children }: React.PropsWithChildren<{label: string, description?: string}>) {
  return <div className="settings-row">
    <div className="row-copy"><strong>{label}</strong>{description && <small>{description}</small>}</div>
    {children}
  </div>;
}

function ThemeChoices({ value, labels, onChange, t }: {value: string, labels: Record<string, string>, onChange: (value: string) => void, t: Translate}) {
  return <div className="appearance-theme-choices" role="radiogroup" aria-label={t("主题", "Theme")}>
    {choices.theme.map(mode => <label key={mode} title={labels[mode]}>
      <input type="radio" name="appearance-theme" value={mode} aria-label={labels[mode]}
        checked={value === mode} onChange={() => onChange(mode)}
        data-setting-terms={value === mode ? "主题 配色模式 深色 浅色 跟随系统 theme color mode light dark system" : undefined}/>
      <span className="theme-preview" data-mode={mode} aria-hidden="true">
        {mode !== "dark" && <span className="theme-miniature light"/>}
        {mode !== "light" && <span className="theme-miniature dark"/>}
      </span>
      <span className="theme-caption" aria-hidden="true">{labels[mode]}</span>
    </label>)}
  </div>;
}

export function AppSettings({ page, state, invoke, refresh }: SettingsProps) {
  const prefs = usePreferences();
  const { t } = prefs;
  const [pending, setPending] = useState<Record<string, boolean | null>>({});
  const [error, setError] = useState("");
  if (page === "shortcuts") return <KeyboardShortcuts/>;
  if (!hasKey(headings, page)) return null;
  const [zh, en, zhDescription, enDescription] = headings[page];
  const labels = preferenceLabels(t);

  function preference(key: "language" | "fontSize", label: string, detail: string) {
    return <SettingRow label={label} description={detail}>
      <Select aria-label={label} data-setting-terms={({
        language: "界面语言 简体中文 英文 English language",
        fontSize: "字号 字体大小 font size text size",
      })[key]} value={prefs[key]} onChange={e => prefs.update(key, e.target.value)}>
        {choices[key].map(value => <option key={value} value={value}>{labels[value]}</option>)}
      </Select>
    </SettingRow>;
  }
  async function toggle(type: NotificationKind | "taskAwake") {
    if (pending[type] != null) return;
    const enabled = type === "taskAwake" ? !state.taskAwake?.enabled : !state.notifications?.[type];
    setPending(current => ({ ...current, [type]: enabled }));
    setError("");
    try {
      if (type === "taskAwake") await invoke("setTaskAwake", { enabled });
      else await invoke("setNotificationSetting", { type, enabled });
      await refresh(true);
    } catch (e) { setError(errorText(e)); }
    finally { setPending(current => ({ ...current, [type]: null })); }
  }
  const wakeLabel = t("接通电源且有任务执行时保持唤醒", "Keep Mac awake while tasks run on external power");
  const wakeHint = {
    idle: t("允许屏幕熄灭。排队、等待审批、额度或 CI 时允许休眠。",
      "The display can sleep. Queued tasks and waits for approval, quota or CI allow idle sleep."),
    battery: t("正在使用电池，允许休眠。接通电源后自动恢复。", "On battery power. Idle sleep is allowed until you reconnect power."),
    active: t("正在阻止 Mac 空闲休眠，屏幕可以熄灭。", "Preventing idle sleep. The display can turn off."),
    error: t("无法确认系统保醒状态，请检查电源或重试。", "Could not confirm sleep prevention. Check power or try again."),
  };
  return <div className="page-scroll"><article className={page === "appearance" ? "settings-page appearance-page" : "settings-page"}>
    <header className="settings-heading"><h1>{t(zh, en)}</h1><p>{t(zhDescription, enDescription)}</p></header>
    <section>
      <h2>{({general:t("语言", "Language"), appearance:t("视觉样式", "Visual style"),
        notifications:t("桌面提醒", "Desktop alerts")} as Record<string, string>)[page]}</h2>
      <div className="settings-group">
        {page === "general" && preference("language", t("界面语言", "Display language"), t("用于菜单、按钮和设置页。", "Used for menus, buttons and settings."))}
        {page === "appearance" && <SettingRow label={t("配色模式", "Color mode")}
          description={t("跟随系统，或选择浅色或深色外观。", "Match your system or choose a light or dark appearance.")}>
          <ThemeChoices value={prefs.theme} labels={labels} onChange={mode => prefs.update("theme", mode)} t={t}/>
        </SettingRow>}
        {page === "notifications" && events.map(([type, zh, en, hintZh, hintEn]) =>
          <SettingRow key={type} label={t(zh, en)} description={t(hintZh, hintEn)}>
            <button className="settings-switch" type="button" role="switch" aria-label={t(zh,en)} data-setting-terms={[zh,en,hintZh,hintEn].join(" ")}
              aria-checked={pending[type] ?? Boolean(state.notifications?.[type])} aria-busy={pending[type] != null || undefined}
              aria-disabled={pending[type] != null || undefined} disabled={state.desktopNotificationsSupported === false}
              onClick={() => toggle(type)}><span/></button>
          </SettingRow>)}

      </div>
      {page === "notifications" && state.desktopNotificationsSupported === false &&
        <p className="settings-empty">{t("当前系统不支持桌面通知。", "This system does not support desktop notifications.")}</p>}
      <Notice>{error}</Notice>
    </section>
    {page === "general" && state.taskAwake && <section>
      <h2>{t("电源", "Power")}</h2>
      <div className="settings-group">
        <SettingRow label={wakeLabel} description={wakeHint[state.taskAwake.state]}>
          <button className="settings-switch" type="button" role="switch" aria-label={wakeLabel}
            data-setting-terms="电源 唤醒 空闲休眠 睡眠 电池 power sleep awake battery"
            aria-checked={pending.taskAwake ?? state.taskAwake.enabled}
            aria-busy={pending.taskAwake != null || undefined} aria-disabled={pending.taskAwake != null || undefined}
            onClick={() => toggle("taskAwake")}><span/></button>
        </SettingRow>
      </div>
    </section>}
    {page === "appearance" && <section>
      <h2>{t("字体", "Fonts")}</h2>
      <div className="settings-group">
        {preference("fontSize", t("字号", "Font size"), t("调整工作台中的文字大小。", "Adjust the size of text in your workspace."))}
      </div>
    </section>}
  </article></div>;
}
