// ── 环境配置：驱动 / 工具链 的检测与一键安装 ────────────────────────────────
// 设计要点：
//   · 清单是**一个 Rust 常量**（id / 名称 / 类别 / 检测规则 / 安装方式），改一行就能加一个组件；
//   · 检测规则分几类：exe（PATH 或指定目录找可执行文件）、glob（按通配路径扫）、
//     inf（pnputil 里有没有这个驱动）、reg（注册表值，用来读 SEGGER 这种"版本在注册表"的）、
//     ver（跑 --version 拿版本号从输出里抠）；
//   · 安装方式：download（下载到"下载"目录再跑安装器 / MSI）、zip（下载解包到指定目录）、
//     git（git clone，RT-Thread Env 就是这种）、manual（只有官网/下载页，我们不给裸链接）；
//   · 需要提权的（USB 驱动）走 PowerShell 的 -Verb RunAs，会弹 UAC —— 绝不静默装东西；
//   · 扫描是纯本地只读；**下载和安装只在你点了按钮 / agent 走了审批之后才发生**。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Exe,      // 在 PATH 或指定根目录里找可执行文件
    Glob,     // 用通配串扫盘（如 F:\ENV\OpenOCD-*\bin\openocd.exe）
    Inf,      // pnputil /enum-drivers 里有没有这个 .inf
    Reg,      // 注册表值（路径, 值名）
    Device,   // 当前已正常枚举的 USB/PnP 设备（按 Instance ID 或友好名匹配）
    PyOcd,    // 通过 pyOCD 枚举探针（跨厂商、跨 VID/PID）
    Pip,      // `python -m pip show <包名>` 能不能查到（纯库类组件没有自己的 exe）
    #[allow(dead_code)]
    Manual,   // 只能人工确认（例如某个需要登录/授权下载的工具）
}

#[derive(Clone, Copy)]
#[allow(dead_code)]
pub struct Rule {
    pub kind: Kind,
    /// exe: 文件名；glob: 通配串；inf: inf 文件名；reg: 键路径
    pub a: &'static str,
    /// exe: 额外搜索根（留空=只用 PATH）；reg: 值名
    pub b: &'static str,
    /// 跑它取版本用的参数（如 "--version"）；空 = 不取
    pub ver_args: &'static str,
    /// 从版本输出里抠版本号的正则（简单子串优先，空 = 用整行）
    pub ver_match: &'static str,
}

const fn exe(a: &'static str, b: &'static str, ver_args: &'static str, ver_match: &'static str) -> Rule {
    Rule { kind: Kind::Exe, a, b, ver_args, ver_match }
}
const fn glob(a: &'static str, ver_args: &'static str, ver_match: &'static str) -> Rule {
    Rule { kind: Kind::Glob, a, b: "", ver_args, ver_match }
}
const fn inf(a: &'static str) -> Rule {
    Rule { kind: Kind::Inf, a, b: "", ver_args: "", ver_match: "" }
}
const fn reg(a: &'static str, b: &'static str) -> Rule {
    Rule { kind: Kind::Reg, a, b, ver_args: "", ver_match: "" }
}
const fn device(a: &'static str) -> Rule {
    Rule { kind: Kind::Device, a, b: "", ver_args: "", ver_match: "" }
}
const fn pyocd_probe() -> Rule {
    Rule { kind: Kind::PyOcd, a: "", b: "", ver_args: "", ver_match: "" }
}
/// pip 包检测：a = 包名（用 `python -m pip show` 查）
const fn pip(a: &'static str) -> Rule {
    Rule { kind: Kind::Pip, a, b: "", ver_args: "", ver_match: "" }
}

#[derive(Clone, Copy)]
#[allow(dead_code)]   // Download/Zip 先留着：把安装包丢进 drivers\<id>\ 走的是内置那条路，这两个以后接直链用
pub enum Plan {
    /// 下载 → 跑安装器（silent = 传静默参数；elevated = 走 UAC）
    Download { url: &'static str, file: &'static str, args: &'static str, elevated: bool },
    /// 下载 zip → 解压到安装目录
    Zip { url: &'static str, strip: u32 },
    /// 下载单个可执行文件 → 直接放到 <安装目录>\<id>\ 里（绿色小工具，不用装）
    Fetch { url: &'static str, file: &'static str },
    /// 下载一组固件（原名 → 目标名）到 sigrok-cli 的 share\sigrok-firmware（DSLogic 这类）
    FwSet { base: &'static str, files: &'static [(&'static str, &'static str)] },
    /// 装 Python 包（python -m pip install --user --upgrade）
    Pip { packages: &'static str },
    /// cargo install --locked（Rust 写的命令行工具：probe-rs 这类），需要先装 Rust
    Cargo { package: &'static str },
    /// git clone 到安装目录（RT-Thread Env）
    Git { repo: &'static str },
    /// git clone 并递归拉 submodule（LVGL 的 Windows 模拟器工程就是这么组织的：
    /// lvgl / freetype 都在 .gitmodules 里，只 clone 主仓库会得到一个空壳工程）
    GitSub { repo: &'static str },
    /// 走 winget（微软包管理器）：有官方包的直接一键，不用我们猜直链
    Winget { id: &'static str },
    /// 走 winget，但安装器的参数要自己给（`--override`）。
    /// 典型是 VS Build Tools：必须显式指定 C++ 工作负载，否则装完没有 cl.exe / link.exe。
    WingetOverride { id: &'static str, extra: &'static str },
    /// 走 Windows 可选组件（DISM Add-Capability）：OpenSSH 这类系统自带组件的正道
    /// service 非空 = 装完把服务设成自动并启动；post = 装完要补跑的命令
    Capability { cap: &'static str, service: &'static str, post: &'static [&'static str] },
    /// 把调试器接口绑定到 Windows 自带的 WinUSB 驱动：
    /// 生成 INF + 自签名目录 → pnputil 安装。厂商安装包要登录/直链被墙时的通用做法，
    /// 也是 OpenOCD / pyOCD / probe-rs 在 Windows 上认探针所需要的。
    WinUsb { hwids: &'static [&'static str], label: &'static str },
    /// WCH-Link / WCH-LinkE 使用厂商 WDM 驱动。通用 WinUSB 不能替代，
    /// 因此下载官方包并只运行其中的 WCHLinkDrv_WHQL_S.exe。
    WchLink,
    /// DSView 解码引擎：夜间版 sigrok-cli + DSView 自带的 Python 解码器
    /// （只改注册元数据和 matched 适配，解码状态机原样保留）。
    DsView,
    /// 没有可靠的自动下载地址：只给官网，让用户自己装（不猜 URL）
    Manual,
}

pub struct Item {
    pub id: &'static str,
    pub name: &'static str,
    pub kind_cn: &'static str,
    pub desc: &'static str,
    pub url: &'static str,
    /// 首次运行检查里算"必需"的
    pub required: bool,
    /// 有版本概念的才比版本（驱动大多不比）
    pub min_version: Option<&'static str>,
    pub size_mb: f32,
    pub rules: &'static [Rule],
    pub plan: Plan,
}

/// 当前选的安装目录（前端 localStorage 里那份每次扫描/安装都传进来）。
/// 检测规则里写 `%ENVDIR%` 就能指到这儿，于是"用一键安装装完的东西下次一定找得到"。
static ENV_DIR: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

pub fn set_env_dir(p: &str) {
    if let Ok(mut g) = ENV_DIR.lock() {
        *g = p.trim().to_string();
    }
}

pub fn env_dir() -> String {
    let cur = ENV_DIR.lock().map(|g| g.clone()).unwrap_or_default();
    if !cur.trim().is_empty() {
        return cur;
    }
    // 还没人告诉过我们装哪儿（刚开机、前端还没扫过）也得有个像样的答案：
    // 否则 %ENVDIR% 会展开成空串，别的模块（找 plink 之类）就会漏看已经装好的东西
    let d = default_env_dir();
    set_env_dir(&d);
    d
}

/// 默认安装目录：优先 F:\ENV（老用户的老习惯），否则 %USERPROFILE%\KDock\env
pub fn default_env_dir() -> String {
    let f = Path::new("F:\\ENV");
    if f.is_dir() {
        return f.to_string_lossy().to_string();
    }
    Path::new(&std::env::var("USERPROFILE").unwrap_or_default())
        .join("KDock\\env")
        .to_string_lossy()
        .to_string()
}

/// 展开 %VAR%（环境变量 + 我们的 %ENVDIR%）。检测规则里到处都是这种占位。
fn expand_vars(s: &str) -> String {
    let envd = env_dir();
    let mut out = String::with_capacity(s.len());
    let bytes: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '%' {
            if let Some(j) = (i + 1..bytes.len()).find(|&k| bytes[k] == '%') {
                let name: String = bytes[i + 1..j].iter().collect();
                let val = if name.eq_ignore_ascii_case("ENVDIR") {
                    Some(envd.clone())
                } else {
                    std::env::var(&name).ok().or_else(|| std::env::var(name.to_uppercase()).ok())
                };
                if let Some(v) = val {
                    out.push_str(&v);
                    i = j + 1;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

/// 梦源 DSLogic 各型号的固件（下载文件名 → sigrok 期望的文件名）
const DSLOGIC_FW: &[(&str, &str)] = &[
    ("DSLogic50.bin", "dreamsourcelab-dslogic-fpga-5v.fw"),
    ("DSLogic33.bin", "dreamsourcelab-dslogic-fpga-3v3.fw"),
    ("DSLogic.fw", "dreamsourcelab-dslogic-fx2.fw"),
    ("DSLogicPro.bin", "dreamsourcelab-dslogic-pro-fpga.fw"),
    ("DSLogicPro.fw", "dreamsourcelab-dslogic-pro-fx2.fw"),
    ("DSLogicPlus.bin", "dreamsourcelab-dslogic-plus-fpga.fw"),
    ("DSLogicPlus.fw", "dreamsourcelab-dslogic-plus-fx2.fw"),
    ("DSLogicBasic.bin", "dreamsourcelab-dslogic-basic-fpga.fw"),
    ("DSLogicBasic.fw", "dreamsourcelab-dslogic-basic-fx2.fw"),
];

/// 清单。顺序就是界面上的顺序。
pub static ITEMS: &[Item] = &[
    Item {
        id: "ch34x",
        name: "CH34x / CH340 串口驱动",
        kind_cn: "USB 驱动",
        desc: "WCH USB 转串口驱动，支持 CH340、CH341、CH343、CH9102 芯片，用于系统枚举 COM 串口。",
        url: "https://www.wch.cn/downloads/CH341SER_EXE.html",
        required: true,
        min_version: None,
        size_mb: 0.4,
        rules: &[
            inf("ch341ser.inf"), inf("ch341wdm.inf"), inf("ch343ser.inf"), inf("ch343wdm.inf"), inf("ch9102ser.inf"),
            // 驱动安装后 pnputil 不总保留厂商 INF 名，但正常枚举出的 COM 设备名仍能证明驱动可用。
            device("CH34"), device("CH9102"),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "ft2232",
        name: "FTDI FT2232 / D2XX 驱动",
        kind_cn: "USB 驱动",
        desc: "FTDI FT2232H / FT232H 驱动，提供虚拟串口（VCP）与 D2XX 高速数据通道。",
        url: "https://ftdichip.com/drivers/vcp-drivers/",
        required: false,
        min_version: None,
        size_mb: 2.0,
        rules: &[inf("ftdibus.inf"), inf("ftdiport.inf"), device("FT2232"), device("FT232H")],
        plan: Plan::Manual,   // FTDI 直链带防盗链（403），给官网入口
    },
    Item {
        id: "jlink",
        name: "SEGGER J-Link（含 JFlash / GDB Server / RTT）",
        kind_cn: "调试器",
        desc: "SEGGER J-Link 驱动与软件包，包含 JLink、JFlash、GDB Server 与 RTT 工具，用于固件烧录与调试。",
        url: "https://www.segger.com/downloads/jlink/",
        required: false,
        min_version: Some("7.80"),
        size_mb: 120.0,
        rules: &[reg("HKLM\\SOFTWARE\\SEGGER\\J-Link", "Version"), exe("JLink.exe", "C:\\Program Files\\SEGGER;C:\\Program Files (x86)\\SEGGER", "", "")],
        plan: Plan::Winget { id: "NordicSemiconductor.JLink" },
    },
    Item {
        id: "jlink_probe",
        name: "SEGGER J-Link / J-Link OB 探针",
        kind_cn: "调试器",
        desc: "检测已接入的 J-Link / J-Link OB 调试探针（USB VID 1366）及其附带的 CDC 串口。",
        url: "https://www.segger.com/products/debug-probes/j-link/",
        required: false,
        min_version: None,
        size_mb: 0.0,
        rules: &[device("J-Link driver"), device("JLink CDC")],
        plan: Plan::Manual,
    },
    Item {
        id: "cmsis_dap_probe",
        name: "CMSIS-DAP / DAPLink 调试探针",
        kind_cn: "调试器",
        desc: "通过 pyOCD 动态枚举 CMSIS-DAP / DAPLink 调试探针，读取型号、序列号及附带串口。",
        url: "https://pyocd.io/",
        required: false,
        min_version: None,
        size_mb: 0.0,
        rules: &[pyocd_probe(), device("CMSIS-DAP"), device("DAPLink")],
        plan: Plan::Manual,
    },
    Item {
        id: "armgcc",
        name: "GNU Arm Embedded Toolchain（arm-none-eabi-gcc）",
        kind_cn: "工具链",
        desc: "ARM Cortex-M / R 交叉编译工具链，包含 gcc、g++、gdb 与 newlib，用于固件编译与符号调试。",
        url: "https://developer.arm.com/downloads/-/arm-gnu-toolchain-downloads",
        required: false,
        min_version: Some("10.3"),
        size_mb: 130.0,
        rules: &[exe("arm-none-eabi-gcc.exe", "F:\\ENV;I:\\arm_gnc_toolchain;D:\\ENV;C:\\ENV", "--version", "")],
        plan: Plan::Winget { id: "Arm.GnuArmEmbeddedToolchain" },
    },
    Item {
        id: "openocd",
        name: "OpenOCD",
        kind_cn: "调试器",
        desc: "开源片上调试与烧录服务，支持 CMSIS-DAP、ST-Link、J-Link 等多种调试探针。",
        url: "https://openocd.org/",
        required: false,
        min_version: Some("0.11"),
        size_mb: 45.0,
        rules: &[
            exe("openocd.exe", "F:\\ENV;D:\\ENV;C:\\ENV;I:\\ENV", "--version", ""),
            glob("F:\\ENV\\OpenOCD-*\\bin\\openocd.exe", "--version", ""),
        ],
        plan: Plan::Winget { id: "xpack-dev-tools.openocd-xpack" },
    },
    Item {
        id: "pulseview",
        name: "PulseView / sigrok",
        kind_cn: "逻辑分析仪",
        desc: "sigrok 桌面逻辑分析仪软件，用于采集、查看和解码多通道数字波形。",
        url: "https://sigrok.org/wiki/Downloads",
        required: false,
        min_version: None,
        size_mb: 30.0,
        rules: &[glob("*:\\PulseView\\pulseview.exe", "", ""), glob("*:\\Program Files\\PulseView\\pulseview.exe", "", "")],
        plan: Plan::Winget { id: "Sigrok.PulseView" },
    },
    Item {
        id: "sigrok_cli",
        name: "sigrok-cli（逻辑分析仪采集后端）",
        kind_cn: "逻辑分析仪",
        desc: "sigrok 命令行采集工具，为逻辑分析仪页面提供 fx2lafw、Saleae、DSLogic 等硬件采集后端。",
        url: "https://sigrok.org/wiki/Downloads",
        required: false,
        min_version: Some("0.7"),
        size_mb: 40.0,
        rules: &[exe("sigrok-cli.exe", "C:\\Program Files\\sigrok\\sigrok-cli;C:\\Program Files\\sigrok;D:\\ENV;F:\\ENV;I:\\ENV", "--version", "")],
        plan: Plan::Download {
            url: "https://sigrok.org/download/binary/sigrok-cli/sigrok-cli-0.7.2-x86_64-installer.exe",
            file: "sigrok-cli-0.7.2-x86_64-installer.exe",
            args: "/S",
            elevated: true,
        },
    },
    Item {
        id: "dslogic_fw",
        name: "DSLogic 固件",
        kind_cn: "逻辑分析仪",
        desc: "DreamSourceLab DSLogic 系列（Basic / Plus / Pro / U2 / U3）所需的 FX2 固件与 FPGA 位流文件。",
        url: "https://sigrok.org/wiki/DreamSourceLab_DSLogic",
        required: false,
        min_version: None,
        size_mb: 1.5,
        rules: &[glob("C:\\Program Files\\sigrok\\sigrok-cli\\share\\sigrok-firmware\\dreamsourcelab-dslogic-*.fw", "", "")],
        plan: Plan::FwSet {
            base: "https://github.com/DreamSourceLab/DSView/raw/886b847c21c606df3138ce7ad8f8e8c363ee758b/DSView/res",
            files: DSLOGIC_FW,
        },
    },
    Item {
        id: "dslogic_driver",
        name: "DSLogic 逻辑分析仪驱动",
        kind_cn: "USB 驱动",
        desc: "DreamSourceLab DSLogic（VID 2A0E）的 WinUSB 驱动绑定，供 sigrok 与 KDock 采集调用。",
        url: "https://sigrok.org/wiki/DreamSourceLab_DSLogic",
        required: false,
        min_version: None,
        size_mb: 0.1,
        rules: &[
            inf("kdock_dslogic.inf"),
            device("DSLogic"),
            device("VID_2A0E&PID_0020"),
        ],
        plan: Plan::WinUsb {
            label: "DreamSourceLab DSLogic",
            hwids: &[
                "USB\\VID_2A0E&PID_0020",
                "USB\\VID_2A0E&PID_0001",
                "USB\\VID_2A0E&PID_0003",
                "USB\\VID_2A0E&PID_0021",
                "USB\\VID_2A0E&PID_0029",
                "USB\\VID_2A0E&PID_002A",
            ],
        },
    },
    Item {
        id: "dsview_engine",
        name: "DSView 解码引擎",
        kind_cn: "逻辑分析仪",
        desc: "适配 DSLogic 的 sigrok-cli 与 DSView 协议解码器集合，用于硬件采集与协议解析。",
        url: "https://github.com/DreamSourceLab/DSView",
        required: false,
        min_version: None,
        size_mb: 40.0,
        rules: &[exe("sigrok-cli.exe", "%ENVDIR%\\dsview\\sigrok", "--version", "")],
        plan: Plan::DsView,
    },
    Item {
        id: "usbpcap",
        name: "USBPcap（USB 抓包驱动 + 命令行）",
        kind_cn: "USB 驱动",
        desc: "Windows USB 过滤抓包驱动及命令行工具，用于被动捕获控制、批量与中断传输；安装后需重启系统。",
        url: "https://github.com/desowin/usbpcap",
        required: false,
        min_version: Some("1.5"),
        size_mb: 1.0,
        rules: &[
            exe("USBPcapCMD.exe", "C:\\Program Files\\USBPcap;C:\\Program Files (x86)\\USBPcap", "", ""),
            reg("HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\USBPcap", "DisplayVersion"),
        ],
        plan: Plan::Download {
            url: "https://github.com/desowin/usbpcap/releases/download/1.5.4.0/USBPcapSetup-1.5.4.0.exe",
            file: "USBPcapSetup-1.5.4.0.exe",
            args: "/S",
            elevated: true,
        },
    },
    Item {
        id: "rtthread_env",
        name: "RT-Thread Env 工具",
        kind_cn: "运行时",
        desc: "RT-Thread 构建与配置环境，提供 scons、menuconfig 与软件包管理（pkgs）命令。",
        url: "https://github.com/RT-Thread/env",
        required: false,
        min_version: None,
        size_mb: 20.0,
        rules: &[
            glob("*:\\RT-ThreadStudio\\platform\\env_released\\*\\env.exe", "", ""),
            glob("*:\\RT-ThreadStudio\\platform\\env_released\\env\\env.bat", "", ""),
            exe("env.exe", "C:\\RT-ThreadEnv;D:\\ENV;F:\\ENV;I:\\RT-ThreadStudio\\platform\\env_released\\env", "", ""),
        ],
        plan: Plan::Git { repo: "https://github.com/RT-Thread/env.git" },
    },
    Item {
        id: "stlink",
        name: "ST-Link USB 驱动",
        kind_cn: "USB 驱动",
        desc: "ST-Link / V2-1 / V3 调试器的 WinUSB 驱动，供 OpenOCD、pyOCD 与 probe-rs 访问探针。",
        url: "https://www.st.com/en/development-tools/stsw-link009.html",
        required: false,
        min_version: None,
        size_mb: 1.0,
        rules: &[
            inf("stlink_dbg_winusb.inf"),
            inf("stlink_bridge_winusb.inf"),
            device("STM32 STLink"),
            device("ST-Link"),
            device("VID_0483&PID_3748"),
        ],
        plan: Plan::WinUsb {
            label: "ST-Link Debug",
            hwids: &[
                "USB\\VID_0483&PID_3748",
                "USB\\VID_0483&PID_3744",
                "USB\\VID_0483&PID_374B&MI_00",
                "USB\\VID_0483&PID_374E&MI_00",
                "USB\\VID_0483&PID_374F&MI_00",
                "USB\\VID_0483&PID_3752&MI_00",
                "USB\\VID_0483&PID_3753&MI_00",
                "USB\\VID_0483&PID_3754&MI_00",
                "USB\\VID_0483&PID_3757&MI_00",
            ],
        },
    },
    Item {
        id: "zadig",
        name: "Zadig（WinUSB 驱动工具）",
        kind_cn: "USB 驱动",
        desc: "通用 USB 驱动绑定工具，用于将 FX2 / fx2lafw 等设备接口切换为 WinUSB 或 libusb 驱动。",
        url: "https://zadig.akeo.ie/",
        required: false,
        min_version: None,
        size_mb: 6.0,
        rules: &[glob("*:\\Downloads\\zadig*.exe", "", ""), glob("*:\\zadig*\\zadig*.exe", "", "")],
        plan: Plan::Winget { id: "akeo.ie.Zadig" },
    },
    // ── 外部命令行与服务程序 ──
    Item {
        id: "adb",
        name: "Android Platform Tools（adb）",
        kind_cn: "安卓",
        desc: "Android 官方命令行工具（含 adb 与 fastboot），提供设备连接、Shell、文件传输与 APK 管理。",
        url: "https://developer.android.com/tools/releases/platform-tools",
        required: false,
        min_version: None,
        size_mb: 6.0,
        rules: &[
            exe("adb.exe", "%ENVDIR%\\adb;%ENVDIR%;%LOCALAPPDATA%\\Android\\Sdk\\platform-tools;%USERPROFILE%\\platform-tools;%USERPROFILE%\\AppData\\Local\\Android\\Sdk\\platform-tools;C:\\platform-tools;D:\\platform-tools;C:\\Android\\platform-tools", "version", ""),
            glob("%ENVDIR%\\adb\\adb.exe", "version", ""),
        ],
        plan: Plan::Zip { url: "https://dl.google.com/android/repository/platform-tools-latest-windows.zip", strip: 1 },
    },
    Item {
        id: "scrcpy",
        name: "scrcpy（安卓投屏与控制）",
        kind_cn: "安卓",
        desc: "基于 adb 的 Android 屏幕投射与键鼠控制工具，供安卓 ADB 页面启动外置投屏。",
        url: "https://github.com/Genymobile/scrcpy/releases",
        required: false,
        min_version: None,
        size_mb: 60.0,
        rules: &[
            exe("scrcpy.exe", "%ENVDIR%\\scrcpy;%ENVDIR%;%USERPROFILE%\\scrcpy;%LOCALAPPDATA%\\scrcpy;C:\\scrcpy;D:\\scrcpy;E:\\scrcpy", "--version", ""),
            glob("%ENVDIR%\\scrcpy\\scrcpy.exe", "--version", ""),
        ],
        plan: Plan::Zip { url: "https://github.com/Genymobile/scrcpy/releases/download/v5.0.1/scrcpy-win64-v5.0.1.zip", strip: 1 },
    },
    Item {
        id: "ffmpeg",
        name: "FFmpeg（H.264 / RTSP / RTMP 解码）",
        kind_cn: "音视频",
        desc: "音视频编解码与拉流命令行工具，为屏幕共享页面提供 RTSP、RTMP 与 H.264 裸流解码。",
        url: "https://www.gyan.dev/ffmpeg/builds/",
        required: false,
        min_version: None,
        size_mb: 95.0,
        rules: &[
            exe("ffmpeg.exe", "%ENVDIR%\\ffmpeg;%ENVDIR%;%USERPROFILE%\\ffmpeg;C:\\ffmpeg;C:\\ffmpeg\\bin;D:\\ffmpeg;D:\\ffmpeg\\bin;E:\\ffmpeg\\bin;%LOCALAPPDATA%\\Microsoft\\WinGet\\Links", "-version", ""),
            glob("%ENVDIR%\\ffmpeg\\bin\\ffmpeg.exe", "-version", ""),
            glob("%ENVDIR%\\ffmpeg*\\bin\\ffmpeg.exe", "-version", ""),
        ],
        plan: Plan::Zip { url: "https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-lgpl.zip", strip: 1 },
    },
    Item {
        id: "tftpd",
        name: "Tftpd64（TFTP 服务端）",
        kind_cn: "网络服务",
        desc: "独立 TFTP / DHCP / SNTP 服务工具，提供多网卡绑定与服务端日志等扩展功能。",
        url: "https://pjo2.github.io/tftpd64/",
        required: false,
        min_version: None,
        size_mb: 2.0,
        rules: &[
            exe("tftpd64.exe", "C:\\Program Files\\Tftpd64;C:\\Program Files (x86)\\Tftpd64;C:\\Tftpd64;D:\\Tftpd64;E:\\Tftpd64;%ENVDIR%\\tftpd", "", ""),
            exe("tftpd32.exe", "C:\\Program Files\\Tftpd64;C:\\Program Files (x86)\\Tftpd64;C:\\Tftpd64;D:\\Tftpd64;E:\\Tftpd64;%ENVDIR%\\tftpd", "", ""),
            glob("*:\\Tftpd64\\tftpd64.exe", "", ""),
        ],
        plan: Plan::Download {
            url: "https://github.com/PJO2/tftpd64/releases/download/v4.70/Tftpd64_Installer_v4.70.exe",
            file: "Tftpd64_Installer_v4.70.exe",
            args: "/S",
            elevated: true,
        },
    },
    Item {
        id: "ssh",
        name: "OpenSSH 客户端（ssh / scp / sftp）",
        kind_cn: "网络服务",
        desc: "Windows OpenSSH 客户端组件，提供 ssh、scp 与 sftp 命令，供传输页及编排 SSH 步骤调用。",
        url: "https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[
            exe("ssh.exe", "C:\\Windows\\System32\\OpenSSH;%ProgramFiles%\\OpenSSH;%ENVDIR%\\openssh", "-V", "OpenSSH_for_Windows_"),
            glob("C:\\Windows\\System32\\OpenSSH\\ssh.exe", "", ""),
        ],
        plan: Plan::Capability { cap: "OpenSSH.Client~~~~0.0.1.0", service: "", post: &[] },
    },
    Item {
        id: "plink",
        name: "PuTTY plink（SSH 命令行客户端）",
        kind_cn: "网络服务",
        desc: "PuTTY 命令行 SSH 客户端，支持非交互管道传入密码，供传输页密码方式 SSH 登录调用。",
        url: "https://www.putty.org/",
        required: false,
        min_version: None,
        size_mb: 1.0,
        rules: &[
            exe("plink.exe", "%ENVDIR%\\plink;%ProgramFiles%\\PuTTY;%ProgramFiles(x86)%\\PuTTY;%ENVDIR%\\putty", "-V", "Release"),
            glob("%ENVDIR%\\plink\\plink.exe", "", ""),
        ],
        plan: Plan::Fetch { url: "https://the.earth.li/~sgtatham/putty/latest/w64/plink.exe", file: "plink.exe" },
    },
    Item {
        id: "sshd",
        name: "OpenSSH 服务端（sshd）",
        kind_cn: "网络服务",
        desc: "Windows OpenSSH 服务端组件，使本机支持外部设备通过 SSH / SCP / SFTP 连接与传文件。",
        url: "https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[
            glob("C:\\Windows\\System32\\OpenSSH\\sshd.exe", "", ""),
            exe("sshd.exe", "C:\\Windows\\System32\\OpenSSH;%ProgramFiles%\\OpenSSH", "", ""),
        ],
        plan: Plan::Capability {
            cap: "OpenSSH.Server~~~~0.0.1.0",
            service: "sshd",
            post: &["ssh-keygen -A"],
        },
    },
    // ── USB 转串口 / 桥接芯片驱动 ──
    Item {
        id: "cp210x",
        name: "Silicon Labs CP210x 串口驱动",
        kind_cn: "USB 驱动",
        desc: "Silicon Labs USB 转串口驱动，支持 CP2102、CP2104、CP2105、CP2108 系列芯片。",
        url: "https://www.silabs.com/developers/usb-to-uart-bridge-vcp-drivers",
        required: false,
        min_version: None,
        size_mb: 12.0,
        rules: &[inf("silabser.inf"), device("CP210")],
        plan: Plan::Manual,
    },
    Item {
        id: "pl2303",
        name: "Prolific PL2303 串口驱动",
        kind_cn: "USB 驱动",
        desc: "Prolific PL2303 系列 USB 转串口驱动；部分早期芯片版本需使用对应旧版驱动包。",
        url: "https://www.prolific.com.tw/US/ShowProduct.aspx?p_id=225&pcid=41",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[inf("ser2pl.inf"), inf("ser2pl64.inf"), device("PL2303")],
        plan: Plan::Manual,
    },
    Item {
        id: "mcp2200",
        name: "Microchip MCP2200 / MCP2221 驱动",
        kind_cn: "USB 驱动",
        desc: "Microchip MCP2200 / MCP2221 桥接芯片官方 CDC 驱动，支持 USB 转串口、GPIO 与 I2C。",
        url: "https://www.microchip.com/en-us/product/MCP2200",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[inf("mchpcdc.inf"), device("MCP2200"), device("MCP2221")],
        plan: Plan::Manual,
    },
    Item {
        id: "cyserial",
        name: "Infineon / Cypress USB-Serial 驱动",
        kind_cn: "USB 驱动",
        desc: "CY7C65211 / CY7C65215 USB 桥接芯片驱动，支持串口、GPIO、I2C 与 SPI 接口。",
        url: "https://www.infineon.com/cms/en/product/universal-serial-bus/usb-serial-bridge-controller/",
        required: false,
        min_version: None,
        size_mb: 10.0,
        rules: &[inf("cyusbserial.inf"), device("CY7C6521")],
        plan: Plan::Manual,
    },
    Item {
        id: "infineon_das",
        name: "Infineon TriBoard / DAS JDS",
        kind_cn: "调试器",
        desc: "AURIX TC3xx TriBoard 板载 DAS JDS 调试与串口驱动，提供 Debug 与 COM 双接口。",
        url: "https://www.infineon.com/design-resources/platforms/aurix-software-tools/aurix-tools/tas",
        required: false,
        min_version: None,
        size_mb: 40.0,
        rules: &[device("Infineon DAS JDS")],
        plan: Plan::Manual,
    },
    // ── 调试探针 ──
    Item {
        id: "wchlink",
        name: "WCH-Link / WCH-LinkE 驱动",
        kind_cn: "调试器",
        desc: "沁恒 WCH-Link / WCH-LinkE 调试接口（MI_00）官方 WDM 驱动；串口接口（MI_01）沿用系统 usbser。",
        url: "https://www.wch.cn/downloads/WCH-LinkUtility_ZIP.html",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[
            inf("wchlink.inf"),
            inf("wchlinke.inf"),
            inf("wchlinkwdm.inf"),
            device("WCH CMSIS-DAP"),
            device("WCH-LinkRV"),
            device("WCH-Link"),
        ],
        plan: Plan::WchLink,
    },
    Item {
        id: "wlink",
        name: "wlink（WCH-Link 命令行烧录）",
        kind_cn: "调试器",
        desc: "沁恒 CH32V / CH57x / CH58x / CH59x 命令行烧录工具，支持 hex、elf、bin 镜像烧录。",
        url: "https://github.com/ch32-rs/wlink/releases",
        required: false,
        min_version: None,
        size_mb: 1.0,
        rules: &[
            exe("wlink.exe", "%ENVDIR%\\wlink;%ENVDIR%;C:\\wlink;D:\\wlink", "--version", ""),
            glob("%ENVDIR%\\wlink\\wlink.exe", "--version", ""),
        ],
        plan: Plan::Zip {
            url: "https://github.com/ch32-rs/wlink/releases/download/v0.1.2/wlink-v0.1.2-win-x64.zip",
            strip: 1,
        },
    },
    Item {
        id: "xds110",
        name: "TI XDS110 / XDS100 驱动",
        kind_cn: "调试器",
        desc: "TI XDS110 / XDS100 调试探针驱动，适用于 MSP430、C2000 与 Sitara 系列器件。",
        url: "https://www.ti.com/tool/CCSTUDIO",
        required: false,
        min_version: None,
        size_mb: 20.0,
        rules: &[inf("xds110usb.inf"), inf("xds110port.inf")],
        plan: Plan::Manual,
    },
    // ── 工具链 / 构建 / 脚本 ──
    Item {
        id: "python",
        name: "Python 3",
        kind_cn: "构建",
        desc: "Python 3 运行环境，为 pyOCD、esptool、pyserial 等脚本和工具提供依赖。",
        url: "https://www.python.org/downloads/windows/",
        required: false,
        min_version: Some("3.8"),
        size_mb: 30.0,
        rules: &[exe("python.exe", "", "--version", "")],
        plan: Plan::Winget { id: "Python.Python.3.12" },
    },
    Item {
        id: "git",
        name: "Git",
        kind_cn: "构建",
        desc: "分布式版本控制工具，用于代码仓库管理、SDK 子模块拉取与 RT-Thread Env 软件包同步。",
        url: "https://git-scm.com/download/win",
        required: false,
        min_version: Some("2.30"),
        size_mb: 60.0,
        rules: &[exe("git.exe", "", "--version", "")],
        plan: Plan::Winget { id: "Git.Git" },
    },
    Item {
        id: "cmake",
        name: "CMake",
        kind_cn: "构建",
        desc: "跨平台构建配置工具，用于生成 Ninja 或 Make 构建文件，适用于 STM32Cube、ESP-IDF 与 Zephyr 工程。",
        url: "https://cmake.org/download/",
        required: false,
        min_version: Some("3.20"),
        size_mb: 60.0,
        rules: &[exe("cmake.exe", "C:\\Program Files\\CMake\\bin;D:\\ENV;F:\\ENV", "--version", "")],
        plan: Plan::Winget { id: "Kitware.CMake" },
    },
    Item {
        id: "ninja",
        name: "Ninja",
        kind_cn: "构建",
        desc: "轻量级并行构建执行引擎，通常配合 CMake 或 Meson 执行编译任务。",
        url: "https://ninja-build.org/",
        required: false,
        min_version: Some("1.10"),
        size_mb: 5.0,
        rules: &[exe("ninja.exe", "C:\\Program Files\\Ninja;D:\\ENV;F:\\ENV", "--version", "")],
        plan: Plan::Winget { id: "Ninja-build.Ninja" },
    },
    Item {
        id: "meson",
        name: "Meson",
        kind_cn: "构建",
        desc: "构建配置系统，用于生成 Ninja 构建文件，适用于部分开源 BSP 与底层库工程。",
        url: "https://mesonbuild.com/",
        required: false,
        min_version: Some("0.60"),
        size_mb: 10.0,
        rules: &[exe("meson.exe", "", "--version", "")],
        plan: Plan::Winget { id: "mesonbuild.meson" },
    },
    Item {
        id: "llvm",
        name: "LLVM / Clang + lld",
        kind_cn: "工具链",
        desc: "C/C++ 编译器与 lld 链接器套件，支持 ARM、RISC-V 等交叉编译目标。",
        url: "https://llvm.org/",
        required: false,
        min_version: Some("15"),
        size_mb: 900.0,
        rules: &[exe("clang.exe", "C:\\Program Files\\LLVM\\bin;D:\\ENV;F:\\ENV", "--version", "")],
        plan: Plan::Winget { id: "LLVM.LLVM" },
    },
    Item {
        id: "openssl",
        name: "OpenSSL",
        kind_cn: "构建",
        desc: "密码学命令行工具，用于密钥生成、证书管理、摘要计算、固件签名与 TLS 调试。",
        url: "https://slproweb.com/products/Win32OpenSSL.html",
        required: false,
        min_version: Some("1.1"),
        size_mb: 30.0,
        rules: &[exe("openssl.exe", "C:\\Program Files\\OpenSSL-Win64\\bin;D:\\ENV;F:\\ENV", "version", "")],
        plan: Plan::Winget { id: "ShiningLight.OpenSSL.Light" },
    },
    Item {
        id: "qemu",
        name: "QEMU",
        kind_cn: "运行时",
        desc: "开源硬件模拟器，用于无硬件环境下运行 ARM / RISC-V Linux 与 U-Boot 镜像。",
        url: "https://www.qemu.org/download/#windows",
        required: false,
        min_version: Some("6.0"),
        size_mb: 200.0,
        rules: &[exe("qemu-system-x86_64.exe", "C:\\Program Files\\qemu", "--version", "")],
        plan: Plan::Winget { id: "SoftwareFreedomConservancy.QEMU" },
    },
    Item {
        id: "renode",
        name: "Renode",
        kind_cn: "运行时",
        desc: "板级硬件仿真框架，支持 CPU、外设与网络联合仿真及自动化测试。",
        url: "https://renode.io/",
        required: false,
        min_version: None,
        size_mb: 120.0,
        rules: &[exe("Renode.exe", "C:\\Program Files\\Renode", "", "")],
        plan: Plan::Winget { id: "Renode.Renode" },
    },
    Item {
        id: "dtc",
        name: "Device Tree Compiler（dtc）",
        kind_cn: "构建",
        desc: "设备树编译器，用于 Linux BSP 与 U-Boot 中 .dts 源文件与 .dtb 二进制文件的相互转换。",
        url: "https://git.kernel.org/pub/scm/utils/dtc/dtc.git",
        required: false,
        min_version: None,
        size_mb: 2.0,
        rules: &[exe("dtc.exe", "", "--version", "")],
        plan: Plan::Winget { id: "oss-winget.dtc" },
    },
    Item {
        id: "usbdk",
        name: "UsbDk Runtime",
        kind_cn: "USB 驱动",
        desc: "Windows USB 设备访问与重定向运行时，供 USB 抓包与虚拟化工具调用。",
        url: "https://github.com/daynix/UsbDk",
        required: false,
        min_version: None,
        size_mb: 5.0,
        rules: &[inf("usbdk.inf")],
        plan: Plan::Winget { id: "daynix.UsbDk" },
    },
    // ── 网络 / 协议 ──
    Item {
        id: "wireshark",
        name: "Wireshark",
        kind_cn: "网络",
        desc: "多协议抓包与分析软件，支持以太网、USB、BLE 与 CAN 报文解析。",
        url: "https://www.wireshark.org/download.html",
        required: false,
        min_version: None,
        size_mb: 90.0,
        rules: &[exe("Wireshark.exe", "C:\\Program Files\\Wireshark;C:\\Program Files (x86)\\Wireshark;F:\\wireshark;D:\\wireshark;E:\\wireshark", "", "")],
        plan: Plan::Winget { id: "WiresharkFoundation.Wireshark" },
    },
    Item {
        id: "tshark",
        name: "tshark（Wireshark 命令行 + Npcap）",
        kind_cn: "网络",
        desc: "Wireshark 命令行抓包工具（含 Npcap 驱动），为监听页面的网络抓包功能提供后端。",
        url: "https://www.wireshark.org/download.html",
        required: false,
        min_version: Some("4.0"),
        size_mb: 90.0,
        rules: &[exe("tshark.exe", "C:\\Program Files\\Wireshark;C:\\Program Files (x86)\\Wireshark;F:\\wireshark;D:\\wireshark;E:\\wireshark", "-v", "")],
        plan: Plan::Winget { id: "WiresharkFoundation.Wireshark" },
    },
    Item {
        id: "mobaxterm",
        name: "MobaXterm",
        kind_cn: "网络",
        desc: "集成终端工具，提供 SSH、串口、SFTP 与 X11 转发功能。",
        url: "https://mobaxterm.mobatek.net/download.html",
        required: false,
        min_version: None,
        size_mb: 30.0,
        rules: &[glob("*:\\Program Files\\Mobatek\\MobaXterm\\MobaXterm.exe", "", "")],
        plan: Plan::Winget { id: "Mobatek.MobaXterm" },
    },
    // ── 烧录 / 调试 CLI ──
    Item {
        id: "pyocd",
        name: "DAPLink / CMSIS-DAP（pyOCD）",
        kind_cn: "烧录",
        desc: "基于 Python 的调试与烧录命令行工具，支持 DAPLink、CMSIS-DAP、ST-Link 与 J-Link 探针。",
        url: "https://pyocd.io/",
        required: false,
        min_version: None,
        size_mb: 15.0,
        rules: &[
            exe("pyocd.exe", "", "--version", ""),
            glob("*:\\Users\\*\\AppData\\Roaming\\Python\\Python3*\\Scripts\\pyocd.exe", "", ""),
        ],
        plan: Plan::Pip { packages: "pyocd" },
    },
    Item {
        id: "stm32cubeprog",
        name: "STM32CubeProgrammer（ST-Link / USB DFU / UART ROM）",
        kind_cn: "烧录",
        desc: "ST 官方烧录命令行工具，支持 ST-Link 烧录以及 STM32 系统 Bootloader 的 USB DFU 与 UART 烧录。",
        url: "https://www.st.com/en/development-tools/stm32cubeprog.html",
        required: false,
        min_version: None,
        size_mb: 250.0,
        rules: &[
            exe("STM32_Programmer_CLI.exe", "C:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin;C:\\Program Files (x86)\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin;%ENVDIR%\\STM32CubeProgrammer\\bin;D:\\STM32CubeProgrammer\\bin", "--version", "STM32CubeProgrammer"),
            glob("C:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe", "--version", "STM32CubeProgrammer"),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "esptool",
        name: "esptool（ESP32 烧录）",
        kind_cn: "烧录",
        desc: "乐鑫官方命令行烧录工具，支持 ESP32 / ESP8266 固件烧录、Flash 读写、擦除与芯片信息读取（依赖 Python）。",
        url: "https://docs.espressif.com/projects/esptool/",
        required: false,
        min_version: None,
        size_mb: 10.0,
        rules: &[
            exe("esptool.exe", "", "version", ""),
            glob("*:\\Users\\*\\AppData\\Roaming\\Python\\Python3*\\Scripts\\esptool.exe", "", ""),
        ],
        plan: Plan::Pip { packages: "esptool" },
    },
    Item {
        id: "esp_idf",
        name: "ESP-IDF（安装管理器）",
        kind_cn: "工具链",
        desc: "乐鑫官方 ESP-IDF 环境管理命令行工具，用于安装交叉工具链、拉取 SDK 及切换版本。",
        url: "https://docs.espressif.com/projects/esp-idf/",
        required: false,
        min_version: None,
        size_mb: 40.0,
        rules: &[exe("eim.exe", "", "--version", "")],
        plan: Plan::Winget { id: "Espressif.EIM-CLI" },
    },
    // ── 蓝牙 / BLE ──
    Item {
        id: "nrfutil",
        name: "nRF Util（Nordic CLI）",
        kind_cn: "蓝牙",
        desc: "Nordic 命令行工具，支持 nRF 系列固件烧录、DFU 打包与 BLE 设备调试。",
        url: "https://www.nordicsemi.com/Products/Development-tools/nRF-Util",
        required: false,
        min_version: None,
        size_mb: 30.0,
        rules: &[exe("nrfutil.exe", "", "--version", "")],
        plan: Plan::Winget { id: "NordicSemiconductor.nrfutil" },
    },
    Item {
        id: "nrf_connect",
        name: "nRF Connect for Desktop（BLE 调试）",
        kind_cn: "蓝牙",
        desc: "Nordic 桌面调试套件，支持 BLE 广播扫描、GATT 特征值读写、RSSI 监测与抓包分析。",
        url: "https://www.nordicsemi.com/Products/Development-tools/nRF-Connect-for-Desktop",
        required: false,
        min_version: None,
        size_mb: 250.0,
        rules: &[
            glob("*:\\Program Files\\Nordic Semiconductor\\nRF Connect for Desktop\\*\\nRF Connect for Desktop.exe", "", ""),
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\nrfconnect\\*\\nRF Connect for Desktop.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    // ── Rust 工具链 ──
    Item {
        id: "rustup",
        name: "Rust 工具链（rustup + cargo）",
        kind_cn: "工具链",
        desc: "Rust 工具链与包管理器，用于安装交叉编译目标（如 Cortex-M / RISC-V）及构建嵌入式 Rust 工程。",
        url: "https://rustup.rs/",
        required: false,
        min_version: None,
        size_mb: 500.0,
        rules: &[
            exe("cargo.exe", "", "--version", ""),
            glob("%USERPROFILE%\\.cargo\\bin\\cargo.exe", "--version", ""),
        ],
        plan: Plan::Winget { id: "Rustlang.Rustup" },
    },
    Item {
        id: "msvc_buildtools",
        name: "MSVC 生成工具（Visual Studio Build Tools 2022）",
        kind_cn: "工具链",
        desc: "Microsoft C/C++ 编译器与链接器（cl.exe / link.exe），供 MSVC 目标 Rust 工程与 CMake 项目构建使用。",
        url: "https://visualstudio.microsoft.com/downloads/",
        required: false,
        min_version: None,
        size_mb: 2500.0,
        rules: &[
            glob("*:\\Program Files*\\Microsoft Visual Studio\\2022\\*\\VC\\Tools\\MSVC\\*\\bin\\Hostx64\\x64\\cl.exe", "", ""),
            glob("*:\\Program Files*\\Microsoft Visual Studio\\2022\\*\\VC\\Tools\\MSVC\\*\\bin\\Hostx86\\x64\\cl.exe", "", ""),
        ],
        // 必须显式带 VCTools 工作负载，否则装完只有空壳、没有 cl.exe
        plan: Plan::WingetOverride {
            id: "Microsoft.VisualStudio.2022.BuildTools",
            extra: "--quiet --wait --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended",
        },
    },
    Item {
        id: "probe_rs",
        name: "probe-rs（嵌入式 Rust 烧录 / 调试）",
        kind_cn: "烧录",
        desc: "嵌入式烧录与调试命令行工具，支持 ELF 烧录、RTT 日志与 GDB Server，兼容 CMSIS-DAP、J-Link、ST-Link 与 ESP32。",
        url: "https://probe.rs/",
        required: false,
        min_version: None,
        size_mb: 80.0,
        rules: &[
            exe("probe-rs.exe", "", "--version", ""),
            glob("%USERPROFILE%\\.cargo\\bin\\probe-rs.exe", "--version", ""),
        ],
        plan: Plan::Cargo { package: "probe-rs-tools" },
    },
    // ── 嵌入式 GUI ──
    Item {
        id: "lvgl",
        name: "LVGL（含 Windows 模拟器工程）",
        kind_cn: "GUI",
        desc: "开源嵌入式图形库及 Windows 模拟器工程（lv_port_win_visual_studio），用于在 PC 端编译预览界面。",
        url: "https://lvgl.io/",
        required: false,
        min_version: None,
        size_mb: 60.0,
        rules: &[
            glob("%ENVDIR%\\lvgl\\*.sln", "", ""),
            glob("%ENVDIR%\\lvgl\\*.slnx", "", ""),
            glob("%ENVDIR%\\lvgl\\LvglPlatform\\lvgl\\lvgl.h", "", ""),
        ],
        plan: Plan::GitSub { repo: "https://github.com/lvgl/lv_port_win_visual_studio.git" },
    },
    Item {
        id: "squareline",
        name: "SquareLine Studio（LVGL 可视化设计器）",
        kind_cn: "GUI",
        desc: "LVGL 可视化界面设计工具，支持拖拽布局并导出 C 源码（需官网账号下载）。",
        url: "https://squareline.io/downloads",
        required: false,
        min_version: None,
        size_mb: 200.0,
        rules: &[
            glob("*:\\Program Files\\SquareLine Studio*\\SquareLine Studio.exe", "", ""),
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\SquareLine Studio*\\SquareLine Studio.exe", "", ""),
            glob("*:\\Users\\*\\AppData\\Local\\squareline*\\SquareLine Studio.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "appwizard",
        name: "SEGGER AppWizard（emWin 界面设计器）",
        kind_cn: "GUI",
        desc: "SEGGER emWin 官方可视化界面设计工具，用于图形界面编排与代码生成（需官网获取）。",
        url: "https://www.segger.com/products/user-interface/emwin/",
        required: false,
        min_version: None,
        size_mb: 300.0,
        rules: &[
            glob("*:\\Program Files\\SEGGER\\AppWizard*\\AppWizard.exe", "", ""),
            glob("*:\\Program Files (x86)\\SEGGER\\AppWizard*\\AppWizard.exe", "", ""),
            glob("*:\\Program Files\\SEGGER\\emWin*\\AppWizard.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "touchgfx",
        name: "TouchGFX Designer（ST 图形框架）",
        kind_cn: "GUI",
        desc: "ST 图形框架与界面设计工具，适用于带 LTDC / Chrom-ART 硬件加速的 STM32 器件（需 ST 账号获取）。",
        url: "https://www.st.com/en/development-tools/touchgfxdesigner.html",
        required: false,
        min_version: None,
        size_mb: 400.0,
        rules: &[
            glob("*:\\Program Files\\TouchGFX*\\TouchGFX Designer.exe", "", ""),
            glob("*:\\ST\\*TouchGFX*\\TouchGFX Designer.exe", "", ""),
            glob("*:\\Users\\*\\STM32Cube\\*TouchGFX*\\TouchGFX Designer.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "gui_guider",
        name: "NXP GUI Guider（LVGL 设计器）",
        kind_cn: "GUI",
        desc: "NXP 提供的 LVGL 图形界面设计工具，支持界面预览与多平台 LVGL 代码导出（需 NXP 账号下载）。",
        url: "https://www.nxp.com/design/design-center/software/development-software/gui-guider:GUI-GUIDER",
        required: false,
        min_version: None,
        size_mb: 600.0,
        rules: &[
            glob("*:\\NXP\\GUI Guider*\\GUI Guider.exe", "", ""),
            glob("*:\\Program Files\\NXP\\GUI Guider*\\GUI Guider.exe", "", ""),
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\GUI Guider*\\GUI Guider.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    // ── MQTT / 物联网协议 ──
    Item {
        id: "mosquitto",
        name: "Eclipse Mosquitto（MQTT Broker）",
        kind_cn: "MQTT",
        desc: "轻量级开源 MQTT 消息代理服务，用于在本地搭建 MQTT 测试与联调环境。",
        url: "https://mosquitto.org/download/",
        required: false,
        min_version: None,
        size_mb: 15.0,
        rules: &[
            exe("mosquitto.exe", "C:\\Program Files\\mosquitto;F:\\ENV;D:\\ENV", "-h", ""),
            glob("*:\\Program Files\\mosquitto\\mosquitto.exe", "-h", ""),
        ],
        plan: Plan::Winget { id: "EclipseFoundation.Mosquitto" },
    },
    Item {
        id: "mqttx",
        name: "MQTTX（MQTT 5.0 客户端）",
        kind_cn: "MQTT",
        desc: "跨平台 MQTT 桌面客户端，支持多连接管理、主题订阅发布及 MQTT 5.0 协议属性。",
        url: "https://mqttx.app/",
        required: false,
        min_version: None,
        size_mb: 150.0,
        rules: &[
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\MQTTX\\MQTTX.exe", "", ""),
            glob("*:\\Program Files\\MQTTX\\MQTTX.exe", "", ""),
        ],
        plan: Plan::Winget { id: "EMQ.MQTTX" },
    },
    Item {
        id: "mqtt_explorer",
        name: "MQTT Explorer（MQTT 拓扑浏览）",
        kind_cn: "MQTT",
        desc: "树形结构 MQTT 浏览客户端，用于按主题层级查看消息内容、历史变化与发布调试。",
        url: "https://mqtt-explorer.com/",
        required: false,
        min_version: None,
        size_mb: 120.0,
        rules: &[
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\MQTT Explorer\\MQTT Explorer.exe", "", ""),
            glob("*:\\Program Files\\MQTT Explorer\\MQTT Explorer.exe", "", ""),
        ],
        plan: Plan::Winget { id: "thomasnordquist.MQTT-Explorer" },
    },
    Item {
        id: "paho_mqtt",
        name: "paho-mqtt（Python MQTT 库）",
        kind_cn: "MQTT",
        desc: "Python MQTT 客户端库，用于编写设备通信、数据模拟与自动化测试脚本。",
        url: "https://pypi.org/project/paho-mqtt/",
        required: false,
        min_version: None,
        size_mb: 1.0,
        rules: &[pip("paho-mqtt")],
        plan: Plan::Pip { packages: "paho-mqtt" },
    },
    // ── CAN / CAN FD / Modbus ──
    Item {
        id: "pcan",
        name: "PEAK PCAN 驱动与工具（CAN / CAN FD）",
        kind_cn: "总线",
        desc: "PEAK-System PCAN 驱动与工具包，包含 USB 转 CAN / CAN FD 驱动、PCAN-View 与 PCAN-Basic API。",
        url: "https://www.peak-system.com/Drivers.523.0.html",
        required: false,
        min_version: None,
        size_mb: 40.0,
        rules: &[
            inf("pcan_usb.inf"),
            inf("pcan_usb_fd.inf"),
            glob("*:\\Program Files\\PEAK-System\\PCAN-View\\PCAN-View.exe", "", ""),
            glob("*:\\Program Files (x86)\\PEAK-System\\PCAN-View\\PCAN-View.exe", "", ""),
        ],
        plan: Plan::Winget { id: "PEAKSystem.PEAKDrivers" },
    },
    Item {
        id: "cangaroo",
        name: "Cangaroo（开源 CAN / CAN FD 分析仪）",
        kind_cn: "总线",
        desc: "开源 CAN / CAN FD 总线分析软件，支持 candleLight 与 SocketCAN 接口，提供 DBC 解析与帧间隔视图。",
        url: "https://github.com/HubertD/cangaroo/releases",
        required: false,
        min_version: None,
        size_mb: 60.0,
        rules: &[
            glob("*:\\Program Files\\cangaroo*\\cangaroo.exe", "", ""),
            glob("%ENVDIR%\\cangaroo\\cangaroo.exe", "", ""),
        ],
        plan: Plan::Manual,
    },
    Item {
        id: "python_can",
        name: "python-can + cantools（CAN 脚本与 DBC 解析）",
        kind_cn: "总线",
        desc: "Python CAN 总线接口库与 DBC 编解码库，支持 PCAN、Vector、SocketCAN 与 SLCAN 自动化脚本开发。",
        url: "https://pypi.org/project/python-can/",
        required: false,
        min_version: None,
        size_mb: 8.0,
        rules: &[pip("python-can"), pip("cantools")],
        plan: Plan::Pip { packages: "python-can cantools" },
    },
    Item {
        id: "modbus_tool",
        name: "ModbusTool（Modbus 主站 / 从站调试）",
        kind_cn: "总线",
        desc: "开源 Modbus 主站与从站仿真工具，支持 TCP、UDP 与串口 RTU，提供寄存器表导入导出功能。",
        url: "https://github.com/ClassicDIY/ModbusTool",
        required: false,
        min_version: None,
        size_mb: 20.0,
        rules: &[
            glob("*:\\Users\\*\\AppData\\Local\\Programs\\ModbusTool*\\ModbusTool.exe", "", ""),
            glob("*:\\Program Files\\ModbusTool*\\ModbusTool.exe", "", ""),
        ],
        plan: Plan::Winget { id: "ClassicDIY.ModbusTool" },
    },
    Item {
        id: "pymodbus",
        name: "pymodbus（Python Modbus 库）",
        kind_cn: "总线",
        desc: "Python Modbus 客户端与服务端库，支持串口 RTU 与 TCP 协议的寄存器读写及自动化测试。",
        url: "https://pypi.org/project/pymodbus/",
        required: false,
        min_version: None,
        size_mb: 2.0,
        rules: &[pip("pymodbus")],
        plan: Plan::Pip { packages: "pymodbus" },
    },
];

/* ───────────────────────── 检测 ───────────────────────── */

fn run_out_status(prog: &str, args: &[&str]) -> Option<(i32, String)> {
    let mut c = Command::new(prog);
    c.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：别闪黑框
    }
    let child = crate::process_guard::spawn(&mut c).ok()?;
    let out = child.wait_with_output().ok()?;
    let mut s = crate::shell::decode(&out.stdout);
    s.push_str(&crate::shell::decode(&out.stderr));
    Some((out.status.code().unwrap_or(-1), s))
}

fn run_out(prog: &str, args: &[&str]) -> Option<String> {
    let (_, s) = run_out_status(prog, args)?;
    if s.trim().is_empty() { None } else { Some(s) }
}

/// 从安装路径里抠版本（JLink_V952 变成 9.52、gcc-arm-none-eabi-10.3-2021.10 变成 10.3）
pub fn version_from_path(p: &str) -> Option<String> {
    let up = p.to_uppercase();
    if let Some(i) = up.find("JLINK_V") {
        let d: String = up[i + 7..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if d.len() >= 3 {
            let (a, b) = d.split_at(d.len() - 2);
            return Some(format!("{}.{}", a, b));
        }
    }
    let bytes = p.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let mut j = i;
            let mut dots = 0;
            while j < bytes.len() && (bytes[j].is_ascii_digit() || bytes[j] == b'.') {
                if bytes[j] == b'.' { dots += 1; }
                j += 1;
            }
            let trimmed = p[i..j].trim_end_matches('.');
            let before_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let after_ok = j >= bytes.len() || !bytes[j].is_ascii_alphanumeric();
            if dots >= 1 && before_ok && after_ok && trimmed.len() <= 12 && trimmed.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                return Some(trimmed.to_string());
            }
            i = j;
        } else { i += 1; }
    }
    None
}

/// 从 --version 输出里抠一个像版本号的东西
pub fn pick_version(text: &str) -> Option<String> {
    for tok in text.split(|c: char| c.is_whitespace() || c == ',' || c == '(' || c == ')') {
        let t = tok.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != '-' && c != '_');
        let core = t.trim_start_matches('v');
        let mut digits = 0;
        let mut dots = 0;
        let mut ok = !core.is_empty();
        for ch in core.chars() {
            if ch.is_ascii_digit() { digits += 1; }
            else if ch == '.' { dots += 1; }
            else if ch == '-' || ch == '_' { break; }
            else { ok = false; break; }
        }
        if ok && digits >= 1 && dots >= 1 { return Some(t.to_string()); }
    }
    None
}

/// 带"定位标记"的版本提取：先在输出里找 marker（如 "OpenSSH_for_Windows_"），
/// 再取它后面那串数字/点。用来避开"输出里先出现别的版本号"的坑
/// （`ssh -V` 会打印 "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2"，朴素扫法会抓到 3.8.2）。
pub fn pick_version_marked(text: &str, marker: &str) -> Option<String> {
    let idx = text.find(marker)?;
    let rest = &text[idx + marker.len()..];
    let v: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let v = v.trim_end_matches('.').to_string();
    if v.chars().any(|c| c == '.') && v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
        Some(v)
    } else {
        None
    }
}

/// 简单的版本比较：按 . 切开比数字，够用（不做语义化的 pre-release 那套）
pub fn ver_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<u32> = a.split('.').map(|x| x.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0)).collect();
    let pb: Vec<u32> = b.split('.').map(|x| x.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0)).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = *pa.get(i).unwrap_or(&0);
        let y = *pb.get(i).unwrap_or(&0);
        if x != y { return x.cmp(&y); }
    }
    std::cmp::Ordering::Equal
}

fn path_roots() -> Vec<PathBuf> {
    std::env::var("PATH").unwrap_or_default().split(';').filter(|s| !s.trim().is_empty()).map(PathBuf::from).collect()
}

/// 在 PATH + 额外根目录（含一层通配）里找 exe
fn find_exe(name: &str, extra: &str) -> Option<PathBuf> {
    for d in path_roots() {
        let p = d.join(name);
        if p.is_file() { return Some(p); }
    }
    let extra = expand_vars(extra);
    for root in extra.split(';').filter(|s| !s.trim().is_empty()) {
        let p = Path::new(root).join(name);
        if p.is_file() { return Some(p); }
        // 根目录下就一层 bin（ffmpeg 解包后就是 <root>\bin\ffmpeg.exe）
        let pb = Path::new(root).join("bin").join(name);
        if pb.is_file() { return Some(pb); }
        // 根目录下再往下找一层（如 F:\ENV\gcc-arm-none-eabi-10.3-2021.10\bin\gcc.exe）
        if let Ok(rd) = std::fs::read_dir(root) {
            for e in rd.flatten() {
                let p2 = e.path().join(name);
                if p2.is_file() { return Some(p2); }
                let p3 = e.path().join("bin").join(name);
                if p3.is_file() { return Some(p3); }
            }
        }
    }
    None
}

/// 给别的模块用：按同样的规则找一个外部程序（%ENVDIR% 也会展开）
pub fn find_tool(name: &str, extra: &str) -> Option<PathBuf> {
    find_exe(name, extra)
}

/// 给别的模块用：跑个程序抓输出（CREATE_NO_WINDOW，不闪黑框）
pub fn run_text(prog: &str, args: &[&str]) -> Option<String> {
    run_out(prog, args)
}

/// 段内通配：* 匹配任意字符（"*:" 匹配 "I:"，"zadig*.exe" 匹配 "zadig-2.9.exe"）
fn wild(pat: &str, s: &str) -> bool {
    fn go(p: &[char], t: &[char]) -> bool {
        match (p.first(), t.first()) {
            (None, None) => true,
            (Some('*'), _) => (0..=t.len()).any(|i| go(&p[1..], &t[i..])),
            (Some(x), Some(y)) => x.eq_ignore_ascii_case(y) && go(&p[1..], &t[1..]),
            _ => false,
        }
    }
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = s.chars().collect();
    go(&p, &t)
}

/// 按通配串找文件 —— **跟着模式走**：某层目录名跟模式的对应段对不上就不进去。
/// （早先那版是"每层都递归再看整条路径"，一条 *:\Program Files\x\y.exe 就能把整盘翻一遍。）
fn glob_find(pat: &str, max_hits: usize) -> Vec<PathBuf> {
    let norm = expand_vars(pat).replace('/', "\\");
    let parts: Vec<&str> = norm.split('\\').filter(|x| !x.is_empty()).collect();
    if parts.is_empty() { return Vec::new(); }
    // 第一段一般是盘符（可能是 "C:" 也可能是 "*:"）
    let (drive_pat, rest) = (parts[0], &parts[1..]);
    let mut roots: Vec<PathBuf> = Vec::new();
    if drive_pat.ends_with(':') {
        for d in (b'A'..=b'Z').map(|c| format!("{}:\\", c as char)) {
            let p = PathBuf::from(&d);
            if p.is_dir() && wild(drive_pat, &d[..2]) { roots.push(p); }
        }
    } else {
        roots.push(PathBuf::from(drive_pat));   // 没有盘符就当成目录前缀
    }
    if rest.is_empty() { return Vec::new(); }
    let t0 = std::time::Instant::now();
    let mut hits: Vec<PathBuf> = Vec::new();
    // 目录列举缓存：同一条清单里好几条规则会重复看同一批目录
    let mut cache: std::collections::HashMap<PathBuf, Vec<(String, PathBuf, bool)>> = std::collections::HashMap::new();
    fn walk(dir: &Path, pat: &[&str], hits: &mut Vec<PathBuf>, max: usize, t0: std::time::Instant,
            cache: &mut std::collections::HashMap<PathBuf, Vec<(String, PathBuf, bool)>>) {
        if hits.len() >= max || t0.elapsed().as_millis() > 4000 { return; }
        let kids = match cache.get(dir) {
            Some(v) => v.clone(),
            None => {
                let v: Vec<(String, PathBuf, bool)> = match std::fs::read_dir(dir) {
                    Ok(rd) => rd.flatten().map(|e| {
                        let p = e.path();
                        let is_dir = p.is_dir();
                        (e.file_name().to_string_lossy().to_string(), p, is_dir)
                    }).collect(),
                    Err(_) => Vec::new(),
                };
                cache.insert(dir.to_path_buf(), v.clone());
                v
            }
        };
        let seg = pat[0];
        for (name, path, is_dir) in kids {
            if !wild(seg, &name) { continue; }
            if pat.len() == 1 {
                if !is_dir { hits.push(path); if hits.len() >= max { return; } }
            } else if is_dir {
                walk(&path, &pat[1..], hits, max, t0, cache);
            }
        }
    }
    for root in &roots {
        walk(root, rest, &mut hits, max_hits, t0, &mut cache);
    }
    hits
}

fn pnputil_infs() -> String {
    run_out("pnputil.exe", &["/enum-drivers"]).unwrap_or_default().to_lowercase()
}

/// `pnputil /enum-drivers` 里的 “Original Name” 才是驱动的原始 INF 文件名。
/// 必须精确匹配：KDock 以前给 WCH 生成过 `kdock_wchlink.inf`，子串判断会把
/// 残留的通用 WinUSB 包误当成厂商驱动。
fn has_original_inf(infs: &str, name: &str) -> bool {
    let want = name.trim().to_ascii_lowercase();
    infs.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        let value = lower
            .split_once("original name:")
            .or_else(|| line.split_once("原始名称:"))
            .or_else(|| line.split_once("原始名称："))
            .map(|(_, v)| v.trim().to_ascii_lowercase());
        value.as_deref() == Some(want.as_str())
    })
}

fn wch_driver_installed(ready: bool, present: bool, registered: bool) -> bool {
    ready || (registered && !present)
}

fn reg_query(key: &str, value: &str) -> Option<String> {
    let out = run_out("reg.exe", &["query", key, "/v", value])?;
    for line in out.lines() {
        let l = line.trim();
        if l.to_lowercase().starts_with(&value.to_lowercase()) {
            let mut it = l.split_whitespace();
            it.next();
            it.next();
            let v = it.collect::<Vec<_>>().join(" ");
            if !v.trim().is_empty() { return Some(v.trim().to_string()); }
        }
    }
    None
}

/// 整个 pip 环境一次取完（包名小写 → 版本）。
///
/// 为什么不逐个 `pip show`：一次扫描里有 5 个 pip 组件，每个组件还要试 3 个解释器，
/// 最坏情况是 15 次进程启动（每次 100~300ms），扫描就直接多出好几秒。
/// `pip list --format=freeze` 一次拿到全量，之后全是内存查找。
static PIP_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, String>>> =
    std::sync::Mutex::new(None);

fn pip_inventory() -> std::collections::HashMap<String, String> {
    if let Ok(g) = PIP_CACHE.lock() {
        if let Some(m) = g.as_ref() {
            return m.clone();
        }
    }
    let mut out = std::collections::HashMap::new();
    // 三种解释器都试：python（装进 PATH 的）、py -3（官方启动器）、python3
    for (prog, pre) in [("python.exe", &[][..]), ("py.exe", &["-3"][..]), ("python3.exe", &[][..])] {
        let mut args: Vec<&str> = pre.to_vec();
        args.extend(["-m", "pip", "list", "--format=freeze", "--disable-pip-version-check"]);
        let Some(t) = run_out(prog, &args) else { continue };
        // freeze 每行形如 `包名==版本`；没有 `==` 的行（警告、提示）直接跳过
        for line in t.lines() {
            if let Some((name, v)) = line.trim().split_once("==") {
                let k = name.trim().to_lowercase().replace('_', "-");
                if !k.is_empty() {
                    out.insert(k, v.trim().to_string());
                }
            }
        }
        break;   // 第一个能跑通 pip 的解释器就够了
    }
    if let Ok(mut g) = PIP_CACHE.lock() {
        *g = Some(out.clone());
    }
    out
}

/// 查一个 pip 包装没装，装了返回版本号（没装返回 None）
fn pip_show(pkg: &str) -> Option<String> {
    let key = pkg.trim().to_lowercase().replace('_', "-");
    pip_inventory().get(&key).cloned()
}

pub fn scan_one(it: &Item, infs: &str) -> Value {
    let mut path: Option<PathBuf> = None;
    let mut version: Option<String> = None;
    let mut detail = String::new();
    let mut installed = false;
    let mut warning = "";
    let mut usbpcap_driver: Option<(bool, &'static str)> = None;
    for r in it.rules {
        match r.kind {
            Kind::Inf => {
                if has_original_inf(infs, r.a) {
                    installed = true;
                    detail = format!("已注册驱动 {}", r.a);
                    break;
                }
            }
            Kind::Reg => {
                if let Some(v) = reg_query(r.a, r.b) {
                    installed = true;
                    version = pick_version(&v).or(Some(v));
                    detail = format!("注册表 {}", r.a);
                    break;
                }
            }
            Kind::Device => {
                if let Some(v) = crate::usb::matching_device_detail(r.a) {
                    installed = true;
                    detail = v;
                    break;
                }
            }
            Kind::PyOcd => {
                if let Some(v) = crate::usb::cmsis_dap_detail() {
                    installed = true;
                    detail = v;
                    break;
                }
            }
            Kind::Pip => {
                // 纯库组件（python-can / cantools / pymodbus）没有自己的 exe，只能问 pip。
                // 用 `pip show` 而不是 import：import 会真的把库加载一遍（慢、还可能报错）。
                if let Some(v) = pip_show(r.a) {
                    installed = true;
                    version = Some(v.clone());
                    detail = format!("pip {}", r.a);
                    break;
                }
            }
            Kind::Exe => {
                if let Some(p) = find_exe(r.a, r.b) {
                    installed = true;
                    path = Some(p.clone());
                    detail = p.to_string_lossy().to_string();
                    if !r.ver_args.is_empty() {
                        if let Some(t) = run_out(p.to_string_lossy().as_ref(), &r.ver_args.split(' ').collect::<Vec<_>>()) {
                            version = if r.ver_match.is_empty() {
                                pick_version(&t)
                            } else {
                                pick_version_marked(&t, r.ver_match).or_else(|| pick_version(&t))
                            };
                        }
                    }
                    if version.is_none() { version = version_from_path(&p.to_string_lossy()); }
                    break;
                }
            }
            Kind::Glob => {
                let hits = glob_find(r.a, 4);
                if let Some(p) = hits.first() {
                    installed = true;
                    path = Some(p.clone());
                    detail = p.to_string_lossy().to_string();
                    if !r.ver_args.is_empty() {
                        if let Some(t) = run_out(p.to_string_lossy().as_ref(), &r.ver_args.split(' ').collect::<Vec<_>>()) {
                            version = if r.ver_match.is_empty() {
                                pick_version(&t)
                            } else {
                                pick_version_marked(&t, r.ver_match).or_else(|| pick_version(&t))
                            };
                        }
                    }
                    if version.is_none() { version = version_from_path(&p.to_string_lossy()); }
                    break;
                }
            }
            Kind::Manual => {}
        }
    }
    let mut wch_driver: Option<(bool, bool, String)> = None;
    if it.id == "wchlink" {
        let status = crate::usb::wch_link_status();
        let present = status["present"].as_bool().unwrap_or(false);
        let ready = status["ready"].as_bool().unwrap_or(false);
        let registered = has_original_inf(infs, "wchlinkwdm.inf");
        let state = status["state"]
            .as_str()
            .unwrap_or("not-detected")
            .to_string();
        // “设备插着且无黄色感叹号”不等于厂商驱动已就绪。KDock 以前生成
        // 的通用 WinUSB 也能满足这个条件，必须按当前绑定的驱动判定。
        installed = wch_driver_installed(ready, present, registered);
        warning = if present && !ready {
            if state == "generic-winusb" {
                "检测到非 WCH 官方驱动"
            } else {
                "调试接口驱动未加载"
            }
        } else if registered && !present {
            "未检测到设备"
        } else {
            ""
        };
        detail = if present {
            status["detail"]
                .as_str()
                .unwrap_or("WCH-Link")
                .to_string()
        } else if registered {
            "WCH 官方驱动已注册 · 未检测到设备".to_string()
        } else {
            "未检测到 WCH-Link / WCH-LinkE 调试接口".to_string()
        };
        wch_driver = Some((
            ready,
            present,
            state,
        ));
    }
    if it.id == "usbpcap" {
        let status = crate::usbcapture::status_snapshot();
        if version.is_none() {
            version = reg_query(
                "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\USBPcap",
                "DisplayVersion",
            );
        }
        if status.command_installed {
            installed = true;
        }
        usbpcap_driver = Some((status.driver_ready, status.driver_state));
        if installed {
            let driver = match status.driver_state {
                "ready" => "驱动已加载",
                "elevation-required" => "驱动已加载（抓包时请求管理员权限）",
                "missing" => "驱动未加载",
                _ => "驱动状态未知",
            };
            if !status.driver_ready {
                warning = "驱动未加载";
            }
            detail = format!(
                "USBPcap {} · {}",
                version.as_deref().unwrap_or("已安装"),
                driver
            );
        }
    }
    let outdated = match (it.min_version, version.as_ref()) {
        (Some(min), Some(v)) => ver_cmp(v, min) == std::cmp::Ordering::Less,
        _ => false,
    };
    let mut out = json!({
        "id": it.id,
        "name": it.name,
        "kind": it.kind_cn,
        "desc": it.desc,
        "url": it.url,
        "required": it.required,
        "minVersion": it.min_version,
        "sizeMb": it.size_mb,
        "installed": installed,
        "version": version,
        "outdated": outdated,
        "path": path.map(|p| p.to_string_lossy().to_string()),
        "detail": detail,
        "autoInstall": !matches!(it.plan, Plan::Manual),
    });
    if it.id == "usbpcap" || it.id == "wchlink" {
        let (driver_ready, driver_state, detected) = if it.id == "usbpcap" {
            let (ready, state) = usbpcap_driver.unwrap_or((false, "unknown"));
            (ready, state.to_string(), false)
        } else {
            let (ready, present, state) =
                wch_driver.unwrap_or((false, false, "not-detected".to_string()));
            (ready, state, present)
        };
        out["warning"] = json!(warning);
        out["driverReady"] = json!(driver_ready);
        out["driverState"] = json!(driver_state);
        if it.id == "wchlink" {
            out["detected"] = json!(detected);
        }
    }
    out
}

/// 扫描结果缓存（15 分钟）：装完 / 点"重新扫描"会清掉
static SCAN_CACHE: std::sync::Mutex<Option<(std::time::Instant, Value)>> = std::sync::Mutex::new(None);

#[tauri::command]
pub async fn env_scan(
    app: tauri::AppHandle,
    force: Option<bool>,
    dir: Option<String>,
) -> Result<Value, String> {
    // 前端把"安装目录"传进来：清单里那些 %ENVDIR% 规则要用它去找
    if let Some(d) = dir.filter(|d| !d.trim().is_empty()) {
        set_env_dir(&d);
    }
    // 清单长到 40+ 项后一次扫描要 1 秒出头 —— 丢到阻塞线程池，别卡 UI（首次运行检查也走它）
    tauri::async_runtime::spawn_blocking(move || {
        if !force.unwrap_or(false) {
            if let Ok(g) = SCAN_CACHE.lock() {
                if let Some((t, v)) = g.as_ref() {
                    if t.elapsed().as_secs() < 900 {
                        return Ok(v.clone());
                    }
                }
            }
        }
        let v = env_scan_now(&app)?;
        if let Ok(mut g) = SCAN_CACHE.lock() {
            *g = Some((std::time::Instant::now(), v.clone()));
        }
        Ok(v)
    })
    .await
    .map_err(|e| format!("后台扫描失败：{e}"))?
}

fn env_scan_now(app: &tauri::AppHandle) -> Result<Value, String> {
    let infs = pnputil_infs();
    // pip 包清单先一次性取好：清单里有 5 个 pip 组件，逐个 `pip show` 会重复启动进程
    // （每次 100~300ms），这里是唯一会用到它的地方，提前预热后 scan_one 里全是内存查找。
    if ITEMS.iter().any(|it| it.rules.iter().any(|r| r.kind == Kind::Pip)) {
        let _ = pip_inventory();
    }
    let list: Vec<Value> = ITEMS.iter().map(|it| scan_one(it, &infs)).collect();
    let missing: Vec<&str> = list.iter().filter(|x| x["required"] == json!(true) && x["installed"] == json!(false)).filter_map(|x| x["id"].as_str()).collect();
    let outdated: Vec<&str> = list.iter().filter(|x| x["outdated"] == json!(true)).filter_map(|x| x["id"].as_str()).collect();
    Ok(json!({
        "items": list,
        "missingRequired": missing,
        "outdated": outdated,
        "downloadDir": download_dir(app),
        "envDir": if env_dir().is_empty() { default_env_dir() } else { env_dir() },
    }))
}

/* ───────────────────────── 安装 ───────────────────────── */

fn download_dir(app: &tauri::AppHandle) -> String {
    if let Some(dir) = crate::configured_output_subdir(app, "downloads") {
        return dir.to_string_lossy().to_string();
    }
    let up = std::env::var("USERPROFILE").unwrap_or_default();
    let d = Path::new(&up).join("Downloads");
    if d.is_dir() { d.to_string_lossy().to_string() } else { std::env::temp_dir().to_string_lossy().to_string() }
}

fn emit(app: &tauri::AppHandle, id: &str, phase: &str, pct: i32, text: &str) {
    use tauri::Emitter;
    let _ = app.emit("env://progress", json!({ "id": id, "phase": phase, "pct": pct, "text": text }));
}

fn download(app: &tauri::AppHandle, id: &str, url: &str, file: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(download_dir(app));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let dst = dir.join(file);
    if dst.is_file() && dst.metadata().map(|m| m.len()).unwrap_or(0) > 1024 {
        emit(app, id, "download", 100, &format!("已存在，直接用：{}", dst.display()));
        return Ok(dst);
    }
    // 下到 .part 再改名：中途断了/卡住了不会留下一个"看着完整、其实是半截"的文件
    // （之前就吃过这个亏：断了之后下次直接复用了半截包，解压出一堆怪东西）
    let part = dir.join(format!("{file}.part"));
    std::fs::remove_file(&part).ok();
    emit(app, id, "download", 5, &format!("开始下载 {}", file));
    let resp = ureq::get(url).timeout(std::time::Duration::from_secs(900)).call().map_err(|e| format!("下载失败: {e}（网络不通/太慢？也可以把包手动丢进 {}）", download_dir(app)))?;
    let total: u64 = resp.header("Content-Length").and_then(|s| s.parse().ok()).unwrap_or(0);
    let mut reader = resp.into_reader();
    let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut buf = [0u8; 64 * 1024];
    let mut got: u64 = 0;
    let mut last = 0i32;
    loop {
        let n = match std::io::Read::read(&mut reader, &mut buf) {
            Ok(n) => n,
            Err(e) => {
                drop(out);
                std::fs::remove_file(&part).ok();
                return Err(format!("下载中断（已下 {} MB）: {e}", got / 1048576));
            }
        };
        if n == 0 { break; }
        std::io::Write::write_all(&mut out, &buf[..n]).map_err(|e| e.to_string())?;
        got += n as u64;
        let pct = if total > 0 { (got * 100 / total) as i32 } else { 50 };
        if pct >= last + 5 { last = pct; emit(app, id, "download", pct, &format!("下载中 {}%", pct)); }
    }
    drop(out);
    if total > 0 && got < total {
        std::fs::remove_file(&part).ok();
        return Err(format!("下载不完整（{}/{} MB），已丢弃重来", got / 1048576, total / 1048576));
    }
    std::fs::rename(&part, &dst).map_err(|e| format!("改名到 {} 失败: {e}", dst.display()))?;
    emit(app, id, "download", 100, &format!("下载完成：{} MB", got / 1048576));
    Ok(dst)
}

pub const REBOOT_REQUIRED_MARKER: &str = "KDOCK_REBOOT_REQUIRED";

fn install_exit_result(code: i32, out: String, what: &str) -> Result<String, String> {
    let tail: String = out.chars().rev().take(6000).collect::<String>().chars().rev().collect();
    let lower = tail.to_lowercase();
    let reboot = code == 1641
        || code == 3010
        || lower.contains("reboot required")
        || lower.contains("reboot is required")
        || lower.contains("restart is required")
        || tail.contains("需要重启")
        || tail.contains("重新启动计算机");
    if code == 0 && !reboot {
        Ok(tail)
    } else if reboot && (code == 0 || code == 1641 || code == 3010) {
        Ok(format!(
            "{tail}\n{REBOOT_REQUIRED_MARKER}: {what} 已成功完成，但 Windows 返回“需要重启”（{code}）"
        ))
    } else {
        Err(format!("{what} 失败（退出码 {code}）：\n{tail}"))
    }
}

fn run_elevated_ps1(
    app: &tauri::AppHandle,
    id: &str,
    script: &Path,
) -> Result<String, String> {
    emit(app, id, "install", 60, "等待 UAC 授权 / 安装中…");
    let path = script.to_string_lossy().replace('\'', "''");
    let ps = format!(
        "$ErrorActionPreference='Stop'; \
         $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru \
         -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','\"{path}\"'; \
         Write-Output ('elevated-exit=' + $p.ExitCode); exit $p.ExitCode"
    );
    let (code, out) = run_out_status(
        "powershell.exe",
        &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps],
    )
    .ok_or_else(|| "没能启动提权进程（UAC 被拒绝？）".to_string())?;
    install_exit_result(code, out, "提权安装")
}

fn run_powershell(app: &tauri::AppHandle, id: &str, script: &str, elevated: bool) -> Result<String, String> {
    if elevated {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("kdock-install-{}-{seq}.ps1", std::process::id()));
        let mut body = vec![0xEFu8, 0xBB, 0xBF];
        body.extend_from_slice(script.as_bytes());
        std::fs::write(&path, body).map_err(|e| format!("写临时安装脚本失败：{e}"))?;
        let result = run_elevated_ps1(app, id, &path);
        let _ = std::fs::remove_file(&path);
        return result;
    }
    let ps = format!(
        "$ProgressPreference='SilentlyContinue'; \
         & {{ {script} }}; \
         if ($null -ne $LASTEXITCODE) {{ exit $LASTEXITCODE }}; exit 0"
    );
    emit(app, id, "install", 60, "安装中…");
    let (code, out) = run_out_status(
        "powershell.exe",
        &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps],
    )
    .ok_or_else(|| "PowerShell 没返回输出".to_string())?;
    let result = install_exit_result(code, out, "安装命令")?;
    emit(app, id, "install", 100, "安装命令已执行");
    Ok(result)
}

/// 解开一个 zip 到 dst。strip=1 时，如果包里只有一层顶层目录（platform-tools / scrcpy-win64-vX
/// / ffmpeg-x-essentials_build 都是这样），就把那层"扒掉"，把内容直接落到 dst 下 ——
/// 这样检测规则能写成固定的 <ENVDIR>\<id>\xxx.exe，不用猜版本号目录名。
fn unzip_into(app: &tauri::AppHandle, id: &str, zip: &Path, dst: &Path, strip: u32) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    emit(app, id, "install", 70, &format!("解压到 {}", dst.display()));
    let script = format!(
        "$ErrorActionPreference='Stop'; \
         $z='{zip}'; $dst='{dst}'; $strip={strip}; \
         $t=Join-Path $env:TEMP ('kdock_zip_' + [guid]::NewGuid().ToString('N')); \
         Expand-Archive -LiteralPath $z -DestinationPath $t -Force; \
         $src=$t; \
         if ($strip -ge 1) {{ \
           $kids=@(Get-ChildItem -LiteralPath $t); \
           while ($kids.Count -eq 1 -and $kids[0].PSIsContainer) {{ \
             $src=$kids[0].FullName; $kids=@(Get-ChildItem -LiteralPath $src) }} \
         }} \
         New-Item -ItemType Directory -Force -Path $dst | Out-Null; \
         Get-ChildItem -LiteralPath $src -Force | Move-Item -Destination $dst -Force; \
         Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction SilentlyContinue; \
         'unzip-ok'",
        zip = zip.display(),
        dst = dst.display(),
        strip = strip
    );
    let out = run_powershell(app, id, &script, false)?;
    if out.contains("unzip-ok") {
        Ok(())
    } else {
        Err(format!("解压失败：{}", out.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>()))
    }
}

const WCH_LINK_ZIP_URL: &str = "https://file.wch.cn/download/file?id=418";
const WCH_LINK_DRIVER: &str = "WCHLinkDrv_WHQL_S.exe";

fn find_named_file(root: &Path, name: &str, depth: u8) -> Option<PathBuf> {
    if depth == 0 || !root.is_dir() {
        return None;
    }
    let rd = std::fs::read_dir(root).ok()?;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_file()
            && p.file_name()
                .map(|n| n.to_string_lossy().eq_ignore_ascii_case(name))
                .unwrap_or(false)
        {
            return Some(p);
        }
    }
    for entry in std::fs::read_dir(root).ok()?.flatten() {
        let p = entry.path();
        if p.is_dir() {
            if let Some(found) = find_named_file(&p, name, depth - 1) {
                return Some(found);
            }
        }
    }
    None
}

fn bundled_wchlink_package() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?.join("drivers").join("wchlink");
    let rd = std::fs::read_dir(dir).ok()?;
    let mut zip = None;
    for entry in rd.flatten() {
        let p = entry.path();
        let ext = p
            .extension()
            .map(|x| x.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        if p.is_file()
            && p.file_name()
                .map(|n| n.to_string_lossy().eq_ignore_ascii_case(WCH_LINK_DRIVER))
                .unwrap_or(false)
        {
            return Some(p);
        }
        if p.is_file() && ext == "zip" {
            zip = Some(p);
        }
    }
    zip
}

fn run_wchlink_driver_installer(app: &tauri::AppHandle, exe: &Path) -> Result<(), String> {
    let verify_path = exe.to_string_lossy().replace('\'', "''");
    let verify = format!(
        "$s=Get-AuthenticodeSignature -LiteralPath '{verify_path}'; \
         if ($s.Status -ne 'Valid') {{ throw ('signature=' + $s.Status) }}; \
         if ($s.SignerCertificate.Subject -notmatch 'Qinheng|WCH') {{ \
           throw ('unexpected signer=' + $s.SignerCertificate.Subject) \
         }}; Write-Output $s.SignerCertificate.Subject"
    );
    let (code, out) = run_out_status(
        "powershell.exe",
        &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &verify],
    )
    .ok_or_else(|| "无法校验 WCH 驱动安装器签名".to_string())?;
    if code != 0 {
        return Err(format!(
            "WCH 驱动安装器签名校验失败，已拒绝提权运行：{}",
            out.trim()
        ));
    }
    emit(app, "wchlink", "install", 78, "等待 UAC，随后静默安装 WCH 官方驱动…");
    let path = exe.to_string_lossy().replace('\'', "''");
    let ps = format!(
        "$ErrorActionPreference='Stop'; \
         $p=Start-Process -FilePath '{path}' -ArgumentList '/S' -Verb RunAs -WindowStyle Hidden -PassThru; \
         Write-Output ('driver-pid=' + $p.Id); exit 0"
    );
    let (code, out) = run_out_status(
        "powershell.exe",
        &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps],
    )
    .ok_or_else(|| "没能启动 WCH 驱动安装器（UAC 被拒绝？）".to_string())?;
    if code != 0 {
        return Err(format!(
            "启动 WCH 驱动安装器失败（退出码 {code}）：{}",
            out.trim()
        ));
    }
    Ok(())
}

fn install_wchlink(
    app: &tauri::AppHandle,
    target: &str,
    dry: bool,
    force: bool,
) -> Result<String, String> {
    let before = crate::usb::wch_link_status();
    let present = before["present"].as_bool().unwrap_or(false);
    let ready = before["ready"].as_bool().unwrap_or(false);
    let infs = pnputil_infs();
    let registered = has_original_inf(&infs, "wchlinkwdm.inf");
    if ready && !force {
        return Ok(format!(
            "{} 已就绪，无需重装。",
            before["detail"].as_str().unwrap_or("WCH-Link")
        ));
    }
    if registered && !present && !force {
        return Ok(
            "WCH 官方驱动已经注册，但当前没有检测到设备。请接上 WCH-Link，必要时重新插拔后再扫描。"
                .into(),
        );
    }

    let dst = Path::new(target).join("wchlink");
    let mut installer = find_named_file(&dst, WCH_LINK_DRIVER, 5);
    if installer.is_none() {
        let package = if let Some(p) = bundled_wchlink_package() {
            p
        } else {
            download(app, "wchlink", WCH_LINK_ZIP_URL, "WCH-LinkUtility.zip")?
        };
        if package
            .file_name()
            .map(|n| n.to_string_lossy().eq_ignore_ascii_case(WCH_LINK_DRIVER))
            .unwrap_or(false)
        {
            installer = Some(package);
        } else {
            if dry {
                return Ok(format!(
                    "（模拟）会解压 {} 到 {}，并运行其中的 {}",
                    package.display(),
                    dst.display(),
                    WCH_LINK_DRIVER
                ));
            }
            unzip_into(app, "wchlink", &package, &dst, 1)?;
            installer = find_named_file(&dst, WCH_LINK_DRIVER, 5);
        }
    }
    let installer = installer.ok_or_else(|| {
        format!(
            "WCH 官方包里没找到 {}。请使用 WCH-LinkUtility v3.x；不要运行无关的 CH372DRV_S.exe。",
            WCH_LINK_DRIVER
        )
    })?;
    if dry {
        return Ok(format!("（模拟）会运行 {}", installer.display()));
    }

    run_wchlink_driver_installer(app, &installer)?;
    // 厂商安装器会自解压并拉起子进程，外壳进程本身可能一直不退。
    // 以设备/PnP 状态为准，而不是盲等安装器退出。
    for sec in 0..120u64 {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let status = crate::usb::wch_link_status();
        if status["ready"].as_bool().unwrap_or(false) {
            emit(app, "wchlink", "done", 100, "WCH 调试驱动已就绪");
            return Ok(format!(
                "WCH 官方驱动已生效：{}。无需重启；串口接口保持系统 usbser 驱动。",
                status["detail"].as_str().unwrap_or("WCH-Link")
            ));
        }
        if sec % 5 == 0 {
            emit(
                app,
                "wchlink",
                "install",
                80 + (sec / 3).min(18) as i32,
                "等待 WCH-Link 重新枚举…",
            );
            let infs = pnputil_infs();
            if has_original_inf(&infs, "wchlinkwdm.inf")
                && !status["present"].as_bool().unwrap_or(false)
            {
                emit(app, "wchlink", "done", 100, "WCH 驱动已注册");
                return Ok(
                    "WCH 官方驱动已安装；当前没有检测到设备。接上或重新插拔 WCH-Link 后再扫描。"
                        .into(),
                );
            }
        }
    }
    let status = crate::usb::wch_link_status();
    if status["present"].as_bool().unwrap_or(false) {
        Err(format!(
            "WCH 驱动安装器已启动，但 MI_00 仍未就绪（{}）。请先拔插 WCH-Link 再扫描；如果仍失败，检查是否在安装器里点了允许。",
            status["detail"].as_str().unwrap_or("状态未知")
        ))
    } else {
        Err(
            "WCH 驱动安装器没有在 120 秒内完成注册。安装窗口可能仍在等待操作；完成或取消后重新扫描。"
                .into(),
        )
    }
}

/// 供 Agent 烧录/工具查找复用：先在 PATH、%ENVDIR% 及常见安装目录里找可执行文件。
pub fn find_tool_exe(exe: &str) -> Option<String> {
    let extra = "%ENVDIR%;C:\\Program Files\\SEGGER\\JLink;C:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin;C:\\Program Files\\OpenOCD\\bin";
    find_exe(exe, extra).map(|p| p.to_string_lossy().to_string())
}

/// 安装 / 更新。dry = 只打印将要做什么（下载照做，但不执行安装器）——测试用
#[tauri::command]
pub async fn env_install(
    app: tauri::AppHandle,
    id: String,
    dir: Option<String>,
    dry: Option<bool>,
    force: Option<bool>,
) -> Result<String, String> {
    let dry = dry.unwrap_or(false);
    let it = ITEMS.iter().find(|x| x.id == id).ok_or_else(|| format!("不认识的组件：{id}"))?;
    let target = dir.unwrap_or_else(|| {
        let d = env_dir();
        if d.trim().is_empty() { default_env_dir() } else { d }
    });
    set_env_dir(&target);          // 后面的检测规则（%ENVDIR%）按这个目录找
    emit(&app, it.id, "start", 0, &format!("准备安装 {}", it.name));

    if it.id == "wchlink" {
        let result = install_wchlink(&app, &target, dry, force.unwrap_or(false));
        if let Ok(mut g) = SCAN_CACHE.lock() {
            *g = None;
        }
        emit(
            &app,
            it.id,
            if result.is_ok() { "done" } else { "error" },
            100,
            if result.is_ok() { "完成" } else { "失败" },
        );
        return result;
    }

    // USBPcap 的官方安装器在检测到已经安装后会重新弹安装器，甚至停在
    // “already installed”等待用户点击。先走和扫描相同的检测；已安装就只
    // 返回真实驱动状态，不再盲目重跑安装器。
    if it.id == "usbpcap" && !dry && !force.unwrap_or(false) {
        let status = crate::usbcapture::status_snapshot();
        let registered = reg_query(
            "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\USBPcap",
            "DisplayVersion",
        );
        if status.command_installed || registered.is_some() {
            emit(&app, it.id, "done", 100, "已检测到安装，跳过安装器");
            if status.driver_ready {
                return Ok(format!(
                    "USBPcap 已安装，抓包驱动已就绪（{}），无需重装。",
                    status.driver_state
                ));
            }
            return Ok(format!(
                "USBPcap 已安装（{}），本次已跳过安装器，避免卡在“已经安装”。\n\
                 但抓包控制设备仍未加载（{}）。请使用“重新启动”而不是关机后快速开机；\
                 若仍不出现，先卸载 USBPcap，再安装 1.5.4.0 并完整重启。",
                registered.unwrap_or_else(|| "版本未知".to_string()),
                status.driver_state
            ));
        }
    }

    // ① 先看有没有"内置"的安装包：<exe 同目录>drivers<id> 下放 .exe/.msi/.inf/.zip 就直接用
    //    （CH340/FTDI 这种官网要登录的、或者公司网不好下 GitHub 的，把安装包提前丢进去就能一键装）
    let mut bundled: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(d) = exe.parent() {
            if let Ok(rd) = std::fs::read_dir(d.join("drivers").join(it.id)) {
                for e in rd.flatten() {
                    let p = e.path();
                    let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
                    if ["exe", "msi", "inf", "zip"].contains(&ext.as_str()) { bundled.push(p); }
                }
            }
        }
    }
    if !bundled.is_empty() {
        let mut outs = Vec::new();
        for p in &bundled {
            let ext = p.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
            if ext == "zip" {
                // 内置压缩包：走和"一键下载装完"完全一样的那条解包路
                let dst = Path::new(&target).join(it.id);
                emit(&app, it.id, "install", 40, &format!("内置压缩包：{}", p.file_name().unwrap_or_default().to_string_lossy()));
                if dry { outs.push(format!("（模拟）会解压 {} → {}", p.display(), dst.display())); }
                else { unzip_into(&app, it.id, p, &dst, 1)?; outs.push(format!("已解压到 {}", dst.display())); }
                continue;
            }
            let script = if ext == "inf" {
                format!("& pnputil.exe /add-driver '{}' /install; exit $LASTEXITCODE", p.display())
            } else if ext == "msi" {
                format!(
                    "$p=Start-Process msiexec.exe -ArgumentList '/i','\"{}\"','/qn' -Wait -PassThru; exit $p.ExitCode",
                    p.display()
                )
            } else {
                format!(
                    "$p=Start-Process -FilePath '{}' -ArgumentList '/S' -Wait -PassThru; exit $p.ExitCode",
                    p.display()
                )
            };
            emit(&app, it.id, "install", 40, &format!("内置驱动：{}", p.file_name().unwrap_or_default().to_string_lossy()));
            if dry {
                outs.push(format!("（模拟）会执行 {}", script));
            } else {
                let out = run_powershell(&app, it.id, &script, true)?;
                outs.push(format!("已执行：{}\n{}", script, out.trim()));
            }
        }
        emit(&app, it.id, "done", 100, "完成");
        return Ok(format!("用了内置安装包：\n{}", outs.join("\n")));
    }

    let log = match it.plan {
        Plan::WchLink => {
            return Err("WCH-Link 安装应走专用流程".into());
        }
        Plan::Manual => {
            return Ok(format!("「{}」没有直接的自动下载地址（要登录/授权），请到官网下载安装：{}", it.name, it.url));
        }
        Plan::Git { repo } => {
            let dst = Path::new(&target).join(it.id);
            if dst.join(".git").is_dir() {
                emit(&app, it.id, "install", 70, "已有仓库，执行 git pull");
                if dry { format!("（模拟）会在 {} 里跑 git pull", dst.display()) }
                else { run_out("git.exe", &["-C", &dst.to_string_lossy(), "pull", "--ff-only"]).unwrap_or_default() }
            } else {
                std::fs::create_dir_all(Path::new(&target)).map_err(|e| e.to_string())?;
                if dry { format!("（模拟）会 git clone {} {}", repo, dst.display()) }
                else {
                    run_out("git.exe", &["clone", "--depth", "1", repo, &dst.to_string_lossy()])
                        .ok_or_else(|| "git clone 失败（PATH 里有 git 吗？）".to_string())?
                }
            }
        }
        Plan::GitSub { repo } => {
            // 带 submodule 的仓库：--recursive 必须**在 clone 时就给**。
            // 先普通 clone 再 submodule update 也行，但 LVGL 那个工程里 freetype 还要再嵌一层，
            // --recursive 会把嵌套的一起拉下来；--depth 1 跟 submodule 一起用会在老 git 上报错，
            // 所以这里不浅克隆（工程不大，稳比快重要）。
            let dst = Path::new(&target).join(it.id);
            if dst.join(".git").is_dir() {
                emit(&app, it.id, "install", 70, "已有仓库，执行 git pull + submodule update");
                if dry {
                    format!("（模拟）会在 {} 里跑 git pull && git submodule update --init --recursive", dst.display())
                } else {
                    let a = run_out("git.exe", &["-C", &dst.to_string_lossy(), "pull", "--ff-only"]).unwrap_or_default();
                    let b = run_out(
                        "git.exe",
                        &["-C", &dst.to_string_lossy(), "submodule", "update", "--init", "--recursive"],
                    )
                    .unwrap_or_default();
                    format!("{a}\n{b}")
                }
            } else {
                std::fs::create_dir_all(Path::new(&target)).map_err(|e| e.to_string())?;
                if dry {
                    format!("（模拟）会 git clone --recursive {} {}", repo, dst.display())
                } else {
                    emit(&app, it.id, "install", 60, "克隆仓库（含 submodule，可能要几分钟）…");
                    run_out(
                        "git.exe",
                        &["clone", "--recursive", repo, &dst.to_string_lossy()],
                    )
                    .ok_or_else(|| "git clone 失败（PATH 里有 git 吗？）".to_string())?
                }
            }
        }
        Plan::Zip { url, strip } => {
            let zip = download(&app, it.id, url, &format!("{}.zip", it.id))?;
            let dst = Path::new(&target).join(it.id);
            if dry {
                format!("（模拟）会解压 {} → {}（strip {} 层）", zip.display(), dst.display(), strip)
            } else {
                unzip_into(&app, it.id, &zip, &dst, strip)?;
                format!("已解压到 {}（strip {} 层）", dst.display(), strip)
            }
        }
        Plan::Fetch { url, file } => {
            let dst_dir = Path::new(&target).join(it.id);
            std::fs::create_dir_all(&dst_dir).map_err(|e| e.to_string())?;
            let f = download(&app, it.id, url, file)?;
            let dst = dst_dir.join(file);
            if dry {
                format!("（模拟）下载 {} → {}", f.display(), dst.display())
            } else {
                std::fs::copy(&f, &dst).map_err(|e| format!("复制到 {} 失败: {e}", dst.display()))?;
                format!("已放到 {}", dst.display())
            }
        }
        Plan::Capability { cap, service, post } => {
            // Windows 可选组件（OpenSSH 这种）：DISM 加组件，不需要联网
            let mut ps = format!(
                "$ErrorActionPreference='Continue'; \
                 $c=(Get-WindowsCapability -Online -Name '{cap}'); \
                 if ($c.State -eq 'Installed') {{ 'already-installed' }} else {{ \
                   Add-WindowsCapability -Online -Name '{cap}' | Out-Null; 'installed' }}"
            );
            for p in post {
                ps.push_str(&format!("; {p}"));
            }
            if !service.is_empty() {
                ps.push_str(&format!(
                    "; Set-Service -Name {service} -StartupType Automatic -ErrorAction SilentlyContinue; \
                     Start-Service -Name {service} -ErrorAction SilentlyContinue; \
                     (Get-Service -Name {service}).Status"
                ));
            }
            if dry { format!("（模拟）会跑 DISM 可选组件 {cap}（服务 {service}）") }
            else { run_powershell(&app, it.id, &ps, true)? }
        }
        Plan::Winget { id: wid } => {
            if run_out("winget.exe", &["--version"]).is_none() {
                return Ok(format!(
                    "这台机器上没有 winget（应用安装程序），装不了「{}」。请到官网下载安装：{}",
                    it.name, it.url
                ));
            }
            if dry { format!("（模拟）会跑 winget install --id {} --silent", wid) }
            else {
                run_powershell(&app, it.id, &format!(
                    "winget install --id {wid} --accept-package-agreements --accept-source-agreements --disable-interactivity; exit $LASTEXITCODE"
                ), false)?
            }
        }
        Plan::WingetOverride { id: wid, extra } => {
            if run_out("winget.exe", &["--version"]).is_none() {
                return Ok(format!(
                    "这台机器上没有 winget（应用安装程序），装不了「{}」。请到官网下载安装：{}",
                    it.name, it.url
                ));
            }
            if dry { format!("（模拟）会跑 winget install --id {} --override \"{}\"", wid, extra) }
            else {
                // --override 会把安装器参数整串替掉，所以这里必须一次给全（含静默开关）
                run_powershell(&app, it.id, &format!(
                    "winget install --id {wid} --override \"{extra}\" --accept-package-agreements --accept-source-agreements --disable-interactivity; exit $LASTEXITCODE"
                ), false)?
            }
        }
        Plan::Pip { packages } => {
            let py = if run_out("python.exe", &["--version"]).is_some() {
                "python"
            } else if run_out("py.exe", &["-3", "--version"]).is_some() {
                "py -3"
            } else {
                return Ok(format!(
                    "没找到 Python。先装环境配置里的 Python，或到 {} 安装后重试。",
                    it.url
                ));
            };
            if dry {
                format!("（模拟）会跑 {py} -m pip install --user --upgrade {packages}")
            } else {
                run_powershell(&app, it.id, &format!(
                    "$env:NO_PROXY='*'; $env:no_proxy='*'; $env:HTTPS_PROXY=''; $env:HTTP_PROXY=''; \
                     {py} -m pip install --user --upgrade {packages}; exit $LASTEXITCODE"
                ), false)?
            }
        }
        Plan::Cargo { package } => {
            // Rust 工具链是 cargo 的来源；没有就先让用户装 Rust（清单里上一项），别去猜 rustup 直链
            if run_out("cargo.exe", &["--version"]).is_none() {
                return Ok(format!(
                    "没找到 cargo。先装「{}」，或者到 https://rustup.rs 装 Rust 工具链后重试。",
                    "Rust 工具链（rustup）"
                ));
            }
            if dry {
                format!("（模拟）会跑 cargo install --locked {package}")
            } else {
                run_powershell(&app, it.id, &format!(
                    "cargo install --locked {package}; exit $LASTEXITCODE"
                ), false)?
            }
        }
        Plan::FwSet { base, files } => {
            let cli = find_exe("sigrok-cli.exe", "C:\\Program Files\\sigrok\\sigrok-cli;C:\\Program Files\\sigrok;D:\\ENV;F:\\ENV;I:\\ENV")
                .ok_or_else(|| "先装 sigrok-cli（清单里上一项），再回来装这个固件".to_string())?;
            let fwdir = cli
                .parent()
                .map(|p| p.join("share").join("sigrok-firmware"))
                .ok_or_else(|| "找不到 sigrok-cli 的安装目录".to_string())?;
            let mut got: Vec<std::path::PathBuf> = Vec::new();
            for (src, dst) in files {
                let url = format!("{base}/{src}");
                got.push(download(&app, it.id, &url, dst)?);
            }
            let list = got.iter().map(|p| format!("'{}'", p.display())).collect::<Vec<_>>().join(",");
            let script = format!(
                "New-Item -ItemType Directory -Force -Path '{}' | Out-Null;                  Copy-Item -LiteralPath @({list}) -Destination '{}' -Force;                  (Get-ChildItem '{}' -Filter 'dreamsourcelab-*').Count",
                fwdir.display(),
                fwdir.display(),
                fwdir.display()
            );
            if dry {
                format!("（模拟）会下载 {} 个固件并复制到 {}（需要 UAC）", files.len(), fwdir.display())
            } else {
                run_powershell(&app, it.id, &script, true)?
            }
        }
        Plan::Download { url, file, args, elevated } => {
            let f = download(&app, it.id, url, file)?;
            let cmd = if f.extension().map(|e| e.eq_ignore_ascii_case("msi")).unwrap_or(false) {
                format!(
                    "$p=Start-Process msiexec.exe -ArgumentList '/i','\"{}\"','{}' -Wait -PassThru; exit $p.ExitCode",
                    f.display(),
                    args
                )
            } else {
                format!(
                    "$p=Start-Process -FilePath '{}' -ArgumentList '{}' -Wait -PassThru; exit $p.ExitCode",
                    f.display(),
                    args
                )
            };
            if dry { format!("（模拟）下载到 {}，会执行：{}", f.display(), cmd) }
            else { run_powershell(&app, it.id, &cmd, elevated)? }
        }
        Plan::WinUsb { hwids, label } => {
            let dir = Path::new(&target).join(it.id);
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let inf = dir.join(format!("kdock_{}.inf", it.id));
            let script = dir.join("install-winusb.ps1");
            std::fs::write(&inf, winusb_inf_text(it.id, label, hwids)).map_err(|e| e.to_string())?;
            std::fs::write(&script, WINUSB_INSTALL_PS).map_err(|e| e.to_string())?;
            emit(&app, it.id, "install", 30, "生成 WinUSB 驱动包…");
            if dry {
                format!("（模拟）会生成 {}，把 {} 绑定到 WinUSB（需要 UAC）", inf.display(), hwids.join("、"))
            } else {
                run_elevated_script(&app, it.id, &script)?
            }
        }
        Plan::DsView => {
            let root = Path::new(&target).join("dsview");
            let sigrok = root.join("sigrok");
            if dry {
                format!("（模拟）会装夜间版 sigrok-cli 到 {}，并从 DSView 安装目录复制/适配解码器", sigrok.display())
            } else {
                std::fs::create_dir_all(&sigrok).map_err(|e| e.to_string())?;
                let setup = download(
                    &app,
                    it.id,
                    "https://sigrok.org/download/binary/sigrok-cli/sigrok-cli-NIGHTLY-x86_64-release-installer.exe",
                    "sigrok-cli-nightly.exe",
                )?;
                emit(&app, it.id, "install", 55, "安装夜间版 sigrok-cli…");
                run_powershell(
                    &app,
                    it.id,
                    &format!(
                        "Start-Process -FilePath '{}' -ArgumentList '/S','/D={}' -Wait",
                        setup.display(),
                        sigrok.display()
                    ),
                    false,
                )?;
                // DSView 的解码器跟着 DSView 安装包走；优先本机已装的 DSView。
                let dec_src = [
                    "D:/DSview1.3.0/DSView/decoders",
                    "D:/DSview/DSView/decoders",
                    "C:/Program Files/DSView/decoders",
                    "C:/Program Files/DSView/DSView/decoders",
                    "C:/Program Files (x86)/DSView/decoders",
                ]
                .iter()
                .map(Path::new)
                .find(|p| p.is_dir())
                .ok_or_else(|| "没找到 DSView 的解码器目录，先安装 DSView（https://github.com/DreamSourceLab/DSView）".to_string())?;
                let dst = sigrok.join("share").join("libsigrokdecode").join("decoders");
                let script = root.join("prepare-decoders.py");
                std::fs::write(&script, include_str!("../../tools/dsview/prepare-decoders.py"))
                    .map_err(|e| e.to_string())?;
                emit(&app, it.id, "install", 75, "复制并适配 DSView 解码器…");
                let out = run_out(
                    "py.exe",
                    &["-3", &script.to_string_lossy(), &dec_src.to_string_lossy(), &dst.to_string_lossy()],
                )
                .or_else(|| {
                    run_out(
                        "python.exe",
                        &[&script.to_string_lossy(), &dec_src.to_string_lossy(), &dst.to_string_lossy()],
                    )
                })
                .ok_or_else(|| "需要 Python 3 来适配 DSView 解码器（环境配置里装 Python）".to_string())?;
                // FX2 固件 + FPGA 位流：先找 DSView 安装目录里的 res，没有再按官方仓库下载。
                let fw_dir = sigrok.join("share").join("sigrok-firmware");
                std::fs::create_dir_all(&fw_dir).map_err(|e| e.to_string())?;
                let res = dec_src.parent().map(|p| p.join("res"));
                for (src, dst_name) in [
                    ("DSLogicPlus.fw", "dreamsourcelab-dslogic-plus-fx2.fw"),
                    ("DSLogicPlus.bin", "dreamsourcelab-dslogic-plus-fpga.fw"),
                ] {
                    let local = res.as_ref().map(|r| r.join(src));
                    let target_file = fw_dir.join(dst_name);
                    if let Some(p) = local.filter(|p| p.is_file()) {
                        std::fs::copy(&p, &target_file).map_err(|e| e.to_string())?;
                    } else {
                        let url = format!(
                            "https://github.com/DreamSourceLab/DSView/raw/886b847c21c606df3138ce7ad8f8e8c363ee758b/DSView/res/{src}"
                        );
                        let f = download(&app, it.id, &url, dst_name)?;
                        std::fs::copy(&f, &target_file).map_err(|e| e.to_string())?;
                    }
                }
                format!("{}\n解码器：{} → {}\n固件：{}", out.trim(), dec_src.display(), dst.display(), fw_dir.display())
            }
        }
    };
    if let Ok(mut g) = SCAN_CACHE.lock() { *g = None; }   // 装完让下次扫描重新跑
    if let Ok(mut g) = PIP_CACHE.lock() { *g = None; }    // pip 包清单也要重取（刚装完的包才会出现）
    emit(&app, it.id, "done", 100, "完成");
    Ok(log)
}

/// WinUSB 驱动包：只引用 Windows 自带的 winusb.inf，不携带第三方 .sys。
/// 因此自签名目录 + 本机受信任证书就足够，不依赖厂商安装包和联网下载。
fn winusb_inf_text(id: &str, label: &str, hwids: &[&str]) -> String {
    let mut t = format!(
        "[Version]\r\n\
         Signature=\"$Windows NT$\"\r\n\
         Class=USBDevice\r\n\
         ClassGuid={{88BAE032-5A81-49f0-BC3D-A4FF138216D6}}\r\n\
         Provider=%ProviderName%\r\n\
         CatalogFile=kdock_{id}.cat\r\n\
         DriverVer=10/20/2026,1.0.0.0\r\n\r\n\
         [Manufacturer]\r\n\
         %ProviderName%=KdockDevices,NTamd64\r\n\r\n\
         [KdockDevices.NTamd64]\r\n"
    );
    for h in hwids {
        t.push_str(&format!("%DeviceDesc%=WinUSB_Install, {h}\r\n"));
    }
    t.push_str(
        "\r\n[WinUSB_Install]\r\n\
         Include=winusb.inf\r\n\
         Needs=WINUSB.NT\r\n\r\n\
         [WinUSB_Install.Services]\r\n\
         Include=winusb.inf\r\n\
         Needs=WINUSB.NT.Services\r\n\r\n\
         [WinUSB_Install.HW]\r\n\
         AddReg=WinUSB_AddReg\r\n\r\n\
         [WinUSB_AddReg]\r\n\
         HKR,,DeviceInterfaceGUIDs,0x10000,\"{8C3B9E11-6D77-4B0A-9D4E-5F2A1C7E9B31}\"\r\n\r\n\
         [Strings]\r\n\
         ProviderName=\"KDock\"\r\n",
    );
    t.push_str(&format!("DeviceDesc=\"{label} (WinUSB)\"\r\n"));
    t
}

/// 提权跑一个 .ps1。用 -File 而不是把脚本内容塞进 -Command，路径里有空格/中文也不会散架。
fn run_elevated_script(app: &tauri::AppHandle, id: &str, script: &Path) -> Result<String, String> {
    let tail = run_elevated_ps1(app, id, script)
        .map_err(|e| format!("驱动安装失败（需要确认 UAC）：\n{e}"))?;
    if tail.contains("Catalog signature: Invalid") {
        return Err(format!("驱动目录签名校验失败：\n{tail}"));
    }
    emit(app, id, "install", 95, "驱动已安装，正在重新枚举设备…");
    Ok(tail)
}

const WINUSB_INSTALL_PS: &str = r#"$ErrorActionPreference = 'Stop'
$inf = Get-ChildItem -LiteralPath $PSScriptRoot -Filter 'kdock_*.inf' | Select-Object -First 1
if (-not $inf) { Write-Output 'no-inf'; exit 2 }
$cat = [IO.Path]::ChangeExtension($inf.FullName, '.cat')
$cer = Join-Path $PSScriptRoot 'kdock-winusb.cer'
$cert = Get-ChildItem Cert:\LocalMachine\My |
    Where-Object { $_.Subject -eq 'CN=KDock WinUSB Driver' } |
    Sort-Object NotAfter -Descending | Select-Object -First 1
if (-not $cert) {
    $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=KDock WinUSB Driver' `
        -CertStoreLocation Cert:\LocalMachine\My -HashAlgorithm SHA256 `
        -KeyExportPolicy Exportable -NotAfter (Get-Date).AddYears(10)
}
Export-Certificate -Cert $cert -FilePath $cer -Force | Out-Null
Import-Certificate -FilePath $cer -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
Import-Certificate -FilePath $cer -CertStoreLocation Cert:\LocalMachine\TrustedPublisher | Out-Null
if (Test-Path -LiteralPath $cat) { Remove-Item -LiteralPath $cat -Force }
New-FileCatalog -Path $PSScriptRoot -CatalogFilePath $cat -CatalogVersion 2 | Out-Null
$sig = Set-AuthenticodeSignature -FilePath $cat -Certificate $cert -HashAlgorithm SHA256
Write-Output ("Catalog signature: " + $sig.Status)
& pnputil.exe /add-driver $inf.FullName /install
Write-Output ("pnputil=" + $LASTEXITCODE)
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& pnputil.exe /scan-devices
"#;

#[cfg(test)]
mod tests {
    use super::*;

    /// 清单是手写的长数组，最容易犯的错是复制粘贴留下重复 id（装的时候按 id 查，重复就永远命中最前面那条）。
    /// 顺手把几个"性质"也钉住：每条至少一个检测规则、pip 规则必须有包名。
    #[test]
    fn item_ids_are_unique_and_every_item_is_scannable() {
        let mut seen = std::collections::HashSet::new();
        for it in ITEMS {
            assert!(seen.insert(it.id), "重复的组件 id：{}", it.id);
            assert!(!it.name.trim().is_empty(), "{} 没有名字", it.id);
            assert!(!it.desc.trim().is_empty(), "{} 没有说明", it.id);
            assert!(!it.rules.is_empty(), "{} 没有任何检测规则", it.id);
            for r in it.rules {
                if r.kind == Kind::Pip {
                    assert!(!r.a.trim().is_empty(), "{} 的 pip 规则缺包名", it.id);
                }
            }
            // 有自动安装方式的才能"一键装"；Manual 的卡片上只给官网
            if matches!(it.plan, Plan::Manual) {
                assert!(!it.url.trim().is_empty(), "{} 只能手动装，必须给官网地址", it.id);
            }
        }
    }

    #[test]
    fn winusb_inf_binds_only_composite_interfaces() {
        let t = winusb_inf_text(
            "stlink",
            "ST-Link Debug",
            &["USB\\VID_0483&PID_374B&MI_00", "USB\\VID_0483&PID_374E&MI_00"],
        );
        assert!(t.contains("CatalogFile=kdock_stlink.cat"));
        assert!(t.contains("%DeviceDesc%=WinUSB_Install, USB\\VID_0483&PID_374B&MI_00"));
        assert!(t.contains("%DeviceDesc%=WinUSB_Install, USB\\VID_0483&PID_374E&MI_00"));
        assert!(t.contains("Include=winusb.inf"));
        assert!(t.contains("Needs=WINUSB.NT.Services"));
        // 复合设备的父节点不能绑：绑了会把同设备的串口一起吞掉
        assert!(!t.contains("%DeviceDesc%=WinUSB_Install, USB\\VID_0483&PID_374B\r\n"));
    }

    #[test]
    fn driver_inf_matching_is_exact_not_substring() {
        let infs = r#"
Published Name:     oem81.inf
Original Name:      kdock_wchlink.inf
Published Name:     oem105.inf
Original Name:      wchlinkwdm.inf
"#;
        assert!(has_original_inf(infs, "wchlinkwdm.inf"));
        assert!(!has_original_inf(infs, "wchlink.inf"));
        assert!(!has_original_inf(infs, "wchlinke.inf"));
    }

    #[test]
    fn wchlink_installed_requires_ready_driver_or_registered_package_without_device() {
        assert!(wch_driver_installed(true, true, false));
        assert!(wch_driver_installed(false, false, true));
        assert!(!wch_driver_installed(false, true, true));
        assert!(!wch_driver_installed(false, false, false));
    }

    #[test]
    fn wchlink_package_finds_only_the_vendor_driver() {
        let root = std::env::temp_dir().join(format!("kdock-wch-{}", std::process::id()));
        let nested = root.join("Drv_Link");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(nested.join("CH372DRV_S.exe"), b"unrelated").unwrap();
        std::fs::write(nested.join(WCH_LINK_DRIVER), b"driver").unwrap();
        let got = find_named_file(&root, WCH_LINK_DRIVER, 4).expect("vendor driver");
        assert_eq!(got.file_name().unwrap().to_string_lossy(), WCH_LINK_DRIVER);
        assert!(find_named_file(&root, "CH372DRV_S.exe", 4).is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn wchlink_uses_the_vendor_driver_flow() {
        let it = ITEMS.iter().find(|x| x.id == "wchlink").expect("wchlink item");
        assert!(matches!(it.plan, Plan::WchLink));
        assert!(it.rules.iter().any(|r| r.kind == Kind::Inf && r.a == "wchlinkwdm.inf"));
        assert!(it.rules.iter().any(|r| r.kind == Kind::Device && r.a == "WCH-LinkRV"));
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a connected WCH-Link / WCH-LinkE probe"]
    fn wchlink_live_status_reports_the_real_interface() {
        let it = ITEMS.iter().find(|x| x.id == "wchlink").expect("wchlink item");
        let got = scan_one(it, &pnputil_infs());
        assert_eq!(got["detected"], json!(true));
        assert_eq!(got["driverReady"], json!(true));
        assert_eq!(got["installed"], json!(true));
        assert_eq!(got["warning"], json!(""));
        let detail = got["detail"].as_str().unwrap_or("");
        assert!(detail.contains("WCH-LinkRV"), "{detail}");
        assert!(detail.contains("WCH CMSIS-DAP"), "{detail}");
        assert!(detail.contains("wch.cn"), "{detail}");
        assert!(detail.contains("WCHLink_A64"), "{detail}");
        assert!(detail.contains("WinUSB"), "{detail}");
    }

    #[test]
    fn stlink_plan_is_one_click_and_covers_common_pids() {
        let it = ITEMS.iter().find(|x| x.id == "stlink").expect("stlink item");
        match it.plan {
            Plan::WinUsb { hwids, .. } => {
                assert!(hwids.iter().any(|h| h.contains("PID_3748")));
                assert!(hwids.iter().any(|h| h.contains("PID_374B&MI_00")));
            }
            _ => panic!("ST-Link should install through WinUSB without a vendor download"),
        }
    }

    #[test]
    fn install_exit_codes_distinguish_failure_and_reboot_required() {
        assert!(install_exit_result(0, "ok".into(), "install").is_ok());
        let reboot = install_exit_result(3010, "done".into(), "driver").unwrap();
        assert!(reboot.contains(REBOOT_REQUIRED_MARKER));
        let reboot_text = install_exit_result(0, "A reboot is required".into(), "driver").unwrap();
        assert!(reboot_text.contains(REBOOT_REQUIRED_MARKER));
        let denied = install_exit_result(5, "access denied".into(), "driver").unwrap_err();
        assert!(denied.contains("退出码 5"));
    }

    #[cfg(windows)]
    #[test]
    fn run_out_status_preserves_native_exit_code() {
        let (code, _) = run_out_status("cmd.exe", &["/C", "exit 7"]).expect("cmd should run");
        assert_eq!(code, 7);
    }

    #[cfg(windows)]
    #[test]
    fn run_out_status_captures_stdout_and_stderr() {
        let (code, out) =
            run_out_status("cmd.exe", &["/C", "echo capture-ok & echo err-ok 1>&2"])
                .expect("cmd should run");
        assert_eq!(code, 0);
        assert!(out.contains("capture-ok"), "stdout missing: {out}");
        assert!(out.contains("err-ok"), "stderr missing: {out}");
    }

    #[test]
    #[ignore = "requires a connected Infineon DAS JDS TriBoard"]
    fn infineon_triboard_is_detected_with_its_com_port() {
        let item = ITEMS
            .iter()
            .find(|it| it.id == "infineon_das")
            .expect("infineon_das item");
        let got = scan_one(item, "");
        assert_eq!(got["installed"], json!(true), "{}", got["detail"]);
        assert!(
            got["detail"].as_str().unwrap_or("").contains("COM"),
            "detail should include the DAS JDS COM port: {}",
            got["detail"]
        );
    }

    #[test]
    #[ignore = "requires a connected SEGGER J-Link / J-Link OB"]
    fn jlink_probe_is_detected_with_its_com_port() {
        let item = ITEMS
            .iter()
            .find(|it| it.id == "jlink_probe")
            .expect("jlink_probe item");
        let got = scan_one(item, "");
        assert_eq!(got["installed"], json!(true), "{}", got["detail"]);
        assert!(
            got["detail"].as_str().unwrap_or("").contains("COM"),
            "detail should include the J-Link CDC COM port: {}",
            got["detail"]
        );
        assert!(
            got["detail"].as_str().unwrap_or("").contains("J-Link-OB-RA4M2-Full"),
            "detail should include the probe product name: {}",
            got["detail"]
        );
    }

    #[test]
    #[ignore = "requires a connected CMSIS-DAP probe"]
    fn cmsis_dap_probe_is_detected() {
        let item = ITEMS
            .iter()
            .find(|it| it.id == "cmsis_dap_probe")
            .expect("cmsis_dap_probe item");
        let got = scan_one(item, "");
        assert_eq!(got["installed"], json!(true), "{}", got["detail"]);
    }

    /// pip 类组件的检测走的是「一次 pip list 全量拿，再内存查」，这里验证那条链路真的通。
    #[test]
    #[ignore = "manual: needs Python with pip on this machine"]
    fn pip_inventory_finds_installed_packages() {
        let inv = pip_inventory();
        assert!(inv.len() > 5, "pip 清单应当有内容，实际 {} 条", inv.len());
        assert!(
            pip_show("pip").is_some(),
            "pip 自己一定在清单里（扫描链路可能没走通）"
        );
        assert!(pip_show("definitely-not-a-real-package-xyz").is_none());
    }
}

