export function pullRequest(ref: string) {
  const match = /^(?:https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)\/?|([\w.-]+)\/([\w.-]+)#([1-9]\d*))$/i.exec(ref)
  if (!match) return null
  const [owner,repo,number] = match[1] ? match.slice(1,4) : match.slice(4)
  if (!owner || !repo || !number || [owner,repo].some(name => name==='.' || name==='..')) return null
  return {kind:'pr' as const,ref:owner.toLowerCase()+'/'+repo.toLowerCase()+'#'+number}
}
