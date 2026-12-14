import type { ChatDraft, CommandCall, CommandName, CommandResult, Invoke, WorkspaceSnapshot } from "../model.ts";
import { isRecord } from "../../shared/guards.mts";
import { agentsById } from "../../shared/agent-catalog.mts";
import type { ArgsFor, CommandRequest } from "../../shared/ipc.mts";
import { composerScope } from "../composerDrafts.ts";
import { draftStorage } from "../draftStorage.ts";
import { homeKey } from "./navigation.ts";

type DraftPages = Record<string, ChatDraft>;
export const draftPagesStore = draftStorage("boteam:chat-drafts", { sessionFallback: true });

// Keep the full preload contract, including the no-argument snapshot overload.
// Draft chats use the same commands but do not have a persistent chat ID yet.
export function bindDraft(resolve?: (chatId?: string) => ChatDraft | undefined): Invoke {
  function send(method: "snapshot"): Promise<WorkspaceSnapshot>;
  function send<K extends CommandName>(method: K, ...args: ArgsFor<NoInfer<K>>): Promise<CommandResult<K>>;
  function send(...call: CommandRequest): Promise<CommandResult<CommandName>>;
  function send(...call: CommandRequest) {
    const [method, payload] = call;
    const chatId = payload && "chatId" in payload && typeof payload.chatId === "string" ? payload.chatId : undefined;
    const draft = resolve?.(chatId);
    if (draft && method === "attachmentPreview" && payload && "attachmentId" in payload)
      return window.boteam.invoke(method, { ...payload, chatId: composerScope(null, draft) });
    if (draft && (method.startsWith("panel") || method === "composerActions" || method === "slashInfo")) {
      type Scoped = Extract<CommandName, `panel${string}` | "composerActions" | "slashInfo">;
      const scoped = [method, { ...payload, chatId: undefined, draft }] as CommandCall<Scoped>;
      return window.boteam.invoke(...scoped);
    }
    return window.boteam.invoke(...call);
  }
  return send;
}

export function readDrafts(): DraftPages {
  try {
    const drafts: DraftPages = {};
    for (const [key, raw] of draftPagesStore.all()) {
      if (!isRecord(raw)) continue;
      const {id, kind, provider} = raw;
      const members = raw.members ?? [];
      if (typeof id !== "string" || !Array.isArray(members) ||
          !members.every((member: unknown): member is string => typeof member === "string")) continue;
      const draftKey = "draft:" + id;
      if (kind === "agent") {
        if (typeof provider !== "string" || !Object.hasOwn(agentsById, provider) || (key !== homeKey && key !== draftKey)) continue;
        drafts[key] = { ...raw, id, kind, provider, members };
      } else if ((kind === "direct" || kind === "group") && members.length &&
                 (key === draftKey || (raw.legacyHome && key === "home:" + members[0]))) {
        drafts[key] = { ...raw, id, kind, members };
      }
    }
    return drafts;
  } catch { return {}; }
}
