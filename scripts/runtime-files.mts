import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

function imports(file: string, code: string) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const paths = new Set<string>()
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) paths.add(node.moduleSpecifier.text)
      return
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0]
      if (!arg || !ts.isStringLiteralLike(arg)) throw Error(`Runtime import needs a literal path in ${file}`)
      paths.add(arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return paths
}

// Follow emitted import, export-from, import() and require() paths. The sandbox
// preload and Claude's child process are separate entries, outside that graph.
export function runtimeFiles(root: string) {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const packages = ['electron', ...Object.keys(manifest.dependencies)]
  const preload = 'dist/desktop/preload.cjs'
  const guest = 'dist/desktop/plugins/guest.cjs'
  const editor = 'dist/desktop/plugins/editor-guest.cjs'
  const worker = 'dist/desktop/plugins/worker-entry.cjs'
  function collect(entries: string[], allowed: (file: string) => boolean, desktop = false) {
    const files = new Set(entries)
    for (const file of files) {
      if (!allowed(file) || !/\.[cm]js$/.test(file)) throw Error(`Invalid runtime file ${file}`)
      const code = readFileSync(join(root, file), 'utf8')
      for (const specifier of imports(file, code)) {
        if ((file === preload || file === guest || file === editor) && specifier !== 'electron') throw Error(`Sandboxed preload cannot import ${specifier}`)
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
          files.add(posix.join(posix.dirname(file), specifier))
        } else if (!isBuiltin(specifier) && !(desktop && packages.some(name => specifier === name || specifier.startsWith(name + '/')))) {
          throw Error(`Undeclared runtime dependency ${specifier} in ${file}`)
        }
      }
    }
    return files
  }
  const gateway = 'dist/services/claude-gateway/'
  const slack = ['dist/services/slack-host.mjs', 'dist/services/slack-platform.mjs']
  return {
    desktop: collect([manifest.main, preload, guest, editor, worker], file => /^dist\/(desktop|services|shared)\//.test(file), true),
    gateway: collect([gateway + 'launch.mjs', gateway + 'helper.mjs'], file => file.startsWith(gateway)),
    slack: collect(slack, file => slack.includes(file)),
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const files = runtimeFiles(fileURLToPath(new URL('../', import.meta.url)))
  for (const [name, modules] of Object.entries(files)) console.log(`${name} runtime includes ${modules.size} files`)
}
