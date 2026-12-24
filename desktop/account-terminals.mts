import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { isRecord, storedJson } from '../shared/guards.mts'
import type { ManagedProvider } from '../shared/provider-accounts.mts'
import type { Accounts } from './accounts.mts'
import { currentPayer, type AccountSubscriptions } from './account-subscriptions.mts'
import { switchAfterLimit } from './account-switch.mts'
import { readProviderAccounts } from './provider-accounts.mts'
import { claudeProjectDirectories } from './adapters/claude-subagents.mts'
import { openClaudeTerminalTranscript } from './adapters/claude-terminal-transcript.mts'
import type { ComposerSettings } from './composer.mts'
import type { PanelProgram, TerminalContinuation } from './panel-terminals.mts'
import type { StoredAccount } from './rows.mts'
import type { WorkspaceResources } from './workspace-resources.mts'

export type TerminalHost = Pick<WorkspaceResources,'db'|'notify'|'closed'> & {
  accounts: Pick<Accounts,'terminals'|'updating'|'serialize'>
  composer: Pick<ComposerSettings,'readQuota'>
  subscriptions: Pick<AccountSubscriptions,'entries'>
}

type ClaudeBinding = {source:string; session:string; cwd:string}
async function claudeSession(binding:ClaudeBinding) {
  const handle = await openClaudeTerminalTranscript(binding)
  if (!handle) return
  try {
    const {size} = await handle.stat()
    const bytes = Buffer.alloc(Math.min(size,512*1024))
    const read = await handle.read(bytes,0,bytes.length,size-bytes.length)
    if (read.bytesRead!==bytes.length) return
    const lines = bytes.toString('utf8').split('\n')
    if (size>bytes.length) lines.shift()
    const [directory] = await claudeProjectDirectories(binding.source,binding.cwd)
    if (!directory) return
    for (const line of lines.reverse()) {
      if (!line.trim()) continue
      const row = storedJson(line)
      if (!isRecord(row)) return
      if (row.isSidechain || (row.type!=='user' && row.type!=='assistant')) continue
      if (row.sessionId!==binding.session || row.cwd!==binding.cwd || !isRecord(row.message)) return
      const idle = row.type==='assistant' && (row.isApiErrorMessage===true ||
        row.message.stop_reason==='end_turn' || row.message.stop_reason==='stop_sequence')
      return {path:join(directory,binding.session+'.jsonl'),idle,
        rateLimited:row.isApiErrorMessage===true && row.error==='rate_limit'}
    }
    return undefined
  } finally { await handle.close() }
}

export async function resumeClaudeTerminal(continuation:TerminalContinuation, cwd:string, accountId:string|null) {
  if (continuation.provider!=='claude' || continuation.cwd!==cwd || continuation.accountId!==accountId)
    throw new Error('终端账户或目录已更改，请重新启动终端。')
  const session = await claudeSession(continuation)
  if (!session) throw new Error('原 Claude 终端记录不可用，请从原账户恢复。')
  return ['--resume',session.path,'--fork-session',...(continuation.automatic ? ['Continue where you left off.'] : [])]
}

type ProgramHooks = Pick<PanelProgram,'onReady'|'onInput'|'onOutput'|'onExit'>
type TerminalReference = { provider:ManagedProvider; account?:StoredAccount|null; chatId:string; cwd:string; source:string; claudeId?:string; handoff?:()=>PanelProgram['handoff'] }

// The PTY stream is untrusted. A matching line may trigger a read-only probe,
// never an account change on its own. CLI prompts and escape sequences stay local.
export function watchAccountTerminal(host:TerminalHost, reference:TerminalReference):ProgramHooks {
  const {provider,account,chatId,cwd,source,claudeId} = reference
  const accountId = account?.id ?? null
  const terminals = host.accounts.terminals
  const hold: import('../shared/provider-accounts.mts').ActiveTerminal & {restart?:(id:string|null,force:boolean)=>Promise<void>} = {provider,accountId,chatId}
  terminals.add(hold)
  let input = 0
  let tail = ''
  let lastProbe = 0
  let probe:NodeJS.Timeout|undefined
  let check: (()=>Promise<void>)|undefined
  const current = () => !host.closed && terminals.has(hold)
  const snapshot = async () => claudeId ? claudeSession({source,cwd,session:claudeId}).catch(()=>undefined) : undefined
  return {
    onReady(restart,notice) {
      if (!current()) return
      const move = async (id:string|null,force:boolean,automatic=false) => {
        const version = input
        const session = await snapshot()
        if (!current() || version!==input || (readProviderAccounts(host.db).selected[provider] ?? null)!==id) return
        const handoff = (automatic || provider==='antigravity') && id && reference.handoff?.()
        if (handoff && id) {
          const valid = () => {
            if (!current() || version!==input || host.accounts.updating.has(id)) return false
            const policy=readProviderAccounts(host.db)
            return policy.selected[provider]===id && (!automatic || policy.automatic && !policy.paused[provider]?.includes(id))
          }
          const result=await host.accounts.serialize(async()=>{
            if (!valid()) return
            const target=host.db.account(id)
            if (target.provider!==provider || target.status!=='ready' || target.loginState==='signed-out') return
            return handoff(target,valid,automatic)
          }).catch(()=>undefined)
          if (!current() || version!==input || !valid()) return
          if (result) {
            restart({provider,accountId:id,cwd,...result,automatic})
            return
          }
        }
        if (session && claudeId && (force || session.idle && (!automatic || session.rateLimited))) {
          restart({provider,accountId:id,cwd,source,session:claudeId,automatic})
        } else if (force) restart()
        else notice('账户已切换。此终端保留原登录，重新启动后使用新账户。')
      }
      hold.restart = (id,force)=>move(id,force)
      check = async () => {
        if (!current() || Date.now()-lastProbe<30_000) return
        const settings = readProviderAccounts(host.db)
        if (!settings.automatic || (settings.selected[provider] ?? null)!==accountId) return
        const native = !account && host.db.get<{id:string}>('SELECT id FROM accounts WHERE provider=? AND identity=?',provider,'native:'+provider)
        const bound = account || (native && host.db.account(native.id))
        if (!bound || bound.status!=='ready' || host.accounts.updating.has(bound.id)) return
        // Raw terminal output does not prove the system CLI uses a subscription.
        // Require a current native subscription proof before rotating away from it.
        if (!account && (host.subscriptions.entries.get(bound.id)?.value?.expiresAt || 0)<=Date.now()) return
        const version = input
        lastProbe = Date.now()
        const reading = await host.composer.readQuota(bound,bound.model || '',true)
        if (!current() || version!==input) return
        const spent = reading?.windows.filter(w=>w.remainingPercent===0 && (!w.resetsAt || w.resetsAt>Date.now()))
        if (!spent?.length) return
        const reset = spent.every(w=>w.resetsAt) ? Math.max(...spent.map(w=>w.resetsAt!)) : null
        const next = switchAfterLimit(host.db,{account:bound,model:bound.model || '',unavailable:host.accounts.updating,
          subscription:id=>currentPayer(host.subscriptions,id)},reset,settings.revision)
        host.notify()
        if (!next) { notice('订阅用量已达上限，暂无其他可用账户。'); return }
        await move(next.id,false,true)
      }
      host.notify()
    },
    onInput() {
      input++
      tail=''
      clearTimeout(probe)
    },
    onOutput(data) {
      if (!check || !current() || Date.now()-lastProbe<30_000) return
      tail = stripVTControlCharacters(tail+data.slice(-4096)).slice(-1024)
      if (!/(?:you['’]ve hit your (?:[\w-]+ ){0,4}(?:usage )?limit|usage limit (?:reached|exceeded)|individual quota reached|you have exhausted your (?:quota|capacity) on this model)/i.test(tail)) return
      tail=''
      clearTimeout(probe)
      probe = setTimeout(()=>void check?.().catch(()=>{}),400).unref()
    },
    onExit() {
      clearTimeout(probe)
      check=undefined
      tail=''
      if (terminals.delete(hold) && !host.closed) host.notify()
    },
  }
}
