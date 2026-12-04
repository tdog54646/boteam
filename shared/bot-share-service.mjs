export const orcaShareOrigin='https://share.onorca.dev'
const standardHosts=new Set([orcaShareOrigin,'https://app.orca.dev','https://share.orca.dev'])
export function isOrcaShareLink(link) {
  try {
    const url=new URL(link)
    return standardHosts.has(url.origin) || (url.protocol==='orca:' && url.host==='bots')
  } catch {return false}
}
// A recipient can explicitly preview an anonymous link from a self-hosted service.
export function selfHostedShareOrigin(link) {
  let url
  try {url=new URL(link)} catch {return ''}
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
      standardHosts.has(url.origin) || !/^\/bots\/share\/[A-Za-z0-9_-]{1,128}\/?$/.test(url.pathname)) return ''
  return url.origin
}
