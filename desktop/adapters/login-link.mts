import { stripVTControlCharacters } from 'node:util'
import type { Readable } from 'node:stream'

// A fallback link leads to authorization, not a callback, device grant or
// provider dashboard. Only allow a PKCE flow returning to this computer.
export function authorizationLink(provider:string, raw:string) {
  if (typeof raw !== 'string' || !raw || raw.length > 16384 || /[\x00-\x20\x7f\\]/.test(raw)) return
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.password || url.username || url.port || url.hash) return
    const supported = provider === 'codex'
      ? url.hostname === 'auth.openai.com' && url.pathname === '/oauth/authorize'
      : provider === 'claude'
      ? ['claude.ai','platform.claude.com'].includes(url.hostname) && url.pathname === '/oauth/authorize'
      : provider === 'antigravity' && url.hostname === 'accounts.google.com' && /^\/o\/oauth2\/(?:v2\/)?auth$/.test(url.pathname)
    if (!supported) return
    const p = url.searchParams
    if (p.get('response_type') !== 'code' || !p.get('client_id') || !p.get('state') || !p.get('code_challenge') ||
        p.get('code_challenge_method') !== 'S256') return
    for (const key of p.keys()) {
      if (p.getAll(key).length !== 1 || /^(access_token|id_token|refresh_token|token|code_verifier|client_secret|assertion)$/i.test(key)) return
      if (/^code$/i.test(key) && !(provider === 'claude' && p.get(key) === 'true')) return
    }
    const callback = new URL(p.get('redirect_uri') || '')
    if (callback.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(callback.hostname) ||
        !callback.port || callback.username || callback.password || callback.hash || callback.search ||
        !['/callback','/auth/callback'].includes(callback.pathname)) return
    return url.href
  } catch {
    return
  }
}

// Claude normally opens the browser itself. Some versions also print a
// fallback URL. Drain both pipes, retain at most one bounded partial line,
// and never propagate arbitrary text or credential messages to the UI.
export function observeClaudeLink(stream:Readable, offer:(url:string)=>void) {
  let partial = '', finished = false
  function line(value:string) {
    if (finished) return
    for (const raw of stripVTControlCharacters(value).match(/https:\/\/[^\s"'<>]+/g) || []) {
      const url = authorizationLink('claude',raw)
      if (url) { finished=true; offer(url); return }
    }
  }
  stream.on('data',(chunk:Buffer)=>{
    if (finished) return
    const lines=(partial+chunk.toString('utf8')).split(/[\n\r]/)
    partial=(lines.pop() || '').slice(-16384)
    for (const value of lines) line(value)
  })
  stream.on('end',()=>{line(partial); partial=''})
}
