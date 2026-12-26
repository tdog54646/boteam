import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runtimeFiles } from '../scripts/runtime-files.mts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'boteam-runtime-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const put = (name: string, value: string) => writeFileSync(join(root, name), value)
  for (const dir of ['dist/desktop/plugins', 'dist/shared', 'dist/services/claude-gateway']) mkdirSync(join(root, dir), {recursive:true})
  put('package.json', JSON.stringify({main:'dist/desktop/main.mjs', dependencies: {sdk:'1'}}))
  put('dist/desktop/main.mjs', "import 'electron'; import 'sdk/client'; import('./lazy.mjs')")
  put('dist/desktop/lazy.mjs', "import '../shared/state.mjs'")
  put('dist/shared/state.mjs', "export * from '../services/claude-gateway/rate-limits.mjs'")
  put('dist/shared/unused.mjs', "export {}")
  put('dist/desktop/preload.cjs', "require('electron')")
  put('dist/desktop/plugins/guest.cjs', "require('electron')")
  put('dist/desktop/plugins/editor-guest.cjs', "require('electron')")
  put('dist/desktop/plugins/worker-entry.cjs', "require('node:vm')")
  put('dist/services/slack-host.mjs', "import './slack-platform.mjs'")
  put('dist/services/slack-platform.mjs', '')
  put('dist/services/claude-gateway/launch.mjs', "await import('./server.mjs')")
  put('dist/services/claude-gateway/helper.mjs', '')
  put('dist/services/claude-gateway/server.mjs', "import 'node:fs'")
  put('dist/services/claude-gateway/rate-limits.mjs', "export {}")
  return {root, put}
}

test('the desktop artifact follows compiled imports, dynamic modules and shared service code only', t => {
  const {root} = fixture(t)
  assert.deepEqual([...runtimeFiles(root).desktop].sort(), [
    'dist/desktop/lazy.mjs', 'dist/desktop/main.mjs', 'dist/desktop/plugins/editor-guest.cjs', 'dist/desktop/plugins/guest.cjs',
    'dist/desktop/plugins/worker-entry.cjs', 'dist/desktop/preload.cjs',
    'dist/services/claude-gateway/rate-limits.mjs', 'dist/shared/state.mjs',
  ])
})

test('missing runtime code, source paths, dev dependencies and sandbox imports stop packaging', t => {
  const {root, put} = fixture(t)
  for (const specifier of ['./missing.mjs', '../../desktop/private.mts', 'dev-only']) {
    put('dist/desktop/lazy.mjs', "await import('" + specifier + "')")
    assert.throws(() => runtimeFiles(root), error => (error as Error).message.includes(specifier.split('/').at(-1)!))
  }
  put('dist/desktop/lazy.mjs', '')
  put('dist/desktop/preload.cjs', "require('./lazy.mjs')")
  assert.throws(() => runtimeFiles(root), /preload/)
})

test('runtime dependency checks distinguish module calls from object methods', t => {
  const {root, put} = fixture(t)
  put('dist/desktop/lazy.mjs', "store.require('user-setting'); registry.import('a-name'); await import(`../shared/state.mjs`)")
  assert.ok(runtimeFiles(root).desktop.has('dist/shared/state.mjs'))
})

test('packaging cannot determine variable import paths or preload requires', t => {
  const {root, put} = fixture(t)
  put('dist/desktop/lazy.mjs', 'await import(plugin)')
  assert.throws(() => runtimeFiles(root), /literal.*lazy\.mjs/)
  put('dist/desktop/lazy.mjs', '')
  put('dist/desktop/preload.cjs', 'require(name)')
  assert.throws(() => runtimeFiles(root), /literal.*preload\.cjs/)
})

test('each standalone service works without the desktop, other services or installed packages', t => {
  const {root, put} = fixture(t)
  put('dist/services/claude-gateway/server.mjs', "import '../slack-platform.mjs'")
  assert.throws(() => runtimeFiles(root), /slack-platform/)
  put('dist/services/claude-gateway/server.mjs', "import 'sdk/client'")
  assert.throws(() => runtimeFiles(root), /sdk/)
  put('dist/services/claude-gateway/server.mjs', '')
  put('dist/services/slack-host.mjs', "import './claude-gateway/server.mjs'")
  assert.throws(() => runtimeFiles(root), /server/)
})

test('the plugin guest is a sandbox preload and cannot inherit Node imports',t=>{
  const {root,put}=fixture(t)
  put('dist/desktop/plugins/guest.cjs',"require('node:fs')")
  assert.throws(()=>runtimeFiles(root),/preload/)
})
