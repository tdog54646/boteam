# Bot 工作台与验收记录

事项由 Bot 在原生会话中调用工具维护。是否建项取决于它接下的交付或决定，不能从消息条数、关键词或一次运行的退出状态推断。

| 功能 | BoTeam 中的行为 | 验证入口 |
| --- | --- | --- |
| 建立事项 | 主人明确要求，或 Bot 接下有完成标准的交付、审查或决定时建项。一项交付沿用一个编号。问候、随手咨询和进度查询可以直接回答。 | `tests/bot-item-turns.test.mts` |
| 完成、等待与取消 | Bot 可以记录交付证据，再主动关闭原事项。进度回复、运行失败和派工结束均不会自动关闭事项。外部等待要写明原因，取消要说明理由。 | `tests/bot-item-tool.test.mts`、`tests/bot-items.test.mts` |
| 关闭日志 | 主人或 Bot 关闭事项时记录到 Bot 的月度日志。同一天重开再关只记一次，跨日再关会增加一条。写盘失败保留待写事件，下次可补写。 | `tests/bot-item-journal.test.mts` |
| 评论和决策 | 评论回到所属 Bot 与原聊天。更新依据最新版本，保留字段修改、评论、附件和状态历史。一个事项可同时提五个问题，支持推荐、多选、自由填写和分次提交。 | `tests/bot-item-turns.test.mts`、`tests/bot-items.test.mts` |
| 主页与群聊 | 主页按状态分组，可暂缓、重开或批量处理。群聊可按成员和来源聊天看事项，点开同一条详情。 | `tests/bot-item-groups.test.mts`、`tests/bot-group-items.test.mts` |
| 私聊派工 | 接单方在自己的聊天处理任务。运行时，发起方的派工行与接单 Bot 同步显示进度。完成后，发起方可以展开同一行阅读接单方的最终答复，工具调用间的过程说明留在工作记录中。事项可关联派工记录及 GitHub PR。 | `tests/bot-delegation-lifecycle.test.mts`、`tests/bot-delegation-views.test.mts`、`tests/bot-items.test.mts` |
| [主动委派与群内接力](guide.zh-CN.md#主动委派和群内自动接力) | 私聊和群聊独立启用。输入框预览首轮成员。协调者按 SOUL 专长、服务和项目查询成员。群内参与者可咨询或移交，公开点名可邀请只读补充。所有分支共享已联系名单和预算，正式答复后负责人可追问一次。 | `tests/manager-routing.test.mts`、`tests/project-manager.test.mts`、`tests/collaboration.test.mts`、`scripts/verify-composer-ui.mts` |
| [受管 Worker 和分阶段任务](guide.zh-CN.md#受管-worker-和分阶段任务) | 逐项登记依赖，模型根据中途回报调整分工、验收或退回，再按需续办历史计划。子任务只向上级回报，等待期间释放并发名额。复核绑定实际工作区和版本。 | `tests/manager-lifecycle.test.mts`、`tests/manager-recovery.test.mts`、`tests/managed-workers.test.mts`、`tests/worker-bridge.test.mts` |
| [事项、Worker 和 PR](manager-delegation.md) | 用同一事项追踪派发、返工和 PR。负责人按事件继续工作，登记的验收条件要求读取回报并核对证据。 | `tests/manager-items.test.mts`、`tests/manager-pr-watch.test.mts`、`tests/manager-evidence.test.mts`、`tests/manager-coordinator.test.mts` |
| 输入框续问 | 普通会话用会话的智能体，Bot 私聊用该 Bot，设定默认 Bot 的群聊用其智能体。生成提示区分“这项工作已完成”和“用户明确表示结束”，已有草稿优先。 | `tests/chat-followup-suggestions.test.mts`、`tests/native-followup-suggestions.test.mts` |
| 主页建议 | 巡视根据近期工作与未结事项给出最多五条建议。主人可忽略，或点选并编辑后发送。失败记录本身不会变为待办。 | `tests/bot-suggestions.test.mts`、`tests/bot-profiles.test.mts` |
| 计划运行记录 | 巡视和记忆维护各保留最近五次结果。主页显示状态和时间，点进计划可区分手动和自动运行，查看新增建议、检查消息和记忆变更数量。旧版只留下时间的记录不推断为成功。 | `scripts/verify-bot-maintenance.mts`、`tests/bot-profiles.test.mts` |
| 灵魂初始化与调整 | 开启自动提取后，新 Bot 在主聊天完成首个有效任务时，可直接写入 `SOUL.md` 的职责和工作方式。问候或失败的任务不触发初始化。之后可在私聊明确要求调整，也可在设置中预览最近私聊生成的建议，保存后生效。保留原有的 `Never` 段，并发修改以较新的设置为准。 | `tests/bot-soul-setup.test.mts`、`scripts/verify-bot-auto-memory.mts` |
| 灵魂页 | 阅读 Markdown 或双击编辑。显示保存状态、行数和词数。失焦和离开时自动保存普通修改，冲突时可选磁盘版本或保留草稿。 | `src/BotSoulPage.tsx`、`tests/bot-soul-editor.test.mts` |
| 记忆页 | 「它知道的事」支持快速新增、逐条编辑和忘记，显示日期、来源、文件行数。「历史记录」按日分组，展开可查看差异、依据和撤销。两页都支持作为文件打开。 | `tests/bot-memory-facts.test.mts`、`tests/bot-memory-history-view.test.mts`、`scripts/verify-bot-memory-navigation.mts` |
| 即时和主动记忆 | 在有写入权限的主人私聊中，`bot_memory` 使用固定参数结构，每轮单独给出可选原句。兼容只传 `fact` 的旧调用。文件新增与工具选择共用资格检查，在本轮成功后逐条合并。去重覆盖标准化文本和常见通用汇报格式。 | `tests/bot-turn-memory.test.mts`、`tests/bot-turn-eligibility.test.mts` |
| 删除和更正 | 按用户指令分句匹配独立列表项，排除保留项。唯一匹配后由宿主绑定条目 ID 和版本。局部更正保留主体、日期和来源。目标缺失或不唯一时跳过并说明。修改为已有内容时保留已有条目。 | `tests/bot-turn-management.test.mts`、`tests/bot-memory-management-language.test.mts` |
| 版本与顺序 | 可编辑正文保留在 `MEMORY.md`。`bot_memory_versions` 仅保存摘要、标识、计数、顺序、版本和删除时间。用首次访问时的可信文件建立索引，后续在写入历史确认时同步。设置或新消息导致同一条目变化时，旧任务跳过冲突部分，无关条目可继续提交。 | `desktop/bot-memory-versions.mts`、`tests/bot-turn-memory.test.mts` |
| 额度中断 | 已暂存的工具选择以摘要和版本随原任务保存。续跑时从原消息重新生成候选，检查会话、权限、来源、学习设置和条目版本。失败、停止或授权失效时不提交。 | `tests/bot-memory-quota.test.mts` |
| 聊天回执 | 展开「记忆已更新」或「已更新灵魂设置」核对实际新增、移除的条目及变更的笔记，或打开对应设置。应用聊天外的更新时显示一次提示，点整理回执的更改数可跳到对应历史。回合失败、权限不足、变化无法归到本轮时，不为这次写入出具成功回执。 | `tests/bot-turn-memory.test.mts`、`tests/bot-turn-recall.test.mts` |
| 定时维护 | 每天或每周按本地时间在 03:00 至 04:00 分批启动。03:00 后新开启的 Bot 可在当日 08:00 前运行。之后只补跑凌晨 03:00 已开启的计划，至次日 03:00 截止。没有新消息时只标记已检查。 | `tests/bot-tidy-scheduling.test.mts`、`tests/bot-turn-memory.test.mts` |
| 推迟与重试 | 忙碌时推迟，最多两个 Bot 同时维护，手动任务优先。唤醒后等两分钟再检查，休眠中断或触发 Claude 用量限制时至少等 15 分钟再试，均不计入连续失败。连续 10 次失败会暂停自动运行，重新开启后重新计数。 | `tests/bot-tidy-scheduling.test.mts` |
| 检查范围 | 首次最多读取最近 100 条主人私聊消息，此后按进度处理新增消息。「立即运行」沿用当前进度。「重新检查最近 100 条」只补查，不推进进度。关闭自动提取后，主人仍可明确要求保存。 | `tests/bot-auto-memory.test.mts` |
| 去重、纠错和归档 | 按原行校验整理操作，保留手写规则，区分不同项目和含义相反的记录。近期归档的旧事实由过时会话重新写回时，14 天内会优先保留在归档中，主人重新提出的内容除外。 | `tests/bot-tidy-operations.test.mts`、`tests/bot-memory-tidy.test.mts`、`tests/bot-memory-ledger.test.mts` |
| 跨聊天召回与隔离 | 仅主人私聊加载 `MEMORY.md`，首次最多取前 200 行，后续按变化更新。超出窗口的旧条目仍保留。开启自动提取后，按需提供主题笔记、月度日志摘录和 48 小时内最多 10 个其他私聊的摘要。群聊、频道和受邀任务不带入私人记忆。 | `tests/bot-turn-recall.test.mts`、`tests/chat-bot-mentions.test.mts` |
| 依据与确认 | 推断习惯至少需要两条不同的主人消息，经确认才入库。回复失败时，主人原话仅能佐证其他正常私聊中的同类请求。原消息被改动或删除后，详情不再展示失效的摘录。 | `tests/bot-memory-context.test.mts`、`tests/bot-auto-memory.test.mts` |
| 撤销与保护 | 「记忆 → 历史记录」保留最近 90 天内最多 1,000 次索引变更。撤销只反向处理当次仍有效的条目，保留后续无关修改、主题笔记与归档。敏感行在历史中隐藏，涉及敏感内容或无法安全区分的修改不能撤销。 | `tests/bot-memory-ledger.test.mts`、`tests/bot-memory-context.test.mts`、`scripts/verify-bot-auto-memory.mts` |
| Bot 身份、技能和工具 | 支持改名、吉祥物的装扮和底色、上传或生成头像、Bot 自有技能，以及逐 Bot 设置的 stdio 和 HTTP MCP。 | `tests/bot-pictures.test.mts`、`tests/bot-own-skills.test.mts`、`tests/bot-own-tools.test.mts` |

### 本机与配对计算机

| 功能 | BoTeam 中的行为 | 验证入口 |
| --- | --- | --- |
| 巡视来源 | 只检查最近七天有智能体活动且当前 Bot 可读取的工作区。读取 Git 状态、GitHub 待审和分配事项，以及已授权的 Slack、Linear 等来源。来源断开时保留原建议。仓库关闭 Issues 时仍检查 PR。 | `tests/bot-patrol-workspaces.test.mts`、`tests/bot-suggestions.test.mts` |
| 生成头像 | 本机已登录且具备生图能力的 Codex 或 Grok 在单独的临时目录工作。主人可以取消、重试、替换或撤销。上传和生成的图片统一裁为 512 × 512。已在另一窗口更换过的头像受到版本检查保护。 | `tests/bot-avatar-generation.test.mts`、`tests/bot-pictures.test.mts` |
| 分享和接收 | 主人预览并选择要分享的身份文件、头像、技能文档、工具描述、连接器、计划和事件建议。接收方预览后创建独立 Bot，使用自己的账号授权。导入计划默认停用，事件建议等待配置，设置说明按普通文本显示。 | `tests/bot-share-skills.test.mts`、`scripts/verify-bot-cloud-share.mts` |
| 云分享链接 | 连接自己的分享服务后可发布或更新同一个链接。下载时绑定服务返回的版本和摘要。停用链接后不能继续下载，先前导入的 Bot 保留。发布者的凭据只用于其配置的发布服务。 | `tests/bot-peers.test.mts`、`scripts/verify-bot-cloud-share.mts` |
| 配对计算机 | 主人开启共享并生成短时一次性链接，另一端固定证书后读取名单、在创建表单中选择远端计算机及其已启用的智能体。主人可撤销某台设备或停止共享。 | `tests/bot-peers.test.mts`、`scripts/verify-paired-bots.mts` |
| 跨机群聊 | 配对的 BoTeam 成员按群的点名或全员规则接收任务。接收方在本机 Bot 聊天处理，结果回到发起群。按投递编号关联回执，重启和重复回执不会产生第二份答复。群的续问使用默认 Bot 的智能体。 | `tests/bot-peer-groups.test.mts`、`scripts/verify-paired-bots.mts` |
| 服务授权 | 每个 Bot 有独立 HTTP MCP OAuth 授权、刷新与撤销。Composio 使用主人自己的项目和每个 Bot 的独立身份。备份及分享包不携带这些凭据。 | `tests/bot-services.test.mts`、`scripts/verify-bot-service-signin.mts` |
| Slack 自有应用 | 主人按工作区连接自己的 Slack 应用。验证 Bot 与 App 凭据属于同一应用，通过 Socket Mode 接收私信、点名和群线程；主人和访客分别按访问规则处理。可在应用中撤销。 | `tests/slack-channel.test.mts` |
| 连接器首页 | 空态依次显示 Slack、Google、Linear、GitHub 和「添加连接器」。已有绑定的 Bot 显示自己的连接。搜索、分类、账户和凭据设置由目录内进入。 | `scripts/verify-bot-connectors.mts` |
| Google Docs 与 Sheets | 主人逐 Bot 选择 Google 账号和服务。Docs 可从 Markdown 建立文档、读取正文和评论、追加、替换和评论。Sheets 可建表、读取和写入范围、追加、按键更新。历史只读授权需要重新授权才能写入。只读运行仅开放查询，访客不会获得主人的 Google 工具。 | `tests/google-files.test.mts`、`scripts/verify-google-files.mts` |
| Slack 托管安装与发帖 | 本人或持一次性协助码的管理员安装。安装者可授权桌面手工回复以个人或电脑名称显示。身份切换在获得批准前沿用原设置。Bot 对外回复保留应用身份。 | `tests/slack-host.test.mts`、`scripts/verify-managed-slack.mts` |
| Composio 事件 | 每个项目配置一个签名入口。收到事件后先验签并去重，再按 Bot 身份和触发器选择明确启用的规则。同一事件只启动一次，具体触发器优先于通配规则。 | `tests/bot-composio-events.test.mts` |
| 订阅额度中止和续跑 | Codex 与 cc 的原生终止信号触发等待。关联 worker 全部因额度中止时，同一事项才转为等待。重试可关闭、手动触发或按复位时间继续，保留原任务、原线程及一次汇总。普通网络限速按原有错误处理。 | `tests/usage-limit-runs.test.mts`、`tests/bot-delegation-lifecycle.test.mts` |

### 签名版逐项访问官网（2026-12-05）

从本机 arm64 签名版的 Bot 连接器目录逐个点击 23 项，23 项都进入服务商官网。6 项显示了 BoTeam 的访问请求或权限，15 项停在登录或注册入口，Slack 和 PostHog 分别要求选择工作区和区域。此次测试停在授予账号权限之前。

下表的应用名链接到官网截图。测试在独立的 BoTeam 资料库中发起真实的授权请求，把应用交给系统的完整链接转到干净的 Chrome 或 Edge 窗口。每项都核对最终网址、页面内容和 HTTP 状态。Google 还用本机钥匙串和默认浏览器验证了账号选择、权限选择及取消后的回调。[签名版](../release/2026-12-05-live/BoTeam-darwin-arm64/BoTeam.app) · [应用内截图和跳转记录](../release/2026-12-05-live/verification/verified/)

| 应用 | 官网落点 | 实测页面 |
| --- | --- | --- |
| [GitHub](../release/2026-12-05-live/verification/verified/github.png) | `github.com` | 提交私有应用清单后进入 GitHub 登录页。 |
| [Vercel](../release/2026-12-05-live/verification/verified/vercel.png) | `vercel.com` | 在授权入口选择 Vercel 登录方式。 |
| [Cloudflare](../release/2026-12-05-live/verification/verified/cloudflare.png) | `mcp.cloudflare.com` | 显示 BoTeam 请求访问 Cloudflare API 和本机回调地址。 |
| [Supabase](../release/2026-12-05-live/verification/verified/supabase.png) | `supabase.com` | 跳转到控制台登录页。 |
| [Neon](../release/2026-12-05-live/verification/verified/neon.png) | `mcp.neon.tech` | 显示「Connect BoTeam to Neon」和本机回调地址。 |
| [Netlify](../release/2026-12-05-live/verification/verified/netlify.png) | `app.netlify.com` | 在授权入口选择登录方式。 |
| [GitLab](../release/2026-12-05-live/verification/verified/gitlab.png) | `gitlab.com` | 默认实例经过站点安全检查后显示账号登录表单。 |
| [Context7](../release/2026-12-05-live/verification/verified/context7.png) | `accounts.context7.com` | 服务端要求 OAuth，跳转到 Context7 登录页。 |
| [Slack](../release/2026-12-05-live/verification/verified/slack.png) | `api.slack.com` | 自建应用流程要求先选工作区，再创建和安装应用。 |
| [Sentry](../release/2026-12-05-live/verification/verified/sentry.png) | `mcp.sentry.dev` | 显示 BoTeam 请求访问的 Sentry 权限。 |
| [Datadog](../release/2026-12-05-live/verification/verified/datadog.png) | `app.datadoghq.com` | 默认 US1 站点显示登录页。 |
| [PostHog](../release/2026-12-05-live/verification/verified/posthog.png) | `oauth.posthog.com` | 要求先选择项目的数据区域。 |
| [Linear](../release/2026-12-05-live/verification/verified/linear.png) | `mcp.linear.app` | 显示 BoTeam 申请读写权限和本机回调地址。 |
| [Atlassian](../release/2026-12-05-live/verification/verified/atlassian.png) | `id.atlassian.com` | 跳转到 Atlassian 账号登录页。 |
| [Notion](../release/2026-12-05-live/verification/verified/notion.png) | `app.notion.com` | 跳转到 Notion 登录页。 |
| [ClickUp](../release/2026-12-05-live/verification/verified/clickup.png) | `app.clickup.com` | 显示连接 ClickUp MCP 的登录方式。 |
| [Airtable](../release/2026-12-05-live/verification/verified/airtable.png) | `airtable.com` | 跳转到 Airtable 登录页。 |
| [Todoist](../release/2026-12-05-live/verification/verified/todoist.png) | `app.todoist.com` | 跳转到 Todoist 登录页。 |
| [Zapier](../release/2026-12-05-live/verification/verified/zapier.png) | `zapier.com` | 显示注册页和已有账号的登录入口。 |
| [Google](../release/2026-12-05-live/verification/verified/google.png) | `accounts.google.com` | 登录页显示「继续前往 BoTeam」。另用已登录的 Edge 打开五项权限选择页，取消后返回本机。 |
| [Granola](../release/2026-12-05-live/verification/verified/granola.png) | `mcp-auth.granola.ai` | 显示 Granola 的邮箱、SSO 及第三方登录方式。 |
| [Stripe](../release/2026-12-05-live/verification/verified/stripe.png) | `dashboard.stripe.com` | 跳转到 Stripe 控制台登录页。 |
| [Intercom](../release/2026-12-05-live/verification/verified/intercom.png) | `mcp.intercom.com` | 默认美国区域显示 BoTeam 请求访问工作区。 |

GitHub 旧包提交空的 Webhook 配置，官网返回 HTTP 200，但页面显示清单缺少接收地址。新包只在配置了公网接收地址时提交该字段。复测时 GitHub 接受清单并跳转到登录页。[旧包错误页](../release/2026-12-05-live/verification/initial/github.png) · [新包跳转记录](../release/2026-12-05-live/verification/verified/native.json)

MCP 在授权请求中传递服务端指定的权限范围，处理服务方重定向，并按声明校验回调的签发方。等待页支持重新打开、取消和重试。Linear 单独显示工作区连接流程。

按单击登录的要求，本机配好桌面客户端后，点击「添加 Google」直接打开账号选择页。实测经 Google 的测试应用提示，进入 `/signin/oauth/v3/consent`。Gmail 和日历申请只读权限，Drive、Docs 和 Sheets 申请读写及删除权限。五项均可单独选择。点击「取消」后，`127.0.0.1/oauth/callback` 显示「可以返回 BoTeam 查看登录结果」。本机客户端凭据以 macOS 钥匙串加密保存。项目处于外部测试模式，测试用户为项目所有者，这组权限的刷新令牌有效期为 7 天。[Google 刷新令牌说明](https://developers.google.com/identity/protocols/oauth2#expiration)

601 项自动化测试通过。另在签名版中以隔离服务验证账号绑定、拒绝与重试、跨设备回调、重新打开登录和按 Bot 管理。产物通过 macOS 严格签名检查，316 个桌面端、共享模块与前端构建文件逐字节匹配。[测试日志](../release/2026-12-05-live/verification/tests.log) · [目录交互验收](../release/2026-12-05-live/verification/catalog.log) · [签名](../release/2026-12-05-live/verification/signature.txt) · [构建内容比对](../release/2026-12-05-live/verification/packaged-files.json)

### 连接器逐项对照（2026-12-05）

从 Bot 的「连接器 → 添加」打开目录。下表中的进入、授权和管理都可以从这个窗口操作。

| 入口 | 选择后会发生什么 | 验证入口 |
| --- | --- | --- |
| 添加应用 | 23 项内置应用分两列。支持分类、收起窄窗口中放不下的分类、键盘导航、中英文搜索、按 URL 添加，以及查看和管理当前 Bot 已添加的应用。右上角数量和图标随当前 Bot 的连接变化。 | [目录定义测试](../tests/bot-connector-catalog.test.mts) · [Electron 交互验收](../scripts/verify-bot-connectors.mts) |
| Vercel、Cloudflare、Supabase、Neon、Netlify、Context7、Sentry、PostHog、Atlassian、Notion、ClickUp、Airtable、Todoist、Zapier、Granola、Stripe | 添加时读取 MCP 的认证要求，需要登录时在系统浏览器打开服务方的 OAuth 页面。完成授权后当前 Bot 可使用工具。拒绝授权可重试，也可在另一台电脑登录并粘贴回调地址，后续可从连接器管理登录或移除工具。 | [MCP 服务测试](../tests/bot-services.test.mts) · [浏览器回环验收](../scripts/verify-bot-service-signin.mts) |
| GitLab、Datadog、Intercom | GitLab 可直接使用默认地址，也可在「高级」填自建实例。Datadog 提供七个站点，Intercom 提供美国和欧洲区域。确认后进入所选端点返回的授权流程。 | [端点和地区测试](../tests/bot-connector-catalog.test.mts) |
| GitHub | 首次在 GitHub 创建此 Bot 的私有 GitHub App，可选择组织。随后登录 GitHub，安装应用并选择仓库。管理页可继续添加组织、打开安装设置、配置允许提问的成员或断开账号。 | [GitHub 授权与成员测试](../tests/bot-native-connectors.test.mts) |
| Linear | 打开 Linear 授权页，回调后从 Linear 读取当前身份。可添加工作区、管理允许提问的成员、重新登录或断开。 | [Linear 授权与工作区测试](../tests/bot-linear-connector.test.mts) |
| GitHub 与 Linear 事件 | GitHub 支持提及已注册的应用，Linear 支持 `@BoTeam` 加 Bot 标识。接收已配置来源签名的提及、分配，以及 Linear 的 Bot 标签。相同议题沿用同一 Bot 工作会话。允许提问者的结果默认由所连账号发回原议题或评论线程，主人可在管理页关闭回帖。其他成员明确点名时可收到限频的权限提示。 | [事件、线程、成员权限和回帖测试](../tests/bot-provider-events.test.mts) |
| Slack | 可使用托管安装，或打开 Slack 的官方应用创建页，用预填配置创建自己的应用并授权工作区。支持管理员协助安装和已有工作区管理。 | [Slack 托管安装验收](../scripts/verify-managed-slack.mts) · [Slack 频道验收](../scripts/verify-slack-channel.mts) |
| Google | 点击「添加」直接打开 Google 网页授权。默认申请邮件、日历和文件权限，可取消后改选服务，也可复用本机已有账号。首次在新电脑上使用时，登录 Google Cloud 并导入桌面 OAuth 客户端后自动继续授权。管理页可查看各账号和服务的权限。 | [Google 授权测试](../tests/bot-services.test.mts) · [文档和表格实测](../scripts/verify-google-files.mts) |
| Composio | 展开精选应用、搜索或浏览项目的完整目录。根据工具包进入免登录、托管授权或自有认证配置，等候时可重新打开授权页或取消。账号和工具可按 Bot 管理和移除。 | [Composio 登录与移除测试](../tests/bot-services.test.mts) · [Electron 交互验收](../scripts/verify-bot-connectors.mts) |
| 通过 URL 添加 | 输入 MCP 地址，确认应用名称。公开端点直接可用，OAuth 端点使用浏览器，密钥端点可填写 Bearer 密钥或自定义认证请求头。验证成功的凭据仅供该 Bot 使用。 | [自定义 MCP 和凭据测试](../tests/bot-services.test.mts) |
| Webhooks | 通过「在聊天中设置」把草稿交给主人确认。在管理页可以复制调用地址、发送示例、查看最近调用与结果聊天、暂停、轮换密钥及移除。规则可按字段过滤、选取字段、将相同主题并入仍在运行的任务。可配置 Standard Webhooks、GitHub、Sentry、Linear、PagerDuty 或 Stripe 签名。 | [Webhook 投递测试](../tests/bot-webhooks.test.mts) |

本机对 19 个默认官方 MCP 地址执行了初始化与授权发现，分别记录了实际返回的授权地址。Context7 的当前服务器也声明了 OAuth。服务商对具体账号的同意、组织审批和套餐权限，需要账号持有人在官方页面完成。桌面回调、拒绝、重试及按 Bot 隔离使用独立测试账号数据验收。[官方端点发现结果](../release/2026-12-05-connectors/verification/official-discovery.json)

GitHub、Slack、Google 和 Composio 使用主人控制的应用注册、托管服务或项目密钥。GitHub、Linear 或自定义 Webhook 若需从公网主动投递，还需让 HTTPS 反向代理将 `BOTEAM_WEBHOOK_ORIGIN` 转发到管理页所示的本机监听端口。Linear 工作区管理员还需创建 Webhook 并保存签名密钥。桌面关闭期间的投递依赖发送方重试或自行部署的队列。桌面 OAuth 回调使用本机回环地址。

官网复测前的签名包通过了 596 项自动化测试。签名版使用隔离资料库逐个点击了 23 个应用入口，覆盖目录搜索、拒绝与重试、跨设备回调以及 Webhook 管理。在另一次签名版实测中，系统浏览器打开本机测试授权服务，完成了一次授权码交换，查询第二个 Bot 的授权数为零，随后撤销了第一个 Bot 的访问令牌和刷新令牌。打包内的 316 个桌面、共享模块和界面构建文件逐字节匹配当时的工作区。[全量测试](../release/2026-12-05-connectors/verification/unit-tests-final.log) · [交互验收](../release/2026-12-05-connectors/verification/catalog.log) · [系统浏览器回调](../release/2026-12-05-connectors/verification/signed-browser-oauth.log) · [签名](../release/2026-12-05-connectors/verification/signature.txt) · [打包内容比对](../release/2026-12-05-connectors/verification/packaged-files.json)

Codex 的续问在回复结束后按需生成，只有用户明确表示结束时才提示模型返回空结果。

### 兼容与验收范围

- 配对端均运行 BoTeam 时可部署 Bot 并参加群聊。
- 导入的计划如果使用本机无法执行的 RRULE、时区或结果目标，保留完整草案供主人选择本机运行规则。配置前会显示原始值。
- 桌面 Google OAuth 使用主人导入的 Desktop 客户端。Gmail 与 Calendar 提供查询；Drive、Docs 和 Sheets 文件工具依据此 Bot 对所选账号的授权开放。
- BoTeam 提供可独立部署的 Slack 托管服务，也支持继续使用自有应用的 Socket Mode 连接。公网安装需要可访问的托管域名与该工作区授权。[部署说明](../services/README.md)
- Composio 的最后一条本机规则移除后，会核对同项目其他 Bot 与授权失效通知是否仍需订阅。仅自动撤销本机创建且远端 ID、地址仍一致的闲置订阅。历史或外部创建的订阅由主人在界面确认。
- 官网跳转和 Google 取消回调使用真实服务。授权成功后的工具调用及事件投递使用隔离测试端。各生产账号的权限与配额取决于服务商和组织设置。

### 2026-12-04 首版签名实测（Bot 工作台）

- **原资料库。** 在现有 codex 的「两小时有多少分钟」对话中，普通提问获得回答且事项数为零。明确要求建项后创建 #16。主人从详情评论，codex 在同一编号上修改标题和完成标准，交付 9 张名牌、2 张签到表的清单并主动标为完成。
- **私聊派工。** codex 建立 #17 并派给现有 cc。运行时，侧栏 22 × 22 的 cc 头像旁和派工行同时显示旋转提示。cc 在自己的对话完成 #18，交回讲义 65 元、名牌 28 元、海报 18 元，总计 111 元。codex 在发起派工的原对话汇报并关闭 #17。展开回执的正文和发给 codex 的回执逐字一致，仅含 cc 五段输出中的最后一段。三个事项均有对应 Bot 的月度结项日志。
- **续问与头像。** 原库 codex 生成可直接发送的筹备清单续问。另在隔离资料库中用 Tab 接受续问并按回车发送，普通 Claude 会话由 Claude 回复；群聊首轮点名 cc，续问按群默认设置交给 Codex。在原库的新建 Bot 表单中，当前 Codex 生成了 512 × 512 的 PNG，取消草稿后原有头像及版本一致。
- **隔离双端。** 同机两个应用进程使用独立资料库，经一次性邀请配对。群派工后接收端 cc 聊天和原群均显示 `47 × 13 = 611`。隔离的 Slack 私信收到 Codex 回复 `259`。同一签名 Composio 事件并发投递两次，cc 只执行一次并回复 `352`。MCP、Google OAuth 回环，以及分享链接发布两版、匿名接收和撤销均通过。
- **构建。** 557 项自动化测试通过。arm64 应用通过 macOS 严格签名验证，签名身份为 `BoTeam Local Build`，CDHash 为 `32021958db93df22fd91768a9ec8e003e2eefcce`。已比对签名包中的 284 个运行时和界面构建文件。

### 2026-12-04 连接器签名版实测

- 原资料库的 codex 回答“两打铅笔有多少支”，这一轮创建了零条事项。随后按要求创建 #19，收到评论后在同一编号修改标题和完成标准，交付三项清单并自行标为完成。cc 在自己的聊天核对三笔金额，codex 在派工原对话汇报 98 元。[原库记录](../release/2026-12-04-connectors/verification/original-library.json)
- 在原库中打开两个 Bot 的连接器页。cc 的空态显示四个服务图标；codex 的列表显示已有 WeChat 连接。从目录搜索进入 Google 或 Slack 时才出现对应配置。[cc 的空态](../release/2026-12-04-connectors/实测/原库-cc-连接器.png) · [codex 的已绑定列表](../release/2026-12-04-connectors/实测/原库-codex-连接器.png)
- 旧版本的 Codex 工具清单探测在 10 秒时中断整轮。加入 11 秒的模拟冷启动后复现，新版等待正常 RPC 时限。可选工具一直无响应时，普通消息只提交一次；需要委派权限的群任务仍须验证工具才能开始。565 项自动化测试通过。arm64 签名为 `BoTeam Local Build`，CDHash 为 `302ca265cd098f51476ec1521e7399b70f434ac2`。签名包中 295 个文件与本次源码及界面构建一致。使用隔离钥匙串验证了旧签名版创建的受保护条目可以在本次更新后读取。
- 隔离 Slack 接收端确认，主人在桌面线程输入的消息使用已批准的个人署名，Codex 回复 259 和 133 时均使用 Bot 身份。主人与获准成员首次在频道 @Bot 时都获得 93。另用两个独立签名版资料库验证生成、撤回、兑换及批准协助码，安装归属请求方 Bot，重启后可卸载。两个临时资料库各自持有独立测试密钥。[消息与发帖身份](../release/2026-12-04-connectors/verification/managed-slack.log) · [双端管理员安装](../release/2026-12-04-connectors/verification/managed-slack-admin.log)
- 最终签名版的原生 Codex 在隔离 Google 服务创建、追加、替换并回读文档，接收端记录的评论 `Please review` 锚定到 `Orchid final`。cc 新建表格，写入范围、追加及按键更新后，接收端的最终内容为 `Name/Qty`、`Tea/5`、`Mint/3`。运行使用临时资料库自己的加密密钥，未绑定该账号的 Bot 在测试中无法取得文件工具。[Google 接收端验收](../release/2026-12-04-connectors/verification/google-files.json)
