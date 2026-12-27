# BoTeam 开发规则

本文件适用于整个仓库。BoTeam 是本地优先的 Electron 桌面应用。React 窗口通过预加载桥调用主进程，主进程管理 SQLite、文件、终端和智能体。Slack 托管服务和 Claude 网关独立部署。

## 开始工作

- 先确认当前目录和 `git status --short --branch`。BoTeam 项目群的开发成员从 `HEAD` 创建工作树，源目录未提交的改动不会自动带入。只改任务涉及的内容，保留用户及其他 Agent 在同一文件中的修改。未经授权不要清理工作树、回滚他人改动、提交或推送。
- 查找代码优先用 `codebase-memory-mcp`。用 `search_graph` 定位符号、`trace_path` 查调用关系、`get_code_snippet` 读实现，复杂关系和架构概览分别用 `query_graph`、`get_architecture`。查字面量、配置、文档或图谱不可用、覆盖不足时，用 `rg` 和源文件核实。
- 从仓库根目录运行命令。使用 Node.js 24 和 npm，首次安装或需要按锁文件重建依赖时运行 `npm ci`。依赖变更同步更新 `package-lock.json`，核对第三方许可。不要手改 `dist/`、`release/` 或 `node_modules/` 来修复源码问题。
- 沿用相邻代码风格。界面用 `.ts` / `.tsx`，Node 脚本和测试用 `.mts`，需要 CommonJS 时用 `.cts`。相对导入写源码扩展名，纯类型用 `import type`。保持 [TypeScript 严格检查](tsconfig.json)，不要用 `any`、双重断言或关闭检查来掩盖错误。

## 生产代码的依赖边界

[架构检查](scripts/check-architecture.mts)同时检查运行时依赖和类型依赖。禁止循环引用，包括类型引用、转导出和动态导入。下表中的目录限制针对仓库内的依赖。

| 位置 | 允许的依赖与职责 |
| --- | --- |
| `src/` | 仅依赖自身和 `shared/`。通过 `window.boteam` 调用桌面功能。 |
| `shared/` | 仅依赖自身。放跨端契约和纯逻辑，禁止从主进程实现反推公开类型。 |
| `desktop/` | 依赖自身和 `shared/`。对服务代码的引用限于架构检查中逐文件列出的例外。 |
| `desktop/queries/` | 运行时只引用本目录和 `shared/`，数据库等能力由调用方注入。Node 内置模块仅允许 `node:crypto`，禁止加载 Electron。 |
| `services/` | [Slack 托管](services/README.md)与 [Claude 网关](services/claude-gateway/README.md)各自独立，禁止互引或依赖桌面端和 `shared/`。 |

- `src/` 和 `shared/` 不得在运行时加载 Node 内置模块或 Electron。沙箱[预加载脚本](desktop/preload.cts)运行时只加载 Electron。桌面打包涉及的 `import()`、`require()` 必须使用[字面量路径](scripts/runtime-files.mts)。
- 生产代码中，只有 `desktop/` 下的 `main.mts`、`window-ipc.mts`、`window-commands.mts`、`window-data.mts` 可直接依赖 [workspace.mts](desktop/workspace.mts)。业务模块声明最小依赖接口，由装配层注入所需能力。

## 新增或修改 IPC 命令

1. 在 [shared/contracts/](shared/contracts/) 定义公开数据结构，在对应领域命令表声明参数和回复，由 [shared/ipc.mts](shared/ipc.mts) 汇总。转发请求时用 `CommandRequest` 保持命令名与参数配对。
2. 工作区业务接入 [workspace-commands.mts](desktop/workspace-commands.mts)，涉及窗口、对话框或系统权限的操作接入 [window-commands.mts](desktop/window-commands.mts)。窗口协议变更同步更新 `WindowRequests`、`WindowEvents` 中的相关项及预加载桥。
3. 保留 [IPC 入口](desktop/window-ipc.mts)对发送窗口、主框架、页面来源和恢复状态的检查。写操作等待初始化完成后重新确认页面仍有效。主进程校验参数、身份、权限与当前业务状态，不能依赖界面禁用按钮或类型声明。
4. 在 [tests/types/commands.mts](tests/types/commands.mts) 覆盖应接受和应拒绝的调用，为实现补充成功、失败和资源清理测试。更改公开类型时核对[契约兼容性](tests/public-contracts.test.mts)。详见 [TypeScript 开发指南](docs/typescript.md)。

## 必须保留的行为

- **整批消息和任务在同一 SQLite 事务中保存**，仅在[提交成功](desktop/turns/submission.mts)后启动原生工具、通知窗口。保持同一会话成员的原生线程顺序。将仍会访问数据库的异步操作纳入关闭流程，取消或关闭后拒绝迟到的审批与写回。
- **每个窗口只由[同步器](src/workspace/sync.ts)调用 `readViews`**。其他组件按需用 `readHistory`、`findMessages`、`readPanel`。未加载的消息不能当作已删除。丢弃过期响应，版本或游标失效时重新读取，禁止重放写操作。翻页和刷新要保留草稿、选区和滚动位置。
- **读取旧数据和外部输入时做运行时校验**，涵盖数据库记录、备份、文件和网络响应。变更持久化格式时用旧版样本验证升级、重启和备份恢复，说明兼容范围与回退办法。禁止用清库或重建用户目录解决兼容问题。
- **供应商协议留在适配器内**。原生工具遵循 [AgentAdapter](desktop/adapters/types.mts)，渠道遵循 [ChannelContext 和 ChannelEvent](desktop/channels/types.mts)。保留账号、会话、频道和工作区授权边界。禁止将[主人私聊记忆](docs/bot-workbench.md)带入群聊、频道或受邀任务。
- **界面保持[按需加载](scripts/check-renderer-load.mts)**，首页不预载会话、设置或终端，普通会话不预载文档预览和 KaTeX。新增文案沿用 [useLanguage](src/preferences.tsx) 的中英文写法，检查深浅主题和字体缩放。
- **左侧主导航要区分悬停和选中**。悬停或聚焦时保留线框，仅当前页（`aria-current="page"`）用 `currentColor` 填充图标，随深浅主题切换。只改按钮前景和底色会让选中态看起来像悬停。Lucide 的 `Blocks` 有三个方块共用一条路径，整体填色会丢失分隔线，见[插件图标的独立实心方块](src/WorkspaceNavigation.tsx)。改动后用[插件桌面验收](scripts/verify-plugins.mts)核对悬停、选中、切走和深色模式。固定插件排在频道下方，图标要在 [NavigationIcon.tsx](src/plugins/NavigationIcon.tsx) 同时定义线框和独立的实心轮廓。打开固定插件时只高亮该入口，改动后用[编辑器桌面验收](scripts/verify-editors.mts)检查固定、切换、重启和撤销。
- **左侧导航气泡不能被插件画布遮挡**。在 macOS 上，插件的 `WebContentsView` 位于宿主网页上方。只提高 CSS 的 `z-index` 或把气泡移到 `document.body`，仍会在画布边界截断「首页」等提示。
  - 新增插件面板时沿用[主导航](src/WorkspaceNavigation.tsx)的 `panelKey` 和 [NavigationHint](src/NavigationHint.tsx)。普通页面使用 DOM 气泡，原生面板通过 `pluginNavigationHint` 交给[所属窗口的提示层](desktop/plugins/navigation-hint.mts)绘制。只在当前窗口内置顶，保持鼠标穿透、不抢焦点，不要给应用设置全局 `alwaysOnTop`。
  - 未激活的窗口等到激活后再显示。移出、按 Esc、窗口失焦或面板关闭时，清理气泡和待显示的监听器。焦点在编辑器时，Esc 由[插件视图](desktop/plugins/views.mts)处理。
  - 构建后运行 [`node scripts/verify-editors.mts`](scripts/verify-editors.mts)，在新插件中也悬停「首页」和固定入口，检查深浅主题及双窗口切换。用包含原生画布的整窗截图确认气泡下沿完整，单看 DOM 位置或网页截图会漏掉遮挡。

## 验证与交付

完整检查和离线桌面验收优先使用 [GitHub Actions](.github/workflows/check.yml)。获准推送后，按提交 SHA 核对 `check` 和 `desktop` 两项任务的结果，交付时附运行链接。相同提交已在云端通过的项目无需在本机重复运行。未获推送授权、工作树还有未提交的改动或云端不可用时，按下表在本地验证并注明范围。安装包下载和发布草稿见[持续交付说明](docs/releasing.md#github-actions)。

修复缺陷时先复现，再用能暴露原问题的回归用例验证修复。优先测试真实实现和可观察行为。只有预期行为确实改变时才调整原有断言，不得通过跳过测试、放宽架构检查或扩大例外名单消除失败。

| 改动范围 | 验证方式 |
| --- | --- |
| 仅文档 | 核对路径、链接、命令与最终差异，无需构建应用。 |
| 局部迭代 | 例如 `node --test tests/window-ipc.test.mts`，换为相关测试文件。类型和依赖可单跑 `npm run typecheck`、`npm run check:architecture`。 |
| 代码或构建配置交付 | 运行与 [CI](.github/workflows/check.yml) 一致的 `npm run check`，覆盖类型、架构、生产构建、渲染依赖和 `npm test`。 |
| 桌面交互 | 在上述检查外，启动或重启用 `npm run verify:desktop`，流式回复和历史用 `npm run verify:streaming -- 600 --history`。跨窗口或广泛交互改动用 `npm run verify:ui` 覆盖整套离线验收。 |
| 性能优化 | 按[性能记录](docs/performance.md)和[架构复验方法](docs/architecture.md)在相同条件下对比前后数据，说明样本和测量范围。 |

- 桌面验收需要图形会话，串行运行以避免争用焦点和剪贴板。使用临时工作区和测试数据，不要在用户的 `~/Library/Application Support/BoTeam/` 或 `~/.boteam/bots/` 中做实验。
- 不要用通配符批量执行 `scripts/verify-*`，部分脚本会调用真实账号。使用真实订阅、对外发消息、提交 Apple 公证或发布须有用户明确授权。按[发布指南](docs/releasing.md)保留已有发行目录，凭据、令牌和签名私钥不得写入仓库、日志或聊天。
- 行为变化时同步更新相关文档。交付前检查最终差异和新增文件，报告实际执行的检查及结果。失败、跳过或因环境限制未执行的项目要说明原因和影响。
