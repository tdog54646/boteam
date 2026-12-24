import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

// These files are private to one live CLI process. Never consult the global
// "last conversation" or scan a user's home for a possible match.
export async function terminalTrace(file:string) {
  const log=await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat=await log.stat()
    if (!stat.isFile() || stat.nlink!==1 || process.getuid && stat.uid!==process.getuid()) return []
    const bytes=Buffer.alloc(Math.min(stat.size,2*1024*1024))
    const {bytesRead}=await log.read(bytes,0,bytes.length,stat.size-bytes.length)
    if (bytesRead!==bytes.length) return []
    const lines=bytes.toString('utf8').split('\n')
    if (stat.size>bytes.length) lines.shift()
    return lines
  } finally { await log.close() }
}
