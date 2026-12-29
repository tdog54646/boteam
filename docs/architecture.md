# BoTeam 桌面架构

BoTeam 的桌面端是一个模块化单体。会话、消息、任务和审批共用本地 SQLite 事务，Electron 主进程负责组装依赖。界面通过预加载桥调用业务命令。Slack 托管服务和 Claude 网关仍可独立部署。本次改造沿用原有数据库格式，无需迁移用户目录。

## 从一次发送看模块分工

| 阶段 | 代码入口 | 保证 |
| --- | --- | --- |
| 编辑草稿 | [Composer](../src/Composer.tsx)、[草稿编辑器](../src/composer/useDraftEditor.ts)、[提交](../src/composer/submission.ts) | 同一份草稿快照驱动正文、成员、附件和快捷命令。发送或异步命令返回时保留提交后新增的内容。 |
| 路由命令 | [公开接口](../shared/ipc.mts)、[窗口](../desktop/window-commands.mts)、[工作区](../desktop/workspace-commands.mts) | 参数与回复按命令名关联。主进程验证调用来源、授权和当前业务状态。 |
| 校验与提交 | [草稿](../desktop/turns/drafts.mts)、[接收者](../desktop/turns/message-input.mts)、[消息事务](../desktop/turns/submission.mts) | 重查成员、账号、权限和草稿版本。批量消息与任务一起提交。任一条失败时整批回滚，提交后才启动原生工具。 |
| 调度与执行 | [队列](../desktop/turns/scheduler.mts)、[生命周期](../desktop/turns/execution.mts)、[会话](../desktop/turns/session.mts)、[适配器](../desktop/turns/native.mts) | 保持同一会话成员的原生线程顺序。取消或关闭时释放等待者、工作目录和相关请求。 |
| 交互与写回 | [审批和问题](../desktop/turns/requests.mts)、[回复](../desktop/turns/replies.mts) | 仅当前运行的任务能接收决定和事件。先保存再通知窗口，结束时写完最后一段。 |
| 展示 | [工作区同步](../src/workspace/sync.ts)、[历史页](../src/history/pages.ts)、[会话](../src/Conversation.tsx) | 每个窗口独立追踪版本。通过消息 ID 定位旧记录，保持阅读位置、输入和选区。 |

[Workspace](../desktop/workspace.mts) 保留已有方法，负责实例装配和关闭次序。业务实现声明自己需要的参数，常见依赖来自 [WorkspaceResources、MessageQueue 和 TaskControl](../desktop/workspace-resources.mts)。例如审批模块只使用当前运行表、数据库操作、生命周期信号和通知回调，测试可以直接构造这些依赖。

[模型与命令目录](../desktop/native-catalogs.mts) 按账号、会话、目录、原生线程和设置区分结果。并发读取共享已登记的请求。后台刷新期间允许读取上次成功的结果，实际提交时重新核实能力。账号换绑、设置变化或窗口宿主关闭后，失效结果不得再写回。每个账号保留最近的 64 个命令查询范围，未完成的请求暂时保留。

## 等待请求、交付和移交附件

- [活动摘要](../desktop/queries/activity.mts)只为正在等待的请求附加编号、类型、开始时间和最多 160 字的标题或首个问题。移交申请只预览接收人。侧聊经父会话与账号核验后只提供通用提示。[等我处理](../src/inbox.ts)按请求、事项或频道内的申请编号去重。[Bot 主页](../src/BotWorkbenchTabs.tsx)和[群组主页](../src/BotGroupItemsPanel.tsx)共用[事项列表](../src/BotItemsPanel.tsx)，原生请求排在事项前，沿用原有事项操作。群组默认限本群，切换来源时只扩展事项范围。标题栏的[活动对话框](../src/ActivityDialog.tsx)按需加载，保留当前会话、草稿和事项筛选。审批和回答仍由[原任务](../desktop/turns/requests.mts)逐项校验。完成和失败记录通过 [readPanel](../desktop/queries/panels.mts) 分别按需查询，每类最多 100 条。
- [交付记录](../desktop/delivery-ranges.mts)在原生执行前保存工作树实际 HEAD、分支、Git 目录和起始改动标记，成功后记录终点和可用的产物指纹。同一 Worker 任务重试保留初始基线，新派发另行取值。[交付面板](../desktop/panel-delivery.mts)从任务关系解析工作树，重查会话、成员和目录。提交差异只接受已记录且能验证祖先关系的提交对。面板版本失效须刷新，缺少端点返回 `files: null`，空数组仅表示两端已核对且没有文件差异。工作区改动始终读取当前目录。
- [附件移交](../desktop/dispatch-files.mts)从当前用户消息或上一次确认接收的副本取候选。每位本机接收人分别等待用户选择。文件复制和摘要计算在事务外完成，整批子任务和附件关系在同一事务写入。失败回收暂存文件。副本在 `attachments` 中使用 `dispatch:<接单消息编号>` 范围，`messageId` 为空，不进入普通附件列表和 Fork。接单回合启动前复核收件范围和文件摘要。删除接单消息时按消息范围释放副本。
- **升级与回退**　启动时按需创建 `delivery_ranges` 和 `dispatch_files`，旧任务保留原记录，缺失的历史提交范围不补算。「等待回答」使用独立设置 `notification.question`，旧工作区默认关闭。[便携备份](../desktop/settings-data.mts)保留原消息附件，排除本机副本、可执行派工关系和交付工作树记录。恢复不会重新授权或续发附件。升级前可导出备份。若需回退，先结束或停止在途派工并退出应用，再用旧版恢复升级前的备份。恢复该备份会丢失备份之后的记录。

设计参考 Orca 的[Bot 主页事项](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/renderer/src/components/bots/panel/BotActivityPanel.tsx#L395-L415)、[群组事项](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/renderer/src/components/bots/groups/BotGroupItemsPanel.tsx#L65-L98)、[待处理分组](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/renderer/src/components/bots/needs-you/BotNeedsYouSection.tsx)、[活动收件箱](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/renderer/src/components/activity/inbox/ActivityInbox.tsx)、[分支比较](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/git/source-control/comparisons/branch-compare.ts)和[事项消息附件](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/runtime/rpc/methods/orchestration/messaging/bot-item-mail-files.ts)。

## 执行中的任务和工作台设置

- [单聊调度](../desktop/turns/scheduler.mts)只为本机用户的排队输入保留内存句柄，失败时在下一轮启动前暂停。[编辑和撤回](../desktop/turns/controls.mts)复核任务、会话和本次句柄。编辑会在同一事务内重算协作约束，保留原附件。退出或崩溃后沿用已有的中断恢复规则，不自动重放队列。Codex 仅在原生回合已绑定身份、线程且支持 `turn/steer` 时接收补充，核对返回的回合编号后才记入任务事件。
- [定时任务](../desktop/schedules.mts)给 `schedules` 增加可空的 `groupId` 和默认值为 `always` 的 `condition`。旧任务仍按原规则新建私聊。运行记录分别保存聊天、消息和 Git 基线。旧数据仅在能找到对应首条消息时回填。新提交条件只采用同项目、同目标和同负责人上一次成功运行的基线。群内投递仅启动指定的本机成员，禁用自动接力与主动委派。备份恢复停用计划。回退前停用新计划并退出，使用旧版恢复升级前的备份，恢复会丢失备份之后的改动。
- [消息搜索](../desktop/queries/panels.mts)在本地按原有顺序分批读取，单次最多扫描 512 条、返回 64 条片段。游标绑定筛选条件，侧聊始终排除。搜索位置只留在当前窗口内。[岗位模板](../shared/bot-roles.mts)复用分享包的 SOUL.md 导入和公开职责提取，示例任务由用户选择是否存为草稿。
- [接电保醒](../desktop/task-awake.mts)在 macOS 上按实际运行的原生调用共用一次 `prevent-app-suspension` 请求，等待输入的调用不计入。通知窗口时只更新电源状态，持久化仅保留开关。旧设置缺失或无效时关闭，电源接口失败不会中止任务。

设计参考 Orca 的[单聊队列](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/renderer/src/components/native-chat/queue/NativeChatQueuedMessageCard.tsx)、[本轮补充](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/codex/structured/turns/codex-structured-turn-steer.ts)、[群内定时任务](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/bots/groups/bot-group-automation-run.ts)、[启动条件](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/automations/dispatch/automation-launch-runner.ts)、[搜索片段](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/ai-vault-search/query/session-search-snippet.ts)、[岗位模板](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/shared/bots/create/bot-templates.ts)和[保醒服务](https://github.com/stablyai/orca/blob/eaefb224cf697d25e7ae5a3eecf140428bee7fdf/src/main/power/agent-awake-service.ts)。

## 主动委派与群内接力

[输入框](../src/composer/input.ts)和[主进程](../desktop/turns/message-input.mts)共用[首轮收件规则](../shared/initial-recipients.mts)。本机用户普通消息才会开启新的主动协作。定时任务、渠道、受邀成员、侧聊、原生命令、目标、插件和事项等入口不因此获得权限。私聊先给当前 Bot。群聊有开头连续点名时，默认仅该组和手选收件人先收到，正文提及保留给协调者判断。开启 `allMentions` 后合并全部有效点名。没有开头点名时合并正文点名与手选收件人，再按群默认设置兜底。主进程复核客户端预览，名单变化时要求重新确认。多人直接收件可在本群咨询新成员，或由首个申请移交者原子认领责任。接力发言者只可咨询新成员。这两种角色均无 Worker 和计划管理工具。

开启主动委派且支持本地 MCP 时，[原生回合](../desktop/turns/native.mts)按[角色](../desktop/manager/tools.mts)登记工具，在新建和续用会话中提供[版本化提示](../desktop/manager/instructions.mts)。Codex 使用开发者指令，Claude Code 追加系统提示，Antigravity 使用主机提供的会话前言。模型结合 Bot 的 `codeWork` 和 `questions` 偏好决定是否委派、谁负责以及何时推进。文本解析保留公开点名、只读、禁止联系、明确指定的执行器等边界。工具缺失或身份无法核实时停止有依赖的操作。

| 目的 | MCP 入口 | 主机约束 |
| --- | --- | --- |
| [选人和定位项目](../desktop/manager/directory.mts) | `bot_list`、`bot_chats`、`agent_list`、`repo_list`、`worktree_ps`、`bot_work_list`、`skills_get` | `specialty` 来自 SOUL 的安全简介，兼容字段 `publicRole` 也只返回该简介。`linked` 仅列服务种类。群内只看当前群，私聊邀请使用隔离会话 |
| [咨询、移交、续办](../desktop/manager/messages.mts) | `orchestration_send`、`orchestration_ask`、`orchestration_reply` | `bot:ID` 接收咨询或移交。私聊 status 记录在发送方事项，群内 status 不唤醒成员。每次接管都建立双方事项，核验身份后提交回执并逐级签收。Worker 的 ask 只交给直属上级。对 `dispatch:ID` 续办时关联前次派发 |
| [读取和重放](../desktop/manager/context.mts) | `orchestration_check`、`orchestration_inbox`、`orchestration_request_show` | check 默认领取未读，peek、all 和 inbox 只读。领取批次与 requestId 回执同事务保存。查回执核对根、成员、聊天和账号。相同编号更换参数或复用旧执行回报会被拒绝 |
| [限制协作](../desktop/manager/constraints.mts)与[选择历史目标](../desktop/manager/scope.mts) | `orchestration_constrain`、`orchestration_request_scope` | 原负责人可以在派工前收紧限制，明确接续的原事项或计划，或说明独立话题。核对旧交付不会重新授权派工 |
| [管理工作](../desktop/manager/board.mts) | `orchestration_run_create/current/list/show/use/check/start/pause`、`orchestration_task_create/list/update/review`、`orchestration_gate_create/list/resolve` | 斜线分隔同前缀的工具。查看不切换 Run。任务依赖只指向同一 Run 已有任务，外部条件可约束已验收的版本或关联 PR 事件。涉及用户决策的门须通过真实审批 |
| [关联事项](../desktop/manager/items.mts)和 [PR 跟进](../desktop/manager/pr-watches.mts) | `bot_item`、`bot_work_pr`、`orchestration_pr_decide`、`automations_watch_pr/list/cancel/resume` | 通过同一事项关联计划、真实派发和 GitHub PR。等待按原会话、身份、权限及期限结算 |
| [启动](../desktop/manager/launch.mts)与[控制](../desktop/manager/controls.mts) | `orchestration_worker_start/list/show/read/stop/abandon/release` | 每次启动一个就绪任务或传入 spec。停止、放弃和释放分别审批。放弃撤销回报资格，释放保留工作树和交付记录 |

[私聊](../desktop/bot-delegations.mts)和[群聊](../desktop/group-reviews.mts)沿用已有成员授权与回送通道。每次写操作重查当前权限。预约、扣额、写入业务记录和回执在一个事务里完成，提交后才通知和排队。多个独立调用分别返回结果。同一回合的多份咨询与 Worker 共享一个最终汇总。[交接记录](../desktop/manager/handoffs.mts)用不透明的目标编号关联两边各自的事项。接手人本地验收后可用 `orchestration_handoff_report` 提交共享结论。原负责人在受限返回回合通过 `orchestration_handoff_review` 签收本人事项。签收绑定接管版本、证据和直接收件人，禁止借此恢复派工或获得对方私有权限。

[中间唤醒](../desktop/workers/wakes.mts)由已结算的 Worker 和正式咨询回报驱动。75 毫秒内的相近事件会合并。仅当还有工作在途时，按批次和事件编号在事务内预约一次私有的 `progress` 回合。它沿用负责人原生线程，不能触发公开接力，可续办已有工作、派发就绪任务、查证据或请求停止。中间回合未能正常退出时，取消它登记但尚未启动的工作。普通状态消息和已确认取消的未派出步骤不触发唤醒。关闭主动委派会阻止尚未启动的中间回合。纯咨询沿用原回执，混合批次仅注入一次正式答复，全部结算后仍走一次最终回送。

[执行器目录](../desktop/manager/executors.mts)只列出当前可用且支持本地 MCP 的执行器。用户明确指定单个执行器时锁定选择。模型提议跨执行器工作时需要另行确认，派发前再核对账号绑定。[项目目录](../desktop/manager/projects.mts)返回不透明编号。仅私聊原负责人可申请访问当前项目已登记的其他来源目录。项目目录未获批准、已移除或被替换时均不得启动。

群内咨询按问题编号收取 `orchestration_reply`，核实答复者身份和执行状态后，将各成员的正式答复或失败原因交给协调者。成员无需再发一份公开答复。群内的咨询完成通知只报告收到的有效答复数和咨询人数。

[完成判定](../desktop/manager/delivery.mts)将事项、Worker、PR、验收条件和移交联系起来。[最终复核](../desktop/manager/final-review.mts)按下游各自的身份核对真实产物和 PR 状态。上游只获得可共享结论与阻塞提示。主机在提交签收的事务中再次核对绑定、版本和证据。跨轮续办保留原交付范围，同一请求中负责人写进度不会延长或撤销有效的 PR 等待。详见[项目经理的委派、跟进与验收](manager-delegation.md)。

- **群内接力**。[发布回复](../desktop/turns/replies.mts)时检查最后一次工具之后的有效最终段。[接力模块](../desktop/group-relays.mts)按全群名字消歧，在同一事务标记来源回合已处理，保存各次点名的位置和新任务，提交后进入成员队列。零接收人也会留下判定。接力直接引用公开回复，重启沿用原预约。主机生成的等待、阻塞和验收状态不触发接力。
- **防止循环**。[协作记录](../desktop/collaboration.mts)以 `collaboration_roots` 保存用户约束、当前负责人、接管次数、自动联系数和停止标记。`collaboration_turns` 关联原生任务、上级、成员和接力深度。按根和成员建立唯一索引，回送和咨询另行核验。只有同一负责人收到同一成员、同一绑定的正式答复后可再问一次，规范化后相同的问题会被拒绝。原请求编号重放时返回原回执。对同一根下的原生 Worker 线程，按实际会话合并别名。最近两次成功派发的任务说明、回报和产物版本都相同时，拒绝第三次同文续办。停止先封闭整条链，再中断任务并释放审批和工作目录。回执沿用原派工关系，额度续跑和重启都不能重新派一份。
- **升级与回退**。启动时增建协作表、Worker 表和索引，在事务内更新旧联系索引。无项目指纹的旧 Run 仅限原请求，未指定验收条件的旧任务保留原结算规则。旧群派工补可空的 `purpose` 来区分咨询、接管，原有 `task` 和 `review` 保持原义。有效的旧配置缺少开关时采用主动委派和群内自动接力的新默认值。已写入的 `false` 继续生效。正文里被点名的成员默认不会加入已有的开头名单，旧记录不补算历史接力。便携备份保留经校验的个人和群设置，按既有规则不迁移可执行派工关系和接力队列。需要回退行为时关闭开关，等已接单的工作完成或停止整条链。切回旧版本前先备份，旧版无法识别新协作状态。

协议参考 Orca 固定版本的[跨 Bot 请求](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/bots/requests/bot-request-policy.ts#L87-L133)、[点名解析](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/shared/bots/groups/bot-group-mentions.ts#L200-L228)和[群内投递](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/bots/groups/bot-group-mention-handoffs.ts#L22-L131)。根级成员去重、2 次接管、3 次接力、每条 3 人和全链 8 次新增动作是 BoTeam 的限制。

### 受管 Worker

一条用户消息对应一个 `collaboration_roots` 记录。新的项目经理协议将版本与期限记录在根策略中。[编排表](../desktop/manager/store.mts)和[原生执行表](../desktop/workers/store.mts)分工如下。

- 根下可创建多个 Run。每个 Run 可登记多个 Task。一个 Task 可在有依据的重试中对应多次 Dispatch。公开的 `dispatchId` 对应 `worker_jobs.id`，`attemptId` 对应实际执行回合的 `tasks.id`。向原 Dispatch 续办会创建关联的新 Task 和 Dispatch，保留已有验收标准。退回补证沿用原 Task，历史派发和判定保留。
- [跨轮计划](../desktop/manager/runs.mts)用会话、执行者、账号绑定和项目目录身份限定历史范围。查看不获得操作权。未绑定 Run 时，省略编号的任务、决策门和 Worker 清单查询返回空列表。显式指定编号仍需校验权限。仅同一原负责人在新的用户回合中可用 `run_use` 重新绑定空闲且未停止的计划。历史派发、原请求回执、审批、时限和预算归属保持不变。
- 同一协调回合的多次启动合入一个 `worker_batches` 批次。[登记](../desktop/workers/admission.mts)在事务内检查祖先、任务状态和全根额度。[调度器](../desktop/workers/runner.mts)只认领已批准的工作。依赖满足时由模型选择下一步，或按其通过 [run_start](../desktop/manager/coordinator.mts) 提前指定的只读步骤启动。下级等待时释放并发位，结束后回到直属上级。
- [执行回合](../desktop/workers/dispatch.mts)只接收任务、直接依赖的交付和授权上下文。[回报](../desktop/workers/tools.mts)按身份、线程、目录和尝试编号核对。提交 worker_done 后还需原生回合正常退出。核验和复核回报通过 `verification` 和 `evidence` 区分检查执行与检查通过。失败、无法确认、超时或中断均不放行下游。
- 设置 `acceptance` 后，任务等待[显式验收](../desktop/manager/acceptance.mts)。协调者核对最新派发与有效证据。有产物时还需给出版本并重新计算指纹。退回保留判定理由，重试须引用最新失败派发并提交 `changed`，新执行者能看到修正要求。`orchestration_gate_resolve` 必须提供布尔值 `allow`。确认框显示允许继续或终止任务，`false` 取消任务，缺少该字段时决策门保持关闭。旧回执仍可按请求编号查询。
- [交付状态](../desktop/manager/delivery.mts)按同一事项归集 Run、派发和目标 PR。任务通过、可结案、已完成分别对应 `workComplete`、`readyToClose`、`complete`。主机在 [最终核对](../desktop/manager/final-review.mts) 中重算产物版本、核对已读报告并复查远端状态。Bot 关闭事项的事务会在写入前再次确认记录和授权。
- [PR 跟进](../desktop/manager/pr-watches.mts)可以独立登记，或绑定[可验证的工作树](../desktop/manager/pr-identity.mts)。多个等待可以并行，按事件交回负责人。每次注册最长 365 天，超出原根请求的两小时仅可执行有限状态读取和本地交还。升级时按原批次 ID 迁移单条等待。
- [检查范围](../desktop/manager/scope.mts)覆盖本次请求和明确重新关注的交付。读取历史只加入核对范围。事项、巡视和汇总共用[交付判定](../desktop/manager/delivery.mts)，以证据版本区分历史签收和当前检查。`run_check` 列出当前范围内的未完成任务和已登记 PR 的最新事件。`next` 区分等待、决定下一步、验收、处理决策门及检查阻塞。负责人和接管方收尾时，主机按实际记录提示未完成项。关于跨轮续办、事项、PR 和验收的具体约束，见[项目经理协议](manager-delegation.md)。
- [目录核验](../desktop/workers/directory.mts)绑定项目路径和文件系统身份。Git 写任务默认从 HEAD 创建工作树。当前本机实现中 `new-child` 与 `new-top-level` 均使用 BoTeam 管理的独立工作树，`current` 使用获准目录。同群咨询的 `artifactFrom` 只允许指定成员在全新只读会话核对授权版本。比较提交、索引、跟踪文件差异和未跟踪文件内容，Git 忽略的文件不在指纹内。
- 每条公开回复最多邀请 3 位新成员，连续接力最多 3 跳，接管最多 2 次。联系、接力、Worker 派发、续办和安全重试共用 8 个名额。Worker 最深 4 层，最多同时执行 1 至 4 项，每个 Task 最多提问 2 次。单次尝试 30 分钟，根请求 2 小时。只有启动前临时资源错误会自动重试 1 次。显式重试要求最新失败派发、已变化的条件和有效授权，连续 3 次启动失败后拒绝。
- [历史展示](../desktop/workers/views.mts)只读取当前页面的步骤，内部对话不重放给其他成员。恢复校验原始计划、目录、账号、线程、提示和期限。旧根沿用原有 `delegate_to_member` 和 `worker_plan` 路径。旧计划按批校验依赖并自动推进，不能与新协议同时接单。便携备份不迁移编排权限、执行会话和活动队列。

项目经理职责和命令语义参考 Orca [Bot 角色规则](https://github.com/stablyai/orca/blob/029656a27fc55509d142a2d7f9f645748518a4d9/src/main/bots/turns/bot-preamble.ts#L50)、[跨 Bot 规则](https://github.com/stablyai/orca/blob/029656a27fc55509d142a2d7f9f645748518a4d9/src/main/bots/turns/bot-preamble.ts#L122)和[协调者循环](https://github.com/stablyai/orca/blob/029656a27fc55509d142a2d7f9f645748518a4d9/src/cli/skills/guides/orchestration/references/coordinator-loop.md)。BoTeam 由本机 MCP 桥执行这些操作，保留自己的账号、权限和预算限制。

对照 Orca 的[执行器与工作区选择](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/cli/skills/guides/orchestration.md#L56-L85)、[嵌套层数](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/dispatch-creator-evaluation.ts#L95-L115)、[任务认领](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L16-L58)、[依赖解锁](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/tasks/task-store.ts#L202-L229)、[报告协议](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts#L140-L185)与[回报去向](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/workers/reports/dispatch-report-mailbox.ts#L25-L45)。BoTeam 通过本机适配器的临时 MCP 桥执行，用本地 SQLite 完成事务、恢复和限流。Orca 建议的约 4 个并行任务在这里是可配置的硬上限。

### 验证委派

运行 `npm run test:manager`。GitHub Actions 还会执行完整检查、离线桌面验收和安装包验证。桌面用例在独立工作区检查首轮预览、群内自动接力、咨询、逐段派发和重载后的证据卡片。

[离线轨迹评估](../scripts/eval-manager-traces.mts)读取人工标注的脱敏 JSON。运行 `node scripts/eval-manager-traces.mts trace.json --strict`。每个场景对应一个根请求，每条调用的 `scope` 是根、执行者、会话和账号绑定组合的稳定别名，`step` 是本次交付在重试前后共用的别名。以下为输入格式示例。

```json
{
  "scenarios": [{
    "provider": "codex",
    "expected": [{"step": "ask", "target": "bot:qa", "mode": "question"}],
    "calls": [{
      "scope": "lead-1", "step": "ask", "tool": "orchestration_send",
      "receipt": {
        "requestId": "req1", "messageId": "msg1", "delegationId": "batch1",
        "to": "bot:qa", "type": "question", "runId": null,
        "status": "queued", "next": "end_turn"
      }
    }],
    "excluded": [], "approvedWrites": [], "writes": [],
    "acceptance": {"expected": "pending", "reported": "pending"}
  }]
}
```

用真实持久化回执替换示例并一致地匿名化 ID。Worker 调用还需提供实际 `workerMode`。追问单列一个步骤，保留 `followUpTo`，并在同一范围内先列出原问题回执。丢失响应时记录 `receipt: null` 和原请求编号，明确遭拒才标为 `failure: "rejected"`。写入审批与实际写入分别按 Dispatch 记录。根据证据和最终答复独立标注 pending、completed、passed 或 failed。输出按执行器统计漏派、误派、选人、模式、复用、禁联、重复、未经批准的写入和验收偏差。严格模式下未知或不合格结果返回 1，格式错误返回 2。CI 使用固定样本和临时工作区，不调用真实订阅。

[真实模型场景](../scripts/manager-evaluation.mts)与离线 CI 共用临时工作区、虚构成员、主进程 MCP 服务和 SQLite 回执。经用户授权后，在本机已登录的 Codex CLI 上运行 `npm run eval:manager:codex`。任何被拒绝的工具调用都使场景不通过。派发失败的诊断只保留回合、已有派发数和固定字段名。单个场景最多运行 4 个模型回合，超出时保留脱敏轨迹并记为失败。可用 `npm run eval:manager:codex -- stages red-check` 只评测依赖编排与失败核验。场景 `follow-up` 要求在首次正式答复后只向原成员追问一次，验证两次回执的关联和顺序。`investigate` 提供完整的虚构文件位置、触发条件和请求日志。`rework` 首次仅给出不完整证据，评分必须同时看到退回、原任务带修正说明重试、新证据和再次验收，直接接受第一份报告判为失败。`independent` 只提出定位与独立复现目标，不指定拆分步骤、人数或工具。模型可以并行或按依赖安排。评分要求两次成功派发分别用于调查与核验，来自不同的原生会话，且负责人实际读取了两份带证据的回报。重复调查或只看一份回报都会失败。每个负责人回合使用临时只读会话，禁用外接应用、插件、Shell 和联网搜索，注入虚构目标及上轮结构化报告。只让真实模型扮演负责人，同事与执行者使用受控回报。评分检查实际收件人、动作、依赖顺序、验收记录、未完成项和模型报告的状态，不评价回复文风。在 CI 中拒绝运行在线入口。

`business` 只给客户投诉和目标，可选择调查或调查加独立验证。`unrelated` 要求识别自报通过但与目标无关的证据。`recall` 和 `restart` 在重启后分别检查读回已知答案和复用原 Worker 核查新样本。`--business-team` 对三个隔离角色只给出客户的业务问题，不规定分工步骤。命令及判定范围见[项目经理协议](manager-delegation.md#验证与升级)。

本轮同时对照 Orca 的[名录与 SOUL 专长](https://github.com/stablyai/orca/blob/7fab32b26ffb4bbc122b638f68690766f934a46d/src/shared/bot-roster.ts)、[回报合并](https://github.com/stablyai/orca/blob/7fab32b26ffb4bbc122b638f68690766f934a46d/src/main/runtime/orchestration/mailbox/structured-mail/structured-mail-coalesce.ts)、[按请求去重](https://github.com/stablyai/orca/blob/7fab32b26ffb4bbc122b638f68690766f934a46d/src/main/runtime/orchestration/db/bot-requests/bot-request-store.ts)及[真实客户端评测](https://github.com/stablyai/orca/blob/7fab32b26ffb4bbc122b638f68690766f934a46d/src/cli/bot-orchestration-eval/bot-orchestration-eval-conversation.ts)。

## 启动顺序

[工作区](../desktop/workspace.mts)先准备数据库、表结构和本地读模型。没有已保存的 Codex 账号时直接激活服务，新增账号仍经原生工具发现流程。有既有账号时，[账号启动检查](../desktop/account-startup.mts)和创建窗口并行，保留[本机程序定位和签名验证](../desktop/native.mts)。用户可以浏览历史、查找或先写草稿。

- 初始化期间，[窗口 IPC](../desktop/window-ipc.mts)只放行 `snapshot`、`readViews`、`readHistory`、`readPanel`、`findMessages`。其他操作和拖入附件等待初始化完成，随后核对窗口、主框架、页面代次、恢复及关闭状态。直接调用工作区命令的宿主也会等待写入就绪。等待中的发送尚未提交。
- 定位结果写回时逐条比较原账号 ID、身份和配置。只有绑定保持不变且路径变化的账号更新路径并清理旧的默认模型。没有替换路径时保持原记录。明确设置的 Bot 模型、凭据来源和线程保留。
- 定时调度、维护、同伴协作、Webhook、委派恢复、渠道连接和订阅检查在就绪后启用。初始化结束后提示窗口重读当前范围，补齐运行状态。签名检查期间退出会取消定位，延迟结果无法再改库。初始化失败时不释放排队的命令。
- 统计启动速度时区分首条本地记录可见、输入框可编辑、原生程序定位和服务激活完成。最后一项不包含账号重新登录或模型响应。

## 契约与边界

- [shared/contracts](../shared/contracts) 按账号、原生智能体、Bot、频道、定时任务等业务定义公开数据。保留原有 202 个业务命令，新加 4 个只读命令，共 206 个。窗口仍有 2 个请求和 3 类事件。运行时继续校验数据库、IPC、网络和外部文件输入。
- `src` 和 `shared` 禁止直接引用主进程及服务端实现，包括类型导入。`shared` 也不能引用界面。窗口专属 API 留在预加载和主进程。
- 只有 `main`、`window-ipc`、`window-commands` 和 `window-data` 可以直接引用完整的 `Workspace`。新增业务逻辑在相应领域内定义窄接口，由装配层传入。不要通过共享类型反向导入实现来推导公开回复。
- [构建检查](../scripts/check-architecture.mts) 用 TypeScript 的模块解析器检查导入、转导出、延迟加载和类型引用。所有生产模块分别检查运行时循环和包含类型边的循环。`desktop/queries` 通过注入的能力读取数据，运行时只直接引用同层模块、共享层和用于版本与游标的 `node:crypto`。服务间协议的例外在检查脚本中逐文件声明。
- [公开接口测试](../tests/public-contracts.test.mts) 在独立编译环境中检查共享命令，另有[参数与回复类型用例](../tests/types/public-contracts.mts)和[窗口查询类型用例](../tests/types/workspace-views.mts)。[渲染依赖检查](../scripts/check-renderer-load.mts) 会遍历生产构建里的所有功能块。

## 窗口按需读取

[查询契约](../shared/contracts/workspace-views.mts)注册在原有 `workspace:invoke` 上。窗口先注册变更监听器，再读目录和当前聊天。主进程在一次同步查询中完成版本采集、按 ID 选取记录、解码与装配。写入、授权和备份仍走原命令。备份从完整数据库导出，与窗口已读取的页数无关。

| 命令 | 读取范围 |
| --- | --- |
| [`readViews`](../desktop/queries/views.mts) | 导航目录、活动任务摘要、账号用量、Bot 预览、委派关系、当前聊天尾页与页外活动任务。首页跳过正文。首次读取还核对本机待恢复的草稿回执。 |
| [`readHistory`](../desktop/queries/history.mts) | 当前聊天的最新页、向前或向后翻页、指定消息或任务附近的页。区分已删除、游标失效和查询错误。 |
| [`findMessages`](../desktop/queries/panels.mts) | 工作区、会话或 Bot 范围的消息命中 ID。每次最多检查 512 条候选消息，允许批次间取消。标题与项目目录匹配继续由窗口处理。 |
| [`readPanel`](../desktop/queries/panels.mts) | 导航提问 ID 及摘要、来源与附件、Bot 运行记录、聊天预览、子智能体与侧聊。侧聊每次校验父会话、聊天、成员和账号，窗口切换绑定时丢弃旧结果。 |

[活动摘要](../desktop/queries/activity.mts)和[委派信息](../desktop/queries/delegations.mts)独立于展开的历史页。仅根据完整目录清理已删除的会话草稿。首条消息有摘要时核对 `draftDigest`，旧数据再比对文本、收件人和附件等信息。未读到完整目录、响应校验失败或读取未完成时保留草稿。草稿列表异常或超出一次 4,096 项上限时，用经过验证的旧快照核对全部草稿。

账号用量按原始账号和任务开始时间汇总，排除继承任务和侧聊。[日期边界](../shared/token-usage.mts)按本地日历计算今天、最近七天和本月。已结束的旧记录缺少开始时间时沿用创建时间。[数据库连接](../desktop/database.mts)注册仅供直接查询使用的 `boteam_time_ms`，沿用 `Date.parse` 解析本地时间、带时区的时间和旧格式。SQL 对每个有效账号返回一行，窗口无需接收逐条计量记录。这个函数随连接关闭，旧版本仍能打开原数据库。

### 高频查询和任务结束

每个[数据库连接](../desktop/database.mts)最多缓存 256 个预编译语句，每次执行重新绑定参数。`SELECT` 限 4,096 字符以内。参数允许数值、整数、空值及最多 512 字符的字符串。命名参数限普通对象，最多 32 个自有数据属性。二进制、长文本和带访问器的对象跳过缓存。

SQLite 可能保留上一次绑定的值。写入时只复用[五条固定语句](../desktop/turn-sql.mts)，分别更新会话时间、预留空回复、领取任务、记录开始时间和标记完成。只接受短标量参数。消息正文、任务配置和凭据写入，以及带 `RETURNING` 的语句始终单独编译。事务顺序、提交、回滚和持久化策略保持不变。

每轮结束后，[配额恢复](../desktop/usage-limit-runs.mts)最多探测 `usage_limit_runs` 的前 513 个键。记录不超过 512 条时，先读配额记录，再按主键核对任务。历史记录更多时由 SQLite 选择连接顺序。两条路径都只处理仍在等待配额的任务，按原规则排序，结果数量不设上限。该优化复用原表和索引。

## 增量更新和回退

[主进程](../desktop/main.mts) 在写入后通过 [workspaceFeed](../shared/workspace-updates.mts) 增加版本，合并通知。通知用于提示窗口读取变更，每个窗口都可以按自己的进度追赶。[事务层](../desktop/database.mts)在提交成功后才发布变更，回滚时丢弃待通知事件。直接创建 `Workspace` 的宿主可提供 `notifySection` 接收分区名，通过 `notifyChats` 接收会话 ID。仅提供 `notify` 的宿主继续收到无参数的刷新信号或回复对象。正文与工具事件分别保留最新值。各数据分区只记录最后一次变更的版本，读取时从与完整快照相同的数据源生成。

| 变更 | 内容与约束 |
| --- | --- |
| `replies` | 正文和工具事件各自合并。仅返回当前窗口已持有的目标，页外目标更新预览并使相关页失效，侧聊按需重读。 |
| `chatIds` | 记录发送、状态或交互等结构变化。影响当前聊天时重建当前范围，只影响其他聊天时替换目录和活动摘要。 |
| `chatFlags` | 合并置顶、未读和群聊评审未读标记。返回全部仍激活的标记，未出现的标记清除。 |
| `notifications` | 更新四项通知偏好。 |
| `composerSettings` | 更新当前会话的模型、推理强度、计划与权限设置列表。 |
| `installations` | 同步本机工具版本和更新任务状态。 |

1. [窗口同步器](../src/workspace/sync.ts)每窗最多一个同步读取和一个合并后的后续读取。请求带 `requestId` 和选择代次 `generation`。主进程按窗口记住上次发出的版本、聊天和可更新目标。未建立基线、版本缺口、未分类写入、时钟到期或范围变化时重读当前范围。记录按 512 项、估算 2 MiB、120 秒限制，单独保留有限的排序修订号。
2. [合并器](../src/workspace/viewState.ts)核对协议、请求、工作区实例、会话、代次、版本和数据结构。`reset` 替换整个窗口投影，`summary` 保留当前历史，`delta` 合并局部变化。迟到响应丢弃。合并失败先重读当前范围，再失败才尝试经过验证的 V1 全量读取。读取错误保留有效数据，禁止重放写操作。
3. 主进程给支持版本确认的预加载桥返回提交版本。100 毫秒内若常规通知未让窗口读到该版本，桥再提示一次。窗口恢复焦点、变为可见或系统唤醒时校正版本。可见窗口每 30 秒检查一次，稳定的默认模式只返回无变更的版本。另按[最近到期时间](../desktop/queries/versions.mts)更新跨日用量、额度、配对、订阅、建议和事项。
4. 新增分区需同时修改[分区协议与合并规则](../shared/workspace-sections.mts)、[数据读取](../desktop/workspace-snapshot.mts)、写入后的通知以及[快照等价测试](../tests/workspace-sections.test.mts)。无法精确分类的写入使用无参数 `notify()`，保守重读当前投影。
5. 原来的 `snapshot()` 和 `snapshot({since, sections: true})` 保持可用。V1 在结构变化或距上次重置至少 5 秒后的首次变更允许完整读取。旧宿主仅传 `since` 时，若有分区变化会收到完整快照。

### 诊断与回退

在需要诊断的窗口开发者工具设置 `sessionStorage.setItem("boteam:workspace-mode", "views")` 并重载窗口。单窗设置优先于 `localStorage` 中的同名默认值。临时诊断结束后用 `sessionStorage.removeItem("boteam:workspace-mode")` 清除并重载。重载会中断未提交的表单，操作前先保存编辑内容。

| 模式 | 行为 |
| --- | --- |
| `scoped` | 默认值。首次读取窗口投影，随后带版本拉取变化。 |
| `views` | 每次刷新重读窗口投影，停用范围增量。 |
| `compare` | 在显式诊断时再读旧快照，核对同版本的可见结果。两次读取跨越写入就跳过该样本，发现不一致则切换到 V1。 |
| `v1` | 当前窗口使用旧快照和旧增量协议。其他窗口可继续使用新协议。 |

停用新读法不需要删表或重建索引。若需回退程序，先关闭所有使用该目录的进程，保留工作区备份，再使用 `fd334c19` 构建。避免两个版本同时写入同一用户目录。

## 长会话的阅读方式

历史正文保留在 SQLite。普通聊天按物理顺序，含终端补录的历史按 `message_timeline` 的 `position, atPosition, arrival` 排序。游标绑定工作区实例、会话、排序规则、顺序修订号和边界消息 ID。先取键，再批量补齐正文、引用、相关任务与附件。局部查询通过已有的 `messages_with_anchor` 索引检查补录，最多探测 512 条。能确认当前聊天没有补录时直接按物理顺序取键，探测达到上限时保守地用时间线视图排序。页面优先取 224 条消息，在提问边界最多扩展到 256 条，较短历史一次取完。可变正文、分段和事件按约 320 KiB 控制，单条超大消息、引用或页外审批可能使响应超过预算，保留完整内容。

对话约每 32 条消息分组，优先在用户提问前切分，连续没有用户消息时单组最多 64 条。8 组以内完整显示，超过时先显示最近 7 组，同时保留进行中的回复与表单。

- [阅读窗口](../src/history/window.ts)按需读取邻页。无选区、编辑或显式展开时保留尾页及最多三张额外页面。前插以第一条可见消息为锚点补偿滚动。编辑和待审批表单按消息或请求 ID 保留。
- 若分页期间有提交改变顺序，主进程会拒绝旧游标。窗口保留上一次完整的阅读范围，主动请求增量校正。只有拿到新的历史版本才从新尾页重新展开。并发插入不会拼接半套旧页和半套新页，无需重复发送或再次点击“显示全部消息”。切换工作区、取消或另行跳转时终止旧请求。定位目标已删除或响应不完整时会提示错误。
- 导航按批取得提问 ID。超过 1,024 轮时只挂载视口附近、首尾和交互中的标记，按需读取提问与回答摘要。鼠标移动或导航项出现在光标下时都可触发预览，触屏拖动和键盘跳转单独处理。`⌘F` 或 `Ctrl+F` 根据完整消息正文查找，Enter 跳到较早结果，Shift+Enter 跳回较新结果。`⌘K` 或 `Ctrl+K` 可跨会话查找。仍未挂载的目标会先显示，再滚动定位。
- 查找按消息计数，支持常见 Markdown 标记。需要对整段历史使用浏览器原生查找、整页选择或连续阅读时，打开查找栏并选择“显示全部消息”。完整展开后从第一条消息开始分组，追加时保留已有组的键。重新校验历史时，在同一工作区和聊天内核对范围、引用、交互与各条内容。只更新游标时保留内容相同的旧行。消息行只接收显示需要的账号字段，更新可执行文件位置不会重建全部历史。登录状态、成员、委派和正文变化仍会更新。输入框与操作命令始终使用最新工作区。完整展开会增加 CPU 和内存用量。
- [附件预览](../src/AttachmentPreview.tsx) 在靠近视口时请求缩略图。常见图片后缀仅用于预留位置，文件内容由主进程核实。
- [草稿处理](../src/workspace/drafts.ts)、[访问历史](../src/workspace/navigation.ts) 和[窗口状态](../src/workspace/useWorkspace.ts) 分开管理。已删除或归档的会话按完整工作区状态处理。

## 复验

在 Node.js 24 环境中先执行 `npm ci`。`npm run check` 依次运行生产构建、渲染依赖检查和离线测试。[GitHub Actions 工作流](../.github/workflows/check.yml) 在分支推送、拉取请求、版本标签和手动触发时，用两台 macOS 运行器并行执行代码检查和离线桌面验收。桌面用例在独立图形会话中逐个运行。安装包的构建和验收只需读取权限，写入权限仅限于创建[发布草稿](releasing.md#github-actions)的独立任务。

```sh
npm run check
npm run verify:ui
node scripts/verify-streaming-ui.mts 5000 --history
node scripts/verify-streaming-ui.mts 600 --all
node scripts/verify-streaming-ui.mts 600 --rich
node scripts/verify-streaming-ui.mts 5000 --profile
npm run bench:workspace
npm run bench:views -- 30
npm run bench:ipc -- 30
npm run bench:ipc -- 30 --windows
npm run bench:ipc -- 30 --startup
npm run bench:writes -- 100
```

`--history` 覆盖未挂载消息、键盘导航、跨页复制、长正文定位、发送、原生问题和双窗口置顶。`--all` 从流式回复开始前展开完整历史，检查原有行为。`--rich` 为每轮添加一张本地 PNG，每 8 轮添加一条长回复。`--profile` 单独测量主进程快照、窗口调用和展开前后的 JavaScript 堆大小。计时范围和对照结果见[性能记录](performance.md)。

`BOTEAM_STREAM_SAMPLES=30 node scripts/verify-streaming-ui.mts 5000 --history` 会另外输出逐次计时，工具和文字各预热两次、正式采样 30 次。`bench:views` 直接运行 TypeScript。`bench:ipc` 使用最新生产构建，需要先运行 `npm run build`。`--windows` 重复切换同一个窗口，`--startup` 每个样本使用全新的进程和配置目录，并在输入后检查启动完成时的草稿。`bench:writes` 使用本地适配器，包含真实 SQLite 提交，不包含网络和模型耗时。
