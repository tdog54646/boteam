import type { BotShareContext } from './bot-sharing.mts'
import type { BotShareRequest, CloudOptions, ShareVersion, ShareStatus, ShareDownload } from './bot-share-types.mts'
import { errorStatus } from './errors.mts'
import { previewShareSkills } from './bot-share-skills.mts'
import { randomUUID } from 'node:crypto'
import { buildShareArchive, packageName, readShareArchive, sha256 } from './bot-share-archive.mts'
import { prepareBotShare } from './bot-sharing.mts'

interface CloudRequest {
  method?: 'GET' | 'POST' | 'DELETE' | 'PATCH'
  body?: object
  owner?: boolean
  key?: string
}
interface ShareRecord {
  name: string
  canonical: boolean
  id: string
  url: string
  pinnedVersionId: string
  packageId: string
}
interface Upload {
  id: string
  policy: { url: string, fields: Record<string, string>, expiresAt?: string }
}
interface DownloadGrant {
  grant: { expiresAt: string, url: string }
  version: ShareDownload
}

const idPattern = /^[A-Za-z0-9_-]{1,128}$/
const maxDownload = 33 * 1024 * 1024
function id(value: unknown) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw new Error('分享标识无效。')
  return value
}
function originOf(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('分享服务地址需要使用 HTTPS 域名。')
  return url.origin
}
function transferUrl(raw: string, origins: ReadonlySet<string | null>) {
  const url = new URL(raw)
  if (url.protocol !== 'https:' || url.username || url.password || !origins.has(url.origin))
    throw new Error('分享文件的传输地址不属于当前服务。')
  return url.href
}
export function shareIdFromInput(raw: unknown, origin: string) {
  const value = String(raw || '').trim()
  if (idPattern.test(value)) return value
  const url = URL.parse(value)
  const appLink = url?.protocol === 'boteam:' && url.host === 'bots'
  if (!url || url.username || url.password || url.search || url.hash || (!appLink && (url.protocol !== 'https:' || url.origin !== origin)))
    throw new Error('请输入来自当前服务的 Bot 分享链接。')
  return id((appLink ? url.host + url.pathname : url.pathname.slice(1)).match(/^bots\/share\/([A-Za-z0-9_-]{1,128})\/?$/)?.[1])
}
async function bytesOf(response: Response, limit: number) {
  if (Number(response.headers.get('content-length')) > limit) throw new Error('分享内容超过大小限制。')
  const parts = []
  let size = 0
  for await (const part of response.body || []) {
    size += part.length
    if (size > limit) throw new Error('分享内容超过大小限制。')
    parts.push(part)
  }
  return Buffer.concat(parts)
}

export class BotShareCloud {
  readonly origin: string | null
  readonly token: string | null
  readonly fetch: typeof fetch
  readonly transferOrigins: Set<string | null>

  constructor(options: CloudOptions = {}) {
    const {env = process.env,fetcher = fetch} = options
    this.origin = env.BOTEAM_BOT_SHARE_API_URL ? originOf(env.BOTEAM_BOT_SHARE_API_URL) : null
    this.token = this.origin && env.BOTEAM_BOT_SHARE_TOKEN || null
    this.fetch = fetcher
    this.transferOrigins = new Set([this.origin,'https://storage.googleapis.com',
      ...(env.BOTEAM_BOT_SHARE_STORAGE_ORIGINS || '').split(',').filter(Boolean).map(x => originOf(x.trim()))])
  }
  requireOrigin() {
    if (!this.origin) throw new Error('请先连接分享服务，或输入完整的 HTTPS 分享链接。')
    return this.origin
  }
  request(path: '/v1/bot-shares', options?: CloudRequest): Promise<{ shares: ShareRecord[] }>
  request(path: string, options: CloudRequest & { method: 'DELETE' }): Promise<null>
  request<T extends object>(path: string, options?: CloudRequest): Promise<T>
  async request(path: string, { method = 'GET', body, owner = false, key }: CloudRequest = {}): Promise<unknown> {
    if (owner && !this.token) throw new Error('当前资料库尚未配置云分享账号。')
    const headers: Record<string, string> = {accept:'application/json'}
    if (owner) headers.authorization = 'Bearer ' + this.token
    if (key) headers['idempotency-key'] = key
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await this.fetch(this.requireOrigin() + path,{method,headers,body:JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(30_000)})
    if (!response.ok) {
      const messages: Record<number, string> = {401:'云分享登录已失效。',403:'云分享账号没有此权限。',404:'此分享已停止或不存在。',
        409:'分享版本已变更，请刷新后重试。',413:'分享包过大。'}
      const message = messages[response.status] || '云分享服务请求失败。'
      throw Object.assign(new Error(message),{status:response.status})
    }
    if (response.status === 204) return null
    return JSON.parse((await bytesOf(response,4 * 1024 * 1024)).toString('utf8'))
  }
  async status(botId: string): Promise<ShareStatus> {
    if (!this.token) return {signedIn:false}
    const {shares} = await this.request('/v1/bot-shares',{owner:true})
    const current = shares.find(row => row.name === packageName(botId) && row.canonical)
    const share = current ? {id:id(current.id),url:current.url,versionId:id(current.pinnedVersionId),packageId:id(current.packageId)} : null
    return {signedIn:true,share}
  }
  async publish(workspace: BotShareContext, payload: BotShareRequest & { expected?: ShareVersion | null }) {
    const {id:botId,expected} = payload
    const template = prepareBotShare(workspace,payload)
    if (payload.selectedSkills?.length) {
      const available=await previewShareSkills(workspace.botProfiles.home(botId))
      template.skills=payload.selectedSkills.map(({name,revision})=>{
        const skill=available.find(s=>s.name===name && s.revision && s.revision===revision)
        if(!skill || skill.unavailable) throw new Error('已选技能发生变化，请重新预览。')
        return {name:skill.name,files:skill.files}
      })
    }
    const current = (await this.status(botId)).share
    if (current?.id !== expected?.id || current?.versionId !== expected?.versionId)
      throw new Error('分享版本已变更，请刷新后重试。')
    let packageId = current?.packageId
    if (!packageId) {
      try { packageId = id((await this.request<{ package: { id: string } }>('/v1/bot-packages/by-name/' + packageName(botId),{owner:true})).package.id) }
      catch (error) { if (errorStatus(error) !== 404) throw error }
    }
    const {archive,manifest} = buildShareArchive(template,botId,packageId)
    const hash = sha256(archive)
    const {upload} = await this.request<{ upload: Upload }>('/v1/skill-packages/uploads',{method:'POST',owner:true,
      body:{expectedArchiveSha256:hash,expectedCompressedBytes:archive.length},key:sha256(manifest.packageId + '\0' + hash)})
    const policy = upload.policy
    if (!policy.fields || (policy.expiresAt && !(Date.parse(policy.expiresAt) > Date.now()))) throw new Error('上传授权已过期。')
    const form = new FormData()
    for (const [name,value] of Object.entries(policy.fields)) form.append(name,value)
    form.append('file',new Blob([archive],{type:'application/gzip'}),'package.tar.gz')
    const uploaded = await this.fetch(transferUrl(policy.url,this.transferOrigins),{
      method:'POST',body:form,redirect:'error',signal:AbortSignal.timeout(120_000)})
    if (!uploaded.ok) throw new Error('分享文件上传失败。')
    const {version} = await this.request<{ version: ShareDownload }>('/v1/skill-packages/uploads/' + id(upload.id) + '/finalize',{
      method:'POST',body:{},owner:true,key:upload.id})
    if (version.packageId !== manifest.packageId || version.archiveSha256 !== hash || version.packageDigest !== manifest.botDigest)
      throw new Error('服务返回了不同的 Bot 分享版本。')
    const pinnedVersionId = id(version.versionId)
    const {share} = current ? await this.request<{ share: ShareRecord }>('/v1/bot-shares/' + current.id,{
      method:'PATCH',owner:true,key:randomUUID(),body:{pinnedVersionId,expectedVersionId:current.versionId}
    }) : await this.request<{ share: ShareRecord }>('/v1/bot-packages/' + manifest.packageId + '/shares',{
      method:'POST',owner:true,key:randomUUID(),body:{mode:'canonical',pinnedVersionId}
    })
    return {signedIn:true,share:{id:id(share.id),url:share.url,versionId:id(share.pinnedVersionId),packageId:manifest.packageId}}
  }
  async stop(botId: string, expected: ShareVersion | null | undefined) {
    const {share} = await this.status(botId)
    if (!share) return
    if (share.id !== expected?.id || share.versionId !== expected?.versionId) throw new Error('分享版本已变更，请刷新后重试。')
    await this.request('/v1/bot-shares/' + share.id,{method:'DELETE',owner:true})
  }
  async receive(input: string) {
    const path = '/v1/bot-shares/' + shareIdFromInput(input,this.requireOrigin())
    const {share} = await this.request<{ share: { version: { versionId: string } } }>(path)
    const versionId = id(share.version.versionId)
    const {grant,version} = await this.request<DownloadGrant>(path + '/download-grants',{method:'POST',body:{versionId}})
    if (version.versionId !== versionId || !(Date.parse(grant.expiresAt) > Date.now()) ||
        !Number.isSafeInteger(version.compressedBytes) || version.compressedBytes < 1 || version.compressedBytes > maxDownload)
      throw new Error('分享下载授权已过期或文件大小无效。')
    const response = await this.fetch(transferUrl(grant.url,this.transferOrigins),{redirect:'error',signal:AbortSignal.timeout(120_000)})
    if (!response.ok) throw new Error('分享文件下载失败。')
    return readShareArchive(await bytesOf(response,version.compressedBytes),version)
  }
}
