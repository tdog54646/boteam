// Opt-in only. The called executable authenticates itself. No credentials
// are read by this script, copied to the fixture or written to test output.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { z } from 'zod'
import { outcomes, runScenario, scenarios, type ModelClient } from './manager-evaluation.mts'

const args=process.argv.slice(2)
const selected=scenarios.filter(s=>args.length===1 || args.slice(1).includes(s.id))
if (args[0]!=='--live' || process.env.CI || !selected.length || args.slice(1).some(id=>!selected.some(s=>s.id===id))) {
  process.stderr.write('Local opt-in only: node scripts/eval-manager-codex.mts --live [scenario ...]\n')
  process.exit(2)
}

const result=z.strictObject({status:z.enum(outcomes),answer:z.string().min(1)})
const codex:ModelClient=async turn=>{
  const schema=join(turn.cwd,'format.json'),out=join(turn.cwd,'answer.json')
  await writeFile(schema,JSON.stringify(z.toJSONSchema(result,{target:'draft-7'})))
  await writeFile(out,'')
  const instructions=turn.instructions+'\n仅使用本轮 BoTeam 工具和所给的虚构材料，禁止查询外部内容。'+
    '附上自然语言答复和当前 status。直接回答用 answered，等回报用 waiting，交付已完成用 completed，未通过用 failed。'
  const tools=turn.toolNames.map(name=>JSON.stringify(name)+'={approval_mode="approve"}').join(',')
  const server='{url='+JSON.stringify(turn.url)+',bearer_token_env_var="BOTEAM_EVAL_AUTH",required=true,tools={'+tools+'}}'
  const flags=['apps','plugins','remote_plugin','hooks','shell_tool','view_image','image_generation','multi_agent','memories']
  const child=spawn('codex',['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only',
    '--color','never','--output-schema',schema,'--output-last-message',out,...flags.flatMap(f=>['--disable',f]),
    '--enable','skip_host_skill_discovery','-c','project_doc_max_bytes=0','-c','web_search="disabled"',
    '-c','approval_policy="never"','-c','developer_instructions='+JSON.stringify(instructions),
    ...(turn.toolNames.length ? ['-c','mcp_servers.boteam='+server] : []),'-'],{
    cwd:turn.cwd,timeout:120000,signal:turn.signal,stdio:['pipe','ignore','pipe'],
    env:{PATH:process.env.PATH,HOME:turn.cwd,TMPDIR:turn.cwd,LANG:'en_US.UTF-8',
      CODEX_HOME:process.env.CODEX_HOME || join(homedir(),'.codex'),
      BOTEAM_EVAL_AUTH:turn.authorization.slice('Bearer '.length)},
  })
  let diagnostics=''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data',(chunk:string)=>{ diagnostics=(diagnostics+chunk).slice(-12000) })
  child.stdin.on('error',()=>{})
  child.stdin.end(turn.prompt)
  const [exit]=await once(child,'close')
  if (exit!==0) {
    const cause=/unknown feature|unexpected argument|invalid value|config.*error/i.test(diagnostics)?'configuration':
      /unauthorized|sign in|not logged in/i.test(diagnostics)?'login':
      /failed to start|handshake|MCP startup failed/i.test(diagnostics)?'MCP startup':
      /usage limit|rate.limit|quota/i.test(diagnostics)?'quota':'transport'
    throw new Error('Codex evaluation failed ('+cause+', exit '+exit+'). Raw output withheld.')
  }
  const parsed=result.safeParse(JSON.parse(await readFile(out,'utf8')) as unknown)
  if (!parsed.success) throw new Error('No structured model result')
  return parsed.data.status
}

for (const scenario of selected) test('Codex / '+scenario.id,{timeout:520000},async t=>{
  const score=await runScenario(t,scenario,codex)
  t.diagnostic(JSON.stringify(score))
  if (!score.passed) throw new Error('Model trace diverged from the expected scenario.')
})
