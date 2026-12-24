import type { WorkspaceOptions } from './workspace-types.mts'

// These connections have no plaintext fallback. Windows and macOS do not
// expose a selectable storage backend, Linux must have an actual keyring.
export function deviceStorage<T>(storage:WorkspaceOptions['safeStorage'],
  fn:(storage:NonNullable<WorkspaceOptions['safeStorage']>)=>T) {
  try {
    if (!storage?.isEncryptionAvailable() || process.platform==='linux' &&
      !['kwallet','kwallet5','kwallet6','gnome_libsecret'].includes(storage.getSelectedStorageBackend?.() || '')) throw new Error()
    return fn(storage)
  } catch {
    throw new Error('请解锁系统钥匙串或密钥环，再配置此连接。')
  }
}
