# Bot 功能对照

参照本机 Orca 1.4.285，源码提交为 `022b68a88f84fe6dacbf730808469d47adc46f45`。事项由 Bot 在原生会话中调用工具维护。是否建项取决于它接下的交付或决定，不能从消息条数、关键词或一次运行的退出状态推断。[Orca Bot 行为规则](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/bots/bot-preamble.ts)

| 功能 | BoTeam 中的行为 | 验证入口 |
| --- | --- | --- |
| 建立事项 | 主人明确要求，或 Bot 接下有完成标准的交付、审查或决定时建项。一项交付沿用一个编号。问候、随手咨询和进度查询可以直接回答。 | `tests/bot-item-turns.test.mjs` |
| 完成、等待与取消 | Bot 可以记录交付证据，再主动关闭原事项。进度回复、运行失败和派工结束均不会自动关闭事项。外部等待要写明原因，取消要说明理由。 | `tests/bot-item-tool.test.mjs`、`tests/bot-items.test.mjs` |
| 关闭日志 | 主人或 Bot 关闭事项时记录到 Bot 的月度日志。同一天重开再关只记一次，跨日再关会增加一条。写盘失败保留待写事件，下次可补写。 | `tests/bot-item-journal.test.mjs` |
| 评论和决策 | 评论回到所属 Bot 与原聊天。更新依据最新版本，保留字段修改、评论、附件和状态历史。一个事项可同时提五个问题，支持推荐、多选、自由填写和分次提交。 | `tests/bot-item-turns.test.mjs`、`tests/bot-items.test.mjs` |
| 主页与群聊 | 主页按状态分组，可暂缓、重开或批量处理。群聊可按成员和来源聊天看事项，点开同一条详情。 | `tests/bot-item-groups.test.mjs`、`tests/bot-group-items.test.mjs` |
| 私聊派工 | 接单方在自己的聊天处理任务。运行时，发起方的派工行与接单 Bot 同步显示进度。完成后，发起方可以展开同一行阅读接单方的最终答复，工具调用间的过程说明留在工作记录中。事项可关联派工记录及 GitHub PR。 | `tests/bot-delegation-lifecycle.test.mjs`、`tests/bot-delegation-views.test.mjs`、`tests/bot-items.test.mjs` |
| 输入框续问 | 普通会话用会话的智能体，Bot 私聊用该 Bot，设定默认 Bot 的群聊用其智能体。生成提示区分“这项工作已完成”和“用户明确表示结束”，已有草稿优先。 | `tests/chat-followup-suggestions.test.mjs`、`tests/native-followup-suggestions.test.mjs` |
| 主页建议 | 巡视根据近期工作与未结事项给出最多五条建议。主人可忽略，或点选并编辑后发送。失败记录本身不会变为待办。 | `tests/bot-suggestions.test.mjs`、`tests/bot-profiles.test.mjs` |
| 记忆整理 | 可查看 Bot 的归并、纠正和主题归档记录。撤销前核对当前正文，保留后来手动修改的内容。 | `tests/bot-memory-tidy.test.mjs` |
| Bot 身份、技能和工具 | 支持改名、吉祥物的装扮和底色、上传或生成头像、Bot 自有技能，以及逐 Bot 设置的 stdio 和 HTTP MCP。 | `tests/bot-pictures.test.mjs`、`tests/bot-own-skills.test.mjs`、`tests/bot-own-tools.test.mjs` |

### 本机与配对计算机

| 功能 | BoTeam 中的行为 | 验证入口 |
| --- | --- | --- |
| 巡视来源 | 只检查最近七天有智能体活动且当前 Bot 可读取的工作区。读取 Git 状态、GitHub 待审和分配事项，以及已授权的 Slack、Linear 等来源。来源断开时保留原建议。 | `tests/bot-patrol-workspaces.test.mjs`、`tests/bot-suggestions.test.mjs` |
| 生成头像 | 本机已登录且具备生图能力的 Codex 或 Grok 在单独的临时目录工作。主人可以取消、重试、替换或撤销。上传和生成的图片统一裁为 512 × 512。已在另一窗口更换过的头像受到版本检查保护。 | `tests/bot-avatar-generation.test.mjs`、`tests/bot-pictures.test.mjs` |
| 分享和接收 | 主人预览并选择要分享的身份文件、头像、技能文档、工具描述、连接器、计划和事件建议。接收方预览后创建独立 Bot，使用自己的账号授权。导入计划默认停用，事件建议等待配置，设置说明按普通文本显示。 | `tests/bot-share-skills.test.mjs`、`scripts/verify-bot-cloud-share.mjs` |
| 云分享链接 | 发布或更新同一个链接。下载时绑定服务返回的版本和摘要。停用链接后不能继续下载，先前导入的 Bot 保留。发布者的凭据只用于其配置的发布服务。 | `tests/bot-peers.test.mjs`、`scripts/verify-bot-cloud-share.mjs` |
| 配对计算机 | 主人开启共享并生成短时一次性链接，另一端固定证书后读取名单、在创建表单中选择远端计算机及其已启用的智能体。主人可撤销某台设备或停止共享。 | `tests/bot-peers.test.mjs`、`scripts/verify-paired-bots.mjs` |
| 跨机群聊 | 配对的 BoTeam 成员按群的点名或全员规则接收任务。接收方在本机 Bot 聊天处理，结果回到发起群。按投递编号关联回执，重启和重复回执不会产生第二份答复。群的续问使用默认 Bot 的智能体。 | `tests/bot-peer-groups.test.mjs`、`scripts/verify-paired-bots.mjs` |
| 服务授权 | 每个 Bot 有独立 HTTP MCP OAuth 授权、刷新与撤销。Composio 使用主人自己的项目和每个 Bot 的独立身份。备份及分享包不携带这些凭据。 | `tests/bot-services.test.mjs`、`scripts/verify-bot-service-signin.mjs` |
| Slack 自有应用 | 主人按工作区连接自己的 Slack 应用。验证 Bot 与 App 凭据属于同一应用，通过 Socket Mode 接收私信、点名和群线程；主人和访客分别按访问规则处理。可在应用中撤销。 | `tests/slack-channel.test.mjs` |
| 连接器首页 | 空态依次显示 Slack、Google、Linear、GitHub 和「添加连接器」。已有绑定的 Bot 显示自己的连接。搜索、分类、账户和凭据设置由目录内进入。 | `scripts/verify-bot-connectors.mjs` |
| Google Docs 与 Sheets | 主人逐 Bot 选择 Google 账号和服务。Docs 可从 Markdown 建立文档、读取正文和评论、追加、替换和评论。Sheets 可建表、读取和写入范围、追加、按键更新。历史只读授权需要重新授权才能写入。只读运行仅开放查询，访客不会获得主人的 Google 工具。 | `tests/google-files.test.mjs`、`scripts/verify-google-files.mjs` |
| Slack 托管安装与发帖 | 本人或持一次性协助码的管理员安装。安装者可授权桌面手工回复以个人或电脑名称显示。身份切换在获得批准前沿用原设置。Bot 对外回复保留应用身份。 | `tests/slack-host.test.mjs`、`scripts/verify-managed-slack.mjs` |
| Composio 事件 | 每个项目配置一个签名入口。收到事件后先验签并去重，再按 Bot 身份和触发器选择明确启用的规则。同一事件只启动一次，具体触发器优先于通配规则。 | `tests/bot-composio-events.test.mjs` |
| 订阅额度中止和续跑 | Codex 与 cc 的原生终止信号触发等待。关联 worker 全部因额度中止时，同一事项才转为等待。重试可关闭、手动触发或按复位时间继续，保留原任务、原线程及一次汇总。普通网络限速按原有错误处理。 | `tests/usage-limit-runs.test.mjs`、`tests/bot-delegation-lifecycle.test.mjs` |

源码参照包括 [分享包和导入计划](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/shared/bots/bot-package.ts)、[公开分享请求](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/bots/sharing/bot-share-client.ts)、[独立头像生成](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/avatar-generation/avatar-image-agent-run.ts)和[额度恢复调度](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-account-schedule.ts)。

巡视的范围和历史处理可对照 [Orca 巡视规则](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/bots/bot-look-around-prompt.ts)。事项的版本检查与状态变更可对照 [Orca 事项写入实现](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/bots/bot-items-edits.ts)。

Codex 的续问在回复结束后按需生成，只有用户明确表示结束时才提示模型返回空结果。[Orca Codex 续问实现](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/codex/structured/turns/codex-composer-predictions.ts)

### 兼容与验收范围

- 配对端均运行 BoTeam 时可部署 Bot 并参加群聊。使用 Orca CLI 连接 Orca 服务器时可读取对方开放的 Bot 名单。两种连接分别显示，操作权限来自各自的服务器。
- 导入的计划如果使用本机无法执行的 RRULE、时区或结果目标，保留完整草案供主人选择本机运行规则。配置前会显示原始值。
- 桌面 Google OAuth 使用主人导入的 Desktop 客户端。Gmail 与 Calendar 提供查询；Drive、Docs 和 Sheets 文件工具依据此 Bot 对所选账号的授权开放。[Orca Docs 实现](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/google/google-docs.ts) · [Orca Sheets 实现](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/main/google/google-sheets.ts)
- BoTeam 提供可独立部署的 Slack 托管服务，也支持继续使用自有应用的 Socket Mode 连接。公网安装需要可访问的托管域名与该工作区授权。[部署说明](../services/README.md) · [Orca 回复身份交互](https://github.com/stablyai/orca/blob/022b68a88f84fe6dacbf730808469d47adc46f45/src/renderer/src/components/bots/slack/BotSlackPostAs.tsx)
- Composio 的最后一条本机规则移除后，会核对同项目其他 Bot 与授权失效通知是否仍需订阅。仅自动撤销本机创建且远端 ID、地址仍一致的闲置订阅。历史或外部创建的订阅由主人在界面确认。
- 本轮公网服务使用隔离测试端。生产 Slack、Linear、Google、Composio 或 Orca Cloud 账号的权限、配额和公网连通性须在对应账号下验证。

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
