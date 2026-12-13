export function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export function errorMessage(error: unknown) {
  return error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error)
}

export function errorStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number' ? error.status : undefined
}

export function errorStderr(error: unknown): string {
  if (!error || typeof error !== 'object') return ''
  if ('stderr' in error && typeof error.stderr === 'string') return error.stderr
  const cause = 'cause' in error && error.cause
  return cause && typeof cause === 'object' && 'stderr' in cause && typeof cause.stderr === 'string' ? cause.stderr : ''
}
