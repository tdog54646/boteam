import type { ViewVersion } from './contracts/workspace-views.mts'

export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')
}

export function validDraftChatIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length <= 4096 && Array.from(ids).every(validId)
}

export function sameVersion(a: ViewVersion, b: ViewVersion) {
  return a.generation === b.generation && a.epoch === b.epoch && a.revision === b.revision && a.chatId === b.chatId
}
