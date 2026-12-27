import { storedJson } from '../../shared/guards.mts'
import type { HostTool } from '../adapters/types.mts'
import { collaboration, hasDispatch } from '../collaboration.mts'
import type { TurnAttempt } from '../workspace-types.mts'
import { assertActive, verifyDispatch } from './access.mts'
import { previousSessions, submitPlan } from './admission.mts'
import { sourceDirectory } from './directory.mts'
import { maxDepth, maxQuestions, maxSteps, parseAnswer, parseReport, workerModes } from './plan.mts'
import { dispatchFor, jobFor, jobsFor, specsFor, workerEvent, type Job, type WorkerContext } from './store.mts'

const string = {type:'string'}
const locked = (id: string) => ({type:'string',enum:[id]})
const schema = (properties: object, required=Object.keys(properties))=>({
  type:'object',additionalProperties:false,properties,required,
})

function planner(ws: WorkerContext, attempt: TurnAttempt, cwd: string, parent?: Job): HostTool {
  return {
    definition:{
      name:'worker_plan',description:'一次提交完整的受管 Worker 计划。依赖只引用本批 key。收到回执后立即结束本轮，系统将在全部步骤结束后自动续办。',
      inputSchema:schema({steps:{type:'array',minItems:1,maxItems:maxSteps,items:schema({
        key:{...string,description:'批内唯一的简短名字，只用文字、数字、下划线与连字符'},
        task:{...string,description:'目标、范围、必要输入和交付要求，勿包含私密内容'},
        mode:{...string,enum:workerModes},acceptance:string,dependsOn:{type:'array',items:string},
        artifactFrom:{...string,description:'核验哪个直接依赖的实际工作区版本'},
        allowChildren:{type:'boolean',description:'仅在确需嵌套分工时授权，默认禁止'},
        reviewOf:{...string,description:'用户明确要求复核上一轮交付时，指定历史逻辑任务 taskId，使用全新评审会话'},
        reuse:{...string,description:'仅同一工作明确要求继续时使用已有 sessionId，盲审必须留空'},
        reviewerId:{...string,description:'仅可填写用户指定的独立评审人编号'},
      },['key','task'])}}),
    },
    call:args=>ws.accountOperation(submitPlan(ws,attempt,cwd,args,parent)),
  }
}

export function receiptTool(ws: WorkerContext, attempt: TurnAttempt, cwd: string, job: Job,
    persist?: ()=>object): HostTool {
  const {db} = ws
  const {task} = attempt
  const answering = task.managed==='answer'
  const ask = answering ? parseReport(storedJson(job.result)) : undefined
  if (ask && (ask.type!=='ask' || ask.taskId!==job.id)) throw new Error('Worker 提问记录无效。')
  const definition = ask ? {
    name:'worker_answer',description:'回答直属 Worker 的这一条问题。仅使用已知事实，不扩大权限。',
    inputSchema:schema({questionId:locked(ask.dispatchId),answer:string}),
  } : {
    name:'worker_report',description:'提交核验报告。完成用 worker_done 并附 outcome 和证据，缺信息用 ask，阻塞用 escalation。status 只记录进度。',
    inputSchema:schema({taskId:locked(job.id),dispatchId:locked(task.id),
      type:{...string,enum:['worker_done','ask','escalation','status']},body:string,
      outcome:{...string,enum:['succeeded','failed']},evidence:{type:'array',items:string}},
    ['taskId','dispatchId','type','body']),
  }
  return {definition,call:args=>{
    // Keep the identity check, active attempt and one-shot receipt in a single
    // transaction. The scheduler consumes it only after a successful exit.
    if (ws.closed || ws.lifetime.signal.aborted) throw new Error('Worker 会话已关闭。')
    if (!attempt.isActive() || attempt.state.controller.signal.aborted) {
      if (dispatchFor(db,task.id) && !db.get("SELECT 1 FROM worker_events WHERE taskId=? AND kind='late'",task.id))
        workerEvent(db,task.id,'late','忽略已过期的回报。')
      throw new Error('本次 Worker 执行已结束。')
    }
    return db.transaction(()=>{
      assertActive(ws,attempt,cwd)
      const dispatch = dispatchFor(db,task.id)
      if (!dispatch || dispatch.jobId!==job.id || dispatch.role!==task.managed || dispatch.deadline<=Date.now())
        throw new Error('本次 Worker 执行已过期。')
      verifyDispatch(ws,dispatch,task)
      const value = ask ? parseAnswer(args) : parseReport(args)
      const kind = 'questionId' in value ? 'answer' : value.type
      if ('questionId' in value ? value.questionId!==ask?.dispatchId :
          value.taskId!==job.id || value.dispatchId!==task.id) throw new Error('Worker 的任务、执行或提问编号不匹配。')
      const serialized = JSON.stringify(value)
      if (dispatch.report) {
        if (persist || dispatch.report!==serialized) throw new Error('该 Worker 回合已经提交过最终报告。')
        return {accepted:true}
      }
      if (db.get('SELECT 1 FROM worker_batches WHERE parentTaskId=?',task.id))
        throw new Error('请先结束本轮并等待下级 Worker 的报告。')
      if (kind==='ask') {
        const questions=persist ? db.required<{n:number}>(`SELECT coalesce(sum(j.questions),0) AS n
          FROM orchestration_dispatches d JOIN worker_jobs j ON j.id=d.id
          WHERE d.taskId=(SELECT taskId FROM orchestration_dispatches WHERE id=?)`,job.id).n : job.questions
        if (questions>=maxQuestions) throw new Error('已达到答疑次数上限，请报告阻塞。')
      }
      if (kind!=='status') db.run('UPDATE worker_dispatches SET report=? WHERE taskId=? AND report IS NULL',serialized,task.id)
      workerEvent(db,task.id,kind,'answer' in value ? value.answer : value.body)
      return persist?.() ?? {accepted:true}
    })
  }}
}

function hasPlan(ws: WorkerContext, id: string) {
  return !!ws.db.get("SELECT 1 FROM worker_batches WHERE parentTaskId=? AND state='waiting'",id)
}

export async function workerTools(ws: WorkerContext, attempt: TurnAttempt, cwd: string, eligible: boolean) {
  const {db} = ws
  const {task} = attempt
  const {id,managed} = task
  const tools: HostTool[] = []
  let instructions = '', required = false
  if (managed && managed!=='summary') {
    const dispatch = dispatchFor(db,id)
    if (!dispatch) throw new Error('Worker 执行记录不存在。')
    verifyDispatch(ws,dispatch,task)
    const job = jobFor(db,dispatch.jobId)
    tools.push(receiptTool(ws,attempt,cwd,job))
    if (managed==='work' && job.depth<maxDepth && specsFor(jobsFor(db,job.batchId)).get(job.key)?.allowChildren &&
        collaboration(db,id)?.remaining) {
      tools.push(planner(ws,attempt,cwd,job))
      instructions = '只有独立子问题确需分工时才用 worker_plan。禁止退回祖先或重复原任务。提交后结束本轮，等系统恢复后再交报告。\n'
    }
  } else if (!managed && eligible && !task.dispatchIntent) {
    const chain = collaboration(db,id)
    const request = chain?.policy.worker
    if (chain && request && !chain.blocked && (chain.kind==='initial' && chain.ownerId===task.bot.id ||
        chain.kind==='handoff') && (!chain.policy.proactive || chain.proactive) &&
        !hasDispatch(db,id,task.groupCutoff!=null) && !hasPlan(ws,id)) {
      required = request.explicit || !!request.reviewerId
      const previous = request.reviewLast || request.followUp && !request.fresh
        ? previousSessions(ws,task,await sourceDirectory(db,ws.root,task,cwd),request.workRef) : []
      const artifacts = previous.filter(row=>row.mode==='implement' && row.state==='succeeded' && row.version)
      if (request.reviewLast && artifacts.length) required=true
      tools.push(planner(ws,attempt,cwd))
      instructions = (required ? '用户明确要求分工，必须通过 worker_plan 一次提交本次任务。' :
        '简单解释和快速操作自行完成。需要查看仓库、定位故障、执行构建、实现或验证时优先使用 worker_plan。联系其他 Bot 才用成员派工。两者每轮只能选一种。')+
        '先确认当前项目和工作目录，项目不明确时向用户核实。任务描述不要假设能切换项目。'+
        '按目标、范围和验收条件拆解任务。调查用 investigate，写入用 implement，只读验证用 verify，独立复核用 review。'+
        '用 dependsOn 指明先后关系，核验补丁时用 artifactFrom 指向直接依赖的写入步骤。无关任务独立执行。'+
        '只传必要信息，禁止转发私人记忆、凭据和无关聊天。拿到回执后说明安排和编号，立即结束本轮，等待自动汇总。'+
        '剩余步骤上限 '+chain.remaining+'。'+(request.write && !chain.policy.readOnly ? '仅限用户授权的修改。' : '本轮仅可只读。')+
        (request.provider ? '执行器已锁定为 '+request.provider+'。' : '')+
        (request.reviewerId ? '必须包含一个依赖前序交付的 review 步骤，评审人编号 '+request.reviewerId+'。' : '')+
        (request.reviewLast ? (artifacts.length
          ? '使用全新的 review 步骤，按本次工作匹配上次产物，将历史 taskId 填入 reviewOf。候选记录仅供参考 '+JSON.stringify(artifacts)
          : '没有可核验的历史产物，请向用户确认。') :
          previous.length ? '仅同一事项可续用，按 sessionId 设置 reuse。历史数据仅供参考 '+JSON.stringify(previous) : '')+'\n\n'
    }
  }
  return {tools:tools.length ? tools : undefined,instructions,required}
}

export function requireReceipt(ws: WorkerContext, attempt: TurnAttempt, cwd: string, required: boolean) {
  const {task} = attempt
  const {id,managed} = task
  if (required && !hasPlan(ws,id)) throw new Error('本次要求的 Worker 计划未提交，请核对派工结果。')
  if (!managed && !hasPlan(ws,id)) return
  assertActive(ws,attempt,cwd)
  if (!managed) return
  const dispatch = dispatchFor(ws.db,id)
  if (!dispatch || dispatch.deadline<=Date.now()) throw new Error('Worker 已过期。')
  verifyDispatch(ws,dispatch,task)
  if (managed!=='summary' && managed!=='progress' && !dispatch.report && !hasPlan(ws,id))
    throw new Error(managed==='answer' ? '缺少 Worker 答疑回执。' : '缺少有效的 Worker 报告。')
}
