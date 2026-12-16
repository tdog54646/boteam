# BoTeam 的 TypeScript 开发指南

应用仍使用 Electron、React、Vite 和 SQLite。前端与主进程通过 [共享命令表](../shared/ipc.mts) 交换数据。日常开发使用 Node.js 24，依赖版本以锁文件为准。

## 开发与构建

```sh
npm ci
npm run check
npm run verify:ui
```

`npm run check` 执行 `npm run build`、`npm run check:renderer` 和 `npm test`。其中构建会先运行 `npm run typecheck` 与 `npm run check:architecture`。`npm start` 会先构建再启动桌面应用。`npm run verify:ui` 会重新构建，在临时工作区逐个运行桌面用例。运行期间避免同时启动另一组依赖焦点和剪贴板的验收。

| 目录 | 职责 | 构建方式 |
| --- | --- | --- |
| [src](../src) | React 组件、视图状态与交互 | Vite 将 `.ts` 和 `.tsx` 构建到 `dist/` |
| [shared](../shared) | 命令、数据结构和两端都能用的纯逻辑 | 前端静态打包，主进程引用 `dist/shared/` |
| [desktop](../desktop) | 窗口、权限、SQLite、文件、终端和原生工具 | NodeNext 将 `.mts` 输出为 `.mjs`，将 `preload.cts` 输出为 `preload.cjs` |
| [services](../services) | 独立的 Slack 托管服务和 Claude 网关 | `npm run build:runtime` 输出到 `dist/services/` |
| [scripts](../scripts) | 构建、打包、基准测试与桌面验收 | Node.js 24 或 Electron 直接执行 `.mts`，读取 `dist/` 的验收脚本需要先构建 |
| [tests](../tests) | 行为测试、测试夹具和编译期接口测试 | `npm test` 运行 `*.test.mts`，`npm run typecheck` 同时检查夹具与接口测试 |

新增测试可用 `node --test tests/schedules.test.mts` 这样的命令单独运行。Node.js 脚本和测试使用 `.mts`，需要 CommonJS 的夹具使用 `.cts`。字体缩放的 PostCSS 规则与其他前端构建设置一起维护在 [vite.config.ts](../vite.config.ts)。

[项目配置](../tsconfig.json) 开启 `strict`、`noUncheckedIndexedAccess`、未使用代码与返回路径检查。Node 测试直接载入可擦除类型的模块。运行时使用[独立配置](../tsconfig.runtime.json)编译并重写相对导入。构建产物保留在 `dist/`，源文件之间直接引用对应的 TypeScript 文件。

[渲染层检查](../scripts/check-renderer-load.mts) 遍历所有 Vite 功能块，检查首页按需加载和运行时依赖。若前端需要调用桌面端的纯函数，将函数提取到 `shared`。跨端类型放在 [shared/contracts](../shared/contracts) 中，使用 `import type`。界面和共享层的类型引用也受[依赖检查](../scripts/check-architecture.mts)约束。数据库访问与文件操作留在主进程。

[打包依赖检查](../scripts/runtime-files.mts) 从入口递归追踪编译后的模块。沙箱预加载只加载 Electron。动态导入使用字面量路径，确保打包时能找到目标。独立服务的部署方法分别见 [Slack 托管](../services/README.md) 和 [Claude 网关](../services/claude-gateway/README.md)。

## 如何使用命令

`CommandArgs<K>` 与 `CommandResult<K>` 按命令名给出参数和结果。直接调用时由 `Invoke` 推断具体回复。批量转发时使用 `CommandRequest`，让命令名和参数始终成对传递。

渲染端通过[工作区同步器](../src/workspace/sync.ts)获取目录、当前会话和增量。目录中没有历史数组，首屏未包含某条消息不能说明它已删除。需要访问更早的记录时，使用同一聊天返回的游标。例如下面的函数只读取一页旧消息。

```ts
import type { Invoke } from '../shared/ipc.mts'
import type { HistoryPage } from '../shared/contracts/workspace-views.mts'

export async function previousPage(invoke: Invoke, page: HistoryPage) {
  if (!page.before) return null
  const result = await invoke('readHistory', {
    chatId: page.chatId,
    anchor: { kind: 'before', cursor: page.before },
  })
  if (result.kind === 'page') return result.page
  throw new Error(result.kind === 'gone' ? '会话已删除' : '历史已更新，请重新定位')
}
```

在界面中用[阅读窗口](../src/history/useReadingWindow.ts)统一处理取消、前插、选区和编辑状态。`readViews` 由每个窗口的同步器独占，其他组件使用 `readHistory`、`findMessages`、`readPanel`。保留兼容调用时可按下面的方式区分完整快照和旧增量。

```ts
const { invoke } = window.boteam
const initial = await invoke('snapshot')
const reply = await invoke('snapshot', { since: initial.revision })
if (reply.replies) {
  console.log(reply.replies.length)
} else {
  console.log(reply.messages.length)
}
```

无参数的快照返回完整工作区。`snapshot({ since, sections: true })` 允许增量返回回复和工作区局部数据，也可能返回完整工作区。只传 `since` 的旧调用方在遇到局部数据变化时会收到完整快照。遇到过期版本、目标消失或无法解码的增量时，使用[刷新与合并逻辑](../shared/workspace-updates.mts)重新获取数据。[历史数据解码](../shared/timeline-data.mts)同时服务于快照和增量读取，兼容旧版字符串事件和缺少标识的消息分段。

同一命令处理多种操作时，可以根据输入缩小回复类型。例如 `botSetItem` 接受单个 `itemId` 或非空的 `items` 列表。单条操作返回一个事项，批量操作返回事项数组。每个批量目标需要当前版本号，用于检测并发更新。

## 如何新增接口

1. 在[聊天与项目](../shared/chat-commands.mts)、[Bot 与渠道](../shared/bot-commands.mts)、[文件与终端](../shared/panel-commands.mts)或[桌面命令](../shared/ipc.mts)中定义参数。对有返回值的命令添加回复类型。跨端参数和回复应从[共享契约](../shared/contracts)定义，主进程负责把内部结果转换为这些公开类型。新增命令、运行时校验和兼容性测试见[架构指南](architecture.md)。
2. 在[工作台分发](../desktop/workspace-commands.mts)或[窗口处理器](../desktop/window-commands.mts)接入实现。会持续使用数据库的异步任务放入受关闭流程追踪的处理表。需要所属窗口、对话框或系统权限的操作由窗口处理。
3. 涉及窗口消息时同步维护 `WindowRequests` 或 `WindowEvents`。原生文件路径只通过[预加载](../desktop/preload.cts)从浏览器文件对象获取。[主进程入口](../desktop/window-ipc.mts)核对窗口、页面来源和恢复状态。
4. 为外部输入保留运行时校验。类型声明无法验证网络响应、旧数据库内容或外部文件。例如[任务恢复](../desktop/turn-data.mts)会解码并筛选持久化字段，[备份导入](../desktop/settings-data.mts)会先在临时目录校验。
5. 在[接口测试](../tests/types/commands.mts)加入正确调用和应拒绝的调用。再添加行为测试，覆盖结果、错误和清理路径。涉及多个窗口时运行桌面验收。

原生工具使用 [AgentAdapter](../desktop/adapters/types.mts) 描述检测、准备、运行与可选能力。渠道使用 [ChannelContext 和 ChannelEvent](../desktop/channels/types.mts) 描述连接状态、收发与生命周期。提供方特有的协议字段由各自适配器处理。SQLite [原始记录](../desktop/rows.mts)与[窗口数据](../shared/renderer-models.mts)分开声明，JSON 列、数字布尔值和账号私有字段在生成快照时转换。

## 迁移验收

以下数字记录 TypeScript 迁移完成时的 `f180b1a`，对照基线是开始迁移前的工作区，包含原有未提交修改。后续模块划分见[架构指南](architecture.md)，长会话性能和代码规模的变化见[性能与回归记录](performance.md)。

### 范围与兼容性

- 四个生产目录的 356 个 JavaScript 文件迁移并拆分为 404 个 TypeScript 文件。主进程与预加载 202 个，共享层 34 个，服务端 9 个，渲染层 159 个。保留 47 个 CSS 文件。测试、构建和验收脚本在后续迁移中统一到 TypeScript。
- 迁移前后的命令名集合相同，合计 202 个。窗口桥接包含两个请求和三个事件。编译器检查了 59 个应当失败的调用，包括错误命令名、账号和渠道私有字段、文件路径、缺失参数、快照与增量混用、单条与批量操作混用。四个生产目录未使用显式 `any` 或跳过检查的 TypeScript 指令。
- 使用旧版创建一个临时工作区，写入 3 个账号、3 个 Bot、2 个会话、40 条消息、20 个任务和 3 条计划。新版读取前后，15 张数据表的逐行内容与公开快照一致。用新版编辑计划后，旧版也能读取相同的结果。旧版备份在新目录中成功恢复，计划保持暂停。
- [定时任务规则](../shared/schedule-rule.mts)供保存、计划执行、备份和分享共用。旧库中无法读取的计划显示为停用，保留任务原文和运行历史。编辑保存后需手动启用。损坏的分享草稿保留在原库，窗口只读取通过校验的字段。
- [Bot 事项](../desktop/bot-item-data.mts)在加载快照和导入备份时共用字段校验。对临时旧库中的 19 个字段分别写入 21 种异常值，每次读取并克隆快照、检查事项列表结构，再回滚写入。399 个样本全部通过。对仍在等待主人决定的事项，问题损坏时禁止直接答复，保留历史和草稿。
- 在隔离目录内通过 `npm ci --offline` 从锁文件重装。工作区、重装目录、桌面验收和打包目录的 538 个构建文件逐个比较，哈希一致。macOS arm64 本地签名包内 216 个应用运行模块和 294 个前端文件也与干净构建一致。包内不含应用的 TS 源码或 TypeScript 编译器。
- `skipLibCheck` 只跳过声明文件内部的检查。额外对依赖声明执行完整检查时，企业微信和 Baileys 各缺一项 `ws` 类型声明，`whatsapp-rust-bridge` 两处引用未声明的 `EncodingNode`。应用源码保留严格检查。Vite 构建时还会提示忽略 `lucide-react` 两处模块级 `use client` 指令。

### 测试与构建

| 验证项 | 结果 |
| --- | --- |
| 现有用例 | 对照用例名称和出现次数，保留全部 1,097 项，新增 59 项 |
| 源码与编译后的桌面模块 | 两次各通过 1,156 项。每次常规测试通过 1,144 项，另 12 项用本地 Claude Code 补跑 |
| 启动与交互 | 25 组 Electron 桌面验收通过，包含双窗口、选区、旧草稿、计划修复与重启 |
| macOS arm64 本地签名包 | 通过签名检查和 7 组运行验收，覆盖启动、账号栏、渠道配对、Slack、跨工作区授权、Bot 分享和事项修复 |

编译产物复测在临时副本中将桌面端、共享层和独立服务的测试引用切换到 `dist`。渲染层工具函数仍由源码测试覆盖，界面验收使用 Vite 生产构建。Claude 网关使用本机 CLI、回环网络和固定的模型响应。以上结果不覆盖线上第三方账号、真实模型推理、Windows 或 Linux 桌面分发。

### 规模

以四个生产目录内的源码换行符计数。JS 与 TS 代码从 61,311 行增至 71,038 行，包含 CSS 后从 69,091 行增至 78,823 行，增加 14.09%。该统计包括类型声明、校验与兼容处理。测试和脚本单独从 41,335 行增至 42,804 行。前端首页静态 JS 从 632.5 kB 增至 638.4 kB，按文件 gzip 后合计从 208.7 kB 增至 210.7 kB。

### 新旧构建对照

在同一台 Apple Silicon Mac 上，使用 Node.js 24.16.0 和 Electron 45.2.1 的生产构建。每种规模交替运行 6 轮，每轮交换启动顺序。表内为每列的中位数，单位为毫秒。计时区间与[桌面实测](performance.md#桌面实测)一致。每次都检查选区、双窗口和最终输出。新版还会缩窄对话区再恢复，验证跳转、搜索与滚动位置。

| 规模与指标 | 迁移前 JS | 迁移后 TS |
| --- | ---: | ---: |
| 600 轮，点击至历史消息进入 DOM | 233.35 | 233.35 |
| 600 轮，工具事件至 DOM | 16.60 | 16.60 |
| 600 轮，文字更新期间渲染主线程任务耗时 | 15.30 | 15.60 |
| 600 轮，适配器追加文字至 DOM | 66.75 | 67.25 |
| 5,000 轮，点击至历史消息进入 DOM | 1,560.00 | 1,554.60 |
| 5,000 轮，工具事件至 DOM | 53.50 | 29.30 |
| 5,000 轮，文字更新期间渲染主线程任务耗时 | 50.40 | 31.55 |
| 5,000 轮，适配器追加文字至 DOM | 67.00 | 67.05 |

长聊天保留历史消息的 DOM 和已测量的尺寸，让浏览器跳过远离视口的内容绘制。布局宽度变化时重新测量。耗时包含浏览器调度，不含模型推理和外部网络。

[Google 表格按键更新](../desktop/google/google-sheets.mts)在一次更新内建立行号索引，保留首条同键记录。使用相同数据按 ID 逆序更新，交替测量 8 次。表内为中位数，逐轮比较请求体与返回结果的 SHA-256。接口由本地程序模拟。

| 输入行数 | 迁移前 JS | 迁移后 TS | 耗时比 |
| ---: | ---: | ---: | ---: |
| 100 | 0.109 ms | 0.079 ms | 1.4× |
| 1,000 | 2.804 ms | 0.234 ms | 12.0× |
| 5,000 | 64.630 ms | 1.018 ms | 63.5× |
| 18,000 | 339.364 ms | 4.225 ms | 80.3× |
| 40,000 | 1,935.685 ms | 10.584 ms | 182.9× |

输入规模会影响结果。上述局部收益来自索引与渲染策略，不能据此推断整个应用或模型的速度。

### 复测与回退

随迁移交付的补丁以迁移开始时的工作区为基线，包含当时已有的本地改动。补丁只记录本次迁移。若要做版本对照，复制迁移完成的工作区，含新增文件。排除 `node_modules`、`dist`、`release` 和 `.git`。只在独立副本中反向应用补丁，保留原工作区。

```sh
git apply --check --reverse --binary /path/to/boteam-typescript.patch
git apply --reverse --binary /path/to/boteam-typescript.patch
```

若副本在迁移后已有其他修改，先确认检查通过。分别在新旧副本执行 `npm ci` 与 `npm run build` 后，运行随附的复测脚本。默认使用临时工作区验证读写、备份和本地表格操作。加上 `--ui` 会交替启动 24 个临时桌面会话。

```sh
node /path/to/boteam-typescript-checks.mjs /path/to/old-js /path/to/new-ts --ui
```
