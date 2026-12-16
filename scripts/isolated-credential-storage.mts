// Credential-bearing acceptance runs always use disposable BoTeam profiles.
import { _electron as electron, type ElectronApplication } from '@playwright/test'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

const fixtureKeys = new Map<string, Buffer>()

async function fixtureProfile(path: string) {
  // Some callers create the profile on first launch inside their own mkdtemp root.
  const parent = await realpath(dirname(resolve(path)))
  const profile = join(parent, basename(path))
  const temporary = await realpath(tmpdir())
  const [root, ...children] = relative(temporary, profile).split(sep)
  if (!root || !/^boteam-[a-z0-9-]+-[A-Za-z0-9]{6}$/.test(root) || children.length > 1)
    throw Error('A temporary BoTeam acceptance profile is required')
  await mkdir(profile, {recursive:true, mode:0o700})
  if (await realpath(profile) !== profile) throw Error('The acceptance profile must not be a symlink')
  return profile
}

async function installFixtureStorage(processHandle: ElectronApplication, profile: string) {
  const fixtureKey = fixtureKeys.get(profile) ?? randomBytes(32)
  fixtureKeys.set(profile, fixtureKey)
  await processHandle.evaluate(({safeStorage}, keyBytes) => {
    const crypto = process.getBuiltinModule('crypto')
    const key = Buffer.from(keyBytes, 'base64')
    function encrypt(text: string) {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const bytes = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), bytes])
    }
    function decrypt(bytes: Buffer) {
      const raw = Buffer.from(bytes)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0,12))
      decipher.setAuthTag(raw.subarray(12,28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString()
    }
    Object.assign(safeStorage, {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'fixture',
      encryptString: encrypt,
      encryptStringAsync: async (text: string) => encrypt(text),
      decryptString: decrypt,
      decryptStringAsync: async (bytes: Buffer) => ({result:decrypt(bytes), shouldReEncrypt:false}),
    })
  }, fixtureKey.toString('base64'))
}

type LaunchOptions = Parameters<typeof electron.launch>[0]

export async function launchCredentialFixture(path: string, options: LaunchOptions = {}) {
  const profile = await fixtureProfile(path)
  const args = options.args ?? (options.executablePath ? [] : ['.'])
  if (args.some(arg => arg.startsWith('--user-data-dir'))) throw Error('Supply the fixture profile only once')
  // Electron 45 checks this switch in both OSCryptImpl::GetKeychain and
  // KeychainKeyProvider::GetKeyTask, including during application startup.
  const switches = process.platform === 'darwin' ? ['--use-mock-keychain'] : []
  const app = await electron.launch({...options, args:[...args, ...switches, '--user-data-dir=' + profile]})
  try {
    const actual = await app.evaluate(({app}) => {
      if (process.platform === 'darwin' && !app.commandLine.hasSwitch('use-mock-keychain'))
        throw Error('The macOS credential fixture must start with the mock Keychain')
      return app.getPath('userData')
    })
    if (await realpath(actual) !== profile) throw Error('Electron opened a different acceptance profile')
    if (process.platform !== 'darwin') await installFixtureStorage(app, profile)
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
