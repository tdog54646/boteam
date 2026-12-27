// Runs before npm ci for tag validation, then after dist:mac on the same runner.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isRecord, storedJson } from '../shared/guards.mts'

export function deliveryVersion(manifest: unknown, lock: unknown, tag?: string) {
  if (!isRecord(manifest) || typeof manifest.version!=='string' ||
      !/^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?$/iu.test(manifest.version) ||
      !isRecord(lock) || !isRecord(lock.packages) || !isRecord(lock.packages['']) ||
      manifest.version!==lock.version || manifest.version!==lock.packages[''].version)
    throw Error('Expected matching package and lockfile versions.')
  if (tag!==undefined && tag!=='v'+manifest.version) throw Error('The Git tag must be v'+manifest.version)
  return manifest.version
}

export async function verifyFiles(folder: string, version: string) {
  const name = 'BoTeam-'+version+'-macOS-arm64'
  const files = [name+'.dmg',name+'.zip']
  const entries = await readdir(folder,{withFileTypes:true})
  const allowed = new Set([...files,'SHA256SUMS'])
  if (entries.length!==allowed.size || !entries.every(e=>e.isFile() && allowed.has(e.name)))
    throw Error('The delivery directory must only contain the expected archives and SHA256SUMS.')
  let expected = ''
  for (const file of files) {
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(join(folder,file))) hash.update(bytes)
    expected += hash.digest('hex')+'  '+file+'\n'
  }
  if (await readFile(join(folder,'SHA256SUMS'),'utf8')!==expected)
    throw Error('The archive checksums do not match.')
  return {dmg:join(folder,name+'.dmg'),zip:join(folder,name+'.zip')}
}

function run(program: string, ...args: string[]) {
  execFileSync(program,args,{stdio:'inherit'})
}

async function verifyCopies(folder: string, version: string) {
  const {dmg,zip} = await verifyFiles(folder,version)
  const temp = await mkdtemp(join(tmpdir(),'boteam-ci-'))
  const mount = join(temp,'mount')
  let mounted = false
  try {
    await mkdir(mount)
    await mkdir(join(temp,'dmg'))
    await mkdir(join(temp,'zip'))
    run('/usr/bin/hdiutil','verify','-quiet',dmg)
    run('/usr/bin/hdiutil','attach','-readonly','-nobrowse','-noautoopen','-mountpoint',mount,dmg)
    mounted = true
    run('/usr/bin/ditto',join(mount,'BoTeam.app'),join(temp,'dmg','BoTeam.app'))
    run('/usr/bin/hdiutil','detach',mount)
    mounted = false
    run('/usr/bin/ditto','-x','-k',zip,join(temp,'zip'))
    for (const format of ['dmg','zip']) {
      const app = join(temp,format,'BoTeam.app')
      const plist = join(app,'Contents','Info.plist')
      const installed = execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw',plist],{encoding:'utf8'}).trim()
      if (installed!==version) throw Error('Unexpected '+format+' application version '+installed)
      run('/usr/bin/codesign','--verify','--deep','--strict',app)
      console.log('Checking startup from '+format)
      execFileSync(process.execPath,['scripts/verify-desktop.mts'],{
        stdio:'inherit',
        env:{...process.env,BOTEAM_TEST_EXECUTABLE:join(app,'Contents','MacOS','BoTeam')},
      })
    }
  } finally {
    // Never recursively clean a directory containing an attached disk image.
    if (mounted) run('/usr/bin/hdiutil','detach',mount)
    await rm(temp,{recursive:true,force:true})
  }
}

if (import.meta.main) {
  const version = deliveryVersion(storedJson(await readFile('package.json','utf8')),
    storedJson(await readFile('package-lock.json','utf8')),
    process.env.GITHUB_REF_TYPE==='tag' ? process.env.GITHUB_REF_NAME || '' : undefined)
  if (process.platform!=='darwin' || process.arch!=='arm64') throw Error('Expected an Apple silicon runner.')
  if (process.argv[2]==='version') console.log('BoTeam '+version+' for macOS arm64')
  else if (process.argv[2]==='verify' && process.argv[3]) await verifyCopies(resolve(process.argv[3]),version)
  else throw Error('Expected version or verify <directory>.')
}
