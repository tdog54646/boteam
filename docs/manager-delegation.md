# 项目经理的委派、跟进与验收

支持本机 MCP 的 Bot 默认开启[私聊主动委派](guide.zh-CN.md#主动委派和群内自动接力)，群聊默认开启主动委派和群内自动接力。三个开关互相独立。模型决定要不要协作、交给谁、怎样拆分、何时追问和是否验收。主进程根据当前身份、项目、授权、交付记录和预算执行决定。

「Bot 设置 → 协作」可分别设置代码工作和向主人提问的方式。默认优先使用 Worker，需主人决定的事项用 `needs_you`。可以改为 Bot 亲自处理仓库，或直接在聊天里提问。这些偏好通过[负责人提示](../desktop/manager/instructions.mts)和[事项提示](../desktop/bot-item-tool.mts)提供给对应的 Bot。用户本轮的明确要求和职责约定优先。切换偏好不会授予写入权限、取消已派工作或代替正式审批。

## 从请求到交付

例如，主人在群里要求「请找负责发版的同事验收归档。甲 PR 要合并，乙 PR 可合并就行。你最后核对后回复我」。

1. 首轮负责人用 `bot_list` 核对公开专长、项目、可用服务和在途工作，自主决定由谁接管。正式移交时给 `orchestration_send` 传 `to=bot:ID`、`type=handoff` 和可共享的目标。有原事项时传 `itemId`，多份在办工作不能猜选。每次移交都在同一事务中登记双方的事项、共同目标和回执义务。兼容字段 `requireReport` 省略或传 `false` 都不会取消回执。给接手人的公开条件可以直接放在 `orchestration_send` 的 `commitments` 中，格式与下文相同。主机随移交登记到接手事项，自动要求回执。请求里的 PR 地址只有在明确交给接管方核验时才标为 `delegated`。原事项已有的交付链接和核验要求仍然有效。也可用 `question` 只问意见。只选 `canTrackHandoff=true` 的成员接管。私聊中接管人的主动委派须开启，群聊依群设置。只读接管人不能代签。投递时主机会再次核实权限。
2. 原负责人保留自己的验收义务。若只需核实交付回执，原事项的要求用 `source=manager`。原已承担的 PR 和工作条件不会因移交消失。自动建立的原事项将移交说明保存在详情中。若同一轮新建的原事项只负责验收回执，在说明中复述本次请求已明确交给接手人的 PR 不会重复登记等待。没有歧义的短编号可与结构化条件核对。两个仓库同号、旧事项中的要求、已有链接和 Worker 报告仍须分别处理。已明确交给接手人的 PR 由接手人跟踪，发起人无需另接一个 GitHub 账号。接手人通过身份核验后，在自己的 `goal.itemId` 下核对或补充归档证据和两个 PR 的不同停止点。两人看到相同的 `goalId`。接管人的账号、聊天、私有记录和工作区权限各自独立。
3. 接手人派 Worker 核对归档，取得失败回报时查清原因，条件改变后按原任务重试。读报告并登记验收后，分别跟进两个 PR。检查通过时，甲仍在等待，乙须通过冲突和评审检查。需要主人续权时在原事项里处理。
4. 接手人核实本人的事项并结案，使用 `orchestration_handoff_report` 传该事项的 `itemId`、最新 `version` 和可共享的 `conclusion`。主机只向直接交接人提供这段明确提交的结论，不把私有笔记、执行者原文或草稿用作回执。
5. 原负责人在汇总回合用 `orchestration_run_check` 读取 `handoffs`，结合自己原有的条件验收。用 `orchestration_handoff_review` 提交自己的 `itemId`、`version`、`reason`。复查整体目标通过后再答复。发生二次移交时，中间人先签收下一层，再提交自己的结论。

简单问题可直接回复。只需要意见时用 `question`，需要对方承担交付责任时用 `handoff`。交付判断以可核实的记录为准。模型负责理解业务语义，不能仅凭回复中的「已完成」或 Worker 的成功标志代替验收。

## 委派和续办

1. 用 `bot_list`、`bot_chats` 和 `agent_list` 分别查成员、会话及本机执行器。专长来自 SOUL.md 的公开简介，已关联服务只提供类型。使用 `orchestration_send` 的 `question` 咨询，`handoff` 移交整件工作，私聊 `status` 只在发送方的未结事项中记进度。多项时传 `itemId`，没有可用事项或对方还在等正式回复时会被拒绝。群内 `status` 保留被动记录。两者均不唤醒收件人。正式答复用 `orchestration_reply`。`answeredQuestions` 是本次请求中已答复的咨询数量。用 `orchestration_inbox` 对照原问题和答复，只有缺少必要信息时才用 `followUpTo` 追问一次。`bot_chats` 只列可投递地址。
2. 用 `repo_list`、`worktree_ps`、`bot_work_list` 查项目和当前工作。`currentWork` 提示可续办地址，`activeItems` 和 `activeWorkers` 提示需处理、执行中或等待的工作，省略私有标题和回报。`bot_work_list` 可按 `active=true` 查询。`pendingPullRequests` 表示尚待核验，`openPullRequests` 只表示上次观察时开放。按「可合并」标准结案的未合并 PR 仍可见，不能据此续办已结案事项。先按可见范围和项目身份过滤，再分页。需要区分仓库时，在 `orchestration_task_create` 或 `orchestration_worker_start` 传 `workRef`，例如 `issue:org/api#79`、`pr:org/app#79`。GitHub 链接、`Issue #79`、`PR #79`、`事项 #79` 可定位已有工作。裸 `org/app#79` 不预判类型。同一事项关联两个仓库的同号 PR 时，明确带仓库的 PR 标识优先，不能把另一个仓库的 Worker 当作续办对象。
3. 需要追踪时用 `bot_item` 核实或建立事项和 `doneMeans`，给 `orchestration_run_create` 或 `orchestration_worker_start` 传 `itemId`。事后用 `link` 补录 `dispatch:ID` 也会关联同一 Run 的其他任务。一条事项可涵盖多个 Run。同一交付链不能跨事项。主人从事项详情继续时，只能管理当前事项。要求只读核实时，可续办原只读 Worker 或安排独立核验。系统在内部记录 Run 的范围，答复回到评论，不自动改动事项状态和链接。跨请求查看历史不恢复写权限，原负责人用 `orchestration_run_use` 重绑同一项目的空闲计划后重新选择下一步。
4. `orchestration_task_create` 先登记依赖。用 `orchestration_worker_start` 启动就绪任务，或用 `orchestration_run_start` 指明需要自动推进的只读步骤。写入另行审批。用 `orchestration_run_pause` 暂缓后续步骤，不中断在途工作。普通续办向 `dispatch:ID` 发送 `body`，关联新任务并沿用原标准。向已退回的派发补证会重试原任务。也可用原 `taskId`、`retryOf` 和 `changed` 重试。另开同一工作要说明 `freshReason`。
5. 对应回报、已登记事件、遗漏的就绪或待验收工作可唤醒负责人。同一组任务、状态和派发只提醒一次，每个根请求至多三次。用原 `requestId` 查询或重放回执不重复扣额。联系、群接力、Worker 启动及续办共用八个名额。接管最多两次，群接力最多三跳，每条至多三人，嵌套 Worker 最深四层。沿用已访问成员、祖先、依赖顺序、相同要求和结果去重。程序不能可靠识别全部同义改写，额度仍然有效。

**回报和恢复。** 原负责人在返回回合可核对并签收自己的交付，不能借此派发、调用接管人的连接或修改对方事项。接手人结案后漏报会触发有上限的提醒。主人还可以在该事项下要求补交，专用回合只读核对后提交结论。在同一聊天中续办原交付也可补回执。原汇总已经返回时，主机核实新回执、原授权、预算和主人是否编辑过事项。满足条件才再次唤醒原负责人。过期、撤权或超出预算时保留待确认事项。重新打开接手事项、证据变化或原账号绑定失效后，旧签收不能证明最新交付。历史签收记录保留。已结案但缺少回执或需要复核的事项会单列在默认展开的「交付待跟进」中。该分组不改变原状态，也不触发派工。

主人在原事项下留言，可让原负责人用 `orchestration_run_show` 查看自己尚未派发的计划。原请求已经空闲、原项目和账号仍匹配时，明确调用 `orchestration_run_use` 才会接续。聊天中直接提及计划编号不会恢复移交前的调度权。主人取消或手动关闭原事项会撤回下游排队任务、中断正在执行的 Worker，停止原来的 PR 等待。重新打开不能恢复已撤回的任务。

**首发和群内接力。** 默认有开头点名时，开头收件人和手选对象先收到，正文点名留给模型判断。多位首发各自负责自己的部分。若开启「正文中的 @ 也立即邀请」，首发合并所有有效点名和手选对象。引用和代码块里的名字不会唤醒成员。公开提及时仍按群设置检查身份、实际投递、已访问成员和禁联名单。进度回合、拦截提示和接管方的暂存结论不能代替最终答复。明确要求使用原 Worker 时，主机只允许续办。互相冲突的新开和复用要求不会产生额外权限。

### 模型如何限定本轮工作

- [`orchestration_constrain`](../desktop/manager/constraints.mts) 允许原负责人在首次联系或派工前，把用户的明确限制记录在根请求中。保留仓库现状用 `workersReadOnly=true`，仍可写入跟进事项。编排记录也禁止修改时用 `readOnly=true`。另可限制串行、只续办、只用新会话、禁用 Worker、排除成员或只允许指定成员复核。只能收紧已有权限，不能批准写入或越过账号边界。禁用 Worker 后仍会保留用户指定的事项、PR 和 Issue，用于核对交付。
- [`orchestration_request_scope`](../desktop/manager/scope.mts) 用于自然追问。主机按本聊天、项目、负责人和账号绑定提供 `priorDelivery`，包括旧事项、待补回执和未完成的独立计划。模型读到同一目标时用 `relation=continue` 并给出原 `itemId` 或 `runId`。这只选定核对范围，调度历史计划仍需 `run_use`。明确独立的话题可在开始前选 `relation=separate` 并记录原因。用户已指定的目标不能被排除。
- 尚未明确选择时，未决交付仍影响本轮完成判定。多份候选需确认，返回 `needsSelection` 时不能宣告完成。新建事项本身不会消除旧责任。Worker 汇总依照首轮已核实的选择继续检查。主机保存编号和绑定，不把历史私聊转给其他成员。原负责人未签收时，后续单独追问接管人也只能得到进度。
- 明确提及 PR 或 Issue 时，先匹配本人原请求、本人关联的工作和明确共享的移交条件，再限制摘要长度。接手人私下添加的地址不会用来匹配原负责人的请求。用户按编号或在事项下选定一条没有派发记录的手工事项后，同一项目还可在后续追问中核对它。单纯翻看旧事项不会把它迁到另一个项目。
- 程序仍会识别收件人、明确禁令、明确的会话与执行器限制、工作地址及引用边界。旧版入口保留原有识别规则。模型自行决定是否需要协作、找谁和如何拆分任务。

## 登记条件和依赖

受管事项写有 `doneMeans` 时，需先把业务要求登记为可复核的条件。缺少条件时返回 `missing_contract`，Bot 不能直接结案、清空原标准或用移交跳过登记。

用 `bot_item` 的 `create` 或 `update` 追加 `commitments`，每个事项最多 16 项。已登记的要求不能覆盖。涉及不同责任人时，原事项登记自己的签收条件，实际核验在接管事项中完成。以下是接管人可登记的条件。

```json
[
  {"criterion":"列明批次和归档总数","source":"report","reviewer":"manager"},
  {"criterion":"甲已合并","source":"github","pr":"example/demo#79","stopAt":"merge","reviewer":"manager"},
  {"criterion":"乙可合并","source":"github","pr":"example/demo#80","stopAt":"delivery","reviewer":"manager"}
]
```

- `source=manager` 由本地负责人判断内容。要求 Worker 举证时，任务的 `acceptance` 或 `requirements` 与 `criterion` 逐字对应，`evidenceSource` 与来源一致。设 `reviewer=user` 时须主人验收。单独的一次审批只针对它批准的操作。
- `orchestration_task_create` 用 `deps` 声明同计划的前置任务。`waitFor` 还支持 `{"kind":"accepted","taskId":"前置任务编号"}`、`{"kind":"version","taskId":"前置任务编号","version":"已验收版本"}` 和 `{"kind":"pr","pr":"example/demo#79","event":"merged"}`。PR 事件也可以用 `ci_passed`，可选 `head` 锁定完整提交。先关联同一事项并登记相应观察。需要人工选择时使用 `orchestration_gate_create` 的 `requiresUser=true`。各条件必须同时满足，启动前复查版本和授权。远端变化导致启动被拒后，清单和事项都会显示相应阻塞。出现 `recheck_pr` 时，可用 `orchestration_run_check` 的 `discover=true` 重查同一份观察。新提交不能替代指定的旧版本。
- 需要补链时检查 `run_check` 的 `unassigned` 和 `candidates`。主动传 `discover=true` 可在授权内按本地版本反查 GitHub。请求和回报中的链接、工作引用和工作区线索只能提供候选。多个链接分别保留，Markdown 只读链接目标，跳过引用和代码。若出现 `eligibleItemIds`，从中明确指定一个 `itemId`。给 `orchestration_pr_decide` 传候选的 `pr`、关联编号、`purpose` 和 `reason`。尚未确认用途的链接可明确选为参考。已确认的交付或合并条件不能降级。记录取舍后，交付对象仍须核验并等待。
- Worker 在 `worker_done.pullRequests` 列出完整 PR 地址。`worker_read.declaredPullRequests` 可读取声明。主机保留已核实的嵌套派发提供的地址，标为 `nested`，不沿用其提交或权限。短编号 `PR #79`、类型未明的 `owner/repo#79` 和只有 PR 字样的回报都可能产生待确认项。用 `resolvedPr` 补全身份，只有类型未明的地址可确认为 `issue`。纯参考选择 `reference` 并说明理由。真实交付须先关联事项。候选不会自行发起网络请求。

## 单次与并行 PR 等待

已有 PR 可直接用 `automations_watch_pr({pr: "org/api#79", purpose: "delivery"})` 登记，复用唯一有该交付条件的在办事项，找不到时创建跟进事项。自动匹配会排除仅供参考的 PR。多个事项匹配时须指定 `itemId`。不必为等待虚构 Worker。同一事项可登记多个 PR，每条有独立的 `watchId`。等待说明只列仍在跟进的 PR，超过 200 个字符时改为显示数量，完整地址保留在事项链接和等待列表。用 `automations_watch_list` 查看，`automations_watch_cancel` 取消指定等待。获得回执后结束本回合。

- Worker 提交正式成功回报时，主机在本地记录能核实的 GitHub 仓库、分支和提交。该记录和回报一起提交，不保存远端地址里的凭据。查询时必须与回报时一致。旧记录缺少这份证据时，需重新核验才能绑定 Worker。先用 `bot_work_pr({dispatchId})` 核实交付，再给 `automations_watch_pr` 传 `dispatchId`。省略 `pr` 时查当前仓库下同分支的最多 30 条候选，要求来源仓库、分支和 HEAD 一致且结果唯一完整。不能证明跨仓库 fork、脏工作树或多个匹配中的任意一个。普通目录可明确跟踪外部 PR，不能证明 Worker 交付了该提交。
- 已有自然语言验收要求且尚未登记停止点时，`bot_item` 的 `link` 省略 `purpose` 会留下待确认项，等待前须明确选择。没有这些要求的新关联默认 `purpose=delivery`，要求检查成功、无冲突、无待处理评审或未解决讨论，且可合并或已合并。使用 `purpose=merge` 时还必须已合并。纯资料用 `purpose=reference`，不参与续办匹配或结案判定。已有交付不能降级为参考。已绑定提交不能用独立观察覆盖。
- `purpose=merge` 遇到首次绿灯时发送一次进展，`next=await_merge` 表示主机沿用原等待和截止时间。提交变化、失败、合并或到期时重新判断。已授权的修复交付可在原剩余期限内接续观察。超时、读取失败或授权失效后，由主人在原事项下确认继续，再以 `automations_watch_resume({watchId})` 恢复最新等待。同一事项的多条中断等待可在该回合分别恢复，不能重放旧授权。
- 本机须有该 Bot 唯一有效的 GitHub 连接并启用服务。旧安装可能要补充[GitHub App 读取权限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)。只读取提交、检查和评审等状态，不传递外部评论正文，不在 GitHub 上发言、合并或发布。
- BoTeam 运行期间约每分钟读取一次状态。默认两小时，`minutes` 或 ISO 时间 `by` 最远 365 天。重启重新核实凭据、负责人、工作区和事项版本。三次读取失败或超时会提示无法确认。超出原请求两小时执行期限的有效等待仅可读取约定状态并在本地提示主人，不能唤醒模型或派工。没有运行应用期间不轮询。只有等待说明、没有自动等待的事项，三天后在已开启主动委派的对应会话里只补一条本地事项评论。
- 同一事项的各条等待独立推进。每轮最多读取 12 条到期记录，读完这批响应再唤醒负责人，剩余记录跟随下一轮。修复一条 PR 的派发不会撤销其他等待，用户修改事项后须重新核实。轮询其他已批准的项目目录时，会重新核对项目归属、主目录和目标目录身份。回合中断且没有接续执行者时，剩余等待交还用户。排队后执行授权过期，恢复和出队时都不会再启动模型。
- 同一失败只允许一次修复派发。需要推送新提交后才可重新登记失败版本的跟进。每个根请求内每条 PR 最多两轮自动修复、六次观察，整个请求最多登记 16 次。检测到来源不明的新提交时交还用户。合并或关闭后不重复登记。已合并但 CI 未通过、讨论仍未解决等情形会保留阻塞原因。指定 GitHub 证据的任务在等待或阻塞时不会重复唤醒负责人要求验收。修复、改写、重新授权均需原有权限检查。

同一授权下，负责等待的 Bot 写进度评论或只更新等待说明时，原等待保持有效，观察期限不变。主人编辑、跨请求改动、变更验收条件或附加文件仍需核实新版本。

## 证据和最终验收

同一事项的同批并行交付须逐份验收，包括后补关联的工作。没有单独标准的独立任务按报告举证。指定为原交付的独立核验材料时，随原交付审查。

单一标准用 `acceptance`，多项用 `requirements`，最多 16 条。先用 `orchestration_worker_read` 读最新报告，再用 `orchestration_task_review` 指明任务、派发、`verdict`、`reason` 及实际产物 `version`。多项验收的 `checks` 逐条提供从 1 开始的 `criterion`、`evidenceIndex` 和具体理由，不得复用证据。证据不符时以 `rework` 退回。

`worker_read` 返回 `citationRequired=true` 表示只有单项文本依据。接受时用一条 `checks` 指向当前报告的证据，`criterion=1`，`evidenceIndex` 从 1 开始，`quote` 是该条 `evidence` 中的原文，`reason` 说明如何支持条件。只出现在 `body` 的断言不能充当摘录。主机会核实原文、版本和读者，证据是否与业务相符仍由负责人判断。

| 建任务时的 `evidenceSource` | 额外约束 |
| --- | --- |
| `report` | 负责人亲读并核对这份报告。来源是 Worker 自报 |
| `artifact` | 要求实际产物和可重算版本 |
| `github` | 关联该 Worker 的提交并等待 PR 通过，验收时重新读取 |
| `independent` | 在同一 Run 以原任务为 `parentId` 新建只读 `verify` 或 `review`，核验写入产物时传原派发 `artifactFrom`。读两份报告后在验收时传 `reviewDispatchId`。不能让复核任务依赖尚待它证明的验收结果 |

执行模式说明要做什么，证据来源说明如何验收。分别核算两批数据时，可用 `mode=verify` 和 `evidenceSource=report` 逐份取证。需要另一人核对同一份交付时，才在原任务指定 `independent`。复核方有自己的验收标准时须先验收，退回或报告变更后不能继续作为依据。

`run_check` 用 `independent` 给出原任务、就绪子任务、已关联的核验派发和需要沿用的产物。看到 `request_review` 先核对有无合适的就绪任务，`wait` 表示仍在执行，`review_child` 提醒先验收复核交付，`inspect_review` 提醒查明不可用的原因。出现候选报告仍须负责人阅读和判断。查询本身不会派发或签收。

核算数据时，执行者在一条 `evidence` 中写明对象编号、原始分项及出处、计算过程、结果和单位。负责人据此复算。`body` 中的结论不能代替证据。所有 `facts` 都要引用对应证据条目，包括执行者或独立复核人主动补充的事实。同一份报告中不能重复同一字段。正式验收和最终复核执行同样的引用检查。对无需复核的简单任务，主机在接收成功回报前检查补充事实，允许执行者当场改正。未登记为结构化事实的自然语言仍需负责人逐项判断。

有验收标准的交付必须核对 `verification=passed`。已知关键事实用 `requiredFacts` 声明 `key` 和 `expected`。未知值要求 `independent` 复核。执行者只收到字段名，用 `facts` 提交 `key`、`value` 和从 1 开始的 `evidenceIndex`，所引证据必须完整引用原值。较长编号的片段、负数中的绝对值和小数中的整数部分都不能用作相同事实。多方的独立观察必须一致。

没有登记任何验收要求的一般调查仍可按成功回报结算。主机能验证来源、版本和关联性。自然语言证据是否足以证明业务结论由负责人判断。不同会话也可能使用同一底层模型。

### 如何读完成结果

| 字段 | 含义 |
| --- | --- |
| `scope` | 任务、计划、事项、请求或移交目标。指定 Run 时返回该计划的明细 |
| `workComplete` | 执行和已要求的任务验收通过，仍可能在等 PR 或用户决定 |
| `readyToClose` | 当前范围已经满足进入最终结案的检查 |
| `localComplete` | 本人的相关事项均已通过并结案 |
| `goalComplete` | 交接链上相关各方都通过。接手人不能代替原负责人签收 |
| `complete` | 事项详情与 `run_check` 均要求本环节和相关移交目标都已通过。即使传 `runId` 也核对本次请求中其他相关工作。接管人完成后、发起人签收前，`localComplete=true`、`goalComplete=false`、`complete=false` |
| `evidenceVersion`、`checkedAt` | 证据标识与检查时间。未实时核验的本地记录可能没有检查时间 |
| `needsReview`、`blockers` | 已结案但当前需复核，或还有哪些阻塞 |

通过事项评论、明确的事项编号、读取历史事项、`run_show` 或 `worker_read` 重新关注旧交付时，相关义务会进入本轮核对范围。读取不会重新派工。详情、工作清单与巡视共用[交付判定](../desktop/manager/delivery.mts)，已签收的历史记录与当前复核状态可以同时显示。

最终签收前，主机[沿移交链](../desktop/manager/downstream.mts)核实原参与者、授权、结论和工作区，再按各自的有效授权[重新读取证据](../desktop/manager/final-review.mts)。同一提交上的 CI、评审、冲突、合并状态，或本地文件与报告发生变化，都可能阻止签收。下游私有明细只在原负责人的事项上显示。上游收到可共享回执及未通过的提示。写入签收时再次核对版本与绑定。

`orchestration_run_check` 返回 `unfinished`、`items`、`pullRequests` 和 `blockers`。当 `awaitSummary=true` 时本轮仅作内部跟进，即使新结果刚好到齐，也要等待汇总回合再向用户交付。先确认 `workComplete` 表示任务均通过，再确认 `readyToClose` 表示可结案。核实原目标、证据和事项最新版本后显式更新 `done`，再次核对 `complete`。本轮新建的事项即使没有 Run 或 PR 也参与判断。关联事项未关闭不能报告整体完成。相同事项和 PR 经过原 Worker 成功续办并沿用验收条件时，只重新检查最新交付的 Git 版本，历史验收和报告证据仍须有效。放弃采纳报告不会中止进程，Bot 取消事项前还须确认相关 Worker 和下级工作已经退出。主机在最终检查、Bot 结案和负责人公开汇总时复核证据与产物，重读已通过的目标 PR。网络失败、授权或版本变化会阻止确认。文件和外部服务在检查后仍可能变化。主人可以手动处理事项。

## 验证与升级

- `npm run test:manager` 在 [GitHub Actions](../.github/workflows/check.yml) 和本机使用临时数据库、虚构成员、模拟 GitHub 与真实 MCP 工具。全仓运行 `npm run check`，桌面预览、接力、分阶段验收和重启由 `npm run verify:ui` 检查。
- 获准使用真实本机 Codex 订阅后，`npm run eval:manager:codex` 运行 13 个负责人场景。可加 `-- business unrelated recall restart` 只运行开放目标、无关证据和两种重启场景。用 `-- --team LEAD WORKER REVIEWER` 或 `-- --business-team LEAD WORKER REVIEWER` 指定三个不同模型运行[分角色评测](../scripts/manager-team-evaluation.mts)。后者只给业务目标。两道计费题只有负责人和两名 Worker 客户端，未接入客户端的虚构 Bot 在名录里显示暂停。评分核对真实的 MCP 派发、会话、报告、判定和事项状态。`attempts` 用从 1 开始的序号记录所属任务及同任务前一次派发，`itemComplete` 记录主机对当前事项的实际判断。任务重试后交付可以通过，严格评测仍会记录先前的工具错误和失败尝试。三角色样例还核对最终答复中两个虚构样本的编号和各自的应收金额。`firstPass` 单列首次通过。只有原任务留下退回、新尝试和补证说明三项记录时才计入 `corrections`，仍须验收最新结果。负责人单模型场景使用模拟执行者，独立复现与调查在同一虚构版本上分别回放不同输入。分阶段题根据实际执行模式提供日志，再次调查不能充当独立验证。只有负责人读取两个独立会话的报告，且在启动复核前已验收调查，才算通过。CI 禁用在线入口。
- 三角色[整链评测](../scripts/manager-delivery-evaluation.mts)在明确授权后用 `npm run eval:manager:codex -- --delivery-team LEAD OWNER WORKER`，依次指定原负责人、接手人和执行者三个模型。真实 MCP 连接临时工作区。模拟归档补件、GitHub 状态、授权修订和主人续权。记录各轮耗时、调用、结果、工具错误和超时，分别检查漏派、误选、重复派发、漏绑、失联和提前报喜。输出只保留虚构题目和脱敏指标。评分规则只用于此样本。
- 启动时增建关联表和索引。旧单条 PR 等待在事务中迁移，以原批次编号保留公开等待编号。旧快照缺少分支和来源仓库时，先比较当时记录的提交，不自动补造 Worker 身份。旧验收记录继续可查，不补造缺失证据。便携备份保留验收条件、事项关系和 PR 用途，丢弃账号绑定、私有回执与执行授权。恢复后须重新核对缺少依据的事项。旧备份缺少用途的链接按交付条件处理。运行队列、等待和授权不随备份恢复。回退前先停止在途工作、取消等待并备份。旧版不能消费新等待结构，需使用升级前备份。
- 升级会增加 `orchestration_continuity`、候选 PR 的 `resolvedPr`、验收依据的 `standard` 和回执的 `seal`。已有回执首次升级时计算摘要，旧版报告保持原验收规则。新验收按新版证据要求复核。历史交接仍按原记录处理。降级前停止应用并保留完整工作区副本，旧版本无法执行新增校验。需要恢复旧行为时使用升级前的工作区副本，保留原数据供核对。

对照 [Orca eaefb224](https://github.com/stablyai/orca/commit/eaefb224cf697d25e7ae5a3eecf140428bee7fdf) 的[工作偏好](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/shared/bots/settings/bot-work-choice-texts.ts)、[进度记录](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/runtime/rpc/methods/orchestration/messaging/bot-status-note.ts)、[负责人提示](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/turns/bot-preamble.ts)、[当前工作](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/work/bot-work-turn-note.ts)、[关联 PR](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/work/bot-work-pr-match.ts)、[事项关联](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/items/bot-items-link-join.ts)、[结案核对](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/items/bot-item-close-guard.ts)、[计划协调](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/runtime/orchestration/coordinator/coordinator.ts)、[等待回访](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/items/bot-item-waiting-check-back.ts)和[事件策略](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/automations/bot-pr-watch-policy.ts)。BoTeam 保留本机 MCP、明确授权与群接力限制，未接入远程配对主机或常驻 Webhook。
