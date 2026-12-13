// Only web pages are valid destinations for the workspace browser and system browser.
export function webLinkUrl(raw: unknown) {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return null
  try {
    const url = new URL(raw)
    return !url.username && !url.password ? url.href : null
  } catch { return null }
}
