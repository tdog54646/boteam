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

## 主动委派与群内接力

- **入口与限制**。[输入框](../src/composer/input.ts)和[主进程](../desktop/turns/message-input.mts)共用[点名与限制规则](../shared/member-addressing.mts)。主进程使用当前输入原文和绑定 ID 复核，在添加注释、附件和历史之前决定收件人与操作。只有本地用户请求可开启新的自动协作。定时任务、渠道、受邀成员、侧聊、原生命令、目标、插件和事项等入口不获得新的主动权限。
- **正式请求**。[私聊](../desktop/bot-delegations.mts)和[群聊](../desktop/group-reviews.mts)通过同一个 [MCP 工具](../desktop/adapters/group-review-tool.mts)提供名单。用户指定的 ID、模式和原生智能体优先。模型按公开职责、已有项目目录关联和可用性选人，提交时再次核验成员、账号、权限与请求范围。任务离开队列时复核当前账号和执行权限。项目匹配只是一条选人提示，接单者仍使用自己获准的会话与目录。接管以接收者的身份核验作为确认。上级只在下级终结后续办一次。
- **群内接力**。[发布回复](../desktop/turns/replies.mts)时检查最后一次工具之后的有效最终段。[接力模块](../desktop/group-relays.mts)按全群名字消歧，在同一事务标记来源回合已处理，保存各次点名的位置和新任务，提交后进入成员队列。零接收人也会留下判定。接力直接引用公开回复，重启沿用原预约。
- **防止循环**。[协作记录](../desktop/collaboration.mts)以 `collaboration_roots` 保存用户约束、当前负责人、接管次数、自动联系数和停止标记。`collaboration_turns` 关联原生任务、上级、成员和接力深度。按根和成员建立唯一索引，只有结果回送排除在索引外。停止先封闭整条链，再中断任务并释放审批和工作目录。回执沿用原派工关系，额度续跑和重启都不能重新派一份。
- **升级与回退**。启动时增建协作表、Worker 表和索引，旧群派工补可空的 `purpose` 来区分咨询、接管，原有 `task` 和 `review` 保持原义。旧配置缺少开关时均关闭，旧记录不补算历史接力。便携备份保留经校验的个人和群设置，按既有规则不迁移可执行派工关系和接力队列。需要回退行为时关闭开关，等已接单的工作完成或停止整条链。切回旧版本前先备份，旧版无法识别新协作状态。

协议参考 Orca 固定版本的[跨 Bot 请求](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/bots/requests/bot-request-policy.ts#L87-L133)、[点名解析](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/shared/bots/groups/bot-group-mentions.ts#L200-L228)和[群内投递](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/bots/groups/bot-group-mention-handoffs.ts#L22-L131)。根级成员去重、2 次接管、3 次接力、每条 3 人和全链 8 次新增动作是 BoTeam 的限制。

### 受管 Worker

一次用户请求对应一个 Run，沿用 `collaboration_roots`。一个协调回合最多登记一个 `worker_batches` 批次，每个 `worker_jobs` 是有稳定编号的逻辑任务。每次实际执行、续办、上级答疑和最终汇总都各有一个原生 `tasks.id`，由 `worker_dispatches` 记录与逻辑任务的关联。`worker_sessions` 保存可核验的执行会话，`worker_allocations` 记录创建 Git 工作树时锁定的提交，`worker_events` 记录尝试和报告。供应商原生子智能体仍走原来的活动记录。

1. [用户意图](../shared/worker-intent.mts)和[授权检查](../desktop/workers/access.mts)决定是否提供 `worker_plan`。主动模式由唯一负责人判断是否需要 Worker。普通智能体只在用户明确要求时获得工具。执行器默认继承授权账号。续办限同一聊天、负责人、项目、账号、原生线程和任务模式。有 PR、Issue 或事项编号时按会话首次登记的工作编号过滤。停止、失败或未交付的前次执行不能给追加任务放行。指定本机工具时核对对应账号，指定群评审时核对成员和只读能力。身份、目录、父级、层数和预算由主进程决定。
2. [计划解析](../desktop/workers/plan.mts)按本批 key 校验依赖图。允许前向引用，拒绝环路、缺失依赖、重复步骤、歧义产物和不合法的写入。[登记](../desktop/workers/admission.mts)在一个事务里检查祖先、当前负责人和剩余额度，再保存整个计划。相同工具调用返回原编号。先前已派给 Bot 的回合不能再提交 Worker 批次，反向也一样。
3. [调度器](../desktop/workers/runner.mts)在原回合结束后推进。只有全部依赖成功的步骤才能[认领](../desktop/workers/dispatch.mts)。SQLite 事务内保存尝试、原生任务、回复和当前占用者，提交后进入原有会话队列。等待的父级释放名额，子级全部结束后按原会话续办。一个 Run 最深 4 层，同时执行 1 至 4 项，每项最多两次答疑。仅启动前的临时系统资源错误允许重试一次，重试也消耗预算。用完额度仍可回报和汇总。
4. [目录与产物](../desktop/workers/directory.mts)核对真实路径和文件系统身份。新的 Git 写任务独立建树，工作树保留给用户核对。依赖核验通过 `artifactFrom` 绑定实际目录，跨轮盲审通过 `reviewOf` 绑定已交付的逻辑任务。检查前后比对提交、索引、跟踪文件差异和未跟踪文件内容，Git 忽略的文件不在指纹内。非 Git 目录遍历文件，超出检查范围时报错。核验失败不会发布成功回执。
5. [回报工具](../desktop/workers/tools.mts)匹配逻辑任务、当前尝试、账号、原生线程和工作目录。`status` 被动记录，`ask` 和 `worker_answer` 绑定提问编号，`escalation` 表示阻塞。只有有效的 `worker_done` 和正常退出组合才能交付成功。模型正文不会代替回报。直属创建者失去会话时，上级答疑和未能转达的结果回到同一 Run 的有效协调者。接管方的计划汇总完成后才唤醒之前的负责人。
6. [历史视图](../desktop/workers/views.mts)仅载入页面内协调者的步骤。工作回合与内部答疑用 `workerInternal` 标明，聊天分支和私聊历史重放不把内部交流发给新成员。重启时比对原始计划、工作目录、原生线程、执行设置、提示和期限，只补投没有开始执行的预约。便携备份只保留消息、任务、用量历史和经校验的设置，不迁移受管执行会话、工作树、可恢复的依赖图或队列。版本回退前先结算或停止全部协作，保留当前数据库和独立工作树。旧版本不具备恢复这些任务的能力。

对照 Orca 的[执行器与工作区选择](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/cli/skills/guides/orchestration.md#L56-L85)、[嵌套层数](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/dispatch-creator-evaluation.ts#L95-L115)、[任务认领](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/tasks/task-start-claim.ts#L16-L58)、[依赖解锁](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/db/tasks/task-store.ts#L202-L229)、[报告协议](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/workers/launch/worker-dispatch-preamble.ts#L140-L185)与[回报去向](https://github.com/stablyai/orca/blob/3ff412733e22b2d1b4b7d620af4b38dd36654fab/src/main/runtime/orchestration/workers/reports/dispatch-report-mailbox.ts#L25-L45)。BoTeam 通过本机适配器的临时 MCP 桥执行，用本地 SQLite 完成事务、恢复和限流。Orca 建议的约 4 个并行任务在这里是可配置的硬上限。

离线回归可运行 `node --test tests/worker-plan.test.mts tests/managed-workers.test.mts tests/worker-bridge.test.mts`。构建后用 `node scripts/verify-composer-ui.mts` 检查群首轮、独立复核、并发设置与历史详情。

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
