// The macOS prebuild in node-pty 1.1.0 ships its posix_spawn helper with mode 0644.
import { chmod } from 'node:fs/promises'
import { errorCode } from '../desktop/errors.mts'

if (process.platform === 'darwin') {
  const helper = new URL('../node_modules/node-pty/prebuilds/darwin-' + process.arch + '/spawn-helper', import.meta.url)
  await chmod(helper, 0o755).catch((error: unknown) => {
    // Source builds place an executable helper under build/Release instead.
    if (errorCode(error) !== 'ENOENT') throw error
  })
}
