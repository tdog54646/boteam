# BoTeam · Third-party notices

BoTeam 原创部分采用 GNU GPL 第 3 版。第三方代码、图标和字体保留各自的许可和署名。安装后可从 macOS 菜单 **BoTeam → 开源许可 / Licenses…** 打开随包声明。对应版本的源码、构建说明和依赖源码入口见 [GitHub Releases](https://github.com/tdog54646/boteam/releases)。

Copyright © 2026 BoTeam contributors. BoTeam is free software under the
[GNU General Public License, version 3 only](https://github.com/tdog54646/boteam/blob/v1.1.0/LICENSE).
You may modify and redistribute it under those terms. It comes without warranty.
Third-party works retain their own notices and terms. Product names and marks
belong to their respective owners.

## What ships in the app

On macOS, choose **BoTeam → 开源许可 / Licenses…** or open
`BoTeam.app/Contents/Resources/licenses/`. The folder contains the following files.

| File | Contents |
| --- | --- |
| `BoTeam.txt` | GPL version 3 |
| `desktop.txt` | Installed production packages, versions and notices, including libsignal, Baileys, node-pty, sharp and the libvips dependency list |
| `renderer.txt` | Dependencies included in the Vite renderer bundle, including React, Lucide, xterm.js, KaTeX and PDF.js |
| `additional-mit.txt` and `remark-math.txt` | MIT notices for packages that omit the full text from their npm distributions |
| `Electron.txt` and `LICENSES.chromium.html` | Electron and Chromium notices |
| `LGPL-3.0.txt` | Additional terms for the LGPL libraries used by the libvips build |
| `libvips.txt` | Licenses and acknowledgements for the native image codecs, font libraries and other dependencies in the macOS arm64 build |
| `lobehub-icons.txt` | LobeHub provider icons, MIT |
| `lovecast-mascots.txt`, `lovecast.txt` and `lovecast-google.txt` | Lovecast Inc. mascots and adaptations, including the agent and connector catalogs, Bot sharing, webhook filters, Google file tools and AI provider accounts, MIT |
| `orca-editors/` | Lovecast Inc. MIT licenses for Excalidraw and Image Markup, plus third-party software and font notices for Excalidraw |

AI provider account selection, cooldowns, profile isolation and usage reporting
adapt behavior from [Orca](https://github.com/stablyai/orca/tree/61a98bbfc223c4a7ad9c51a2cde2ca181c1e734b/src/main/providers/accounts)
(MIT, Copyright © 2026 Lovecast Inc.). See `lovecast.txt` for the license.

This software is based in part on the work of the Independent JPEG Group.
Portions of this software are copyright © 1996–2026 The FreeType Project
(https://freetype.org). All rights reserved.

## Source and rebuilding

The [v1.1.0 source tree](https://github.com/tdog54646/boteam/tree/v1.1.0)
contains the application, the build scripts and the
[lockfile with npm archive URLs and integrity hashes](https://github.com/tdog54646/boteam/blob/v1.1.0/package-lock.json).
From a clean checkout on Apple silicon with Node.js 24, run `npm ci` followed
by `npm run dist:mac`. You can rebuild with modified dependencies and your
own signing identity. No BoTeam signing key is needed.

| Component in v1.1.0 | Upstream source |
| --- | --- |
| WhatsApp integration | [Baileys 7.0.0-rc14](https://github.com/WhiskeySockets/Baileys/tree/7e7b0757e3f9f3c7789fb1cfd2f241d5002a199a), [libsignal 6.0.0, GPLv3](https://github.com/WhiskeySockets/libsignal-node/tree/bcea72df9ec34d9d9140ab30619cf479c7c144c7), [whatsapp-rust-bridge 0.5.4](https://github.com/jlucaso1/whatsapp-rust-bridge/tree/a0b265b852a916c35569da1b2046493c3c06c0db) |
| Image processing | [sharp 0.35.5](https://github.com/lovell/sharp/tree/51a990faa26ade5586a4934ac9673c98d8893326), [libvips 8.18.7](https://github.com/libvips/libvips/tree/v8.18.7), [sharp-libvips 1.3.4 build scripts, sources and patches](https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/build/posix.sh), [versions](https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/versions.properties) |
| Built-in editors | [Excalidraw 2.7.0 and Image Markup 2.0.1](https://github.com/stablyai/orca-plugins/tree/c26f418a1cafc2ffe3e20bbd3be16ead8a568f2c/plugins) |
| Terminal and runtime | [node-pty 1.1.0](https://registry.npmjs.org/node-pty/-/node-pty-1.1.0.tgz), [Electron 45.2.1](https://github.com/electron/electron/tree/v45.2.1) |

The [dependency source archive](https://github.com/tdog54646/boteam/releases/download/v1.1.0/BoTeam-1.1.0-dependency-sources.tar.gz)
includes the WhatsApp and image processing sources, node-pty, libvips build
scripts, patches, original URLs and checksums. See the
[release page](https://github.com/tdog54646/boteam/releases/tag/v1.1.0)
for the matching BoTeam sources. Users supply their own agent CLIs, model
subscriptions and third-party accounts.
