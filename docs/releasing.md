# 打包与发布 · macOS releases

[中文首页](../README.md) · [English home](../README.en.md) · [Current release](https://github.com/tdog54646/boteam/releases/latest)

发布版面向 Apple 芯片 Mac。使用 arm64 版 Node.js 24、npm 和 Xcode 命令行工具。普通用户直接[下载安装包](../README.md#安装)即可。下方命令在仓库根目录执行。

Build on an Apple silicon Mac with arm64 Node.js 24, npm and the Xcode Command Line Tools. The examples use a clean checkout. Agent subscriptions are unnecessary for building and for the default offline checks.

## 版本与测试 · Version and checks

Update `package.json` and `package-lock.json` together. Keep the release tag, installer filenames, both READMEs, demo links and [third-party notices](../THIRD_PARTY_NOTICES.md) on the same version. Review changed dependencies, their licenses and the source archives for any shipped native libraries.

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

**签名和公证。** 默认构建使用本机自签名。首次运行会下载并校验固定版本的 `rcodesign`。签名文件保存在 `~/Library/Application Support/BoTeam Build/identity.pem`，请勿提交或上传。可用 `BOTEAM_MAC_SIGN_IDENTITY` 指定钥匙串中的 Developer ID Application 身份。打包命令不会自动向 Apple 申请公证。请在发布页如实标明当前签名和公证状态。

**Signing and notarization.** The default build uses a local self-signed identity. The first build downloads and verifies a pinned version of `rcodesign`. Keep the identity file above private. To sign with an existing Developer ID Application identity, set `BOTEAM_MAC_SIGN_IDENTITY` to its Keychain name or SHA-1 fingerprint before packaging. Apple notarization is a separate step. If the final files change, regenerate their checksums before publishing.

## 验收与发布 · Test and publish

1. Mount the DMG read-only, check the Applications shortcut and copy `BoTeam.app` to an empty folder. Extract the ZIP into a second empty folder. Verify both copies with `codesign --verify --deep --strict "/path/to/BoTeam.app"`. This checks bundle integrity. Check signing identity and notarization separately.
2. Run `BOTEAM_TEST_EXECUTABLE="/path/to/BoTeam.app/Contents/MacOS/BoTeam" node scripts/verify-desktop.mjs` for each copy. Confirm the version in `Contents/Info.plist`. Inspect **BoTeam → 开源许可 / Licenses…** for the GPL, native library notices and Electron and Chromium credits.
3. For the demo, record both interface languages with sample data. Keep private projects, credentials and personal messages out of view. Check the [example data and report](demo/README.md) and disclose scripted replies. To package the examples, run `(cd docs/demo && zip -X "$out/BoTeam-$version-demo-files.zip" rides.csv ride.html)`.
4. Publish the matching source tag and a dependency source archive. For v1.0.0, the archive includes the WhatsApp, PTY and image-processing sources, the upstream build scripts and patches, `SOURCES.txt` and `SHA256SUMS`. Use those manifests and the [source table](../THIRD_PARTY_NOTICES.md#source-and-rebuilding) when checking later releases.
5. Create a draft release at the verified tag. Attach the DMG, ZIP, checksums, sources, both MP4s and demo files. Confirm asset names, sizes and digests before publishing it as the latest stable release. Check the public README links and download both installers again to verify their hashes.
