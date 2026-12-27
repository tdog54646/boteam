import { createHash } from 'node:crypto'
import { z } from 'zod'
import { pullRequest } from '../shared/pull-request-ref.mts'
import { limitedBytes, serviceFetch } from './bot-service-network.mts'
import type { ServiceRequest } from './bot-service-types.mts'

// No comment bodies, titles, identities or workflow logs cross this boundary.
const query=`query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    nameWithOwner
    pullRequest(number:$number) {
      number state isDraft headRefOid headRefName headRepository { nameWithOwner } mergeable reviewDecision
      commits(last:1) { nodes { commit { oid statusCheckRollup { state } } } }
      comments(last:10) { totalCount nodes { id updatedAt author { __typename } } }
      reviews(last:10) { totalCount nodes { id updatedAt author { __typename } } }
      reviewThreads(first:100) {
        pageInfo { hasNextPage }
        nodes { isResolved comments(last:1) { totalCount nodes { id updatedAt author { __typename } } } }
      }
    }
  }
}`
const oid=z.string().regex(/^[a-f0-9]{40}$/)
const latest=z.object({
  totalCount:z.number().int().nonnegative(),nodes:z.array(z.object({id:z.string().max(256),updatedAt:z.string().max(40),
    author:z.object({__typename:z.string().max(40)}).nullish()})).max(10),
})
const comments=(value:z.output<typeof latest>)=>value.nodes.filter(n=>n.author?.__typename!=='Bot').map(n=>[n.id,n.updatedAt])
const rollup=z.enum(['SUCCESS','PENDING','EXPECTED','FAILURE','ERROR'])
const state=z.enum(['OPEN','CLOSED','MERGED'])
const mergeable=z.enum(['MERGEABLE','UNKNOWN','CONFLICTING'])
const review=z.enum(['APPROVED','CHANGES_REQUESTED','REVIEW_REQUIRED']).nullable()
const branch=z.string().min(1).max(255).regex(/^[^\p{C}\s]+$/u)
const repositoryName=z.string().max(201).regex(/^[\w-]+\/[\w.-]+$/u)
const origin={headRefName:branch,headRepository:z.object({nameWithOwner:repositoryName}).nullable()}
const result=z.object({errors:z.array(z.unknown()).max(0).optional(),data:z.object({repository:z.object({
  nameWithOwner:z.string(),pullRequest:z.object({
    number:z.number().int(),state,isDraft:z.boolean(),headRefOid:oid,headRefName:origin.headRefName.optional(),
    headRepository:origin.headRepository.optional(),mergeable,reviewDecision:review,
    commits:z.object({nodes:z.array(z.object({commit:z.object({oid,statusCheckRollup:z.object({state:rollup}).nullable()})})).length(1)}),
    comments:latest,reviews:latest,reviewThreads:z.object({pageInfo:z.object({hasNextPage:z.boolean()}),
      nodes:z.array(z.object({isResolved:z.boolean(),comments:latest})).max(100)}),
  }),
})})})
export const prSnapshot=z.object({head:oid,branch:branch.optional(),headRepo:repositoryName.optional(),state,draft:z.boolean(),mergeable,review,checks:rollup.nullable(),
  unresolved:z.number().int().nonnegative(),truncated:z.boolean(),discussion:z.string().length(64)})
export type PullRequestState=z.output<typeof prSnapshot>

async function github(query:string,variables:Record<string,unknown>,token:string,send:ServiceRequest|undefined,signal:AbortSignal):Promise<unknown> {
  const url='https://api.github.com/graphql'
  const response=await serviceFetch(url,send,15000)(url,{
    method:'POST',signal,headers:{'user-agent':'BoTeam',authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({query,variables}),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('无法读取 GitHub PR，请检查连接、仓库和权限。')
  }
  return JSON.parse((await limitedBytes(response.body)).toString('utf8'))
}

export const workspaceHead=z.object({repository:repositoryName,branch,head:oid})
export type WorkspaceHead=z.output<typeof workspaceHead>

const candidates=z.object({errors:z.array(z.unknown()).max(0).optional(),data:z.object({repository:z.object({
  nameWithOwner:repositoryName,pullRequests:z.object({pageInfo:z.object({hasNextPage:z.boolean()}),
    nodes:z.array(z.object({...origin,number:z.number().int().positive(),state,headRefOid:oid})).max(30)}),
})})})

export async function findWorkerPr(local:WorkspaceHead,token:string,send:ServiceRequest|undefined,signal:AbortSignal) {
  const [owner,repo]=local.repository.split('/')
  const data=await github(`query($owner:String!, $repo:String!, $branch:String!) {
    repository(owner:$owner, name:$repo) {
      nameWithOwner
      pullRequests(first:30,headRefName:$branch,orderBy:{field:UPDATED_AT,direction:DESC}) {
        pageInfo { hasNextPage }
        nodes { number state headRefName headRefOid headRepository { nameWithOwner } }
      }
    }
  }`,{owner,repo,branch:local.branch},token,send,signal)
  const parsed=candidates.safeParse(data)
  if (!parsed.success || parsed.data.data.repository.nameWithOwner.toLowerCase()!==local.repository)
    throw new Error('无法核实 GitHub 仓库和 PR 列表。')
  const {nodes,pageInfo}=parsed.data.data.repository.pullRequests
  const same=nodes.filter(n=>n.headRepository?.nameWithOwner.toLowerCase()===local.repository && n.headRefName===local.branch)
  const open=same.filter(n=>n.state==='OPEN')
  // Never substitute an old, closed PR for a branch's current open PR.
  const hits=open.length ? open : same.filter(n=>n.headRefOid===local.head)
  if (pageInfo.hasNextPage || hits.length!==1 || hits[0]?.headRefOid!==local.head)
    throw new Error('未找到与 Worker 分支和提交一致的唯一 PR，请核实推送状态或明确指定 PR。')
  return local.repository+'#'+hits[0].number
}

export async function readPullRequest(pr:string,token:string,send:ServiceRequest|undefined,signal:AbortSignal) {
  const ref=pullRequest(pr)?.ref
  if (!ref) throw new Error('无效的 GitHub Pull Request。')
  const [owner,repo,n]=ref.split(/[/#]/)
  const number=Number(n)
  if (!Number.isSafeInteger(number)) throw new Error('无效的 GitHub Pull Request 编号。')
  const parsed=result.safeParse(await github(query,{owner,repo,number},token,send,signal))
  if (!parsed.success) throw new Error('GitHub 返回的 PR 信息不完整，请检查检查项和评审权限。')
  const {pullRequest:p,nameWithOwner}=parsed.data.data.repository
  const commit=p.commits.nodes[0]!.commit
  if (nameWithOwner.toLowerCase()+'#'+p.number!==ref || p.headRefOid!==commit.oid)
    throw new Error('GitHub 返回的仓库、编号或提交与请求不符。')
  return prSnapshot.parse({head:p.headRefOid,branch:p.headRefName,headRepo:p.headRepository?.nameWithOwner.toLowerCase(),state:p.state,draft:p.isDraft,mergeable:p.mergeable,
    review:p.reviewDecision,checks:commit.statusCheckRollup?.state ?? null,
    unresolved:p.reviewThreads.nodes.filter(t=>!t.isResolved).length,truncated:p.reviewThreads.pageInfo.hasNextPage,
    discussion:createHash('sha256').update(JSON.stringify([comments(p.comments),comments(p.reviews),
      p.reviewThreads.nodes.flatMap(t=>comments(t.comments))])).digest('hex')})
}
