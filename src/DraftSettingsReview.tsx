import type { Account, Participant } from "./model.ts";
import { permissionLabel } from "./ComposerActionMenu";
import { useLanguage } from "./preferences";
import { Button } from "./ui";

import type { DraftSettings } from "./composerDrafts.ts";

export function DraftSettingsReview({ members, accounts, settingsByBot, pausedGoals, busy, onResolve }: DraftSettings & {members: Participant[]; accounts: Account[]; busy: boolean; onResolve: (apply: boolean) => void}) {
  const tr = useLanguage();
  const ids = [...new Set([...Object.keys(settingsByBot), ...Object.keys(pausedGoals)])];
  const title = tr("待应用的草稿设置", "Pending draft settings");
  return <div className="draft-settings-review" role="group" aria-label={title}>
    <strong>{title}</strong>
    {ids.map(id => {
      const member = members.find(item => item.id === id);
      const provider = accounts.find(item => item.id === member?.accountId)?.provider;
      const patch = settingsByBot[id] || {};
      const changes = [
        "permission" in patch && (patch.permission ? permissionLabel(patch.permission, provider, tr) : tr("继承权限", "Inherited permission")),
        "planMode" in patch && (patch.planMode ? tr("开启计划模式", "Plan mode on") : tr("关闭计划模式", "Plan mode off")),
        "model" in patch && (patch.model || tr("默认模型", "Default model")),
        "effort" in patch && (patch.effort || tr("默认思考强度", "Default effort")),
        pausedGoals[id] && tr("暂停目标", "Paused goal") + " · " + pausedGoals[id],
      ].filter(Boolean);
      return <p key={id}>{member?.name || id} · {changes.join(" · ")}</p>;
    })}
    <div>
      <Button disabled={busy} onClick={() => onResolve(false)}>{tr("保留会话设置", "Keep chat settings")}</Button>
      <Button variant="primary" disabled={busy} onClick={() => onResolve(true)}>{tr("应用草稿设置", "Apply draft settings")}</Button>
    </div>
  </div>;
}
