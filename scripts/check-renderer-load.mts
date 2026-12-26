// Verify the real production import graph, including Vite's shared chunks.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build, normalizePath, type Rolldown } from 'vite'

const bundle = await build({ base: './', logLevel: 'error', build: { write: false } })
const chunks = new Map([bundle].flat().flatMap(result => {
  assert.ok('output' in result, 'Expected a single build, not a watch session')
  return result.output
})
  .filter(item => item.type === 'chunk').map(item => [item.fileName, item]))
function staticImports(roots: Rolldown.OutputChunk[]) {
  const reached = new Set(roots)
  for (const chunk of reached) {
    for (const file of chunk.imports) {
      const dependency = chunks.get(file)
      if (dependency) reached.add(dependency)
    }
  }
  return reached
}
const startup = staticImports([...chunks.values()].filter(chunk => chunk.isEntry))
assert.ok(startup.size)
const kb = (size: number) => (size / 1000).toFixed(1) + ' kB'
const bytes = (transform: (code: string) => Buffer) => [...startup].reduce((sum, chunk) => sum + transform(chunk.code).length, 0)
console.log('Startup JS:', kb(bytes(code => Buffer.from(code))), 'gzip:', kb(bytes(gzipSync)))
const includes = (items: Iterable<Rolldown.OutputChunk>, part: string) =>
  [...items].some(chunk => chunk.moduleIds.some(id => id.includes(part)))
// Type-only references disappear at build time. Check lazy chunks too.
for (const directory of ['desktop', 'services']) {
  const prefix = normalizePath(fileURLToPath(new URL('../' + directory + '/', import.meta.url)))
  const leaks = [...chunks.values()].flatMap(chunk => chunk.moduleIds).filter(id => id.startsWith(prefix))
  assert.deepEqual(leaks, [], 'Renderer imports server-side modules from ' + directory)
}
const conversation = staticImports([...chunks.values()].filter(chunk => includes([chunk], '/src/Conversation.tsx')))
assert.ok(conversation.size && includes(chunks.values(), '/src/FilePreviewView.tsx'))
assert.ok(!includes(startup, '/src/Conversation.tsx'), 'loading the home screen eagerly loads chat history components')
assert.ok(!includes(conversation, '/src/FilePreviewView.tsx'), 'opening a conversation eagerly loads the document viewer')
for (const part of [
  'node_modules/katex/', 'node_modules/pdfjs-dist/', 'node_modules/@xterm/xterm/',
  '/src/BotSettings.tsx', '/src/ChannelSetupDialog.tsx', '/src/Bots.tsx', '/src/BotManagedSlack.tsx',
  '/src/AgentSettings.tsx', '/src/AppSettings.tsx', '/src/AgentInstallation.tsx', '/src/Schedules.tsx',
  '/src/workspace/compare.ts', '/src/plugins/PluginsPage.tsx', '/src/plugins/PluginActions.tsx', '/src/plugins/PluginStage.tsx',
]) {
  assert.ok(includes(chunks.values(), part), 'missing feature: ' + part)
  assert.ok(!includes(startup, part), 'eagerly loaded on the home screen: ' + part)
}
for (const part of ['/src/plugins/PluginsPage.tsx', '/src/plugins/PluginActions.tsx', '/src/plugins/PluginStage.tsx']) {
  assert.ok(!includes(conversation, part), 'eagerly loaded in a plain conversation: ' + part)
}
assert.ok(!includes(conversation, 'node_modules/katex/'), 'a plain chat should not load a formula renderer')
const math = [...chunks.values()].flatMap(chunk => chunk.moduleIds).filter(id => id.endsWith('/katex/dist/katex.mjs'))
assert.equal(math.length, 1, 'inline, block and fenced math should share the same KaTeX runtime')
