import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { agentCatalog } from '../shared/agent-catalog.mts'
import type { MemoryReference } from '../desktop/bot-memory-types.mts'
import type { Workspace } from '../desktop/workspace.mts'

const fixtureEmail = 'memory@example.test'
export const fixtureIdentity = JSON.stringify([fixtureEmail,''])

// Run the native adapter's real auth-status and print/JSON protocol against
// a deterministic local executable. Its only inputs are the disposable profile
// and the transcript BoTeam actually sends over stdin.
function fixtureClaude(email: string, preference: string | null) {
  const args=process.argv.slice(2)
  if (args.includes('auth') && args.includes('status')) {
    console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email,subscriptionType:'max'}))
    return
  }
  if (!args.includes('--print') || !args.includes('--system-prompt')) process.exit(1)
  const fs=process.getBuiltinModule('node:fs')
  const prompt=args[args.indexOf('--system-prompt')+1]
  if (!prompt) process.exit(1)
  const input: {
    candidates?: MemoryReference[]
    messages?: { title: string }[]
  } = JSON.parse(fs.readFileSync(0,'utf8'))
  let result
  if (prompt.startsWith('Distill durable memory')) {
    if (!input.candidates) process.exit(1)
    const candidate=input.candidates.find(item=>item.text===preference)
    result=candidate ? [{op:'learn',ref:candidate.ref}] : []
  } else if (prompt.startsWith('Classify the work') && input.messages?.some(item=>item.title==='湿地观鸟导师')) {
    result={voice:'concise'}
  } else if (prompt.startsWith('Review this bot')) {
    result=[]
  } else {
    // The maintenance test exercises a failed patrol alongside a successful memory review.
    if (prompt.startsWith('You are reviewing this bot')) console.error('PRIVATE-PATROL-INPUT')
    process.exit(1)
  }
  console.log(JSON.stringify({type:'result',is_error:false,result:JSON.stringify(result)}))
}

export async function seedMemoryAgent(ws: Workspace, home: string, preference: string | null = null) {
  const bin = join(home, '.local', 'bin')
  await mkdir(bin, { recursive: true })
  const cli = '#!' + process.execPath + '\n(' + fixtureClaude.toString() + ')(...' + JSON.stringify([fixtureEmail, preference]) + ')\n'
  await writeFile(join(bin, 'claude'), cli, { mode: 0o700 })
  for (const agent of agentCatalog) if (agent.id !== 'claude')
    await ws.handle('setAgentSettings', { provider: agent.id, enabled: false })
  await ws.handle('setAgentSettings', { defaultAgent: 'claude' })
  ws.db.run('INSERT INTO accounts(id,provider,identity,info) VALUES(?,?,?,?)',
    'fixture', 'claude', fixtureIdentity, JSON.stringify({ status: 'ready', source: home, managed: true, bin: join(bin, 'claude') }))
}
