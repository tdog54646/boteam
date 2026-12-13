import type { BotRow } from './rows.mts'
import { errorCode } from './errors.mts'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

type HomePaths = ReturnType<typeof locations>
interface HomeClaim { id: string, folder: string, dev: string, ino: string, stage?: string }

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const fold = (name: string) => name.normalize('NFKC').toUpperCase().toLowerCase()
const changed = () => new Error('Bot 目录或归属记录已被替换，请检查工作区后重试。')
const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false, bigint: true })
const sameDirectory = (current: ReturnType<typeof stat>, claim: HomeClaim) =>
  current?.isDirectory() && String(current.dev) === claim.dev && String(current.ino) === claim.ino
const invalidCharacter = /[<>:"/\\|?*\p{Cc}\p{Cf}]/u
const reservedDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)[ ]*(?:\.|$)/i

export function legacyBotFolder(root: string, id: string) {
  return join(root, 'workspaces', '.bots', hash(id))
}

export function botHomesRoot(root: string) {
  const home = homedir()
  const config = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || join(home, '.config')
  const production = resolve(config, 'BoTeam')
  const profile = resolve(root)
  const isProduction = profile === production || (stat(profile) && stat(production) &&
    realpathSync.native(profile) === realpathSync.native(production))
  return isProduction ? join(home, '.boteam', 'bots') : join(profile, 'bots')
}

export function safeBotFolderName(name: unknown) {
  const clean = String(name ?? '').normalize('NFC').trim().replace(/^[. ]+|[. ]+$/gu, '')
  let result = ''
  for (const char of clean) {
    const next = invalidCharacter.test(char) ? '-' : char
    if (Buffer.byteLength(result + next) > 120) break
    result += next
  }
  result = result.replace(/[. ]+$/u, '') || 'bot'
  return reservedDevice.test(result) ? 'bot-' + result : result
}

export function isBotHomeFolderName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && !name.startsWith('.') && !/[. ]$/.test(name) &&
    Buffer.byteLength(name) <= 220 && !invalidCharacter.test(name) && !reservedDevice.test(name)
}

function directory(path: string, create: boolean) {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }) }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error }
  }
  const current = stat(path)
  if (current && !current.isDirectory()) throw changed()
}

function locations(root: string, id: string, create: boolean) {
  const base = botHomesRoot(root)
  const legacy = legacyBotFolder(root, id)
  const registry = join(dirname(legacy), '.owners')
  for (const path of [join(root, 'workspaces'), dirname(legacy), registry]) directory(path, create)
  if (dirname(base) !== resolve(root)) directory(dirname(base), create)
  directory(base, create)
  return { base, legacy, registry }
}

const claimPath = (registry: string, folder: string) => join(registry, hash(fold(folder)) + '.json')

function readClaim(path: string, id?: string): HomeClaim | null {
  let fd
  try {
    // O_NOFOLLOW is unavailable on Windows. Check the named entry as well as
    // the opened descriptor, including the short publication window for a link.
    const named = stat(path)
    if (!named) return null
    if (!named.isFile()) throw changed()
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const file = fstatSync(fd, { bigint: true })
    if (file.dev !== named.dev || file.ino !== named.ino || file.size > 8192n) throw changed()
    const claim = JSON.parse(readFileSync(fd, 'utf8'))
    if (!isBotHomeFolderName(claim?.folder) || typeof claim.id !== 'string' ||
        !/^\d+$/.test(claim.dev) || !/^\d+$/.test(claim.ino) ||
        (claim.stage != null && !/^\.creating-[\w-]+$/.test(claim.stage))) throw changed()
    const expected = id == null ? hash(fold(claim.folder)) : 'id-' + hash(id)
    if (basename(path) !== expected + '.json' || (id != null && claim.id !== id)) throw changed()
    return claim
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Publish a complete, exclusive record before moving a Bot or committing its
// relative name to SQLite. Opening the same Bot retries that sequence after a crash.
function reserve(registry: string, path: string, claim: HomeClaim) {
  const temp = join(registry, '.' + randomUUID())
  writeFileSync(temp, JSON.stringify(claim), { flag: 'wx', mode: 0o600 })
  try {
    linkSync(temp, path)
    return true
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return false
    throw error
  } finally {
    unlinkSync(temp)
  }
}

function aliasFolder(paths: HomePaths) {
  const target = readlinkSync(paths.legacy)
  const folder = basename(target)
  if (!isBotHomeFolderName(folder) || resolve(target) !== target ||
      realpathSync.native(dirname(target)) !== realpathSync.native(paths.base)) throw changed()
  return folder
}

function lookup(paths: HomePaths, id: string, folder?: string | null) {
  const { registry, legacy } = paths
  const alias = stat(legacy)
  if (alias?.isSymbolicLink()) {
    const name = aliasFolder(paths)
    const claim = readClaim(claimPath(registry, name))
    if (claim?.id !== id || claim.folder !== name) throw changed()
    return claim
  }
  if (alias && !alias.isDirectory()) throw changed()
  if (folder) {
    if (!isBotHomeFolderName(folder)) throw changed()
    const known = readClaim(claimPath(registry, folder))
    if (known?.id === id) return known
  }
  if (!stat(registry)) return null
  for (const entry of readdirSync(registry)) {
    if (!/^[0-9a-f]{64}\.json$/.test(entry)) continue
    const claim = readClaim(join(registry, entry))
    if (claim?.id === id) return claim
  }
  return null
}

// Backups only export homes vouched for by the private registry. The editable
// bot.json file cannot establish ownership of a filesystem directory.
export function registeredBotHome(root: string, id: string, folder?: string | null) {
  const paths = locations(root, id, false)
  const claim = lookup(paths, id, folder)
  if (!claim) return null
  const target = join(paths.base, claim.folder)
  const current = stat(target)
  if (!current) return null
  if (!sameDirectory(current, claim)) throw changed()
  return target
}

function finish(paths: HomePaths, claim: HomeClaim) {
  const { base, legacy } = paths
  const homePath = join(base, claim.folder)
  const source = claim.stage ? join(base, claim.stage) : legacy
  if (!stat(homePath) && sameDirectory(stat(source), claim)) {
    // Moving the directory itself preserves the files, links, modes and inode
    // pinned by outstanding native threads, without traversing its contents.
    try { renameSync(source, homePath) }
    catch (error) {
      if (!sameDirectory(stat(homePath), claim)) throw error
    }
  }
  if (!sameDirectory(stat(homePath), claim)) throw changed()
  const target = join(realpathSync.native(base), claim.folder)
  try { symlinkSync(target, legacy, process.platform === 'win32' ? 'junction' : 'dir') }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error
    if (!stat(legacy)?.isSymbolicLink() || aliasFolder(paths) !== claim.folder) throw changed()
  }
  return { homePath, folder: claim.folder, legacyPath: legacy }
}

// Competing first opens (including processes observing different display names)
// must agree on both the source directory identity and the preferred name.
function migrationIntent(paths: HomePaths, id: string, preferred: string) {
  const intentPath = join(paths.registry, 'id-' + hash(id) + '.json')
  const existing = readClaim(intentPath, id)
  if (existing) return existing
  const old = stat(paths.legacy)
  if (old && !old.isDirectory()) {
    const concurrent = readClaim(intentPath, id)
    if (concurrent) return concurrent
    throw changed()
  }
  if (old && old.dev !== stat(paths.base)?.dev) {
    throw new Error('旧 Bot 目录和新目录必须位于同一文件系统才能保留原生会话。原目录仍在原处。')
  }
  const stage = old ? null : mkdtempSync(join(paths.base, '.creating-'))
  const source = old || stat(stage!)
  if (!source) throw changed()
  const intent: HomeClaim = { id, folder: preferred, dev: String(source.dev), ino: String(source.ino) }
  if (stage) intent.stage = basename(stage)
  let retained = false
  try {
    retained = reserve(paths.registry, intentPath, intent)
    if (retained) return intent
    return readClaim(intentPath, id)
  } finally {
    if (stage && !retained) rmdirSync(stage)
  }
}

export function ensureBotHomeDirectory(root: string, bot: Pick<BotRow, 'id' | 'name'>, folder?: string | null, reservedNames: string[] = []) {
  const { id } = bot
  if (typeof id !== 'string' || !id || (folder && !isBotHomeFolderName(folder))) throw changed()
  const paths = locations(root, id, true)
  const known = lookup(paths, id, folder)
  if (known) return finish(paths, known)
  const intent = migrationIntent(paths, id, folder || safeBotFolderName(bot.name))
  if (!intent) throw changed()
  const suffixBase = safeBotFolderName(intent.folder) + '-' + hash(id).slice(0, 8)
  const occupied = new Set([...readdirSync(paths.base), ...reservedNames].map(fold))
  for (let attempt = 0; ; attempt++) {
    const name = attempt === 0 ? intent.folder : suffixBase + (attempt > 1 ? '-' + attempt : '')
    const reservation = claimPath(paths.registry, name)
    const owner = readClaim(reservation)
    if (owner?.id === id) return finish(paths, owner)
    if (owner) continue
    if (occupied.has(fold(name)) || stat(join(paths.base, name))) {
      // A competing opener can publish and move the folder between our reads.
      const concurrent = readClaim(reservation)
      if (concurrent?.id === id) return finish(paths, concurrent)
      continue
    }
    const claim = { ...intent, folder: name }
    if (reserve(paths.registry, reservation, claim)) return finish(paths, claim)
    const winner = readClaim(reservation)
    if (winner?.id === id) return finish(paths, winner)
  }
}
