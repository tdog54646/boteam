import { partial } from './fixtures/partial.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readPatrolWorkspaces } from '../desktop/bot-patrol-workspaces.mts'

async function inspectRepository(readGitHub: (args: string[]) => string) {
  const db = {all: () => [{chatId:'chat', cwd:'/repo'}]}
  const read = async (bin: string, args: string[]) => {
    if (bin === 'gh') return readGitHub(args)
    if (args.includes('rev-parse')) return '/repo'
    if (args.includes('remote')) return 'https://github.com/example/fork.git'
    return 'main'
  }
  return readPatrolWorkspaces(partial(db), 'bot', Date.now(), new AbortController().signal, read)
}

test('a repository with issues disabled has no assignments and retains both pull request queries', async () => {
  const info = await inspectRepository((args: string[]) => {
    if (args[0] === 'issue') throw Object.assign(new Error('Command failed: gh issue list'), {
      stderr: "the 'example/fork' repository has disabled issues\n",
    })
    return JSON.stringify([{number: args.includes('--author') ? 2 : 1, title:'PR'}])
  })
  assert.deepEqual(info.failures, [])
  assert.deepEqual(info.repositories[0]!.issues, [])
  assert.equal(info.repositories[0]!.reviews![0]!.number, 1)
  assert.equal(info.repositories[0]!.ownPulls![0]!.number, 2)
})

test('GitHub patrol failures are classified once per repository without exposing CLI output', async () => {
  for (const [code, details] of [
    ['github_cli_missing', {code:'ENOENT'}],
    ['github_auth', {stderr:'To get started with GitHub CLI, please run: gh auth login'}],
    ['github_auth', {stderr:'HTTP 401: Bad credentials'}],
    ['github_access', {stderr:"GraphQL: Could not resolve to a Repository with the name 'example/fork'."}],
    ['github_timeout', {code:'ABORT_ERR'}],
    ['github_unavailable', {stderr:'HTTP 403: API rate limit exceeded'}],
    ['github_unavailable', {stderr:'Unexpected error'}],
  ] as const) {
    const info = await inspectRepository(() => {
      throw Object.assign(new Error('Command failed: gh …'), details, {stderr: ('stderr' in details ? details.stderr : '') + ' private-data'})
    })
    assert.equal(info.failures.length, 1)
    assert.equal(info.failures[0]!.source, 'GitHub example/fork')
    assert.equal(info.failures[0]!.code, code)
    assert.doesNotMatch(JSON.stringify(info.failures), /private-data|Command failed/)
  }
})

test('patrol reads a bounded list of owner reviews, assigned issues and checks, and isolates failures',async()=>{
  const db={all:()=>[{chatId:'chat',cwd:'/repo',unowned:1}]}
  const calls: string[][]=[]
  const git=async (bin: string,args: string[])=>{
    calls.push(args)
    if (bin==='git') {
      if(args.includes('rev-parse'))return '/repo'
      if(args.includes('remote'))return 'git@github.com:example/project.git'
      return 'main'
    }
    assert.equal(args[1],'list')
    assert.ok(args.includes('--repo') && args.includes('example/project') && args.includes('--limit'))
    if(args.includes('--assignee'))throw Error('fixture outage')
    return '[{"number":1,"title":"Review","url":"https://github.com/example/project/pull/1","statusCheckRollup":[{"conclusion":"FAILURE"}]}]'
  }
  const info=await readPatrolWorkspaces(partial(db),'bot',Date.now(),new AbortController().signal,git)
  assert.equal(info.repositories[0]!.ownPulls![0]!.failedChecks,1)
  assert.equal(info.repositories[0]!.reviews![0]!.title,'Review')
  assert.equal(info.failures.length,1)
  assert.ok(calls.some(args=>args.includes('review-requested:@me')))
  assert.ok(!JSON.stringify(info).includes('/repo'))
})

test('unclaimed agent work from the last week is visible but other bot or archived chats stay private',async t=>{
  const {Workspace}=await import('../desktop/workspace.mts')
  const {mkdtemp,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {patrolWorkspaces}=await import('../desktop/bot-patrol-workspaces.mts')
  const dir=await mkdtemp(join(tmpdir(),'patrol-scope-'))
  const ws=new Workspace({root:dir,adapters:{}})
  t.after(async()=>{await ws.close();await rm(dir,{recursive:true,force:true})})
  const d=ws.db
  d.run("INSERT INTO accounts(id,provider,identity,info) VALUES('account','codex','fixture','{}')")
  const owner=await ws.handle('createBot',{name:'Reader',accountId:'account'})
  const other=await ws.handle('createBot',{name:'Other',accountId:'account'})
  const own=await ws.handle('botHome',{id:owner}),foreign=await ws.handle('botSideChat',{id:other})
  const now=Date.now()
  for(const [chat,bot,days] of [[own,owner,1],[foreign,other,1],['project','agent:codex',6],['panel','agent:codex',1],['archived','agent:codex',2],['old','agent:codex',8]] as const){
    const at=new Date(now-days*86400000).toISOString()
    if(bot==='agent:codex'){
      d.run("INSERT INTO chats VALUES(?,'direct',?,?)",chat,chat,at)
      d.run("INSERT INTO agent_sessions VALUES(?,'codex')",chat)
    }
    d.run("INSERT INTO messages(id,chatId,author,name,text,createdAt,recipients) VALUES(?,?,'user','owner',?,?,'[]')",chat,chat,'work '+chat,at)
    d.run("INSERT INTO tasks(id,chatId,messageId,botId,accountId,status,tool,createdAt,inherited) VALUES(?,?,?,?, 'account','done','codex',?,0)",chat,chat,chat,bot,at)
    d.run("INSERT INTO threads(chatId,botId,accountId,threadId,cwd) VALUES(?,?,'account',?,?)",chat,bot,chat,dir)
  }
  d.run("INSERT INTO panel_side_chats VALUES('panel','project','agent:codex','account','')")
  d.run("INSERT INTO chat_organization(chatId,archived) VALUES('archived',1)")
  assert.deepEqual(patrolWorkspaces(d,owner,now).map(row=>row.chatId),[own,'project'])
})
