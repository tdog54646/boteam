// Runtime packages stay external to Vite. Keep their notices readable without
// extracting app.asar, including the nested versions from the production tree.
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const out = join(root, 'dist/licenses')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
type LockedPackage = { version?: string; license?: string; dev?: boolean; optional?: boolean }
const lock: { packages: Record<string, LockedPackage> } = JSON.parse(read('package-lock.json'))
// Vite lists remark-math but its published package omits the license file.
const renderer = read('dist/licenses/renderer.txt').split(/^## /m)
for (const [i, notice] of renderer.entries()) {
  if (!i || notice.trim().includes('\n')) continue
  if (!notice.startsWith('remark-math - ')) throw Error('Missing renderer notice for ' + notice.trim())
  renderer[i] = notice.trim() + '\n\nSee remark-math.txt\n\n'
}
writeFileSync(join(out, 'renderer.txt'), renderer.join('## '))

const notices = []
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path || info.dev || (info.optional && !existsSync(join(root, path)))) continue
  const { name, version }: { name: string; version: string } = JSON.parse(read(path + '/package.json'))
  if (version !== info.version) throw Error('Run npm ci to install the locked version of ' + name)
  const files = readdirSync(join(root, path)).filter(file => /^(license|licence|copying|notice|copyright)([.-]|$)/i.test(file))
  let text = files.map(file => read(path + '/' + file).trim()).join('\n\n')
  if (!text && existsSync(join(root, path, 'README.md'))) {
    const readme = read(path + '/README.md')
    if (name.startsWith('@img/sharp-libvips-')) text = readme
    else text = readme.match(/\(The MIT License\)[\s\S]+/)?.[0] ?? ''
  }
  // These packages declare MIT in their manifests but omit the license text.
  if (!text && info.license === 'MIT' && ['whatsapp-rust-bridge', '@wecom/aibot-node-sdk'].includes(name))
    text = 'See additional-mit.txt'
  if (!text) throw Error('Missing third-party notice for ' + name)
  notices.push('## ' + name + ' ' + version + ' (' + info.license + ')\n\n' + text.trim())
}

for (const [source, name] of [
  ['LICENSE', 'BoTeam.txt'],
  ['THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md'],
  ['desktop/licenses/lovecast.txt', 'lovecast.txt'],
  ['desktop/google/LICENSE', 'lovecast-google.txt'],
] as const) copyFileSync(join(root, source), join(out, name))
writeFileSync(join(out, 'desktop.txt'), notices.join('\n\n') + '\n')
console.log('Collected notices for ' + notices.length + ' desktop packages')
