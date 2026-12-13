import type { MemoryOperation } from './bot-memory-types.mts'

// Accept a single complete answer, even when a provider wraps it in prose. Never
// fish a nested list out of an object, another array, or a broken JSON payload.
export function readOperations(response: unknown): MemoryOperation[] | undefined {
  if (typeof response!=='string' || response.length>32000) return
  const spans: string[]=[]
  const fences=[...response.matchAll(/^[ \t]*```[^`\n]*\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gmu)]
  if (fences.length) {
    for (const fence of fences) if (fence[1]!==undefined) spans.push(fence[1])
  } else {
    if (/^[ \t]*```/mu.test(response)) return
    let start=0,depth=0,quoted=false
    for (let i=0;i<response.length;i++) {
      const ch=response[i]
      if (quoted) {
        if (ch==='\\') i++
        else if (ch==='"') quoted=false
      } else if (depth && ch==='"') quoted=true
      else if (ch==='[' || ch==='{') {
        if (!depth++) start=i
      } else if (depth && (ch===']' || ch==='}')) {
        if (!--depth && response[start]==='[') spans.push(response.slice(start,i+1))
      }
    }
    if (depth) return
  }
  const arrays: MemoryOperation[][]=[]
  for (const span of spans) {
    try {
      const value=JSON.parse(span)
      if (Array.isArray(value)) arrays.push(value)
    } catch { /* Non-JSON commentary is not an operation. */ }
  }
  const [answer]=arrays
  if (answer && arrays.length===1 && answer.length<=200) return answer
  return undefined
}
