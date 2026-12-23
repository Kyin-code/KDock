<div align="center">

<img src="assets/kdock-logo.png" width="76" alt="" />

# KDock

**面向嵌入式开发的 Windows 调试工作台**

[English](README.md) · **简体中文**

[![CI](https://github.com/Kyin-code/KDock/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Kyin-code/KDock/actions/workflows/ci.yml)
[![Windows x64](https://img.shields.io/badge/Windows-x64-1373c5)](https://github.com/Kyin-code/KDock/releases/tag/test-latest)
[![Pre-release](https://img.shields.io/badge/download-test--latest-e68b26)](https://github.com/Kyin-code/KDock/releases/tag/test-latest)
[![Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-407a62)](LICENSE)

[下载](https://github.com/Kyin-code/KDock/releases/tag/test-latest) · [更新日志](CHANGELOG.md) · [开源致谢](docs/open-source/README.md) · [反馈问题](https://github.com/Kyin-code/KDock/issues)

</div>

同一块板子，启动时间从 **184 ms** 增加到 **267 ms**。用串口录下两次启动日志，用动态联动双模式比对定位差异，搜索第一次重试，再沿固件调用图追到初始化函数——日志、硬件工具、本地 OCR、视觉标注与 Agent 协作全部集成在同一窗口中。

![秋枫湖畔主题下的传输页，展示两次串口启动日志](docs/images/readme-overview-zh.png)

*截图来自当前界面，使用示例日志、模拟的 Agent 对话和固件测试数据。*

## 快速开始

1. 从 [test-latest](https://github.com/Kyin-code/KDock/releases/tag/test-latest) 下载 **便携 ZIP**，完整解压后运行 `KDock.exe`；也可选择 **x64 setup EXE** 安装版。
2. 在「传输」选择串口和波特率后点击「连接」。没有设备也能体验：打开「高级工具 → 逻辑分析仪 → 载入示例」即可查看 UART/PWM/I²C/SPI 解码波形。
3. 按 **Ctrl+F** 在当前页查找（**F3** / **Shift+F3** 跳转），按 **Ctrl+Shift+F** 搜索设置、已缓存日志、Agent 工作区、目录与历史对话；按 **F1** 查看当前焦点分区的上下文帮助。

> 需要 Windows x64 和 WebView2 Runtime。滚动测试版尚未签名，首次运行可能触发 SmartScreen。应用内更新仅接受 KDock GitHub Release 下载源、严格校验清单 **SHA-256**，且必须由用户手动确认后才安装。

## 核心能力

### 传输、终端与双模式比对（Compare）
- **多标签并行连接与高精度定时发送**：支持串口、TCP、UDP、SSH 多标签并行与按槽自动归档；内置 Rust 原生高精度定时循环发送（`1–3,600,000 ms`，严格校验输入，SSH 自动安全回退）。
- **参考 Winc / Zed 的终端与文件浏览体验**：终端直连模式内置行内命令历史与常用嵌入式命令补全幽灵条（`Tab` / `→` 采纳，`Esc` 关闭）；文件管理页支持可点击路径面包屑、语义文件类型徽章、实时本地过滤与可折叠预览/大纲抽屉。
- **双模式 Compare**：支持切换 **CLion 风格动态滚动联动**（左右独立滚动，中间 SVG 贝塞尔连线与跨侧聚焦高亮随滚动态跟踪）与 **Beyond Compare 风格锁定同步滚动**（高对比行内细粒度差异标记，并支持开关「淡化注释与空行差异」）。

### 统一代码块、C/C++/Python/Rust 结构大纲与硬件工具箱
- **统一代码块与 IDEA 式结构大纲**：支持 C/C++/Python/Rust/JS/JSON/Shell 语法高亮、行号、语言角标与复制/换行/折叠；提供纯 JS 符号解析大纲（宏、结构体、类、枚举、Trait、Impl、函数、变量），用于文件管理与批量文本工具的源码预览与结构大纲，并在 Agent 编辑器中提供本地补全建议。
- **烧录与固件升级**：支持外部烧录器（OpenOCD、J-Link、STM32CubeProgrammer、pyOCD、WCH-Link、AURIX）、ROM 引导烧录（ESP32 / STM32 UART 与 DFU，含串口占用校验与 `python -m esptool` 自动回退）以及槽位强绑定固件升级。
- **信号、总线与设备调试**：支持可中途取消（`requestId`）的逻辑分析仪（`sigrok-cli` + DSView 解码）、SCPI 示波器、实时曲线、固件运行结构调用图（ELF/BIN）、USB/网络抓包、可视化中控编排以及安卓 ADB（无线 mDNS 配对、投屏反控与安全校验）。

### Agent、本地 OCR、视觉标注与 Agent Talk
- **AI Agent + Skills & MCP Studio**：在「设置 → 模型与供应商」配置 OpenAI 兼容或 Anthropic 接口；统一管理 `.kdock/skills` 与本地/远端 MCP（严格白名单安全展示），支持 PDF/Office 阅读、右侧多标签工作台交互式可视化与审批中心逐项把关。
- **内置本地 OCR（界面 + Agent `ocr_read`）**：在「高级工具 → 文字识别」拖拽、粘贴截图（`Ctrl+V`）或选文件调用本机 Windows OCR（`auto` / `zh` / `en`），支持编辑/复制/保存 TXT 或一键发给 Agent；同时向 Agent 暴露只读 `ocr_read` 工具。
- **原生视觉标注 toolcall**：100% 原创 Apache-2.0 内置工具（`edithere_status`、`edithere_annotate`、`edithere_export`），支持 Agent 拉起 1–16 图交互式标注画布（点选、框选、布局移动箭头与全局意见），返回紧凑结构化 `kdock-visual-feedback-1` 摘要。
- **Agent Talk 多智能体讨论室**：在本机同时运行多个讨论室，邀请人、内置模型与[外部 Agent](docs/agent-talk-direct.zh-CN.md) 协作，支持 `@` 提及、任务派发、目标模式、仓库相对路径写锁与主持人可控的项目级授权。

## 排查一次启动变慢

| 找到日志原文 | 对比两次启动 |
| --- | --- |
| ![设置、日志和 Agent 会话的分组搜索结果](docs/images/readme-search-zh.png) | ![Agent 按阶段对比两次启动耗时](docs/images/readme-agent-zh.png) |
| 从搜索结果查看来源和上下文，跳回对应日志或对话。 | 示例里多出的 83 ms 中，有 82 ms 花在传感器初始化上。 |

| 追踪函数调用 | 核对总线信号 |
| --- | --- |
| ![以 main 为入口的固件调用链](docs/images/readme-runtime-zh.png) | ![逻辑分析仪的 UART、PWM、I²C 和 SPI 示例](docs/images/readme-logic-zh.png) |
| 打开 ELF 或 BIN，查看函数的上下游关系。 | 对照实际波形检查重试时间，也可以先载入内置示例。 |

<details>
<summary>外观设置 · 八款全窗场景、终端配色和界面缩放</summary>

![设置页中的八款全窗场景与实时预览](docs/images/readme-settings-zh.png)

</details>

## 在 Windows 上构建

准备 Node.js 22.13 及以上版本（推荐 24）、npm、稳定版 Rust MSVC 工具链、Visual Studio C++ 生成工具、WebView2 和 PowerShell 7。首次按需准备固件分析器约需下载 500 MB。

```powershell
git clone https://github.com/Kyin-code/KDock.git
cd KDock
npm ci
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/bingraph/build-portable.ps1 -NoGraphviz
npm run tauri dev
```

测试与本地打包命令：

```powershell
npm run build
npm run test:vite:pages
cargo test --workspace --locked -- --test-threads=1
npm run tauri build
```

本地 `npm run tauri build` 沿用当前检出版本且不修改版本文件，安装包输出至 `target/release/bundle/nsis/`。正式发布 CI 设置 `KDOCK_RELEASE_BUILD=1` 并由 Semifold 管理版本。

## 文档与贡献

[固件包与升级协议](docs/01-固件包格式与打包算法.md) · [外部烧录器](docs/05-烧录-外部烧录器.md) · [文件传输](docs/06-设备文件传输.md) · [逻辑分析仪](docs/09-逻辑分析仪-准确性与解码自测.md) · [运行结构分析](docs/10-固件运行结构分析器.md) · [思考强度](docs/11-模型思考强度与测试.md) · [Agent 文件与报告](docs/14-Agent文件与报告.md)

提交 [Issue](https://github.com/Kyin-code/KDock/issues) 时请提供 KDock 版本、Windows 版本与脱敏后的复现步骤；提交 PR 时请附带测试并按需更新帮助与第三方声明。

## 开源致谢与许可

KDock 采用 [Apache-2.0](LICENSE) 开源许可。感谢为桌面壳、嵌入式分析与交互体验提供支持与启发的开源项目：

- **桌面与曲线** · [Tauri](https://github.com/tauri-apps/tauri) · [serialport-rs](https://github.com/serialport/serialport-rs) · [uPlot](https://github.com/leeoniya/uPlot) · [RustCrypto](https://github.com/RustCrypto)
- **文档处理** · [PDF.js](https://github.com/mozilla/pdf.js) · [pdf-lib](https://github.com/Hopding/pdf-lib) · [KaTeX](https://github.com/KaTeX/KaTeX) · [fflate](https://github.com/101arrowz/fflate)
- **固件分析** · [Python](https://github.com/python/cpython) · [pybingraph](https://github.com/manelfx/pybingraph) · [angr](https://github.com/angr/angr) · [Cytoscape.js](https://github.com/cytoscape/cytoscape.js)
- **设计与交互参考** · [Winc](https://github.com/DEEIX-AI/Winc) · [Zed](https://github.com/zed-industries/zed) · [opencode](https://github.com/anomalyco/opencode) · [CC Switch](https://github.com/farion1231/cc-switch) · [OxideSerial](https://github.com/Z1R343L-D77/OxideSerial) · [Codex](https://github.com/openai/codex) · [MICU-OmniProbe](https://github.com/zuoliangyu/MICU-OmniProbe) · [Calculator](https://github.com/microsoft/calculator)
- **模型数据** · [ModelDNA](https://github.com/RadicalNotion/modeldna-cli) · [Model Provenance Kit](https://github.com/cisco-ai-defense/model-provenance-kit) · [models.dev](https://github.com/anomalyco/models.dev)

**[完整仓库索引与使用说明](docs/open-source/README.md)** · [Rust](docs/open-source/rust.md) · [npm](docs/open-source/npm.md) · [Python](docs/open-source/python.md)

独立运行的固件分析器包含 LibVEX 与 Unicorn 引擎（见[分析器声明](tools/bingraph/THIRD_PARTY_NOTICES.md)）。桌面组件的署名与源码位置见 [NOTICE](NOTICE) 与 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。
