# 参与 BoTeam 开发

欢迎为 BoTeam 修复缺陷、改进文档、开发插件或接入新的智能体和渠道。每个 Pull Request（PR）聚焦一个问题，相关实现、测试和文档放在一起。

## 如何贡献

1. 搜索 [Issues](https://github.com/tdog54646/boteam/issues) 和[进行中的 PR](https://github.com/tdog54646/boteam/pulls)。如果还没有对应的 Issue，请先创建一个。报告缺陷时附上版本、复现步骤、预期结果和实际结果，提议新功能时说明使用场景和预期效果。
2. 外部贡献者请在 Issue 中说明打算怎么做，等维护者确认范围后再开始。
3. Fork [BoTeam](https://github.com/tdog54646/boteam)，按下方说明从 `main` 创建分支、搭建环境、完成改动并验证。
4. 提交改动，用 `git push -u origin HEAD` 推送到自己的 Fork，向 `tdog54646/boteam` 的 `main` 分支发起 PR。

## Pull Request 规范

1. **标题以类型开头。** 使用 `[类型] 简短说明`，方括号后留一个空格。例如 `[fix] 修复加载历史消息时阅读位置跳动的问题`。

   | 类型 | 用途 |
   | --- | --- |
   | `[feat]`、`[fix]` | 新功能、缺陷修复 |
   | `[docs]`、`[test]` | 文档与示例、测试 |
   | `[refactor]`、`[style]` | 不改变行为的重构、代码格式调整 |
   | `[chore]`、`[revert]`、`[release]` | 维护工作、撤销改动、版本发布 |

2. **关联已确认的 Issue。** 每个 PR 都要在摘要中写 `Fixes #42`、`Closes #42` 或 `Resolves #42`，将示例编号换成实际编号。对外部贡献，维护者可以在 Issue 中明确回复「可以开始」或添加 `ready` 标签。仅作背景引用的其他 Issue 用 `Refs #43`，避免误关。
3. **保留 [PR 模板](.github/pull_request_template.md)的所有章节。** 写清改动动机、验证方法和结果。不适用的章节写「不适用」，只勾选符合实际情况的项目。
4. **避免重复提交。** 提交前再次查找相关 PR。已有相似方案时，在补充说明中附上链接，解释现有方案遗漏了什么，以及新方案解决了什么。
5. **尊重已有分工。** 如果 Issue 已分配给其他人，先在该 Issue 下讨论，得到维护者确认后再接手或协作。
6. **披露完全由 AI 生成的改动。** 如果全部改动由 Codex、Claude Code、Cursor 等工具生成，必须勾选模板中的 AI 声明。提交者需亲自审阅差异，能解释实现和风险，并完成同样的测试与验证。

## 开发环境

仅修改文档可以跳过依赖安装和应用构建。桌面端开发推荐使用 Apple 芯片 Mac、arm64 版 Node.js 24、npm 和 Xcode 命令行工具。

首次克隆时，将 `YOUR-USERNAME` 换成你的 GitHub 用户名，分支名按改动内容自定。

```sh
git clone https://github.com/YOUR-USERNAME/boteam.git
cd boteam
git remote add upstream https://github.com/tdog54646/boteam.git
git fetch upstream
git switch --no-track -c fix/history-scroll upstream/main
```

在仓库根目录运行 `npm ci` 安装依赖，运行 `npm start` 构建并启动桌面应用。

## 代码风格与检查

- 遵循[仓库开发规则](AGENTS.md)和 [TypeScript 指南](docs/typescript.md)。沿用相邻代码风格，相对导入写源码扩展名，纯类型用 `import type`。
- 依赖变更时同步更新 `package-lock.json`，核对[第三方许可](THIRD_PARTY_NOTICES.md)。不要提交 `dist/`、`release/` 或 `node_modules/`。
- 行为改变时更新使用指南或示例。界面改动检查中英文、深浅主题和字体缩放。
- 提交前用 `git status --short` 和 `git diff --cached` 核对文件和暂存内容。不要在提交、Issue 或 PR 中公开凭据、私人对话或真实工作区数据，截图和日志也要脱敏。

## 本地测试

修复缺陷时先复现，再补一个修复前失败、修复后通过的回归用例。新功能覆盖正常和失败路径。开发时可先单跑相关测试，例如 `node --test tests/window-ipc.test.mts`。

| 改动范围 | 验证方式 |
| --- | --- |
| 仅文档 | 核对链接、路径、命令和最终差异 |
| 代码或构建配置 | `npm run check`，覆盖类型、架构、生产构建、渲染依赖和自动化测试 |
| 启动或重启 | 另跑 `npm run verify:desktop` |
| 流式回复或历史消息 | 另跑 `npm run verify:streaming -- 600 --history` |
| 跨窗口或多处交互 | 另跑 `npm run verify:ui`，执行整套离线桌面验收 |

桌面验收需要图形会话。使用临时工作区和测试数据，逐项串行运行。不要批量执行 `scripts/verify-*`，部分脚本会调用真实账号。

完整检查和离线桌面验收优先使用 [GitHub Actions](.github/workflows/check.yml)。同一提交已通过的项目无需在本地重复运行。检查失败或未运行时，在 PR 中说明原因和影响，不要跳过测试或放宽断言来消除失败。

## 接入新的智能体、渠道或插件

| 贡献方向 | 从哪里开始 | 如何验证 |
| --- | --- | --- |
| 原生智能体 | 在 `desktop/adapters/` 实现 [AgentAdapter](desktop/adapters/types.mts)，参考 [Codex 适配器](desktop/adapters/codex.mts)，核对[智能体目录](shared/agent-catalog.mts)中的能力声明 | 使用离线样本验证检测、准备、运行、取消和账号隔离 |
| 消息渠道 | 参考 [Telegram 和 Discord](desktop/channels/gateways.mts)，通过 [ChannelContext 和 ChannelEvent](desktop/channels/types.mts) 接收和转换平台事件 | 使用模拟事件验证消息收发、授权边界和断开后的资源清理 |
| 应用插件 | 按[插件开发指南](docs/plugin-development.md)编写清单和入口文件，参考[专注时钟](examples/plugins/focus-clock) | 在临时工作区预览，核对权限提示、启用和停用行为 |

## 评审与合并

- 维护者在评审时核对标题、Issue、模板和 AI 声明。收到反馈后，请在原分支追加提交并回复相关讨论，说明修改和复验结果。
- 合并前，确认最新提交对应的 `check` 和 `desktop` 两项检查通过，阻塞性意见已解决，并由维护者完成评审。纯文档 PR 也会触发这两项检查。

## 参考资料

[使用指南](docs/guide.zh-CN.md) · [桌面架构](docs/architecture.md) · [性能与回归记录](docs/performance.md) · [验收记录](docs/acceptance.md)

## 许可证

BoTeam 采用 [GNU GPL 第 3 版（仅此版本）](LICENSE)，标识为 `GPL-3.0-only`。
