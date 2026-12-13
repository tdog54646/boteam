import type { Account, CommandArgs, ModelCatalog, NativeModel } from "./model.ts";
export type GatewayField = "url" | "name" | "key" | "model"
interface GatewayDraft {
  id?: string
  name: string
  url: string
  key: string
  hasSavedKey: boolean
  model: string
  models: NativeModel[]
}

export { isClaudeGateway } from '../shared/auth-errors.mts'

export function newGatewayDraft(account?: Account | null): GatewayDraft {
  return {
    id:account?.id, name:account?.name || '', url:account?.gatewayUrl || '',
    key:'', hasSavedKey:account?.status === 'ready', model:account?.model || '', models:[],
  }
}

export function editGatewayDraft(draft: GatewayDraft, field: GatewayField, value: string) {
  if (field === 'url' && draft.id) return draft
  if (field === 'url' || field === 'key') return {...draft,[field]:value,models:[]}
  return {...draft,[field]:value}
}

export function verifiedGatewayDraft(draft: GatewayDraft, models: NativeModel[]) {
  if (models.some(row => row.id === draft.model)) return {...draft,models}
  return {...draft,models,model:draft.id ? '' : models[0]?.id || ''}
}

export function gatewayPayload(draft: GatewayDraft, saving: true): CommandArgs<"claudeGatewaySave">
export function gatewayPayload(draft: GatewayDraft, saving?: boolean): CommandArgs<"claudeGatewayTest">
export function gatewayPayload(draft: GatewayDraft, saving = false) {
  return {...(draft.id && {id:draft.id}),url:draft.url.trim(),...(draft.key && {key:draft.key}),
    ...(saving && {name:draft.name.trim(),model:draft.model})}
}

export function canSaveGateway(draft: GatewayDraft) {
  return !!draft.name.trim() && draft.models.some(row=>row.id === draft.model)
}

export function canTestGateway(draft: GatewayDraft) {
  return !!draft.url.trim() && (draft.hasSavedKey || !!draft.key.trim())
}

export function missingGatewayModel(catalog: Partial<ModelCatalog> | null, model: string) {
  return Array.isArray(catalog?.models) && !catalog.reason && !catalog.models.some(row=>row.id === model)
}
