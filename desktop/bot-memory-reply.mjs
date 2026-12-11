// Accept a single complete answer, even when a provider wraps it in prose. Never
// fish a nested list out of an object, another array, or a broken JSON payload.
export function readOperations(response) {
  if (typeof response!=='string' || response.length>32000) return
  const spans=[]
  const fences=[...response.matchAll(/^[ \t]*```[^`\n]*\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/gmu)]
  if (fences.length) {
    for (const fence of fences) spans.push(fence[1])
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
  const arrays=[]
  for (const span of spans) {
    try {
      const value=JSON.parse(span)
      if (Array.isArray(value)) arrays.push(value)
    } catch { /* Non-JSON commentary is not an operation. */ }
  }
  if (arrays.length===1 && arrays[0].length<=200) return arrays[0]
}
