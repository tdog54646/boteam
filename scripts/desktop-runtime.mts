// Acceptance tests exercise the compiled Electron modules, even when run from source.
// Resolve their types without requiring a previous build or importing the app early.
interface DesktopModules {
  accounts: typeof import('../desktop/accounts.mts')
  'adapters/antigravity-actions': typeof import('../desktop/adapters/antigravity-actions.mts')
  'adapters/codex-slash': typeof import('../desktop/adapters/codex-slash.mts')
  database: typeof import('../desktop/database.mts')
  main: typeof import('../desktop/main.mts')
  'workspace-panel': typeof import('../desktop/workspace-panel.mts')
  workspace: typeof import('../desktop/workspace.mts')
}

export function loadDesktop<K extends keyof DesktopModules>(name: K): Promise<DesktopModules[K]> {
  return import(`../dist/desktop/${name}.mjs`)
}
