import { z } from 'zod'

const text = z.string().optional()
const flag = z.boolean().optional()
export const accountStatus = z.enum(['ready','login','blocked','missing'])
const loginState = z.enum(['signed-in','signed-out','unknown','native','gateway'])

// Whitelist the fields returned by adapters. CLI credentials and transient
// gateway connections have separate storage and never belong in a snapshot.
export const detectedFields = z.object({
  email: text, source: text, sourceKind: text, origin: text, bin: text, status: accountStatus,
  reason: text, plan: text, model: text, cwd: text, credentialSource: text, managed: flag,
  appInstalled: flag, organization: text, loginState: loginState.optional(), quota: text,
})
export type AccountFields = z.infer<typeof detectedFields>
export const accountProfile = detectedFields.extend({
  name: text, gatewayUrl: text,
  // Legacy profiles can predate CLI discovery.
  source: text.default(''), bin: text.default(''), status: accountStatus.default('missing'),
})
