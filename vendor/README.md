# BoTeam 内置文档编辑器

两个插件取自 [stablyai/orca-plugins](https://github.com/stablyai/orca-plugins/tree/c26f418a1cafc2ffe3e20bbd3be16ead8a568f2c/plugins) 的提交 `c26f418a1cafc2ffe3e20bbd3be16ead8a568f2c`。版权归 Lovecast Inc. 及相应第三方作者所有。「系统默认」表示由 BoTeam 随应用分发。

| 上游目录 | 版本 | 本机用途 |
| --- | --- | --- |
| `excalidraw` | 2.7.0 | 画布、Obsidian 笔记、带绘图数据的 SVG 和 PNG |
| `image-markup` | 2.0.1 | 本地图片标注、遮盖和导出 |

## 文件来源

- `orca-editors/<id>/` 原样保存上游 `plugins/<id>/` 中的 `orca-plugin.json`、编译好的 `editor/` 和 Excalidraw 的 `templates/`。源代码和构建测试在上游各插件的 `build/` 中。本仓库不执行上游构建或安装脚本。
- [截图](../public/plugin-covers)取自对应插件的 `images/`。图片标注的初始示例复用 Excalidraw 封面。
- [许可与第三方声明](../public/licenses/orca-editors)按插件保留 `LICENSE`和存在时的 `THIRD_PARTY_NOTICES.txt`。macOS 安装包内路径为 `Contents/Resources/licenses/orca-editors/`。
- BoTeam 的[安装清单](../desktop/plugins/bundles.mts)、[宿主适配](../desktop/plugins/editor-client.mts)与[文档管理](../desktop/plugins/editor-panel.mts)独立维护。每个编辑器按需载入独立的沙箱分区。只向当前框架交付获准打开的内容，文件路径和保存操作留在宿主。[资源加载器](../desktop/plugins/editor-assets.mts)在校验后仅在内存中适配与宿主相关的提示，保留原始资源、接口名和文件格式。

## 核对或更新版本

1. 从上述确切提交按原路径复制所列文件。不要修改生成的模块、字体或 WebAssembly 字节。用 `diff -qr` 与该提交逐个核对 `editor/`、`templates/`，清单、截图和许可用 `cmp` 核对。
2. 逐项核对[文件处理器与版本](../shared/plugin-editors.mts)。在各插件目录内将所有文件的相对路径统一为正斜杠，按 JavaScript 默认字符串顺序排序。每行依次拼接路径、制表符、文件原始字节的 SHA-256 小写十六进制和换行符 LF。对完整 UTF-8 文本再计算 SHA-256，核对[固定摘要](../desktop/plugins/editor-hashes.mts)。[加载器](../desktop/plugins/editor-bundle.mts)在首次打开时校验并缓存同一份字节。
3. 新版本需要单独评估宿主 API、能力和旧安装的升级路径。运行 `node --test tests/plugin-editors.test.mts tests/plugin-navigation.test.mts`、`npm run check`，在图形会话中运行 `node scripts/verify-editors.mts`。打包后可用 `BOTEAM_TEST_EXECUTABLE` 指向临时安装中的可执行文件重做桌面验证。
