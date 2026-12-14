import type { Database } from './database.mts'
import type { AccountRow } from './rows.mts'
import type { WorkspaceOptions } from './workspace-types.mts'

// Only existing bindings need repair. A new login locates and verifies its
// executable separately. Headless hosts can still supply an immediate path.
export function prepareAccounts(
  db: Pick<Database, 'all' | 'run' | 'transaction'>,
  { codexExecutable, discoverCodex }: Pick<WorkspaceOptions, 'codexExecutable' | 'discoverCodex'>,
  signal: AbortSignal
) {
  if (!codexExecutable && !discoverCodex) return
  const bindings = db.all<Pick<AccountRow, 'id' | 'identity' | 'info'>>(
    `SELECT id,identity,info FROM accounts WHERE provider='codex'
     AND CASE WHEN json_valid(info) THEN json_type(info)='object' END`
  )
  if (!bindings.length) return

  function install(bin: string | null) {
    if (!bin || signal.aborted) return
    // Compare the original binding at commit time. A discovery completing
    // late must not rewrite a new login, an edited profile or a reused ID.
    db.transaction(() => {
      for (const { id, identity, info } of bindings) {
        db.run(
          `UPDATE accounts SET info=json_remove(json_set(info,'$.bin',?),'$.model')
           WHERE id=? AND provider='codex' AND identity=? AND info=? AND json_extract(info,'$.bin') IS NOT ?`,
          bin, id, identity, info, bin
        )
      }
    })
  }
  if (codexExecutable) return install(codexExecutable)
  if (discoverCodex) return discover(discoverCodex)

  async function discover(locate: NonNullable<WorkspaceOptions['discoverCodex']>) {
    const stopped = Promise.withResolvers<null>()
    const cancel = () => stopped.resolve(null)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      install(await Promise.race([locate(signal), stopped.promise]))
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}
