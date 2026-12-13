export const peerMemberKey = ({hostId,botId}: {hostId:string; botId:string}) => 'peer:'+hostId+':'+botId
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)
export function isPeerMemberKey(value: unknown) {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  return parts.length === 3 && parts[0] === 'peer' && validId(parts[1]) && validId(parts[2])
}
