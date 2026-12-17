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

同一块板子，启动时间从 **184 ms** 增加到 **267 ms**。用串口录下两次启动日志，搜索第一次重试，再沿固件调用图追到初始化函数。日志、分析工具和 Agent 对话都在同一个窗口里。

![秋枫湖畔主题下的传输页，展示两次串口启动日志](docs/images/readme-overview-zh.png)

*截图来自当前界面，使用示例日志、模拟的 Agent 对话和固件测试数据。*

## 快速开始

1. 从 [test-latest](https://github.com/Kyin-code/KDock/releases/tag/test-latest) 下载 **便携 ZIP**，完整解压后运行 `KDock.exe`。需要安装版可选择 **x64 setup EXE**。
2. 在「传输」选择串口和波特率，点击「连接」。没有设备也能体验，打开「高级工具 → 逻辑分析仪 → 载入示例」即可查看波形与解码结果。
3. 选中文字后按 **Ctrl+F** 在当前页查找，用 **F3** 和 **Shift+F3** 跳转到下一处或上一处。在搜索窗口顶部切换「当前页面」和「全局搜索」可保留关键词。按 **Ctrl+Shift+F** 直接搜索设置、已缓存日志、Agent 工作区、目录和历史对话。窗口可拖到另一台显示器，重启后保留位置和大小。用 `"I2C retry"` 匹配连续短语，选择结果即可跳到来源。按 **Esc** 或再次按快捷键关闭搜索窗口。在分区标题上停留片刻可查看简短说明，也可从顶部「帮助」菜单选择本页主题。默认按 **F1** 查看当前分区、设置分类或页面的帮助。

> 需要 Windows x64 和 WebView2 Runtime。滚动测试版尚未签名，首次运行可能触发 SmartScreen。应用内更新会校验 SHA-256，安装前需要手动确认。

## 排查一次启动变慢

| 找到日志原文 | 对比两次启动 |
| --- | --- |
| ![设置、日志和 Agent 会话的分组搜索结果](docs/images/readme-search-zh.png) | ![Agent 按阶段对比两次启动耗时](docs/images/readme-agent-zh.png) |
| 从搜索结果查看来源和上下文，跳回对应日志或对话。 | 示例里多出的 83 ms 中，有 82 ms 花在传感器初始化上。 |

| 追踪函数调用 | 核对总线信号 |
| --- | --- |
| ![以 main 为入口的固件调用链](docs/images/readme-runtime-zh.png) | ![逻辑分析仪的 UART、PWM、I²C 和 SPI 示例](docs/images/readme-logic-zh.png) |
| 打开 ELF 或 BIN，查看函数的上下游关系。 | 对照实际波形检查重试时间，也可以先载入内置示例。 |

## 更多功能

- **连接与采集**。支持串口、TCP、UDP、SSH 和文件传输。配合可选工具查看 USB 与网络流量。
- **烧录与测量**。支持固件升级、烧录、RTOS 任务分析、实时曲线和工作流编排。
- **Agent 协作**。在「设置 → 模型与供应商」配置 OpenAI 兼容或 Anthropic 接口。支持阅读 PDF 和 Office 文档、发送图片、绘制器件封装图和生成带版本的报告。图片输入需要视觉模型，LaTeX 编译需要另装 Tectonic。
- **权限与数据**。可以指定工作区并逐项审批工具操作。日志片段、附件和工具返回的内容可能发送给所配置的模型供应商，处理敏感信息前请先核对。

<details>
<summary>外观设置 · 八款全窗场景、终端配色和界面缩放</summary>

![设置页中的八款全窗场景与实时预览](docs/images/readme-settings-zh.png)

</details>

## Agent Talk

从 **Agent → Agent Talk** 在本机同时开设多个讨论室，邀请人、内置模型和[外部 Agent](docs/agent-talk-direct.zh-CN.md) 加入。用 **@** 点名，指定一人统一汇报，或点 **发布任务** 跟踪多人并行工作的进度与交付。**目标协作** 让多位 Agent 一起提案、质疑和评审。[常驻客户端](docs/agent-talk.md#keep-a-local-cli-available) 会在交付后继续等待任务。

选择同一项目根目录的房间共享主持人确认保存的记忆和文件写锁，聊天记录各自独立。留空即可创建独立房间。历史记录以明文保存在本机，主持人可加载最近 500 条之前的消息。重启或恢复归档后，可向离线 Agent 发送专属恢复邀请，核对进度后重新派发中断的任务。请只向可信成员分享邀请。调用模型时，近期发言和相关备注可能发送给模型服务商。

## 在 Windows 上构建

准备 Node.js 22.13 及以上版本（推荐 24）、npm、稳定版 Rust MSVC 工具链、Visual Studio C++ 生成工具、WebView2 和 PowerShell 7。首次准备分析器约需下载 500 MB。

```powershell
git clone https://github.com/Kyin-code/KDock.git
cd KDock
npm ci
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/bingraph/build-portable.ps1 -NoGraphviz
npm run tauri dev
```

测试和本地打包命令如下。

```powershell
npm run build
npm run test:vite:pages
cargo test --workspace --locked -- --test-threads=1
npm run tauri build
```

本地打包沿用当前版本，安装包输出到 `target/release/bundle/nsis/`。正式发布由 CI 通过 Semifold 管理版本。

## 文档与贡献

[固件包与升级协议](docs/01-固件包格式与打包算法.md) · [外部烧录器](docs/05-烧录-外部烧录器.md) · [文件传输](docs/06-设备文件传输.md) · [逻辑分析仪](docs/09-逻辑分析仪-准确性与解码自测.md) · [运行结构分析](docs/10-固件运行结构分析器.md) · [思考强度](docs/11-模型思考强度与测试.md) · [Agent 文件与报告](docs/14-Agent文件与报告.md)

提交 [Issue](https://github.com/Kyin-code/KDock/issues) 时请提供 KDock 版本、Windows 版本和脱敏后的复现步骤。提交 PR 时请附相关测试，并按需更新帮助与第三方声明。

## 开源致谢与许可

KDock 自身采用 [Apache-2.0](LICENSE)。感谢为桌面应用、固件分析和 Agent 工具提供支持的开源项目。

- **桌面与曲线** · [Tauri](https://github.com/tauri-apps/tauri) · [serialport-rs](https://github.com/serialport/serialport-rs) · [uPlot](https://github.com/leeoniya/uPlot) · [RustCrypto](https://github.com/RustCrypto)
- **文档处理** · [PDF.js](https://github.com/mozilla/pdf.js) · [pdf-lib](https://github.com/Hopding/pdf-lib) · [KaTeX](https://github.com/KaTeX/KaTeX) · [fflate](https://github.com/101arrowz/fflate)
- **固件分析** · [Python](https://github.com/python/cpython) · [pybingraph](https://github.com/manelfx/pybingraph) · [angr](https://github.com/angr/angr) · [Cytoscape.js](https://github.com/cytoscape/cytoscape.js)
- **设计参考** · [opencode](https://github.com/anomalyco/opencode) · [CC Switch](https://github.com/farion1231/cc-switch) · [OxideSerial](https://github.com/Z1R343L-D77/OxideSerial) · [Codex](https://github.com/openai/codex) · [MICU-OmniProbe](https://github.com/zuoliangyu/MICU-OmniProbe) · [Calculator](https://github.com/microsoft/calculator)
- **模型数据** · [ModelDNA](https://github.com/RadicalNotion/modeldna-cli) · [Model Provenance Kit](https://github.com/cisco-ai-defense/model-provenance-kit) · [models.dev](https://github.com/anomalyco/models.dev)

**[完整仓库索引与使用说明](docs/open-source/README.md)** · [Rust](docs/open-source/rust.md) · [npm](docs/open-source/npm.md) · [Python](docs/open-source/python.md)

独立运行的固件分析器包含 LibVEX 和 Unicorn 引擎。对应源码下载与许可见[分析器声明](tools/bingraph/THIRD_PARTY_NOTICES.md)。桌面组件的署名及源码位置见 [NOTICE](NOTICE) 和[许可原文](THIRD_PARTY_LICENSES.txt)。
