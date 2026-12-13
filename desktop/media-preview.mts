import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { open } from 'node:fs/promises'
import { Readable } from 'node:stream'

// Only panelRead can grant a URL, after verifying the workspace path or attachment.
// Keep metadata, never file handles or video bytes, between range requests.
const previews = new Map<string, {absolute: string; stat: Stats; mime: string}>()
const maxPreviews = 128
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)

export function stageVideoPreview(absolute: string, stat: Stats, mime: string) {
  const url = 'boteam-video://preview/' + randomUUID()
  previews.set(url,{absolute,stat,mime})
  if (previews.size > maxPreviews) previews.delete(previews.keys().next().value!)
  return url
}

export function clearVideoPreviews() {
  previews.clear()
}

// Chromium requests one range per seek, often an open-ended range for MP4 metadata.
function byteRange(value: string,size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0,size-Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size-1,Number(match[2])) : size-1
  return start <= end ? {start,end} : null
}

export async function readVideoPreview(request: Request) {
  const preview = previews.get(request.url)
  if (!preview) return new Response(null,{status:404})
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null,{status:405})
  const {absolute,stat,mime} = preview
  const {size} = stat
  const range = request.headers.get('range')
  const span = range == null ? {start:0,end:size-1} : byteRange(range,size)
  if (!span) return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}})

  let file
  try {
    file = await open(absolute,readFlags)
    const now = await file.stat()
    if (!now.isFile() || now.dev !== stat.dev || now.ino !== stat.ino || now.size !== size ||
        now.mtimeMs !== stat.mtimeMs || now.ctimeMs !== stat.ctimeMs)
      return new Response(null,{status:404})

    const {start,end} = span
    const init = {
      status:range == null ? 200 : 206,
      headers:{
        'Accept-Ranges':'bytes',
        'Content-Type':mime,
        'Content-Length':String(end-start+1),
        'Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff',
        ...(range != null && {'Content-Range':`bytes ${start}-${end}/${size}`}),
      },
    }
    if (request.method === 'HEAD' || !size) return new Response(null,init)
    // Limit read-ahead to two chunks. Transferring the stream to the response
    // also transfers ownership of the descriptor, including cancellation on seek.
    const stream = file.createReadStream({start,end,signal:request.signal})
    const response = new Response(Readable.toWeb(stream,{strategy:{highWaterMark:2}}) as ReadableStream<Uint8Array>,init)
    file = null
    return response
  } catch {
    return new Response(null,{status:404})
  } finally {
    await file?.close()
  }
}
