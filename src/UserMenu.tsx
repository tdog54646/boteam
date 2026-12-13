import type { AccountRailProps, MenuAnchor } from "./model.ts";
import React, { useState } from "react";
import { Contrast, Globe, Type } from "lucide-react";
import { ActionMenu } from "./ActionMenu";
import { AccountUsageFan } from "./AccountUsageFan";
import { ProfileAvatar } from "./ProfileAvatar";
import { choices, preferenceLabels, usePreferences } from "./preferences";
import "./user-menu.css";

export function UserMenu({ accounts, quotas, accountTokenUsage, invoke, settingsButton }: AccountRailProps & {settingsButton: React.ReactNode}) {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);
  const prefs = usePreferences();
  const { t } = prefs;
  const user = prefs.profile.displayName;
  const labels = preferenceLabels(t);
  const sections: [keyof typeof choices, string, typeof Contrast][] = [
    ["theme", t("主题", "Theme"), Contrast],
    ["fontSize", t("字号", "Font size"), Type],
    ["language", t("语言", "Language"), Globe],
  ];
  const groups = [sections.map(([key, text, icon]) => ({
    id: key, text, icon,
    children: choices[key].map(value => ({
      id: key + "-" + value, text: labels[value], selected: prefs[key] === value,
      payload: { key, value },
    })),
  }))];
  return <>
    <AccountUsageFan accounts={accounts} quotas={quotas} accountTokenUsage={accountTokenUsage} invoke={invoke}
      settingsButton={settingsButton} user={user} menuOpen={!!anchor} onProfileClick={e => setAnchor(anchor ? null : { anchor: e.currentTarget })}/>
    {anchor && <ActionMenu label={user} variant="user" anchor={anchor} groups={groups}
      heading={<><ProfileAvatar /><span className="user-menu-name">{user}</span></>}
      onClose={() => setAnchor(null)} onAction={({ payload })  => { if (payload?.key && payload.value) prefs.update(payload.key, payload.value); }} />}
  </>;
}
