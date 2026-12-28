import assert from 'node:assert/strict'
import { isRecord } from '../../shared/guards.mts'
import type { managerFixture, Turn } from './project-manager.mts'

export function connectGitHub(f:Awaited<ReturnType<typeof managerFixture>>,botId=f.lead) {
  const data=f.ws.botServices.nativeConnectors.seal({tokens:{access_token:'fixture-only'}})
  f.ws.db.run("INSERT INTO bot_native_grants VALUES(?,'github','fixture','owner','connected','[]',?,?)",botId,'revision-'+botId,data)
}

export function githubState(options:{ci?:string;head?:string;number?:number;repository?:string;branch?:string;
    headRepo?:string;unresolved?:number;state?:string;review?:string;mergeable?:string;draft?:boolean}={}) {
  const {head='a'.repeat(40),ci='PENDING',number=79,repository='Example/Demo',branch='feature',state='OPEN',
    headRepo=repository,review=null,mergeable='MERGEABLE',draft=false}=options
  const empty={totalCount:0,nodes:[]}
  return Response.json({data:{repository:{nameWithOwner:repository,pullRequest:{
    number,state,isDraft:draft,headRefOid:head,headRefName:branch,headRepository:{nameWithOwner:headRepo},
    mergeable,reviewDecision:review,
    commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:ci}}}]},comments:empty,reviews:empty,
    reviewThreads:{pageInfo:{hasNextPage:false},
      nodes:Array.from({length:options.unresolved ?? 0},()=>({isResolved:false,comments:empty}))},
  }}}})
}

export async function item(turn:Turn,fields:Record<string,unknown>) {
  const value=await turn.itemTool?.call(fields)
  assert.ok(isRecord(value))
  return value
}
