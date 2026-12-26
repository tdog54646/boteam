# 开发 BoTeam 应用插件

BoTeam 的 v2 插件可以显示自己的交互界面、注册文件打开方式、保存本地数据，也可选用独立的本机进程、任务事件和按次授权的检索工具。用户操作请看[安装与使用](plugins.md)。只需模板、事项卡片或草稿命令时，可以继续使用 [v1 清单](plugins.md#v1-模板和命令)。

## 跑通第一个插件

准备 Node.js 24 和 npm。首次检出仓库时在根目录运行 `npm ci`。本例使用[专注时钟](../examples/plugins/focus-clock)，源码由清单、HTML 片段、CSS 和 TypeScript 组成。它用截止时间和暂停时长恢复计时，不需要网络、Bot 或本机进程。

```sh
npm run build
node scripts/plugin-preview.mts examples/plugins/focus-clock
```

预览会创建一个临时工作区、模拟账号和示例 Bot。插件以未启用状态进入审核页。点「启用插件」，审核权限，再从目录打开。修改源码后终端会提示重新预览。退出预览或按 Ctrl+C 后临时目录会被清理。启动时可组合 `--en`、`--dark` 和 `--large`。`--check` 在核对版本、摘要和审核窗口后退出，不执行插件。预览时同样需要审核本机代码，临时工作区不能限制本机进程的系统权限。

```sh
node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target es2024 docs/plugin-api.d.ts examples/plugins/focus-clock/panel.ts
node scripts/plugin-manifests.mts pack examples/plugins/focus-clock ./clock.boteam-plugin.json
node scripts/plugin-manifests.mts check ./clock.boteam-plugin.json
node scripts/plugin-manifests.mts unpack ./clock.boteam-plugin.json ./expanded-clock
node scripts/plugin-manifests.mts export ./builtin-examples
```

- 使用新的输出文件名和目录，工具不会覆盖已有文件。`export` 会生成Excalidraw 和图片标注的清单和 `manifest.schema.json`。`unpack` 可以展开含面板源码的 v2 包，输出的是 JavaScript。系统编辑器使用 BoTeam 内置的精确版本资源，不能用此命令展开。
- 目录中只允许 `manifest.json`、`panel.html`、`panel.css`、`panel.ts` 或 `panel.js`。有 `runtime.worker` 时再提供 `worker.ts` 或 `worker.js`。每个入口二选一。避免放入隐藏文件、链接、子目录或构建产物。
- 打包器只移除可擦除的 TypeScript 类型，类型检查请单独运行。入口应是独立脚本。请在打包前解决依赖和编译步骤。安装器不执行 npm 命令。
- 桌面端与命令行共用[清单校验器](../desktop/plugins/manifest.mts)。完整安装包是单个 UTF-8 JSON 对象，最多 256 KiB、8 层嵌套、24 项设置。拒绝未知字段、重复键、无效编码和能力不匹配。包的原始字节保存在本地 SQLite 中，授权绑定内容摘要。手改源目录不会替换已安装的代码。

## 能力声明

参考[时钟清单](../examples/plugins/focus-clock/manifest.json)和[公开契约](../shared/contracts/plugins.mts)。v2 的 `manifestVersion`、`apiVersion` 都是数字 2。`engines.boteam` 声明最低宿主版本。当前 API 对应源码版 1.0.0。每次发布更新需增加三段式 `version`。请为标识选用小写字母、数字和短横线，以字母开头，长度最多 64。`contributes` 写空对象，`settings` 与 v1 格式相同。

`runtime.scope` 取 `workspace` 或 `private`。前者无需 Bot，后者绑定主人私聊、Bot 和账号。`execution` 取 `sandboxed-ui`，存在 `runtime.worker` 时必须为 `trusted-worker`。为每项实际能力填写 `{ "id": "...", "required": true, "reason": "用途" }`。v2 暂不支持可选权限。下面列出各声明需要加入 `capabilities` 的标识。

| 声明 | 权限 | 效果 |
| --- | --- | --- |
| 所有 v2 应用 | `panel.open` | 在独立界面打开 |
| `runtime.features` 包含 `file.open` | `file.open` | 从用户选择的文件读取副本 |
| 包含 `file.save` | `file.save` | 显示系统保存对话框 |
| 包含 `storage.local` | `storage.local` | 读写当前安装、摘要与授权范围下的本机数据 |
| 包含 `items.readCounts` | `items.readCounts` | 取得当前私聊的六类事项计数 |
| `runtime.worker` | `worker.run` | 在用户明确授权后执行本机代码 |
| `runtime.worker.events` 包含 `task.finished` | `events.task` | 观察当前私聊任务完成情况 |
| `runtime.tool` | `tool.use` | 向当前私聊提供单轮检索工具 |

打包器填入 `runtime.panel.html`、`css` 和 `script`。HTML 和 CSS 各最多 98,304 个 UTF-16 代码单元，脚本各最多 196,608 个代码单元。包总大小仍受前述限制。`panel.html` 只写 body 内容。主脚本由宿主以 defer 加载。请使用 DOM API 和事件监听器。内联脚本、外链脚本、外部样式、远程图片、导航、子框架和直接网络请求受限。图片可用 `data:` 或 `blob:`。语言由 `document.documentElement.lang` 指示，深色主题使用 `:root[data-theme=dark]`，字号缩放读取 `var(--scale)`。

## 允许用户固定到左侧导航栏

在面板源码的 `manifest.json` 里给 `runtime` 增加 `navigation`。例如[专注时钟](../examples/plugins/focus-clock/manifest.json)允许用户选择固定。

```json
{
  "scope": "workspace",
  "navigation": { "icon": "clock" },
  "features": ["storage.local"]
}
```

- 省略 `navigation` 就没有固定按钮。只接受 `scope: "workspace"` 的 v2 应用。不能指定默认固定、顺序、颜色、SVG 或其他可执行内容，私聊插件不允许声明该字段。
- `icon` 可用 `pen-tool`、`file-text`、`table`、`image`、`database`、`blocks`、`clock`、`code`、`notebook`、`chart`。图标和实心选中态由宿主绘制，名称和提示使用清单的 `name`。
- 安装并启用后，用户可以固定或取消固定。入口按固定顺序出现在频道下方，点击时按当前安装版本重新校验权限。固定不会增加权限，也不触发后台运行。移除声明、停用或卸载会清除固定记录。
- 内置编辑器使用的 `runtime.panel.editor`、`integrity`、复合后缀和文档会话只供[随包校验的系统编辑器](../vendor/README.md)使用。第三方面板通过下方文件副本接口交换内容。

## 读取工作区文件副本

在独立应用的 `runtime` 中声明支持的文件扩展名，例如一个表格插件的开发清单片段。

```json
{
  "scope": "workspace",
  "features": ["file.open", "file.save"],
  "openWith": ["csv", "tsv"]
}
```

只对已启用、具有 `file.open` 权限且支持当前扩展名的独立插件显示右键菜单。主进程复查工作区文件授权，用户选中插件后读取一次。文件引用与当前窗口、文档、会话、安装和版本绑定，有效期一分钟。先消费一次 `initialFile()`，也可让用户点击按钮另选文件。

```js
const editor = document.querySelector("textarea")
function load(copy) {
  if (copy) editor.value = copy.data
}
plugin.initialFile().then(load)
document.querySelector("#open").onclick = async () => load(await plugin.openFile())
```

## 面板 API

参见[面板类型声明](plugin-api.d.ts)和[独立预加载桥](../desktop/plugins/guest.cts)。方法从 `window.plugin` 调用，均返回 Promise。普通消息最多 64 KiB，包含 JSON 开销，每面板最多 8 个在途请求。权限、版本、窗口或会话变化会拒绝请求。请处理失败和用户取消。

| 方法 | 返回与使用条件 |
| --- | --- |
| `info()` | `version`、`language`、`dark`、`scale`、非敏感 `settings` 和 `toolReady`。后者表示已有本地绑定或进程能力 |
| `read()` | `{revision,value}`。未保存时为 `{revision:0,value:null}` |
| `write(previousRevision,value)` | 保存字符串并返回新版本号。遇到另一窗口已写入的冲突时，重读并让用户决定。内容最多 64 KiB，仍须满足消息限制 |
| `initialFile()` | 接收文件菜单传入的 `{name,data}`，未选择或已经消费时返回 `null` |
| `openFile("text")`、`openFile("image")` | 需要用户操作。文本为 UTF-8 字符串，图片为带 MIME 的 data URL，取消为 `null` |
| `saveFile(name,data)` | 需要用户操作。传入建议文件名和文本，PNG 则传不含 data URL 前缀的 Base64。保存成功为 `true`，取消为 `false` |
| `counts()` | 按 `planned`、`working`、`waiting`、`needs_you`、`done`、`canceled` 返回数值 |
| `worker(action,input)` | 向当前范围的已授权本机进程传递 JSON，返回其结果 |
| `search(query)` | 仅远程检索面板可用，需点击和系统确认。返回文本数组，用户取消为 `null` |
| `close()` | 请求关闭当前面板 |

文件输入上限和导出解码后上限均为 2 MiB，保存请求的 JSON 上限为 3 MiB。文本支持 TXT、MD、JSON、CSV、TSV、LOG、YAML、YML、XML、DIFF。图片读取支持 PNG、JPG、JPEG、WebP，图片导出限 PNG。没有目录遍历、任意路径读写或工作台 IPC 入口。保存副本不会授予下次覆盖权限。

宿主使用独立的 [WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) 和临时会话分区，开启渲染沙箱和上下文隔离。实现见[页面生命周期](../desktop/plugins/views.mts)及[资源与 CSP](../desktop/plugins/panel-assets.mts)。相关平台建议见 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)。

## 本机进程和事件

**本机进程可以使用当前用户的文件、网络和凭据权限。** 只有确实需要系统能力时才使用。BoTeam 要求单独勾选并在系统对话框确认版本。签名、普通权限和面板隔离均不能限制已经获准的本机代码。独立进程使用 [Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process) 管理启动、消息和退出。

在开发清单中写 `"worker": { "events": ["settings.changed"] }`。进程入口导出下面这些按需实现的函数。`signal` 可用于停止在途操作。返回值应可序列化为 JSON。

```js
const os = process.getBuiltinModule("node:os")
exports.call = (action, input, signal) => {
  signal.throwIfAborted()
  if (action !== "uptime") throw Error("Unsupported action")
  return Math.floor(os.uptime())
}
exports.observe = (kind, event) => {
  if (kind === "settings.changed") {
    // 只收到变化通知。重新打开面板时通过 plugin.info() 读取设置。
  }
}
```

- `task.finished` 只用于已授权的主人私聊。事件包含序号与 `completed` 或 `failed`，不包含消息正文、账号密钥、工具输入和模型输出。事件提交后发出，不保证重放。可参考[旧版会话仪表盘的测试样例](../tests/fixtures/plugins/chat-insights.mts)。
- `exports.tool(name,input,signal)` 处理经批准的检索。`input.query` 是本次查询。声明了 `storage.local` 时，`input.notes` 为同范围保存的字符串或空值。参考[旧版本地资料库的测试样例](../tests/fixtures/plugins/reference-desk.mts)。
- 每个安装和私聊范围分别惰性启动，最多同时运行 16 个进程。握手限 5 秒，请求限 10 秒，每个进程最多并发 8 个请求并排队 64 项。终止时先撤销调用，再通知进程退出，2 秒后尝试强制终止。5 分钟内 3 次异常会隔离该安装。见[进程管理](../desktop/plugins/workers.mts)。

## 单轮工具与 HTTPS 服务

仅限 `private`。在 `runtime` 中加入 `"tool": { "backend": "https", "name": "search", "description": "Search the approved document index." }`。本机检索使用 `"backend": "worker"` 并提供进程入口。名称使用小写字母开头的小写字母、数字和下划线，最多 48 个字符。

用户通过 BoTeam 登记 HTTPS 地址和可选的 Bearer 令牌。每项私聊授权分别保存。插件不能在清单中配置地址、密钥、启动命令或环境变量。宿主在发现服务与确认绑定时分别提示，调用前核对版本和工具描述，按次确认查询内容。仅使用公网 HTTPS，不接受重定向、地址内嵌凭据、查询参数或片段。

远端按 [MCP Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 提供 `initialize`、`notifications/initialized`、`tools/list` 和 `tools/call`，支持协议版本 2025-11-25、2025-06-18、2025-03-26。可返回 JSON 或受限的 SSE。列举最多 4 页，每页 256 项。工具名称必须唯一匹配，唯一的必填参数为 `query`。以下可作为服务端的工具输入定义。

```json
{
  "type": "object",
  "properties": { "query": { "type": "string" } },
  "required": ["query"],
  "additionalProperties": false
}
```

查询限 1 至 400 个字符，不能含控制字符和可识别的凭据。结果只接收文本项，序列化后合计最多 32 KiB。远端发起的反向调用、资源、模板和自动重试均不支持。实现见[协议处理](../desktop/plugins/mcp.mts)。

对话中的原生客户端只连接本轮本地代理。用户选择和消息在同一事务中保存，任务出队后再次检查会话、账号、工具和授权。Codex 与 Claude Code 需在模型请求前确认工具可用。每次调用都必须经过本轮原生身份核验、参数检查和单次审批。授权不写入 CLI 持久配置，工作区恢复不会重放请求。见[按任务授权](../desktop/plugins/turns.mts)。

## 给其他用户分发

最简单的方法是分享单个 `*.boteam-plugin.json` 文件。需要维护多个版本时可以建立签名订阅源。密钥保存在仓库外，私钥仅供发布者使用。使用新目录运行以下示例。

```sh
node scripts/plugin-registry.mts keygen "$HOME/.boteam-publisher"
```

将下方配置保存为与 `clock.boteam-plugin.json` 同一目录下的 `catalog-spec.json`。`file` 仅允许由小写字母、数字和短横线组成的基础名与固定后缀。`inline` 为真时可完全离线分发。

```json
{
  "publisher": "Desk Lab",
  "sequence": 1,
  "validDays": 90,
  "inline": true,
  "plugins": [{ "file": "clock.boteam-plugin.json", "notes": "支持暂停和继续计时。" }],
  "revoked": []
}
```

```sh
node scripts/plugin-registry.mts build "$HOME/.boteam-publisher/private.pem" catalog-spec.json ./feed-1
node scripts/plugin-registry.mts check "$HOME/.boteam-publisher/public.txt" ./feed-1/catalog.boteam-registry
```

通过独立可信渠道交付公钥和指纹。用户在「添加插件 → 插件订阅源」手动确认。若 `inline` 为假，使用同目录的 HTTPS 站点同时提供签名索引和按摘要命名的包。安装时才下载包。发布命令只生成本地文件，不上传任何内容。

- 每个工作区最多订阅 8 个来源。单一索引上限 4 MiB、96 个插件和 1,024 条撤销记录，有效期最多 366 天。发布者名称与插件 ID 请避开 BoTeam 保留命名空间。
- 以签名公钥识别来源。每次发布递增 `sequence`。已经发布的同版本字节必须保持不变，修改内容请增加插件版本。仅用户明确发起的回退可重新选择仍有效的上一版本。
- 撤销版本时从 `plugins` 去掉该发行包，在 `revoked` 添加含完整 `digest` 与 `reason` 的记录并签署新索引。用户刷新后生效。同来源已撤销版本不能重新启用，移除来源也不清除撤销历史。
- 更换密钥视为新来源。请告知用户通过可信渠道核对新公钥、停用旧来源并重新授权。订阅不会自动安装、启用或更新代码。BoTeam 未内置第三方托管市场账号。

## 本地验证

```sh
node --test tests/plugin-*.test.mts tests/workbench-plugins.test.mts tests/runtime-files.test.mts
npm run check
node scripts/verify-plugins.mts
node scripts/verify-plugin-apps.mts
node scripts/verify-editors.mts
```

桌面脚本在有图形会话的环境中串行运行。它们使用临时目录、模拟账号和离线客户端，覆盖侧栏、安装、代码许可、文件菜单、跨窗口撤权、单轮工具、任务事件、签名安装与撤销。不要在日常工作区进行破坏性测试。
