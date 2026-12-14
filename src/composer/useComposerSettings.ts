import { useState } from "react";
import { permissionCapability } from "../../shared/permission-modes.mts";
import { confirmDraftSettings, getComposerDraft, type DraftSettings } from "../composerDrafts";
import type { ChatDraft, Invoke, Participant, RendererState, RunSettings } from "../model";
import { useLanguage } from "../preferences";
import type { useComposerActions } from "../useComposerActions";
import { mergeDraftSettings, settingsQueue } from "./settings";
import type { DraftEditor } from "./useDraftEditor";

interface SettingsSource {
  draft?: ChatDraft;
  members: Participant[];
  state: Pick<RendererState, "accounts" | "permissionModes">;
  invoke: Invoke;
  actions: ReturnType<typeof useComposerActions>;
}

export function useComposerSettings(editor: DraftEditor, { draft, members, state, invoke, actions }: SettingsSource) {
  const tr = useLanguage();
  const [queue] = useState(settingsQueue);
  const [draftWrites, setDraftWrites] = useState(0);
  const { scope, input: { settingsByBot, pausedGoals } } = editor;
  const pendingReview = !draft && Boolean(Object.keys(settingsByBot).length || Object.keys(pausedGoals).length);

  function save(botId: string, patch: RunSettings) {
    if (!draft) return queue.save(() => invoke("setComposerSettings", { chatId: scope, botId, ...patch }));

    const accountId = members.find(member => member.id === botId)?.accountId;
    const provider = state.accounts.find(account => account.id === accountId)?.provider;
    const planPermission = state.permissionModes?.[provider || ""]?.includes("plan") ?? false;
    const capability = permissionCapability(patch.permission);
    const verify = capability && actions.permission !== patch.permission && actions.data?.[capability] !== true;
    setDraftWrites(count => count + 1);
    return queue.save(async () => {
      try {
        if (verify) {
          const settings = getComposerDraft(scope)?.settingsByBot[botId];
          const available = await invoke("composerActions", { botId, draft, settings, refresh: true });
          if (available[capability] !== true)
            throw new Error(tr("当前原生工具未提供所选操作权限。", "This CLI does not offer that permission mode."));
        }
        const previous = getComposerDraft(scope)?.settingsByBot || {};
        const settings = mergeDraftSettings(previous[botId], patch, planPermission, actions.inheritedPermission);
        editor.edit({ settingsByBot: { ...previous, [botId]: settings } });
      } finally {
        setDraftWrites(count => count - 1);
      }
    });
  }

  async function resolve(apply: boolean) {
    if (!pendingReview) return;
    const confirmed: DraftSettings = { settingsByBot: {}, pausedGoals: {} };
    try {
      for (const [botId, patch] of Object.entries(settingsByBot)) {
        if (apply) {
          const actual = await save(botId, patch);
          if (patch.permission != null && actual?.permission !== patch.permission)
            throw new Error(tr("权限未生效，请重新确认。", "The permission change did not take effect. Review it before sending."));
        }
        confirmed.settingsByBot[botId] = patch;
      }
      for (const [botId, objective] of Object.entries(pausedGoals)) {
        if (apply) {
          const { goal } = await invoke("threadGoal", { chatId: scope, botId, action: "set", objective, status: "paused" });
          if (goal?.status !== "paused" || goal.objective !== objective.trim())
            throw new Error(tr("暂停目标未保存，请重试。", "The paused goal was not saved. Please retry."));
        }
        confirmed.pausedGoals[botId] = objective;
      }
    } finally {
      confirmDraftSettings(scope, confirmed);
    }
  }
  return {
    save, pendingReview, resolve, savingDraft: draftWrites > 0,
    get pending() { return queue.pending; },
  };
}
