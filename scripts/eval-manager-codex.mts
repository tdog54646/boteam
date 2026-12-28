// Opt-in only. The called executable authenticates itself. No credentials
// are read by this script, copied to the fixture or written to test output.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { z } from 'zod'
import { outcomes, runScenario, scenarios, type ModelTurn } from './manager-evaluation.mts'
import { evaluateDelivery } from './manager-delivery-evaluation.mts'
import { evaluateTeam } from './manager-team-evaluation.mts'

const args=process.argv.slice(2)
const selected=scenarios.filter(s=>args.length===1 || args.slice(1).includes(s.id))
const business=args[1]==='--business-team'
const delivery=args[1]==='--delivery-team'
const team=args[1]==='--team' || business || delivery
const model=z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/i)
const models=z.tuple([model,model,model]).refine(list=>new Set(list).size===3).safeParse(args.slice(2))
if (args[0]!=='--live' || process.env.CI || (team ? !models.success :
    !selected.length || args.slice(1).some(id=>!selected.some(s=>s.id===id)))) {
  process.stderr.write('Local opt-in only: node scripts/eval-manager-codex.mts --live [scenario ... | --team LEAD WORKER REVIEWER | --business-team LEAD WORKER REVIEWER | --delivery-team LEAD OWNER WORKER]\n')
  process.exit(2)
}

const result=z.strictObject({status:z.enum(outcomes),answer:z.string().min(1)})
async function codex(turn:ModelTurn,modelId?:string) {
  const schema=join(turn.cwd,'format.json'),out=join(turn.cwd,'answer.json')
  await writeFile(schema,JSON.stringify(z.toJSONSchema(result,{target:'draft-7'})))
  await writeFile(out,'')
  const instructions=turn.instructions+'\n仅使用本轮 BoTeam 工具和所给的虚构材料，禁止查询外部内容。'+
    '附上自然语言答复和当前 status。仅在全程没有任何委派或咨询、直接回答原问题时用 answered。等待回报用 waiting。'+
    '收到同事或 Worker 回报并完成最终交付时用 completed，包括采纳咨询回复后的答复。未通过用 failed。'
  const tools=turn.toolNames.map(name=>JSON.stringify(name)+'={approval_mode="approve"}').join(',')
  const server='{url='+JSON.stringify(turn.url)+',bearer_token_env_var="BOTEAM_EVAL_AUTH",required=true,tools={'+tools+'}}'
  const flags=['apps','plugins','remote_plugin','hooks','shell_tool','view_image','image_generation','multi_agent','memories']
  const child=spawn('codex',['exec','--ephemeral','--ignore-user-config','--skip-git-repo-check','--sandbox','read-only',
    ...(modelId?['--model',modelId]:[]),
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
  const [exit,signal]=await once(child,'close')
  if (signal==='SIGTERM' && !turn.signal.aborted) throw new Error('Codex turn timed out')
  if (exit!==0) {
    const cause=/unknown feature|unexpected argument|invalid value|config.*error/i.test(diagnostics)?'configuration':
      /unauthorized|sign in|not logged in/i.test(diagnostics)?'login':
      /failed to start|handshake|MCP startup failed/i.test(diagnostics)?'MCP startup':
      /usage limit|rate.limit|quota/i.test(diagnostics)?'quota':'transport'
    throw new Error('Codex evaluation failed ('+cause+', exit '+exit+'). Raw output withheld.')
  }
  const parsed=result.safeParse(JSON.parse(await readFile(out,'utf8')) as unknown)
  if (!parsed.success) throw new Error('No structured model result')
  return parsed.data
}

if (delivery && models.success) test('Codex / full delivery',{timeout:1770000},async t=>{
  const [lead,owner,worker]=models.data
  const roles={lead,owner,worker}
  const score=await evaluateDelivery(t,turn=>codex(turn,roles[turn.role]))
  t.diagnostic(JSON.stringify({...score,roles}))
  if (!score.passed) throw new Error('Full delivery or independent evidence is incomplete.')
})
else if (team && models.success) test('Codex / independent clients',{timeout:1020000},async t=>{
  const [lead,worker,reviewer]=models.data
  const roles={lead,worker,reviewer}
  const score=await evaluateTeam(t,turn=>codex(turn,roles[turn.role]),business?'business':'guided')
  t.diagnostic(JSON.stringify({...score,roles}))
  if (!score.passed) throw new Error('Independent client evidence or orchestration is incomplete.')
})
else for (const scenario of selected) test('Codex / '+scenario.id,{timeout:520000},async t=>{
  const score=await runScenario(t,scenario,async turn=>(await codex(turn)).status)
  t.diagnostic(JSON.stringify(score))
  if (!score.passed) throw new Error('Model trace diverged from the expected scenario.')
})
