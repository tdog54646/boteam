import { z } from 'zod'
import { inspectionHints } from '../collaboration.mts'
import { authority, body, ref, request, tool, update, type Manager } from './context.mts'
import { botAddress } from './directory.mts'

// The model interprets the user's request. Only the verified original
// coordinator may narrow the root, before any contact or dispatch.
// Never use a model-selected provider as a substitute for user approval.
export function constraintTool(ctx:Manager) {
  const members=z.array(ref).min(1).max(32).optional()
  return tool(ctx,'orchestration_constrain',
    '派工或联系前，把用户语义中尚未登记的限制落实到本次协作及后续轮次。仅可收紧。保持仓库原样用 workersReadOnly（只防止 Worker 修改文件，仍可记事项）。readOnly 只用于明确连本地事项也禁止写入的请求，会禁止建项和改项。serial 限制并发，session 指定只续办、独立新开或禁用 Worker。exclude 禁止联系，reviewers 仅可咨询，均用 bot_list 的 ID。',
    z.strictObject({readOnly:z.literal(true).optional(),workersReadOnly:z.literal(true).optional(),serial:z.literal(true).optional(),
      session:z.enum(['reuse','fresh','none']).optional(),exclude:members,reviewers:members,reason:body(600),...request}),
    args=>update(ctx,'constrain',args,()=>{
      const chain=authority(ctx)
      if (ctx.role!=='coordinator' || ctx.attempt.task.managed || chain.kind!=='initial' ||
          chain.ownerId!==ctx.actorId || chain.policy.initiator!==ctx.actorId || chain.used ||
          ctx.ws.db.get('SELECT 1 FROM orchestration_messages WHERE rootId=?',ctx.rootId))
        throw new Error('请在原负责人首次联系或派发前确认限制。')
      if (!args.readOnly && !args.workersReadOnly && !args.serial && !args.session && !args.exclude && !args.reviewers)
        throw new Error('请指定本次要收紧的限制。')
      const prior=chain.policy.worker
      if (args.session && args.session!=='none' && (!prior || prior.disabled ||
          args.session==='fresh' && prior.reuseOnly || args.session==='reuse' && prior.fresh))
        throw new Error('不得放宽或替换原会话限制。')
      const resolve=(ids?:string[])=>ids?.map(id=>{
        const bot=botAddress(ctx,id)
        if (bot.id!==id) throw new Error('请使用 bot_list 返回的成员 ID。')
        return id
      }) ?? []
      const excluded=[...new Set([...chain.policy.excluded,...resolve(args.exclude)])]
      const reviewers=[...new Set([...(chain.policy.reviewers ?? []),...resolve(args.reviewers)])]
      const readOnly=chain.policy.readOnly || !!args.readOnly
      const worker=!prior || args.session==='none' ? null : {...prior,
        ...(args.workersReadOnly && {readOnly:true}),...(args.session==='reuse' && {reuseOnly:true}),...(args.session==='fresh' && {fresh:true}),
        ...(args.serial && {concurrency:1})}
      const patch={readOnly,worker,excluded,reviewers,...(prior && !worker && {manager:inspectionHints(prior)})}
      if (!ctx.ws.db.run(`UPDATE collaboration_roots SET policy=json_patch(policy,?)
        WHERE id=? AND ownerId=? AND stopped=0 AND used=0`,JSON.stringify(patch),ctx.rootId,ctx.actorId).changes)
        throw new Error('本轮授权已变化，请重新核实。')
      if (ctx.continuity && args.session==='reuse' && !ctx.continuity.separate) ctx.continuity.locked=true
      return {readOnly,workersReadOnly:readOnly || !!worker?.readOnly,
        itemWrites:readOnly?'forbidden':'unchanged',concurrency:worker?.concurrency,excluded,reviewers,
        session:!worker?'none':worker.reuseOnly?'reuse':worker.fresh?'fresh':'auto'}
    }))
}
