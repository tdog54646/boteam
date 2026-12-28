# 项目经理的委派、跟进与验收

在支持本机 MCP 的 Bot 上[开启主动委派](guide.zh-CN.md#主动委派和群内自动接力)。模型决定要不要协作、交给谁、怎样拆分、何时追问和是否验收。主进程根据当前身份、项目、授权、交付记录和预算执行决定。自动接力独立开关，两项默认都关闭。

## 从请求到交付

| 阶段 | 模型负责 | 主机负责 |
| --- | --- | --- |
| P7.1 首轮 | 解释目标和约束，可以直接答、咨询、移交或派工 | 解析首轮收件人和明确限制。禁止新开时仍可续办，禁止联系或只读时不放宽权限 |
| P7.2 工作身份 | 结合专长和历史，确认同一工作、另开理由或独立复核 | 校验仓库、事项、账号、原生会话和最新派发。多个仓库同号时保留歧义 |
| P7.3 核对 PR | 指定 PR 或要求查找当前 Worker 的提交 | 比对原工作树、远端仓库、分支、提交和工作区状态，只有唯一匹配可自动绑定 |
| P7.4 完成判定 | 判断交付目标，区分参考、交付和必须合并的 PR | 计划检查、事项结案和公开汇总核对同一组任务和 PR，跨请求重入仍保留阻塞 |
| P7.5 接管 | 根据主人在事项里的新要求继续，或接手正式移交 | 核实主人评论及范围。接管者只使用自己的授权，原负责人只转达 |
| P7.6 跟进 | 选择就绪步骤、等待、暂停、补证、修复或交还用户 | 持久化单次和并行等待。按实际回报再唤醒，过期不延长模型执行权 |
| P7.7 验收 | 明确要求和证据来源，判断每份证据能否证明目标 | 复核派发、已读报告、独立会话、产物版本和最新 GitHub 状态 |
| P7.8 验证 | 用虚构任务观察模型是否能自主决定工作过程 | CI 离线回放真实 MCP 和 SQLite。在线评测须单独授权 |

## 委派和续办

1. 用 `bot_list`、`bot_chats` 和 `agent_list` 分别查成员、会话及本机执行器。专长来自 SOUL.md 的公开简介，已关联服务只提供类型。使用 `orchestration_send` 的 `question` 咨询，`handoff` 移交整件工作，`status` 只记录进度。正式答复用 `orchestration_reply`。`answeredQuestions` 是本次请求中已答复的咨询数量。用 `orchestration_inbox` 对照原问题和答复，只有缺少必要信息时才用 `followUpTo` 追问一次。`bot_chats` 只列可投递地址。
2. 用 `repo_list`、`worktree_ps`、`bot_work_list` 查项目和当前工作。首轮 `currentWork` 最多列四个可续办地址，省略历史正文和结果。需要区分仓库时，在 `orchestration_task_create` 或 `orchestration_worker_start` 传 `workRef`，例如 `issue:org/api#79`、`pr:org/app#79`。GitHub 链接、`Issue #79`、`PR #79`、`事项 #79` 可定位已有工作。裸 `org/app#79` 不预判类型。同一事项关联两个仓库的同号 PR 时，明确带仓库的 PR 标识优先，不能把另一个仓库的 Worker 当作续办对象。
3. 需要追踪时用 `bot_item` 核实或建立事项和 `doneMeans`，给 `orchestration_run_create` 或 `orchestration_worker_start` 传 `itemId`。事后用 `link` 补录 `dispatch:ID` 也会关联同一 Run 的其他任务。一条事项可涵盖多个 Run。同一交付链不能跨事项。主人从事项详情继续时，只能管理当前事项。要求只读核实时，可续办原只读 Worker 或安排独立核验。系统在内部记录 Run 的范围，答复回到评论，不自动改动事项状态和链接。跨请求查看历史不恢复写权限，原负责人用 `orchestration_run_use` 重绑同一项目的空闲计划后重新选择下一步。
4. `orchestration_task_create` 先登记依赖。用 `orchestration_worker_start` 启动就绪任务，或用 `orchestration_run_start` 指明需要自动推进的只读步骤。写入另行审批。用 `orchestration_run_pause` 暂缓后续步骤，不中断在途工作。普通续办向 `dispatch:ID` 发送 `body`，关联新任务并沿用原标准。向已退回的派发补证会重试原任务。也可用原 `taskId`、`retryOf` 和 `changed` 重试。另开同一工作要说明 `freshReason`。
5. 对应回报、已登记事件、遗漏的就绪或待验收工作可唤醒负责人。同一组任务、状态和派发只提醒一次，每个根请求至多三次。用原 `requestId` 查询或重放回执不重复扣额。联系、群接力、Worker 启动及续办共用八个名额。接管最多两次，群接力最多三跳，每条至多三人，嵌套 Worker 最深四层。沿用已访问成员、祖先、依赖顺序、相同要求和结果去重。程序不能可靠识别全部同义改写，额度仍然有效。

正式移交后，接管人用自己的账号核实结果。原负责人只读转达，无法取得对方的连接或写入权。主机随已提交的答复记录是否可以转达。接管回合中断、验收受阻或缺少可信结果时，原负责人的公开答复会保留未确认状态，不能继续触发群内接力。

## 单次与并行 PR 等待

已有 PR 可直接用 `automations_watch_pr({pr: "org/api#79"})` 登记，复用唯一有该交付条件的在办事项，找不到时创建跟进事项。自动匹配会排除仅供参考的 PR。多个事项匹配时须指定 `itemId`。不必为等待虚构 Worker。同一事项可登记多个 PR，每条有独立的 `watchId`。等待说明只列仍在跟进的 PR，超过 200 个字符时改为显示数量，完整地址保留在事项链接和等待列表。用 `automations_watch_list` 查看，`automations_watch_cancel` 取消指定等待。获得回执后结束本回合。

- Worker 提交正式成功回报时，主机在本地记录能核实的 GitHub 仓库、分支和提交。该记录和回报一起提交，不保存远端地址里的凭据。查询时必须与回报时一致。旧记录缺少这份证据时，需重新核验才能绑定 Worker。先用 `bot_work_pr({dispatchId})` 核实交付，再给 `automations_watch_pr` 传 `dispatchId`。省略 `pr` 时查当前仓库下同分支的最多 30 条候选，要求来源仓库、分支和 HEAD 一致且结果唯一完整。不能证明跨仓库 fork、脏工作树或多个匹配中的任意一个。普通目录可明确跟踪外部 PR，不能证明 Worker 交付了该提交。
- `bot_item` 的 `link` 默认使用 `purpose=delivery`，要求检查成功、无冲突、无待处理评审或未解决讨论，且可合并或已合并。使用 `purpose=merge` 时还必须已合并。纯资料用 `purpose=reference`，不参与续办匹配或结案判定。已有交付不能降级为参考。已绑定提交不能用独立观察覆盖。
- 本机须有该 Bot 唯一有效的 GitHub 连接并启用服务。旧安装可能要补充[GitHub App 读取权限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)。只读取提交、检查和评审等状态，不传递外部评论正文，不在 GitHub 上发言、合并或发布。
- BoTeam 运行期间约每分钟读取一次状态。默认两小时，`minutes` 或 ISO 时间 `by` 最远 365 天。重启重新核实凭据、负责人、工作区和事项版本。三次读取失败或超时会提示无法确认。超出原请求两小时执行期限的有效等待仅可读取约定状态并在本地提示主人，不能唤醒模型或派工。没有运行应用期间不轮询。只有等待说明、没有自动等待的事项，三天后在已开启主动委派的对应会话里只补一条本地事项评论。
- 同一事项的各条等待独立推进。每轮最多读取 12 条到期记录，读完这批响应再唤醒负责人，剩余记录跟随下一轮。修复一条 PR 的派发不会撤销其他等待，用户修改事项后须重新核实。轮询其他已批准的项目目录时，会重新核对项目归属、主目录和目标目录身份。回合中断且没有接续执行者时，剩余等待交还用户。排队后执行授权过期，恢复和出队时都不会再启动模型。
- 同一失败只允许一次修复派发。需要推送新提交后才可重新登记失败版本的跟进。每个根请求内每条 PR 最多两轮自动修复、六次观察，整个请求最多登记 16 次。检测到来源不明的新提交时交还用户。合并或关闭后不重复登记。已合并但 CI 未通过、讨论仍未解决等情形会保留阻塞原因。指定 GitHub 证据的任务在等待或阻塞时不会重复唤醒负责人要求验收。修复、改写、重新授权均需原有权限检查。

## 证据和最终验收

单一标准用 `acceptance`，多项用 `requirements`，最多 16 条。先用 `orchestration_worker_read` 读最新报告，再用 `orchestration_task_review` 指明任务、派发、`verdict`、`reason` 及实际产物 `version`。多项验收的 `checks` 逐条提供从 1 开始的 `criterion`、`evidenceIndex` 和具体理由，不得复用证据。证据不符时以 `rework` 退回。

| 建任务时的 `evidenceSource` | 额外约束 |
| --- | --- |
| `report` | 负责人亲读并核对这份报告。来源是 Worker 自报 |
| `artifact` | 要求实际产物和可重算版本 |
| `github` | 关联该 Worker 的提交并等待 PR 通过，验收时重新读取 |
| `independent` | 在同一 Run 以原任务为 `parentId` 新建只读 `verify` 或 `review`，核验写入产物时传原派发 `artifactFrom`。读两份报告后在验收时传 `reviewDispatchId`。不能让复核任务依赖尚待它证明的验收结果 |

没有登记任何验收要求的一般调查仍可按成功回报结算。主机能验证来源、版本和关联性。自然语言证据是否足以证明业务结论由负责人判断。不同会话也可能使用同一底层模型。

`orchestration_run_check` 返回 `unfinished`、`items`、`pullRequests` 和 `blockers`。当 `awaitSummary=true` 时本轮仅作内部跟进，即使新结果刚好到齐，也要等待汇总回合再向用户交付。先确认 `workComplete` 表示任务均通过，再确认 `readyToClose` 表示可结案。核实原目标、证据和事项最新版本后显式更新 `done`，再次核对 `complete`。本轮新建的事项即使没有 Run 或 PR 也参与判断。关联事项未关闭不能报告整体完成。相同事项和 PR 经过原 Worker 成功续办并沿用验收条件时，只重新检查最新交付的 Git 版本，历史验收和报告证据仍须有效。放弃采纳报告不会中止进程，Bot 取消事项前还须确认相关 Worker 和下级工作已经退出。主机在最终检查、Bot 结案和负责人公开汇总时复核证据与产物，重读已通过的目标 PR。网络失败、授权或版本变化会阻止确认。文件和外部服务在检查后仍可能变化。主人可以手动处理事项。

## 验证与升级

- `npm run test:manager` 在 [GitHub Actions](../.github/workflows/check.yml) 和本机使用临时数据库、虚构成员、模拟 GitHub 与真实 MCP 工具。全仓运行 `npm run check`，桌面预览、接力、分阶段验收和重启由 `npm run verify:ui` 检查。
- 获准使用真实本机 Codex 订阅后，`npm run eval:manager:codex` 运行 13 个负责人场景。可加 `-- business unrelated recall restart` 只运行开放目标、无关证据和两种重启场景。用 `-- --team LEAD WORKER REVIEWER` 或 `-- --business-team LEAD WORKER REVIEWER` 指定三个不同模型运行[分角色评测](../scripts/manager-team-evaluation.mts)。后者只给业务目标。评分核对真实的 MCP 派发、会话、报告、判定和事项状态。三角色样例还核对最终答复中两个虚构样本的编号和各自的应收金额。`firstPass` 单列首次通过。只有原任务留下退回、新尝试和补证说明三项记录时才计入 `corrections`，仍须验收最新结果。负责人单模型场景使用模拟执行者，独立复现与调查在同一虚构版本上分别回放不同输入。CI 禁用在线入口。
- 启动时增建关联表和索引。旧单条 PR 等待在事务中迁移，以原批次编号保留公开等待编号。旧快照缺少分支和来源仓库时，先比较当时记录的提交，不自动补造 Worker 身份。旧验收记录继续可查，不补造缺失证据。便携备份保留 PR 用途，旧备份缺少用途的链接按交付条件处理。运行队列、等待和授权不随备份恢复。回退前先停止在途工作、取消等待并备份。旧版不能消费新等待结构，需使用升级前备份。

对照 [Orca cb1c62b3](https://github.com/stablyai/orca/commit/cb1c62b35ff278bac73836fa19810c7547bf1ee8) 的[负责人提示](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/turns/bot-preamble.ts)、[当前工作](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/work/bot-work-turn-note.ts)、[关联 PR](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/work/bot-work-pr-match.ts)、[事项关联](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/items/bot-items-link-join.ts)、[结案核对](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/items/bot-item-close-guard.ts)、[计划协调](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/runtime/orchestration/coordinator/coordinator.ts)、[等待回访](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/items/bot-item-waiting-check-back.ts)和[事件策略](https://github.com/stablyai/orca/blob/cb1c62b35ff278bac73836fa19810c7547bf1ee8/src/main/bots/automations/bot-pr-watch-policy.ts)。BoTeam 保留本机 MCP、明确授权与群接力限制，未接入远程配对主机或常驻 Webhook。
