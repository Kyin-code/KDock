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

A board now takes **267 ms** to boot instead of **184 ms**. Capture both runs over UART, compare them side by side with linked scroll connectors, search for the first retry, and trace the initialization call chain in the firmware graph — with logs, hardware tools, OCR, visual annotation, and Agent conversations in a single window.

![Transfer view comparing two serial boot logs in the Maple Lake theme](docs/images/readme-overview.png)

*Screenshots show the current UI with sample logs, a simulated Agent conversation, and demo firmware data.*

## Try KDock

1. Download the **portable ZIP** from [test-latest](https://github.com/Kyin-code/KDock/releases/tag/test-latest), extract the full folder, and run `KDock.exe` — or use the **x64 setup EXE** installer.
2. Open **Transfer**, pick your serial port and baud rate, and click **Connect**. No board handy? Open **Advanced tools → Logic analyzer → Load demo** to inspect decoded UART/PWM/I²C/SPI waveforms immediately.
3. Press **Ctrl+F** to search the current view (**F3** / **Shift+F3** to jump) or **Ctrl+Shift+F** to search across settings, buffered logs, Agent workspaces, folders, and history. Press **F1** for context-sensitive help on the focused section.

> Requires Windows x64 and WebView2 Runtime. Rolling pre-release builds are unsigned and may trigger SmartScreen. In-app updates download strictly from KDock GitHub Releases, verify the manifest **SHA-256**, and never install without explicit user confirmation.

## Key capabilities

### Transfer, Terminal & Dual-Mode Compare
- **Multi-tab connections & high-precision timed send**: Run parallel Serial, TCP, UDP, and SSH tabs with per-tab settings, auto-archiving, and native Rust high-precision loop transmission (`1–3,600,000 ms`, strict input validation, safe SSH fallback).
- **Winc/Zed-inspired terminal & file navigation**: Direct ASCII terminal mode with an inline command-history & embedded-command ghost completion bar (`Tab` / `→` to accept, `Esc` to dismiss), plus a Files view featuring clickable path breadcrumbs, semantic file-type badges, instant live filtering, and a collapsible preview & outline drawer.
- **Dual-mode Compare**: Switch between **CLion-style dynamic scroll linking** (independent left/right scrolling with live SVG Bezier connectors and cross-pane focus highlights) and **Beyond Compare-style locked sync scroll** (fine-grained inline diff highlights plus a toggle to dim comment and blank-line differences).

### Code Blocks, C/C++/Python/Rust Outline & Hardware Suite
- **Unified code blocks & IDEA-style structure outline**: Syntax-highlighted code blocks with line numbers, language badges, copy/wrap/fold actions, and a fast pure-JS symbol outline (macros, structs, classes, enums, traits, impls, functions, variables) — providing source preview & structure outline in Files and Batch tools, plus Winc/Zed-style local completion hints in the Agent editor.
- **Flashing & firmware upgrade**: External probes (OpenOCD, J-Link, STM32CubeProgrammer, pyOCD, WCH-Link, AURIX), ROM bootloaders (ESP32 / STM32 UART & DFU with occupied-port checks and `python -m esptool` fallback), and slot-bound firmware upgrades.
- **Signals, buses & devices**: Cancelable Logic Analyzer (`sigrok-cli` + DSView decoders with `requestId`), SCPI Oscilloscope, Live Charts, Firmware Runtime Call Graph (ELF/BIN), USB/Network Capture, Visual Sequencer workflows, and Android ADB (wireless mDNS pairing, mirroring, safe allowlisted actions).

### Agent, OCR, Visual Annotation & Agent Talk
- **AI Agent + Skills & MCP Studio**: Connect OpenAI-compatible or Anthropic providers under **Settings → Model & provider**. Manage `.kdock/skills` and local/remote MCP servers with safe allowlist summaries, read PDFs/Office documents, render interactive charts/SVG/pinout visualizations in a tabbed workbench, and review every sensitive action in the Approval Center.
- **Built-in OCR (UI + Agent `ocr_read`)**: Open **Advanced tools → OCR** to drag, paste (`Ctrl+V`), or select images (`auto` / `zh` / `en`) using local Windows OCR, copy/save results, or send them straight to Agent — and let Agent invoke the read-only `ocr_read` tool directly.
- **Native visual annotation toolcall**: Original Apache-2.0 built-in tools (`edithere_status`, `edithere_annotate`, `edithere_export`) let Agent open an interactive multi-image (1–16) annotation canvas for click pins, regions, move arrows, and global feedback, returning compact structured `kdock-visual-feedback-1` summaries.
- **Agent Talk**: Run local multi-agent discussion rooms with built-in models and [external agents](docs/agent-talk.md), `@` mentions, task assignments, goal collaboration, repository-relative file write locks, and host-controlled project authorization.

## Investigate a slow boot

| Find the log entry | Compare both runs |
| --- | --- |
| ![Search across settings, logs and Agent messages](docs/images/readme-search.png) | ![Agent comparing two boot logs by stage](docs/images/readme-agent.png) |
| Search results include the source and surrounding text. | The sample comparison narrows the 83 ms regression to 82 ms in sensor initialization. |

| Follow the call chain | Inspect the signal |
| --- | --- |
| ![Firmware call chain starting at main](docs/images/readme-runtime.png) | ![Logic analyzer demo with UART, PWM, I²C and SPI](docs/images/readme-logic.png) |
| Open an ELF or BIN and follow callers or callees. | Check the retry against a capture or load a built-in demo. |

<details>
<summary>Appearance · eight full-window scenes, terminal palettes and UI scaling</summary>

![Settings showing eight scenes and a live appearance preview](docs/images/readme-settings.png)

</details>

## Build on Windows

Prerequisites: Node.js 22.13+ (24 recommended), npm, stable Rust with MSVC toolchain, Visual Studio C++ Build Tools, WebView2, and PowerShell 7. First-time firmware analyzer preparation downloads ~500 MB on demand.

```powershell
git clone https://github.com/Kyin-code/KDock.git
cd KDock
npm ci
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/bingraph/build-portable.ps1 -NoGraphviz
npm run tauri dev
```

Verify and build a local installer:

```powershell
npm run build
npm run test:vite:pages
cargo test --workspace --locked -- --test-threads=1
npm run tauri build
```

Local `npm run tauri build` packages the checked-out version without editing version files; output installers are written to `target/release/bundle/nsis/`. Official release CI sets `KDOCK_RELEASE_BUILD=1` and manages versions via Semifold.

## Guides and contributions

Detailed technical guides (in Chinese): [Firmware packages](docs/01-固件包格式与打包算法.md) · [Flashing](docs/05-烧录-外部烧录器.md) · [File transfer](docs/06-设备文件传输.md) · [Logic analyzer](docs/09-逻辑分析仪-准确性与解码自测.md) · [Runtime graph](docs/10-固件运行结构分析器.md) · [Reasoning modes](docs/11-模型思考强度与测试.md) · [Agent files and reports](docs/14-Agent文件与报告.md)

Include the KDock version, Windows version, and redacted reproduction steps when opening an [issue](https://github.com/Kyin-code/KDock/issues). For pull requests, include tests and update help/notices where applicable.

## Open-source credits

KDock is licensed under [Apache-2.0](LICENSE). Thank you to the open-source projects behind the desktop shell, embedded analysis, and UX inspiration:

- **Desktop and charts** · [Tauri](https://github.com/tauri-apps/tauri) · [serialport-rs](https://github.com/serialport/serialport-rs) · [uPlot](https://github.com/leeoniya/uPlot) · [RustCrypto](https://github.com/RustCrypto)
- **Documents** · [PDF.js](https://github.com/mozilla/pdf.js) · [pdf-lib](https://github.com/Hopding/pdf-lib) · [KaTeX](https://github.com/KaTeX/KaTeX) · [fflate](https://github.com/101arrowz/fflate)
- **Firmware analysis** · [Python](https://github.com/python/cpython) · [pybingraph](https://github.com/manelfx/pybingraph) · [angr](https://github.com/angr/angr) · [Cytoscape.js](https://github.com/cytoscape/cytoscape.js)
- **Design & UX references** · [Winc](https://github.com/DEEIX-AI/Winc) · [Zed](https://github.com/zed-industries/zed) · [opencode](https://github.com/anomalyco/opencode) · [CC Switch](https://github.com/farion1231/cc-switch) · [OxideSerial](https://github.com/Z1R343L-D77/OxideSerial) · [Codex](https://github.com/openai/codex) · [MICU-OmniProbe](https://github.com/zuoliangyu/MICU-OmniProbe) · [Calculator](https://github.com/microsoft/calculator)
- **Model data** · [ModelDNA](https://github.com/RadicalNotion/modeldna-cli) · [Model Provenance Kit](https://github.com/cisco-ai-defense/model-provenance-kit) · [models.dev](https://github.com/anomalyco/models.dev)

**[Full repository index and integration notes](docs/open-source/README.md)** · [Rust](docs/open-source/rust.md) · [npm](docs/open-source/npm.md) · [Python](docs/open-source/python.md)

The separately running firmware analyzer includes LibVEX and the Unicorn engine (see [analyzer notices](tools/bingraph/THIRD_PARTY_NOTICES.md)). See [NOTICE](NOTICE) and [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt) for attributions and license texts.
