import type { RunSettings } from "../model.ts";

// The toolbar, slash commands and draft review all share this queue. Send
// waits for its tail, including saves requested before the first one settled.
export function settingsQueue() {
  let pending: Promise<RunSettings | void> | undefined;
  return {
    get pending() { return pending; },
    save(write: () => Promise<RunSettings | void>) {
      const next = (pending?.catch(() => {}) ?? Promise.resolve()).then(write);
      pending = next;
      const clear = () => { if (pending === next) pending = undefined; };
      next.then(clear, clear);
      return next;
    },
  };
}

export function mergeDraftSettings(
  previous: RunSettings | undefined, patch: RunSettings, planPermission: boolean, inheritedPermission: string,
) {
  const settings = { ...previous, ...patch };
  if (planPermission) {
    if (patch.planMode) settings.permission = "plan";
    else if (patch.planMode === false && (settings.permission ?? inheritedPermission) === "plan") settings.permission = "default";
    if (patch.permission !== undefined || patch.planMode !== undefined) settings.planMode = settings.permission === "plan";
  }
  return settings;
}
