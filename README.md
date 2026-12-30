<p align="center"><img src="assets/generated-icon/icon.png" alt="" width="84" height="84"></p>
<h1 align="center">BoTeam</h1>
<p align="center"><strong>简体中文</strong> · <a href="README.en.md" lang="en">English</a></p>

**把 Mac 上的 Codex、Claude Code 等智能体拉进同一个项目群。** 你可以直接和一个智能体对话，也可以用 `@` 分工，让一位查数据、另一位接着做图表。命令、文件和预览都在对话旁边。

[**下载 v1.1.0 · macOS arm64**](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.dmg) · [安装说明](#安装) · [从源码运行](#从源码运行) · [完整使用指南](docs/guide.zh-CN.md)

<picture>
  <source media="(prefers-reduced-motion: no-preference)" srcset="docs/demo/walkthrough-zh.webp">
  <img src="docs/demo/preview-zh.png" width="100%" alt="BoTeam 项目群里，Milo 算出骑行里程从 112 增至 140 公里，Iris 交付的网页周报在右侧打开，可以切换周次。">
</picture>

[看中文演示 · MP4](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-zh.mp4) · [查看高清截图](docs/demo/preview-zh.png) · [下载 CSV 和互动周报](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-files.zip)

演示录自 BoTeam 首个正式版，使用示例数据和预设的智能体回复。新版界面略有变化。解压示例后，用浏览器打开 `ride.html` 就能在两周之间切换，无需安装应用或登录账号。[试着复现这段对话](docs/demo/README.md#用自己的智能体试一遍)

## 安装

v1.1.0 适用于搭载 **Apple 芯片**、运行 **macOS 13 或更高版本** 的 Mac。智能体 CLI 及其账号需自行准备。已经克隆仓库的开发者可以直接[从源码运行](#从源码运行)。

1. 下载 [DMG](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.dmg) 或 [ZIP](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.zip)。两者包含同一份 `BoTeam.app`。
2. 在下载目录执行 `shasum -a 256 BoTeam-1.1.0-macOS-arm64.dmg`，与[校验文件](https://github.com/tdog54646/boteam/releases/download/v1.1.0/SHA256SUMS)中对应的值逐字核对。下载 ZIP 时改用 `.zip` 文件名。结果不同请停止安装。
3. 打开 DMG 或解压 ZIP，把 `BoTeam.app` 拖入「应用程序」，从那里启动。升级前先等待任务结束，用 ⌘Q 完全退出旧版并备份[本地数据](#数据和权限)。

> **签名说明**　这个版本使用本地自签名，未经 Apple 公证。若 macOS 提示无法验证开发者，仅在确认来源可信、校验值一致后，按 [Apple 的说明](https://support.apple.com/zh-cn/102445)在「系统设置 → 隐私与安全性」中选择「仍要打开」。若提示文件已损坏或含恶意软件，请停止安装。

## 第一次对话

1. 在终端安装并登录一个支持聊天的工具，如 [Codex](https://github.com/openai/codex)、[Claude Code](https://code.claude.com/docs) 或 [OpenCode](https://opencode.ai/docs/cli/)。先确认该工具能独立运行。
2. 打开「设置 → 代理」检查是否识别到了工具。**新工作区默认选择「完全访问」**，建议先将「新智能体 → 权限」改为「请求批准」，再选一个不含敏感数据的文件夹。
3. 在「新建对话」下选择智能体和项目，试着问「这个项目怎样启动？先读文件，不要改动」。普通对话无需创建 Bot。
4. 想让两位智能体配合时，在「Bots → +」分别创建 Bot，再选「新建群组」。用 `@` 选择接收人，等第一位发出结果后，再点名第二位继续。

[智能体目录](shared/agent-catalog.mts)有 44 个内置入口，其中 22 个支持聊天和终端，另 22 个通过终端使用。实际可选的模型、权限和审批方式由各 CLI 决定。

## 在同一个项目里工作

| 你想做的事 | 在 BoTeam 里怎么做 |
| --- | --- |
| [等我处理](docs/guide.zh-CN.md#等我处理) | 在 Bot 主页或群组事项顶部查看需要你回应的内容。点击窗口顶部的「活动」铃铛，可跨项目查找问题、审批、附件确认、事项和配对申请。 |
| [查看交付](docs/guide.zh-CN.md#聊天概览工作区与分支) | 从群成员或 Worker 回执核对本次提交的差异，再切换到当前未提交的改动。 |
| [移交附件](docs/guide.zh-CN.md#移交附件) | 同机派工时逐人勾选要传的原件。双方可在回执上核对只读副本的 SHA-256。 |
| 扩展工作台 | 在左侧第二格「插件」选择 [Excalidraw 或图片标注](docs/plugins.md)，启用后可固定到频道下方。DOCX 和 XLSX 可直接用工作区预览。[开发自己的插件](docs/plugin-development.md) |
| 分阶段执行与复核 | 在项目群发送「@小博 排查导出，修复并验证通过后请 @QA 复核」。小博先接收，按需要查询成员、安排[受管 Worker](docs/guide.zh-CN.md#受管-worker-和分阶段任务)并核对证据。希望两人立即各自回复时，用「@小博 和 @QA」开头。 |
| 跟踪交付 | 让负责人建一条事项，关联计划、Worker 和 PR。连接 GitHub 后可明确要求[跟进 PR](docs/guide.zh-CN.md#事项和-pr-跟进)，等待 CI 或评审，按结果继续或报告阻塞。 |
| 让 Bot 主动找人协助 | 在各 Bot 的 `SOUL.md` 首段写清专长。支持的本机 Bot 默认开启「私聊主动委派」，可在「Bot 设置 → 协作」关闭。群聊默认开启[主动委派和群内自动接力](docs/guide.zh-CN.md#主动委派和群内自动接力)，可在群聊设置中分别关闭。 |
| 让多个 Bot 并行改代码 | 在 Git 项目群中分配任务。开发成员从当前 `HEAD` 建立各自的工作树，原目录未提交的改动不会自动带过去。在聊天概览逐文件检查差异。 |
| 指出需要修改的细节 | 在对话旁预览 HTML、Markdown、表格、图片或 PDF。选中文字或框选图像区域，附上评论再发回聊天。 |
| 换个思路继续 | 用「Fork chat」保留对话上下文并共用工作目录。要隔离文件改动，可在侧栏右键选择「分叉」并新建 Git 工作树。 |
| 让 Bot 记住工作习惯 | 在 Bot 设置中编辑 `SOUL.md` 和 `MEMORY.md`。群聊不会自动带入主人私聊记忆。 |
| 定期收集进展 | 在「定时任务」指定 Bot、项目和运行时间。任务按本机时间在应用运行时执行，也可为 Bot 配置消息频道。 |

## 数据和权限

- 对话、任务和账号元数据默认保存在 `~/Library/Application Support/BoTeam/`，Bot 文件位于 `~/.boteam/bots/`。升级后 macOS 可能再次询问是否允许访问钥匙串中的 `BoTeam Safe Storage`。
- 本机 CLI 使用自己的登录与配置，可能将提示词和文件内容发送给模型服务商，产生用量或费用。请先确认项目目录、会话权限和频道访问范围，再交给智能体处理。

## 从源码运行

在 Apple 芯片 Mac 上安装 arm64 版 Node.js 24 或更新版本。已克隆项目时，从仓库根目录执行最后两行。

```sh
git clone https://github.com/tdog54646/boteam.git
cd boteam
npm ci
npm start
```

`npm start` 会构建并启动开发版。仓库不包含 `release/`，只有需要独立应用或安装包时才需要打包。

推送分支或打开 PR 后，可在 [GitHub Actions](https://github.com/tdog54646/boteam/actions/workflows/check.yml) 查看代码检查和离线桌面验收。分支构建通过后可下载经过启动验证的 Mac 测试包。详见[持续交付与发布](docs/releasing.md#github-actions)。

| 命令 | 用途 |
| --- | --- |
| `npm run check` | 类型检查、架构检查、生产构建、渲染依赖检查和自动化测试 |
| `npm run verify:ui` | 使用临时数据目录逐项运行离线桌面验收 |
| `npm run package` | 生成 `release/BoTeam-darwin-arm64/BoTeam.app` |
| `npm run dist:mac` | 在 `release/v1.1.0/` 生成 DMG、ZIP 和 `SHA256SUMS`，保留已有版本 |

[贡献指南](CONTRIBUTING.md) · [架构](docs/architecture.md) · [TypeScript 开发](docs/typescript.md) · [验收记录](docs/acceptance.md) · [打包与发布](docs/releasing.md) · [远程 Claude 网关](services/claude-gateway/README.md) · [Slack 托管](services/README.md) · [反馈问题](https://github.com/tdog54646/boteam/issues)

## 开源许可

BoTeam 采用 [GNU GPL 第 3 版（仅此版本）](LICENSE)，SPDX 标识为 `GPL-3.0-only`。WhatsApp 集成随包使用 GPLv3 的 `libsignal`。第三方代码和素材各自保留原许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)和[本版源码与依赖下载](https://github.com/tdog54646/boteam/releases/tag/v1.1.0)。
