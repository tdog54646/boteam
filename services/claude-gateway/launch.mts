import type { ClaudeAuthStatus } from './protocol.mts'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

export function gatewayConfig(settings: NodeJS.ProcessEnv) {
  const key = settings.BOTEAM_GATEWAY_KEY || ''
  const models = [...new Set((settings.BOTEAM_GATEWAY_MODELS ?? settings.BOTEAM_GATEWAY_MODEL ?? '')
    .split(',').map(id => id.trim()))]
  const port = settings.BOTEAM_GATEWAY_PORT ?? '3427'
  if (!/^[a-zA-Z0-9_-]{32,256}$/.test(key)) throw new Error('BOTEAM_GATEWAY_KEY must be a random key of at least 32 URL-safe characters')
  if (models.some(id => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)))
    throw new Error('Set BOTEAM_GATEWAY_MODEL (single ID) or BOTEAM_GATEWAY_MODELS (comma-separated IDs)')
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('Invalid BOTEAM_GATEWAY_PORT')
  // The model process uses this user's Claude login. Do not send it the client
  // gateway key or endpoint/cloud overrides that could select another provider.
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['HOME','PATH','USER','LOGNAME','SHELL','LANG','LC_ALL','TMPDIR','XDG_CONFIG_HOME',
    'XDG_CACHE_HOME','XDG_STATE_HOME','CLAUDE_CONFIG_DIR','CLAUDE_CODE_OAUTH_TOKEN','NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy']) {
    if (settings[name]) env[name] = settings[name]
  }
  return {key,model:models[0],models,port:Number(port),bin:settings.BOTEAM_GATEWAY_CLAUDE || 'claude',env}
}

export async function checkSubscription({bin,env}: Pick<ReturnType<typeof gatewayConfig>, 'bin' | 'env'>, cwd: string) {
  let info: ClaudeAuthStatus
  try {
    const {stdout} = await promisify(execFile)(bin, ['--setting-sources','','auth','status','--json'],
      {env, cwd, timeout:15_000, maxBuffer:64*1024})
    info = JSON.parse(stdout)
  } catch {
    throw new Error('Unable to check Claude login. Verify the upstream CLI and its login as the service user.')
  }
  if (info?.loggedIn !== true || info.apiProvider !== 'firstParty' || !['claude.ai','oauth_token'].includes(info.authMethod ?? ''))
    throw new Error('A first-party Claude subscription login is required on the gateway host.')
}

async function main() {
  const config = gatewayConfig(process.env)
  const {createGateway} = await import('./server.mts')
  const dir = await mkdtemp(join(tmpdir(),'boteam-claude-host-'))
  try {
    await checkSubscription(config, dir)
    const server = createGateway({...config, cwd:dir})
    const done = new Promise<void>((resolve,reject) => {
      server.once('close',resolve)
      server.once('error',reject)
    })
    const stop = () => {
      server.close()
      server.closeAllConnections()
    }
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
    try {
      server.listen(config.port,'127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address !== 'string') console.log('BoTeam Claude gateway listening on 127.0.0.1:' + address.port)
      })
      await done
    } finally {
      process.off('SIGINT',stop)
      process.off('SIGTERM',stop)
    }
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Claude gateway failed to start')
    process.exitCode = 1
  })
}
