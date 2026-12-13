// A recipient can explicitly preview an anonymous link from a self-hosted service.
export function selfHostedShareOrigin(link: string) {
  let url
  try {url=new URL(link)} catch {return ''}
  if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
      !/^\/bots\/share\/[A-Za-z0-9_-]{1,128}\/?$/.test(url.pathname)) return ''
  return url.origin
}
