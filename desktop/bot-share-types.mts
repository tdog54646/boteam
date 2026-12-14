export type {
  SharedTool, ShareServices, SkillDocument, SharedSkill, SkillPreview, ConfigureSharedSchedule,
  BotMascot, BotAppearance, BotTemplate, BotShareRequest, ShareVersion, ShareLink, ShareStatus,
} from '../shared/contracts/sharing.mts'

export interface CloudOptions {
  env?: NodeJS.ProcessEnv
  fetcher?: typeof fetch
}

export interface ShareDownload {
  packageId: string
  versionId: string
  compressedBytes: number
  archiveSha256: string
  packageDigest: string
}
