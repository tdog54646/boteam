export const peerMemberKey = ({hostId,botId}) => 'peer:'+hostId+':'+botId
export const validId = value => typeof value === 'string' && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(value)
export function isPeerMemberKey(value) {
  if (typeof value !== 'string') return false
  const parts = value.split(':')
  return parts.length === 3 && parts[0] === 'peer' && validId(parts[1]) && validId(parts[2])
}
