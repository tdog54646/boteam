import { spawnSync } from 'node:child_process'

// Each case owns its window focus, clipboard probes and temporary profiles.
// Keep an explicit offline list. Other verification scripts can use real accounts.
const cases = [
  'desktop', 'desktop --account-rail', 'desktop --channel-pairing',
  'subagents', 'streaming-ui', 'streaming-ui 600 --history', 'streaming-ui 600 --rich',
  'streaming-ui 5 --hover', 'streaming-ui 5 --focus',
  'message-navigator', 'composer-ui', 'composer-ui --draft-recovery', 'composer-ui --selection-chat',
  'codex-chat-ui', 'chat-actions', 'session-routes', 'project-sidebar', 'workspace-editor', 'workspace-views',
  'bot-sidebar', 'delivery', 'plugins', 'plugin-apps', 'editors', 'bot-workbench', 'bot-connectors', 'bot-memory-navigation',
  'bot-auto-memory', 'bot-maintenance', 'antigravity-import', 'login-retry', 'provider-accounts', 'agent-update-availability',
]
const env = { ...process.env }
delete env.BOTEAM_TEST_EXECUTABLE
const failed = []
for (const entry of cases) {
  const [name, ...args] = entry.split(' ')
  console.log('\n▶ ' + entry)
  const result = spawnSync(process.execPath, [`scripts/verify-${name}.mts`, ...args], { env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.signal) throw Error(entry + ' stopped by ' + result.signal)
  if (result.status !== 0) failed.push(entry)
}
console.log(`\n${cases.length - failed.length}/${cases.length} desktop checks passed.`)
if (failed.length) throw Error('Failed desktop checks — ' + failed.join(', '))
