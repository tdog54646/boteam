import type { AgentAdapter, AgentAdapters, Detection, DetectRequest } from './types.mts'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { agentCatalog } from '../../shared/agent-catalog.mts'

// These CLIs keep their own login and provider selection in the current user's
// native configuration. A usable executable establishes a launch binding,
// not the identity of the account the CLI may subsequently sign in to.
function createAdapter(agent: typeof agentCatalog[number]): AgentAdapter {
  function detect({ bin }: DetectRequest): Detection {
    return bin
      ? { status: 'ready', identity: 'native:' + agent.id, loginState: 'native', managed: false }
      : { status: 'missing', reason: '未检测到 ' + agent.command + '。', managed: false }
  }
  return {
    detect,
    async prepare({ candidate }) {
      candidate.signal?.throwIfAborted()
      if (!candidate.bin) throw new Error('检测到的 CLI 已移动或卸载，请重新检测。')
      await access(candidate.bin, constants.X_OK).catch(() => {
        throw new Error('检测到的 CLI 已移动或卸载，请重新检测。')
      })
      return { ...detect(candidate), source: candidate.source }
    },
    permissionModes: ['default', ...agent.chatPermissions],
    ...(agent.chat && {async followupSuggestion(input) {
      const { structuredFollowupSuggestion } = await import('./structured-cli.mts')
      return structuredFollowupSuggestion(input)
    }}),
    async run(task) {
      if (!agent.chat) throw new Error(agent.label + ' 使用原生 CLI，请从终端打开。')
      const { runStructuredCli } = await import('./structured-cli.mts')
      return runStructuredCli(task)
    },
  }
}

export const localAgentAdapters: AgentAdapters = Object.fromEntries(agentCatalog.filter(agent => !agent.managedLogin)
  .map(agent => [agent.id, createAdapter(agent)]))
