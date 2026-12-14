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

## 契约与边界

- [shared/contracts](../shared/contracts) 按账号、原生智能体、Bot、频道、定时任务等业务定义公开数据。现有 202 个业务命令、2 个窗口请求和 3 个事件保留原入口。运行时继续校验数据库、IPC、网络和外部文件输入。
- `src` 和 `shared` 禁止直接引用主进程及服务端实现，包括类型导入。`shared` 也不能引用界面。窗口专属 API 留在预加载和主进程。
- 只有应用启动、窗口处理、工作区分发和快照装配层可以引用完整的 `Workspace`。新增业务逻辑在相应领域内定义窄接口，由装配层传入。不要通过共享类型反向导入实现来推导公开回复。
- [构建检查](../scripts/check-architecture.mts) 用 TypeScript 的模块解析器检查导入、转导出、延迟加载和类型引用。禁止生产代码的运行时循环。共享层、界面和受检查的底层模块还检查类型循环。服务间协议的例外在检查脚本中逐文件声明。
- [公开接口测试](../tests/public-contracts.test.mjs) 在独立编译环境中检查共享命令，另有[参数与回复类型用例](../tests/types/public-contracts.mts)。[渲染依赖检查](../scripts/check-renderer-load.mjs) 会遍历生产构建里的所有功能块。

## 增量更新和回退

[主进程](../desktop/main.mts) 在写入后通过 [workspaceFeed](../shared/workspace-updates.mts) 增加版本，合并通知。通知用于提示窗口读取变更，每个窗口都可以按自己的进度追赶。直接创建 `Workspace` 的宿主可提供 `notifySection` 接收分区名。仅提供 `notify` 的宿主继续收到无参数的刷新信号或回复对象。正文与工具事件分别保留最新值。各数据分区只记录最后一次变更的版本，读取时从与完整快照相同的数据源生成。

| 变更 | 内容与约束 |
| --- | --- |
| `replies` | 替换对应 Bot 回复的正文和分段，或运行中任务的工具事件。支持主对话和侧聊。 |
| `chatFlags` | 合并置顶、未读和群聊评审未读标记。返回全部仍激活的标记，未出现的标记清除。 |
| `notifications` | 更新四项通知偏好。 |
| `composerSettings` | 更新当前会话的模型、推理强度、计划与权限设置列表。 |
| `installations` | 同步本机工具版本和更新任务状态。 |

1. 首次调用 `snapshot()` 读取完整数据。后续窗口调用 `snapshot({ since, sections: true })`。旧调用方只传 `since` 时仍可接收原有回复增量，遇到新分区变更会收到完整快照。
2. [窗口同步器](../src/workspace/sync.ts) 每次只执行一次读取，期间收到的通知合并到后续读取。每批先在未发布状态上应用，复用未变更的行和数组。监听器返回 `undefined`，避免预加载桥再次复制整个工作区。
3. 遇到新增或删除、结构变化、无可用历史版本，或距上次重置至少 5 秒后的第一次变更，主进程返回完整快照，重新计算随时间变化的字段。增量缺少目标、版本不符或局部数据不合规时，窗口主动获取完整快照。完整读取失败保留现有状态和草稿。
4. 新增分区需同时修改[分区协议与合并规则](../shared/workspace-sections.mts)、[数据读取](../desktop/workspace-snapshot.mts)、写入后的通知以及[快照等价测试](../tests/workspace-sections.test.mjs)。涉及其他表的触发器也要覆盖。无法保证等价的写入使用无参数 `notify()`。

## 长会话的阅读方式

完整历史保留在窗口数据里。首次打开只减少创建的界面节点。对话约每 32 条消息分组，优先在用户提问前切分，连续没有用户消息时单组最多 64 条。8 组以内完整显示，超过时先显示最近 7 组，同时保留进行中的回复与表单。

- 接近上、下边缘时补入相邻组。前插以第一条可见消息为锚点补偿滚动。连续阅读时保留已展开的组，远距离跳转时可换到目标区间。编辑或跨消息选择时扩展现有区间。
- 导航保留完整提问索引。`⌘F` 或 `Ctrl+F` 根据完整消息正文查找，Enter 跳到较早结果，Shift+Enter 跳回较新结果。`⌘K` 或 `Ctrl+K` 可跨会话查找。仍未挂载的目标会先显示，再滚动定位。
- 查找按消息计数，支持常见 Markdown 标记。需要对整段历史使用浏览器原生查找、整页选择或连续阅读时，打开查找栏并选择“显示全部消息”。这会增加 CPU 和内存用量。
- [附件预览](../src/AttachmentPreview.tsx) 在靠近视口时请求缩略图。常见图片后缀仅用于预留位置，文件内容由主进程核实。
- [草稿处理](../src/workspace/drafts.ts)、[访问历史](../src/workspace/navigation.ts) 和[窗口状态](../src/workspace/useWorkspace.ts) 分开管理。已删除或归档的会话按完整工作区状态处理。

## 复验

在 Node.js 24 环境中先执行 `npm ci`。`npm run check` 依次运行生产构建、渲染依赖检查和离线测试。[GitHub Actions 工作流](../.github/workflows/check.yml) 在拉取请求和手动触发时运行同一条命令，只申请读取仓库内容的权限。桌面用例使用临时工作区，需要可用的图形会话，逐组串行运行。

```sh
npm run check
npm run verify:ui
node scripts/verify-streaming-ui.mjs 5000 --history
node scripts/verify-streaming-ui.mjs 600 --all
node scripts/verify-streaming-ui.mjs 600 --rich
node scripts/verify-streaming-ui.mjs 5000 --profile
npm run bench:workspace
```

`--history` 覆盖未挂载消息、键盘导航、跨页复制、长正文定位、发送、原生问题和双窗口置顶。`--all` 从流式回复开始前展开完整历史，检查原有行为。`--rich` 为每轮添加一张本地 PNG，每 8 轮添加一条长回复。`--profile` 单独测量主进程快照、窗口调用和展开前后的 JavaScript 堆大小。计时范围和对照结果见[性能记录](performance.md)。

要单独停用分区增量，调用方可省略 `sections`。要验证完整同步，直接请求无参数快照。若需回退整个客户端，先关闭使用同一目录的所有窗口，保留工作区备份，再使用重构前的 `f180b1a` 构建。不要让两个版本同时写同一个用户目录。
