# 打包与发布 · macOS releases

[中文首页](../README.md) · [English home](../README.en.md) · [Current release](https://github.com/tdog54646/boteam/releases/latest)

发布版面向 Apple 芯片 Mac。使用 arm64 版 Node.js 24、npm 和 Xcode 命令行工具。普通用户直接[下载安装包](../README.md#安装)即可。下方命令在仓库根目录执行。

Build on an Apple silicon Mac with arm64 Node.js 24, npm and the Xcode Command Line Tools. The examples use a clean checkout. Agent subscriptions are unnecessary for building and for the default offline checks.

## GitHub Actions

在 [BoTeam checks](https://github.com/tdog54646/boteam/actions/workflows/check.yml) 里按分支和提交查看结果。工作流随包含它的分支生效。`check` 运行 `npm run check`，`desktop` 在另一台 Apple 芯片 Mac 上执行 `npm run verify:ui`。两项都使用 Node.js 24.16.0 和 `npm ci`。桌面用例按照[离线清单](../scripts/verify-ui.mts)串行运行，无需真实订阅。

| 触发方式 | 通过两项验收后的交付 |
| --- | --- |
| 推送普通分支、手动运行 | `installers` 构建 DMG、ZIP 和 `SHA256SUMS`，可从本次运行的摘要或 Artifacts 下载，保留 7 天。 |
| 拉取请求 | 只运行离线检查。合并前确认 PR 所指的提交已通过。 |
| 首次推送 `v*` 标签 | 校验标签与 `package.json`、锁文件中的版本一致，且提交已在默认分支历史中。安装包通过验收后，`draft` 仅为这个新标签创建未发布的 GitHub Release 草稿，已有版本不会被覆盖。 |

[安装包验收](../scripts/ci-mac.mts)只允许这三个文件进入制品。它重算校验值，挂载只读 DMG、解压 ZIP，再对两份应用分别核对版本、验证签名并启动离线桌面验收。每台临时运行器生成自己的自签名身份。测试包没有 Apple 公证，流水线不需要 Apple 凭据。写入权限仅授予创建草稿的任务，该任务只下载当前运行已核验的制品，不检出或执行项目代码。

查看最新提交对应的实际运行，或在 Actions 页面选择 **Run workflow** 并指定分支。只有已推送的提交才能在云端测试。

```sh
gh run list --workflow check.yml --commit "$(git rev-parse HEAD)"
gh run watch RUN_ID --exit-status
gh run download RUN_ID --dir /path/to/new-folder
```

**Before publishing**, review the self-signed test installers, complete the source and demo assets below, and replace the installers and checksums if using Apple notarization. The workflow leaves the release in draft until a maintainer publishes it.

## 版本与测试 · Version and checks

Update `package.json`, `package-lock.json` and [the plugin host version](../desktop/plugins/manifest.mts) together. Keep the release tag, installer filenames, both READMEs, demo links and [third-party notices](../THIRD_PARTY_NOTICES.md) on the same version. Review changed dependencies, their licenses and the source archives for any shipped native libraries.

```sh
npm ci
npm audit
npm run check
npm run verify:ui
```

`verify:ui` opens real Electron windows with temporary profiles. Allow the suite to finish without moving the pointer over the test windows. The optional live account checks described in the [user guide](guide.zh-CN.md#从源码运行) can consume model quota.

## 构建安装包 · Build installers

```sh
npm run dist:mac
version=$(node -p 'require("./package.json").version')
out="$PWD/release/v$version"
base="BoTeam-$version-macOS-arm64"
(cd "$out" && shasum -a 256 -c SHA256SUMS)
hdiutil verify "$out/$base.dmg"
unzip -tq "$out/$base.zip"
```

`npm run package` produces the standalone app. `npm run dist:mac` stages its own copy, verifies the signature and creates both archives from that same bundle. It refuses to overwrite the output directory. For another build, pass a new path with `npm run dist:mac -- /path/to/new-folder`.

The Finder layout is a checked-in asset in `assets/dmg/`. To change icon positions, edit `layout.py` and regenerate `layout.dsstore` with Python and `ds_store==1.3.4`. Regular builds use the existing layout.

默认的 `npm run dist:mac` 使用本机自签名。首次运行会下载并校验固定版本的 `rcodesign`。签名文件保存在 `~/Library/Application Support/BoTeam Build/identity.pem`，请勿提交或上传。设置 `BOTEAM_MAC_SIGN_IDENTITY` 可改用钥匙串中的 Developer ID Application 身份。该命令不向 Apple 提交公证。请在发布页如实标明当前签名和公证状态。

The default `npm run dist:mac` uses a local self-signed identity. The first build downloads and verifies a pinned version of `rcodesign`. Keep the identity file above private. To sign with an existing Developer ID Application identity, set `BOTEAM_MAC_SIGN_IDENTITY` to its Keychain name or SHA-1 fingerprint before packaging. This command skips Apple notarization. State the signing and notarization status in the release notes.

## Apple 签名与公证 · Developer ID and notarization

仅在需要向 Apple 提交公证时使用以下流程，替代上面的默认构建。发布者需有 Apple Developer Program 会员资格、安装了 `notarytool` 和 `stapler` 的 Xcode，以及钥匙串内配对的 [Developer ID Application 证书](https://developer.apple.com/cn/help/account/certificates/create-developer-id-certificates/)和私钥。可在 Xcode 的 Apple 账户设置中选择团队，在「管理证书」中创建该证书。BoTeam 发布 DMG 和 ZIP，无需 Developer ID Installer 证书。

Use this workflow in place of the default build for [Apple notarization](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow). The publisher needs Apple Developer Program membership, Xcode with `notarytool` and `stapler`, and a Developer ID Application certificate with its matching private key in Keychain. Create the certificate in Xcode under Apple Accounts → Manage Certificates for the publishing team.

**首次配置 · One-time setup**

使用签名证书所属团队的 Team ID。将下方示例替换为自己的 Apple 账户和 Team ID，按终端提示输入 [App 专用密码](https://support.apple.com/zh-cn/102654)。密码只在本机输入，勿写进仓库、聊天或命令行参数。

Replace the placeholders with the Apple Account and Team ID of the signing team. Enter the [app-specific password](https://support.apple.com/en-us/102654) at the secure prompt. Keep credentials and private keys out of chat, shell arguments and the repository.

```sh
security find-identity -v -p codesigning
xcrun notarytool store-credentials "BoTeam-Notary" --apple-id "name@example.com" --team-id "YOURTEAMID"
```

存在多个证书时，设置 `BOTEAM_MAC_SIGN_IDENTITY` 为目标证书的 40 位 SHA-1 指纹。已有钥匙串公证配置时，可设置 `BOTEAM_MAC_NOTARY_PROFILE` 为该配置的名称。

If multiple certificates match, set `BOTEAM_MAC_SIGN_IDENTITY` to the exact 40-character SHA-1 fingerprint. To reuse another Keychain profile, set `BOTEAM_MAC_NOTARY_PROFILE` to its name.

**只检查配置 · Check credentials only**

```sh
npm run check:mac:apple
```

检查签名身份，并只读查询 Apple 公证历史以验证凭据。此命令不会构建或上传文件。

This checks the local identity and requests the team's notarization history to validate credentials. It skips building and uploading.

**构建并提交 Apple 公证 · Build and submit to Apple**

```sh
npm run dist:mac:apple
version=$(node -p 'require("./package.json").version')
out="$PWD/release/v$version-notarized"
base="BoTeam-$version-macOS-arm64"
(cd "$out" && shasum -a 256 -c SHA256SUMS)
```

命令会检查凭据，构建并签名应用，向 Apple 提交临时 ZIP，再给通过公证的应用附加票据。随后将该应用打进 DMG，对 DMG 单独签名、提交并附加票据。通过票据和 Gatekeeper 检查后，才会输出 DMG、包含已附票据应用的 ZIP 和校验值。失败时不会回退至自签名，也不会覆盖已有版本或发布到 GitHub。

The script checks credentials, builds and signs the app, submits a temporary ZIP to Apple and staples the accepted ticket to the app. It signs, submits and staples the DMG separately. The final DMG, ZIP of the stapled app and checksums appear only after ticket and Gatekeeper checks pass. The command never falls back to local signing, overwrites an existing release or publishes to GitHub.

公证被拒时，用终端输出的提交 ID 查询 Apple 日志。If Apple rejects a submission, replace `SUBMISSION_ID` with the ID printed before the wait.

```sh
xcrun notarytool log SUBMISSION_ID --keychain-profile "${BOTEAM_MAC_NOTARY_PROFILE:-BoTeam-Notary}"
```

## 验收与发布 · Test and publish

1. Mount the DMG read-only, check the Applications shortcut and copy `BoTeam.app` to an empty folder. Extract the ZIP into a second empty folder. Verify both copies with `codesign --verify --deep --strict "/path/to/BoTeam.app"`. This checks bundle integrity. Check signing identity and notarization separately.
2. Run `BOTEAM_TEST_EXECUTABLE="/path/to/BoTeam.app/Contents/MacOS/BoTeam" node scripts/verify-desktop.mts` for each copy. Confirm the version in `Contents/Info.plist`. Inspect **BoTeam → 开源许可 / Licenses…** for the GPL, native library notices and Electron and Chromium credits.
3. For the demo, record both interface languages with sample data. Keep private projects, credentials and personal messages out of view. Check the [example data and report](demo/README.md) and disclose scripted replies. To package the examples, run `(cd docs/demo && zip -X "$out/BoTeam-$version-demo-files.zip" rides.csv ride.html)`.
4. Publish the matching source tag and a dependency source archive. For v1.1.0, the archive includes the WhatsApp, PTY and image-processing sources, the upstream build scripts and patches, `SOURCES.txt` and `SHA256SUMS`. Use those manifests and the [source table](../THIRD_PARTY_NOTICES.md#source-and-rebuilding) when checking later releases.
5. Create a draft release at the verified tag. Attach the DMG, ZIP, checksums, sources, both MP4s and demo files. Confirm asset names, sizes and digests before publishing it as the latest stable release. Check the public README links and download both installers again to verify their hashes.
