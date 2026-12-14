import type { AutomationContext } from './bot-shared-automations.mts'
import type { ShareServicesContext } from './bot-shared-services.mts'
import type { BotProfiles } from './bot-profiles.mts'
import type { BotTemplate, BotAppearance, BotShareRequest } from './bot-share-types.mts'
import { automationParts, selectedAutomation } from './bot-shared-automations.mts'
import { selectShareServices, serviceDescriptors } from './bot-shared-services.mts'
import { reviewedSkills } from './bot-share-skills.mts'
import { sharePicturePng } from './bot-pictures.mts'
import { selectableMascots,botMascot,mascotLook } from '../shared/bot-avatar.mts'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { agentsById } from '../shared/agent-catalog.mts'

export type BotShareContext = AutomationContext & ShareServicesContext & {
  botProfiles: Pick<BotProfiles, 'trustedFiles'>
}

const prefix = 'boteam://bot/import#'
const maxText = 128 * 1024
export const maxBotTemplateBytes = 24 * 1024 * 1024
const invalid = () => new Error('这不是有效的 BoTeam Bot 分享包。')
const textWithin = (text: unknown, limit: number): text is string => typeof text === 'string' && !text.includes('\0') && Buffer.byteLength(text) <= limit

export function botTemplate(input: unknown): BotTemplate {
  const value = input as Partial<BotTemplate> | null
  if (value?.format !== 'boteam.bot' || value.version !== 1 || typeof value.name !== 'string' ||
      !value.name.trim() || value.name.length > 120 || /[\u0000-\u001f]/.test(value.name) ||
      typeof value.provider !== 'string' || !Object.hasOwn(agentsById, value.provider) ||
      !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) throw invalid()
  const files: BotTemplate['files'] = {}
  for (const key of ['soul','memory'] as const) {
    if (!Object.hasOwn(value.files, key)) continue
    if (!textWithin(value.files[key], maxText)) throw invalid()
    files[key] = value.files[key]
  }
  let appearance: BotAppearance | undefined
  if (value.appearance) {
    if (value.appearance.png && !value.appearance.mascot) appearance={png:sharePicturePng(value.appearance.png)}
    else if (!value.appearance.png && typeof value.appearance.mascot === 'string' && selectableMascots.includes(value.appearance.mascot)) appearance={mascot:value.appearance.mascot,...mascotLook(value.appearance.color,value.appearance.outfit)}
    else throw invalid()
  }
  return { ...automationParts(value), ...serviceDescriptors(value), ...(value.skills?.length && {skills:reviewedSkills(value.skills)}), ...(appearance && {appearance}), format:'boteam.bot', version:1, name:value.name.trim(), provider:value.provider, files }
}

export function prepareBotShare(workspace: BotShareContext, {id, revision, includeSoul, includeMemory, includePicture, pictureRevision, serviceSelection, automationSelection}: BotShareRequest) {
  const bot = workspace.bot(id)
  const files = workspace.botProfiles.trustedFiles(id)
  if (revision !== files.revision) throw new Error('Bot 文件已更改，请重新预览分享内容。')
  let appearance: BotAppearance | undefined
  if (includePicture) {
    const row=workspace.db.get<{ avatar: string, png: Uint8Array | null, revision: number, color: string | null, outfit: string | null }>('SELECT avatar,png,revision,color,outfit FROM bot_pictures WHERE botId=?',id)
    if ((row?.revision ?? 0)!==pictureRevision) throw new Error('头像已更改，请查看后再分享。')
    appearance=row?.png ? {png:Buffer.from(row.png).toString('base64')} : {mascot:row?.avatar.slice(7) || botMascot(id),...mascotLook(row?.color,row?.outfit)}
  }
  return botTemplate({ ...(automationSelection && selectedAutomation(workspace,id,automationSelection)), ...(serviceSelection && selectShareServices(workspace,id,serviceSelection)), ...(appearance && {appearance}), format:'boteam.bot', version:1, name:bot.name, provider:workspace.db.account(bot.accountId).provider,
    files:{ ...(includeSoul === true && {soul:files.soul}), ...(includeMemory === true && {memory:files.memory}) } })
}

export function botShareLink(template: BotTemplate) {
  const encoded = deflateRawSync(JSON.stringify(botTemplate(template))).toString('base64url')
  if (encoded.length > 7200) throw new Error('分享内容较长，请使用分享文件。')
  return prefix + encoded
}

export function templateFromLink(url: unknown) {
  if (typeof url !== 'string' || !url.startsWith(prefix)) return null
  const encoded = url.slice(prefix.length)
  if (encoded.length > 7200 || !/^[A-Za-z0-9_-]+$/.test(encoded)) throw invalid()
  try {
    const json = inflateRawSync(Buffer.from(encoded, 'base64url'), {maxOutputLength:maxBotTemplateBytes})
    return botTemplate(JSON.parse(json.toString('utf8')))
  } catch { throw invalid() }
}

export async function readBotTemplate(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBotTemplateBytes) throw invalid()
    // Match the length we approved, even if another process replaces or extends the source.
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < buffer.length) {
      const {bytesRead} = await file.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) throw invalid()
      offset += bytesRead
    }
    try { return botTemplate(JSON.parse(buffer.toString('utf8'))) } catch { throw invalid() }
  } finally { await file.close() }
}

export async function writeBotTemplate(path: string, template: BotTemplate) {
  const contents = JSON.stringify(botTemplate(template), null, 2) + '\n'
  if (Buffer.byteLength(contents)>maxBotTemplateBytes) throw new Error('分享包超过 24 MB，请减少选择后再导出。')
  const temporary = join(dirname(path), '.' + randomUUID() + '.boteambot')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try { await file.writeFile(contents); await file.sync() } finally { await file.close() }
    await rename(temporary, path)
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error }) }
}
