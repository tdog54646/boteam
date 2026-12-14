import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// The host wires these modules together. Business code consumes narrower
// capabilities, including when the import would be erased by TypeScript.
const workspaceHosts = new Set([
  'desktop/main.mts', 'desktop/window-ipc.mts', 'desktop/window-commands.mts',
  'desktop/window-data.mts', 'desktop/workspace-commands.mts', 'desktop/workspace-snapshot.mts',
])

// Only the published Slack and gateway protocols may cross into the desktop.
// The two services are shipped separately and must remain self-contained.
function allowed(from: string, to: string, typesOnly: boolean) {
  if (to === 'desktop/workspace.mts') return workspaceHosts.has(from)
  const layer = from.split('/')[0]
  if (layer === 'services') {
    return to.startsWith('services/') &&
      from.startsWith('services/claude-gateway/') === to.startsWith('services/claude-gateway/')
  }
  if (to.startsWith(layer + '/') || to.startsWith('shared/')) return true
  return layer === 'desktop' && (to === 'services/claude-gateway/rate-limits.mts' ||
    typesOnly && (to === 'services/claude-gateway/protocol.mts' || to === 'services/slack-host.mts'))
}

function references(file: ts.SourceFile, edge: (path: string, typesOnly: boolean) => void) {
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const path = node.moduleSpecifier
      if (!path || !ts.isStringLiteralLike(path)) return
      const clause = ts.isImportDeclaration(node) ? node.importClause : node
      // With verbatimModuleSyntax, import { type T } still runs the module.
      edge(path.text, Boolean(clause?.isTypeOnly))
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      edge(node.argument.literal.text, true)
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      const path = node.arguments[0]
      if (path && ts.isStringLiteralLike(path)) edge(path.text, false)
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
}

// Domain schemas, leaf adapters and storage must be independent even at
// type level. Desktop orchestration still has type-only back references.
function checkTypeEdges(file: string) {
  return !file.startsWith('desktop/') ||
    /^desktop\/(?:adapters\/|google\/|channels\/|turns\/|workspace-resources\.|workspace-types\.|account-(?:data|fields)\.|database\.|rows\.|native-catalogs\.)/.test(file)
}

export function checkArchitecture(root: string) {
  const config = ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile)
  if (config.error) throw Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
  const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root)
  const cache = ts.createModuleResolutionCache(root, s => s, options)
  const graph = new Map<string, Set<string>>()
  const errors: string[] = []
  const name = (path: string) => relative(root, path).split(sep).join('/')
  for (const file of fileNames) {
    const from = name(file)
    if (!/^(desktop|src|shared|services)\//.test(from)) continue
    const edges = new Set<string>()
    graph.set(from, edges)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
    references(source, (path, typesOnly) => {
      if (!typesOnly && /^(src|shared)\//.test(from) && (isBuiltin(path) || path === 'electron')) {
        errors.push(from + ' -> ' + path)
      }
      const target = ts.resolveModuleName(path, file, options, ts.sys, cache).resolvedModule
      if (!target || target.isExternalLibraryImport) return
      const to = name(target.resolvedFileName)
      if (!allowed(from, to, typesOnly)) errors.push(from + ' -> ' + to)
      if (!typesOnly || checkTypeEdges(from)) edges.add(to)
    })
  }

  const visited = new Set<string>(), path: string[] = []
  function check(file: string) {
    const index = path.indexOf(file)
    if (index >= 0) {
      const label = checkTypeEdges(file) ? 'Dependency cycle' : 'Runtime cycle'
      errors.push(label + ': ' + [...path.slice(index), file].join(' -> '))
    }
    if (visited.has(file)) return
    visited.add(file)
    path.push(file)
    for (const next of graph.get(file) ?? []) check(next)
    path.pop()
  }
  for (const file of graph.keys()) check(file)
  if (!graph.size) errors.push('No production modules found')
  return { modules: graph.size, errors }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const { modules, errors } = checkArchitecture(fileURLToPath(new URL('../', import.meta.url)))
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exitCode = 1
  } else console.log('Checked ' + modules + ' production modules for dependency boundaries and runtime cycles')
}
