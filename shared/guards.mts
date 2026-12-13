// Unknown values cross the native JSON and child-process boundaries.
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Read-only views may omit damaged fields. Distinguish malformed JSON
// (undefined) from a field that was never present in a legacy row (null).
export function storedJson(text: string | null | undefined): unknown {
  if (text == null) return null
  try { return JSON.parse(text) } catch { return undefined }
}

export function hasKey<T extends object>(object: T, key: PropertyKey): key is keyof T {
  return Object.hasOwn(object, key)
}

export function isErrorCode(error: unknown, code: string | number) {
  return isRecord(error) && error.code === code
}

export function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

export function isCount(value: unknown): value is number {
  return isSafeInteger(value) && value >= 0
}
