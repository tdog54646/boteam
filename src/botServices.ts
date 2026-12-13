import type { BotBinding, CommandResult, Invoke } from "./model.ts";
import { useCallback } from "react";

import type { NativeAction, NativeEventOperation, ServiceAction, ServiceReplies, ServiceStatus } from "../desktop/bot-service-types.mts";
import type { ConnectorCategory, McpConnector } from "../shared/bot-connector-catalog.mts";

type Grouped = Extract<ServiceAction, {operation: string}>;
type Group = Grouped["action"];
type Single = Exclude<ServiceAction, Grouped>;
type Fields<T, K extends string, V> = T extends Record<K, infer Name>
  ? V extends Name ? Omit<T, "id" | "operation" | "action"> : never : never;
type ArgumentsFor<T> = {} extends T ? [params?: T] : [params: T];
export type ServiceFields<K extends Single["action"]> = Fields<Single, "action", K>;
export type GroupFields<G extends Group, K extends keyof ServiceReplies[G]> =
  Fields<Extract<Grouped, {action: G}>, "operation", K>;
export type GroupArguments<G extends Group, K extends keyof ServiceReplies[G]> =
  G extends "nativeConnector" ? [fields: Omit<NativeAction, "id" | "operation">] : ArgumentsFor<GroupFields<G, NoInfer<K>>>;
export type ServiceCall = <K extends Single["action"]>(
  action: K, ...args: ArgumentsFor<ServiceFields<NoInfer<K>>>
) => Promise<ServiceReplies[K]>;
export type GroupCall<G extends Group> = <K extends keyof ServiceReplies[G] & string>(
  operation: K, ...args: GroupArguments<G, K>
) => Promise<ServiceReplies[G][K]>;

export type NativeView = ServiceReplies["nativeConnector"]["status"];
export type NativeFields = Omit<NativeAction, "id" | "operation" | "provider">;
export type NativeSetup = Exclude<NativeAction["operation"], NativeEventOperation>;
export type NativeRequest = <K extends NativeAction["operation"]>(
  operation: K, extra?: NativeFields
) => Promise<ServiceReplies["nativeConnector"][K]>;
export type ToolConfig = CommandResult<"botOwnTools">;
export type ToolRow = ToolConfig["servers"][number];
export type ServiceInventory = ServiceStatus & { accounts?: ServiceReplies["accounts"] };
export type Webhook = ServiceReplies["webhooks"]["list"][number];
export type ConnectorItem = {
  key: string;
  name: string;
  brand: string;
  detail?: string;
  tag?: string | null;
  catalogKey?: string;
  category?: ConnectorCategory;
  wait?: ServiceStatus["waits"][number];
  accountId?: string;
  teamId?: string;
  adding?: boolean;
} & (
  | McpConnector
  | {route: "channel"; channel: string}
  | {route: "tool"; tool: ToolRow; preset: McpConnector | null}
  | {route: "service"; slug: string; returnTo?: never}
  | {route: "composio-key"; slug?: never; returnTo?: ConnectorItem}
  | {route: "slack" | "google" | "github" | "linear" | "webhooks" | "events" | "custom" | "service-settings"; slug?: never}
);
export interface ConnectorProps extends BotBinding {
  onChange: () => void;
}
export interface ConnectorSetupProps extends ConnectorProps {
  onBack: () => void;
  onClose: () => void;
}

export type ConnectorScreenProps = ConnectorProps & (
  | Pick<ConnectorSetupProps, "onClose" | "onBack">
  | {onClose?: never; onBack?: never}
);

export function useBotService(invoke: Invoke, id: string): ServiceCall;
export function useBotService<G extends Group>(invoke: Invoke, id: string, group: G): GroupCall<G>;
export function useBotService(invoke: Invoke, id: string, group?: Group): unknown {
  return useCallback((action: string, params?: object) => {
    // The public signatures pair each action with its fields before this spread.
    const request = group ? { ...params, id, action: group, operation: action } : { ...params, id, action };
    return invoke("botServices", request as ServiceAction);
  }, [invoke, id, group]);
}

// Reading accounts may finish a pending sign-in. Recheck the session before
// publishing its accounts and stop chaining reads if the panel moved on.
export async function readServiceAccounts(action: ServiceCall, current: () => boolean, showStatus: (status: ServiceStatus) => void) {
  try {
    let status = await action("status");
    if (!current()) return;
    showStatus(status);
    const rows = status.hasKey && status.hasSession ? await action("accounts") : [];
    if (!current()) return;
    if (status.pending) status = await action("status");
    if (current()) return { status, accounts: status.hasKey && status.hasSession ? rows : [] };
  } catch (error) {
    if (current()) throw error;
  }
  return undefined;
}
