import type { PluginCategory, PluginManifest, PluginText } from '../../../shared/contracts/plugins.mts'

const text = (zh:string,en:string) => ({zh,en})
type Template = [title: PluginText, body: PluginText]
interface Options {counts?: boolean; service?: boolean; reference?: boolean}

// These are ordinary, exportable v1 manifests. No bundled entry receives an
// implicit grant, a special execution path or a native provider extension ID.
function pack(id:string,category:PluginCategory,name:PluginText,description:PluginText,entries:Template[],options:Options={}): PluginManifest {
  const {counts,service,reference}=options
  const templates=entries.map(([title,body],i)=>({id:'text-'+(i+1),title,text:body}))
  const capabilities:PluginManifest['capabilities']=[]
  if (!reference) capabilities.push({id:'draft.insert',required:true,reason:text('预览并确认后，将选定模板插入当前草稿。','Insert a reviewed template into the current draft after confirmation.')})
  if (counts) capabilities.push({id:'items.readCounts',required:false,reason:text('显示当前会话按状态汇总的事项数量。','Show item counts by status for this chat.')})
  if (service) capabilities.push({id:'service.check',required:false,reason:text('检查你关联的检索工具在本机的配置状态。','Check the local configuration of your chosen search tool.')})
  return {
    manifestVersion:1,apiVersion:1,engines:{boteam:'1.0.0'},id,category,version:'1.0.0',author:'BoTeam',
    name,description,execution:reference?'data':'declarative',capabilities,
    contributes:{
      templates,
      commands:reference ? [] : templates.map((template,i)=>({
        id:'insert-'+(i+1),title:template.title,action:'draft.insert',template:template.id,
      })),
      cards:counts ? [{id:'progress',title:text('会话事项','Chat items'),action:'items.readCounts',command:'insert-1',showCompleted:'show-completed'}] : [],
      serviceRefs:service ? [{id:'docs',title:text('文档检索','Document search')}] : [],
    },
    settings:counts ? [{id:'show-completed',label:text('在卡片中显示已完成和已取消的事项','Include completed and canceled items on the card'),type:'boolean',default:false}] : [],
  }
}

export const builtinPlugins: PluginManifest[] = [
  pack('session-review','productivity',text('会话复盘助手','Session recap'),
    text('查看会话事项进度，梳理结论、分歧与下一步。','See item counts and turn decisions and open questions into a handoff.'),[
      [text('复盘本次会话','Recap this chat'),text('请复盘本次会话，按已达成的结论、仍未解决的问题、下一步行动整理。每项行动写清负责人和完成条件，未确定的内容标为待确认。','Recap this chat under decisions, open questions and next steps. Include an owner and a completion criterion for each action. Flag what remains unconfirmed.')],
      [text('生成交接摘要','Draft a handoff'),text('请给接手的人写一段简短交接。说明当前目标、已经验证的结果、相关文件、剩余风险和最值得先做的一件事。','Write a brief handoff for the next person. Include the goal, verified results, relevant files, remaining risks and the single best next action.')],
    ],{counts:true}),
  pack('review-desk','coding',text('代码审查','Code review'),
    text('按影响排序改动风险，给出复现步骤和缺失测试。','Prioritize regressions, reproduction steps and missing tests.'),[
      [text('审查当前改动','Review current changes'),text('请只读审查当前改动，按严重程度列出会影响实际行为的问题。每项附文件与行号、触发条件、可观察的后果和最小回归测试。若没有发现，说明仍未覆盖的风险。','Review the current changes without editing. Order behavioral issues by severity. Give the file and line, trigger, observed consequence and smallest regression test for each. If none, state what remains untested.')],
      [text('检查兼容性','Check compatibility'),text('请检查这次改动对现有接口、旧数据、升级与回退的影响。按使用方列出可能失效的假设，并给出低成本验证方法。暂不修改代码。','Check compatibility with existing APIs, stored data, upgrades and rollback. Identify assumptions that could break for each consumer and propose inexpensive checks. Do not edit code yet.')],
    ]),
  pack('bilingual','language',text('双语翻译','Bilingual translator'),
    text('中英互译，保留术语、链接和代码格式。','Translate between Chinese and English while preserving code and links.'),[
      [text('译成自然英文','Translate into English'),text('将以下内容译成自然、简洁的英文，保留专有名词、数字、链接、代码块和 Markdown 格式。只输出译文。\n\n','Translate the following into concise, natural English. Preserve names, numbers, links, code blocks and Markdown. Return only the translation.\n\n')],
      [text('译成简体中文','Translate into Chinese'),text('将以下内容译成流畅的简体中文。首次出现的技术术语附上原文，保留链接和代码格式。只输出译文。\n\n','Translate the following into fluent Simplified Chinese. Include the original technical terms on first use. Keep links and code formatting. Output only the translation.\n\n')],
    ]),
  pack('work-plan','planning',text('任务拆解','Task planner'),
    text('检查在办事项，把目标拆成有依赖和验收条件的步骤。','Check open items and break goals into verifiable steps.'),[
      [text('拆解目标','Break down a goal'),text('请把以下目标拆成能单独验收的工作项。列出每项交付物、依赖、完成条件和可能的阻碍，标明可以并行推进的部分。最后建议今天先做什么。\n\n','Break this goal into independently verifiable tasks. List deliverables, dependencies, acceptance criteria and blockers. Show what can run in parallel and recommend a first step for today.\n\n')],
      [text('列出待决策事项','Prepare a decision list'),text('请提炼当前阻碍进度的决定。每个决定列出选项、主要代价、推荐方案和最晚决策时间。没有依据的日期留空。','Identify decisions blocking progress. For each, give options, trade-offs, a recommendation and a deadline if known. Leave unsupported dates blank.')],
    ],{counts:true}),
  pack('meeting-notes','writing',text('会议纪要','Meeting notes'),
    text('从会议记录中提取决定、行动项和待确认的问题。','Extract decisions, owners and follow-ups from notes.'),[
      [text('整理会议记录','Organize meeting notes'),text('根据以下记录整理一份可直接分享的会议纪要。开头写结论，随后列出决定和理由，再用表格列出负责人、行动项与期限。把未达成一致的内容单独列出。\n\n','Turn these notes into shareable meeting minutes. Lead with the outcome, list decisions and their rationale, and make a table of owners, actions and deadlines. Separate unresolved points.\n\n')],
      [text('撰写跟进邮件','Draft a follow-up'),text('请根据本次会议内容起草一封简短的跟进邮件，写明结论、每个人接下来的任务和需要回复的问题。只起草，不发送。','Draft a concise follow-up email with outcomes, next steps by person and questions requiring a reply. Do not send it.')],
    ]),
  pack('doc-search','integration',text('文档检索助手','Documentation search'),
    text('检查已关联的 MCP 服务，准备带出处的检索请求。','Check a linked MCP configuration and draft a sourced query.'),[
      [text('按出处检索','Request sourced answers'),text('请在当前可用的文档中查找以下问题的答案。对关键结论标明文档名、章节和原始链接。无法访问资料时说明缺少什么，不要猜测出处。\n\n','Look for the answer in the documentation available to this chat. Cite the document, section and original link for each key claim. State missing access or evidence instead of guessing.\n\n')],
      [text('比较两份文档','Compare two documents'),text('请比较以下两份文档对同一问题的说明，列出一致点、冲突点、版本与日期。对每项差异标注出处和仍需确认的条件。\n\n','Compare these two documents on the same question. Identify agreement, conflicts, versions and dates. Cite each difference and flag unresolved assumptions.\n\n')],
    ],{service:true}),
  pack('release-notes','coding',text('更新日志','Release notes'),
    text('将提交和改动整理成用户能读懂的版本说明。','Turn changes into user-facing release notes and upgrade guidance.'),[
      [text('撰写更新日志','Write release notes'),text('请根据以下变更为用户撰写更新日志。按新增、改进、修复和需要用户采取的操作分组。省略空分组与内部实现细节，每条写清使用效果。\n\n','Write release notes from these changes. Group by new features, improvements, fixes and actions required. Skip empty sections and internal implementation details. Explain the user impact.\n\n')],
      [text('准备升级指南','Draft upgrade guidance'),text('为这次升级整理检查清单，写清旧版本的适用范围、升级前备份、升级步骤、成功信号和回退办法。明确标注未验证的步骤。','Prepare an upgrade checklist covering applicable versions, backups, steps, signs of success and rollback. Mark any unverified steps.')],
    ]),
  pack('issue-triage','coding',text('问题诊断','Issue triage'),
    text('整理错误现场，用最小复现缩小问题范围。','Narrow down a failure with a minimal reproduction.'),[
      [text('定位原因','Investigate a failure'),text('分析以下故障，先区分实际观察和推测。按可能性排序原因，为每个原因给出一个能证伪的检查，说明预期结果及下一步。先不要修改任何文件。\n\n','Analyze this failure. Separate observations from assumptions. Rank possible causes and propose a falsifying check, expected result and next step for each. Do not edit files yet.\n\n')],
      [text('生成问题报告','Draft a bug report'),text('将以下信息整理为可复现的问题报告，包含标题、环境、最小操作步骤、预期与实际结果、影响和缺失信息。隐去日志中的私人信息。\n\n','Turn this into a reproducible bug report with a title, environment, minimal steps, expected and actual results, impact and missing details. Redact personal data from logs.\n\n')],
    ]),
  pack('editor','writing',text('文字润色','Writing editor'),
    text('精简冗长表达，按受众调整语气和结构。','Polish awkward sentences and adapt the tone to your audience.'),[
      [text('精简段落','Tighten a paragraph'),text('请精简以下文字，保留事实、数字和所有必要限定，删除重复意思。先给出改写后的完整段落，再列出最重要的两处改动。\n\n','Tighten the following passage. Preserve facts, figures and qualifications. Give the revised passage first, then explain the two most important changes.\n\n')],
      [text('改写为团队通知','Write a team update'),text('把以下信息整理成团队通知。第一句交代发生了什么、影响谁，随后写明需要采取的行动、时间和联系对象。避免含糊的承诺。\n\n','Rewrite this as a team announcement. Start with what changed and who is affected. Then give actions, dates and a point of contact. Avoid vague promises.\n\n')],
    ]),
  pack('weekly-brief','productivity',text('工作周报','Weekly brief'),
    text('结合会话进展，梳理成果、阻碍和下周计划。','Summarize outcomes, blockers and next week’s priorities.'),[
      [text('整理工作周报','Draft a weekly brief'),text('根据本次会话中有据可查的进度起草周报。先写本周最重要的结果，分列已交付、仍在推进、需要协助和下周计划。避免杜撰数字或完成时间。','Draft a weekly brief using only progress supported by this chat. Lead with the main outcome, then cover shipped work, ongoing work, requests for help and next week’s plans. Do not invent metrics or dates.')],
      [text('生成站会提纲','Prepare stand-up notes'),text('请将当前进展压缩成一分钟的站会提纲，分别说明上次以来的成果、今天的首要目标、需要别人帮助的阻碍。','Summarize progress as a one-minute stand-up. Cover what changed since the last update, today’s top priority and blockers that need help.')],
    ],{counts:true}),
  pack('test-matrix','planning',text('验收清单','Acceptance checklist'),
    text('覆盖主流程、异常输入和回归风险。','Plan happy paths, error scenarios and regression checks.'),[
      [text('设计验收用例','Design acceptance tests'),text('请把以下需求整理为验收矩阵。每行给出前置条件、操作、预期可见结果和优先级。覆盖正常流程、边界输入、权限、网络中断和重复操作。\n\n','Create an acceptance matrix for these requirements. Include preconditions, steps, observable outcomes and priority. Cover normal use, boundary inputs, permissions, connection loss and retries.\n\n')],
      [text('筛选冒烟测试','Select smoke tests'),text('从目前的验收用例中挑出最能发现严重回归的一组冒烟测试。按执行顺序列出，解释各自覆盖的风险和失败时应停止的后续步骤。','Select smoke tests most likely to catch severe regressions. Order them and identify the risk each covers and which subsequent steps to stop on failure.')],
    ]),
  pack('brief-library','reference',text('需求简报模板','Project brief library'),
    text('可离线复制的项目简报与决策记录，无需指定 Bot。','Copy an offline project brief or decision record without choosing a Bot.'),[
      [text('项目简报','Project brief'),text('项目名称\n\n用户与问题\n\n期望结果与衡量方式\n\n首版范围\n\n暂不处理的需求\n\n里程碑与负责人\n\n验收条件\n\n风险和依赖','Project name\n\nAudience and problem\n\nDesired outcomes and metrics\n\nFirst release scope\n\nOut of scope\n\nMilestones and owners\n\nAcceptance criteria\n\nRisks and dependencies')],
      [text('决策记录','Decision record'),text('需决策的问题\n\n背景与限制\n\n候选方案与代价\n\n最终决定与理由\n\n后续行动、负责人及复查日期','Decision needed\n\nContext and constraints\n\nOptions and trade-offs\n\nDecision and rationale\n\nFollow-up actions, owners and review date')],
    ],{reference:true}),
]
