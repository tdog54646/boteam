<p align="center"><img src="assets/generated-icon/icon.png" alt="" width="84" height="84"></p>
<h1 align="center">BoTeam</h1>
<p align="center"><a href="README.md" lang="zh-CN">简体中文</a> · <strong>English</strong></p>

**Bring Codex, Claude Code and other agents on your Mac into one project chat.** Talk to one agent directly, or use `@` mentions to hand work from one to another. Ask one to check a dataset and another to build a chart, then open the result beside the conversation.

[**Download v1.1.0 for macOS arm64**](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.dmg) · [Install](#install) · [Run from source](#run-from-source) · [Try the demo](docs/demo/README.md#try-it-with-your-own-agents)

<picture>
  <source media="(prefers-reduced-motion: no-preference)" srcset="docs/demo/walkthrough-en.webp">
  <img src="docs/demo/preview-en.png" width="100%" alt="In BoTeam, Milo finds a rise from 112 to 140 km. The group chat stays open while Iris’s interactive ride report shows daily distances on the right.">
</picture>

[Watch the English demo · MP4](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-en.mp4) · [Full-size screenshot](docs/demo/preview-en.png) · [Download the CSV and interactive report](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-demo-files.zip)

The demo was recorded in the first BoTeam release with sample data and scripted agent replies. The interface has since changed. Unzip the example and open `ride.html` in a browser to switch between weeks. The report works offline without BoTeam or an account.

## Install

v1.1.0 targets **Apple silicon Macs with macOS 13 or later**. Bring your own agent CLI and account. If you already cloned the repository, you can [run from source](#run-from-source).

1. Download the [DMG](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.dmg) or [ZIP](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-macOS-arm64.zip). Both contain the same `BoTeam.app`.
2. In the download folder, run `shasum -a 256 BoTeam-1.1.0-macOS-arm64.dmg`. For the ZIP, use the `.zip` filename. Compare the result with the matching entry in [SHA256SUMS](https://github.com/tdog54646/boteam/releases/download/v1.1.0/SHA256SUMS). Stop if the values differ.
3. Open the DMG or extract the ZIP. Drag `BoTeam.app` into Applications and launch it from there. When upgrading, let running tasks finish, quit with ⌘Q and back up your [local data](#data-and-permissions) first.

> **This build is self-signed and has no Apple notarization.** If macOS cannot verify the developer, confirm that you trust the source and the checksum matches before using **System Settings → Privacy & Security → Open Anyway** as described in [Apple’s guide](https://support.apple.com/en-us/102445). Stop if macOS reports damage or malware.

## Start a conversation

1. Install and sign in to a chat-capable CLI such as [Codex](https://github.com/openai/codex), [Claude Code](https://code.claude.com/docs) or [OpenCode](https://opencode.ai/docs/cli/). Check that it works in your terminal.
2. If BoTeam opens in Chinese, click your avatar at the bottom left and choose **语言 → English**. Open **Settings → Agents** to check that BoTeam found your CLI.
3. **New workspaces default to Full access.** Start with **New agents → Permissions → Ask for approval** and a folder that contains no sensitive files.
4. Pick an agent under **New chat**, choose a project and ask “How do I run this project? Read the files without changing them.” You can start a normal chat without creating a Bot.
5. For a group, create two Bots under **Bots → +**, then choose **New group**. Type `@` to pick a recipient. Once the first Bot posts its findings, mention the second to continue.

Of the 44 entries in the [agent catalog](shared/agent-catalog.mts), 22 support both chat and terminal mode. The other 22 run in the terminal. Each CLI determines which models, permissions and approval options are available.

## Working in a project

| Task | How it works |
| --- | --- |
| Find requests | **Needs you** leads the items on each Bot’s **Home** and in group chats. Click the **Activity** bell at the top of the window to find questions, approvals, file selections, items and pairing requests across projects. Open one to respond. **Completed** and **Failed** each show the last 100 tasks. Enable **Settings → Notifications → Answer needed** for question alerts. |
| Review a delivery | Choose **View delivery** on a project member’s or implementation Worker’s receipt. Compare **Committed** with **Working tree**. A later change to the checkout does not replace the recorded commits. |
| Share original files | Attach files to the request. When a local Bot delegates, confirm the recipient and choose **Share selected files** (up to 64 MiB per recipient) or **Send text only**. Both receipts show the SHA-256 of each read-only copy. Forwarding requires a new selection. |
| Extend the workspace | Open **Plugins**, second in the left rail. Install Excalidraw or Image Markup and pin it below Channels. The workspace previews DOCX and XLSX files without any plugins. [User guide](docs/plugins.md) · [Plugin development](docs/plugin-development.md) (Chinese) |
| Run work in stages | In a project group, ask “@Lead investigate the export, fix it and ask @QA to review once tests pass.” The lead receives the first turn, chooses teammates, starts [managed workers](docs/guide.zh-CN.md#受管-worker-和分阶段任务) (Chinese) and checks evidence. Start with `@Lead and @QA` to ask both to reply immediately. |
| Track a delivery | Ask the lead to link the plan, workers and PR to a single item. With GitHub connected, the lead can [wait for CI or reviews](docs/guide.zh-CN.md#事项和-pr-跟进) (Chinese) and follow up within the original request. |
| Let a Bot involve a teammate | Describe each Bot’s specialty in the first paragraph of its `SOUL.md`. Supported local Bots have proactive delegation on by default. Turn it off in **Bot settings → Collaboration**. Groups start with both delegation and [automatic replies to mentions](docs/guide.zh-CN.md#主动委派和群内自动接力) (Chinese) on. You can turn either off in group settings. |
| Work on code in parallel | Give development Bots separate assignments in a Git project group. Each gets a worktree from the current `HEAD`. Uncommitted edits stay in the original folder. Review file diffs in the chat overview. |
| Leave precise feedback | Preview HTML, Markdown, spreadsheets, images and PDFs alongside the chat. Select text or mark a region in an image and send it back with a comment. |
| Try another approach | **Fork chat** keeps the context and shares the working directory. To isolate file changes too, use the sidebar’s fork option with a new Git worktree. |
| Give a Bot standing instructions | Edit `SOUL.md` and `MEMORY.md` in Bot settings. Private memories from the owner’s chats stay out of group prompts. |
| Collect recurring updates | Pick a Bot, project and time under **Schedules**. Tasks run on local time while the app is running. Bots can also connect to messaging channels. |

## Data and permissions

- BoTeam stores chats, tasks and account metadata in `~/Library/Application Support/BoTeam/` by default. Bot files live in `~/.boteam/bots/`. After an upgrade, macOS may ask again for access to the `BoTeam Safe Storage` keychain item.
- Each CLI uses its own credentials and configuration. It may send prompts and file contents to a model provider and incur charges. Review the working folder, chat permissions and channel access before starting a task.

## Run from source

Use arm64 Node.js 24 or later on an Apple silicon Mac. In an existing clone, run just the last two commands from the repository root.

```sh
git clone https://github.com/tdog54646/boteam.git
cd boteam
npm ci
npm start
```

`npm start` builds and opens the development app. A fresh clone has no `release/` directory. Packaging creates it when you need a standalone app or installers.

[GitHub Actions](https://github.com/tdog54646/boteam/actions/workflows/check.yml) runs code checks and the offline desktop suite on branch pushes and pull requests. Successful branch builds provide [verified macOS test installers](docs/releasing.md#github-actions).

| Command | Result |
| --- | --- |
| `npm run check` | Type and architecture checks, production build, renderer dependency checks and automated tests |
| `npm run verify:ui` | Offline desktop acceptance tests in temporary profiles |
| `npm run package` | Standalone app at `release/BoTeam-darwin-arm64/BoTeam.app` |
| `npm run dist:mac` | DMG, ZIP and `SHA256SUMS` in `release/v1.1.0/`, preserving existing releases |

[Contributing (Chinese)](CONTRIBUTING.md) · [Build a release](docs/releasing.md) · [Report an issue](https://github.com/tdog54646/boteam/issues)

Further reading in Chinese includes the [user guide](docs/guide.zh-CN.md), [architecture](docs/architecture.md), [TypeScript guide](docs/typescript.md), [acceptance results](docs/acceptance.md), [remote Claude gateway](services/claude-gateway/README.md) and [Slack host](services/README.md).

## License

BoTeam is licensed under the [GNU General Public License, version 3 only](LICENSE) (`GPL-3.0-only`). The WhatsApp integration ships with `libsignal` under GPLv3. Third-party software and artwork retain their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md) and [source downloads for this release](https://github.com/tdog54646/boteam/releases/tag/v1.1.0).
