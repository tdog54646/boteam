import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { packager, type Options } from '@electron/packager'
import { runtimeFiles } from './runtime-files.mts'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, resolve } from 'node:path'
import { bundleId, macSigning, verifyMacSignature } from './mac-signing.mts'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const { desktop } = runtimeFiles(root)
if (!existsSync(join(root, 'dist/index.html'))) throw Error('Run npm run build before packaging.')
const pty = '/node_modules/node-pty'
const runtimeDirs = [pty + '/lib', pty + '/build/Release', pty + '/prebuilds/' + process.platform + '-' + process.arch]
// Use the lockfile's resolved production tree, including nested dependency
// versions. The native PTY still only needs its platform-specific runtime.
const lock: { packages: Record<string, { dev?: boolean }> } =
  JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'))
const packages = new Set(Object.entries(lock.packages)
  .filter(([path, info]) => path && !info.dev && path !== 'node_modules/node-pty')
  .map(([path]) => '/' + path))
const runtime = new Set([...desktop].map(file => '/' + file))
const parents = new Set<string>()
for (const path of [...packages, ...runtime]) {
  for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) parents.add(parent)
}
function ignore(file: string) {
  if (file === '/vendor' || /^\/vendor\/orca-editors(\/|$)/.test(file)) return false
  if (file === '/dist/licenses') return true // copied outside the ASAR below
  if (/^\/dist\/(desktop|shared|services)(\/|$)/.test(file)) return !runtime.has(file) && !parents.has(file)
  if (!file || /^\/dist(\/|$)|^\/package\.json$/.test(file)) return false
  if ([pty + '/LICENSE', pty + '/package.json'].includes(file)) return false
  // Keep runtime sources, native modules and licenses. Type declarations are build inputs.
  if (/\.(?:pdb|map|test\.js|d\.[cm]?ts)$/.test(file)) return true
  if (parents.has(file)) return false
  const modulePath = file.match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]
  // Omit upstream test fixtures, including nested archives in thread-stream.
  if (modulePath && packages.has(modulePath)) return /\/(?:\.github|__tests__|tests?|benchmarks?)(\/|$)/.test(file.slice(modulePath.length))
  return !runtimeDirs.some(dir => dir === file || dir.startsWith(file + '/') || file.startsWith(dir + '/'))
}
const out = resolve(process.argv[2] || join(root, 'release'))
const signing = process.platform === 'darwin' ? await macSigning() : null
const licenses = join(root, 'dist/licenses')
for (const file of ['BoTeam.txt', 'desktop.txt', 'renderer.txt'])
  if (!existsSync(join(licenses, file))) throw Error('Missing license file ' + file + '. Run npm run build first.')
const options: Options = {
  dir: root,
  name: 'BoTeam',
  appBundleId: bundleId,
  appCopyright: '© 2026 BoTeam contributors',
  // Electron can defer its development download until first launch. Use the
  // exact runtime extracted by Packager, including on a fresh npm ci.
  afterExtract: [({ buildPath }) => {
    copyFileSync(join(buildPath, 'LICENSE'), join(licenses, 'Electron.txt'))
    copyFileSync(join(buildPath, 'LICENSES.chromium.html'), join(licenses, 'LICENSES.chromium.html'))
  }],
  extraResource: [licenses],
  protocols: [{ name: 'BoTeam 聊天', schemes: ['boteam'] }],
  icon: join(root, 'assets/BoTeam.icns'),
  overwrite: true,
  // The sharp native addon loads its sibling libvips dylib through @rpath.
  asar: { unpackDir: 'node_modules/node-pty', unpack: '**/*.{node,dylib}' },
  prune: false,
  ignore,
}
if (signing) {
  // Finish signing and verification before replacing a working installation.
  mkdirSync(out, { recursive: true })
  const staging = mkdtempSync(join(out, '.package-'))
  const previous = join(staging, 'previous')
  try {
    const [folder] = await packager({ ...options, out: staging, osxSign: signing.osxSign })
    if (!folder) throw Error('Packager produced no application bundle')
    const bundle = join(folder, 'BoTeam.app')
    signing.sign?.(bundle)
    verifyMacSignature(bundle, signing.verifyRequirement)
    const target = join(out, basename(folder))
    if (existsSync(target)) renameSync(target, previous)
    try {
      renameSync(folder, target)
    } catch (error) {
      if (existsSync(previous) && !existsSync(target)) renameSync(previous, target)
      throw error
    }
    rmSync(previous, { recursive: true, force: true })
    console.log(target)
  } finally {
    if (!existsSync(previous)) rmSync(staging, { recursive: true, force: true })
  }
} else {
  const result = await packager({ ...options, out })
  console.log(result.join('\n'))
}
