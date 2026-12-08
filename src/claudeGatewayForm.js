export { isClaudeGateway } from '../desktop/auth-errors.mjs'

export function newGatewayDraft(account) {
  return {
    id:account?.id, name:account?.name || '', url:account?.gatewayUrl || '',
    key:'', hasSavedKey:account?.status === 'ready', model:account?.model || '', models:[],
  }
}

export function editGatewayDraft(draft, field, value) {
  if (field === 'url' && draft.id) return draft
  if (field === 'url' || field === 'key') return {...draft,[field]:value,models:[]}
  return {...draft,[field]:value}
}

export function verifiedGatewayDraft(draft, models) {
  if (models.some(row => row.id === draft.model)) return {...draft,models}
  return {...draft,models,model:draft.id ? '' : models[0]?.id || ''}
}

export function gatewayPayload(draft, saving = false) {
  return {...(draft.id && {id:draft.id}),url:draft.url.trim(),...(draft.key && {key:draft.key}),
    ...(saving && {name:draft.name.trim(),model:draft.model})}
}

export function canSaveGateway(draft) {
  return !!draft.name.trim() && draft.models.some(row=>row.id === draft.model)
}

export function canTestGateway(draft) {
  return !!draft.url.trim() && (draft.hasSavedKey || !!draft.key.trim())
}

export function missingGatewayModel(catalog, model) {
  return Array.isArray(catalog?.models) && !catalog.reason && !catalog.models.some(row=>row.id === model)
}
