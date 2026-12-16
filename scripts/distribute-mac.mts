// Build both archives from one verified .app. Never replace a previous release
// or the developer's regular copy under release/BoTeam-darwin-arm64.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw Error('BoTeam installers require an Apple silicon Mac and arm64 Node.js.')

const root = fileURLToPath(new URL('../', import.meta.url))
const { version }: { version: string } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const output = resolve(process.argv[2] || join(root, 'release', 'v' + version))
if (existsSync(output)) throw Error('Output exists. Pass an unused directory to npm run dist:mac -- <dir>')
mkdirSync(dirname(output), { recursive: true })
const stage = mkdtempSync(join(dirname(output), '.boteam-release-'))
const files = join(stage, 'artifacts')
const payload = join(stage, 'volume')
const writable = join(stage, 'install.dmg')
const mount = join(stage, 'mount')
let mounted = false
const app = join(payload, 'BoTeam.app')
const base = 'BoTeam-' + version + '-macOS-arm64'
const dmg = base + '.dmg', zip = base + '.zip'

function run(program: string, ...args: string[]) {
  execFileSync(program, args, { cwd: root, stdio: 'inherit' })
}

try {
  mkdirSync(files)
  mkdirSync(payload)
  run(process.execPath, 'scripts/package.mts', stage)
  renameSync(join(stage, 'BoTeam-darwin-arm64', 'BoTeam.app'), app)
  symlinkSync('/Applications', join(payload, 'Applications'))
  copyFileSync(join(root, 'assets/dmg/layout.dsstore'), join(payload, '.DS_Store'))
  copyFileSync(join(root, 'assets/BoTeam.icns'), join(payload, '.VolumeIcon.icns'))
  // hdiutil copies the contents of the folder but drops its custom icon flag.
  // Set that on the volume itself before compressing the read-only installer.
  run('/usr/bin/hdiutil', 'create', '-quiet', '-volname', 'BoTeam', '-fs', 'HFS+', '-format', 'UDRW',
    '-srcfolder', payload, '-nospotlight', writable)
  mkdirSync(mount)
  run('/usr/bin/hdiutil', 'attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', mount, writable)
  mounted = true
  try {
    run('/usr/bin/SetFile', '-a', 'C', mount)
  } finally {
    run('/usr/bin/hdiutil', 'detach', '-quiet', mount)
    mounted = false
  }
  run('/usr/bin/hdiutil', 'convert', '-quiet', writable, '-format', 'UDZO', '-o', join(files, dmg))
  run('/usr/bin/hdiutil', 'verify', '-quiet', join(files, dmg))
  run('/usr/bin/ditto', '-c', '-k', '--keepParent', '--sequesterRsrc', app, join(files, zip))
  run('/usr/bin/unzip', '-tq', join(files, zip))
  const sums = []
  for (const file of [dmg, zip]) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(files, file))) hash.update(chunk)
    sums.push(hash.digest('hex') + '  ' + file)
  }
  writeFileSync(join(files, 'SHA256SUMS'), sums.join('\n') + '\n')
  renameSync(files, output)
  console.log(output + '\n' + sums.join('\n'))
} finally {
  if (mounted) console.error('Detach the temporary volume before cleaning up ' + stage)
  else rmSync(stage, { recursive: true, force: true })
}
