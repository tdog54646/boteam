import type { Annotation, Region } from './renderer-models.mts'

function validRegion(region: unknown): region is Region {
  if (!region || typeof region !== 'object') return false
  const { x, y, width, height } = region as Partial<Region>
  return typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' &&
    width > 0 && height > 0 && x >= 0 && y >= 0 && x + width <= 1.000001 && y + height <= 1.000001
}

export function validAnnotation(input: unknown): input is Annotation {
  if (!input || typeof input !== 'object') return false
  const item = input as Partial<Annotation>
  const string = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max
  return string(item.id, 200) && item.id.length > 0 &&
    string(item.text ?? '', 200_000) && (item.imageId == null
      ? !!item.text?.trim()
      : typeof item.imageId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.imageId) && validRegion(item.region)) &&
    string(item.source, 4096) && item.source.trim().length > 0 &&
    (item.comment == null || string(item.comment, 200_000)) &&
    (item.sourceId == null || string(item.sourceId, 8192)) &&
    (item.locator == null || string(item.locator, 4096))
}

export function annotationMessage(text: unknown, annotations: unknown) {
  if (!Array.isArray(annotations) || !annotations.every(validAnnotation))
    throw new Error('注释无效，请重新选择文本。')
  if (typeof text !== 'string') throw new Error('消息内容无效。')
  const imageIds = [...new Set(annotations.map(item => item.imageId).filter(Boolean))]
  const percent = (fraction: number) => Number((fraction * 100).toFixed(2)) + '%'
  const excerpts = annotations.map(({ text: excerpt, source, locator, comment, imageId, region }, index) => {
    const heading = `${index + 1}. ${source}${locator ? ' · ' + locator : ''}`
    const quotation = excerpt?.trim() && excerpt.split('\n').map(line => '> ' + line).join('\n')
    const image = imageId && region && `截图 ${imageIds.indexOf(imageId) + 1} · 左上 (${percent(region.x)}, ${percent(region.y)}) · 宽 ${percent(region.width)}，高 ${percent(region.height)}`
    return [heading, quotation, image, comment?.trim() && '评论：' + comment.trim()].filter(Boolean).join('\n')
  })
  return [text.trim(), excerpts.length && (annotations.some(item => item.imageId) ? '所选内容\n\n' : '所选文本\n\n') + excerpts.join('\n\n')].filter(Boolean).join('\n\n')
}
