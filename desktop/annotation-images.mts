import { crc32 } from 'node:zlib'

const maxBytes = 8 * 1024 * 1024
const invalid = () => new Error('裁图必须是完整的 PNG 或 JPEG 图片。')

type Dimensions = [width: number, height: number]

function pngDimensions(bytes: Buffer): Dimensions {
  if (bytes.length < 45 || bytes.subarray(0,8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii',12,16) !== 'IHDR') throw invalid()
  let data = false
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos)
    const end = pos + 12 + length
    if (end > bytes.length || crc32(bytes.subarray(pos + 4,end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalid()
    const type = bytes.toString('ascii',pos + 4,pos + 8)
    if (type === 'IDAT' && length) data = true
    if (type === 'IEND' && length === 0 && end === bytes.length && data)
      return [bytes.readUInt32BE(16),bytes.readUInt32BE(20)]
    pos = end
  }
  throw invalid()
}

function jpegDimensions(bytes: Buffer) {
  if (bytes.length < 12 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length-2) !== 0xffd9) throw invalid()
  let dimensions: Dimensions | undefined
  for (let pos = 2; pos + 4 <= bytes.length;) {
    if (bytes[pos++] !== 0xff) throw invalid()
    while (bytes[pos] === 0xff) pos++
    const type = bytes[pos++]
    if (type === undefined || pos + 2 > bytes.length) throw invalid()
    const length = bytes.readUInt16BE(pos)
    if (length < 2 || pos + length > bytes.length) throw invalid()
    if ([0xc0,0xc1,0xc2].includes(type) && length >= 8)
      dimensions = [bytes.readUInt16BE(pos + 5),bytes.readUInt16BE(pos + 3)]
    if (type === 0xda && dimensions) return dimensions
    pos += length
  }
  throw invalid()
}

export async function decodeAnnotationImage(dataUrl: unknown) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 24 + 4 * Math.ceil(maxBytes / 3))
    throw new Error('框选裁图最多支持 8 MiB。')
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl)
  if (!match?.[2]) throw invalid()
  const bytes = Buffer.from(match[2],'base64')
  if (bytes.length > maxBytes || bytes.toString('base64') !== match[2]) throw invalid()
  const [width,height] = match[1] === 'png' ? pngDimensions(bytes) : jpegDimensions(bytes)
  if (!(width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 16_777_216))
    throw new Error('裁图像素过多，请缩小选区。')
  if (process.versions.electron) {
    const { nativeImage } = await import('electron')
    if (nativeImage.createFromBuffer(bytes).isEmpty()) throw invalid()
  }
  return {name: '框选区域.' + (match[1] === 'png' ? 'png' : 'jpg'), bytes}
}
