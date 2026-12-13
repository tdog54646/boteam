// Adapters declare candidate modes. These two additionally need a capability
// from the current native session before a change can be committed.
type Capability = 'autoReview' | 'workspaceAuto'
const capabilities = new Map<string, Capability>([['auto-review', 'autoReview'], ['workspace-auto', 'workspaceAuto']])
export const permissionCapability = (mode?: string | null) => mode ? capabilities.get(mode) : undefined

export function permissionModesForCatalog(modes: readonly string[], catalog?: Partial<Record<Capability, boolean>> | null, selected?: string | null) {
  return modes.filter(mode => {
    const capability = permissionCapability(mode)
    return !capability || mode === selected || catalog == null || catalog[capability] === true
  })
}
