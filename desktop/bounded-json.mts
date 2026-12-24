import { storedJson } from '../shared/guards.mts'

// Limit the decoded body, including compressed responses and chunked transfers.
export async function readBoundedJson(response:Response,maximum:number) {
  const reader=response.body?.getReader()
  if (!reader) return null
  const chunks:Uint8Array[]=[]
  let length=0
  try {
    for (;;) {
      const {value,done}=await reader.read()
      if (done) break
      length+=value.byteLength
      if (length>maximum) return null
      chunks.push(value)
    }
    return storedJson(Buffer.concat(chunks).toString('utf8'))
  } finally { await reader.cancel().catch(()=>{}) }
}
