import { createHash } from 'node:crypto'
import type { StoredAccount } from '../rows.mts'

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function accountBinding(account:StoredAccount) {
  return hash([account.id,account.provider,account.identity,account.gatewayUrl])
}
