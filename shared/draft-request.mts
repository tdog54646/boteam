import { isRecord } from './guards.mts'

// Use the same input for SHA-256 in the renderer and the main process.
// Reordering object keys is harmless, reordering recipients or files is not.
export function draftRequestJSON(request: unknown) {
  return JSON.stringify(request, (_, value: unknown) => isRecord(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value)
}
