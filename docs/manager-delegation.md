# 项目经理的委派、跟进与验收

在支持本机 MCP 的 Bot 上开启主动委派。模型负责拆分、选人、协调和判断证据是否充分。主进程核实收件人、权限、依赖、预算和真实回执。[使用说明](guide.zh-CN.md#主动委派和群内自动接力)涵盖群设置和发送示例。

## 从请求到交付

| 阶段 | 模型可以决定什么 | 主机保证什么 |
| --- | --- | --- |
| P6.1 判断需求 | 直接回答、咨询、移交或分工 | 开放式问题保留工具。禁联、亲自处理、只读、禁止 Worker 和串行等明确限制仍受检查，文字不授予写权限 |
| P6.2 首轮与接力 | 按上下文理解正文中的成员，决定何时联系 | 输入框和主进程共用首轮规则。接力只读取公开最终段，排除已联系成员、内部回报、进度与代码引用 |
| P6.3 选择与续办 | 查 `bot_list`、`bot_chats`、`agent_list`、`bot_work_list`，比较 SOUL 专长、关联服务、项目和已有工作 | 首轮 `currentWork` 最多给出四个当前聊天和项目中可续办的地址，排除原生历史、任务正文及结果。每次执行重新检查范围与账号绑定 |
| P6.4 事项 | 建立或复用一个事项，用 `itemId` 关联计划与派发，核实后结案 | 新建计划、派发、续办、返工和事项关联按各自的工具调用原子保存。原负责人回报时只恢复本聊天事项权限 |
| P6.5 持续跟进 | 逐步派发，或选定按依赖启动的只读步骤。必要时记录暂停原因 | 主进程只调度明确指定且已就绪的步骤。汇总漏掉已就绪或待验收任务时有限次提醒 |
| P6.6 PR | 登记、查询或取消单次等待，决定是否请求修复、换版本复检或交还用户 | 主机读取受限 GitHub 状态，不把外部评论正文交给模型。每次等待只结算一次，绑定原授权和期限 |
| P6.7 验收 | 按报告逐项接受或退回，决定是否继续下游 | 通过前核对最新已验证报告的读取记录、版本和证据索引，失败、无法确认、缺项或过期均不自动放行 |
| P6.8 验证 | 用真实角色在隔离样本中协调 | CI 以同一 MCP 服务和 SQLite 记录做离线回放。在线评测必须另行授权并明确启动 |

## 关键调用

1. 用 `bot_item` 的 `list`、`get` 或 `create` 核对目标与 `doneMeans`。用 `orchestration_run_create({objective, itemId})` 绑定计划。直接使用 `orchestration_worker_start({spec, itemId})` 新建的隐式计划也会继承事项。给已有未绑定计划的单次派发传 `itemId` 时，只关联该次工作及其后续。可用 `bot_item` 的 `link` 补录 `dispatch:ID`、`owner/repo#123` 或 PR 链接。
2. 同一工作优先通过 `orchestration_send({to: "dispatch:ID", body})` 续办。可以用原始编号、关联的 PR 编号或事项编号找到它。一般续办创建关联的新任务。向已退回的最新派发发送具体补证要求时，沿用原任务和验收条件。也可用 `orchestration_worker_start({taskId, retryOf, changed})` 重新派发。对已指定编号的相同工作，另开独立调查或实施时用 `freshReason` 说明差异。复核产物须使用全新只读会话和正确的 `artifactFrom`。
3. 用 `orchestration_task_create` 登记依赖和标准。先建任务本身不会启动它。主机接收 `orchestration_run_start({runId, steps: [{taskId, mode}]})` 后，在经核实的协调回合收尾时启动已就绪的调查、验证或评审。写入单独派发且须审批。用 `orchestration_run_pause({runId, reason})` 暂停后续调度，保留在途工作。跨请求重绑计划后须重新选择步骤。
4. 汇总遗漏就绪或待验收工作时，用同一线程请求负责人作决定。同一组任务、状态、派发只提醒一次，每条根请求最多三次。私有进度和收尾提醒不能代替公开邀请。正式咨询、接力和 Worker 共用根请求的八个名额。自动重试和续办也计数。相同条件下连续两份相同结果会阻止原样重复派发，换请求编号或另开同类会话不会重置预算。
5. 单一验收标准用 `acceptance`。多个标准用 `requirements`，最多 16 项，Worker 应返回 `verification` 和有序的 `evidence`。先调用 `orchestration_worker_read`，随后以最新派发编号调用 `orchestration_task_review`。每个 `checks` 条目提供从 1 开始的 `criterion` 和 `evidenceIndex`，并填写 `reason`。同一份证据不能重复使用。缺少依据时用 `rework` 并指出缺口。结构校验无法判断报告是否真实或解释是否合理。
6. 用 `orchestration_run_check` 检查本次计划。再读取事项最新版本，核对交付、PR 和 `doneMeans`，记录结果并显式更新状态。用户仍可手动处理事项。没有声明验收条件的一般调查保留成功结算语义。

## PR 等待

`automations_watch_pr({itemId, dispatchId, pr, minutes, requestId})` 需要原负责人、可续办的最新成功派发、同聊天未关闭事项和已启用的唯一 GitHub 连接。时间和请求编号可以省略。新注册应用申请读取检查、提交状态和内容，现有应用可能需要在 GitHub 上补权限。[GitHub App 权限](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)及[提交的检查汇总](https://docs.github.com/en/graphql/reference/commits)说明了相关数据。

- 获得等待回执后立即结束回合。用 `automations_watch_list` 看记录，用 `automations_watch_cancel({watchId})` 取消。应用运行时约每分钟查询一次，默认最多两小时，并为原请求回报预留一分钟。连续三次未得到可用状态时报告无法确认。
- 持久化事件只保留 PR 引用、提交、检查与评审状态、讨论摘要指纹及主机关联。连接器只读 GitHub，不发送评论、不执行推送或合并。发现非预期提交变化时暂停该事项的自动修复并交还用户确认。草稿期间不因检查失败唤醒。
- 失败、冲突或阻塞评审后由负责人判断是否请原 Worker 处理。没有新提交时禁止重复登记失败版本。自动修复最多两轮，同一请求的同一事项和 PR 最多六次等待。明确通过或合并才允许把已跟踪的 PR 当作已通过。超时、取消或无权核验均不能证明已通过。
- 重启按原授权、聊天、目录、事项版本和账号复核等待。项目或凭据被替换、用户停止或修改事项时，不采信迟到的网络响应。没有运行程序期间不查询，重新启动后以实际可见状态为准。

## 验证与升级

`npm run test:manager` 在 [GitHub Actions](../.github/workflows/check.yml) 和本机使用临时数据库、虚构成员、模拟 GitHub 和真实 MCP 工具。随后运行 `npm run check`。桌面预览、接力、分阶段验收和重载由 `npm run verify:ui` 检查。

获准使用真实的本机 Codex 订阅后，可用 `npm run eval:manager:codex` 运行九个负责人场景。用 `npm run eval:manager:codex -- --team LEAD WORKER REVIEWER` 指定三个不同的可用模型 ID，运行[独立角色评测](../scripts/manager-team-evaluation.mts)。调查者与复核者分别获得不同的虚构样本。按真实依赖顺序、不同原生会话、两次验收、两份证据和事项关闭情况评分。仅保留脱敏调用摘要。CI 禁用在线入口。

启动时按需创建关联表和索引。旧派发、旧验收记录及未绑定计划继续可读。旧记录不补造证据或等待。便携备份沿用原有边界，不恢复可执行队列和授权。回退前取消等待、停止在途工作并备份。旧版本不能消费新跟进记录。

本次以 Orca 固定版本 [1ed13f4d](https://github.com/stablyai/orca/commit/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15) 的[负责人规则](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/main/bots/turns/bot-preamble.ts)、[当前工作提示](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/main/bots/work/bot-work-turn-note.ts)、[事项关联](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/main/runtime/rpc/methods/orchestration/messaging/worker-follow-up-item.ts)、[计划协调](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/main/runtime/orchestration/coordinator/coordinator.ts)、[单次 PR 等待](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/cli/automations/automation-watch-pr.ts)和[事件策略](https://github.com/stablyai/orca/blob/1ed13f4d1afb314cd9cb73b65c19e8bcf96bfd15/src/main/bots/automations/bot-pr-watch-policy.ts)为参照。BoTeam 沿用本机 MCP、当前可授权成员与项目范围。配对远程主机、服务租户身份和长驻 GitHub Webhook 不在本协议范围内。
