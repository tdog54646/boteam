import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { checkArchitecture } from '../scripts/check-architecture.mts'

function analyze(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'boteam-boundaries-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { moduleResolution: 'Bundler', paths: { '@/*': ['./*'] } },
  }))
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), source)
  }
  return checkArchitecture(root).errors.join('\n')
}

test('type imports, re-exports, aliases and lazy imports all respect application boundaries', t => {
  const errors = analyze(t, {
    'src/screen.tsx': "import type { A } from '../desktop/workspace.mts'",
    'shared/model.mts': "export type B = import('@/desktop/workspace.mts').A",
    'services/worker.mts': "export * from '../shared/model.mts'",
    'desktop/workspace.mts': "export type A = string; import('../src/screen')",
    'desktop/native-catalogs.mts': "import type { A } from './workspace.mts'",
    'desktop/bot-profiles.mts': "import type { A } from './workspace.mts'",
    'desktop/channels.mts': "export type B = import('./workspace.mts').A",
    'desktop/turns/run.mts': "export type { A } from '../workspace.mts'",
    'desktop/preload.cts': "require('../src/screen')",
  })
  for (const name of ['screen.tsx', 'model.mts', 'worker.mts', 'workspace.mts', 'run.mts', 'native-catalogs.mts', 'bot-profiles.mts', 'channels.mts', 'preload.cts']) {
    assert.ok(errors.split('\n').some(line => line.includes('/' + name + ' -> ')), errors)
  }
})

test('whole type-only imports close a dependency cycle without a desktop runtime cycle', t => {
  const errors = analyze(t, {
    'desktop/main.ts': "import { value } from './view'; export type A = typeof value",
    'desktop/view.ts': "import type { A } from './main'; export const value = 1",
    'desktop/bridge.mts': "import '../shared/data.mts'",
    'shared/data.mts': 'export const id = 1',
  })
  assert.doesNotMatch(errors,/Runtime cycle/)
  assert.match(errors,/Dependency cycle.*desktop\/main.ts/)
})

test('verbatim module syntax keeps named type-only specifiers as a side-effect import', t => {
  const errors = analyze(t, {
    'desktop/main.ts': "import './view'; export type A = string",
    'desktop/view.ts': "import { type A } from './main'",
    'src/link.ts': "export { type BrowserWindow } from 'electron'",
  })
  assert.match(errors, /Runtime cycle.*desktop\/main.ts/)
  assert.match(errors, /src\/link.ts -> electron/)
})

test('renderer and shared presentation types must be acyclic too', t => {
  const errors = analyze(t, {
    'src/model.ts': "export type Item = ReturnType<typeof import('./view').view>",
    'src/view.ts': "import type { Item } from './model'; export function view() {return 1}",
    'shared/a.ts': "import type { B } from './b'; export type A = string",
    'shared/b.ts': "import type { A } from './a'; export type B = A",
  })
  assert.match(errors, /cycle.*src\/model.ts/)
  assert.match(errors, /cycle.*shared\/a.ts/)
})

test('data readers, protocol types and tool schemas stay independent of their implementations', t => {
  const errors = analyze(t, {
    'desktop/database.mts': "import './adapters/types.mts'; export type Row = string",
    'desktop/adapters/types.mts': "import type { Row } from '../database.mts'; export type A = Row",
    'desktop/google/inputs.mts': "import type { B } from './files.mts'; export type A = string",
    'desktop/google/files.mts': "import type { A } from './inputs.mts'; export type B = A",
    'desktop/channels/types.mts': "import type { C } from './fields.mts'; export type A = string",
    'desktop/channels/fields.mts': "import type { A } from './types.mts'; export type C = A",
  })
  assert.match(errors, /cycle.*desktop\/database.mts/)
  assert.match(errors, /cycle.*desktop\/google\/inputs.mts/)
  assert.match(errors, /cycle.*desktop\/channels\/types.mts/)
})

test('a lazy runtime cycle is reported with its full path', t => {
  const errors = analyze(t, {
    'src/a.ts': "export * from './b'",
    'src/b.ts': "import('./c')",
    'src/c.ts': "import './a'",
  })
  assert.match(errors, /cycle.*src\/a.ts -> src\/b.ts -> src\/c.ts -> src\/a.ts/)
})

test('query modules, dispatch and snapshots cannot depend on a workspace or reintroduce a type cycle', t=>{
  const errors=analyze(t,{
    'desktop/workspace.mts': 'export class Workspace {}',
    'desktop/workspace-snapshot.mts': "import type { Workspace } from './workspace.mts'",
    'desktop/workspace-commands.mts': "export type Root=import('./workspace.mts').Workspace",
    'desktop/queries/one.mts': "import type { Workspace } from '../workspace.mts'; export type X=import('./two.mts').Y",
    'desktop/queries/two.mts': "import type { X } from './one.mts'; export type Y=X",
    'desktop/bot-services.mts': "import './bot-card.mts'; export type X=string",
    'desktop/bot-card.mts': "import type { X } from './bot-services.mts'",
  })
  for(const name of ['queries/one','workspace-commands','workspace-snapshot'])
    assert.ok(errors.includes('desktop/'+name+'.mts -> desktop/workspace.mts'),errors)
  assert.match(errors,/cycle.*queries\/one/)
  assert.match(errors,/cycle.*bot-services/)
})

test('read projections take host capabilities by injection and do not perform desktop I/O', t => {
  const errors = analyze(t, {
    'desktop/database.mts': 'export class Database {}',
    'desktop/queries/ok.mts': "import type { Database } from '../database.mts'; import { createHash } from 'node:crypto'",
    'desktop/queries/bad.mts': "import { Database } from '../database.mts'; import 'node:fs'; import('electron')",
    'desktop/queries/other.mts': "export * from './ok.mts'",
  })
  assert.match(errors,/bad.mts -> desktop\/database.mts/)
  assert.match(errors,/bad.mts -> node:fs/)
  assert.match(errors,/bad.mts -> electron/)
  assert.doesNotMatch(errors,/ok.mts ->|other.mts ->/)
})
