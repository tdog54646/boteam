import { PREVIEW_CSP } from '../shared/preview-csp.mts'
import { randomUUID } from 'node:crypto'
import { clearVideoPreviews, readVideoPreview } from './media-preview.mts'

const MAX_PREVIEWS = 64
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const previews = new Map<string, {html: string; owner: object}>()

export function registerPreviewScheme(protocol: Electron.Protocol) {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'boteam-editor', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    { scheme: 'boteam-plugin', privileges: { standard: true, secure: true } },
    { scheme: 'boteam-video', privileges: { standard: true, secure: true, stream: true } },
    {
      scheme: 'boteam-preview',
      privileges: {
        standard: true,
        secure: true,
      },
    },
  ])
}

export function setupPreviewProtocol(protocol: Electron.Protocol) {
  protocol.handle('boteam-video', readVideoPreview)
  protocol.handle('boteam-preview', (request) => {
    const preview = previews.get(request.url)
    return new Response(preview?.html ?? '<!doctype html><html><body></body></html>', {
      status: preview ? 200 : 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': PREVIEW_CSP,
        'Cache-Control': 'no-store',
      },
    })
  })
}

export function stageHtmlPreview(html: string, owner: object) {
  if (typeof html !== 'string' || Buffer.byteLength(html, 'utf8') > MAX_PREVIEW_BYTES)
    throw new Error('HTML 预览内容超出限制。')
  const url = `boteam-preview://frame/${randomUUID()}/index.html`
  previews.set(url, { html, owner })
  if (previews.size > MAX_PREVIEWS) previews.delete(previews.keys().next().value!)
  return url
}

export function releaseHtmlPreview(url: string, owner: object) {
  if (previews.get(url)?.owner === owner) previews.delete(url)
}

export function clearHtmlPreviews(owner?: object) {
  if (owner) {
    for (const [url, preview] of previews) if (preview.owner === owner) previews.delete(url)
    return
  }
  previews.clear()
  clearVideoPreviews()
}
