import { addressableText } from '../../shared/member-addressing.mts'
import { pullRequest } from '../../shared/pull-request-ref.mts'
import { workAddress, workReferences } from '../../shared/work-references.mts'

// Keep incomplete addresses distinct from canonical PR identities. They
// are questions for the manager, never connector arguments or proof.
export function claimKey(ref:string,repository?:string) {
  if (ref==='pr:?') return ref
  if (ref.startsWith('github:') && workAddress.test(ref)) return ref
  const raw=ref.startsWith('pr:') ? ref.slice(3) : ref
  const pr=pullRequest(raw)
  if (pr) return pr.ref
  if (!workAddress.test('pr:'+raw)) return
  return repository ? pullRequest(repository+'#'+raw)?.ref ?? 'pr:'+raw : 'pr:'+raw
}

export function provisional(key:string) {
  return key.startsWith('pr:') || key.startsWith('github:')
}

export function mentioned(text:string) {
  return workReferences(text).flatMap(ref=>claimKey(ref) ?? [])
}

const words=new Intl.Segmenter('en',{granularity:'word'})
export function mentionsPr(text:string) {
  // No attempt to interpret an assertion like "passed" or "merged".
  // Record only an object type outside quoted text, paths and examples.
  let previous=''
  for (const token of words.segment(addressableText(text))) {
    if (!token.isWordLike) continue
    const word=token.segment.toLowerCase()
    if (word==='pr' || previous==='pull' && word==='request') return true
    previous=word
  }
  return false
}

export function resolveClaim(claim:string,purpose:string,address?:string) {
  const specified=address && pullRequest(address)?.ref
  const known=claim.startsWith('github:')?claim.slice(7):pullRequest(claim)?.ref
  if (purpose==='issue') {
    if (!claim.startsWith('github:') || address) throw new Error('只有类型未明的 GitHub 地址可核为 Issue。')
    return
  }
  if (address && (!specified || known && known!==specified ||
      !known && claim!=='pr:?' && !specified.endsWith('#'+claim.slice(3))))
    throw new Error('完整 PR 与候选编号或仓库不匹配。')
  const pr=specified || known
  if (!pr && purpose!=='reference') throw new Error('请用 resolvedPr 明确完整仓库和 PR 编号。')
  return pr
}
