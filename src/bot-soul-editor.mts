import type { Invoke, SoulFile } from "./model.ts";
interface SoulState {
  disk: SoulFile | null;
  draft: string;
  dirty: boolean;
  error: unknown;
  saving: boolean;
  generating: boolean;
  suggested: boolean;
  conflict: boolean;
}

export function soulStats(text: string) {
  return {
    lines: text ? text.split("\n").length : 0,
    words: text.trim() ? text.trim().split(/\s+/).length : 0,
  };
}

// The desktop versions SOUL.md and MEMORY.md together. Only keep the Soul
// content here, and only retry a stale revision if that content is unchanged.
export function createSoulEditor(id: string, invoke: Invoke) {
  let state: SoulState = { disk: null, draft: "", dirty: false, error: null, saving: false,
    generating: false, suggested: false, conflict: false };
  let generation = 0, activeWrite: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();
  function update(patch: Partial<SoulState>) {
    state = { ...state, ...patch };
    state.dirty = !!state.disk && state.disk.soul !== state.draft;
    if (!state.dirty) state.conflict = false;
    listeners.forEach(notify => notify());
  }
  const file = ({ soul, revision }: SoulFile) => ({ soul, revision });
  function reconcile(disk: SoulFile) {
    const changed = !!state.disk && state.disk.soul !== disk.soul;
    const keepDraft = state.dirty || state.suggested;
    update({ disk, draft: keepDraft ? state.draft : disk.soul, error: null,
      conflict: keepDraft && (state.conflict || changed) });
  }
  async function refresh() {
    while (activeWrite) await activeWrite;
    const request = ++generation;
    try {
      const disk = file(await invoke("botFiles", { id }));
      if (request === generation) reconcile(disk);
    } catch (error) {
      if (request === generation) update({ error });
    }
  }

  async function write(soul: string, expected: SoulFile, retry = true): Promise<boolean> {
    try {
      const disk = file(await invoke("botSaveFiles", { id, revision: expected.revision, soul }));
      update({ disk, suggested: false, conflict: false, error: null });
      return true;
    } catch (error) {
      let disk: SoulFile;
      try { disk = file(await invoke("botFiles", { id })); }
      catch { update({ error }); return false; }
      if (disk.soul === soul) {
        update({ disk, suggested: false, conflict: false, error: null });
        return true;
      }
      if (disk.soul !== expected.soul) {
        reconcile(disk);
        return false;
      }
      if (retry && disk.revision !== expected.revision) return write(soul, disk, false);
      update({ error });
      return false;
    }
  }
  async function save({ keepMine = false, accept = false } = {}): Promise<boolean> {
    // Two events may request the same save (blur and switching to Read).
    // If the user kept typing meanwhile, queue the newer text, never a stale copy.
    if (activeWrite) {
      if (!await activeWrite) return false;
      return save({ keepMine, accept });
    }
    if (!state.disk || state.generating || (state.conflict && !keepMine) ||
        (state.suggested && !accept && !keepMine)) return false;
    if (!state.dirty) {
      if (accept) update({ suggested: false });
      return true;
    }
    generation++;
    update({ saving: true, error: null });
    activeWrite = write(state.draft, state.disk).finally(() => {
      activeWrite = null;
      update({ saving: false });
    });
    return activeWrite;
  }
  async function suggest() {
    if (!state.disk || state.dirty || state.generating || activeWrite || state.suggested) return;
    update({ generating: true, error: null });
    try {
      const result = await invoke("botPreviewSoul", { id });
      if (result.revision !== state.disk.revision) {
        await refresh();
        if (result.revision !== state.disk.revision) {
          update({ error: new Error("文件已更新，请重新生成建议。") });
          return;
        }
      }
      update({ draft: result.soul, suggested: true });
    } catch (error) { update({ error }); }
    finally { update({ generating: false }); }
  }
  return {
    snapshot: () => state,
    subscribe(notify: () => void) { listeners.add(notify); return () => listeners.delete(notify); },
    refresh, save, suggest,
    edit(draft: string) { if (!state.generating) update({ draft, error: null }); },
    restore() { if (state.disk) update({ draft: state.disk.soul, conflict: false, suggested: false, error: null }); },
  };
}
