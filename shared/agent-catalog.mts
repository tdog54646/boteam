// Built-in local agents and native launch recipes adapted from Lovecast Inc. (07aa3f8).
// Keep this module free of Node imports so settings and the Electron host use the same inventory.
import { hasKey } from './guards.mts'

const entries: [id: string, label: string, command: string, homepage: string][] = [
  ['claude', 'Claude Code', 'claude', 'https://code.claude.com/docs'],
  ['claude-agent-teams', 'Claude Agent Teams', 'claude', 'https://code.claude.com/docs/en/agent-teams'],
  ['openclaude', 'OpenClaude', 'openclaude', 'https://openclaude.gitlawb.com/'],
  ['codex', 'Codex', 'codex', 'https://github.com/openai/codex'],
  ['grok', 'Grok', 'grok', 'https://x.ai/cli'],
  ['copilot', 'GitHub Copilot', 'copilot', 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli'],
  ['opencode2', 'OpenCode 2', 'opencode2', 'https://opencode.ai/v2/docs/'],
  ['opencode', 'OpenCode', 'opencode', 'https://opencode.ai/docs/cli/'],
  ['mimo-code', 'MiMo Code', 'mimo', 'https://mimo.xiaomi.com/coder'],
  ['ante', 'Ante', 'ante', 'https://github.com/AntigmaLabs/ante-preview'],
  ['trae', 'Trae', 'traecli', 'https://docs.trae.cn/cli_get-started-with-trae-cli'],
  ['muse', 'Muse', 'muse', 'https://dev.meta.ai/docs/muse-code'],
  ['dsh', 'DeepSeek Harness', 'dsh-tui', 'https://github.com/ccch1mneyyy/dsh-TUI#quick-start'],
  ['qoder', 'Qoder CLI', 'qodercli', 'https://docs.qoder.com/cli/overview'],
  ['qoder-cn', 'Qoder CLI China', 'qoderclicn', 'https://docs.qoder.cn/cli/overview'],
  ['zcode', 'ZCode', 'zcode', 'https://zcode.z.ai/en/docs'],
  ['pi', 'Pi', 'pi', 'https://pi.dev'],
  ['omp', 'OMP', 'omp', 'https://omp.sh'],
  ['prime-agent', 'Prime Agent', 'prime-agent', 'https://github.com/PrimeIntellect-ai/prime-agent'],
  ['antigravity', 'Antigravity', 'agy', 'https://antigravity.google/docs/getting-started?tab=cli'],
  ['aider', 'Aider', 'aider', 'https://aider.chat/docs/'],
  ['goose', 'Goose', 'goose', 'https://goose-docs.ai/docs/quickstart/'],
  ['amp', 'Amp', 'amp', 'https://ampcode.com/manual#install'],
  ['kilo', 'Kilocode', 'kilo', 'https://kilo.ai/docs/cli'],
  ['kiro', 'Kiro', 'kiro-cli', 'https://kiro.dev/docs/cli/'],
  ['crush', 'Charm', 'crush', 'https://github.com/charmbracelet/crush'],
  ['aug', 'Auggie', 'auggie', 'https://docs.augmentcode.com/cli/overview'],
  ['autohand', 'Autohand Code', 'autohand', 'https://github.com/autohandai/code-cli'],
  ['cline', 'Cline', 'cline', 'https://docs.cline.bot/cline-cli/overview'],
  ['codebuff', 'Codebuff', 'codebuff', 'https://www.codebuff.com/docs/help/quick-start'],
  ['freebuff', 'Freebuff', 'freebuff', 'https://freebuff.com/cli'],
  ['command-code', 'Command Code', 'command-code', 'https://commandcode.ai/docs/quickstart'],
  ['continue', 'Continue', 'cn', 'https://docs.continue.dev/cli/quickstart'],
  ['cursor', 'Cursor', 'cursor-agent', 'https://cursor.com/cli'],
  ['droid', 'Droid', 'droid', 'https://docs.factory.ai/cli/getting-started/quickstart'],
  ['kimi', 'Kimi', 'kimi', 'https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html'],
  ['mistral-vibe', 'Mistral Vibe', 'vibe', 'https://github.com/mistralai/mistral-vibe'],
  ['qwen-code', 'Qwen Code', 'qwen', 'https://github.com/QwenLM/qwen-code'],
  ['rovo', 'Rovo Dev', 'acli', 'https://support.atlassian.com/rovo/docs/install-and-run-rovo-dev-cli-on-your-device/'],
  ['hermes', 'Hermes', 'hermes', 'https://hermes-agent.nousresearch.com/docs/'],
  ['devin', 'Devin', 'devin', 'https://devin.ai/cli'],
  ['openclaw', 'OpenClaw', 'openclaw', 'https://github.com/openclaw/openclaw'],
  ['codebuddy', 'CodeBuddy', 'codebuddy', 'https://www.codebuddy.ai/cli'],
  ['jcode', 'Jcode', 'jcode', 'https://github.com/1jehuang/jcode'],
]

const aliases: Record<string, string[]> = {
  codebuddy: ['cbc'], qoder: ['qoder'], 'qoder-cn': ['qodercn'], kimi: ['kimi-code'],
  'mistral-vibe': ['mistral-vibe'], dsh: ['dst'],
}
const launchArgs: Record<string, string[]> = {
  opencode2: ['--standalone'], dsh: ['.'], muse: ['--trust-workspace'], kiro: ['chat', '--tui'],
  'command-code': ['--trust'], hermes: ['--tui'], rovo: ['rovodev', 'run'],
}

const askArgs = {
  claude: ['--permission-mode', 'default'], 'claude-agent-teams': ['--permission-mode', 'default'],
  grok: ['--permission-mode', 'default'], codex: ['-a', 'on-request', '-s', 'read-only', '-c', 'approvals_reviewer=user'],
}
const acceptEditsArgs = {
  claude: ['--permission-mode', 'acceptEdits'], 'claude-agent-teams': ['--permission-mode', 'acceptEdits'],
}
const autoArgs = {
  claude: ['--permission-mode', 'auto'], 'claude-agent-teams': ['--permission-mode', 'auto'],
  codex: ['--approve-for-me'], cursor: ['--auto-review'], antigravity: ['--mode', 'auto'],
}
const fullArgs = {
  claude: ['--dangerously-skip-permissions'], 'claude-agent-teams': ['--dangerously-skip-permissions'],
  codebuddy: ['--dangerously-skip-permissions'], openclaude: ['--dangerously-skip-permissions'],
  codex: ['--dangerously-bypass-approvals-and-sandbox'], qoder: ['--dangerously-skip-permissions'],
  'qoder-cn': ['--dangerously-skip-permissions'], antigravity: ['--dangerously-skip-permissions'],
  aider: ['--yes-always'], amp: ['--dangerously-allow-all'], kiro: ['--trust-all-tools'], crush: ['--yolo'],
  autohand: ['--unrestricted'], cline: ['--auto-approve', 'true'], 'command-code': ['--yolo'],
  continue: ['--allow', '*'], cursor: ['--yolo'], kimi: ['--auto'], muse: ['--yolo'], zcode: ['--mode', 'yolo'],
  'mistral-vibe': ['--agent', 'auto-approve'], 'qwen-code': ['--approval-mode', 'yolo'], rovo: ['--yolo'],
  hermes: ['--yolo'], copilot: ['--yolo'], grok: ['--permission-mode', 'bypassPermissions'],
  devin: ['--permission-mode', 'bypass', '--respect-workspace-trust', 'false'],
  ante: ['--yolo'], trae: ['--yolo'], droid: ['--auto', 'high'], goose: [],
}
const permissionArgs: Record<string, Record<string, string[]>> = { ask: askArgs, 'accept-edits': acceptEditsArgs, auto: autoArgs, full: fullArgs }

const ask = ['native', 'ask', 'full']
const auto = ['native', 'ask', 'auto', 'full']
const edit = ['native', 'ask', 'accept-edits', 'full']
const all = ['native', 'ask', 'accept-edits', 'auto', 'full']
const chatModes: Record<string, string[]> = {
  claude: all, codex: auto, grok: ask, opencode: ask, opencode2: ask, omp: ask, copilot: ask,
  cursor: ask, kimi: auto, kiro: ask, pi: ['native'], antigravity: edit, hermes: edit,
  goose: auto, aug: ['native'], kilo: ask, 'mimo-code': ask, droid: auto, 'qwen-code': all,
  cline: ask, devin: all, codebuddy: all,
}

// Tested release lines. ACP capability negotiation can also succeed on
// compatible distributions whose version number corresponds to a different release line.
const minChatVersions: Record<string, string[]> = {
  opencode: ['1.18.31','2.0.14'], opencode2: ['2.0.14'], omp: ['17.0.5'],
  copilot: ['1.0.88'], cursor: ['2026.10.21'], kimi: ['2.5.0'], kiro: ['3.1.0'],
  hermes: ['0.23.0'], goose: ['1.42.0'], aug: ['1.2.0'], droid: ['0.236.0'],
  'qwen-code': ['0.16.0'], cline: ['3.0.66'], devin: ['3000.14.30821'], codebuddy: ['2.121.0'],
}

// Each command is an immutable provider recipe. Missing installers are linked to their official guide.
const installs = {
  claude: 'curl -fsSL https://claude.ai/install.sh | bash',
  codex: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
  opencode: 'curl -fsSL https://opencode.ai/install | bash',
  copilot: 'curl -fsSL https://gh.io/copilot-install | bash',
  kimi: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
  cursor: 'curl -fsSL https://cursor.com/install | bash',
  hermes: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
  kiro: 'curl -fsSL https://cli.kiro.dev/install | bash',
  goose: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | bash',
  aug: 'npm install -g @augmentcode/auggie', kilo: 'curl -fsSL https://kilo.ai/cli/install | bash',
  'mimo-code': 'curl -fsSL https://mimo.xiaomi.com/install | bash',
  droid: 'curl -fsSL https://app.factory.ai/cli | sh',
  'qwen-code': 'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
  cline: 'npm install -g cline', devin: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
  codebuddy: 'npm install -g @tencent-ai/codebuddy-code',
  antigravity: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
}
const updates: Record<string, string> = {
  claude: 'claude update', codex: installs.codex, grok: 'grok update', opencode: 'opencode upgrade',
  opencode2: 'opencode2 upgrade', omp: 'omp update', copilot: 'copilot update', kimi: installs.kimi,
  cursor: 'cursor-agent update', hermes: 'hermes update', goose: 'goose update',
  aug: 'npm install -g @augmentcode/auggie@latest', kilo: 'kilo upgrade', 'mimo-code': 'mimo upgrade',
  'qwen-code': installs['qwen-code'], devin: 'devin update', codebuddy: 'codebuddy update',
  antigravity: 'agy update',
}

export const agentCatalog = entries.map(([id, label, command, homepage]) => ({
  id, label, command, homepage,
  aliases: aliases[id] || [], requiredCommands: id === 'dsh' ? ['dsh'] : [],
  chat: Boolean(chatModes[id]), chatPermissions: chatModes[id] || [],
  minChatVersions: minChatVersions[id] || [],
  terminalPermissions: ['native', ...Object.entries(permissionArgs).filter(([, args]) => Object.hasOwn(args, id)).map(([mode]) => mode)],
  managedLogin: ['claude', 'codex', 'antigravity'].includes(id),
  install: hasKey(installs, id) ? installs[id] : null, update: updates[id] || null,
}))

export type AgentDescriptor = typeof agentCatalog[number]
export const agentsById: Record<string, AgentDescriptor> = Object.assign(Object.create(null), Object.fromEntries(agentCatalog.map(entry => [entry.id, entry])))

export function agentUpdater(provider: string) {
  const agent = agentsById[provider]
  return agent?.update ? agent : agent && agentCatalog.find(candidate => candidate.command === agent.command && candidate.update)
}

export function terminalLaunch(id: string, permission = 'native', {teamPanes = false} = {}) {
  const agent = agentsById[id]
  if (!agent) throw new Error('无法识别此原生工具。')
  const env: Record<string,string> = {}
  let args = launchArgs[id] || []
  if (id === 'claude-agent-teams') {
    env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
    args = ['--teammate-mode', teamPanes ? 'tmux' : 'in-process']
  }
  if (id === 'goose' && permission === 'full') env.GOOSE_MODE = 'auto'
  const flags = Object.hasOwn(permissionArgs, permission) ? permissionArgs[permission]?.[id] : undefined
  return { command: agent.command, args: [...args, ...(flags || [])], env }
}
