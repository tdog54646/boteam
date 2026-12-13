const chatUrl = /^boteam:\/\/chat\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i

export function linkedChatId(url: unknown) {
  return typeof url === 'string' ? chatUrl.exec(url)?.[1]?.toLowerCase() || null : null
}

export const workspaceLinkPattern = /(boteam:\/\/(?:chat\/[a-f\d-]{36}|bot\/import#[a-z\d_-]+))/gi
export const isBotImportLink = (url: unknown) => typeof url === 'string' && /^boteam:\/\/bot\/import#[A-Za-z0-9_-]{1,7200}$/.test(url)
export const isWorkspaceLink = (url: unknown) => !!linkedChatId(url) || isBotImportLink(url)
