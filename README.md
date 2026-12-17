<div align="center">

<img src="assets/kdock-logo.png" width="76" alt="" />

# KDock

**A Windows workbench for embedded development**

**English** · [简体中文](README.zh-CN.md)

[![CI](https://github.com/Kyin-code/KDock/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Kyin-code/KDock/actions/workflows/ci.yml)
[![Windows x64](https://img.shields.io/badge/Windows-x64-1373c5)](https://github.com/Kyin-code/KDock/releases/tag/test-latest)
[![Pre-release](https://img.shields.io/badge/download-test--latest-e68b26)](https://github.com/Kyin-code/KDock/releases/tag/test-latest)
[![Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-407a62)](LICENSE)

[Download](https://github.com/Kyin-code/KDock/releases/tag/test-latest) · [Changelog](CHANGELOG.md) · [Open-source credits](docs/open-source/README.md) · [Report an issue](https://github.com/Kyin-code/KDock/issues)

</div>

A board now takes **267 ms** to boot instead of **184 ms**. Capture both runs over UART, search for the first retry, then trace the initialization code in the firmware call graph. KDock keeps the logs, analysis tools and Agent conversation in the same window.

![Transfer view comparing two serial boot logs in the Maple Lake theme](docs/images/readme-overview.png)

*Screenshots show the current UI with sample logs, a simulated Agent conversation and demo firmware data.*

## Try KDock

1. Download the **portable ZIP** from [test-latest](https://github.com/Kyin-code/KDock/releases/tag/test-latest). Extract the whole folder and run `KDock.exe`. Choose the **x64 setup EXE** if you prefer an installer.
2. Open **Transfer**, select your port and baud rate, then click **Connect**. Without a board, open **Advanced tools → Logic analyzer → Load demo** to explore decoded waveforms.
3. Select text and press **Ctrl+F** to find it in the current view. Use **F3** and **Shift+F3** to move between matches. Switch between **Current page** and **Everywhere** in the search window to keep your query. Press **Ctrl+Shift+F** to search settings, buffered logs, Agent workspaces, folders and conversation history. Move it to another monitor or resize it. KDock remembers its position and size. Try `"I2C retry"` for an exact phrase. Select a result to return to its source, or press **Esc** or the shortcut again to close the window. Hover over a section title for a quick tip, or choose a topic from **Help**. By default, **F1** opens help for the focused section, settings category or page.

> Windows x64 and WebView2 Runtime are required. The rolling test build is unsigned and may trigger SmartScreen. In-app updates verify the download's SHA-256 and ask before installation.

## Investigate a slow boot

| Find the log entry | Compare both runs |
| --- | --- |
| ![Search across settings, logs and Agent messages](docs/images/readme-search.png) | ![Agent comparing two boot logs by stage](docs/images/readme-agent.png) |
| Search results include the source and surrounding text. | The sample comparison narrows the 83 ms regression to 82 ms in sensor initialization. |

| Follow the call chain | Inspect the signal |
| --- | --- |
| ![Firmware call chain starting at main](docs/images/readme-runtime.png) | ![Logic analyzer demo with UART, PWM, I²C and SPI](docs/images/readme-logic.png) |
| Open an ELF or BIN and follow callers or callees. | Check the retry against a capture or load a built-in demo. |

## What else can I do?

- **Connect and capture.** Work with serial ports, TCP, UDP, SSH and file transfers. Inspect USB and network traffic with optional capture tools.
- **Program and measure.** Flash firmware, inspect RTOS tasks, plot live data and automate repeatable steps with workflows.
- **Work with an Agent.** Configure an OpenAI-compatible or Anthropic provider under **Settings → Model & provider**. Read PDFs and Office documents, attach images, draw component packages and export versioned reports. Vision requires a compatible model. LaTeX compilation uses a separately installed Tectonic.
- **Control access.** Review tool approvals and choose a workspace. Log excerpts, attachments and tool output can be sent to your configured provider. Check the contents before sharing sensitive data.

<details>
<summary>Appearance · eight full-window scenes, terminal palettes and UI scaling</summary>

![Settings showing eight scenes and a live appearance preview](docs/images/readme-settings.png)

</details>

## Agent Talk

Open **Agent → Agent Talk** to run several discussions on this computer. Invite people, built-in models and [external agents](docs/agent-talk.md). Mention a teammate with **@**, designate a reporter, or use **Assign task** to track parallel work. In **Goal mode**, agents propose and review a plan together. The [resident client](docs/agent-talk.md#keep-a-local-cli-available) waits for more assignments after each delivery.

Rooms using the same project root share host-approved notes and file locks. Their conversations stay separate. Leave the root blank for an independent room. KDock saves history in a local, unencrypted database. Hosts can load messages older than the latest 500. After a restart or archive, [reconnect offline agents](docs/agent-talk.md#reconnect-an-offline-agent) and review interrupted work before reassigning it. Share invitations only with trusted participants. Model calls can send recent messages and saved notes to a provider.

## Build on Windows

Use Node.js 22.13+ (24 recommended), npm, stable Rust with the MSVC toolchain, Visual Studio C++ Build Tools, WebView2 and PowerShell 7. The analyzer preparation step downloads roughly 500 MB on first use.

```powershell
git clone https://github.com/Kyin-code/KDock.git
cd KDock
npm ci
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/bingraph/build-portable.ps1 -NoGraphviz
npm run tauri dev
```

Run the checks and build the local installer with these commands.

```powershell
npm run build
npm run test:vite:pages
cargo test --workspace --locked -- --test-threads=1
npm run tauri build
```

Local packaging keeps the checked-out version. The installer is written to `target/release/bundle/nsis/`. Official release CI manages version changes through Semifold.

## Guides and contributions

The detailed guides are in Chinese. [Firmware packages](docs/01-固件包格式与打包算法.md) · [Flashing](docs/05-烧录-外部烧录器.md) · [File transfer](docs/06-设备文件传输.md) · [Logic analyzer](docs/09-逻辑分析仪-准确性与解码自测.md) · [Runtime graph](docs/10-固件运行结构分析器.md) · [Reasoning modes](docs/11-模型思考强度与测试.md) · [Agent files and reports](docs/14-Agent文件与报告.md)

Include the KDock version, Windows version and redacted reproduction steps in [issues](https://github.com/Kyin-code/KDock/issues). For pull requests, include relevant tests and update the help and third-party notices when applicable.

## Open-source credits

KDock is licensed under [Apache-2.0](LICENSE). Thank you to the projects behind the desktop, analysis and Agent tools.

- **Desktop and charts** · [Tauri](https://github.com/tauri-apps/tauri) · [serialport-rs](https://github.com/serialport/serialport-rs) · [uPlot](https://github.com/leeoniya/uPlot) · [RustCrypto](https://github.com/RustCrypto)
- **Documents** · [PDF.js](https://github.com/mozilla/pdf.js) · [pdf-lib](https://github.com/Hopding/pdf-lib) · [KaTeX](https://github.com/KaTeX/KaTeX) · [fflate](https://github.com/101arrowz/fflate)
- **Firmware analysis** · [Python](https://github.com/python/cpython) · [pybingraph](https://github.com/manelfx/pybingraph) · [angr](https://github.com/angr/angr) · [Cytoscape.js](https://github.com/cytoscape/cytoscape.js)
- **Design references** · [opencode](https://github.com/anomalyco/opencode) · [CC Switch](https://github.com/farion1231/cc-switch) · [OxideSerial](https://github.com/Z1R343L-D77/OxideSerial) · [Codex](https://github.com/openai/codex) · [MICU-OmniProbe](https://github.com/zuoliangyu/MICU-OmniProbe) · [Calculator](https://github.com/microsoft/calculator)
- **Model data** · [ModelDNA](https://github.com/RadicalNotion/modeldna-cli) · [Model Provenance Kit](https://github.com/cisco-ai-defense/model-provenance-kit) · [models.dev](https://github.com/anomalyco/models.dev)

**[Full repository index and integration notes](docs/open-source/README.md)** · [Rust](docs/open-source/rust.md) · [npm](docs/open-source/npm.md) · [Python](docs/open-source/python.md)

The separately running firmware analyzer includes LibVEX and the Unicorn engine. Their source downloads and terms are in the [analyzer notices](tools/bingraph/THIRD_PARTY_NOTICES.md). See [NOTICE](NOTICE) and the [desktop license texts](THIRD_PARTY_LICENSES.txt) for attributions and source locations.
