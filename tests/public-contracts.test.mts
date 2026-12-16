import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { normalize, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

test('the IPC surface and all public contracts compile with just browser and ECMAScript libraries', () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const shared = resolve(root, 'shared') + sep
  const contracts = resolve(shared, 'contracts') + sep
  const entryPoints = readdirSync(contracts, {recursive: true, encoding: 'utf8'})
    .filter(name => name.endsWith('.mts')).map(name => resolve(contracts, name))
  const program = ts.createProgram([resolve(shared, 'ipc.mts'), ...entryPoints], {
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noUncheckedIndexedAccess: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
    lib: ['lib.es2024.d.ts', 'lib.dom.d.ts'],
  })
  for (const file of program.getSourceFiles()) {
    if (program.isSourceFileDefaultLibrary(file)) continue
    const name = normalize(file.fileName)
    assert.ok(name.startsWith(shared), `Dependency outside shared: ${relative(root, name)}`)
    if (!name.startsWith(contracts)) continue
    for (const node of file.statements) {
      const typeOnly = ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ||
        (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(node) && node.isTypeOnly)
      assert.ok(typeOnly, `Runtime code in ${relative(root, name)}: ${node.getText(file)}`)
    }
  }
  const errors = ts.getPreEmitDiagnostics(program)
  assert.deepEqual(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, '\n')), [])
})
