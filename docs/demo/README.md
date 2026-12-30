# 骑行周报 · Weekly rides

[中文首页](../../README.md) · [English home](../../README.en.md) · [English walkthrough](#try-it-with-your-own-agents)

## 用自己的智能体试一遍

[下载示例文件](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-files.zip) · [中文录屏](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-zh.mp4) · [高清截图](preview-zh.png)

想先看结果，解压后直接用浏览器打开 [`ride.html`](ride.html)。点「上周」「本周」可以切换数据。周报已内嵌两周的数据，无需联网。修改 CSV 后，已有网页不会自动更新。

1. 将 [`rides.csv`](rides.csv) 单独放入一个新文件夹，在 BoTeam 中把这个文件夹添加为项目。保留原来的 `ride.html` 以便对照。
2. 在「Bots → +」中创建两位支持聊天的 Bot。演示中，Milo 用 Codex，Iris 用 Claude Code。也可以让两位 Bot 使用同一个 CLI。
3. 在项目中新建群聊，选择这两位成员。确认他们都能读取项目里的 CSV，权限设为「请求批准」。输入 `@` 从列表选择 Milo，再输入下面的问题。

   > 看看 rides.csv，这周比上周多骑了多少？列出每天的数据，找出变化最大的一天。

4. 等 Milo 的回复出现在群里，再用 `@` 选择 Iris。

   > 参考刚才的数据，做一份骑行周报，保存为 ride.html。用柱状图展示每天的里程，让我能切换上周和本周，标出骑得最远的一天。请把样式和脚本写在同一个文件里。

5. 核对写入位置再批准。点击回复中的 `ride.html` 卡片打开预览。切换周次，看看总里程是否从 **112 公里** 变为 **140 公里**，周六是否从 32 公里变为 48 公里。

演示录自 BoTeam 首个正式版，展示了群聊、文件卡片和网页预览。新版界面略有变化。智能体由离线脚本模拟，因此录屏中的文案、图形和用时仅作示例。使用自己的 CLI 会访问其配置的模型，结果和费用取决于服务商与账号。

## Try it with your own agents

[Download the example files](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-files.zip) · [English recording](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-en.mp4) · [Full-size screenshot](preview-en.png)

To explore the finished report, unzip the example and open [`ride.html`](ride.html) in a browser. Select **Last week** or **This week**. Both weeks are embedded in the page, so it works offline. Editing the CSV will not change the existing report.

1. Copy just [`rides.csv`](rides.csv) into a new folder and add it as a project in BoTeam. Keep the example `ride.html` elsewhere for comparison.
2. Under **Bots → +**, create two Bots with chat support. The recording pairs Milo with Codex and Iris with Claude Code. Both Bots can also use the same CLI.
3. Start a group chat in the project with both Bots. Confirm that each can read the CSV and set permissions to **Ask for approval**. Type `@`, choose Milo from the list and ask the following.

   > Check rides.csv. How much farther did I ride this week? Show the daily distances and find the day with the biggest change.

4. When Milo’s answer appears in the group, type `@`, select Iris and send the next request.

   > Use those numbers to make a ride report. Save it as ride.html with a daily bar chart, a switch between weeks and a highlight for the longest ride. Keep all styles and scripts in the same file.

5. Check the destination before approving the write. Open the `ride.html` card in the reply and switch weeks. The total should change from **112 km to 140 km**, with Saturday rising from 32 km to 48 km.

The demo shows group chat, file cards and the interactive preview in the first BoTeam release. The interface has since changed. An offline script supplied the agent replies. The words, design and timing are illustrative. Your CLI will use its configured model, so results and charges depend on the provider and account.
