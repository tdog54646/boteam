# BoTeam 的 Slack 托管服务

这两个 ES 模块在你的服务器上运行。桌面应用连接该服务后，可以为每个 Bot 在选定的 Slack 工作区安装独立应用、接收线程消息并发送回复。管理员可以使用自己的服务账号协助安装。

### 启动服务

服务器需要 Node.js 24 或更高版本、一个可持久写入的目录，以及 Slack 和桌面端都能访问的 HTTPS 域名。在仓库根目录安装依赖后运行 `npm run build:runtime`，把 `dist/services/` 中的 `slack-host.mjs` 和 `slack-platform.mjs` 放到服务器的同一目录。下方的启动命令在部署目录运行。若直接从仓库根目录启动，则使用 `node --env-file=slack-host.env dist/services/slack-host.mjs`。

| 环境变量 | 用途 |
| --- | --- |
| `BOTEAM_SLACK_ORIGIN` | 服务的 HTTPS 根地址，例如 `https://slack.example.org`。Slack 会回调这个域名。 |
| `BOTEAM_SLACK_HOST_TOKEN` | 主人的桌面访问令牌，至少 32 个字符，单独随机生成。 |
| `BOTEAM_SLACK_KEY` | 加密数据库中 Slack 凭据的密钥，使用 32 个随机字节的标准 Base64 编码。重启和恢复时使用同一密钥。 |
| `BOTEAM_SLACK_DATABASE` | SQLite 文件的持久化路径。默认写入工作目录下的 `slack-host.sqlite3`。 |
| `BOTEAM_SLACK_ADDITIONAL_OWNERS` | 可选。JSON 对象将每个桌面账号标识映射到它自己的随机访问令牌。管理员使用独立账号时，在这里添加。 |
| `PORT` | 本机监听端口，默认 8789。 |

例如，在仅服务账号可访问的目录中生成一次配置。将示例域名和数据库目录替换为部署值。以下命令会创建 `slack-host.env`，若同名文件已存在则停止。

```sh
umask 077
node --input-type=module <<'JS'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
writeFileSync('slack-host.env', [
  'BOTEAM_SLACK_ORIGIN=https://slack.example.org',
  'BOTEAM_SLACK_DATABASE=/var/lib/boteam/slack-host.sqlite3',
  'BOTEAM_SLACK_HOST_TOKEN=' + randomBytes(32).toString('base64url'),
  'BOTEAM_SLACK_KEY=' + randomBytes(32).toString('base64'),
  ''
].join('\n'), { flag: 'wx', mode: 0o600 })
JS
node --env-file=slack-host.env slack-host.mjs
```

在 HTTPS 反向代理中将此域名的请求转给 `127.0.0.1:8789`，保留 Authorization、Slack 签名请求头和原始请求体。持久化目录和密钥需要一起备份。

### 从桌面安装

1. 在 Bot 的「连接器」中打开「添加连接器」，选择 Slack。填写托管地址和这个桌面账号的服务访问令牌。
2. 选择「获取配置令牌」，从 Slack 取得该工作区的配置刷新令牌，在桌面中连接工作区。选择安装，在 Slack 浏览器授权页核对工作区和应用后批准。需要管理员协助时，主人可以生成五分钟有效的一次性协助码。管理员在连接同一服务的桌面端兑换并批准。[Slack 的 OAuth 安装流程](https://docs.slack.dev/authentication/installing-with-oauth/)
3. 在已安装工作区中选择手工回复的显示身份。安装设置完成后，切换身份需要原安装者再次批准。主人在启用同步的 Slack 线程中手动回复时使用所选名称和头像。Bot 自动回复始终显示为应用。[Slack 的消息署名参数](https://docs.slack.dev/reference/methods/chat.postMessage/)
