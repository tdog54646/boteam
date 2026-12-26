import { execFileSync } from 'node:child_process'
import { bundleId } from './mac-signing.mts'

type Command = (program: string, ...args: string[]) => string
const execute: Command = (program, ...args) => execFileSync(program, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
})

function developerIdentity(list: string, requested: string) {
  const matches = new Set<string>()
  for (const line of list.split('\n')) {
    const match = /^\s*\d+\)\s+([a-fA-F0-9]{40})\s+"(Developer ID Application: .+ \([A-Z0-9]{10}\))"\s*$/.exec(line)
    const fingerprint = match?.[1]?.toUpperCase()
    if (fingerprint && (!requested || requested === match?.[2] || requested.toUpperCase() === fingerprint))
      matches.add(fingerprint)
  }
  const [identity] = matches
  if (!identity) throw Error('No matching Developer ID Application certificate with a private key. See docs/releasing.md.')
  if (matches.size !== 1) throw Error('Multiple Developer ID Application identities. Set BOTEAM_MAC_SIGN_IDENTITY to one SHA-1 fingerprint.')
  return identity
}

// Only the explicit Apple workflow consults the notary service. Never fall back
// to local signing, even when a configured certificate is missing or expired.
export function prepareNotarization(env: NodeJS.ProcessEnv = process.env, run: Command = execute) {
  const identity = developerIdentity(run('/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning'),
    env.BOTEAM_MAC_SIGN_IDENTITY?.trim() ?? '')
  const profile = env.BOTEAM_MAC_NOTARY_PROFILE?.trim() || 'BoTeam-Notary'
  const credentials = ['--keychain-profile', profile, '--output-format', 'json']
  run('/usr/bin/xcrun', '--find', 'stapler')
  // This read-only request validates Keychain access before the expensive build.
  run('/usr/bin/xcrun', 'notarytool', 'history', ...credentials)

  function verify(path: string, identifier: string) {
    const requirement = `identifier "${identifier}" and anchor apple generic and certificate leaf = H"${identity}"`
    run('/usr/bin/codesign', '--verify', '--strict', '-R=' + requirement, path)
  }

  function submit(archive: string, ticketTarget: string) {
    console.log('Submitting to Apple for notarization:', archive)
    const response = run('/usr/bin/xcrun', 'notarytool', 'submit', archive, ...credentials, '--no-wait')
    const { id }: { id?: string } = JSON.parse(response)
    if (!id) throw Error('Apple returned no notarization submission ID.')
    // Record the ID up front so a network interruption does not hide the request.
    console.log('Waiting for Apple. Submission ID:', id)
    const result = run('/usr/bin/xcrun', 'notarytool', 'wait', id, ...credentials)
    const { status }: { status?: string } = JSON.parse(result)
    if (status !== 'Accepted')
      throw Error(`Apple notarization failed (${status ?? 'unknown'}). Inspect ${id} with xcrun notarytool log. See docs/releasing.md.`)
    console.log('Apple accepted submission', id)
    run('/usr/bin/xcrun', 'stapler', 'staple', ticketTarget)
    run('/usr/bin/xcrun', 'stapler', 'validate', ticketTarget)
  }

  return {
    identity,
    notarizeApp(app: string, submissionZip: string) {
      // ZIP files cannot be stapled. Ship a fresh ZIP of the stapled app.
      verify(app, bundleId)
      run('/usr/bin/ditto', '-c', '-k', '--keepParent', '--sequesterRsrc', app, submissionZip)
      submit(submissionZip, app)
      verify(app, bundleId)
      run('/usr/sbin/spctl', '--assess', '--type', 'execute', app)
    },
    notarizeDmg(dmg: string) {
      const identifier = bundleId + '.dmg'
      run('/usr/bin/codesign', '--sign', identity, '--timestamp', '--identifier', identifier, dmg)
      verify(dmg, identifier)
      submit(dmg, dmg)
      verify(dmg, identifier)
      run('/usr/sbin/spctl', '--assess', '--type', 'open', '--context', 'context:primary-signature', dmg)
    },
  }
}
