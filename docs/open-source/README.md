# Open-source credits · 开源致谢

[English](../../README.md) · [简体中文](../../README.zh-CN.md) · [NOTICE](../../NOTICE) · [License texts](../../THIRD_PARTY_LICENSES.txt)

KDock's own code is [Apache-2.0](../../LICENSE). This index separates code and data distributed with the application from optional programs, build tools and acknowledgments. Package counts include multiple versions and platform variants of the same project.

| Package inventory | What it covers | Primary evidence |
| --- | --- | --- |
| [597 external Rust crate versions](rust.md) | Desktop runtime, Windows bindings, build and other targets | [Cargo.lock](https://github.com/Kyin-code/KDock/blob/main/Cargo.lock) |
| [100 npm entries](npm.md) | UI, document rendering, tools and platform binaries | [package-lock.json](https://github.com/Kyin-code/KDock/blob/main/package-lock.json) |
| [79 Python package versions](python.md) | 77 installed in the portable Windows analyzer, two for other targets | [requirements.txt](../../tools/bingraph/requirements.txt) and [uv.lock](../../tools/bingraph/uv.lock) |

Each row links to a versioned registry entry and its upstream repository. **Direct** identifies a declared dependency, including Rust build dependencies. Follow the links for the source of the specific version you use. The original copyright and license files take precedence over abbreviated labels.

中文读者可按上表查找具体包、版本、仓库与许可。清单包含开发工具、传递依赖和其他平台的包，同一仓库可能对应多行。桌面版在「设置 → 关于与数据 → 开源声明与许可」提供离线文本。分析器另外保留自身的许可和源码下载说明。

## Distributed components

| Area | Repositories and role |
| --- | --- |
| Windows desktop | [Tauri](https://github.com/tauri-apps/tauri) and [plugins](https://github.com/tauri-apps/plugins-workspace) host the UI. [windows-rs](https://github.com/microsoft/windows-rs), [WebView2 bindings](https://github.com/wravery/webview2-rs), [winreg](https://github.com/gentoo90/winreg-rs) and [screenshots](https://github.com/nashaofu/screenshots-rs) handle Windows integration. |
| Connections | [serialport-rs](https://github.com/serialport/serialport-rs), [socket2](https://github.com/rust-lang/socket2), [ureq](https://github.com/algesten/ureq), [rustls](https://github.com/rustls/rustls) and [webpki-roots](https://github.com/rustls/webpki-roots) support device and network connections. |
| Interactive terminal | [xterm.js and FitAddon](https://github.com/xtermjs/xterm.js) render the shell. [portable-pty](https://github.com/wezterm/wezterm) connects to Windows ConPTY. |
| Agent Talk storage | [rusqlite and libsqlite3-sys](https://github.com/rusqlite/rusqlite) provide MIT-licensed bindings to the bundled [SQLite 3.46.0](https://sqlite.org/src/info/96c92aba00c8375b) database engine ([public domain](https://sqlite.org/copyright.html)). |
| Visualization and documents | [uPlot](https://github.com/leeoniya/uPlot), [i18next](https://github.com/i18next/i18next), [image](https://github.com/image-rs/image), [PDF.js](https://github.com/mozilla/pdf.js), [pdf-lib](https://github.com/Hopding/pdf-lib), [KaTeX](https://github.com/KaTeX/KaTeX), [KaTeX fonts](https://github.com/KaTeX/katex-fonts) and [fflate](https://github.com/101arrowz/fflate) support plots, translation, images, documents and math. |
| Data handling | [Serde](https://github.com/serde-rs/serde), [serde_json](https://github.com/serde-rs/json), [Chrono](https://github.com/chronotope/chrono), [similar](https://github.com/mitsuhiko/similar), [crc32fast](https://github.com/srijs/rust-crc32fast) and [RustCrypto](https://github.com/RustCrypto) support parsing, comparisons and checksums. |
| Portable firmware analyzer | [CPython](https://github.com/python/cpython), [pybingraph](https://github.com/manelfx/pybingraph), [angr](https://github.com/angr/angr), [Capstone](https://github.com/capstone-engine/capstone), [Unicorn](https://github.com/unicorn-engine/unicorn), [LibVEX](https://github.com/angr/vex), [Ghidra](https://github.com/NationalSecurityAgency/ghidra) processor definitions via pypcode, and [Cytoscape.js](https://github.com/cytoscape/cytoscape.js) for offline graphs. pybingraph credits [bingraphvis](https://github.com/axt/bingraphvis) and [angr-utils](https://github.com/axt/angr-utils) for adapted code. |
| Model-family records | KDock extracts and reorganizes public data from [ModelDNA](https://github.com/RadicalNotion/modeldna-cli) and [Cisco Model Provenance Kit](https://github.com/cisco-ai-defense/model-provenance-kit), both Apache-2.0. The [snapshot](https://github.com/Kyin-code/KDock/blob/main/src-tauri/src/agent/model_dna_atlas.json) retains the source paths. The provider picker separately queries [models.dev](https://github.com/anomalyco/models.dev). |

[Desktop license texts](../../THIRD_PARTY_LICENSES.txt) include grouped copyright notices and unmodified MPL source downloads. The [Python analyzer](../../tools/bingraph/THIRD_PARTY_NOTICES.md) runs as a child process. Keep its original license files and [additional notices](../../tools/bingraph/EXTRA_LICENSES.txt) together. Those notices distinguish the native GPL components from Python package metadata and include source URLs and checksums for PyVEX and Unicorn. The [release script](https://github.com/Kyin-code/KDock/blob/main/scripts/stage-analyzer-sources.py) verifies both source archives against `uv.lock` and places them in the bundled analyzer’s `sources/` directory.

## Optional tools and integrations

These programs are invoked externally, offered through Environment setup or used for compatibility. Installed versions and their own licenses determine the applicable terms. Some dependencies are optional even within an individual feature.

| Area | Upstream projects |
| --- | --- |
| Logic acquisition and decoding | [DSView](https://github.com/DreamSourceLab/DSView), [PulseView](https://github.com/sigrokproject/pulseview), [sigrok-cli](https://github.com/sigrokproject/sigrok-cli), [libsigrok](https://github.com/sigrokproject/libsigrok), [libsigrokdecode](https://github.com/sigrokproject/libsigrokdecode) |
| USB, capture and media | [USBPcap](https://github.com/desowin/usbpcap), [UsbDk](https://github.com/daynix/UsbDk), [Zadig / libwdi](https://github.com/pbatard/libwdi), [Wireshark / tshark](https://gitlab.com/wireshark/wireshark), [FFmpeg](https://github.com/FFmpeg/FFmpeg), [BtbN builds](https://github.com/BtbN/FFmpeg-Builds) |
| Remote sessions and Android | [OpenSSH](https://github.com/openssh/openssh-portable), [Windows OpenSSH](https://github.com/PowerShell/Win32-OpenSSH), [PuTTY / Plink](https://git.tartarus.org/?p=simon/putty.git), [Tftpd64](https://github.com/PJO2/tftpd64), [ADB](https://android.googlesource.com/platform/packages/modules/adb/), [scrcpy](https://github.com/Genymobile/scrcpy) |
| Device tools | [OpenOCD](https://github.com/openocd-org/openocd), [pyOCD](https://github.com/pyocd/pyOCD), [probe-rs](https://github.com/probe-rs/probe-rs), [wlink](https://github.com/ch32-rs/wlink), [DAPLink](https://github.com/ARMmbed/DAPLink), [CMSIS-DAP](https://github.com/ARM-software/CMSIS-DAP), [esptool](https://github.com/espressif/esptool), [ESP-IDF](https://github.com/espressif/esp-idf), [RT-Thread Env](https://github.com/RT-Thread/env) |
| Development and simulation | [GCC](https://github.com/gcc-mirror/gcc), [GNU Binutils and GDB](https://sourceware.org/git/?p=binutils-gdb.git), [LLVM](https://github.com/llvm/llvm-project), [CMake](https://github.com/Kitware/CMake), [Ninja](https://github.com/ninja-build/ninja), [Meson](https://github.com/mesonbuild/meson), [OpenSSL](https://github.com/openssl/openssl), [Device Tree Compiler](https://git.kernel.org/pub/scm/utils/dtc/dtc.git), [QEMU](https://gitlab.com/qemu-project/qemu), [Renode](https://github.com/renode/renode), [LVGL](https://github.com/lvgl/lvgl) and [Windows port](https://github.com/lvgl/lv_port_win_visual_studio) |
| Protocol tools | [Mosquitto](https://github.com/eclipse-mosquitto/mosquitto), [MQTTX](https://github.com/emqx/MQTTX), [MQTT Explorer](https://github.com/thomasnordquist/MQTT-Explorer), [Paho MQTT](https://github.com/eclipse-paho/paho.mqtt.python), [Cangaroo](https://github.com/HubertD/cangaroo), [python-can](https://github.com/hardbyte/python-can), [cantools](https://github.com/cantools/cantools), [ModbusTool](https://github.com/ClassicDIY/ModbusTool), [PyModbus](https://github.com/pymodbus-dev/pymodbus) |
| Reports and graphs | [Tectonic](https://github.com/tectonic-typesetting/tectonic) compiles LaTeX locally. [Graphviz](https://gitlab.com/graphviz/graphviz) is an optional analyzer build input. |

DSView decoder setup can copy local decoder files and adapt registration metadata for the external sigrok process. The files retain their own notices. See [NOTICE](../../NOTICE) for details. Vendor tools and drivers such as J-Link, STM32CubeProgrammer and Npcap are subject to their vendors' terms.

## Development and releases

[Git](https://github.com/git/git) · [Git for Windows](https://github.com/git-for-windows/git) · [PowerShell](https://github.com/PowerShell/PowerShell) · [WinGet](https://github.com/microsoft/winget-cli) · [Node.js](https://github.com/nodejs/node) · [npm](https://github.com/npm/cli) · [Vite](https://github.com/vitejs/vite) · [Playwright](https://github.com/microsoft/playwright) · [Rust](https://github.com/rust-lang/rust) · [Cargo](https://github.com/rust-lang/cargo) · [rustup](https://github.com/rust-lang/rustup) · [Semifold](https://github.com/noctisynth/semifold) · [NSIS](https://sourceforge.net/p/nsis/code/HEAD/tree/) · [actions/checkout](https://github.com/actions/checkout) · [actions/upload-artifact](https://github.com/actions/upload-artifact) · [uv](https://github.com/astral-sh/uv) · [pip](https://github.com/pypa/pip) · [setuptools](https://github.com/pypa/setuptools) · [wheel](https://github.com/pypa/wheel) · [Hatchling](https://github.com/pypa/hatch)

## Design acknowledgments

These credits describe design influences documented in the code and earlier READMEs. They do not imply code reuse, endorsement or permission to redistribute the upstream projects.

| Project | What informed KDock |
| --- | --- |
| [MICU-OmniProbe](https://github.com/zuoliangyu/MICU-OmniProbe) | Early live-chart layout and colors. The earlier README cited this as inspiration. No license is assumed for reuse. |
| [OxideSerial](https://github.com/Z1R343L-D77/OxideSerial) | High-volume serial output and display behavior |
| [DSView](https://github.com/DreamSourceLab/DSView) and [PulseView](https://github.com/sigrokproject/pulseview) | Logic analyzer channel controls and decoder workflow |
| [Microsoft Calculator](https://github.com/microsoft/calculator) | Programmer calculator layout |
| [opencode](https://github.com/anomalyco/opencode) and [Codex](https://github.com/openai/codex) | Agent context, cost display, skills and session navigation |
| [CC Switch](https://github.com/farion1231/cc-switch) | Provider profiles and skill management |
| [FlClash](https://github.com/concord-net/FlClash) | Network-change handling and request coalescing |
| [AgentCompare](https://github.com/lijiaqi-AI-Product-Manager/dsh-agent-compare) | Read-only side-by-side comparison |

## Research and provenance

The [session design research](../13-Agent会话同步-参考项目与许可证调研.md) discusses [PPGP](https://github.com/Fatboy-coder/ppgp), [agent-bud-e](https://github.com/LAION-AI/agent-bud-e), [Cairntir](https://github.com/pnmcguire480/cairntir), [USMC](https://github.com/ellmos-ai/usmc) and [LlamaIndex](https://github.com/run-llama/llama_index).

The [fingerprint evidence](https://github.com/Kyin-code/KDock/blob/main/src-tauri/src/agent/model_fingerprints.json) cites reports, discussions and examples from the repositories below. A citation records the source of an observation and conveys no license to the cited code.

[agentscope-ai/agentscope-java](https://github.com/agentscope-ai/agentscope-java) · [anomalyco/opencode](https://github.com/anomalyco/opencode) · [AstrBotDevs/AstrBot](https://github.com/AstrBotDevs/AstrBot) · [aws-samples/bedrock-access-gateway](https://github.com/aws-samples/bedrock-access-gateway) · [bytedance/deer-flow](https://github.com/bytedance/deer-flow) · [drewstone/cli-bridge](https://github.com/drewstone/cli-bridge) · [falvarezma-code/snapgate-canary](https://github.com/falvarezma-code/snapgate-canary) · [Kilo-Org/kilocode](https://github.com/Kilo-Org/kilocode) · [lexsimoes/ai-dev-template](https://github.com/lexsimoes/ai-dev-template) · [lexsimoes/promptpro](https://github.com/lexsimoes/promptpro) · [microsoft/vscode](https://github.com/microsoft/vscode) · [MoonshotAI/MoonshotAI-Cookbook](https://github.com/MoonshotAI/MoonshotAI-Cookbook) · [olimorris/codecompanion.nvim](https://github.com/olimorris/codecompanion.nvim) · [radm9898-gif/mo](https://github.com/radm9898-gif/mo) · [standardcompletions/rfcs](https://github.com/standardcompletions/rfcs) · [SurmountSystems/grok-oss](https://github.com/SurmountSystems/grok-oss) · [vercel/ai](https://github.com/vercel/ai) · [vllm-project/recipes](https://github.com/vllm-project/recipes) · [vllm-project/vllm-ascend](https://github.com/vllm-project/vllm-ascend)
