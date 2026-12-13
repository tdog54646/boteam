import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Suggestions use a disposable working directory and never open the user's project.
export async function sampleSuggestion(signal: AbortSignal | undefined, generate: (cwd: string, signal: AbortSignal) => Promise<string | null>) {
  const deadline = AbortSignal.timeout(25_000)
  const bound = signal ? AbortSignal.any([signal, deadline]) : deadline
  let directory: string | undefined
  try {
    bound.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'boteam-suggestion-'))
    const output = await generate(await realpath(directory), bound)
    bound.throwIfAborted()
    return typeof output === 'string' && output.length <= 4096 ? output.trim() || null : null
  } catch {
    return null
  } finally {
    if (directory) await rm(directory, {recursive:true, force:true})
  }
}
