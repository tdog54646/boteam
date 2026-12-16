import type { Workspace } from '../../desktop/workspace.mts'
import type { WorkspaceCommand, WorkspaceResult } from '../../desktop/workspace-commands.mts'
import type { WindowContext } from '../../desktop/workspace-types.mts'
import type { ArgsFor, Payload } from '../../shared/ipc.mts'

// Helpers merge the caller's fields with IDs and defaults from the active fixture.
export function command<K extends WorkspaceCommand>(
  workspace: Workspace, method: K, payload: Partial<Payload<K>>, context?: Partial<WindowContext>,
): Promise<WorkspaceResult<K>> {
  return workspace.handle<K>(method, ...[payload] as unknown as ArgsFor<K>, context)
}
