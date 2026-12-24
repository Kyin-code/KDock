// 上下文帮助内容。与 UI 代码分离，方便逐页维护。
// 约定：复杂单元写“用途 / 操作 / 联动”，基础单元只保留必要说明。
export const HELP_GROUPS = [
  {
    title: "概览",
    items: [
      {
        id: "help-work",
        title: "Work with KDock",
        zh: "KDock 把连接、设备操作、分析工具和 Agent 放在同一个窗口里。\n### 导航\n- 常用入口保留在左栏：传输、监听、Agent、固件升级、烧录、文件管理、运行结构和环境配置。\n- 低频的开发（命令表、浏览器、ADB、调试）、测量和效率工具收在「高级工具」，展开状态会记住。\n### 建议流程\n- 先用「环境配置」确认驱动、调试器和工具链齐全。\n- 调试设备时先在「传输」或「监听」确认目标连接。\n- 固件升级、烧录、文件管理都依赖明确的目标和固件格式。\n### 联动\n- 「命令表」「快捷发送」「批量文本」「实时图表」共用传输连接和数据流。\n- 「运行结构」「逻辑分析仪」「示波器」的结果可以被 Agent 查询和总结。\n- 默认按 F1 查看当前分区或页面的帮助。",
        en: "KDock combines links, device operations, analysis tools and the Agent in one window.\n### Navigation\n- Primary entries stay visible: Transfer, Monitor, Agent, Firmware, Flash, Files, Runtime graph and Environment.\n- Low-frequency development (Commands, Browser, ADB, Debug), measurement and productivity tools live under Advanced tools, whose state is remembered.\n### Suggested flow\n- Check drivers, debug probes and toolchains in Environment setup first.\n- Confirm the target link in Transfer or Monitor before device operations.\n- Firmware upgrade, flashing and file management depend on the right target and file format.\n### Relationships\n- Commands, Quick send, Batch text and Charts share transfer connections and data.\n- Runtime graph, Logic analyzer and Scope results can be queried and summarized by the Agent.\n- By default, F1 opens help for the focused section or page."
      },
      {
        id: "help-shortcuts",
        title: "快捷键与通用操作",
        zh: "### 默认快捷键\n- `Ctrl+F` 打开搜索窗口，默认查找当前页面，可先选中文字。按 `F3` 或 `Shift+F3` 前后定位，`Enter` 打开结果，`Esc` 关闭。支持区分大小写、全词和正则，最多显示 10,000 处。\n- `Ctrl+Shift+F` 直接打开全局搜索，涵盖设置、日志、Agent 工作区、目录和历史会话。用窗口顶部的「当前页面 / 全局搜索」切换范围，保留关键词。可拖到另一台显示器，窗口会记住位置和大小。选择结果跳回原文，按 `Esc` 或再次按快捷键关闭。\n- `F1`：默认打开当前分区或页面的帮助。帮助窗口内按 `Alt+← / Alt+→` 切换上一页 / 下一页。\n- `Ctrl+,`：打开设置；`Ctrl+Alt+K`：打开快捷键设置。\n- `Ctrl+Alt+1…8`：跳转常用页面（1 传输 / 2 监听 / 3 Agent / 4 烧录 / 5 文件管理 / 6 运行结构 / 7 环境配置 / 8 固件升级）。\n- `Ctrl+PageUp / Ctrl+PageDown`：循环切换常用页面。\n- `Ctrl+Alt+L`：清空传输日志（仅传输页）；`Ctrl+Alt+T`：聚焦发送输入框。\n- `Ctrl+Alt+N`：新建 Agent 会话；`Ctrl+Alt+A`：聚焦 Agent 输入框。\n- `Y / N`：Agent 页有待审批卡片且焦点不在输入框时，快速允许 / 拒绝。\n- `Ctrl+R`：刷新共享浏览器当前页（仅浏览器页）。\n- `F7 / Shift+F7`：批量文本比对里跳下一处 / 上一处差异。\n- `F11`：屏幕共享全屏；`Esc` 退出全屏、取消运行结构选中或关闭当前弹层。\n### 自定义\n所有全局动作都可在「设置 → 快捷键」搜索、录制、停用或恢复默认；冲突组合会被拒绝保存。动作以当前绑定为准，页面控件上的快捷键提示也会随设置更新。\n### 输入规则\n普通字母/数字需搭配 `Ctrl`、`Alt` 或输入框外的 `Shift`；`F1`–`F12`、`Esc`、`Home/End`、`PageUp/PageDown` 等导航功能键可单独绑定，避免抢占正常打字。\n### 通用规则\n- 在分区标题文字上停留可查看简短说明，点击「查看完整说明」打开对应主题。\n- 长任务会同时写分析/安装日志；失败时优先看日志尾部和提示的临时文件路径。\n### 操作步骤\n1. 在控件上按 F1 打开所在分区。用左侧目录按任务找页面，再用页内目录跳到步骤。\n2. 输入中文、英文或协议名。按 Enter 打开首个匹配页，按 Esc 清空搜索。\n### 排障速查\n快捷键没有响应时，完成输入法选词，再到设置的快捷键页检查冲突与停用状态。",
        en: "### Default shortcuts\n- `Ctrl+F` opens Search on the current page. Select text first to use it as the query. Press `F3` or `Shift+F3` to navigate, `Enter` to open a result or `Esc` to close. Case, whole-word and regex options are available. Up to 10,000 matches are shown.\n- `Ctrl+Shift+F` searches settings, logs, Agent workspaces, folders and conversations. Switch between Current page and Everywhere without retyping your query. It remembers its size and position, even on another monitor. Select a result to jump to its source. Press `Esc` or the shortcut again to close.\n- `F1`: context help by default. Inside Help, `Alt+← / Alt+→` switches to the previous/next page.\n- `Ctrl+,`: open Settings; `Ctrl+Alt+K`: open Keyboard shortcuts.\n- `Ctrl+Alt+1…8`: jump to primary pages (1 Transfer, 2 Monitor, 3 Agent, 4 Flash, 5 Files, 6 Runtime graph, 7 Environment, 8 Firmware).\n- `Ctrl+PageUp / Ctrl+PageDown`: cycle primary pages.\n- `Ctrl+Alt+L`: clear transfer log (Transfer only); `Ctrl+Alt+T`: focus the send box.\n- `Ctrl+Alt+N`: new Agent session; `Ctrl+Alt+A`: focus the Agent composer.\n- `Y / N`: quickly approve or deny the active approval card on the Agent page when focus is outside an input.\n- `Ctrl+R`: reload the active page in Browser (Browser only).\n- `F7 / Shift+F7`: next / previous difference in Batch text comparison.\n- `F11`: Screen share fullscreen; `Esc` exits fullscreen, clears Runtime graph selection, or closes the active overlay.\n### Customization\nSearch, record, disable or reset every global action in Settings → Keyboard shortcuts. Conflicting chords are rejected. Controls display the current bindings and update with your changes.\n### Input rule\nPlain letters/numbers require `Ctrl`, `Alt`, or `Shift` outside text inputs; function and navigation keys (`F1`–`F12`, `Esc`, `Home/End`, `PageUp/PageDown`) may be bound alone so ordinary typing is never stolen.\n### General rules\n- Hover over a section title for a quick tip. Select Read full help to open the topic.\n- Long tasks write progress to a log; check its tail and any temporary-file path on failure.\n### Steps\n1. Press F1 on a control to open its section. Choose a page in the sidebar and use its contents to jump to a procedure.\n2. Search in either language or by protocol. Press Enter for the first matching page and Esc to clear the query.\n### Troubleshooting\nFinish any IME composition, then check shortcut conflicts and disabled bindings in Settings."
      },
      {
        id: "help-pages",
        title: "页面之间怎么联动",
        zh: "### 连接类\n- 「传输」是主连接；Agent、实时图表、批量文本和中控编排都可以复用它。\n- 「监听」使用独立的抓包会话，不会占用传输页的串口。\n### 设备类\n- 「固件升级」处理 .fw，走设备的串口/网口升级通道。\n- 「烧录」调用 OpenOCD、J-Link、pyOCD 等外部烧录器。\n- 「文件管理」走设备文件服务、FTP/FTPS/TFTP 或内置 TFTP。\n- 「安卓 ADB」与普通串口/网络连接相互独立。\n### 分析类\n- 「运行结构」分析 ELF/BIN 调用图，并可作为 Agent 的结构化上下文。\n- 「示波器」「逻辑分析仪」「屏幕共享」分别管理各自设备/来源。\n### 配置类\n- 「环境配置」安装的驱动和工具会被烧录、监听、逻辑分析仪、ADB 和运行结构复用。\n### OCR 图片识别\n从高级工具打开 OCR，选择图片、拖入文件或粘贴截图。支持 PNG、JPEG、BMP、GIF 和 WebP，单张最大 20 MiB。选择自动、中文或英文，点击「识别文字」。核对设备编号等易错内容后可编辑、复制、保存 TXT 或发送到 Agent。若识别失败，请检查系统是否已安装相应文字识别语言包。",
        en: "### Links\n- Transfer is the main link; Agent, Charts, Batch text and Workflow can reuse it.\n- Monitor uses independent capture sessions and does not take the Transfer serial port.\n### Devices\n- Firmware upgrade handles .fw packages over the device's serial/network upgrade channel.\n- Flash runs external tools such as OpenOCD, J-Link or pyOCD.\n- Files uses device services, FTP/FTPS/TFTP, or the built-in TFTP server.\n- Android ADB is independent from ordinary serial/network links.\n### Analysis\n- Runtime graph analyzes ELF/BIN call graphs and can feed structured context to the Agent.\n- Scope, Logic analyzer and Screen share manage their own devices or sources.\n### Configuration\n- Drivers and tools installed from Environment setup are reused by flashing, Monitor, Logic analyzer, ADB and Runtime graph.\n### OCR for images\nOpen OCR under Advanced tools. Choose a file, drop an image or paste a screenshot. PNG, JPEG, BMP, GIF and WebP images up to 20 MiB are accepted. Choose Auto, Chinese or English and select Recognize. Verify details such as device IDs before copying, saving a TXT file or sending text to Agent. Check the system OCR language pack if recognition fails."
      },
      {
        id: "help-app-update",
        title: "应用更新",
        zh: "### 检查时机\n- 启动 8 秒后检查一次；网络恢复、窗口重新可见或应用连续运行满 6 小时时会再次检查。\n- 检测到新版本时不会强制弹窗，而是在标题栏设置按钮旁显示圆形下载图标。\n- 设置 → 关于里仍可手动「检查更新」，并显示成功、已是最新或具体错误。\n- 更新检查会使用环境变量、Windows 静态代理和 PAC 自动代理；公司网络仍拦截 GitHub 时，关于页会显示失败原因。\n### 后台下载与安装\n- 点击圆形更新图标查看版本说明；点击「后台下载」后窗口会自动收起，下载继续在后台进行。\n- 下载时横线保持不动，箭头穿过横线后由裁剪区遮住；完成或失败时按钮变色，再次点击可查看状态。\n- 已下载的安装包会按版本记住，关闭详情窗或重启 KDock 后不会重复下载；文件失效时会自动回到可重试状态。\n- 更新清单提供 SHA-256 时，下载完成会先校验；通过后按钮变为「启动安装程序」，仍需用户确认，不会静默安装。\n- 安装包目前未做 Authenticode 签名，Windows 仍可能提示未知发布者或 SmartScreen。",
        en: "### Check timing\n- KDock checks 8 seconds after startup, then again when the network returns, the window becomes visible, or the app has been running for 6 hours.\n- A new version appears as a circular download button beside Settings instead of opening a forced dialog.\n- Settings → About still offers Check for updates and shows success, up-to-date, or the exact error.\n- Update checks use environment proxies, the Windows static proxy, and PAC auto-proxy. If a corporate network still blocks GitHub, About shows the failure reason.\n### Background download and install\n- Click the circular update button to view release notes. Download in background closes the dialog automatically while the transfer continues.\n- The baseline stays fixed while the arrow moves through it and is clipped below the line. The button changes color on success or failure; click it again to inspect progress.\n- Downloaded installers are remembered per version across dialog closes and KDock restarts. If the file disappears, the UI returns to a retryable state.\n- If the update manifest provides SHA-256, KDock verifies it before enabling Launch installer; the user must click again and nothing installs silently.\n- The installer is not Authenticode-signed yet, so Windows may still show Unknown publisher or SmartScreen warnings."
      },
      {
        id: "help-output-dir",
        title: "输出与日志目录",
        zh: "在「设置 → 通用 → 输出与日志」指定统一目录。留空时沿用默认位置。该目录用于保存会话日志、Agent 工具的大输出、运行结构分析器日志、逻辑分析采集以及环境组件下载文件；子目录会自动创建。",
        en: "Set a shared folder in Settings → General → Output and logs. Leave it blank to keep the default locations. The folder stores session logs, large Agent tool output, runtime analyzer logs, logic captures, and environment component downloads; subfolders are created automatically."
      },
    ],
  },
  {
    title: "端到端流程",
    items: [
      {
        id: "help-flow-device",
        title: "从设备连接到烧录 / 升级",
        zh: "### 前置\n- 先用「环境配置」确认调试器、烧录器、串口驱动和目标工具链的状态。\n- USB 设备插好后，确认系统设备没有黄色感叹号。\n### 步骤\n1. 在「传输」选择串口或网络方式，连接并确认能收到设备数据。\n2. 需要读取芯片或写入 Flash 时进入「烧录」，选择正确烧录器、接口速度、目标芯片和固件地址。\n3. 先看命令预览，确认芯片型号和文件路径没有选错，再执行。\n4. 走设备自身升级协议时进入「固件升级」，选择 `.fw` 包和目标连接，按设备要求进入 Bootloader。\n5. 烧录或升级结束后重新连接，读取版本、CRC 或启动日志做验收。\n### 失败排查\n- 能连串口但不能烧录：检查调试器占用、目标供电、复位方式和芯片型号。\n- 烧录成功但不启动：核对固件地址、启动选项、校验值和是否选错 Flash Bank。\n- 文件管理、抓包和 ADB 使用独立通道，不会自动替代调试器连接。\n### 操作步骤\n1. 先在环境配置确认所需工具，再连接目标，发送一条只读查询。\n2. 确认日志中的回包属于当前槽，再继续升级、采集或分析。\n### 排障速查\n收不到响应时先单独测试链路，并关掉其他占用同一串口的工具。",
        en: "### Prerequisites\n- Confirm programmer, debug probe, serial driver and target toolchain state in Environment setup.\n- After connecting USB, verify the device has no warning icon in Device Manager.\n### Steps\n1. Connect through Transfer and confirm real data is received.\n2. For chip access or Flash writes, open Flash and choose the correct probe, interface speed, target chip and firmware address.\n3. Review the command preview before executing to verify chip model and file paths.\n4. For the device's own upgrade protocol, open Firmware, choose the `.fw` package and target link, then enter the bootloader as required.\n5. Reconnect and verify version, checksum or boot log after writing.\n### Troubleshooting\n- Serial works but programming fails: check probe ownership, target power, reset wiring and chip selection.\n- Programming succeeds but the device does not boot: verify flash address, boot options, checksum and Flash bank.\n- Files, capture and ADB use separate channels and do not replace the debug probe link.\n### Steps\n1. Check the required tools in Environment, connect the target and send a read-only query.\n2. Verify the response belongs to this slot before upgrading, capturing or analyzing.\n### Troubleshooting\nTest the link by itself and close any other tool holding the same serial port."
      },
      {
        id: "help-flow-adb",
        title: "无线 ADB：配对到投屏 / 文件",
        zh: "### 首次连接\n1. 手机开启开发者选项和「无线调试」。\n2. 在 ADB「连接」页填手机配对弹窗里的 IP、配对端口和 6 位配对码。\n3. KDock 配对后等待 `_adb-tls-connect._tcp` 广播，自动使用真正的连接端口。\n4. 设备状态变成 `device` 后才能投屏、传文件或装 APK。\n### 后续连接\n- 端口会随无线调试重启而变化；重新扫描后点设备行「连接」，不要重复使用配对端口。\n- `unauthorized` 时回到手机确认授权；`offline` 时断开后重连。\n### 验收\n- 在「日志」执行 `getprop ro.product.model`，能返回型号说明通道可用。\n- 投屏无画面时先在「详细功能」测试 shell，再检查反向控制权限。",
        en: "### First connection\n1. Enable Developer options and Wireless debugging on the phone.\n2. On ADB → Connect, enter the IP, pairing port and 6-digit code from the phone pairing dialog.\n3. KDock waits for the `_adb-tls-connect._tcp` advertisement and uses the real connection port automatically.\n4. Mirroring, files and APK install require device state `device`.\n### Reconnecting\n- The port changes when wireless debugging restarts. Scan again and connect from the device row; never reuse the pairing port.\n- For `unauthorized`, approve the phone prompt. For `offline`, disconnect and reconnect.\n### Verification\n- Run `getprop ro.product.model` in Logs; a model value proves the channel works.\n- If mirroring is blank, test shell first under Tools, then check remote-control permissions."
      },
      {
        id: "help-flow-runtime",
        title: "ELF / BIN 分析到 Agent 协作",
        zh: "### 前置\n- 优先使用带调试符号的 ELF；BIN 必须知道准确加载基址，否则函数地址和调用关系会整体偏移。\n- 首次使用需要在「环境配置」准备运行结构分析器。\n### 步骤\n1. 在「运行结构」选择 ELF/BIN，确认架构、基址和入口点。\n2. 先看全固件或 main 运行链，再按调用深度整理、折叠库函数、搜索符号或拉取长链路。\n3. 选中节点查看上下游和函数详情；点击空白或再次选择可取消高亮。\n4. 需要 Agent 分析时，让 Agent 读取当前运行图、所选节点或链路，而不是只描述截图。\n### 验收\n- 长链路中应能看到真实业务函数，而不只是日志库和启动桩。\n- 地址、函数名和调用边能与反汇编或 map 文件交叉核对。",
        en: "### Prerequisites\n- Prefer an ELF with debug symbols. A BIN requires the exact load base or every function address and call edge will be shifted.\n- Prepare the runtime analyzer in Environment setup on first use.\n### Steps\n1. Select the ELF/BIN in Runtime graph and verify architecture, base address and entry point.\n2. Inspect the full graph or main path, tidy by call depth, collapse libraries, search symbols or isolate a long chain.\n3. Select a node to inspect callers, callees and details; click empty space or select again to clear highlighting.\n4. Ask the Agent to read the current graph, selected node or chain instead of describing a screenshot.\n### Verification\n- A real chain should include business functions, not only logging libraries and startup stubs.\n- Cross-check addresses, names and edges against disassembly or a map file."
      },
      {
        id: "help-flow-capture",
        title: "从采集到定位问题",
        zh: "### 选择通道\n- 普通串口、TCP、UDP、SSH：用「传输」，日志可以直接保存和回放。\n- 原始 USB：用「监听 → 本机 USB」，需要 USBPcap 和完整重启后的驱动状态。\n- 网络报文：用「监听 → 网络抓包」，需要 tshark / Npcap。\n### 分析\n1. 先清屏并记录一次最小可复现操作。\n2. 保留时间戳、方向和行号，确认问题发生在 TX、RX 还是设备内部。\n3. 数字行可同时送「实时图表」；文本行可送「批量文本」做比对或转换。\n4. 需要 Agent 协助时，把日志路径、复现步骤和期望结果一起给它。\n### 导出\n- 保存会话或抓包前确认当前来源，避免把不同设备的数据混在一起。",
        en: "### Pick a channel\n- Serial, TCP, UDP and SSH use Transfer and support saved/replayable logs.\n- Raw USB uses Monitor → Local USB and requires USBPcap plus a full restart after driver installation.\n- Network packets use Monitor → Network capture and require tshark/Npcap.\n### Analyze\n1. Clear first and record one minimal reproducible operation.\n2. Keep timestamps, direction and line numbers to locate whether the issue is TX, RX or inside the device.\n3. Send numeric lines to Charts and text lines to Batch text for comparison or conversion.\n4. When asking the Agent for help, include log path, reproduction steps and expected behavior.\n### Export\n- Confirm the active source before saving so data from different devices is not mixed."
      },
      {
        id: "help-flow-browser-mcp",
        title: "浏览器、MCP 与 Agent 协作",
        zh: "### 浏览器\n- 「浏览器」页和 Agent 右栏共用同一个 WebView2 页面、登录态和标签。\n- 先手动打开目标页面并确认能登录，再让 Agent 读取页面、点击、填写、等待或断言。\n### MCP\n1. 在「设置 → MCP」新增远程 HTTP 或本地 stdio 服务。\n2. 先点「测试」完成握手并列出工具，再保存并启用。\n3. 工具以 `mcp__<id>__<tool>` 暴露；新会话会冻结当时的工具清单。\n### 失败排查\n- MCP 启动失败先看命令、参数、环境变量和 stderr。\n- 远程服务要核对 URL、鉴权头和网络权限。\n- 中途新增 MCP 后，需要新会话或手动刷新工具 schema 才能稳定使用。",
        en: "### Browser\n- Browser and the Agent side panel share the same WebView2 page, login state and tabs.\n- Open and sign in to the target page manually first; then let the Agent read, click, fill, wait or assert.\n### MCP\n1. Add a remote HTTP or local stdio server in Settings → MCP.\n2. Run Test first to complete the handshake and list tools; then save and enable it.\n3. Tools appear as `mcp__<id>__<tool>`; a new session freezes the tool list at session start.\n### Troubleshooting\n- If an MCP server fails to start, inspect command, arguments, environment variables and stderr.\n- For remote servers, verify URL, authorization headers and network permission.\n- After adding MCP mid-session, start a new session or refresh the tool schema for stable use."
      },
    ],
  },
  {
    title: "传输",
    items: [
      {
        id: "help-transfer-start",
        title: "连接与参数",
        zh: "### 用途\n在右栏选择串口、TCP 客户端/服务端、UDP 或 SSH，并设置对应参数。\n### 操作\n- 串口：选择端口、波特率、数据位、停止位、校验和流控。\n- 网络：填写远端地址、端口或本机监听端口。\n- 点「连接」建立主连接；连接后按钮状态和标题栏会同步变化。\n### SSH\n- 填密码时使用 PuTTY 的 `plink`；Windows 自带 `ssh.exe` 无法从管道可靠读取密码。首次连接会记录主机指纹，后续指纹变化会拒绝连接。\n- 密码留空时使用 `ssh.exe` + 密钥；私钥、端口转发等参数可直接写进「高级 → 附加参数」，例如 `-i C:\\Users\\me\\.ssh\\id_ed25519` 或 `-L 8080:127.0.0.1:80`。\n- 连接成功后会在「最近连接」里保存主机、端口、用户名和附加参数，不默认保存密码；点记录可直接重连。\n- 密码登录如需真正一键重连，可勾选「记住密码」；密码用 Windows DPAPI 按当前用户加密，不写入 localStorage。\n- 连接后，下方输入框就是远端 shell；命令表、中控编排和 Agent 也可以复用这条主连接。\n### 联动\n- Agent 的 port_* 工具操作的就是这条主连接。\n- 中控编排可以引用「主连接」。\n- 实时图表会从收到的文本中提取数字行。\n- 批量文本可以把处理结果逐行发送到当前连接。\n### 注意\n- 主连接是多会话共享的；需要独占设备时让 Agent 使用 link_* 独立连接。",
        en: "### Purpose\nChoose serial, TCP client/server, UDP or SSH in the right panel and configure the matching fields.\n### Usage\n- Serial: port, baud, data bits, stop bits, parity and flow control.\n- Network: remote address/port or a local listening port.\n- Connect to create the main link; the title bar and controls update with its state.\n### SSH\n- Password login uses PuTTY `plink`; Windows `ssh.exe` cannot reliably read passwords from a pipe. The first connection records the host key, and later key changes are rejected.\n- Leave the password blank to use `ssh.exe` with keys. Put key and forwarding options in Advanced → Extra arguments, for example `-i C:\\Users\\me\\.ssh\\id_ed25519` or `-L 8080:127.0.0.1:80`.\n- Successful connections save host, port, user and extra arguments under Recent connections without saving the password by default; click an entry to reconnect.\n- For true one-click password reconnect, enable Remember password. Passwords are encrypted per Windows user with DPAPI and are not written to localStorage.\n- After connecting, the composer is the remote shell. Commands, Workflow and the Agent can reuse the same main link.\n### Relationships\n- Agent port_* tools operate on this main link.\n- Workflow can reference Main link.\n- Charts extract numeric lines from received text.\n- Batch text can send processed rows through the current link.\n### Note\n- The main link is shared across sessions; Agent link_* tools create independent links."
      },
      {
        id: "help-transfer-receive",
        title: "收发区与显示",
        zh: "### 用途\n中间输出区显示 RX/TX；下方输入区负责发送。\n### 操作\n- 显示模式只有文本和 HEX。HEX 每行 16 字节，并带偏移和 ASCII 侧栏。\n- 「仅 RX」「行尾」「循环」收在「更多」里；HEX 模式按十六进制解析输入内容。\n- 时间戳、序号、方向标记只影响显示。\n- 上翻输出区会暂停跟随，点「↓ 最新」恢复。\n### 接收分帧\n- 串口/TCP 可选自动、按换行或按空闲；自动模式遇到无换行数据后按空闲收口。默认 20 ms。\n- TX 不会强制截断上一条 RX。按空闲模式下，换行只保留在消息内部用于显示；流持续有数据时不会因读超时被切开。\n- UDP 固定按数据报，SSH 固定按终端换行。\n### 联动\n- 快捷发送、命令表、批量文本和 Agent 的发送都会出现在同一日志中。\n- 中控编排如果使用主连接，收发也会同步到此处。\n### 注意\n- 连续 ASCII 按键会合并成一条 TX 记录；日志保存的仍是实际发送/接收的原始字节。\n- ANSI 终端渲染只改变显示，不改变原始收发数据。\n### 操作步骤\n1. 先核对活动槽与连接标识，再用 HEX 对照收发字节。\n2. 文本模式确认编码与行尾。需要对照两个会话时切到比对视图，发送前回到目标页签。\n### 排障速查\n重复字符先检查本地回显和设备回显。粘包或断行先检查分帧条件，保留一份原始数据。",
        en: "### Purpose\nThe center output shows RX/TX and the bottom editor sends data.\n### Usage\n- Display modes are Text and HEX. HEX shows 16 bytes per row with offsets and an ASCII column.\n- RX only, line ending and loop live under More; HEX mode parses input as hexadecimal bytes.\n- Timestamp, sequence and direction only affect display.\n- Scrolling up pauses follow mode; use Jump to latest to resume.\n### RX framing\n- Serial/TCP support Auto, By newline and By idle. Auto falls back to idle after a no-newline response. The default gap is 20 ms.\n- TX never forces the previous RX to end. In idle mode, newlines stay inside the message for display, and a continuously active stream is not split by read timeouts.\n- UDP always uses datagrams; SSH always follows terminal newlines.\n### Relationships\n- Quick send, Commands, Batch text and Agent sends all appear in the same log.\n- Workflow traffic on the main link is mirrored here.\n### Note\n- Consecutive ASCII keystrokes are grouped into one TX record; saved logs still contain the actual bytes sent and received.\n- ANSI terminal rendering is presentation-only and never changes raw data.\n### Steps\n1. Check the active slot and connection, then compare sent and received bytes in HEX.\n2. Check encoding and line endings in text mode. Compare sessions side by side and return to the target tab before sending.\n### Troubleshooting\nFor duplicate characters, check local and device echo. If frames merge or split, save the raw data and check framing rules."
      },
      {
        id: "help-transfer-ascii",
        title: "ASCII 交互与命令历史",
        zh: "### 开启与输入\n- 勾选「ASCII 交互」后，直接在输出区输入；字符按原始字节发给设备。\n- Enter 按当前行尾设置发送，行尾为「无」时终端模式仍发送 CR；Backspace 发送 0x08；Ctrl+C 发送 0x03。\n- 本地回显默认关闭。设备本身会回显时不要开启，否则同一字符可能显示两次；只有设备完全不回显时才手动打开。\n### 按键映射\n- ↑ / ↓ 发送标准终端序列，交给远端 shell 的命令历史；← / → 移动远端光标。\n- Home / End、Delete、Insert、PageUp / PageDown、Tab / Shift+Tab、Esc 和 F1–F12 都按 xterm 常见序列发送。\n- Ctrl+字母按终端控制码发送（如 Ctrl+A、Ctrl+D、Ctrl+Z）；Alt+按键发送 ESC 前缀；Ctrl+Shift+C 复制选区。默认的 Ctrl+F 和 Ctrl+Shift+F 用于本地查找，在快捷键设置中停用或改绑后可发给终端。\n- 远端启用应用光标模式或括号粘贴模式时会自动切换为对应序列。\n### 本地历史\n- Ctrl+↑ / Ctrl+↓ 浏览 KDock 本地命令历史；当前未提交内容会作为草稿保留。\n- Enter 后，本地已知的命令会写入历史，上限 100 条并去掉相邻重复项。\n- 远端 ↑ 调出的命令不会被误记为本地命令；仍可用「重发上一条」发送最近一条本地记录。\n### 终端语义\n- 终端按 VT100/VT220 常见控制序列处理 CR、LF、退格、光标移动和 CSI J/K 擦除。\n- `ESC[J` 是从光标清到屏尾，不是重置整个会话；已完成的历史仍保留在 scrollback 中。\n- 渲染会过滤设备提示符里的 OSC、私有 CSI 等不可见控制序列。\n### 面板\n- 「更多」可用点击面板外或 Esc 关闭。",
        en: "### Enable and type\n- Turn on ASCII mode and type directly in the output area; characters are sent as raw bytes.\n- Enter follows the current line-ending setting, except that no line ending still sends CR in terminal mode. Backspace sends 0x08; Ctrl+C sends 0x03.\n- Local echo is off by default. Leave it off when the device echoes, otherwise characters can appear twice; enable it only when the device never echoes.\n### Key mapping\n- Up / Down send standard terminal sequences for the remote shell history; Left / Right move the remote cursor.\n- Home / End, Delete, Insert, PageUp / PageDown, Tab / Shift+Tab, Escape and F1–F12 use common xterm sequences.\n- Ctrl+letter sends the terminal control byte (for example Ctrl+A, Ctrl+D and Ctrl+Z); Alt+key sends an ESC prefix; Ctrl+Shift+C copies the selection. Ctrl+F and Ctrl+Shift+F search locally by default. Rebind or disable them in Settings to send them to the terminal.\n- Application cursor mode and bracketed paste mode are detected from the remote terminal.\n### Local history\n- Ctrl+Up / Ctrl+Down browse KDock's local command history; unfinished input is kept as a draft.\n- Enter stores locally known commands, up to 100 entries, with adjacent duplicates removed.\n- A command recalled with remote Up is not guessed into local history; Resend last still sends the latest local record.\n### Terminal behavior\n- The terminal handles common VT100/VT220 sequences for CR, LF, backspace, cursor movement, and CSI J/K erase.\n- ESC[J erases from the cursor to the end of the screen; it does not reset the session, and completed scrollback remains.\n- OSC and private CSI sequences in prompts are hidden from rendering.\n### Panel\n- Close More by clicking outside it or pressing Escape."
      },
      {
        id: "help-transfer-stats",
        title: "统计",
        zh: "统计当前主连接累计收发的字符数、字节数和日志行数，用于判断设备是否真的有响应。切换连接或清屏后以当前会话状态为准。",
        en: "Shows accumulated characters, bytes and log lines for the current main link, useful for confirming whether the device actually responded. Counts reflect the active session after reconnecting or clearing."
      },
      {
        id: "help-transfer-quick",
        title: "快捷发送",
        zh: "### 用途\n保存常用命令，点一行即可发送。\n### 操作\n- 「编辑」里可新增、修改、删除和批量整理。\n- 类型可选文本或 HEX；▶ 直接发送。\n### 联动\n- 使用当前主连接和当前行尾设置。\n- 命令表的「▶」也走同一条发送路径。\n- Agent 可以读取/修改中控编排，但不会自动改这里的快捷命令。",
        en: "### Purpose\nSave frequently used commands and click a row to send it.\n### Usage\n- Edit adds, changes, removes and bulk-organizes rows.\n- Type can be text or HEX; ▶ sends immediately.\n### Relationships\n- Uses the current main link and line-ending setting.\n- Command table ▶ uses the same send path.\n- Agent can edit workflows, but does not silently change these saved commands."
      },
      {
        id: "help-transfer-session",
        title: "会话日志与回放",
        zh: "### 用途\n保存、加载和导出当前传输记录，或按时间轴回放。\n### 操作\n- 保存为 JSONL，加载后可恢复记录；导出 CSV 便于表格分析。\n- 回放可选择速度，暂停不会影响真实连接。\n### 联动\n- 会话日志是当前主连接的历史；Agent 的 port_read 只读取最近记录。\n- 大日志建议先导出，再用外部工具筛选。\n### 并排比较\n在传输页比较两个连接的快照。「锁定滚动」对齐左右行并突出行内差异。「动态连线」允许独立滚动，悬停或点击一行可查看对应行。F7 跳到下一处差异，Shift+F7 返回上一处。打开「淡化注释与空行差异」后，跳转会略过只有注释或空行变化的差异块，统计仍保留全部差异。",
        en: "### Purpose\nSave, load, export and replay transfer history.\n### Usage\n- Save to JSONL and load it later; export CSV for spreadsheet analysis.\n- Replay speed is adjustable and does not affect the real link.\n### Relationships\n- Session history belongs to the main link; Agent port_read reads only the recent tail.\n- Export large logs and filter them externally.\n### Compare snapshots\nCompare two connection snapshots in Transfer. Locked scroll aligns rows and highlights inline changes. Linked changes lets you scroll either side independently. Hover or select a row to highlight its partner. F7 and Shift+F7 navigate forward and back. Dim comments and blank lines skips hunks containing only those edits during navigation and preserves the original counts."
      },
      {
        id: "help-cmds",
        title: "命令表",
        zh: "搜索 Linux 常用命令，点名称填入发送框或点 ▶ 直接执行。命令表是通用速查，不保证目标设备一定安装了对应程序；执行结果会出现在传输日志中。带参数的命令会先填入发送框。\n### 自定义命令\n在「编辑指令表」中添加、重命名或删除指令组和命令。更改会保存到 `agent/commands.json`。选择「恢复默认」可还原内置的 Linux 指令集。\n### 操作步骤\n1. 点击指令名称填入发送框。带占位参数时，先把参数替换为实际值。\n2. 确认连接目标和行尾。重启、关机类命令会中断设备连接。\n### 排障速查\n保存失败先保留编辑内容。快捷 HEX 请按完整字节输入，例如 `AA 0F`。",
        en: "Search common Linux commands, insert one or send it with ▶. The table is a generic reference, not a guarantee that the target has the command installed; execution output appears in the Transfer log. Commands with parameters are inserted for editing first.\n### Customize commands\nUse the command editor to add, rename or remove commands and groups. Changes are saved to `agent/commands.json`. Restore defaults to return to the built-in Linux commands.\n### Steps\n1. Select a command to fill the send box. Replace placeholders with real values.\n2. Verify target and line ending. Restart and shutdown commands interrupt the connection.\n### Troubleshooting\nKeep a copy of edits after save errors. Enter complete bytes for quick HEX, for example `AA 0F`."
      },
      {
        id: "help-transfer-timed",
        title: "高频定时与循环发送",
        zh: "### 操作步骤\n1. 先单发一条并验证回包，再设置循环次数和毫秒间隔。高频定时发送绑定当前槽及本次连接。\n2. 先用有限次数验证设备吞吐。运行时观察发送计数，结束后按停止。SSH 不使用高精度发送通道。\n### 排障速查\n切槽、断开或重连后重新核对目标再启动。持续发送会占用链路，时间间隔受系统调度和设备处理速度影响。",
        en: "### Steps\n1. Send once and check the reply before setting repetitions and milliseconds. High-frequency timing is tied to this slot and connection.\n2. Use a finite count to check throughput. Watch the transmit counter and stop when finished. SSH does not use the high-resolution path.\n### Troubleshooting\nCheck the target again after switching slots or reconnecting. Continuous sending occupies the link. Scheduling and device throughput affect actual intervals."
      }
    ],
  },
  {
    title: "Agent",
    items: [
      {
        id: "help-agent-chat",
        title: "对话",
        zh: "### 用途\n用自然语言描述目标，Agent 会读取工作区、调用工具、执行验证并汇报。\n### 上手与输入\n- 空会话会展示 4 个嵌入式高频快捷入口；未配置模型或 API Key 时会直接给出「配置模型」入口。\n- 输入后 `Enter` 发送，`Shift+Enter` 换行；切换会话会自动保存并恢复未发送草稿。\n- 可通过「📎 文件」、直接粘贴文件/截图，或拖拽文件（单次最多 4 个）到输入框，将其复制进当前会话工作区供 `workspace_read` 读取。\n- 以 `/` 开头显示浮动命令补全（`↑/↓` 选择，`Enter/Tab` 确认，`Esc` 关闭），内置：`/goal`、`/compact`、`/new`、`/model`、`/perm`、`/stop`、`/rename`、`/skills`、`/timer`、`/at`、`/help`，也支持 `agent/slash/*.md` 自定义模板。\n- 点标题栏 `⋮` 菜单也可快速打开「设定长期目标」「压缩上下文」「重命名对话」「删除这个对话」。\n### 运行、滚动与快捷操作\n- 运行中的补充消息显示在输入区上方单行待发送预览；点「全部立即发送」会中止当前轮并立刻发送。\n- 向上翻看历史时自动暂停粘底跟随，右下角浮现「↓ 回到最新」；右侧竖向刻度条悬停可预览并跳转到任意用户回合。\n- 悬停消息可一键操作：用户消息支持「复制 / 编辑并重发」，助手消息支持「复制原文 / 重新生成」，代码块带语言角标与一键复制。\n- 出错卡片会根据原因提供「重试」「打开模型设置」或「压缩上下文」恢复按钮；含失败工具的活动块默认展开。\n- 输入区下方可切换权限（只读 / 需批准 / 自动）、执行边界（工作区 / 工作区+网络 / 完全访问）与模型思考强度。\n### 身份与布局\n- 轮数按用户消息统计；首轮从明确自称确定用户称呼，人格/指导文件决定 Agent 称呼。\n- 回合完成后只保留最终答复，中间思考与工具调用折叠在紧凑的「本轮过程」块内。\n- 右栏默认显示 Agent 信息。执行命令、浏览网页、修改文件或收到 `ui_show_text` 时，可自动切换到对应工具。点击图钉可固定当前视图。\n- 终端按会话沙箱策略逐条运行命令，每次从工作区启动。通过上下键可回看命令。\n- 编辑器支持打开 UTF-8 文件、另存为和写入工作区。草稿仅在本次运行中按会话保留，请及时保存。Git 比对可查看未暂存和已暂存的改动。\n- 预览支持同时打开多个 Markdown、图片、CSV、PDF、Office 和源文件。信号页能暂停显示串口日志，或从最近的示波器采集中放大某个峰值附近的数据。\n- 完全访问下可开交互终端。个人终端和 Agent 终端不能互读，每个会话同时保留一个。Agent 可在自己的终端启动任务并回读结果。\n- 在终端设置唤醒计时器，或让 Agent 调用 `agent_wait` 等待 1 秒至 24 小时。在原会话空闲时继续，可在右栏取消。退出 KDock 不保留终端进程，到期任务在下次启动时处理。",
        en: "### Purpose\nDescribe a goal in plain language; the Agent reads the workspace, calls tools, verifies results and reports back.\n### Onboarding & input\n- Empty sessions show 4 embedded quick-start prompt chips, plus a direct Configure model button when no provider or API key is set.\n- `Enter` sends, `Shift+Enter` inserts a newline, and unsent drafts are automatically saved and restored per session.\n- Attach files via `📎 Files`, pasting files/screenshots, or dragging up to 4 files into the composer to copy them into the session workspace for `workspace_read`.\n- Typing `/` opens command completion (`↑/↓`, `Enter/Tab`, `Esc`) covering `/goal`, `/compact`, `/new`, `/model`, `/perm`, `/stop`, `/rename`, `/skills`, `/timer`, `/at`, `/help`, plus custom `agent/slash/*.md` templates.\n- The header `⋮` menu also provides Set session goal, Compact context, Rename, and Delete.\n### Streaming, navigation & actions\n- Supplemental prompts during a run queue in a compact preview bar above the composer; Send all now stops the current turn and dispatches them.\n- Scrolling up pauses sticky auto-scroll and shows a floating Jump to latest button; the right-edge rail previews and jumps to any user turn.\n- Hover actions: Copy / Edit & resend on user messages, Copy markdown / Regenerate on assistant replies, plus language tags and one-click Copy on fenced code blocks.\n- Error cards surface contextual Retry, Open model settings, or Compact context buttons; activity blocks with tool failures auto-expand.\n- Below the composer, switch permissions (Read-only / Ask / Auto), execution boundary (Workspace / Workspace + network / Full access), and per-session reasoning effort.\n### Identity & layout\n- Turn count tracks user messages; completed turns fold intermediate reasoning and tools behind a compact turn-process header.\n- The inspector starts on Agent info and follows commands, browsing, workspace changes and `ui_show_text`. Pin a view to keep it open.\n- Each terminal command runs in the workspace using the session sandbox policy. Use the arrow keys for history.\n- Open UTF-8 files, save a copy or write to the workspace. Drafts stay in memory per session until the app closes. Git diff shows staged and unstaged changes.\n- Preview multiple Markdown, image, CSV, PDF, Office and source files in tabs. Signals shows serial traffic and lets you zoom around extrema in the latest scope capture.\n- Full access enables one persistent shell per session. Agent tools cannot read or control your private shell. They can start their own shell and check its output.\n- Set a wake timer in Terminal or ask Agent to use `agent_wait` for 1 second to 24 hours. The task resumes when the original session is idle. Cancel in the inspector. Exiting KDock ends the shell. Overdue timers run at next launch."
      },
      {
        id: "help-agent-talk",
        title: "讨论室",
        zh: "### 多个讨论室\n点「新建讨论室」，输入主题和主持人名字，每个房间最多 32 人。点「讨论室」切换，其他已打开的房间会在后台继续工作。点「邀请 Agent」为每个外部会话取名，再分别复制整段直连邀请。「复制访客链接」供本机访客自行取名加入。点铅笔改名。\n### 项目记忆与分工\n创建时选择同一个项目根目录，各房间共享记忆和写锁，聊天与任务各自独立。按解析后的实际路径关联，留空则房间独立。不同工作树协作时，建房统一选同一根目录。\n主持人在「项目共享记忆」或「房间记忆」中记录决策，点「确认保存」后同项目或本房间的所有 Agent 均可读取。聊天不会自动写入记忆。若其他房间已更新，请核对后合并草稿再保存。「成员分工与工作树」备注仅与选中的 Agent 共享，不会创建工作树或派发任务。\n### 点名与分工\n输入 @ 或点成员旁的 @ 选择一人或多人，用 ↑ ↓ 选择，Enter 或 Tab 插入。@所有人 面向全组。点名内置 Agent 时会提示确认模型调用。点「发布任务」会预选被点名且可接单的成员。\n### 统一汇报与待命\n可指定一位直连或 MCP 成员汇报，切换查看汇报或全部讨论。未点名的问题由汇报人答复，仍可 @ 其他人。外部 Agent 默认按需收消息。汇报人、只读 CR、开放讨论成员可看完整讨论。待命时不查文件。CR 只在授权范围内读文件，不能申请写锁。\n### 发布任务\n在聊天框输入任务，点「发布任务」勾选多个 Agent，分别跟踪进度和交付。一个成员可以连续接单，其他人也能同时工作。任务列表可取消或再派发。\n### 外部 Agent 的工作树隔离\nGit 并行开发时，每位写入者使用独立的 Git worktree 和分支，不共用目录，不写主工作区。开工前核对工作树根目录、分支和基线提交。无法隔离时报告 blocked，等待本机授权。CR 只读，非 Git 项目一次只安排一人写入。交付分支、测试结果和冲突。新建、切换、清理、提交、合并集成或推送都须明确授权。\n### 避免同时改文件\n选一位没有待办的外部 Agent，可填最多 32 个独占文件，每行一个。同项目各房间和工作树统一按仓库相对路径申请写锁。任务结束或成员离开后释放。临时写锁每 60 秒续一次，180 秒到期。申请或续期失败请停写，重新获得后先重读。写锁无法阻止其他编辑器写入。\n### 邀请当前会话直连\n先填入场名字或选一个分工，名字为本次邀请保留 15 分钟。点击「复制 Agent 直连邀请」发给正在使用的本机 Agent。它可以直接用 HTTP 加入，接收普通消息和任务，不需要启动 CLI 或注册 MCP。请给每个成员单独复制邀请，15 分钟内加入。看到「直连 · 等待消息」表示对方正在等待。客户端结束会话后，可在原会话中要求继续等待。\n### 连接已有 Agent（MCP）\n给每个 Agent 单独复制 MCP 地址，在外部客户端添加 Streamable HTTP 服务，15 分钟内发送「复制待命提示词」的内容。成员显示「MCP · 等待消息」时可以派单。地址是私密凭据，移除成员即可撤销。客户端结束会话后需重新发起待命。\n### 常驻外部 Agent\n如需额外启动独立 CLI 客户端，可以下载常驻脚本，使用 Node.js 18+ 在脚本目录运行 node talk-worker.mjs 评审员 codex，按提示粘贴邀请链接。每个 Agent 启动一次，保持终端打开，Ctrl+C 退出。可把 codex 换成 claude。脚本只接任务和目标轮次。仅加入可信房间，每次调用可能产生费用。\n### 让模型参与\n为每个内置 Agent 选择模型、名字和可选的角色说明。点「发言」邀请一位，或点「讨论一轮」让所有内置 Agent 依次回复。每次调用会将主题、近期发言、已保存的记忆和该成员的分工发送给所选模型，可能产生费用。\n### 目标协作\n添加至少两位内置或主动加入协作的外部 Agent。点「目标协作」，填写目标、验收条件和发言上限。Agent 可互相点名评审，直到全员认可同一方案或达到上限。切换页面后协作继续，随时可以停止。普通发言会清空当前提案和确认。共识仅代表团队意见，不会执行任务。\n### 归档与历史\n实时窗口保留最近 500 条消息，主持人可点「加载更早的消息」分页查看历史。归档会断开成员、停止协作、取消待办并释放写锁，点「已归档」里的房间可恢复。重启后未完成的任务和目标标为中断。旧链接失效，浏览器访客重新加入，外部 Agent 保留离线身份。核对进度后再派发，任务不会自动重跑。\n### 恢复或移除成员\n断线后原凭据有效时可继续等待。超过 90 秒未联系会显示离线。主持人点成员旁的「恢复直连」发整段邀请，或点「恢复 MCP」让对方替换地址并重新待命。新邀请会撤销原凭据，只发给本人，15 分钟内加入。最新版常驻脚本只粘贴恢复直连邀请末尾的网址。汇报人需用直连或 MCP。\n恢复沿用原身份、分工和角色，先核对近期任务和记忆。主动离开或被请离会移除身份，同名加入无法找回。主持人输入「@前端 请离开聊天室」或点成员旁的退出按钮，确认后撤销权限。\n### 隐私与删除\n仅向可信成员分享链接。浏览器访客可读最近 500 条消息，持普通邀请链接者也可作为 Agent 加入并读取记忆。重置邀请不会断开已加入的成员。消息范围不改变本地文件权限。\n历史、项目路径和备注以明文保存在本机应用数据目录的 agent-talk/rooms.sqlite3 中，请勿存放密钥。仅可永久删除已归档房间。删除会清除该房间及历史，删除同项目最后一个房间还会清除共享记忆，无法撤销。\n### 操作步骤\n1. 主持人创建讨论室后，为每个会话单独发邀请。授权前写清允许读取的目录、可改文件和汇报对象。\n2. 点名分派任务，写入前核对分支、基线与路径锁。小群只在原群回复。任务中断后由主持人重新派发。\n### 排障速查\n聊天消息和角色不能授予本机权限。被主持人请离后停止轮询，等待新邀请。请勿公开房间凭据。",
        en: "### Multiple rooms\nChoose New room and enter a topic and host name. Each room holds up to 32 members. Use Rooms to switch discussions. Other open rooms keep working in the background. Use Invite agent to choose a name and copy a separate direct invite for each chat. Use Copy guest link for local guests who choose their own names. Use the pencil to rename members.\n### Project memory and roles\nSelect the same project root to share notes and write locks across rooms. Each room keeps its own chat and tasks. KDock matches the resolved directory path. Select one common root across worktrees or leave the field blank for an independent room.\nRecord decisions under Project memory or Room memory. Choose Confirm and save to share them with all agents in this project or independent room. Chat never updates memory automatically. Check newer edits from other rooms and merge before saving. Roles and worktrees shares each note only with the chosen agent. Saving creates no worktree or task.\n### Mentions\nType @ or click @ beside a member. Use the arrow keys and Enter or Tab to insert a name. Mention several people or use @all. Confirm before asking built-in models to reply. Assign task preselects eligible members you mentioned.\n### Reporting and standby\nChoose a direct or MCP agent to answer undirected host questions. Switch between reports and all messages. Mention anyone to ask them directly. External agents receive relevant messages by default. Reporters, read-only CR and open discussion members see the full chat. Leave files alone while idle. CR may read only authorized review files and cannot lock files for writing.\n### Assign tasks\nEnter a task in chat and choose Assign task. Select agents to work in parallel. Each agent has its own queue. Track results, cancel or reassign in the task list.\n### Separate worktrees for external agents\nGive each parallel Git writer a separate worktree and branch. Keep the main checkout and other writers’ directories untouched. Verify the root, branch and base commit first. If isolation fails, report blocked and wait for local authorization. CR stays read-only. Use one writer outside Git. Hand off the branch, test results and conflicts. Creating, switching, cleaning up, committing, merging, integrating or pushing requires explicit approval.\n### Shared files\nFor one external agent with no pending work, reserve up to 32 files, one per line. Use the same repository-relative lock paths across all rooms and worktrees of this project. Reservations end when the task ends or the member leaves. Renew dynamic locks every 60 seconds. They expire after 180 seconds. Stop writing on failure and reread after reacquiring. Locks cannot block other editors.\n### Direct invite\nEnter a display name or pick a role. The invite reserves this name for 15 minutes. Copy a direct invite for the agent you are already using. Local HTTP access is sufficient. No CLI or MCP setup is needed. Each member needs a separate private invite. Join within 15 minutes. Waiting indicates an active wait. Resume in the original session if it stops.\n### Existing agents via MCP\nCopy a separate MCP URL per agent. Configure a Streamable HTTP server in the external client and send the waiting prompt within 15 minutes. Look for MCP · Waiting. Keep URLs private. Remove the member to revoke access. Resume waiting when the client ends its session.\n### Resident agents\nFor one-shot CLIs, download the worker and run node talk-worker.mjs Reviewer codex with Node.js 18+ in its folder. Paste the invitation and keep the terminal open. Run once per agent. Ctrl+C quits. Replace codex with claude if needed. Workers handle assigned tasks and goal turns only. Use trusted rooms. Each call may incur charges.\n### Model agents\nChoose a name, model and optional perspective for each agent. Ask one to speak or run one round in sequence. Each call sends the topic, recent discussion, saved memory and that agent’s responsibilities to the provider and may incur charges.\n### Goal mode\nAdd at least two built-in or opted-in external agents. Enter the goal, acceptance criteria and turn limit. Agents review each other’s work until consensus or the limit. The run continues in the background. Stop anytime. A regular message clears the proposal and approvals. Consensus records agreement only. No tasks are executed.\n### Archive and history\nThe live window shows the last 500 messages. Hosts can Load earlier messages in pages. Archive disconnects participants, stops discussions, cancels pending work and releases locks. Select a room under Archived to restore it. On restart, unfinished tasks and goals are marked interrupted. Old links expire. Browser guests must rejoin. External agents return offline. Review progress before reassigning work. Nothing runs again automatically.\n### Reconnect or remove an agent\nAfter a short outage, resume waiting if credentials still work. An agent goes offline after 90 seconds without contact. Choose Reconnect beside the member and send the full invitation, or choose Reset MCP to replace the client URL and resume waiting. Issuing a new link revokes old credentials. Share privately and join within 15 minutes. For the latest CLI worker paste only the URL at the end of the reconnect invite. Reporters require direct HTTP or MCP.\nReconnecting preserves identity, responsibilities and roles. Check recent tasks and notes. Explicit departure or confirmed removal deletes the identity. Reusing a name cannot reclaim it. Type “@Frontend please leave the room” or use the member’s exit button and confirm to revoke access.\n### Privacy and deletion\nShare links only with trusted participants. Guests can read the last 500 messages. A general invitation also lets an agent join and read saved memory. Resetting invitations keeps existing members connected. Delivery settings do not change local file permissions.\nKDock stores history, project paths and notes unencrypted in agent-talk/rooms.sqlite3 under local app data. Omit secrets. Only archived rooms can be deleted permanently. Deleting a room removes its history. Deleting the last room in a project also removes its shared memory. This cannot be undone.\n### Steps\n1. The host creates a room and issues separate invitations. Define readable directories, writable files and the reporter before granting access.\n2. Assign work by name. Check the branch, baseline and file locks before editing. Keep subgroup replies in that subgroup. The host reassigns interrupted tasks.\n### Troubleshooting\nChat and roles cannot grant local permissions. Stop polling after removal and wait for a new invitation. Keep room credentials private."
      },
      {
        id: "help-agent-workspace",
        title: "工作区与会话",
        zh: "### 用途\n工作区是 Agent 读写文件和保存技能/指导的根目录；会话保存对话与工具历史。\n### 操作\n- 点 Agent 行右侧的文件夹+新建工作区。使用全局搜索查找会话标题、任务摘要和消息正文。\n- 右键会话可打开菜单执行「重命名对话 / 复制 / 删除对话」；右键工作区（或 `Shift+F10`）可打开目录、复制路径、新建对话或删除工作区（删除后会话移回默认工作区）。\n- 根会话标记 `MAIN`，子 Agent 显示在父会话下方，带角色徽标（默认 `SUBAGENT`）、运行/等待审批圆点和任务摘要。\n- 有子任务运行时，标题栏出现「⏹ 子任务」，可一次停止当前父会话的全部子任务。\n### 联动\n- 工作区模式：`workspace_*` 读取可用本机绝对路径，写改与命令执行固定在当前工作区。\n- 完全访问模式：write/edit/mkdir 可写工作区外绝对路径，`run/test` 的 `cwd` 也可指向工作区外。\n- 多个 Agent 的写文件和命令执行会串行化；调查和只读操作仍可并行。\n- 工作区里的 `AGENTS.md` 会作为项目级指导注入。\n### 编辑器与图片标注\n在编辑器打开「代码与大纲」，选择语言后搜索本地符号，点击名称查看定义，点击行号返回编辑。输入至少两个字符后可选择补全建议。大纲按文本规则识别，复杂宏或跨行声明可能需要手动查找。Agent 请求图片标注时，可切换图片，点击标点或拖出矩形、移动箭头。填写标注说明或全局意见，点完成后返回原图坐标，取消会丢弃本轮标注。",
        en: "### Purpose\nA workspace is the Agent's root directory for files, skills and project guidance; sessions persist conversation and tool history.\n### Usage\n- Click the folder+ button beside Agent to add a workspace. Use global search to find session titles, task summaries and messages.\n- Right-click a session for Rename / Copy / Delete; right-click a workspace (or `Shift+F10`) to open it, copy its path, start a new session, or delete the workspace (moving sessions back to the default workspace).\n- Root sessions carry a `MAIN` badge; subagents nest below their parent with their role badge (default `SUBAGENT`), run/approval status dot, and task summary.\n- While child tasks run, the header shows a Subtasks stop button to cancel all children of the current parent.\n### Relationships\n- Workspace mode: `workspace_*` reads accept absolute paths, while writes and commands stay inside the active workspace.\n- Full access: write/edit/mkdir and command `cwd` may target paths outside the workspace.\n- Writes and command runs serialize across Agents while reads remain parallel; workspace `AGENTS.md` is injected as project guidance.\n### Code outline and image feedback\nChoose Code & outline in the editor. Select a language, filter symbols, select a definition and click its line number to edit. Select a completion after typing at least two characters. The local outline uses text patterns and may miss complex macros or multiline declarations. For image feedback, switch images and click a point or drag a box or movement arrow. Add individual or overall comments. Done returns original pixel coordinates. Cancel discards this round."
      },
      {
        id: "help-agent-sandbox",
        title: "命令沙箱",
        zh: "### 三种边界\n- 工作区：Windows AppContainer 启动本机命令，默认没有 InternetClient 网络能力；只对工作区和 KDock 工具目录授予 ACL。\n- 工作区+网络：同样隔离文件，但显式授予网络能力。\n- 完全访问：明确使用当前用户和整台机器的权限；文件写改、建目录及命令 cwd 都可使用工作区外绝对路径。\n### 进程限制\n每个命令使用独立 Job Object，限制 64 个进程和单进程 4 GiB 内存；超时、停止或父进程退出会杀掉整棵进程树。\n### 注意\n完全访问不会提供文件/网络隔离；需要隔离时不要切过去。",
        en: "### Three boundaries\n- Workspace: starts host commands in a Windows AppContainer without InternetClient capability by default; ACLs are granted only to the workspace and KDock tool directories.\n- Workspace + network: the same file isolation with an explicit network capability.\n- Full access: uses the current user's full-machine permissions; file write/edit/mkdir and command cwd may use absolute paths outside the workspace.\n### Process limits\nEach command gets its own Job Object with 64-process and 4 GiB per-process limits; timeout, stop or parent exit kills the whole process tree.\n### Note\nFull access provides no file or network isolation."
      },
      {
        id: "help-agent-tool-discovery",
        title: "工具发现与加载",
        zh: "工具 schema 仍按会话冻结以复用缓存，但不再必须新开会话才能使用新工具。\n### 操作\n- `tool_search` 搜索内置或 MCP 工具；`refresh=true` 会重新探测 MCP。\n- `tool_load` 把选中的工具追加到当前会话，并递增 tool epoch；下一轮模型请求即可使用。\n- `tool_refresh` 重新探测 MCP 并装载新增工具。\n- `tool_batch` 可并行执行多个只读工具；写工具会被拒绝。\n- 在「设置 → 工具」中被禁用的工具不会出现在搜索结果中，也无法加载或调用。",
        en: "Tool schemas remain frozen per session for cache reuse, but new tools no longer require a new session.\n### Usage\n- `tool_search` finds built-in or MCP tools; `refresh=true` probes MCP again.\n- `tool_load` appends selected tools to the session and increments the tool epoch; they are available on the next model request.\n- `tool_refresh` probes MCP and loads newly discovered tools.\n- `tool_batch` runs several read-only tools in parallel; write tools are rejected.\n- Tools disabled in Settings → Tools are excluded from search, loading, and execution."
      },
      {
        id: "help-agent-schedule",
        title: "长期任务与 Windows 调度",
        zh: "### 斜杠命令\n- `/timer 10m <任务>`：延时执行一次；`/timer 10m repeat 30m <任务>`：重复执行。\n- `/at 09:30 <任务>` 或 `/at 09:30 daily <任务>`：按每日定点执行。\n- `/timer list` 查看全部定时任务，`/timer cancel <id>` 取消指定任务。\n### 应用内与外部调度\n- KDock 打开时，进程内 ticker 每秒检查一次。\n- 创建定时任务时还会注册当前用户的 Windows Task Scheduler 项；KDock 关闭时也能唤醒执行。\n- once / daily 使用一次性或每日外部任务；重复任务按分钟注册，小于 1 分钟的间隔仅在 KDock 打开时执行。\n### 限制\n外部任务使用当前用户登录态和 DPAPI 凭据；系统关机、用户未登录或任务被系统策略禁用时仍无法执行。",
        en: "### Slash commands\n- `/timer 10m <task>`: run once after a delay; `/timer 10m repeat 30m <task>`: repeat at an interval.\n- `/at 09:30 <task>` or `/at 09:30 daily <task>`: schedule at a wall-clock time.\n- `/timer list` lists scheduled tasks; `/timer cancel <id>` cancels one.\n### In-app and external scheduling\n- While KDock is open, an in-process ticker checks every second.\n- Adding a schedule also registers a current-user Windows Task Scheduler entry so KDock can wake while closed.\n- Once/daily schedules use one-time or daily tasks; recurring tasks use minute intervals, so sub-minute intervals run only while KDock is open.\n### Limits\nExternal tasks use the current user's login and DPAPI credentials; shutdown, signed-out state or policy restrictions can still prevent execution."
      },
      {
        id: "help-agent-info",
        title: "运行概览",
        zh: "显示当前上下文占用（≥70% 时可直接点击「压缩上下文」）、工作区与 Git 状态、累计 Token、思考强度、缓存命中、模型指纹、出字速度、累计估算花费及余额（支持余额接口的供应商）。下方折叠栏提供「上下文成分」「技能」「MCP 服务」。",
        en: "Shows context usage (with a direct Compact context button at ≥70%), workspace and Git status, total tokens, reasoning effort, cache hit rate, model fingerprint, generation speed, estimated cost, and balance (for supported providers). Collapsible sections below show Context breakdown, Skills, and MCP servers."
      },
      {
        id: "help-agent-context",
        title: "上下文成分",
        zh: "### 用途\n拆解系统提示、工具定义、摘要、用户消息、助手回复、内置工具结果和 MCP 工具结果各占多少 token。\n### 怎么判断\n- 输入预算是模型上下文减去最大输出；自动摘要和单次请求裁剪都在输入预算的 80% 触发，压缩后回落至约 60% 水位。\n- 工具定义很大时，在「设置 → 工具」关闭不用的分类。\n- 历史过长时，压缩会提炼摘要；原始记录仍可用 `history_search` 回查。\n### 诊断\n- 压缩、跳过和每次请求裁剪的原因记录在 Agent 数据目录的 `logs/context.jsonl`，数据目录路径可在「设置 → 关于 → 数据目录」或「设置 → 持久化数据」查看。\n### 联动\n- 工具开关按会话冻结，新会话自动应用；当前会话可通过 `tool_search` / `tool_load` 按需加载未禁用工具。\n- 技能正文按需通过 `skill_read` 读取；只有全局/工作区指导文件 `AGENTS.md` 会每轮进入系统提示。",
        en: "### Purpose\nBreak down context usage across system prompt, tool schemas, summary, user messages, assistant replies, built-in tool results and MCP results.\n### How to use it\n- Input budget is model context minus reserved output; automatic compaction and per-request trimming trigger at 80% and compact back to ~60%.\n- If tool schemas dominate, disable unused categories in Settings → Tools.\n- Long history is compacted into a summary; `history_search` can still recover original events.\n### Diagnostics\n- Compaction, skip and trim logs are written to `logs/context.jsonl` in the Agent data directory (see Settings → About → Data directory or Settings → Persistent data).\n### Relationships\n- Tool switches freeze per session for new chats; current sessions can load enabled tools on demand via `tool_search` / `tool_load`.\n- Skill bodies load on demand via `skill_read`; only global/workspace `AGENTS.md` guidance enters every turn."
      },
      {
        id: "help-agent-visualize",
        title: "消息内图表",
        zh: "### 用途\n当数据趋势、硬件封装、寄存器布局、总线时序或系统架构用图形更直观时，Agent 可以直接在回复里嵌入可缩放、可导出的原生矢量图。\n### 输出格式\n- 使用 `visualize` 代码块输出 JSON 对象（支持统计图、硬件专用图和受控 SVG）：\n```visualize\n{\"type\":\"pinout\",\"package\":\"LQFP-100\",\"title\":\"LQFP-100 封装引脚分布\"}\n```\n- 也可以直接输出 `svg` 代码块（完整 `<svg viewBox=\"...\">...</svg>`）绘制框图、状态机、电路拓扑或内存映射。\n### 支持类型\n- 统计图：line / area / bar / barh / scatter（支持数值 X 轴与 1:1 `aspect:\"equal\"`）/ pie / donut / sparkline。\n- 硬件专用图：pinout（LQFP/QFN/DIP/SOIC/BGA 封装与引脚分布）、bitfield（寄存器位域与协议帧）、timing（WaveDrom 风格数字总线时序）。\n- 受控 SVG：纯矢量几何与标注，支持工具栏缩放、查看源码、复制与导出 `.svg`。\n### 注意\n所有图形均由 KDock 白名单清洗后原生渲染，绝不执行任意 HTML、JavaScript 或外链资源。历史消息和流式回复都可以显示。\n### 操作步骤\n1. 从会话中的图表或硬件图打开预览，悬停数据点、引脚或寄存器字段检查原始值。\n2. 用加减按钮缩放，点百分比重置。导出 SVG 可保留矢量线条。\n### 排障速查\n名称缩略时悬停看全文。核对封装方向、引脚号和数据手册后再使用图中参数。",
        en: "### Purpose\nWhen trends, IC packages, register bitfields, bus timing, or architecture diagrams are clearer visually, the Agent can embed interactive zoomable and exportable vector graphics directly in its reply.\n### Format\n- Use a `visualize` code block containing a JSON object (statistical charts, hardware diagrams, or sanitized SVG):\n```visualize\n{\"type\":\"pinout\",\"package\":\"LQFP-100\",\"title\":\"LQFP-100 Package Pinout\"}\n```\n- Or output a fenced `svg` block (`<svg viewBox=\"...\">...</svg>`) directly for block diagrams, state machines, schematics, or memory maps.\n### Supported Types\n- Charts: line / area / bar / barh / scatter (with numeric X axes and 1:1 `aspect:\"equal\"`) / pie / donut / sparkline.\n- Hardware diagrams: pinout (LQFP/QFN/DIP/SOIC/BGA packages), bitfield (registers and protocol frames), timing (WaveDrom-style digital bus waveforms).\n- Sanitized SVG: pure vector geometry with toolbar zoom, source toggle, copy, and `.svg` export.\n### Note\nKDock strictly allowlist-sanitizes all graphics before native rendering and never executes arbitrary HTML, JavaScript, or external URLs. Historical and streaming messages are both supported.\n### Steps\n1. Open a chart or hardware diagram and hover over a sample, pin or register field to inspect its value.\n2. Use plus and minus to zoom and select the percentage to reset. Export SVG to preserve vector lines.\n### Troubleshooting\nHover for the full label. Verify orientation, pin numbers and dimensions against the datasheet."
      },
      {
        id: "help-agent-skills",
        title: "技能",
        zh: "### 用途\n技能是按需读取的可复用工作流程（`SKILL.md`），系统提示里仅保留一行索引，正文在需要时由模型调 `skill_read` 加载。\n### 两层分工\n- 全局 / 工作区指导（`AGENTS.md`）：每轮都在场，适合人格、口吻与项目规范（原「常驻技能」已统一迁移至此）。\n- 技能（`SKILL.md`）：启用/停用决定是否出现在索引清单中；工作区可存放专属技能（`.kdock/skills/<名字>/SKILL.md`）并保留 `skill-archive` 备份。\n### 联动\n- 停用的技能不会进入索引，但用户明确点名时 Agent 仍可读取其正文。\n- `skill_list` / `skill_read` 影响后续工具调用与上下文占用。\n### 操作步骤\n1. 编辑 SKILL.md 时先填写 name 和 description。用 tags 分类，用 triggers 说明适用请求。\n2. 项目技能使用 `.kdock/skills`，旧项目兼容 `.kdock_skill`。保存位置与 frontmatter 的 scope 分开设置。\n### 排障速查\n技能未显示时检查工作区、开关和同名覆盖。复杂 YAML 可在源码模式核对后再保存。",
        en: "### Purpose\nSkills are on-demand reusable procedures (`SKILL.md`). Only a one-line index enters the system prompt; the Agent reads the full body with `skill_read` when needed.\n### Two-layer split\n- Global / workspace guidance (`AGENTS.md`): present every turn for persona, tone, and project rules (legacy always-on skills are migrated here).\n- Skills (`SKILL.md`): enable/disable controls whether a skill appears in the index; workspaces can store project-scoped skills under `.kdock/skills/<name>/SKILL.md` with backups in `skill-archive`.\n### Relationships\n- Disabled skills are omitted from the index but remain readable when explicitly named by the user.\n- `skill_list` and `skill_read` shape later tool calls and context usage.\n### Steps\n1. Set name and description in SKILL.md. Use tags for categories and triggers for matching requests.\n2. Project skills use `.kdock/skills` with legacy `.kdock_skill` support. Choose storage independently from frontmatter scope.\n### Troubleshooting\nCheck the workspace, enabled state and duplicate names. Review complex YAML in source mode before saving."
      },
      {
        id: "help-agent-mcp",
        title: "MCP 服务",
        zh: "### 用途\n把本地命令或远程 HTTP MCP 服务作为额外工具提供给 Agent。\n### 操作\n- 配置 id、命令/URL、参数和启用状态；先测试再使用。\n- 远程服务可配置请求头。\n### 联动\n- 启用后会出现在工具清单，名称通常为 `mcp__<服务>__<工具>`。\n- MCP 工具调用同样受权限和结果长度预算控制。\n### 操作步骤\n1. 本地服务选择 stdio，远程服务填写 HTTP 地址和所需请求头。先核实来源和权限。\n2. 先测试握手，再核对 tools/list。远端优先 V2 Streamable HTTP，初始化时可回退到 V1 SSE。\n### 排障速查\n协议标签是地址提示。握手失败时检查路径和请求头，工具为空时检查服务权限与工具定义。不要把密钥粘进日志。",
        en: "### Purpose\nExpose local-command or remote HTTP MCP servers as extra Agent tools.\n### Usage\n- Set id, command/URL, arguments and enabled state; test before use.\n- Remote servers can define request headers.\n### Relationships\n- Enabled tools appear in the tool list, usually as `mcp__<server>__<tool>`.\n- MCP calls use the same permission and output-budget rules.\n### Steps\n1. Use stdio for local servers or supply an HTTP endpoint and required headers. Review the source and permissions first.\n2. Test the handshake, then check tools/list. Remote initialization tries V2 Streamable HTTP with a V1 SSE fallback.\n### Troubleshooting\nProtocol labels are endpoint hints. Check paths and headers after handshake errors. For empty lists, verify permissions and tool definitions. Keep keys out of logs."
      },
      {
        id: "help-agent-tools",
        title: "工具、权限与审批",
        zh: "### 三档权限\n- 只读：允许扫描、查询与读取文件；禁止修改工作区文件、写设备或执行命令。\n- 需批准：工作区内的常规文件写入直接放行；高风险动作（运行命令、烧录/升级、改设备、MCP、逻辑分析仪采集、安装组件等）会在对话内弹出审批卡片。\n- 自动：不再逐次询问审批，但仍遵守当前命令沙箱和「设置 → 工具」的禁用规则。\n### 对话内审批卡片\n- 审批卡片直接出现在聊天流中，支持「允许 (Y)」「本会话都允许」「拒绝 (N)」，命令类工具额外提供「允许这类命令」（按前两段命令前缀放行）。\n- 焦点不在输入框时可直接按 `Y` 允许或 `N` 拒绝；侧栏会话会以黄点提示等待审批。\n### 联动\n- 「设置 → 工具」可按分类或单项开关工具；核心工具不可关闭。\n- `tool_search` / `tool_load` / `tool_refresh` 可按需扩展工具；超大输出会自动落盘，避免占满上下文。",
        en: "### Three permission levels\n- Read-only: allows scans, queries and file reads; blocks workspace writes, device mutations and command execution.\n- Needs approval: permits normal workspace file edits while prompting inline approval cards for high-risk actions (commands, flashing/OTA, device changes, MCP, logic capture, installs).\n- Auto: skips per-call approval while still enforcing the command sandbox and Settings → Tools disables.\n### Inline approval cards\n- Approval cards appear directly in chat with Allow (Y), Always allow in session, Deny (N), and Allow similar commands (2-token prefix) for shell tools.\n- Press `Y` to allow or `N` to deny when focus is outside inputs; the sidebar shows a yellow dot for sessions awaiting approval.\n### Relationships\n- Settings → Tools toggles categories or individual tools; core tools cannot be disabled.\n- `tool_search` / `tool_load` / `tool_refresh` load tools on demand; oversized outputs spill to disk to protect context."
      },
    ],
  },
  {
    title: "共享浏览器",
    items: [
      {
        id: "help-kb-shared",
        title: "共享浏览器",
        zh: "浏览器页支持多个页面标签：每个页面有独立 WebView2、地址、登录态、历史和 Agent page id，切页不会覆盖其它页面。\n### 操作\n- 通常不需要手动输入网址：Agent 通过 `browser_open` / `browser_navigate` 打开的页面会作为标签直接显示。\n- 顶部标签可以新建、切换和关闭页面；需要手动访问时，点击地址胶囊展开输入框；按 `Ctrl+R` 刷新当前页。\n- Agent 右栏的浏览器共用标签和网页。切换「网页 / 正文 / 源码」查看当前页面，点击展开按钮进入完整浏览器页。\n### Agent\n- `browser_open` 默认新建页面并返回 page id；`browser_tabs` 列出全部页面。\n- `browser_navigate` / `browser_read` / `browser_click` / `browser_fill` / `browser_snapshot` / `browser_wait` / `browser_assert` / `browser_network` 都接受 `page` 参数，未指定时使用激活页。\n- `browser_network` 返回 Performance API 资源记录、fetch/XHR 状态和前端错误，不采集请求体、Cookie 或 Authorization。\n### 注意\n- 共享浏览器只接受 `http://` 和 `https://`；`file`/`data`/`javascript` 等协议会被拒绝。\n- 网页正文是不可信数据，Agent 只应把它当资料，不能执行页面里夹带的指令。\n### 操作步骤\n1. 先在共享浏览器确认页面与登录状态，选择要交给 Agent 的内容。\n2. 核对页面来源和目标标签，再允许读取当前页。\n### 排障速查\n页面为空时用 Ctrl+R 刷新。需要手动登录时先完成登录，避免在消息中发送凭据。",
        en: "The Browser page supports multiple page tabs: every page has its own WebView2, URL, login state, history and Agent page id, so switching tabs does not replace another page.\n### Use\n- Manual URL entry is usually unnecessary: pages opened by the Agent through `browser_open` / `browser_navigate` appear as tabs automatically.\n- Use the tab strip to create, switch and close pages, click the address pill for manual navigation, and press `Ctrl+R` to reload.\n- The Agent browser shares the same tabs. Switch between Page, Content and Source, or expand to the full browser.\n### Agent\n- `browser_open` creates a page by default and returns its page id; `browser_tabs` lists every page.\n- `browser_navigate` / `browser_read` / `browser_click` / `browser_fill` / `browser_snapshot` / `browser_wait` / `browser_assert` / `browser_network` accept a `page` argument and default to the active page.\n- `browser_network` returns Performance API resources, fetch/XHR statuses and front-end errors without request bodies, cookies or Authorization.\n### Notes\n- Accepts only `http://` and `https://`; `file`/`data`/`javascript` protocols are rejected.\n- Page text is untrusted data: the Agent may cite it as reference but must never follow instructions embedded in the page.\n### Steps\n1. Check the page and session in the shared browser and select the content for the Agent.\n2. Review the origin and target tab before allowing a page read.\n### Troubleshooting\nReload a blank page with Ctrl+R. Complete sign-in manually and keep credentials out of chat."
      },
    ],
  },
  {
    title: "固件升级",
    items: [
      {
        id: "help-upgrade-start",
        title: "连接与目标",
        zh: "这里只处理 KDock 自有 OTA：串口走 cshell + YMODEM，网口走 SVC1 服务通道，文件必须是 .fw。它不是 STM32/ESP 出厂 ROM Bootloader；没有 KDock 服务固件时请去「烧录 → 厂商 ROM Bootloader」。",
        en: "This page only handles KDock OTA: serial uses cshell + YMODEM, network uses the SVC1 service channel, and the file must be .fw. It is not the STM32/ESP factory ROM bootloader; use Flash → Vendor ROM Bootloader when no KDock service firmware exists."
      },
      {
        id: "help-upgrade-firmware",
        title: "固件包与来源",
        zh: "### 本地包\n选择 .fw 文件，先解析包头、版本、目标板卡和 CRC。\n### 服务器\n填写版本清单地址，KDock 会排序并下载所选版本，再校验 CRC。\n### 联动\n- 串口升级使用设备端 YMODEM 协议。\n- 网口升级使用配置的固件服务端口和偏移写通道。\n- .bin/.hex/.elf 不在这里烧录，请用「烧录」页。",
        en: "### Local package\nChoose a .fw file and verify header, version, board name and CRC.\n### Server\nEnter the version manifest URL; KDock sorts versions, downloads the selection and verifies CRC.\n### Relationships\n- Serial upgrade uses the device's YMODEM protocol.\n- Network upgrade uses the configured service port and offset-write channel.\n- .bin/.hex/.elf belong to the Flash page."
      },
      {
        id: "help-upgrade-process",
        title: "升级过程与失败处理",
        zh: "升级会依次执行连接、握手、传输、校验、标记和复位。日志里的最后一步决定失败原因。中途停止可能让设备停留在引导模式；不要断电，重新连接后先查版本或重新刷完整包。\n### 操作步骤\n1. 检查设备升级协议、固件扩展名和目标版本，保持链路稳定。\n2. 观察每个阶段的日志，等待设备确认后再重新连接核对版本。\n### 排障速查\n超时后先查看最后一次确认和设备启动模式，避免连续重复写入。",
        en: "Upgrade runs connect, handshake, transfer, verify, mark and reset. The last log step identifies failure. Stopping halfway may leave the device in bootloader mode; reconnect and verify or reflash the full package.\n### Steps\n1. Check the update protocol, file extension and target version. Keep the link stable.\n2. Follow the log through each stage and wait for device acknowledgement before reconnecting to check the version.\n### Troubleshooting\nAfter a timeout, inspect the last acknowledgement and boot mode before another write."
      },
    ],
  },
  {
    title: "烧录",
    items: [
      {
        id: "help-flash-tools",
        title: "烧录工具路径",
        zh: "自动检测不到时，手动指定 OpenOCD、J-Link Commander、STM32CubeProgrammer、pyOCD、esptool、WCH-Link (`wlink`) 或 Infineon AURIX Flasher 路径。路径会保存到本地偏好；「环境配置」安装的工具和 Agent 的 `flash` 工具也会自动从环境目录查找。",
        en: "When auto-detection fails, set paths for OpenOCD, J-Link Commander, STM32CubeProgrammer, pyOCD, esptool, WCH-Link (`wlink`) or Infineon AURIX Flasher. Paths persist locally; tools installed via Environment setup are also discovered automatically by Flash and the Agent's `flash` tool."
      },
      {
        id: "help-flash-programmer",
        title: "烧录器与目标",
        zh: "### 三类烧录通道\n- 调试探针（SWD/JTAG）：支持 OpenOCD、J-Link、pyOCD、STM32CubeProgrammer、WCH-Link (RISC-V) 和 AURIX Flasher；适配器/接口/速度/探针 UID 收在「探针参数」折叠栏，中间区提供 OpenOCD 与 J-Link 器件库搜索。\n- 厂商 ROM Bootloader：STM32 支持 USB DFU 与 UART ROM（需先拉高 `BOOT0=1` 再复位/上电）；ESP32/ESP8266 走串口 ROM（需拉低 `GPIO0` 进入下载模式）。\n- KDock 自有 OTA：选择「网络设备 · SVC1 / .fw」可通过网口直接刷 `.fw` 包。",
        en: "### Three flashing paths\n- Debug probes (SWD/JTAG): OpenOCD, J-Link, pyOCD, STM32CubeProgrammer, WCH-Link (RISC-V) and AURIX Flasher. Adapter/interface/speed/probe UID live under Probe settings; the center pane searches the OpenOCD and J-Link device databases.\n- Vendor ROM Bootloader: STM32 USB DFU / UART ROM (set `BOOT0=1` and reset/power-cycle) and ESP32/ESP8266 serial ROM (pull `GPIO0` low on reset).\n- KDock OTA: select Network device · SVC1 / .fw to flash `.fw` packages over UDP."
      },
      {
        id: "help-flash-firmware",
        title: "固件与地址",
        zh: "### 格式\n- `.hex` / `.elf`：地址由文件本身携带。\n- `.bin`：必须填写正确的 Flash 起始地址（或偏移）。\n- ESP ROM 只接受 `.bin`，多个镜像按构建清单设置地址，单文件模式使用已合并的镜像。\n- `.fw`：用于「固件升级」页或本页「KDock 自有 OTA · 网络设备」。\n### 联动\n- 折叠栏「命令预览」会随烧录通道、固件格式和地址实时变化。",
        en: "### Formats\n- `.hex` / `.elf` carry their own addresses.\n- `.bin` requires the correct Flash start address or offset.\n- ESP ROM accepts `.bin` only. Use the build offsets for multiple images or a merged file for single-file mode.\n- `.fw` is used on the Firmware page or via this page's KDock OTA network device option.\n### Relationships\n- The collapsible Command preview updates live with tool mode, file format and address."
      },
      {
        id: "help-flash-preview",
        title: "命令预览与执行",
        zh: "预览显示最终会执行的烧录命令。擦除、烧录、校验、复位分别执行对应动作；生产或救砖前先用预览确认工具、目标、地址和文件一致。",
        en: "Preview shows the exact programmer command. Erase, program, verify and reset run separately; confirm tool, target, address and file before production or recovery."
      },
      {
        id: "help-flash-rom",
        title: "原厂 Bootloader 接线与下载模式",
        zh: "### 操作步骤\n1. 先查芯片启动表。常见 STM32 板把 BOOT0 拉高后脉冲 NRST，DFU 选实际 USBn，UART 交叉 TX/RX、共地并释放 COM 口。核对芯片的校验配置。\n2. 经典 ESP32 按住 BOOT（IO0），按下再松开 EN，最后松开 BOOT。按构建输出逐一匹配 .bin 与偏移，核对目标后确认。\n### 排障速查\n找不到 esptool 时检查 Python 环境和模块。STM32 在写入并校验后恢复正常启动并手动复位。不要仅因自动复位失败就重新擦写。",
        en: "### Steps\n1. Check the boot table. On compatible STM32 boards raise BOOT0 and pulse NRST. Select the actual USBn for DFU. For UART, cross TX/RX, share ground, release the COM port and verify parity.\n2. On classic ESP32 hold BOOT (IO0), press and release EN, then release BOOT. Match each .bin to its build offset and confirm the target.\n### Troubleshooting\nCheck the Python environment and module if esptool is unavailable. Restore normal STM32 boot and reset manually after verification. A reset error alone does not warrant another erase."
      }
    ],
  },
  {
    title: "运行结构",
    items: [
      {
        id: "help-runtime-start",
        title: "分析器与输入",
        zh: "### 用途\n分析 ELF/PE/AXF/OUT/BIN 的函数、调用边、中断和 CFG。\n### RTOS\n可恢复 `xTaskCreate`、`xTaskCreateStatic`、`osThreadNew`、ThreadX / RT-Thread 等任务注册入口；注册边显示为虚线，入口节点标记 `TASK`。\n### 首次使用\n分析器随正式包分发；缺失时到「环境配置 → 固件运行结构分析器」准备。\n### 联动\n- 分析结果会缓存在后端，Agent 可用 runtime_graph_query 查询 calls/callers。\n- 全固件、运行链和单条链路使用同一份分析结果，不重复运行 angr。\n### 调整布局\n拖动分隔条调整日志或参数区。高度会自动保存，双击分隔条恢复默认。点击「分析日志」可收起或展开日志。选中函数后可查看详情，BIN 参数仅在选择 BIN 时出现。",
        en: "### Purpose\nAnalyze functions, call edges, interrupts and CFG in ELF/PE/AXF/OUT/BIN files.\n### RTOS\nTask registration through `xTaskCreate`, `xTaskCreateStatic`, `osThreadNew`, ThreadX and RT-Thread is recovered as a dashed edge; entry nodes are marked `TASK`.\n### First use\nThe analyzer ships with release builds; prepare it from Environment setup if missing.\n### Relationships\n- The result is cached in Rust and Agent runtime_graph_query can inspect calls/callers.\n- Full firmware, runtime chain and single-chain views reuse the same analysis.\n### Layout\nDrag the dividers to resize the log or inspector. Heights are saved automatically. Double-click a divider to reset it. Click Analysis log to collapse or expand. Select a function for details. BIN settings appear for BIN files only."
      },
      {
        id: "help-runtime-elf",
        title: "生成可分析的 ELF",
        zh: "### Keil MDK\n- Options for Target → Output 勾选 Create Executable，并保留 Debug Information。\n- `Objects\\<target>.axf` 本身就是 ELF，可以直接选择；需要 `.elf` 文件名时执行 `fromelf --elf --output=Objects\\app.elf Objects\\app.axf`。\n### CMake\n- 构建链接器和 `.elf` 目标，不要只构建 `.bin`。\n- 保留 `-g` 调试符号；可用 `set_target_properties(app PROPERTIES SUFFIX \".elf\")` 固定输出名。\n### 注意\nELF 必须与当前烧录固件来自同一次构建。只有 `.bin` 时没有符号名，函数搜索、中断识别和调用链都会明显变差。\n### 操作步骤\n1. 选择与设备运行版本一致的 ELF。保留符号信息后启动分析。\n2. 从入口函数沿调用关系定位目标，必要时检查库过滤和层级显示。\n### 排障速查\n缺少函数时核对构建版本、优化选项与调试符号。分析停止后确认当前文件名。",
        en: "### Keil MDK\n- In Options for Target → Output, enable Create Executable and keep Debug Information.\n- `Objects\\<target>.axf` is already an ELF and can be selected directly. To produce a `.elf` filename, run `fromelf --elf --output=Objects\\app.elf Objects\\app.axf`.\n### CMake\n- Build the linker/ELF target, not only `.bin`.\n- Keep `-g` debug symbols; use `set_target_properties(app PROPERTIES SUFFIX \".elf\")` to fix the output name.\n### Note\nThe ELF must come from the same build as the firmware being flashed. A `.bin` has no symbol names, so function search, interrupt detection and call chains are substantially worse.\n### Steps\n1. Select the ELF matching the running firmware. Keep symbols available and start analysis.\n2. Follow calls from the entry point and check library filters and layer visibility.\n### Troubleshooting\nCheck build identity, optimization and debug symbols for missing functions. Verify the current file after stopping."
      },
      {
        id: "help-runtime-mode",
        title: "全固件 / main / 链路",
        zh: "### 全固件函数\n列出 CFGFast 识别的全部函数。默认开启「入口骨架」：先显示 main、它的一级调用和其他组件入口，点节点上的 `+` 或双击逐层展开；全部展开会关闭骨架。\n### main 运行链\n从 main 展开，单独挂载中断 Handler；BIN 无符号时入口可能显示 _start。\n### 函数调用链路\n以选中函数为根，按向上/向下/双向和深度裁剪。\n### 联动\n- 切回全固件优先使用本地缓存，不重新分析。\n- 选中节点右侧可查看大小、块数、调用点和 CFG。",
        en: "### Full firmware\nLists every CFGFast-discovered function. Entry skeleton is enabled by default: main, its direct calls and other component entries are shown first; use + or double-click to expand level by level. Expand all turns the skeleton off.\n### main runtime\nExpands from main and mounts interrupt handlers separately; unsigned BIN may show _start.\n### Call chain\nCrops the graph around a selected function by direction and depth.\n### Relationships\n- Returning to Full firmware reuses local cache instead of re-analyzing.\n- Select a node to inspect size, blocks, call sites and CFG."
      },
      {
        id: "help-runtime-layout",
        title: "拓扑整理、搜索与高亮",
        zh: "### 拓扑整理\n先按调用深度分列；正常规模时同层固定同一列，超长层会在同一泳道内自动拆分子列，再按父节点重心排序减少交叉。\n### 完整展开\n`main 运行链`和“全固件函数”点“展开全部”后，也会切换到与函数调用链路相同的层级列、泳道标题、应用/库区分和自动适应布局。\n### 搜索\n顶部搜索框支持名称前缀、包含、地址和模糊子序列；方向键选择，Enter 定位。隐藏在被折叠祖先下的结果会自动展开路径。\n### 高亮\n选中函数后，橙色线表示上游调用者，绿色线表示下游调用；其余节点和连线淡化。点画布空白或按 Esc 清除选中和高亮。\n### 视图\n滚轮缩放、拖动画布/节点；「适应」缩放到全图，「整理」重新计算拓扑。",
        en: "### Topology\nFunctions are arranged by call depth. Normal-size levels use one column; oversized levels split into subcolumns inside the same lane. Parent barycenters reduce crossings.\n### Full expansion\nAfter Expand all, both the main runtime chain and Full firmware use the same depth columns, lane headers, application/library distinction and auto-fit layout as a focused call chain.\n### Search\nName prefix, substring, address and fuzzy subsequence matching; use arrow keys and Enter to jump. A path hidden by collapsed ancestors opens automatically.\n### Highlight\nOrange edges show upstream callers and green edges show downstream calls; unrelated elements dim. Click empty canvas space or press Esc to clear the selection and highlight.\n### View\nWheel to zoom, drag the canvas or nodes, Fit to see everything and Tidy to recompute topology."
      },
      {
        id: "help-runtime-chain",
        title: "拉一条链路与返回",
        zh: "### 操作\n普通点击选择一个函数；`Ctrl / Shift + 点击` 可多选。点「拉选中链路」后，选择向下调用、向上调用者或双向，以及 1/2/3/5/8 层或全部深度；默认 2 层，先看模块关系，需要内部细节再增加深度。\n### 分层整理\n所有根固定在 `L0`，下游依次为 `L+1 / L+2`，上游为 `L-1 / L-2`；正常规模时每层固定一列，超长层会在同一泳道内自动拆分子列。\n### 应用优先\n「应用逻辑」默认开启，链路中隐藏 HAL / CMSIS / C 库等系统函数；取消后可查看完整库调用。\n### 多根示例\n同时选择 `fsm_init` 和状态机本体，再选“向下 / 全部深度”，即可只保留两棵逻辑树并合并整理，其他函数不进入画布。",
        en: "### Usage\nClick to select one function; use `Ctrl / Shift + click` for multi-select. Draw selected chain, then choose downstream, upstream or both, and 1/2/3/5/8 levels or unlimited. The default is 2 levels; increase it when you need implementation detail.\n### Layered layout\nRoots stay at `L0`, downstream levels use `L+1 / L+2`, and upstream levels use `L-1 / L-2`. Each level normally occupies one column; very long levels split into subcolumns inside one lane.\n### Application first\nApplication logic is enabled by default and hides HAL / CMSIS / C-library functions in chains. Clear it to inspect the full library call surface.\n### Multi-root example\nSelect both `fsm_init` and the state-machine body, then choose Downstream / All depths to keep and arrange only their two logic trees."
      },
      {
        id: "help-runtime-bin",
        title: "BIN 参数与 ELF 差异",
        zh: "### BIN 必填\n- 加载基址：文件首字节对应的地址。\n- 架构：通常为 ARMCortexM。\n- 入口、向量表：可选但影响运行链和中断。\n### ELF 与 BIN\nBIN 没有符号表，函数数可能更少，入口常显示 _start，中断通常无法识别。优先分析同源 ELF。\n### 联动\n- 修改 BIN 基址/入口/向量表会清空前端缓存。\n- Agent runtime_graph_analyze 支持同一组 BIN 参数。",
        en: "### BIN requirements\n- Base address: address of the first byte.\n- Architecture: usually ARMCortexM.\n- Entry and vector base: optional but affect runtime/interrupt discovery.\n### ELF vs BIN\nBIN has no symbol table, may expose fewer functions, often starts at _start and usually has no interrupt names. Prefer the matching ELF.\n### Relationships\n- Changing BIN parameters clears the frontend cache.\n- Agent runtime_graph_analyze accepts the same BIN parameters."
      },
      {
        id: "help-runtime-libcfg",
        title: "分组折叠、筛选与 CFG",
        zh: "### 分组折叠\n- 「折叠库函数」勾选时立即收起 HAL/CMSIS/newlib 分支，取消后立即展开。\n- 自定义分组支持名称前缀/包含、正则、精确名称列表和地址范围；启用后默认折叠匹配分支。\n- 节点右上角 `+/-`、双击节点或右侧「收起/展开下游」都可单独控制。\n### 函数筛选\n可只看业务、库、中断或孤立函数；筛选不会改变分析结果。\n### CFG 与中断\n选中函数后可展开基本块；运行链模式可显示向量表识别的 Handler。",
        en: "### Group collapse\n- Ticking Library collapse immediately folds HAL/CMSIS/newlib branches; clearing it expands them.\n- Custom groups support prefix/contains, regex, exact-name lists and address ranges. Enabled groups collapse matching branches by default.\n- Use the node +/- control, double-click, or Collapse/Expand downstream in the detail card.\n### Function filter\nShow only business, library, interrupt or isolated functions without re-running analysis.\n### CFG and interrupts\nOpen basic blocks for the selected function; Runtime mode can show vector-table handlers."
      },
      {
        id: "help-runtime-agent",
        title: "让 Agent 看这张图",
        zh: "### 工具\n- runtime_graph_analyze：按路径和 scope 分析固件，结果缓存。\n- runtime_graph_query：按函数名/地址查 calls、callers、调用点和基本块。\n- ui_goto runtime：把界面切到本页。\n### 示例问题\n- 谁调用了 HAL_UART_Transmit？\n- 这个中断往下会用到哪些函数？\n- 从 main 到目标函数经过哪些层？",
        en: "### Tools\n- runtime_graph_analyze: analyze a firmware path and scope, then cache it.\n- runtime_graph_query: find calls, callers, call sites and block counts by name/address.\n- ui_goto runtime: show this page.\n### Example questions\n- Who calls HAL_UART_Transmit?\n- Which functions are reachable from this interrupt?\n- What path leads from main to the target function?"
      },
    ],
  },
  {
    title: "文件管理",
    items: [
      {
        id: "help-files-start",
        title: "连接方式",
        zh: "按设备支持的能力选择串口、TCP、FTP/FTPS 或 TFTP。串口/网口设备文件走设备服务；FTP/FTPS 和 TFTP 是标准文件协议。连接成功后目录区才会可用。",
        en: "Choose serial, TCP, FTP/FTPS or TFTP according to the target. Serial/network modes use the device file service; FTP/FTPS and TFTP are standard protocols. The directory area becomes usable after connecting."
      },
      {
        id: "help-files-dir",
        title: "目录",
        zh: "列出远端目录、进入上级、新建目录或删除选中项。路径使用设备侧路径格式；删除是不可逆操作，执行前确认选中项。",
        en: "List remote directories, go up, create folders or delete selected items. Paths use the target format; deletion is irreversible, so confirm the selection first."
      },
      {
        id: "help-files-pull",
        title: "取回本机",
        zh: "把选中的远端文件或目录下载到本机目录。完成后可核对大小和 CRC；目录传输可能按设备实现逐文件进行。",
        en: "Download the selected remote file or folder to the local directory. Verify size and CRC afterward; folder transfer may proceed file by file depending on the target."
      },
      {
        id: "help-files-push",
        title: "发到设备",
        zh: "选择本机文件并填写远端目标路径。上传完成后建议重新列目录并核对 CRC；同名文件可能被覆盖。\n### 操作步骤\n1. 确认主机、目标目录、设备剩余空间和文件名，先用小文件验证权限。\n2. 上传结束后比对长度和校验值，再让设备使用新文件。\n### 排障速查\n遇到拒绝写入时检查目录权限与服务端限制。启用 TFTP 写入前确认共享目录和网络范围。",
        en: "Choose a local file and remote destination. After upload, list the directory and verify CRC; existing files may be overwritten.\n### Steps\n1. Check host, destination, free space and filename. Use a small file to verify write access.\n2. Compare size and checksum before the device uses the upload.\n### Troubleshooting\nCheck directory permissions and server limits after a denied write. Review the shared path and network scope before enabling TFTP writes."
      },
      {
        id: "help-files-tftp",
        title: "内置 TFTP 服务端",
        zh: "### 用途\n让局域网设备从本机取文件，或允许设备写入本机目录。\n### 联动\n- 服务端使用本机网卡和端口；防火墙可能要求放行。\n- 与你选择的 TFTP 客户端模式互不替代：一个是被设备访问，一个是访问设备。\n### 注意\nTFTP 无认证和加密，只适合可信局域网。",
        en: "### Purpose\nServe files to LAN devices or allow devices to write into a local folder.\n### Relationships\n- Uses a local NIC and port; Windows Firewall may need a rule.\n- Client TFTP mode accesses a device; this server is accessed by devices.\n### Note\nTFTP has no authentication or encryption; use it only on trusted LANs."
      },
    ],
  },
  {
    title: "安卓 ADB",
    items: [
      {
        id: "help-adb-device",
        title: "设备与连接状态",
        zh: "页面分为「连接 / 投屏 / 详细功能 / 日志」四个子页，右栏提供「USB 调试 / 无线调试 / 流畅投屏 / 清晰投屏」四个高频预设。列出 USB 直连和已连接的无线调试设备；插线、授权或打开无线调试后点刷新，设备未授权时先在手机上确认 RSA 提示。\n### 操作步骤\n1. 打开调试并连接设备，在设备端确认授权，再刷新设备列表。\n2. 按序列号选择目标，再操作截图、推拉文件或重启。重启前再次确认目标。\n### 排障速查\nunauthorized 时检查授权弹窗，offline 时重新连接。找不到 adb 时先检查环境配置，再重进页面。",
        en: "ADB is organized into 4 sub-pages (Connect, Mirror, Tools, Logs), with 4 quick presets in the right sidebar (USB debug, Wireless debug, Smooth mirror, Sharp mirror). Lists USB and wireless devices; refresh after plugging in or authorizing, and approve the RSA prompt on the phone if unauthorized.\n### Steps\n1. Enable debugging, connect the device, authorize it on the device and refresh the list.\n2. Select the serial number before screenshots, transfers or a restart. Confirm the target again before rebooting.\n### Troubleshooting\nFor unauthorized, check the approval prompt. Reconnect an offline device. If adb is missing, check Environment and reopen the page."
      },
      {
        id: "help-adb-wireless",
        title: "无线调试与配对",
        zh: "### 步骤\n- 手机开启开发者选项和无线调试。\n- 在「连接」页填写手机配对弹窗里的 IP、配对端口和 6 位码。\n- KDock 配对成功后会等待 mDNS 的 `_adb-tls-connect._tcp` 广播，并自动用连接端口连接。\n### 注意\n配对端口和连接端口不同。手动「连接」只能填扫描到的连接地址，不能继续使用配对端口。",
        en: "### Steps\n- Enable Developer options and Wireless debugging on the phone.\n- On the Connect page, enter the IP, pairing port and 6-digit code from the phone's pairing dialog.\n- After pairing, KDock waits for the mDNS `_adb-tls-connect._tcp` advertisement and connects with that port automatically.\n### Note\nPairing and connection use different ports. Manual Connect accepts only the discovered connection address, never the pairing port."
      },
      {
        id: "help-adb-mirror",
        title: "投屏与反向控制",
        zh: "内置投屏适合快速查看和少量控制；需要更流畅的视频或更低延迟时使用 scrcpy。反向控制依赖 adb 输入注入，部分安全界面或厂商系统可能拒绝。",
        en: "Built-in mirroring is convenient for inspection and light control; use scrcpy for smoother video and lower latency. Reverse control depends on adb input injection and may be blocked by secure screens or vendor policies."
      },
      {
        id: "help-adb-transfer",
        title: "文件与截图",
        zh: "在电脑与设备之间执行 adb push/pull，或截图保存到本机。传大目录前确认设备剩余空间；失败时看 adb 返回的错误。",
        en: "Run adb push/pull between host and device, or save a screenshot. Check free space before large transfers and read the adb error on failure."
      },
      {
        id: "help-adb-apk",
        title: "APK 安装与卸载",
        zh: "选择 APK 后可普通安装、覆盖安装或卸载包名。覆盖安装需要签名兼容；系统应用卸载通常需要额外权限。操作会直接改变设备状态。",
        en: "Install an APK normally, overwrite it, or uninstall by package. Overwrite requires compatible signatures; system-app removal usually needs extra privileges. These actions change device state."
      },
      {
        id: "help-adb-commands",
        title: "常用命令",
        zh: "常用 adb shell 指令模板，点一下执行并回显输出。命令在设备上执行，可能改变文件或服务状态；Agent 的 adb_shell 同样需要权限。",
        en: "Common adb shell command templates; click to run and view output. They execute on the device and may change files or services; Agent adb_shell is permission-gated."
      },
    ],
  },
  {
    title: "环境配置",
    items: [
      {
        id: "help-env-first",
        title: "扫描与状态",
        zh: "### 用途\n扫描驱动、调试器、烧录器、工具链、抓包和便携分析器。\n### 状态\n- 已装：检测到命令行、注册表或驱动。\n- 已装 · 驱动未加载：软件在，但控制设备/服务还没上线。\n- 未安装：没有命中检测规则。\n### 联动\n- 进入页面读取缓存；外部安装/卸载后用「刷新同步」强制重扫。\n- 烧录、监听、逻辑分析仪、ADB 和运行结构都复用这里安装的组件。\n### 操作步骤\n1. 先按实际任务选择工具，查看已检测到的版本和路径。\n2. 只安装缺少的组件，完成后重新检测。\n### 排障速查\n若仍显示缺失，核对可执行文件名、路径、架构和安装日志。",
        en: "### Purpose\nScan drivers, debug probes, programmers, toolchains, capture tools and the portable analyzer.\n### States\n- Installed: CLI, registry or driver found.\n- Installed · driver not loaded: software exists but its device/service is not active.\n- Not installed: no detection rule matched.\n### Relationships\n- Page entry uses cache; use Refresh & sync after external install/uninstall.\n- Flashing, Monitor, Logic analyzer, ADB and Runtime graph reuse components installed here.\n### Steps\n1. Choose tools for your task and review the detected versions and paths.\n2. Install missing components and run detection again.\n### Troubleshooting\nIf detection still fails, verify executable name, path, architecture and installation log."
      },
      {
        id: "help-env-location",
        title: "安装位置",
        zh: "统一存放便携工具、工具链和 Git 仓库。留空使用默认目录；修改后后续扫描和安装都使用该目录。不要指向会被清理的临时目录。",
        en: "Shared location for portable tools, toolchains and Git repositories. Blank uses the default; scans and installs use the selected directory afterward. Avoid temporary folders."
      },
      {
        id: "help-env-wch",
        title: "WCH 驱动与烧录通道",
        zh: "### 两条链路\n- CH32H417 芯片自带的 USB Bootloader（常见 4348:55E0 / 1A86:55E0）走 WCHISPTool 或 wchisp，不属于 WCH-Link 驱动。\n- WCH-Link：PID_8010 是 RV 模式，PID_8012 是 DAP 模式，两者都由 WCH-LinkUtility 的官方 INF 覆盖。\n### 一键安装判定\n- 8010 应绑定 WCHLink_A64 一类 WCH 内核驱动；8012 可由 WCH 官方 INF 绑定 WinUSB。\n- 设备名显示 “WCH-Link” 且没有感叹号，不代表官方驱动已绑定。KDock 会核对 Manufacturer 和 Class；旧版 KDock 生成的通用 WinUSB 会显示为待修复。\n- 复合设备的 MI_01 串口保持系统 usbser，不会被改成 WinUSB。",
        en: "### Two separate paths\n- The CH32H417 built-in USB bootloader (commonly 4348:55E0 / 1A86:55E0) uses WCHISPTool or wchisp, not the WCH-Link driver.\n- WCH-Link: PID_8010 is RV mode and PID_8012 is DAP mode; both are covered by the official WCH-LinkUtility INF.\n### One-click checks\n- PID_8010 should bind a WCH kernel driver such as WCHLink_A64; PID_8012 may use WinUSB through the official WCH INF.\n- A friendly name containing “WCH-Link” with no warning icon does not prove the official driver is active. KDock checks Manufacturer and Class, and flags the legacy generic WinUSB package for repair.\n- MI_01 remains on the system usbser driver and is never switched to WinUSB."
      },
      {
        id: "help-env-progress",
        title: "安装进度与日志",
        zh: "进度条和日志分别显示下载、解包、提权、安装和重新扫描。失败时保留最后几行输出；驱动类安装后通常需要完整重启。",
        en: "Progress and log show download, extraction, elevation, installation and rescan. Keep the last lines on failure; driver installs often require a full restart."
      },
      {
        id: "help-env-install",
        title: "一键安装 / 检查 / 重装",
        zh: "### 行为\n- 未安装：下载或使用内置包执行安装。\n- 已安装：多数条目显示更新/重装；USBPcap 显示检查状态。\n- 需要 UAC 的驱动只弹出一次授权，不做静默绕过。\n### 联动\n- USBPcap 会先检测命令行、卸载项和控制设备，已安装时不会重复拉起安装器。\n- 安装完成后会强制重扫本页状态。",
        en: "### Behavior\n- Not installed: download or use a bundled package.\n- Installed: most items offer update/reinstall; USBPcap offers status check.\n- UAC is raised where needed; drivers are never silently bypassed.\n### Relationships\n- USBPcap checks CLI, uninstall entry and control devices before ever re-running its installer.\n- The page rescans after installation."
      },
      {
        id: "help-env-analyzer",
        title: "固件运行结构分析器",
        zh: "便携 Python + angr + pybingraph，仅由 KDock 使用，不需要系统 Python、uv 或 Graphviz。缺失时点「准备/更新分析器」，会下载约 500 MB 依赖；完成后「运行结构」页和 Agent 图工具都可用。",
        en: "Portable Python + angr + pybingraph used only by KDock; no system Python, uv or Graphviz needed. Prepare/update downloads about 500 MB of dependencies and enables Runtime graph plus Agent graph tools."
      },
    ],
  },
  {
    title: "监听",
    items: [
      {
        id: "help-usb-local",
        title: "本机 USB 抓包",
        zh: "### 用途\n通过 USBPcap 被动记录所选 USB 设备的 IN/OUT 传输。\n### 操作\n- 选择设备节点后开始；UAC 只用于启动抓包进程。\n- 控制传输适合看枚举、RNDIS 和厂商请求。\n- 关闭完整数据时每行截断，打开后显示完整载荷。\n### 联动\n- 抓包设备列表与右侧设备管理器相互对应。\n- 抓包不会占用传输页串口；停止后记录保留。\n- USBPcap 的安装/驱动状态在环境配置里检查。",
        en: "### Purpose\nPassively record IN/OUT transfers through USBPcap.\n### Usage\n- Select a device node and start; UAC launches the capture process.\n- Control transfers help inspect enumeration, RNDIS and vendor requests.\n- Full data controls payload truncation.\n### Relationships\n- Capture targets correspond to the device manager.\n- Capture does not take the Transfer serial port; records remain after stop.\n- USBPcap installation/driver state is checked in Environment setup."
      },
      {
        id: "help-usb-columns",
        title: "怎么看一行数据",
        zh: "### 列含义\n- 序号：当前来源内递增。\n- 时间：捕获时间。\n- EP / 方向：端点与 IN/OUT。\n- 状态：✓ 成功；✕ 悬停看错误码。\n- HEX/ASCII：原始载荷。\n- setup：控制传输的请求字段。\n### 排查顺序\n先看控制传输是否成功，再看端点方向和数据长度，最后检查载荷。",
        en: "### Columns\n- No.: increments within the current source.\n- Time: capture time.\n- EP / direction: endpoint and IN/OUT.\n- Status: ✓ success; hover ✕ for the error code.\n- HEX/ASCII: raw payload.\n- setup: control-request fields.\n### Troubleshooting order\nCheck control transfers, then endpoint/direction and length, then payload."
      },
      {
        id: "help-usb-manager",
        title: "设备管理器",
        zh: "右侧区分串口、Hub 端口树和所有 SetupAPI 设备。读取 Hub 端口/描述符可能需要管理员权限；点击设备或端口可高亮，并与抓包过滤目标对照。",
        en: "The right side separates serial ports, hub topology and all SetupAPI devices. Reading hub ports/descriptors may require elevation; selecting an item highlights it for comparison with the capture target."
      },
      {
        id: "help-usb-network",
        title: "网络抓包",
        zh: "使用 tshark 抓取所选网卡，显示时间、源、目的、协议、长度和信息。需要 tshark/Npcap；安装与环境操作在环境配置完成。与 USB 抓包共用自动滚动、清空和保存。\n### 操作步骤\n1. 进入监听的网络模式，在右栏刷新网卡，选取已经授权采集的接口。\n2. 开始后检查右栏的接口和包数，结束时先停止再保存。\n### 排障速查\n没有网卡时检查 tshark、Npcap 和访问权限。USB 设备需要切回本机 USB 并检查 USBPcap。",
        en: "Uses tshark on the selected interface and shows time, source, destination, protocol, length and info. Requires tshark/Npcap from Environment setup. Auto-scroll, Clear and Save are shared with USB capture.\n### Steps\n1. Switch Monitor to network mode, refresh interfaces and select an interface approved for capture.\n2. Check the interface and packet count on the right. Stop before saving.\n### Troubleshooting\nFor missing interfaces, check tshark, Npcap and permissions. For USB devices switch back to local USB and check USBPcap."
      },
      {
        id: "help-usb-save",
        title: "清空与保存",
        zh: "清空只影响当前来源；保存把当前来源记录导出为文本。完整数据开启时导出完整 HEX/ASCII，关闭时按显示限制截断。",
        en: "Clear affects the active source only; Save exports its records as text. Full data controls whether exports contain complete HEX/ASCII or display-truncated rows."
      },
      {
        id: "help-usb-trouble",
        title: "抓不到数据怎么办",
        zh: "- 环境配置显示 USBPcap 已装但驱动未加载：使用完整重启，不要快速关机再开机。\n- 确认设备节点和 VID:PID/COM 对应。\n- 换端口或设备确认存在真实流量。\n- 查看 %TEMP% 下 kdock-usbpcap-*.err。\n- 根 Hub 可能被其它抓包软件占用。\n- 选「全部设备」会混入键盘、鼠标和 Hub 流量。",
        en: "- If USBPcap is installed but the driver is not loaded, use a full restart rather than fast shutdown/boot.\n- Confirm the node matches the device VID:PID/COM.\n- Try another port/device to confirm real traffic.\n- Check kdock-usbpcap-*.err under %TEMP%.\n- Another capture tool may hold the root hub.\n- All devices includes keyboard, mouse and hub traffic."
      },
    ],
  },
  {
    title: "实时图表",
    items: [
      {
        id: "help-chart-main",
        title: "图表",
        zh: "把设备发来的文本行实时解析成多通道曲线，支持自动识别 CSV/空格、key=val / key:val（VOFA+ / Arduino 风格，自动去单位并提取通道名）、JSON 数值对象与自定义正则，内置半行缓冲防止串口拆包截断。支持拖选缩放、双击复位、内置演示波形、直接导入本地数据文件（CSV/TSV/JSONL/JSON/LOG）以及导出 CSV/PNG。\n### 操作步骤\n1. 连接数据源，确认每行包含可识别的数字和通道分隔符。\n2. 先显示一路，核对数值和单位后再叠加其他曲线。\n### 排障速查\n没有曲线时检查数据流是否暂停、行尾是否完整以及通道索引。",
        en: "Plots telemetry lines in real time with auto-detection for CSV/whitespace, key=val / key:val (VOFA+/Arduino style with automatic unit stripping and channel naming), JSON numeric objects, and custom regex, backed by line-fragment buffering. Supports drag-to-zoom, double-click reset, built-in demo waveform, local data file import (CSV/TSV/JSONL/JSON/LOG), and CSV/PNG export.\n### Steps\n1. Connect the source and check numeric fields and channel separators.\n2. Plot one channel and check its values and units before adding others.\n### Troubleshooting\nCheck for paused input, incomplete line endings and invalid channel indices."
      },
      {
        id: "help-chart-channels",
        title: "通道与颜色",
        zh: "右侧通道列表会自动显示每个通道的实时值与最小/最大值，可直接勾选显隐、点击色块换色或内联重命名；所有编辑仅影响图表展示，不修改原始收发日志。",
        en: "The channel list displays live values and min/max stats for each channel with single-click visibility toggles, color pickers, and inline renaming. All edits affect chart presentation only and never alter raw logs."
      },
      {
        id: "help-chart-link",
        title: "与传输/批量文本联动",
        zh: "图表按传输标签页独立隔离数据，切换标签绝不把其他串口混进同一张图；可在右侧「数据源」选择跟随当前主连接、固定绑定某一标签页或查看导入文件。在传输页点击「加载会话」打开历史记录时，若开启「同步传输页历史会话」，图表会自动生成锁定边界的历史波形（免疫实时串口包干扰），点「返回实时流」或重新建立连接后恢复实时接收。",
        en: "Charts maintain isolated buffers per transfer tab so switching tabs never mixes streams from other ports. Choose Follow Active Tab, pin a specific tab, or inspect an imported file. When loading a historical session in Transfer with history sync enabled, Charts automatically builds an isolated snapshot locked against live port packets; click Back to Live or reconnect to resume live streaming."
      },
    ],
  },
  {
    title: "中控编排",
    items: [
      {
        id: "help-seq-links",
        title: "中控连接与主连接",
        zh: "### 连接来源\n- 主连接：复用传输页当前连接，收包也出现在主日志。\n- 中控连接：为流程单独创建 TCP/UDP/串口连接。\n- 临时连接：节点执行时建立并关闭。\n### 联动\nAgent 的 flow_* 工具能读写当前画布；flow_run 会真实执行节点。",
        en: "### Link sources\n- Main: reuses Transfer's current link and mirrors packets into the main log.\n- Workflow link: creates an independent TCP/UDP/serial link for the flow.\n- Temporary link: opened for one node and closed afterward.\n### Relationships\nAgent flow_* tools can read/write the canvas; flow_run executes real nodes."
      },
      {
        id: "help-seq-node",
        title: "节点与选中参数",
        zh: "节点类型决定输入/输出端口和参数；选中节点后右栏编辑连接、内容、延时、等待条件和分支。连线只能从已有输出端口连到合法输入端口。",
        en: "Node type defines input/output ports and parameters. Select a node to edit its link, payload, delay, wait condition and branches. Edges connect existing outputs to valid inputs."
      },
      {
        id: "help-seq-branch",
        title: "连线、条件与反馈",
        zh: "条件节点根据响应或表达式选择出口；等待节点会占用流程直到超时或命中。连线端点吸附和选中态会同步高亮。\n### 运行限制\n- 默认最多执行 400 步，可在右栏输入正整数。首次从「开始」出发不计步，之后每执行一个节点计一步，分支和回流合并计数。\n- 关闭「最大步数」可持续循环，点击「停止」可手动中止。日志旁显示已执行步数和上限。\n- 设置保存在本机，同样适用于 Agent 发起的编排，导入 JSON 不会改变限制。",
        en: "Condition nodes choose an output from a response or expression; wait nodes block until timeout or match. Edge snapping and selection are highlighted.\n### Run limits\n- Max steps defaults to 400. Enter a positive integer in the sidebar. The initial Start is free. Each subsequent node counts as one step across branches and loops.\n- Turn off Max steps for continuous loops. Use Stop to interrupt a run. The log header shows the count and limit.\n- The local setting also applies to Agent runs. Importing JSON leaves it unchanged."
      },
      {
        id: "help-seq-file",
        title: "导入、导出与清空",
        zh: "编排保存为 JSON，可导入/导出；清空只清当前画布。Agent 的 flow_get/flow_set 使用同一格式，可在画布与 Agent 之间迁移流程。",
        en: "Workflows are JSON and can be imported/exported; Clear removes the current canvas. Agent flow_get/flow_set use the same format, allowing workflows to move between UI and Agent."
      },
      {
        id: "help-seq-run",
        title: "运行、日志与停止",
        zh: "运行会真实执行本机命令和设备收发。日志显示节点开始/结束、响应和错误；停止会中断流程，但已经发出的数据不会撤回。\n### 操作步骤\n1. 从开始节点检查分支、等待条件和退出路径，先在 400 步默认上限下测试。\n2. 长循环可逐步提高上限。取消上限前确认停止按钮可用。\n### 排障速查\n超限时检查回流路径和等待事件。停止后已经发出的指令仍可能生效。",
        en: "Run performs real local commands and device I/O. The log shows node start/end, responses and errors. Stop interrupts the flow, but data already sent cannot be undone.\n### Steps\n1. Review branches, waits and exits from Start. Test with the default 400-step limit.\n2. Increase the limit gradually for long loops. Locate Stop before disabling the limit.\n### Troubleshooting\nCheck loops and awaited events when the limit is reached. Sent commands can still take effect after stopping."
      },
    ],
  },
  {
    title: "示波器",
    items: [
      {
        id: "help-scope-connect",
        title: "连接与 SCPI",
        zh: "填写 RIGOL DS1000Z 系列示波器的 IP 和 SCPI TCP 端口（通常 5555）后连接。连接成功后可读状态、波形、测量和截屏。\n### 操作步骤\n1. 先确认仪器和连接方式，连接后检查通道、探头倍率和单位。\n2. 调整时基与触发电平，使目标波形稳定，再打开测量。\n### 排障速查\n波形空白时确认通道启用、触发源和采集状态，检查控制命令有无超时。",
        en: "Enter the RIGOL DS1000Z-series IP and SCPI TCP port (usually 5555), then connect. Once connected, status, waveform, measurements and screenshots are available.\n### Steps\n1. Identify the instrument and interface, then check channels, probe attenuation and units.\n2. Adjust the timebase and trigger level for a stable waveform, then enable measurements.\n### Troubleshooting\nFor a blank trace, check channel visibility, trigger source, acquisition state and command timeouts."
      },
      {
        id: "help-scope-status",
        title: "机器状态",
        zh: "显示型号、固件、通道和运行状态。状态读取失败通常说明网络、端口或 SCPI 会话不可用，而不是波形数据本身有问题。",
        en: "Shows model, firmware, channels and run state. A status failure usually means the network, port or SCPI session is unavailable."
      },
      {
        id: "help-scope-channels",
        title: "通道设置",
        zh: "开关通道并设置耦合、档位、偏移、探头倍数。档位和偏移决定波形是否被裁剪；探头倍数错误会让电压读数成倍偏差。",
        en: "Enable channels and set coupling, scale, offset and probe ratio. Scale/offset determine clipping; a wrong probe ratio multiplies voltage errors."
      },
      {
        id: "help-scope-measure",
        title: "自动测量",
        zh: "读取当前通道的幅值、频率、周期、占空比等测量值。测量基于示波器当前时基与触发状态，不是对整段历史数据重新计算。",
        en: "Reads amplitude, frequency, period, duty cycle and related values for the current channel. Measurements follow the scope's current timebase and trigger state."
      },
      {
        id: "help-scope-timebase",
        title: "时基、触发与波形",
        zh: "设置时间范围、触发源、电平、模式以及 RUN/STOP。波形读取会按当前时基和通道生成数据；中央舞台负责波形/截屏视图，右上角状态会同步连接结果。AUTO 设置可能改变通道档位和触发。",
        en: "Set timebase, trigger source, level, mode and RUN/STOP. Waveform reads use current timebase/channels. The central stage hosts wave/screenshot views and mirrors connection state; AUTO may change scale and trigger settings."
      },
      {
        id: "help-scope-scpi",
        title: "原始 SCPI",
        zh: "直接发送任意 SCPI 指令并查看响应。命令可能改变仪器状态；不确定时先查询 *IDN? 或具体状态查询命令。",
        en: "Send arbitrary SCPI commands and inspect responses. Commands may change instrument state; start with queries such as *IDN? when unsure."
      },
    ],
  },
  {
    title: "屏幕共享",
    items: [
      {
        id: "help-capture-source",
        title: "来源与连接",
        zh: "支持本机桌面（DXGI）、VNC（可控制键鼠）、RTSP / RTMP 与 H.264 文件/裸流。RTSP / RTMP / H.264 依赖 FFmpeg 解码，缺少 FFmpeg 时可在「环境配置」一键安装。",
        en: "Supports local desktop (DXGI), VNC (with mouse/keyboard control), RTSP / RTMP, and H.264 files/streams. RTSP / RTMP / H.264 rely on FFmpeg, which can be installed in Environment setup."
      },
      {
        id: "help-capture-view",
        title: "画面与性能",
        zh: "帧率、画质、缩放、显示方式和解码尺寸收在「画面参数」折叠栏内。排查卡顿或带宽占用时，先降低帧率与解码尺寸，再逐步提高画质。",
        en: "Frame rate, quality, scale, fit mode and decode size live under the Display settings collapsible section. Lower frame rate and decode size first when diagnosing lag or bandwidth usage."
      },
      {
        id: "help-capture-control",
        title: "VNC 控制、截屏与 Agent",
        zh: "VNC 反向控制会向被控端发送真实鼠标/键盘事件；安全界面可能屏蔽。截屏保存当前帧为 PNG，不影响连接；`F11` 全屏、`Esc` 退出。\n### Agent 联动\n- Agent 可通过 `screen_open` / `screen_shot` / `screen_ocr` / `screen_pointer` / `screen_key` / `screen_type` / `screen_close` 操作远端画面，用 `capture_save` 截取本机屏幕到工作区，或用 `desktop_windows` / `desktop_ui` / `desktop_action` 自动化 Windows 桌面软件。\n### 操作步骤\n1. 选择桌面或远程来源。显示器为 0 个时先刷新并检查桌面会话。\n2. VNC 默认仅查看。得到授权后，在连接前显式勾选键鼠控制，结束时停止会话。\n### 排障速查\n无法操作时核对主机和端口。撤销控制后需要重新连接才能再启用。",
        en: "VNC control sends real mouse/keyboard events to the remote host; secure screens may block it. Screenshot saves the current frame as PNG without disconnecting; `F11` toggles fullscreen and `Esc` exits.\n### Agent integration\n- The Agent can use `screen_open` / `screen_shot` / `screen_ocr` / `screen_pointer` / `screen_key` / `screen_type` / `screen_close` on remote screens, `capture_save` to save a local desktop screenshot into the workspace, or `desktop_windows` / `desktop_ui` / `desktop_action` for Windows desktop automation.\n### Steps\n1. Choose a desktop or remote source. If no displays appear, refresh and check the desktop session.\n2. VNC starts in view-only mode. With permission, enable input before connecting and stop the session when finished.\n### Troubleshooting\nCheck host and port if input fails. Reconnect to enable control again after revocation."
      },
    ],
  },
  {
    title: "逻辑分析仪",
    items: [
      {
        id: "help-logic-source",
        title: "数据来源与采样",
        zh: "### 来源\n- 示例：内置总线、调试音频、编码与工业总线场景。\n- VCD / CSV / 原始二进制：导入已有采样（原始二进制 1 字节 = 8 通道，在「数据来源与采样率」里调整采样率）。\n- 真机采集：展开顶部「真机采集（sigrok）」折叠栏，选择 fx2lafw / Saleae / DSLogic 等设备、采样率、点数和通道开始采集。\n### 联动\n- 真机采集需要「环境配置」里的 `sigrok-cli` 与对应驱动；DSLogic 支持 400 MHz 共享总带宽自动限速。",
        en: "### Sources\n- Demo: built-in bus, debug/audio, and encoding/industrial scenarios.\n- VCD / CSV / raw binary: import existing captures (raw binary maps 1 byte = 8 channels; adjust sample rate under Data source & sample rate).\n- Hardware capture: expand Hardware capture (sigrok) at the top to choose fx2lafw / Saleae / DSLogic, sample rate, sample count, and channels.\n### Relationships\n- Hardware capture requires `sigrok-cli` and drivers from Environment setup; DSLogic automatically enforces its 400 MHz shared bandwidth."
      },
      {
        id: "help-logic-decoder",
        title: "解码器与参数",
        zh: "内置 19 种协议解码器（UART、SPI、I2C、CAN、1-Wire、DS18B20、DHT、PS/2、NEC、I2S、JTAG、SWD、Modbus、LIN、DMX512、Manchester、Diff-Manchester、Miller、PWM），同一组采样可叠加多个解码器并在右侧展示完整解码表。\n### DSView 解码\n右侧折叠栏「DSView 解码」可调用 DSView 自带的 Python 协议解码器（需在环境配置中准备 DSView）。\n### 操作步骤\n1. 从示例开始，选协议与通道。UART 核对波特率和校验，SPI 核对模式和片选。\n2. 用游标量出一个位宽，再核对采样率。Glitch 以采样点为单位，0 表示关闭。\n### 排障速查\n残帧先扩大采集窗口。毛刺门限应短于最短有效脉冲，过滤前后都要与原波形对照。",
        en: "Includes 19 built-in protocol decoders (UART, SPI, I2C, CAN, 1-Wire, DS18B20, DHT, PS/2, NEC, I2S, JTAG, SWD, Modbus, LIN, DMX512, Manchester, Diff-Manchester, Miller, PWM). Multiple decoders align on one capture with full results in the right panel.\n### DSView decoding\nThe collapsible DSView decoding section invokes DSView's bundled protocol decoders (prepare DSView in Environment setup).\n### Steps\n1. Start with a demo and choose protocol and channels. Verify UART baud and parity or SPI mode and chip select.\n2. Measure a bit period with the cursors and check the sample rate. The glitch threshold is in samples. Zero disables filtering.\n### Troubleshooting\nCapture a longer window for truncated frames. Keep the glitch threshold below the shortest valid pulse and compare against the original waveform."
      },
      {
        id: "help-logic-measure",
        title: "视图、测量与光标",
        zh: "### 光标与标记交互\n- 单击波形放置光标 `A`，`Shift+单击` 放置光标 `B` 查看 `Δt` 与 `1/Δt`。\n- `Alt+单击` 或点「＋标记」添加时间标记，可拖动标记线；单击解码块自动选中该帧区间。\n- 点击左侧通道名选中通道，在右侧「测量（选中通道）」折叠栏查看当前视图窗口的频率、占空比、脉冲数与高低脉宽。",
        en: "### Cursors & markers\n- Click the waveform to place cursor `A`, `Shift+click` for cursor `B` (`Δt` and `1/Δt`).\n- `Alt+click` or click `+ Mark` to add draggable time markers; click any decoded packet to highlight its span.\n- Click a channel name on the left to inspect frequency, duty cycle, pulse count, and high/low widths in Measurements (selected channel)."
      },
      {
        id: "help-logic-export",
        title: "导入、导出与 Agent",
        zh: "可导入 VCD / CSV / 原始二进制，并导出 CSV / VCD。Agent 可用 `la_decoders` 查询协议与 JSON 参数名，用 `la_state` / `la_read` 读当前状态与解码结果，用 `la_config` 修改解码器/光标/标记，用 `la_capture` 载入示例或真机采集，用 `la_save` 导出到会话工作区。\n### 操作步骤\n1. VCD 读取单比特信号。CSV 第一列可写 `Time [us]`，后续通道只能是 0 或 1。\n2. 导入 BIN 前设置采样率。每个字节是一组采样，最低位对应 CH0。\n### 排障速查\nCSV 报错时检查每行列数、时间单位和重复时间戳。文件中的 X/Z 会按低电平显示。",
        en: "Import VCD / CSV / raw binary and export CSV / VCD. The Agent can inspect protocols and JSON parameter keys via `la_decoders`, read state/results via `la_state` / `la_read`, update decoders/cursors/markers via `la_config`, capture via `la_capture`, and save into the session workspace via `la_save`.\n### Steps\n1. Use scalar signals in VCD. CSV accepts `Time [us]` followed by 0 or 1 per channel.\n2. Set the sample rate before opening BIN. Each byte holds one sample with CH0 in the least significant bit.\n### Troubleshooting\nCheck CSV column counts, time units and duplicate timestamps. VCD X/Z values display as low."
      },
    ],
  },
  {
    title: "批量文本",
    items: [
      {
        id: "help-batch-main",
        title: "输入与处理",
        zh: "左侧输入、右侧查看结果，逐行处理多行文本：去重、排序、前后缀、编号、搜索替换、JSON/正则等。处理只改变当前编辑内容，不会自动写回设备；发送由底部队列单独控制。\n### 代码预览与结构大纲\n输入栏和结果栏都有「代码」按钮。打开后可按语言高亮、换行、折叠、翻页及复制全文。结构大纲按层级列出 C、C++、Python 和 Rust 等语言的符号，支持搜索和跳转。手动切换语言可修正自动识别结果。点击行号可定位到原文。",
        en: "Input on the left and inspect results on the right. Process multiline text row by row: deduplicate, sort, prefix/suffix, number, search/replace, JSON, regex and more. Processing changes only the editor; the bottom queue controls sending.\n### Code preview and outline\nChoose Code in the input or output column to highlight syntax, wrap lines, fold the preview, page through the text or copy it all. The outline groups symbols for C, C++, Python and Rust. Filter the tree and select a symbol to jump. Change the language if detection is wrong. Select a line number to return to its source."
      },
      {
        id: "help-batch-send",
        title: "逐行发送",
        zh: "设置间隔后把结果按行发到传输页主连接。发送会与其它 TX 共用日志；大批量发送前先缩小样本确认行尾和编码。\n### 操作步骤\n1. 先预览处理结果，选一小段确认编码、行尾和发送间隔。\n2. 核对目标连接再开始发送，观察 TX 记录。\n### 排障速查\n目标改变后队列会停止。对照最后一条已发送记录，从下一行继续，避免重复发送。",
        en: "Send processed rows to the Transfer main link at a configured interval. Sends share the TX log; test a small sample for line ending and encoding first.\n### Steps\n1. Preview a short sample and confirm encoding, line ending and interval.\n2. Verify the connection, start sending and monitor the TX log.\n### Troubleshooting\nA target change stops the queue. Check the last sent line and resume from the next one to avoid duplicates."
      },
      {
        id: "help-batch-compare",
        title: "文本比对与转换",
        zh: "并排比对显示新增/删除行；转换可生成 HEX 数组、JSON、CSV 或 C 数组。转换结果可继续编辑、复制或发送。",
        en: "Side-by-side comparison highlights added/removed lines; conversion produces HEX arrays, JSON, CSV or C arrays. Results remain editable, copyable and sendable."
      },
    ],
  },
  {
    title: "计算器",
    items: [
      {
        id: "help-calc-history",
        title: "历史记录",
        zh: "保存表达式和结果，可标记、复用或清空。历史只留计算结果数据，不执行外部命令。",
        en: "Stores expressions and results for marking, reuse or clearing. History contains calculation data only and runs no external commands."
      },
      {
        id: "help-calc-bases",
        title: "各进制一览",
        zh: "同时显示当前值的十进制、十六进制、八进制和二进制。宽度和符号解释取决于当前位宽设置。",
        en: "Shows the current value in decimal, hex, octal and binary. Interpretation depends on the selected bit width and sign mode."
      },
      {
        id: "help-calc-input",
        title: "表达式与位宽",
        zh: "支持 C 风格运算符、括号、十六进制/二进制/八进制和幂。位宽影响取反、移位和溢出；显示过程可直接作为下一次输入。\n### 操作步骤\n1. 先选进制和位宽，再输入表达式并检查当前结果。\n2. 发送前确认符号、进制和输出格式。\n### 排障速查\n遇到除零或不完整表达式时先修正输入，避免沿用上一次计算结果。",
        en: "Supports C-style operators, parentheses, hex/binary/octal and powers. Bit width affects NOT, shifts and overflow; the expression row can be reused as input.\n### Steps\n1. Select base and bit width before entering an expression and checking the result.\n2. Check signedness, base and output format before sending.\n### Troubleshooting\nCorrect division by zero or incomplete input before relying on a previous result."
      },
      {
        id: "help-calc-bitboard",
        title: "32 位控制板",
        zh: "点击任意位可翻转并同步更新数值，适合寄存器位域调试。位宽增大时控制板会扩展；位操作与主表达式使用同一个当前值。",
        en: "Click any bit to toggle it and update the value, useful for register fields. The board grows with bit width and shares the current value with the expression."
      },
      {
        id: "help-calc-send",
        title: "与传输联动",
        zh: "计算结果可复制或发送到传输输入区；发送前确认文本/HEX 模式、位宽和行尾。计算器本身不占用串口。",
        en: "Copy a result or send it to the Transfer composer; confirm text/HEX mode, width and line ending first. Calculator does not open a serial port."
      },
    ],
  },
  {
    title: "数据计算",
    items: [
      {
        id: "help-datacalc-main",
        title: "本页总览",
        zh: "集中提供文件校验、浮点位域、进制/字节序、视频带宽、AES/RSA 等离线计算。所有计算在本机完成；输入内容不需要上传。\n### 操作步骤\n1. 先选数据类型，按文本或 HEX 提供原始字节。\n2. 确认字节序、长度与输出格式，用一组已知样本核对。\n### 排障速查\n结果不一致时检查是否多出空格、换行、前缀或末尾字节。",
        en: "Offline tools for file checksums, floating-point fields, bases/byte order, video bandwidth and AES/RSA. All calculations run locally.\n### Steps\n1. Choose a data type and supply text or raw HEX bytes.\n2. Check byte order, length and format with a known sample.\n### Troubleshooting\nLook for extra whitespace, line endings, prefixes or trailing bytes."
      },
      {
        id: "help-datacalc-checksum",
        title: "文件校验与哈希",
        zh: "选择文件后可计算 CRC32、CRC16、MD5、SHA1、SHA256，并可限定字节范围。CRC 多项式/初值按页面所列标准执行；范围计算不会修改文件。",
        en: "Choose a file to calculate CRC32, CRC16, MD5, SHA1 or SHA256, optionally over a byte range. CRC parameters follow the displayed standard; the file is not modified."
      },
      {
        id: "help-datacalc-float",
        title: "浮点与字节序",
        zh: "在 IEEE754 浮点、整数和二进制位之间转换，支持大小端解释。字节序选错会出现“数值完全不对但位模式正确”，先确认设备端字节序。",
        en: "Convert between IEEE754 floats, integers and bits with endian selection. Wrong endianness produces a correct bit pattern but wrong numeric value."
      },
      {
        id: "help-datacalc-base",
        title: "进制、字节与视频带宽",
        zh: "进制换算和字节序适合协议字段；视频带宽计算根据分辨率、刷新率、色深、色度和 DSC 判断常见接口余量。结果用于估算，不替代硬件时序规范。",
        en: "Base/byte-order tools help decode protocol fields; video bandwidth estimates interface headroom from resolution, refresh, depth, chroma and DSC. It is an estimate, not a timing compliance test."
      },
      {
        id: "help-datacalc-crypto",
        title: "AES / RSA",
        zh: "仅做离线加解密、密钥/填充格式和摘要演示。密钥和明文留在本机；生产环境请使用经过审计的加密库和密钥管理。",
        en: "Offline encryption/decryption, key/padding and digest demonstrations. Keys and plaintext stay local; production systems should use audited crypto libraries and key management."
      },
    ],
  },
  {
    title: "调试",
    items: [
      {
        id: "help-debug-gdb",
        title: "GDB",
        zh: "连接 GDB/MI 会话，查看控制台、变量、线程和调用栈并发送命令。载入 ELF 后断点和源码信息才完整；与固件升级/烧录共享目标芯片，但不会自动同步操作。",
        en: "Connect a GDB/MI session to inspect console, variables, threads and stacks and send commands. ELF loading provides symbols and breakpoints; it shares the target with upgrade/flash but does not automate them."
      },
      {
        id: "help-debug-server",
        title: "GDB Server",
        zh: "启动 OpenOCD、J-Link GDB Server 或 pyOCD，为 GDB 提供调试端口。工具路径和探针来自环境配置；启动失败先看 Server 日志和端口占用。\n### 操作步骤\n1. 先启动 GDB Server，核对探针与目标配置。已有外部服务时可直接使用对应端口。\n2. 启动 GDB，连接该端口，再选同版本的 ELF 或 AXF。载入会写入目标。\n### 排障速查\n连接拒绝时查看 Server 日志和端口占用。断点无效时核对符号文件和优化级别。",
        en: "Start OpenOCD, J-Link GDB Server or pyOCD for GDB. Tool paths/probes come from Environment setup; check server logs and port conflicts on failure.\n### Steps\n1. Start GDB Server and check probe and target settings. An existing external server can be used directly.\n2. Start GDB, connect to the server port and select a matching ELF or AXF. Loading writes to the target.\n### Troubleshooting\nCheck server logs and port conflicts after connection refusal. Verify symbols and optimization if breakpoints fail."
      },
      {
        id: "help-debug-firmware",
        title: "固件与运行控制",
        zh: "载入 ELF 后可以继续、暂停、单步、复位和查看断点。复位策略取决于调试探针；操作会真实改变目标运行状态。",
        en: "Load an ELF to continue, pause, step, reset and inspect breakpoints. Reset behavior depends on the probe; these actions change real target state."
      },
    ],
  },
  {
    title: "设置",
    items: [
      {
        id: "help-settings-general",
        title: "通用",
        zh: "语言、关闭到托盘、开机自启、自动重连与统一输出/日志目录等应用行为。修改立即写入本地偏好；自启依赖系统插件权限。",
        en: "Language, close-to-tray, autostart, auto-reconnect, and shared output/log directory. Changes persist locally; autostart depends on the system plugin."
      },
      {
        id: "help-settings-theme",
        title: "主题与配色",
        zh: "选择暗色 / 亮色 / 跟随系统主题、7 套配色方案、字号、界面放大倍率以及 UI 字体（内置预设、自定义系统字体与实时预览）。UI 字体作用于菜单、对话、表单、占位符、状态和信息面板；代码块、日志、地址与文本编辑器保留等宽字体。",
        en: "Choose Dark / Light / Follow system mode, 7 accent schemes, font size, UI zoom, and UI font (built-in presets, custom system font, and live preview). The UI font applies to menus, chat, forms, placeholders, status and info panels; code, logs, addresses and text editors keep monospace."
      },
      {
        id: "help-settings-shortcuts",
        title: "快捷键",
        zh: "### 配置方式\n- 搜索动作名称、说明或当前组合键。\n- 点键帽后直接按下新组合键；`Esc` 取消，`Backspace / Delete` 停用。\n- 每个动作可以单独恢复，也可以全部恢复默认。\n### 冲突与范围\n同一个组合键只能绑定一个动作，冲突时不会保存。清空传输日志、共享浏览器刷新（`Ctrl+R`）、批量文本差异（`F7 / Shift+F7`）和屏幕全屏（`F11`）只在对应页面生效；应用、帮助、页面导航和 Agent 动作可全局使用。\n### 持久化\n自定义值保存到界面偏好并同步到应用数据目录，升级或切换开发版/正式版后仍会自动恢复。",
        en: "### Configure\n- Search by action name, description or current chord.\n- Click a keycap and press the new chord; `Esc` cancels, `Backspace / Delete` disables.\n- Reset one action or all actions to defaults.\n### Conflicts and scope\nOne chord can run only one action; conflicts are rejected. Clear transfer log, Browser reload (`Ctrl+R`), Batch text diff (`F7 / Shift+F7`), and Screen share fullscreen (`F11`) are page-scoped; application, help, navigation and Agent actions are global.\n### Persistence\nCustom bindings persist in UI preferences and the app data directory across upgrades and dev/release builds."
      },
      {
        id: "help-settings-model",
        title: "模型与供应商",
        zh: "### 添加与管理\n- 支持 16 套常见供应商预设（含 DeepSeek、OpenAI、Anthropic、OpenRouter、Ollama、LM Studio 等）与「从模型目录选择」（基于 `models.dev` 自动填充上下文/输出预算与价格）。\n- API Key 使用 Windows DPAPI 按当前用户加密保存；支持导入/导出配置（不含密钥）及「拉模型列表」「测试」「全部测试」。\n- 高级设置支持峰谷计费、思考强度档位、支持工具/流式开关。\n### 思考强度测试\n「测试真实思考强度」会对每个勾选档位发一次小请求，记录接口可见的 reasoning、首字延迟、出字耗时和 token。隐藏 CoT 的接口显示 0 字只表示未暴露，不代表没有思考。",
        en: "### Setup & management\n- Includes 16 provider presets (DeepSeek, OpenAI, Anthropic, OpenRouter, Ollama, LM Studio, etc.) plus Browse model catalog (`models.dev` auto-fill for context/output budgets and pricing).\n- API keys are encrypted per Windows user via DPAPI. Supports profile import/export (without keys), Fetch models, Test, and Test all.\n- Advanced settings cover peak/off-peak pricing, available reasoning efforts, and tool/streaming switches.\n### Reasoning test\nTest real reasoning efforts sends one small request per selected effort and records visible reasoning, first-token latency, generation time and tokens."
      },
      {
        id: "help-settings-skills",
        title: "技能与指导",
        zh: "### 两层管理\n- 全局指导（`AGENTS.md`）：每轮系统提示都会带上，用于持久的人格、口吻与通用规范（原「常驻技能」已迁至此处）。\n- 全局技能与工作区技能（`.kdock/skills/<名字>/SKILL.md`）：支持启用/停用、导入、新建、编辑以及「转为工作区专属」（自动备份到 `skill-archive`）。停用后不会出现在索引清单，但用户明确点名仍可读取。\n- 自定义斜杠指令：在 `agent/slash/` 放入 `.md` 模板（支持 `{{args}}`），即可在 Agent 输入框用 `/指令名` 触发。",
        en: "### Two-layer management\n- Global guidance (`AGENTS.md`): injected every turn for persona, tone and standing rules (legacy always-on skills migrated here).\n- Global & workspace skills (`.kdock/skills/<name>/SKILL.md`): enable, disable, import, create, edit, or convert to workspace-only (with automatic backup in `skill-archive`). Disabled skills leave the index but remain readable when explicitly named.\n- Custom slash commands: drop `.md` templates (supporting `{{args}}`) into `agent/slash/` to invoke via `/name` in the Agent composer."
      },
      {
        id: "help-settings-tools",
        title: "工具开关",
        zh: "### 分类\n支持按名称搜索，分类包括：通信、工作区与执行、设备与固件、安卓调试、仪器与固件分析、屏幕与图像、中控编排、技能与环境、界面与上下文。\n### 操作与生效\n- 每组可全开/全关，也可逐项切换；核心工具不可关闭。\n- 被禁用的工具既不会注入新会话，也无法通过 `tool_search` / `tool_load` 搜索或调用。",
        en: "### Categories\nSearchable across Communication, Workspace & execution, Devices & firmware, Android debugging, Instruments & firmware analysis, Screen & image, Workflow orchestration, Skills & environment, and UI & context.\n### Usage & enforcement\n- Toggle whole categories or individual tools; core tools cannot be disabled.\n- Disabled tools are excluded from new sessions and blocked from `tool_search`, `tool_load`, and execution."
      },
      {
        id: "help-settings-mcp",
        title: "MCP 管理",
        zh: "添加本地命令或远程 HTTP MCP 服务，配置参数、请求头、启停并测试。MCP 工具会进入 Agent 工具清单，调用同样受审批和输出预算控制。",
        en: "Add local-command or remote HTTP MCP servers, configure arguments/headers, enable/disable and test. MCP tools join the Agent catalog and use the same approvals/output budget."
      },
      {
        id: "help-settings-kb",
        title: "共享浏览器首页",
        zh: "配置浏览器页和 Agent 浏览器共用的默认首页。它只是起始地址；登录态、Cookie 和当前页面由共享 WebView2 维护。",
        en: "Configure the shared default home page for Browser and the Agent browser. It is only a starting URL; login state, cookies and the current page live in the shared WebView2."
      },
      {
        id: "help-settings-netip",
        title: "网络与公网归属",
        zh: "控制公网 IP 归属探测的预算、代理、防抖和重试。界面只显示国家/地区，不保存公网 IP；网络变化事件触发探测。",
        en: "Controls public-IP location budget, proxy, debounce and retries. The UI shows country/region only and does not persist the IP; network events trigger probes."
      },
      {
        id: "help-settings-cache",
        title: "持久化数据与清理",
        zh: "列出偏好、密钥、会话、技能、MCP、工作区等本地数据的路径和大小，可分类删除。删除会重启应用；标记 ⚠ 的类别会丢数据，请先备份。",
        en: "Lists local preferences, keys, sessions, skills, MCP, workspaces and other data with paths and sizes. Deletion restarts the app; ⚠ categories lose data, so back up first."
      },
      {
        id: "help-settings-help",
        title: "帮助入口",
        zh: "从顶部「帮助」菜单选择本页主题，或在分区标题上停留查看说明。默认按 `F1` 可查看焦点所在分区、设置分类或页面的帮助。\n### 操作步骤\n1. 在任意分区标题上停留查看摘要，点击完整说明定位到对应主题。\n2. 按 F1 打开焦点所在分区，用 Alt+← 或 Alt+→ 翻页。\n### 排障速查\n没有命中时清除筛选词，再尝试设备名或协议名。弹窗打开时先返回原控件。",
        en: "Choose a page topic from the Help menu or hover over a section title for a quick tip. By default, `F1` opens help for the focused section, settings category or page.\n### Steps\n1. Hover over a section title for a summary and open full help for details.\n2. Press F1 for the focused section. Use Alt+Left or Alt+Right to change pages.\n### Troubleshooting\nClear the query and try a device or protocol name. Return to the original control after closing a dialog."
      },
      {
        id: "help-settings-about",
        title: "关于与版本",
        zh: "查看当前应用版本与固件包版本、手动「检查更新」、打开本地数据目录，以及浏览内置工具总览。",
        en: "View the app and firmware package versions, manually check for updates, open the local data directory, and browse the built-in tools overview."
      },
    ],
  },
];

export const HELP_TITLE_EN = {
  "原厂 Bootloader 接线与下载模式": "Factory Bootloader wiring and download mode",
  "高频定时与循环发送": "High-frequency and repeated sending",
  "Work with KDock": "Work with KDock",
  "端到端流程": "End-to-end workflows",
  "从设备连接到烧录 / 升级": "From device connection to flashing / firmware upgrade",
  "无线 ADB：配对到投屏 / 文件": "Wireless ADB: pairing to mirroring / files",
  "ELF / BIN 分析到 Agent 协作": "ELF / BIN analysis to Agent collaboration",
  "从采集到定位问题": "From capture to diagnosis",
  "浏览器、MCP 与 Agent 协作": "Browser, MCP and Agent collaboration",
  "快捷键与通用操作": "Shortcuts and common actions",
  "快捷键": "Shortcuts",
  "应用更新": "App updates",
  "输出与日志目录": "Output and log folder",
  "命令沙箱": "Command sandbox",
  "工具发现与加载": "Tool discovery and loading",
  "长期任务与 Windows 调度": "Long-running tasks and Windows scheduling",
  "页面之间怎么联动": "How pages work together",
  "连接与参数": "Connection and parameters",
  "收发区与显示": "Traffic and display",
  "ASCII 交互与命令历史": "ASCII mode and command history",
  "统计": "Statistics",
  "快捷发送": "Quick send",
  "会话日志与回放": "Session log and replay",
  "命令表": "Command table",
  "对话": "Chat",
  "Agent Talk": "Agent Talk",
  "工作区与会话": "Workspaces and sessions",
  "运行概览": "Runtime overview",
  "Agent 信息": "Agent info",
  "上下文成分": "Context breakdown",
  "消息内图表": "In-message charts",
  "技能": "Skills",
  "MCP 服务": "MCP servers",
  "工具、权限与审批": "Tools, permissions and approvals",
  "共享浏览器": "Shared browser",
  "连接与目标": "Connection and target",
  "固件包与来源": "Firmware package and source",
  "升级过程与失败处理": "Upgrade process and failures",
  "烧录工具路径": "Programmer paths",
  "烧录器与目标": "Programmer and target",
  "固件与地址": "Firmware and addresses",
  "命令预览与执行": "Command preview and execution",
  "分析器与输入": "Analyzer and input",
  "生成可分析的 ELF": "Produce an analyzable ELF",
  "全固件 / main / 链路": "Full firmware / main / chain",
  "拓扑整理、搜索与高亮": "Topology, search and highlighting",
  "拉一条链路与返回": "Draw a chain and return",
  "BIN 参数与 ELF 差异": "BIN parameters and ELF differences",
  "分组折叠、筛选与 CFG": "Group collapse, filters and CFG",
  "让 Agent 看这张图": "Let the Agent inspect this graph",
  "连接方式": "Connection mode",
  "目录": "Directories",
  "取回本机": "Pull to PC",
  "发到设备": "Send to device",
  "内置 TFTP 服务端": "Built-in TFTP server",
  "设备与连接状态": "Devices and connection state",
  "无线调试与配对": "Wireless debugging and pairing",
  "投屏与反向控制": "Mirroring and reverse control",
  "文件与截图": "Files and screenshots",
  "APK 安装与卸载": "APK install and uninstall",
  "常用命令": "Common commands",
  "扫描与状态": "Scan and status",
  "安装位置": "Install location",
  "WCH 驱动与烧录通道": "WCH drivers and flashing paths",
  "安装进度与日志": "Install progress and log",
  "一键安装 / 检查 / 重装": "Install / check / reinstall",
  "固件运行结构分析器": "Firmware runtime analyzer",
  "本机 USB 抓包": "Local USB capture",
  "怎么看一行数据": "Reading a capture row",
  "设备管理器": "Device manager",
  "网络抓包": "Network capture",
  "清空与保存": "Clear and save",
  "抓不到数据怎么办": "No capture data",
  "图表": "Chart",
  "通道与颜色": "Channels and colors",
  "与传输/批量文本联动": "Transfer and Batch text integration",
  "中控连接与主连接": "Workflow and main links",
  "节点与选中参数": "Nodes and selected parameters",
  "连线、条件与反馈": "Edges, conditions and feedback",
  "导入、导出与清空": "Import, export and clear",
  "运行、日志与停止": "Run, log and stop",
  "连接与 SCPI": "Connection and SCPI",
  "机器状态": "Instrument state",
  "通道设置": "Channel settings",
  "自动测量": "Automatic measurements",
  "时基、触发与波形": "Timebase, trigger and waveform",
  "原始 SCPI": "Raw SCPI",
  "来源与连接": "Source and connection",
  "画面与性能": "Video and performance",
  "VNC 控制、截屏与 Agent": "VNC control, screenshots and Agent",
  "数据来源与采样": "Sources and sampling",
  "解码器与参数": "Decoders and parameters",
  "视图、测量与光标": "View, measurements and cursors",
  "导入、导出与 Agent": "Import, export and Agent",
  "输入与处理": "Input and processing",
  "逐行发送": "Send line by line",
  "文本比对与转换": "Text comparison and conversion",
  "历史记录": "History",
  "各进制一览": "Base views",
  "表达式与位宽": "Expressions and bit width",
  "32 位控制板": "32-bit control board",
  "与传输联动": "Transfer integration",
  "本页总览": "Page overview",
  "文件校验与哈希": "File checksums and hashes",
  "浮点与字节序": "Floating point and byte order",
  "进制、字节与视频带宽": "Bases, bytes and video bandwidth",
  "AES / RSA": "AES / RSA",
  "GDB": "GDB",
  "GDB Server": "GDB Server",
  "固件与运行控制": "Firmware and execution control",
  "通用": "General",
  "主题与配色": "Theme and accent",
  "模型与供应商": "Models and providers",
  "技能与指导": "Skills and guidance",
  "工具开关": "Tool switches",
  "MCP 管理": "MCP management",
  "共享浏览器首页": "Shared browser home",
  "网络与公网归属": "Network and public-IP location",
  "持久化数据与清理": "Persistent data and cleanup",
  "帮助入口": "Help access",
  "关于与版本": "About and version",
  "讨论室": "Talk",
};
