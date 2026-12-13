import type { CodexRpc } from './codex-rpc.mts'
import type { CodexHints } from './codex-types.mts'
import type { FollowupRequest } from './types.mts'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// thread/sample is a single inference, without an agent tool loop. It requires
// a finished turn in a root rollout. Seed a disposable turn with only the
// selected crops, leaving the user's native thread and private history separate.
export async function sampleCodexFollowup(rpc: CodexRpc, hints: CodexHints,
  { bot, prompt, instructions, images = [] }: FollowupRequest, dir: string) {
  const threadId = randomUUID(),
    turnId = randomUUID(),
    timestamp = new Date().toISOString()
  const path = join(dir, 'rollout-' + threadId + '.jsonl')
  const provider = hints.provider || 'openai'
  const model = bot.model || hints.model
  const frames: ['session_meta' | 'response_item' | 'event_msg', object][] = [
    [
      'session_meta',
      {
        id: threadId,
        cwd: dir,
        timestamp,
        originator: 'boteam',
        cli_version: '0.1',
        source: 'exec',
        model_provider: provider,
      },
    ],
    ['event_msg', { type: 'task_started', turn_id: turnId }],
  ]
  if (images.length) {
    const content = images.map(({ mimeType, data }) => ({
      type: 'input_image',
      image_url: 'data:' + mimeType + ';base64,' + data,
    }))
    frames.push(['response_item', { type: 'message', role: 'user', content }])
  }
  frames.push(['event_msg', { type: 'task_complete', turn_id: turnId }])
  await writeFile(
    path,
    frames.map(([type, payload]) => JSON.stringify({ timestamp, type, payload })).join('\n') + '\n',
    { flag: 'wx', mode: 0o600 },
  )
  const { config } = await rpc.request('config/read', { cwd: dir, includeLayers: false })
  const servers = Object.fromEntries(
    Object.keys(config?.mcp_servers || {}).map((name) => [name, { enabled: false }]),
  )
  const opened = await rpc.request('thread/resume', {
    threadId,
    path,
    cwd: dir,
    modelProvider: provider,
    ...(model && { model }),
    sandbox: 'read-only',
    approvalPolicy: 'never',
    baseInstructions: instructions,
    developerInstructions: instructions,
    config: {
      mcp_servers: servers,
      web_search: 'disabled',
      project_doc_max_bytes: 0,
      'skills.include_instructions': false,
      'memories.use_memories': false,
      'memories.generate_memories': false,
      'features.prediction_preserve_parent_tools': false,
      'features.plugins': false,
      'features.shell_snapshot': false,
      'features.apps': false,
      'features.multi_agent': false,
      'features.hooks': false,
    },
  })
  if (
    opened.thread?.id !== threadId ||
    opened.thread.turns?.at(-1)?.id !== turnId ||
    opened.modelProvider !== provider ||
    (model && opened.model !== model) ||
    opened.sandbox?.type !== 'readOnly' ||
    opened.approvalPolicy !== 'never'
  )
    return null
  const response = await rpc.request(
    'thread/sample',
    {
      threadId,
      expectedTurnId: turnId,
      prompt,
      disableMcp: true,
      ...(model && { model }),
      effort: 'low',
      threadSource: 'composer_predictions',
      turnTrigger: 'composer_predictions',
      responsesapiClientMetadata: { generation_trigger: 'composer_prediction' },
    },
    40_000,
  )
  return response?.sourceTurnId === turnId ? response.text : null
}
