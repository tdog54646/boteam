// Only test fixtures retain the retired catalog. Seed installations as they were
// persisted by previous BoTeam releases, without loading them into new profiles.
import type { Workspace } from '../../../desktop/workspace.mts'
import { parsePlugin } from '../../../desktop/plugins/manifest.mts'
import { builtinPlugins } from './catalog.mts'
import { ink } from './ink.mts'
import { board } from './board.mts'
import { jsonLens } from './json-lens.mts'
import { sheet } from './sheet.mts'
import { compare } from './compare.mts'
import { markdownDesk } from './markdown-desk.mts'
import { photoLab } from './photo-lab.mts'
import { palette } from './palette.mts'
import { systemMonitor } from './system-monitor.mts'
import { chatInsights } from './chat-insights.mts'
import { referenceDesk } from './reference-desk.mts'
import { remoteSearch } from './remote-search.mts'

export const legacyApps = [ink, board, jsonLens, sheet, compare, markdownDesk,
  photoLab, palette, systemMonitor, chatInsights, referenceDesk, remoteSearch]
export const legacyTemplates = builtinPlugins.filter(item=>['session-review','brief-library'].includes(item.id))

export function seedLegacy(ws:Workspace, plugins:typeof builtinPlugins) {
  ws.db.transaction(()=>{
    for (const manifest of plugins) {
      ws.plugins.store.install(parsePlugin(Buffer.from(JSON.stringify(manifest))), 'builtin')
    }
    ws.plugins.store.publish()
  })
}
