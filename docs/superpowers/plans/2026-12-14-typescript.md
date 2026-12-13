# BoTeam TypeScript 迁移实施计划

按模块执行，独立任务分开验证，交叉调用在集成阶段复查。采用 Superpowers 的执行计划和并行任务拆分方法。

**目标**　迁移四个生产目录，统一跨模块用到的调用和数据类型，保留现有功能。

**架构**　Electron 主进程负责权限和业务调度。预加载脚本桥接有限接口，渲染进程使用共享命令类型。服务仍能分别部署。

**技术栈**　Node.js 24、TypeScript、Electron、React、Vite、SQLite、Zod。

**范围**　[设计约束](../specs/2026-12-14-typescript.md)

## 全局约束

保留已有未提交工作和兼容旧数据的逻辑。不向仓库提交编译产物。测试不接触真实账号。

## 重点验收

- 兼容首次打开与落后多个版本的窗口，区分完整快照和增量回复。
- 旧版聊天、定时任务、草稿和记忆在升级后保持可读。
- Electron 预加载脚本在启用沙箱时正常工作。
- 原生工具的异步审批、取消和流式结束保持顺序。
- 独立部署的服务及打包应用只依赖自己的编译产物与运行依赖。

## 任务

- [x] 建立构建流程。在 `package.json`、`tsconfig.json`、`vite.config.ts` 和 `scripts/package.mjs` 定义检查与输出。先验证缺少产物及错误输入能被检测，再执行 `npm run build` 和 `npm run check:renderer`。
- [x] 在 `shared`、`desktop/main.mts`、`desktop/preload.cts`、`desktop/workspace-commands.mts` 实现共享命令与窗口类型。编写正例和负例，覆盖未知命令、非法版本号和跨窗口更新，再运行类型检查及命令、快照回归。
- [x] 迁移 `desktop/adapters` 和 `services`，收敛提供方输入、事件及生命周期。先用编译器发现协议不一致，再运行 Codex、Claude、Antigravity 和服务测试。
- [x] 迁移 `desktop` 的 Bot、渠道、工作区和本地持久层。统一数据库、账号及服务上下文。运行数据、终端、记忆、渠道和重启测试。
- [x] 迁移 `src` 的组件及状态工具。使用共用的 IPC、消息和任务声明。检查渲染层依赖并执行选区、草稿、连接器和双窗口验收。
- [x] 执行完整类型检查、`npm test`、`npm run verify:ui` 和隔离的打包检查。根据证据更新 README 与验收记录。用初始副本校验本轮改动可单独恢复。
