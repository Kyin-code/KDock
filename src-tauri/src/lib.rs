//! Tauri 端：连接管理 + 命令桥接。
//!
//! 串口 / TCP Client / TCP Server / UDP 四种传输都收敛在 [`transport::Conn`] 上，
//! 命令层不区分传输类型；HEX 编解码与行尾处理只有 `kdock-core` 里那一份。

mod agent;
mod agent_port;
mod android;
mod app_update;
mod atomic_file;
mod checksum;
mod debug;
mod desktop_ui;
mod device_command;
mod env_setup;
mod high_res_timer;
mod kbview;
use kbview as shared_browser;
mod logic;
mod netcapture;
mod netfs;
mod netip;
mod ocr;
mod process_guard;
mod runtime_graph;
mod remote_screen;
mod scope;
mod wave;
mod shell;
mod ssh_auth;
mod storage;
mod text_diff;
mod theme_wallpaper;
mod transport;
pub mod usb;
pub mod usbcapture;
mod upgrade;
mod webview2;
#[cfg(windows)]
mod window_frame;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serialport::{SerialPortInfo, SerialPortType};
use tauri::{AppHandle, Emitter, Manager, State};

use kdock_core::hex;
use kdock_core::lineending::LineEnding;
use kdock_core::session::{now_ms, Direction, LogLine, SessionLog};

use transport::{Conn, Endpoint};

const READ_CHUNK: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RxFramingMode {
    Auto,
    Line,
    Idle,
}

impl RxFramingMode {
    fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "line" => Self::Line,
            "idle" => Self::Idle,
            _ => Self::Auto,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Line => "line",
            Self::Idle => "idle",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RxFramingConfig {
    mode: RxFramingMode,
    gap_ms: u64,
}

impl Default for RxFramingConfig {
    fn default() -> Self {
        Self {
            mode: RxFramingMode::Auto,
            gap_ms: 20,
        }
    }
}

impl RxFramingConfig {
    fn sanitized(mode: RxFramingMode, gap_ms: u64) -> Self {
        Self {
            mode,
            gap_ms: gap_ms.clamp(4, 1000),
        }
    }

    /// Poll often enough to notice the configured idle gap, but never make
    /// shutdown/close wait for a large user-selected timeout.
    fn poll_timeout(self) -> Duration {
        Duration::from_millis(self.gap_ms.clamp(4, 50))
    }
}

#[derive(Debug, Clone, Serialize)]
struct RxFramingView {
    mode: &'static str,
    gap_ms: u64,
}

// ── 展示用结构 ────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
pub struct PortInfo {
    pub port_name: String,
    pub port_type: String,
    pub description: Option<String>,
    /// Windows 上的"友好名"，例如 "USB-SERIAL CH340 (COM7)"（best-effort）
    pub friendly: Option<String>,
    pub manufacturer: Option<String>,
    pub serial_number: Option<String>,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
}

fn describe(info: &SerialPortInfo) -> PortInfo {
    let mut out = PortInfo {
        port_name: info.port_name.clone(),
        port_type: "unknown".into(),
        description: None,
        friendly: friendly_of(&info.port_name),
        manufacturer: None,
        serial_number: None,
        vid: None,
        pid: None,
    };
    match &info.port_type {
        SerialPortType::UsbPort(usb) => {
            out.port_type = "usb".into();
            out.vid = Some(usb.vid);
            out.pid = Some(usb.pid);
            out.serial_number = usb.serial_number.clone();
            out.manufacturer = usb.manufacturer.clone();
            out.description = usb
                .product
                .clone()
                .or_else(|| usb.manufacturer.clone())
                .or_else(|| Some(format!("USB {:04X}:{:04X}", usb.vid, usb.pid)));
        }
        SerialPortType::PciPort => out.port_type = "pci".into(),
        SerialPortType::BluetoothPort => out.port_type = "bluetooth".into(),
        SerialPortType::Unknown => {}
    }
    out
}

/// 断线自动重连开关（TCP Client；串口不重连——串口掉了多半是拔了线）
static AUTO_RECONNECT: AtomicBool = AtomicBool::new(true);

#[tauri::command]
fn set_auto_reconnect(v: bool) {
    AUTO_RECONNECT.store(v, Ordering::Relaxed);
}

/// 断线后在后台重连：每 1.5s 试一次，最多 ~20 次；期间报 reconnecting/reconnected 事件。
/// 有"独占连接"的操作(升级/收发文件)在跑时跳过，别去抢；且不跨 5s TCP 建连持有 `LINK_OP`。
fn spawn_reconnect(
    app: AppHandle,
    st: Arc<AppState>,
    ep: Endpoint,
    session: u64,
    already_marked: bool,
) {
    if st.link_session.load(Ordering::SeqCst) != session {
        // 切换/断开路径已在 lifecycle 锁内清掉旧会话的 reconnecting；
        // 这里绝不能再清，否则会误清后续新会话的 reconnecting。
        return;
    }
    if !already_marked && st.reconnecting.swap(true, Ordering::SeqCst) {
        return;
    }
    st.reconnect_attempt.store(0, Ordering::SeqCst);
    std::thread::spawn(move || {
        let mut connected = false;
        let mut i = 0u32;
        while i < 20 {
            if st.link_session.load(Ordering::SeqCst) != session
                || !AUTO_RECONNECT.load(Ordering::Relaxed)
            {
                break;
            }
            // 有独占连接操作（如固件升级）持有当前槽位 op_lock 时暂停重连，不消耗重试次数也不清 endpoint
            if st.op_lock.try_lock().is_err() {
                std::thread::sleep(std::time::Duration::from_millis(500));
                continue;
            }
            if st.link.lock().expect("link mutex").is_some() {
                connected = true;
                break;
            }
            i += 1;
            st.reconnect_attempt.store(i, Ordering::SeqCst);
            let _ = app.emit(
                "link://reconnecting",
                serde_json::json!({ "slot_id": st.slot_id, "attempt": i }),
            );
            std::thread::sleep(std::time::Duration::from_millis(1500));
            if st.link_session.load(Ordering::SeqCst) != session
                || !AUTO_RECONNECT.load(Ordering::Relaxed)
            {
                break;
            }
            // 先试探 op_lock 确认当前槽位无独占升级/文件操作，再立刻释放锁去建连，
            // 避免 5s connect_timeout 期间卡住用户手动断开并切换新设备。
            {
                let Ok(_probe) = st.op_lock.try_lock() else {
                    continue;
                };
                if st.link_session.load(Ordering::SeqCst) != session
                    || st.link.lock().expect("link mutex").is_some()
                {
                    break;
                }
            }
            match transport::open_endpoint(&ep) {
                Ok(mut conn) => {
                    let Ok(guard) = st.op_lock.try_lock() else {
                        conn.shutdown();
                        continue;
                    };
                    if st.link_session.load(Ordering::SeqCst) != session
                        || !AUTO_RECONNECT.load(Ordering::Relaxed)
                        || st.link.lock().expect("link mutex").is_some()
                    {
                        conn.shutdown();
                        drop(guard);
                        break;
                    }
                    let stop = Arc::new(AtomicBool::new(false));
                    if start_reader(
                        app.clone(), st.clone(), conn, session, stop,
                        Some(ReaderStart::Reconnected(i)),
                    ).is_ok() {
                        // The new reader may already have disconnected. Its
                        // retry state and events belong to the next cycle.
                        connected = true;
                        drop(guard);
                        break;
                    }
                    drop(guard);
                }
                Err(_) => {}
            }
        }
        if !connected {
            let should_emit_failed = {
                let op_guard = st.op_lock.try_lock().ok();
                let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
                if st.link_session.load(Ordering::SeqCst) == session {
                    st.reconnecting.store(false, Ordering::SeqCst);
                    st.reconnect_attempt.store(0, Ordering::SeqCst);
                    if op_guard.is_some()
                        && st.link.lock().expect("link mutex").is_none()
                        && st.listener.lock().expect("listener mutex").is_none()
                    {
                        *st.endpoint.lock().expect("endpoint mutex") = None;
                        *st.opened_at.lock().expect("opened mutex") = None;
                    }
                    op_guard.is_some() && AUTO_RECONNECT.load(Ordering::Relaxed)
                } else {
                    false
                }
            };
            if should_emit_failed {
                emit_link_state(&app, st.slot_id, "reconnect-failed");
            }
        }
    });
}

// ── 屏幕捕获：DXGI 桌面复制(screenshots crate) -> JPEG -> base64 推给前端 ──
// 帧率/画质都可调；1:1 显示还是适应窗口由前端决定（这里永远给原始分辨率）。
static CAP_STOP: LazyLock<Mutex<Option<Arc<AtomicBool>>>> = LazyLock::new(|| Mutex::new(None));
/// 每次"开始"生成一个新的会话号，事件里带上它；前端只认自己那一次的会话，
/// 否则上一路捕获线程退出时发的 `stopped` 会把新会话的状态顶成"已停止"
/// （4K 屏上表现为：画面还在刷，状态却显示已停止）。
static CAP_SESSION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize)]
pub struct MonitorInfo {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
}

#[cfg(windows)]
#[tauri::command]
fn capture_list() -> Result<Vec<MonitorInfo>, String> {
    let screens = screenshots::Screen::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    Ok(screens
        .iter()
        .enumerate()
        .map(|(i, s)| MonitorInfo {
            id: i as u32,
            name: format!("显示器 {} · {}x{}", i + 1, s.display_info.width, s.display_info.height),
            width: s.display_info.width,
            height: s.display_info.height,
        })
        .collect())
}

#[cfg(not(windows))]
#[tauri::command]
fn capture_list() -> Result<Vec<MonitorInfo>, String> {
    Err("屏幕捕获目前只做了 Windows(DXGI)".into())
}

#[cfg(windows)]
#[tauri::command]
fn capture_start(app: AppHandle, monitor: usize, fps: u32, quality: u8) -> Result<u64, String> {
    capture_stop();
    let stop = Arc::new(AtomicBool::new(false));
    *CAP_STOP.lock().expect("capture mutex") = Some(stop.clone());
    // 会话号：这一路捕获线程的"身份证"，事件都带着它
    let session = CAP_SESSION.fetch_add(1, Ordering::Relaxed) + 1;
    let app2 = app.clone();
    std::thread::spawn(move || {
        fn fail(app: &AppHandle, session: u64, msg: String) {
            let _ = app.emit(
                "capture://error",
                serde_json::json!({ "session": session, "msg": msg }),
            );
            let _ = app.emit("capture://stopped", serde_json::json!({ "session": session }));
        }
        let screens = match screenshots::Screen::all() {
            Ok(s) => s,
            Err(e) => {
                fail(&app2, session, format!("枚举显示器失败: {e}"));
                return;
            }
        };
        let screen = match screens.get(monitor) {
            Some(s) => s,
            None => {
                fail(&app2, session, "显示器序号不对".to_string());
                return;
            }
        };
        let fps = fps.clamp(1, 30);
        let frame_ms = (1000 / fps) as u64;
        let quality = quality.clamp(20, 95);
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let t0 = Instant::now();
            match screen.capture() {
                Ok(img) => {
                    let (w, h) = (img.width(), img.height());
                    let rgb = image::DynamicImage::ImageRgba8(img).into_rgb8();
                    let mut buf: Vec<u8> = Vec::with_capacity(256 * 1024);
                    use image::ImageEncoder;
                    let ok = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, quality)
                        .write_image(rgb.as_raw(), w, h, image::ColorType::Rgb8.into())
                        .is_ok();
                    if ok && !buf.is_empty() {
                        let _ = app2.emit(
                            "capture://frame",
                            serde_json::json!({
                                "session": session,
                                "w": w, "h": h, "ts": now_ms(),
                                "bytes": buf.len(),
                                "data": upgrade::b64_encode(&buf),
                            }),
                        );
                    }
                }
                Err(e) => {
                    let _ = app2.emit(
                        "capture://error",
                        serde_json::json!({ "session": session, "msg": format!("抓屏失败: {e}") }),
                    );
                    std::thread::sleep(std::time::Duration::from_millis(500));
                }
            }
            let used = t0.elapsed().as_millis() as u64;
            if used < frame_ms {
                std::thread::sleep(std::time::Duration::from_millis(frame_ms - used));
            }
        }
        let _ = app2.emit("capture://stopped", serde_json::json!({ "session": session }));
    });
    Ok(session)
}

#[cfg(not(windows))]
#[tauri::command]
fn capture_start(
    _app: AppHandle,
    _monitor: usize,
    _fps: u32,
    _quality: u8,
) -> Result<u64, String> {
    Err("屏幕捕获目前只做了 Windows(DXGI)".into())
}

#[tauri::command]
fn capture_stop() {
    if let Some(s) = CAP_STOP.lock().expect("capture mutex").take() {
        s.store(true, Ordering::Relaxed);
    }
}

// ── 烧录：直接跑外部烧录器（openocd / J-Link / STM32CubeProgrammer），输出流式回前端 ──
static FLASH_CHILD: LazyLock<Mutex<Option<Arc<Mutex<std::process::Child>>>>> =
    LazyLock::new(|| Mutex::new(None));
static FLASH_RUN_SEQ: AtomicU64 = AtomicU64::new(0);

#[tauri::command]
fn flash_run(app: AppHandle, exe: String, args: Vec<String>) -> Result<(), String> {
    let run_id = FLASH_RUN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    // 先收掉上一个
    {
        let mut g = FLASH_CHILD.lock().expect("flash mutex");
        if let Some(c) = g.take() {
            if let Ok(mut c) = c.lock() {
                process_guard::terminate_tree(&mut c);
            }
        }
    }
    let _ = app.emit("flash://log", format!("> {} {}\n", exe, args.join(" ")));
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(&args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：别弹黑框
    }
    cmd.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    let mut child = process_guard::spawn(&mut cmd)
        .map_err(|e| format!("启动 {exe} 失败: {e}"))?;
    let out = child.stdout.take();
    let err = child.stderr.take();
    let out_handle = out.map(|o| {
        let a = app.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let mut reader = std::io::BufReader::new(o);
            let mut buf = Vec::new();
            while reader.read_until(b'\n', &mut buf).unwrap_or(0) > 0 {
                let line = crate::shell::decode(&buf);
                buf.clear();
                if FLASH_RUN_SEQ.load(Ordering::SeqCst) == run_id {
                    let _ = a.emit("flash://log", line);
                }
            }
        })
    });
    let err_handle = err.map(|e2| {
        let a = app.clone();
        std::thread::spawn(move || {
            use std::io::BufRead;
            let mut reader = std::io::BufReader::new(e2);
            let mut buf = Vec::new();
            while reader.read_until(b'\n', &mut buf).unwrap_or(0) > 0 {
                let line = crate::shell::decode(&buf);
                buf.clear();
                if FLASH_RUN_SEQ.load(Ordering::SeqCst) == run_id {
                    let _ = a.emit("flash://log", line);
                }
            }
        })
    });
    let shared = Arc::new(Mutex::new(child));
    *FLASH_CHILD.lock().expect("flash mutex") = Some(shared.clone());
    let a2 = app.clone();
    std::thread::spawn(move || loop {
        // 用 try_wait 轮询，别在锁里 wait（否则 flash_stop 的 kill 拿不到锁）
        let done = {
            match shared.lock() {
                Ok(mut c) => match c.try_wait() {
                    Ok(Some(s)) => Some(s.code().unwrap_or(-1)),
                    Ok(None) => None,
                    Err(_) => Some(-1),
                },
                Err(_) => Some(-1),
            }
        };
        if let Some(code) = done {
            if let Some(h) = out_handle {
                let _ = h.join();
            }
            if let Some(h) = err_handle {
                let _ = h.join();
            }
            if FLASH_RUN_SEQ.load(Ordering::SeqCst) == run_id {
                let _ = a2.emit("flash://done", code);
            }
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    });
    Ok(())
}

/// 列出烧录器可用的"器件/适配器"清单：
/// 本机没找到 JLinkDevices.xml，就用 **openocd 自带的 scripts**（target/interface/board 三类 cfg），
/// 这也正是我们烧录用的一套。返回 [{name, desc, group}]，前端做 J-Flash 那种搜索选择。
#[tauri::command]
async fn flash_scripts(kind: String, scripts_dir: Option<String>) -> Result<Vec<serde_json::Value>, String> {
    // 扫盘 + 读上百个 .cfg，放到阻塞线程池，别让首开烧录页卡住 webview
    tauri::async_runtime::spawn_blocking(move || flash_scripts_blocking(kind, scripts_dir))
        .await
        .map_err(|e| format!("器件库扫描线程失败：{e}"))?
}

fn flash_scripts_blocking(kind: String, scripts_dir: Option<String>) -> Result<Vec<serde_json::Value>, String> {
    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    if let Some(d) = scripts_dir.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
        roots.push(std::path::PathBuf::from(d));
    }
    // 1) 从 PATH 里的 openocd 推它的 scripts 目录
    if let Some(o) = run_capture(std::path::Path::new("where"), &["openocd"], 3000) {
        if let Some(line) = o.lines().next() {
            if let Some(bin) = std::path::Path::new(line.trim()).parent() {
                roots.push(bin.join("..").join("share").join("openocd").join("scripts"));
            }
        }
    }
    // 2) 常见安装位置兜底
    for base in ["F:/ENV", "C:/", "D:/ENV", "C:/Program Files"] {
        if let Ok(rd) = std::fs::read_dir(base) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n.to_lowercase().contains("openocd") {
                    roots.push(e.path().join("share").join("openocd").join("scripts"));
                }
            }
        }
    }
    let kinds: Vec<String> = if kind == "all" {
        vec!["target".into(), "interface".into(), "board".into()]
    } else {
        vec![kind.clone()]
    };
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut used_root: Option<std::path::PathBuf> = None;
    for root in roots.iter() {
        if used_root.is_some() {
            break;
        }
        if !root.is_dir() {
            continue;
        }
        used_root = Some(root.clone());
        for k in kinds.iter() {
            let dir = root.join(k);
            let rd = match std::fs::read_dir(&dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            for e in rd.flatten() {
                let path = e.path();
                let name = e.file_name().to_string_lossy().to_string();
                if !name.ends_with(".cfg") {
                    continue;
                }
                let stem = name.trim_end_matches(".cfg").to_string();
                // 第一行注释通常就是芯片/适配器说明
                let desc = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|t| {
                        t.lines()
                            .map(|l| l.trim_start_matches('#').trim().to_string())
                            .find(|l| !l.is_empty() && !l.starts_with("SPDX") && !l.starts_with("Copyright"))
                    })
                    .unwrap_or_default();
                out.push(serde_json::json!({
                    "name": stem, "desc": desc, "group": k,
                    "file": name, "path": path.to_string_lossy(),
                }));
            }
        }
    }
    out.sort_by(|a, b| {
        a["group"].as_str().cmp(&b["group"].as_str()).then(
            a["name"].as_str().unwrap_or("").cmp(b["name"].as_str().unwrap_or("")),
        )
    });
    if out.is_empty() {
        return Err("没找到 openocd 的 scripts 目录（看看 openocd 是否在 PATH 里）".into());
    }
    Ok(out)
}

/// 去掉 Windows 原生那圈"窗体边框"（WS_CAPTION）：留着 WS_THICKFRAME 所以还能拖边改大小/贴边。
/// 顺手让 DWM 保持圆角，避免变成硬直角。
#[cfg(windows)]
trait NativeWindowHandle {
    fn native_hwnd(&self) -> Option<isize>;
}

impl NativeWindowHandle for tauri::Window {
    fn native_hwnd(&self) -> Option<isize> {
        self.hwnd().ok().map(|h| h.0 as isize)
    }
}

impl NativeWindowHandle for tauri::WebviewWindow {
    fn native_hwnd(&self) -> Option<isize> {
        self.hwnd().ok().map(|h| h.0 as isize)
    }
}

fn strip_native_frame(window: &impl NativeWindowHandle) {
    // 反复调用是安全的：DWM 在最大化/还原/激活时会把这些属性重画回默认值
    const GWL_STYLE: i32 = -16;
    const GWL_EXSTYLE: i32 = -20;
    const WS_CAPTION: isize = 0x00C0_0000;
    const WS_THICKFRAME: isize = 0x0004_0000;   // 连它一起去掉：那 2~7px 的 frame 会被系统画成主题色
    const WS_MINIMIZEBOX: isize = 0x0002_0000;
    const WS_MAXIMIZEBOX: isize = 0x0001_0000;
    const WS_EX_APPWINDOW: isize = 0x0004_0000; // 明确要求"任务栏上要有按钮"
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    }
    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(hwnd: isize, attr: u32, value: *const i32, size: u32) -> i32;
    }
    let Some(hwnd) = window.native_hwnd() else { return };
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        // 彻底无边框：CAPTION/THICKFRAME 都不要（拖拽/缩放我们在前端自己做）
        let new_style = (style & !WS_CAPTION & !WS_THICKFRAME) | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
        SetWindowLongPtrW(hwnd, GWL_STYLE, new_style);
        // 顺确保有 APPWINDOW（任务栏按钮）= 有；没有它的话无边框窗口可能不出现在任务栏上
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        if ex & WS_EX_APPWINDOW == 0 {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_APPWINDOW);
        }
        SetWindowPos(hwnd, 0, 0, 0, 0, 0,
            SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        // DWMWA_WINDOW_CORNER_PREFERENCE(33) = DWMWCP_ROUND(2)：保住 Win11 圆角
        let pref: i32 = 2;
        DwmSetWindowAttribute(hwnd, 33, &pref, std::mem::size_of::<i32>() as u32);
        // DWMWA_BORDER_COLOR(34) = DWMWA_COLOR_NONE(0xFFFFFFFE)：去掉顶上那条系统描边（常见是一条蓝线）
        // 注意：值要按 COLORREF(DWORD) 传；Win11 22H2+ 才支持，老系统会返回错误（忽略即可）
        let none: u32 = 0xFFFF_FFFE;
        let _ = DwmSetWindowAttribute(hwnd, 34, &none as *const u32 as *const i32, std::mem::size_of::<u32>() as u32);
        // DWMWA_USE_IMMERSIVE_DARK_MODE(20)：让系统描边/阴影跟随深色，进一步减少"亮线"
        let dark: i32 = 1;
        let _ = DwmSetWindowAttribute(hwnd, 20, &dark, std::mem::size_of::<i32>() as u32);
    }
}

// ── 无边框窗口：把原生非客户区**彻底**清零 ──────────────────────────────
// 只清 WS_CAPTION/WS_THICKFRAME 是不够的：Win11 会给"看起来还带边框"的窗口画一圈系统描边
// （右/下边尤其明显就是那条蓝线），而且窗口被 window-state 直接恢复成最大化时
// 不会走 `win_ctl`，没人把它贴回工作区 → 盖住任务栏、任务栏点不动。
// 这里用**子类化窗口过程**处理 WM_NCCALCSIZE：返回 0 且不改参数 = 客户区就是整个窗口，
// 这是"无边框"的标准做法，与 Windows 版本无关；DWM 那几个属性只当补充手段。
/// 每个窗口“原子过程”的存放位置名。用窗口属性（SetProp/GetProp）存，
/// 而不是全局变量 —— 主窗口和启动画面**各自**都要装一次子类化，
/// 全局变量会导致"只有第一个装的窗口生效"（启动画面就是这么漏出一条边的）。
#[cfg(windows)]
const KDOCK_WNDPROC_PROP: &str = "kdock_orig_wndproc";

#[cfg(windows)]
unsafe extern "system" fn kdock_wndproc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize {
    const WM_NCCALCSIZE: u32 = 0x0083;
    const WM_GETMINMAXINFO: u32 = 0x0024;
    const WM_STYLECHANGING: u32 = 0x007C;
    const WM_STYLECHANGED: u32 = 0x007D;
    const GWL_STYLE: isize = -16;
    const WS_CAPTION: isize = 0x00C0_0000;
    const WS_THICKFRAME: isize = 0x0004_0000;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_FRAMECHANGED: u32 = 0x0020;
    #[link(name = "user32")]
    extern "system" {
        fn CallWindowProcW(p: isize, h: isize, m: u32, w: usize, l: isize) -> isize;
        fn DefWindowProcW(h: isize, m: u32, w: usize, l: isize) -> isize;
        fn MonitorFromWindow(h: isize, flags: u32) -> isize;
        fn GetMonitorInfoW(mon: isize, info: *mut MONITORINFO) -> i32;
        fn GetPropW(h: isize, name: *const u16) -> isize;
        fn GetWindowLongPtrW(h: isize, index: i32) -> isize;
        fn SetWindowLongPtrW(h: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(h: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    }
    #[repr(C)]
    struct POINT {
        x: i32,
        y: i32,
    }
    #[repr(C)]
    struct RECT {
        l: i32,
        t: i32,
        r: i32,
        b: i32,
    }
    #[repr(C)]
    struct MONITORINFO {
        cb: u32,
        rc: RECT,
        work: RECT,
        flags: u32,
    }
    #[repr(C)]
    struct MINMAXINFO {
        pt_reserved: POINT,
        pt_max_size: POINT,
        pt_max_position: POINT,
        pt_min_track: POINT,
        pt_max_track: POINT,
    }
    // WM_NCCALCSIZE(wParam=TRUE)：返回 0、不动 NCCALCSIZE_PARAMS → 非客户区为零
    if msg == WM_NCCALCSIZE && wparam != 0 {
        return 0;
    }
    // WM_STYLECHANGING：**从根上拦住"边框被加回来"**。
    // 为什么要拦：tao 每次改窗口标志（显示、最大化、置顶…）都会 `SetWindowLongW(GWL_STYLE, ...)`
    // 把整套样式重写一遍，而那套样式里**带着 WS_CAPTION/WS_THICKFRAME**（见 tao
    // `WindowState::to_window_styles`，它只在 CHILD 窗口上才去掉这两个位）。
    // 结果就是：我们启动时清掉的边框，会在 window-state 恢复/窗口显示那一刻被原样加回来 ——
    // 用户看到的就是"顶上三条边"，以及最大化时按整屏算尺寸把任务栏盖住。
    // 定时器每 300ms 补一次只是事后扑火（中间那几百毫秒照样露边），这里直接改掉"即将写入的样式"。
    if msg == WM_STYLECHANGING && wparam as isize == GWL_STYLE && lparam != 0 {
        let st = lparam as *mut u32; // STYLESTRUCT { styleOld: u32, styleNew: u32 }
        if !st.is_null() {
            let proposed = *st.add(1) as isize;
            *st.add(1) = (proposed & !WS_CAPTION & !WS_THICKFRAME) as u32;
        }
        return 0;
    }
    // WM_STYLECHANGED：兜底。万一有别的路径绕过 STYLECHANGING 直接落样式，这里立刻再清一次。
    // 递归保护靠"比较"：清干净之后样式就相等了，不会再触发 SetWindowLongPtrW，循环自然停止。
    if msg == WM_STYLECHANGED && wparam as isize == GWL_STYLE {
        unsafe {
            let cur = GetWindowLongPtrW(hwnd, GWL_STYLE as i32);
            let cleaned = cur & !WS_CAPTION & !WS_THICKFRAME;
            if cleaned != cur {
                SetWindowLongPtrW(hwnd, GWL_STYLE as i32, cleaned);
                SetWindowPos(
                    hwnd, 0, 0, 0, 0, 0,
                    SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
        }
    }
    // WM_GETMINMAXINFO：**必须**一起接管。非客户区归零之后 Windows 会"以为"这窗口没有边框，
    // 最大化时按整块显示器算尺寸 → 窗口盖住任务栏（任务栏还看得见，但点不动）。
    // 这里把最大化的尺寸/位置按显示器工作区给回去，系统自己就会精确贴好，不用事后补正。
    if matches!(msg, 0x02E0 | 0x007E) { // WM_DPICHANGED / WM_DISPLAYCHANGE
        window_frame::invalidate();
    }
    if msg == WM_GETMINMAXINFO && lparam != 0 {
        unsafe {
            let mon = MonitorFromWindow(hwnd, 2); // MONITOR_DEFAULTTONEAREST
            let mut mi = MONITORINFO {
                cb: std::mem::size_of::<MONITORINFO>() as u32,
                rc: RECT { l: 0, t: 0, r: 0, b: 0 },
                work: RECT { l: 0, t: 0, r: 0, b: 0 },
                flags: 0,
            };
            if mon != 0 && GetMonitorInfoW(mon, &mut mi) != 0 {
                let mmi = lparam as *mut MINMAXINFO;
                if !mmi.is_null() {
                    (*mmi).pt_max_position.x = mi.work.l - mi.rc.l;
                    (*mmi).pt_max_position.y = mi.work.t - mi.rc.t;
                    (*mmi).pt_max_size.x = mi.work.r - mi.work.l;
                    (*mmi).pt_max_size.y = mi.work.b - mi.work.t;
                    let (width, height) = window_frame::epoch(hwnd).minimum();
                    (*mmi).pt_min_track.x = width;
                    (*mmi).pt_min_track.y = height;
                }
                return 0;
            }
        }
    }
    // 取这个窗口自己的原过程（窗口属性，和 GWLP_USERDATA 无关，不会踩到 tao 的状态）
    let name: Vec<u16> = KDOCK_WNDPROC_PROP.encode_utf16().chain(std::iter::once(0)).collect();
    let orig = GetPropW(hwnd, name.as_ptr());
    if orig == 0 {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    } else {
        CallWindowProcW(orig, hwnd, msg, wparam, lparam)
    }
}

#[cfg(windows)]
fn install_frame_proc(window: &tauri::WebviewWindow) {
    #[link(name = "user32")]
    extern "system" {
        fn SetWindowLongPtrW(h: isize, index: i32, value: isize) -> isize;
        fn SetPropW(h: isize, name: *const u16, data: isize) -> i32;
        fn GetPropW(h: isize, name: *const u16) -> isize;
    }
    const GWLP_WNDPROC: i32 = -4;
    let Ok(h) = window.hwnd() else { return };
    let hwnd = h.0 as isize;
    let name: Vec<u16> = KDOCK_WNDPROC_PROP.encode_utf16().chain(std::iter::once(0)).collect();
    // 已经装过就别重复装（重复装会把我们自己的过程当成"原过程"，越套越深）
    let already = unsafe { GetPropW(hwnd, name.as_ptr()) } != 0;
    if already {
        return;
    }
    // 先转成 fn 指针再转整数（直接 `fn as isize` 会被 lint 拦）
    let proc_ptr: unsafe extern "system" fn(isize, u32, usize, isize) -> isize = kdock_wndproc;
    let old = unsafe { SetWindowLongPtrW(hwnd, GWLP_WNDPROC, proc_ptr as isize) };
    if old != 0 {
        unsafe { SetPropW(hwnd, name.as_ptr(), old) };
    }
}

/// 盯着"最大化"这件事：无边框窗口最大化后要自己贴到显示器工作区，否则会盖住任务栏
/// （任务栏还在但点不动）。启动时被 window-state 恢复成最大化的情况也靠它兜住。
#[cfg(windows)]
fn spawn_frame_watcher(window: tauri::WebviewWindow) {
    let Some(w) = window.app_handle().get_window("main") else { return };
    let Some(h) = w.native_hwnd() else { return };
    std::thread::spawn(move || {
        let mut last_max = window_frame::zoomed(h);
        let mut last_fix = Instant::now();
        let mut startup = 40;
        loop {
            let warming = startup > 0;
            std::thread::sleep(Duration::from_millis(if warming { 100 } else { 1200 }));
            if warming {
                startup -= 1;
            }
            let queued = window_frame::epoch(h);
            let now_max = window_frame::zoomed(h);
            let changed = now_max != last_max;
            let periodic = last_fix.elapsed() >= Duration::from_secs(30);
            if changed || periodic || (warming && startup % 3 == 0) {
                last_max = now_max;
                last_fix = Instant::now();
                let target = w.clone();
                if w.run_on_main_thread(move || {
                    window_frame::refit(&target, queued, now_max, changed && !now_max);
                }).is_err() {
                    break;
                }
            }
        }
    });
}

/// 把主窗口叫到前面来：最小化状态要先 unminimize，否则 show() 不起作用（托盘点了像没反应）。
fn focus_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        #[cfg(windows)]
        strip_native_frame(&w);
    }
}

/// 直接给窗口发 SW_HIDE。
/// 为什么要绕过 `window.hide()`：tao 认为这个窗口**已经**是隐藏的（它内部的 VISIBLE 标志是 false），
/// 于是 `set_window_flags` 里 diff 为空、直接返回，一个 SW_HIDE 都不会发出去。
/// 而我们恰好在处理"tao 以为隐藏、实际被 ShowWindow(SW_RESTORE) 露出来了"这种情况。
fn hide_native(w: &tauri::WebviewWindow) {
    #[link(name = "user32")]
    extern "system" {
        fn ShowWindow(h: isize, cmd: i32) -> i32;
    }
    const SW_HIDE: i32 = 0;
    if let Ok(h) = w.hwnd() {
        unsafe {
            ShowWindow(h.0 as isize, SW_HIDE);
        }
    }
}

/// 把窗口贴到显示器工作区（最大化时用，避开无边框窗口那 8px 边框）。
#[cfg(windows)]
fn fit_work_area(w: &impl NativeWindowHandle) {
    #[repr(C)]
    struct RECT { l: i32, t: i32, r: i32, b: i32 }
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SPI_GETWORKAREA: u32 = 0x0030;
    #[link(name = "user32")]
    extern "system" {
        fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn SystemParametersInfoW(action: u32, param: u32, pv: *mut RECT, winini: u32) -> i32;
        fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
        fn GetMonitorInfoW(mon: isize, info: *mut MONITORINFO) -> i32;
    }
    #[repr(C)]
    struct MONITORINFO { cb: u32, rc: RECT, work: RECT, flags: u32 }
    if let Some(hwnd) = w.native_hwnd() {
        if !window_frame::zoomed(hwnd) { return; }
        unsafe {
            let mon = MonitorFromWindow(hwnd, 2);   // NEAREST
            let mut mi = MONITORINFO { cb: std::mem::size_of::<MONITORINFO>() as u32,
                rc: RECT { l: 0, t: 0, r: 0, b: 0 }, work: RECT { l: 0, t: 0, r: 0, b: 0 }, flags: 0 };
            if mon != 0 && GetMonitorInfoW(mon, &mut mi) != 0 {
                let wk = mi.work;
                SetWindowPos(hwnd, 0, wk.l, wk.t, wk.r - wk.l, wk.b - wk.t, SWP_NOZORDER | SWP_NOACTIVATE);
                return;
            }
            let mut r = RECT { l: 0, t: 0, r: 0, b: 0 };
            if SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut r, 0) != 0 {
                SetWindowPos(hwnd, 0, r.l, r.t, r.r - r.l, r.b - r.t, SWP_NOZORDER | SWP_NOACTIVATE);
            }
        }
    }
}

/// 按位移移动窗口（自绘标题栏用；delta 是物理像素）。
#[tauri::command]
fn win_move(app: tauri::AppHandle, dx: i32, dy: i32) -> Result<(), String> {
    #[cfg(windows)]
    {
        const SWP_NOSIZE: u32 = 0x0001;
        const SWP_NOZORDER: u32 = 0x0004;
        const SWP_NOACTIVATE: u32 = 0x0010;
        #[repr(C)]
        struct RECT { l: i32, t: i32, r: i32, b: i32 }
        #[link(name = "user32")]
        extern "system" {
            fn GetWindowRect(hwnd: isize, r: *mut RECT) -> i32;
            fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        }
        let w = app.get_window("main").ok_or("找不到主窗口")?;
        let h = w.hwnd().map_err(|e| e.to_string())?.0 as isize;
        if dx == 0 && dy == 0 { return Ok(()); }
        window_frame::set_zoom(&w, h, false)?;
        unsafe {
            let mut r = RECT { l: 0, t: 0, r: 0, b: 0 };
            if GetWindowRect(h, &mut r) == 0 { return Err("GetWindowRect 失败".into()); }
            SetWindowPos(h, 0, r.l + dx, r.t + dy, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    { let _ = (app, dx, dy); Ok(()) }
}

/// 按位移改窗口大小（自绘边框用）。edge: n/s/e/w/ne/nw/se/sw，delta 是物理像素。
#[tauri::command]
fn win_resize(app: tauri::AppHandle, edge: String, dx: i32, dy: i32) -> Result<(), String> {
    #[cfg(windows)]
    {
        const SWP_NOZORDER: u32 = 0x0004;
        const SWP_NOACTIVATE: u32 = 0x0010;
        if !matches!(edge.as_str(), "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw") {
            return Err("无效的缩放方向".into());
        }
        if dx == 0 && dy == 0 { return Ok(()); }
        #[repr(C)]
        struct RECT { l: i32, t: i32, r: i32, b: i32 }
        #[link(name = "user32")]
        extern "system" {
            fn GetWindowRect(hwnd: isize, r: *mut RECT) -> i32;
            fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        }
        let w = app.get_window("main").ok_or("找不到主窗口")?;
        let h = w.hwnd().map_err(|e| e.to_string())?.0 as isize;
        window_frame::set_zoom(&w, h, false)?;
        let queued = window_frame::epoch(h);
        let (min_w, min_h) = queued.minimum();
        unsafe {
            let mut r = RECT { l: 0, t: 0, r: 0, b: 0 };
            if GetWindowRect(h, &mut r) == 0 { return Err("GetWindowRect 失败".into()); }
            let (mut l, mut t, mut rr, mut b) = (r.l, r.t, r.r, r.b);
            if edge.contains('w') { l += dx; }
            if edge.contains('e') { rr += dx; }
            if edge.contains('n') { t += dy; }
            if edge.contains('s') { b += dy; }
            if rr - l < min_w { if edge.contains('w') { l = rr - min_w; } else { rr = l + min_w; } }
            if b - t < min_h { if edge.contains('n') { t = b - min_h; } else { b = t + min_h; } }
            if queued != window_frame::epoch(h) {
                return Err("显示器或缩放比例已改变，请重新拖动".into());
            }
            SetWindowPos(h, 0, l, t, rr - l, b - t, SWP_NOZORDER | SWP_NOACTIVATE);
        }
        Ok(())
    }
    #[cfg(not(windows))]
    { let _ = (app, edge, dx, dy); Ok(()) }
}

/// 自检：当前的 WS_CAPTION/WS_THICKFRAME 以及 DWM 描边色（34）、圆角（33）。
#[tauri::command]
fn win_frame_info(app: tauri::AppHandle) -> serde_json::Value {
    #[cfg(windows)]
    {
        const GWL_STYLE: i32 = -16;
        #[link(name = "user32")]
        extern "system" {
            fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
        }
        #[link(name = "dwmapi")]
        extern "system" {
            fn DwmGetWindowAttribute(hwnd: isize, attr: u32, value: *mut i32, size: u32) -> i32;
        }
        if let Some(w) = app.get_window("main") {
            if let Ok(h) = w.hwnd() {
                let hwnd = h.0 as isize;
                unsafe {
                    let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
                    let mut border: i32 = -1;
                    let mut corner: i32 = -1;
                    let hr1 = DwmGetWindowAttribute(hwnd, 34, &mut border, std::mem::size_of::<i32>() as u32);
                    let hr2 = DwmGetWindowAttribute(hwnd, 33, &mut corner, std::mem::size_of::<i32>() as u32);
                    return serde_json::json!({
                        "caption": (style & 0x00C0_0000) != 0,
                        "thickframe": (style & 0x0004_0000) != 0,
                        "style_hex": format!("0x{:X}", style),
                        "border_color_attr_hr": hr1,
                        "border_color": format!("0x{:08X}", border as u32),
                        "corner_attr_hr": hr2,
                        "corner": corner,
                    });
                }
            }
        }
    }
    serde_json::json!({ "error": "windows only" })
}

/// 无边框标题栏的窗口控制：min / toggle_max / close / drag。
#[tauri::command]
fn win_ctl(app: tauri::AppHandle, action: String) -> Result<serde_json::Value, String> {
    let w = app.get_window("main").ok_or("找不到主窗口")?;
    // Windows 在最大化/还原/最小化后会把原生 caption 样式加回来，所以每次操作后都再去一遍
    #[cfg(windows)]
    let again = |w: &tauri::Window| {
        strip_native_frame(w);
    };
    #[cfg(windows)]
    if matches!(action.as_str(), "min" | "drag" | "fullscreen" | "unfullscreen") {
        window_frame::invalidate();
    }
    match action.as_str() {
        "min" => {
            w.minimize().map_err(|e| e.to_string())?;
            #[cfg(windows)]
            again(&w);
            Ok(())
        }
        "toggle_max" | "is_maximized" => {
            #[cfg(windows)]
            let maximized = {
                let h = w.native_hwnd().ok_or("找不到主窗口句柄")?;
                if action == "toggle_max" {
                    window_frame::set_zoom(&w, h, !window_frame::zoomed(h))?;
                }
                window_frame::zoomed(h)
            };
            #[cfg(not(windows))]
            let maximized = {
                if action == "toggle_max" {
                    if w.is_maximized().map_err(|e| e.to_string())? {
                        w.unmaximize().map_err(|e| e.to_string())?;
                    } else {
                        w.maximize().map_err(|e| e.to_string())?;
                    }
                }
                w.is_maximized().map_err(|e| e.to_string())?
            };
            return Ok(serde_json::json!({ "maximized": maximized }));
        }
        "close" => w.close().map_err(|e| e.to_string()),
        "drag" => w.start_dragging().map_err(|e| e.to_string()),
        // 全屏（「屏幕共享」页用）：隐藏状态栏/任务栏盖住的那种全屏，Esc/F11 退回来
        "fullscreen" => {
            w.set_fullscreen(true).map_err(|e| e.to_string())?;
            #[cfg(windows)]
            again(&w);
            Ok(())
        }
        "unfullscreen" => {
            w.set_fullscreen(false).map_err(|e| e.to_string())?;
            #[cfg(windows)]
            {
                let w2 = w.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(120));
                    strip_native_frame(&w2);
                });
            }
            Ok(())
        }
        _ => Err(format!("未知动作 {action}")),
    }.map(|()| serde_json::Value::Null)
}

/// 跑个命令抓输出（带超时、不弹黑框）；用来取工具版本。
fn run_capture(exe: &std::path::Path, args: &[&str], timeout_ms: u64) -> Option<String> {
    // Version switches on some vendor tools intentionally return nonzero.
    let (_, mut out) = device_command::run_status(
        std::process::Command::new(exe).args(args), "工具探测",
        std::time::Duration::from_millis(timeout_ms), 1024 * 1024, None, || false,
    ).ok()?;
    out.stdout.push_str(&out.stderr);
    Some(out.stdout)
}

/// 在 PATH 里找可执行文件（用 where / which）。
fn find_in_path(name: &str) -> Option<std::path::PathBuf> {
    let out = run_capture(std::path::Path::new("where"), &[name], 3000)?;
    out.lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(std::path::PathBuf::from)
        .find(|p| p.is_file())
}

/// 在若干根目录下按"目录名包含关键词"扫一层，再拼相对路径找可执行文件。
fn scan_for(roots: &[&str], needle: &str, rel: &str) -> Option<std::path::PathBuf> {
    let mut hits: Vec<std::path::PathBuf> = Vec::new();
    for root in roots {
        let r = std::path::Path::new(root);
        if !r.is_dir() { continue; }
        let direct = r.join(rel);
        if direct.is_file() { hits.push(direct); }
        if let Ok(rd) = std::fs::read_dir(r) {
            let mut subs: Vec<std::path::PathBuf> = rd.flatten().map(|e| e.path()).collect();
            subs.sort();
            for p in subs.into_iter().rev() {
                let n = p.file_name().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
                if p.is_dir() && n.contains(&needle.to_lowercase()) {
                    let c = p.join(rel);
                    if c.is_file() { hits.push(c); }
                }
            }
        }
    }
    hits.into_iter().next()
}
/// 找本机的 JLink.exe（J-Link Commander）。
fn find_jlink_exe() -> Option<std::path::PathBuf> {
    let mut cands: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(v) = std::env::var("JLINK_EXE") {
        let p = std::path::PathBuf::from(v.trim());
        if p.is_file() { cands.push(p); }
    }
    for root in ["C:/Program Files/SEGGER", "C:/Program Files (x86)/SEGGER",
                 "G:/JLink", "G:/jlink", "G:/seggar", "G:/SEGGER", "D:/SEGGER",
                 "F:/SEGGER", "F:/ENV", "D:/ENV", "E:/SEGGER"] {
        let r = std::path::Path::new(root);
        if !r.is_dir() { continue; }
        let direct = r.join("JLink.exe");
        if direct.is_file() { cands.push(direct); }
        if let Ok(rd) = std::fs::read_dir(r) {
            let mut subs: Vec<std::path::PathBuf> = rd.flatten().map(|e| e.path()).collect();
            subs.sort();
            for p in subs.into_iter().rev() {
                if p.is_dir() {
                    let c = p.join("JLink.exe");
                    if c.is_file() { cands.push(c); }
                }
            }
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

/// 找本机的 JLinkDevices.xml（老版本 J-Link 的附加器件库）：环境变量优先，其次常见安装位置。
fn find_jlink_xml() -> Option<std::path::PathBuf> {
    let mut cands: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(v) = std::env::var("JLINK_DEVICES") {
        for part in v.split(';') {
            if !part.trim().is_empty() { cands.push(std::path::PathBuf::from(part.trim())); }
        }
    }
    for root in ["C:/Program Files/SEGGER", "C:/Program Files (x86)/SEGGER", "G:/seggar", "G:/SEGGER",
                 "G:/jlink", "H:/seggar", "H:/SEGGER", "D:/seggar", "F:/seggar", "E:/seggar",
                 "E:/keil4/ARM/Segger", "F:/ENV", "D:/ENV", "E:/ENV"] {
        let r = std::path::Path::new(root);
        if !r.is_dir() { continue; }
        let direct = r.join("JLinkDevices.xml");
        if direct.is_file() { cands.push(direct); }
        if let Ok(rd) = std::fs::read_dir(r) {
            let mut subs: Vec<std::path::PathBuf> = rd.flatten().map(|e| e.path()).collect();
            subs.sort();
            for p in subs.into_iter().rev() {
                if p.is_dir() {
                    let c = p.join("JLinkDevices.xml");
                    if c.is_file() { cands.push(c); }
                }
            }
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

fn xml_attr(tag: &str, key: &str) -> Option<String> {
    let pat = format!("{}=\"", key);
    let i = tag.find(&pat)? + pat.len();
    let j = i + tag[i..].find('"')?;
    Some(tag[i..j].to_string())
}

/// 让本机 JLink.exe 把 DLL 内置的器件库导成 XML（`ExpDevListXML`），返回导出的文件路径。
/// 这份库才是 J-Flash/J-Link 真正认的名字（比如 STM32F407VG，老 JLinkDevices.xml 里可能没有）。
fn jlink_export_devices(exe: Option<std::path::PathBuf>) -> Result<std::path::PathBuf, String> {
    let exe = match exe {
        Some(p) if p.is_file() => p,
        _ => find_jlink_exe().ok_or("没找到 JLink.exe")?,
    };
    let dir = std::env::temp_dir().join("kdock");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = format!("{}-{}", std::process::id(), now_ms());
    let out = dir.join(format!("jlink-devices-{stamp}.xml"));
    let script = dir.join(format!("expdevlist-{stamp}.jlink"));
    let _ = std::fs::remove_file(&out);
    std::fs::write(&script, format!("ExpDevListXML \"{}\"\nexit\n", out.to_string_lossy()))
        .map_err(|e| e.to_string())?;
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["-NoGui", "1", "-CommanderScript", &script.to_string_lossy()])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let st = process_guard::spawn(&mut cmd)
        .map_err(|e| format!("跑 JLink.exe 失败: {e}"))?
        .wait()
        .map_err(|e| format!("等待 JLink.exe 失败: {e}"))?;
    let _ = std::fs::remove_file(&script);
    if !out.is_file() {
        return Err(format!("JLink.exe 没有导出器件库（退出码 {:?}；没接 J-Link 时也可能失败）", st.code()));
    }
    Ok(out)
}

/// 解析 J-Link 导出的器件库 XML（`<VendorInfo Name>` / `<DeviceInfo Name Core>` / `<AliasInfo Name>`）。
fn parse_jlink_db(txt: &str) -> Vec<serde_json::Value> {
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut vendor = String::new();
    for line in txt.lines() {
        let t = line.trim();
        if t.contains("<VendorInfo") {
            vendor = xml_attr(t, "Name").unwrap_or_default();
            continue;
        }
        if t.contains("<DeviceInfo") {
            let name = xml_attr(t, "Name").unwrap_or_default();
            if name.is_empty() { continue; }
            out.push(serde_json::json!({
                "name": name, "vendor": vendor,
                "core": xml_attr(t, "Core").unwrap_or_default(),
                "alias": false,
            }));
            continue;
        }
        if t.contains("<AliasInfo") {
            let name = xml_attr(t, "Name").unwrap_or_default();
            if name.is_empty() { continue; }
            out.push(serde_json::json!({ "name": name, "vendor": vendor, "core": "", "alias": true }));
        }
    }
    out
}

/// J-Link 器件库。优先让本机 JLink.exe 导出（DLL 内置库，型号最全），失败再退回 JLinkDevices.xml。
/// 返回 { source, path, count, devices:[{name,vendor,core,alias}] }。
#[tauri::command]
async fn flash_jlink_devices(path: Option<String>, exe: Option<String>) -> Result<serde_json::Value, String> {
    // 这里可能会真的起 JLink.exe 导器件库（几秒），同样不能占用主线程
    tauri::async_runtime::spawn_blocking(move || flash_jlink_devices_blocking(path, exe))
        .await
        .map_err(|e| format!("J-Link 器件库线程失败：{e}"))?
}

fn flash_jlink_devices_blocking(path: Option<String>, exe: Option<String>) -> Result<serde_json::Value, String> {
    let exe = exe.map(|e| e.trim().to_string()).filter(|e| !e.is_empty()).map(std::path::PathBuf::from);
    let mut errs: Vec<String> = Vec::new();
    let explicit = path.as_deref().map(str::trim).filter(|p| !p.is_empty());
    if explicit.is_none() {
        let cached = std::env::temp_dir().join("kdock").join("jlink-devices.xml");
        let fresh = cached.is_file()
            && std::fs::metadata(&cached).ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.elapsed().ok())
                .map(|d| d.as_secs() < 7 * 24 * 3600)
                .unwrap_or(false);
        let file: Result<std::path::PathBuf, String> = if fresh { Ok(cached) } else {
            match jlink_export_devices(exe.clone()) {
                Ok(p) => Ok(p),
                Err(e) => { errs.push(e); Ok(cached) }
            }
        };
        if let Ok(f) = file {
            if let Ok(txt) = std::fs::read_to_string(&f) {
                let devices = parse_jlink_db(&txt);
                if !devices.is_empty() {
                    return Ok(serde_json::json!({
                        "source": "JLink.exe (built-in DLL)", "path": f.to_string_lossy(),
                        "count": devices.len(), "devices": devices,
                    }));
                }
            }
        }
    }
    let file = match explicit {
        Some(p) => std::path::PathBuf::from(p),
        None => find_jlink_xml().ok_or_else(|| {
            let mut m = String::from("没找到 J-Link 器件库");
            if !errs.is_empty() { m.push_str(&format!("（{}）", errs.join("; "))); }
            m
        })?,
    };
    let txt = std::fs::read_to_string(&file).map_err(|e| format!("{}: {e}", file.display()))?;
    // 老格式（JLinkDevices.xml）：<Device><ChipInfo Vendor= Name= Core= />
    let mut devices: Vec<serde_json::Value> = Vec::new();
    for chunk in txt.split("<Device>").skip(1) {
        let Some(ci) = chunk.find("<ChipInfo") else { continue };
        let rest = &chunk[ci..];
        let Some(e) = rest.find('>') else { continue };
        let tag = &rest[..e];
        let name = xml_attr(tag, "Name").unwrap_or_default();
        if name.is_empty() { continue; }
        devices.push(serde_json::json!({
            "name": name,
            "vendor": xml_attr(tag, "Vendor").unwrap_or_default(),
            "core": xml_attr(tag, "Core").unwrap_or_default().replace("JLINK_CORE_", ""),
            "alias": false,
        }));
    }
    if devices.is_empty() {
        devices = parse_jlink_db(&txt);
    }
    Ok(serde_json::json!({
        "source": "JLinkDevices.xml", "path": file.to_string_lossy(),
        "count": devices.len(), "devices": devices,
    }))
}

/// 找烧录工具：优先用前端传来的手动路径(overrides)，否则 PATH，再否则扫常见安装目录。
/// 返回每个工具的 exe / 是否找到 / 来源(manual|path|scan) / 版本(尽量取)；openocd 还会给出 scripts 目录。
#[tauri::command]
async fn flash_tools(overrides: Option<serde_json::Value>) -> serde_json::Value {
    // 会跑 openocd --version / JLink -? / 扫多个安装目录
    tauri::async_runtime::spawn_blocking(move || flash_tools_blocking(overrides))
        .await
        .unwrap_or_else(|e| serde_json::json!({ "error": format!("烧录器检测线程失败：{e}") }))
}

fn flash_tools_blocking(overrides: Option<serde_json::Value>) -> serde_json::Value {
    let ov = |k: &str| {
        overrides
            .as_ref()
            .and_then(|v| v.get(k))
            .and_then(|x| x.as_str())
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
    };
    let openocd_roots = ["F:/ENV", "D:/ENV", "H:/ENV", "E:/ENV", "C:/Program Files",
                         "C:/Program Files (x86)", "G:/ENV", "C:/xpack-openocd", "D:/tools"];
    let stm_roots = ["C:/Program Files/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin",
                     "C:/Program Files (x86)/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin",
                     "H:/STM32CLT", "H:/STMCLT", "D:/STM32CubeProgrammer", "C:/ST"];
    // ---- OpenOCD ----
    let mut ocd = ov("openocd").map(std::path::PathBuf::from).filter(|p| p.is_file());
    let mut ocd_src = if ocd.is_some() { "manual" } else { "" };
    if ocd.is_none() {
        if let Some(p) = find_in_path("openocd") { ocd = Some(p); ocd_src = "path"; }
    }
    if ocd.is_none() {
        if let Some(p) = scan_for(&openocd_roots, "openocd", "bin/openocd.exe") { ocd = Some(p); ocd_src = "scan"; }
    }
    let ocd_exe = ocd.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    // scripts：手动给的优先，否则从 exe 推 ./../share/openocd/scripts
    let mut scripts = ov("openocd_scripts").map(std::path::PathBuf::from).filter(|p| p.is_dir());
    if scripts.is_none() {
        if let Some(p) = ocd.as_ref().and_then(|p| p.parent()).and_then(|b| b.parent()) {
            let c = p.join("share").join("openocd").join("scripts");
            if c.is_dir() { scripts = Some(c); }
        }
    }
    if scripts.is_none() {
        scripts = scan_for(&openocd_roots, "openocd", "share/openocd/scripts").filter(|p| p.is_dir());
    }
    // ---- J-Link ----
    let mut jl = ov("jlink").map(std::path::PathBuf::from).filter(|p| p.is_file());
    let mut jl_src = if jl.is_some() { "manual" } else { "" };
    if jl.is_none() {
        if let Some(p) = find_jlink_exe() { jl = Some(p); jl_src = "scan"; }
    }
    let jl_ver = jl
        .as_ref()
        .and_then(|p| p.parent())
        .and_then(|d| d.file_name())
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    // ---- STM32_Programmer_CLI ----
    let mut st = ov("stm32cli").map(std::path::PathBuf::from).filter(|p| p.is_file());
    let mut st_src = if st.is_some() { "manual" } else { "" };
    if st.is_none() {
        if let Some(p) = find_in_path("STM32_Programmer_CLI") { st = Some(p); st_src = "path"; }
    }
    if st.is_none() {
        st = scan_for(&stm_roots, "stm32cubeprogrammer", "STM32_Programmer_CLI.exe");
        if st.is_some() { st_src = "scan"; }
    }
    if st.is_none() {
        for p in stm_roots {
            let c = std::path::Path::new(p).join("STM32_Programmer_CLI.exe");
            if c.is_file() { st = Some(c); st_src = "scan"; break; }
        }
    }
    // ---- pyOCD：CMSIS-DAP / DAPLink / WCH-Link / ST-Link 的统一烧录入口 ----
    let mut py = ov("pyocd").map(std::path::PathBuf::from).filter(|p| p.is_file());
    let mut py_src = if py.is_some() { "manual" } else { "" };
    if py.is_none() {
        py = env_setup::find_tool(
            "pyocd.exe",
            "%USERPROFILE%\\AppData\\Roaming\\Python\\Python39\\Scripts;%APPDATA%\\Python\\Python39\\Scripts",
        );
        if py.is_some() {
            py_src = "scan";
        }
    }
    // ---- esptool：ESP32 / ESP8266 出厂串口 ROM Bootloader ----
    let mut esp = ov("esptool").map(std::path::PathBuf::from).filter(|p| p.is_file());
    let mut esp_src = if esp.is_some() { "manual" } else { "" };
    if esp.is_none() {
        esp = env_setup::find_tool(
            "esptool.exe",
            "%ENVDIR%\\esptool;%APPDATA%\\Python\\Python313\\Scripts;%APPDATA%\\Python\\Python312\\Scripts;%APPDATA%\\Python\\Python311\\Scripts;%APPDATA%\\Python\\Python310\\Scripts;%APPDATA%\\Python\\Python39\\Scripts;%LOCALAPPDATA%\\Programs\\Python\\Python313\\Scripts;%LOCALAPPDATA%\\Programs\\Python\\Python312\\Scripts",
        );
        if esp.is_some() {
            esp_src = "scan";
        }
    }
    // ---- WCH：优先 wlink（命令行，RISC-V / CH32 全系），退回厂商 GUI ----
    let wch = ov("wchlink")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| env_setup::find_tool("wlink.exe", "%ENVDIR%\\wlink;%ENVDIR%;C:\\wlink;D:\\wlink"))
        .or_else(|| env_setup::find_tool("WCH-LinkUtility.exe", "%ENVDIR%\\wchlink;C:\\WCH-LinkUtility;C:\\Program Files\\WCH;C:\\Program Files (x86)\\WCH"));
    let aurix = ov("aurix")
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| env_setup::find_tool("AURIXFlasher.exe", "%ENVDIR%\\aurix;C:\\Program Files\\Infineon;C:\\Infineon;C:\\Program Files (x86)\\Infineon"));
    // 版本探测并行跑：pyOCD 是 Python 启动（1s+）、STM32 CLI 也不快。串行时要等它们一个个来，
    // 首开烧录页就卡在 18%。这里最慢的一个决定总耗时。
    let (ocd_ver, st_ver, py_ver, esp_ver, wch_ver) = std::thread::scope(|s| {
        let o = ocd.clone();
        let t_ocd = s.spawn(move || {
            o.as_ref()
                .and_then(|p| run_capture(p, &["--version"], 3000))
                .and_then(|t| t.lines().find(|l| l.to_lowercase().contains("open on-chip")).map(|l| l.trim().to_string()))
                .unwrap_or_default()
        });
        let stc = st.clone();
        let t_st = s.spawn(move || {
            stc.as_ref()
                .and_then(|p| run_capture(p, &["--version"], 4000))
                .and_then(|t| t.lines().find(|l| l.to_lowercase().contains("version")).map(|l| l.trim().to_string()))
                .unwrap_or_default()
        });
        let pyc = py.clone();
        let t_py = s.spawn(move || {
            pyc.as_ref()
                .and_then(|p| run_capture(p, &["--version"], 3000))
                .map(|v| v.trim().to_string())
                .unwrap_or_default()
        });
        let espc = esp.clone();
        let t_esp = s.spawn(move || {
            espc.as_ref()
                .and_then(|p| run_capture(p, &["version"], 3000))
                .map(|v| v.trim().to_string())
                .unwrap_or_default()
        });
        let wc = wch.clone();
        let t_wch = s.spawn(move || {
            wc.as_ref()
                .and_then(|p| run_capture(p, &["--version"], 3000))
                .map(|v| v.trim().to_string())
                .unwrap_or_default()
        });
        (
            t_ocd.join().unwrap_or_default(),
            t_st.join().unwrap_or_default(),
            t_py.join().unwrap_or_default(),
            t_esp.join().unwrap_or_default(),
            t_wch.join().unwrap_or_default(),
        )
    });
    serde_json::json!({
        "openocd": { "exe": ocd_exe, "found": !ocd_exe.is_empty(), "from": ocd_src, "version": ocd_ver,
                     "scripts": scripts.map(|p| p.to_string_lossy().to_string()).unwrap_or_default() },
        "jlink": { "exe": jl.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                   "found": jl.is_some(), "from": jl_src, "version": jl_ver },
        "stm32cli": { "exe": st.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                      "found": st.is_some(), "from": st_src, "version": st_ver },
        "pyocd": { "exe": py.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                   "found": py.is_some(), "from": py_src, "version": py_ver },
        "esptool": { "exe": esp.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                     "found": esp.is_some(), "from": esp_src, "version": esp_ver },
        "wchlink": { "exe": wch.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                     "found": wch.is_some(), "from": if wch.is_some() { "scan" } else { "" }, "version": wch_ver },
        "aurix": { "exe": aurix.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
                   "found": aurix.is_some(), "from": if aurix.is_some() { "scan" } else { "" }, "version": "" },
    })
}

/// pyOCD 支持的芯片名（`pyocd flash -t <name>`）。前端把它挂成目标芯片输入的候选项，
/// 免得上游 OpenOCD 的 `stm32f4x` 被直接喂给 pyOCD。
#[tauri::command]
async fn pyocd_targets(exe: Option<String>) -> Vec<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let exe = exe
            .map(|e| e.trim().to_string())
            .filter(|e| !e.is_empty())
            .unwrap_or_else(|| "pyocd".to_string());
        let Some(text) = run_capture(std::path::Path::new(&exe), &["list", "--targets", "--no-header"], 12000) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for line in text.lines() {
            let mut it = line.split_whitespace();
            let (Some(name), Some(vendor)) = (it.next(), it.next()) else { continue };
            if name.eq_ignore_ascii_case("name") { continue; }
            out.push(serde_json::json!({ "name": name, "vendor": vendor }));
        }
        out
    })
    .await
    .unwrap_or_default()
}
/// 文件大小（选完固件给个"多大"的反馈用）。
#[tauri::command]
fn file_size(path: String) -> Result<u64, String> {
    std::fs::metadata(&path).map(|m| m.len()).map_err(|e| e.to_string())
}

/// 跑一条本机命令（中控编排里"本机 ping"这种步骤用），返回 { code, stdout, stderr }。
#[tauri::command]
fn local_run(cmd: String, timeout_ms: u64) -> Result<serde_json::Value, String> {
    // 引号与输出编码都交给 shell 模块统一处理（以前这里的 args(["/C", cmd]) 会被再包一层引号，
    // 中文系统的 GBK 输出也会变成乱码）
    let (code, stdout, stderr) = shell::run(&cmd, timeout_ms, &|| false)?;
    Ok(serde_json::json!({ "code": code, "stdout": stdout, "stderr": stderr }))
}
/// 读一个 openocd `.cfg` 的文本内容。用途：点“开发板”时，板级 cfg 里通常写着
/// `source [find target/stm32f4x.cfg]` / `interface/stlink.cfg`，据此把芯片、适配器一起选好。
/// 只让读 .cfg 且限制大小，防止被当成任意文件读取的入口。
#[tauri::command]
fn flash_cfg_text(path: String) -> Result<String, String> {
    let p = std::path::Path::new(&path);
    if p.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("cfg")) != Some(true) {
        return Err("只允许读 .cfg".into());
    }
    let md = std::fs::metadata(p).map_err(|e| e.to_string())?;
    if md.len() > 256 * 1024 {
        return Err("cfg 太大".into());
    }
    std::fs::read_to_string(p).map_err(|e| e.to_string())
}
/// 写个临时脚本文件（J-Link Commander 那种要脚本的），返回绝对路径
#[tauri::command]
fn write_temp_file(name: String, content: String) -> Result<String, String> {
    let safe: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .collect();
    let path = std::env::temp_dir().join(if safe.is_empty() { "kdock.tmp".to_string() } else { safe });
    std::fs::write(&path, content).map_err(|e| format!("写 {} 失败: {e}", path.display()))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn flash_stop() {
    let mut g = FLASH_CHILD.lock().expect("flash mutex");
    if let Some(c) = g.take() {
        if let Ok(mut c) = c.lock() {
            let _ = c.kill();
        }
    }
}

// ── 共享内部浏览器：把外部页面贴进主窗口 ──
// 位置与大小由前端按 DOM 占位区的实际坐标给（CSS 像素，相对窗口客户区）。

// Native WebView operations may wait for the Windows UI thread. Never run
// those waits on a synchronous IPC handler or a Tokio core worker.
async fn kb_blocking<T: Send + 'static>(
    operation: &'static str, f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let started = Instant::now();
    let result = tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?;
    if started.elapsed() >= Duration::from_millis(500) {
        eprintln!("[browser] {operation} took {} ms", started.elapsed().as_millis());
    }
    result
}

#[tauri::command]
async fn kb_stop(app: AppHandle, kind: String) -> Result<(), String> {
    kb_blocking("stop", move || kbview::stop(&app, &kind)).await
}

#[tauri::command]
async fn kb_show(
    app: AppHandle,
    kind: String,
    url: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    kb_blocking("show", move || kbview::show(&app, &kind, &url, x, y, w, h)).await
}

#[tauri::command]
async fn kb_bounds(app: AppHandle, kind: String, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    kb_blocking("bounds", move || kbview::bounds(&app, &kind, x, y, w, h)).await
}

#[tauri::command]
async fn kb_hide(kind: String) -> Result<(), String> {
    kb_blocking("hide", move || { kbview::hide(&kind); Ok(()) }).await
}

#[tauri::command]
async fn kb_hide_all() -> Result<(), String> {
    kb_blocking("hide_all", || { kbview::hide_all(); Ok(()) }).await
}

#[tauri::command]
async fn kb_reload(kind: String) -> Result<(), String> {
    kb_blocking("reload", move || kbview::reload(&kind)).await
}

/// 这块内置浏览器现在停在哪个地址（没开过就是 null）
#[tauri::command]
fn kb_url(kind: String) -> Option<String> {
    kbview::current_url(&kind)
}

#[tauri::command]
async fn kb_navigate(kind: String, url: String) -> Result<(), String> {
    kb_blocking("navigate", move || kbview::navigate(&kind, &url)).await
}

#[tauri::command]
async fn kb_open(app: AppHandle, kind: String, url: String) -> Result<(), String> {
    kb_blocking("open", move || kbview::open(&app, &kind, &url)).await
}

#[tauri::command]
async fn kb_back(kind: String) -> Result<(), String> {
    kb_blocking("back", move || kbview::back(&kind)).await
}

#[tauri::command]
async fn kb_inspect(webview: tauri::Webview, kind: String) -> Result<String, String> {
    if webview.label() != "main" {
        return Err("Only the main workspace can inspect a page".into());
    }
    tauri::async_runtime::spawn_blocking(move || kbview::read_dom_json(&kind))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn kb_source(app: AppHandle, kind: String) -> Result<(), String> {
    kb_blocking("source", move || kbview::source(&app, &kind)).await
}

#[tauri::command]
fn kb_current_url(kind: String) -> Option<String> {
    kbview::current_url(&kind)
}

#[tauri::command]
fn kb_pages() -> Vec<kbview::PageInfo> {
    kbview::pages()
}

#[tauri::command]
fn kb_page_new() -> String {
    kbview::new_page_id()
}

#[tauri::command]
async fn kb_page_activate(page: String) -> Result<String, String> {
    kb_blocking("activate", move || { kbview::activate(&page); Ok(page) }).await
}

#[tauri::command]
async fn kb_page_close(page: String) -> Result<String, String> {
    kb_blocking("close_page", move || kbview::close_page(&page)).await
}

#[tauri::command]
async fn kb_read_dom(app: AppHandle, kind: String) -> Result<(), String> {
    kb_blocking("read_dom", move || kbview::read_dom(&app, &kind)).await
}

// ── 示波器：SCPI（RIGOL DS1000Z 系，裸 socket 5555）──
// 实现都在 `scope` 模块里，这里只是命令层的薄壳（UI 和 agent 工具共用同一份实现）。

#[tauri::command]
fn scope_open(host: String, port: u16) -> Result<String, String> {
    scope::connect(&host, port)
}

#[tauri::command]
fn scope_close() {
    scope::close();
}

#[tauri::command]
fn scope_cmd(cmd: String) -> Result<String, String> {
    scope::raw(&cmd)
}

#[tauri::command]
fn scope_info() -> Result<serde_json::Value, String> {
    scope::info()
}

#[tauri::command]
fn scope_measure(channel: u8, items: Option<Vec<String>>) -> Result<serde_json::Value, String> {
    scope::measure(channel, &items.unwrap_or_default())
}

/// 波形：`mode` = NORM（屏幕 1200 点）/ RAW（深存储，分块读）
#[tauri::command]
fn scope_waveform(
    channel: u8,
    points: Option<usize>,
    mode: Option<String>,
) -> Result<serde_json::Value, String> {
    scope::wave(channel, points.unwrap_or(1200), mode.as_deref().unwrap_or("NORM"))
}

/// 老的"读波形"入口（只读 CH1 的屏幕数据），留着兼容旧前端
#[tauri::command]
fn scope_wave() -> Result<serde_json::Value, String> {
    scope::wave(1, 1200, "NORM")
}

#[tauri::command]
fn scope_screenshot(path: Option<String>) -> Result<serde_json::Value, String> {
    let p = path.map(std::path::PathBuf::from);
    scope::screenshot(p)
}

/// 「另存为」：把前端手上那份 PNG 写到用户选的路径
#[tauri::command]
fn scope_save_png(path: String, data_url: String) -> Result<String, String> {
    let body = data_url
        .split_once(",")
        .map(|(_, b)| b)
        .unwrap_or(data_url.as_str());
    let bytes = upgrade::b64_decode(body);
    if bytes.is_empty() {
        return Err("图片内容是空的".into());
    }
    scope::save_png(&bytes, std::path::Path::new(&path))
}

#[tauri::command]
fn scope_control(args: serde_json::Value) -> Result<serde_json::Value, String> {
    scope::control(&args)
}

// ── 中控（时序编排）自带的连接 ─────────────────────────────────────
// 和"主连接"并存、独立收发：中控里可以同时挂串口 + 网口等多条链路，
// 每条一个读线程，数据用 `seq://data`（带 id）推给前端。
struct ExtraConn {
    id: u32,
    label: String,
    conn: Conn,
    stop: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    write_lock: Arc<Mutex<()>>,
}

static EXTRA_SEQ: AtomicU32 = AtomicU32::new(1);
static EXTRA: LazyLock<Mutex<Vec<ExtraConn>>> = LazyLock::new(|| Mutex::new(Vec::new()));

fn encode_payload(
    payload: &str,
    mode: &str,
    line_ending: &str,
    raw: bool,
) -> Result<Vec<u8>, String> {
    if raw {
        return Ok(payload.as_bytes().to_vec());
    }
    match mode {
        // HEX 发送代表精确的原始字节序列，绝不能悄悄追加 CRLF/LF 行尾破坏协议帧或 CRC。
        "hex" => hex::hex_to_bytes(payload).map_err(|e| format!("HEX 解析失败: {e}")),
        // 行尾完全由"行尾"设置决定：末尾的换行会先被剥掉，
        // 中间换行保留（`encode` 里有单测）
        "text" => {
            let le = LineEnding::parse(line_ending)
                .ok_or_else(|| format!("未知行尾: {line_ending}"))?;
            Ok(le.encode(payload))
        }
        other => Err(format!("未知发送模式: {other}")),
    }
}

/// 中控：开一条独立连接，返回 (id, 标签)
#[tauri::command]
fn extra_open(app: AppHandle, endpoint: Endpoint) -> Result<serde_json::Value, String> {
    let conn = transport::open_endpoint(&endpoint)?;
    let mut reader = conn.try_clone()?;
    let stream_like = reader.is_stream();
    let is_serial = reader.is_serial();
    let id = EXTRA_SEQ.fetch_add(1, Ordering::Relaxed);
    let label = endpoint.label();
    let stop = Arc::new(AtomicBool::new(false));
    let done = Arc::new(AtomicBool::new(false));
    EXTRA.lock().expect("extra mutex").push(ExtraConn {
        id,
        label: label.clone(),
        conn,
        stop: stop.clone(),
        done: done.clone(),
        write_lock: Arc::new(Mutex::new(())),
    });
    let app2 = app.clone();
    std::thread::spawn(move || {
        // UDP 单包上限 65,507 B，4096 B 缓冲在 Windows 下收大包会触发 WSAEMSGSIZE (10040) 断线
        let mut buf = vec![0u8; if stream_like { 4096 } else { 65_535 }];
        let mut carry: Vec<u8> = Vec::new();
        let mut carry_since = Instant::now();
        let mut fast_idle_streak: u32 = 0;
        let mut read_error: Option<String> = None;
        let emit_seq = |data: &[u8]| {
            if data.is_empty() {
                return;
            }
            let _ = app2.emit(
                "seq://data",
                serde_json::json!({
                    "id": id,
                    "text": String::from_utf8_lossy(data),
                    "hex": hex::bytes_to_hex(data),
                }),
            );
        };
        loop {
            if stop.load(Ordering::Relaxed) {
                break;
            }
            let read_started = Instant::now();
            match reader.read(&mut buf) {
                Ok(0) if stream_like => break,
                Ok(0) => {
                    fast_idle_streak = 0;
                }
                Ok(n) => {
                    fast_idle_streak = 0;
                    // Bytes already returned by the OS belong to this connection.
                    if stream_like {
                        carry.extend_from_slice(&buf[..n]);
                        let safe = RxFramer::utf8_safe_len(&carry);
                        if safe > 0 {
                            let ready: Vec<u8> = carry.drain(..safe).collect();
                            emit_seq(&ready);
                        }
                        if !carry.is_empty() {
                            carry_since = Instant::now();
                        }
                    } else {
                        emit_seq(&buf[..n]);
                    }
                }
                Err(ref e) if transport::is_idle_read_error(e) => {
                    if is_serial && read_started.elapsed() < Duration::from_millis(2) {
                        fast_idle_streak = fast_idle_streak.saturating_add(1);
                        if fast_idle_streak >= 5 {
                            if let Err(alive_err) = reader.check_serial_alive() {
                                read_error = Some(format!("串口已断开: {alive_err}"));
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    } else {
                        fast_idle_streak = 0;
                    }
                    if !carry.is_empty() && carry_since.elapsed() >= Duration::from_millis(60) {
                        let rem = std::mem::take(&mut carry);
                        emit_seq(&rem);
                    }
                }
                Err(ref e) if !stream_like && e.kind() == std::io::ErrorKind::ConnectionReset => {}
                Err(e) => {
                    if !stop.load(Ordering::SeqCst) {
                        read_error = Some(e.to_string());
                    }
                    break;
                }
            }
        }
        if !carry.is_empty() {
            emit_seq(&carry);
        }
        // 先释放克隆的串口/Socket 句柄，再置位 done，保证 extra_close 返回时同端口可立即重开
        drop(reader);
        if let Ok(mut g) = EXTRA.lock() {
            if let Some(pos) = g.iter().position(|c| c.id == id) {
                g[pos].stop.store(true, Ordering::SeqCst);
                g.remove(pos);
            }
        }
        done.store(true, Ordering::Release);
        if let Some(err) = read_error {
            let _ = app2.emit(
                "seq://error",
                serde_json::json!({ "id": id, "error": err }),
            );
        }
        let _ = app2.emit("seq://closed", id);
    });
    Ok(serde_json::json!({"id": id, "label": label}))
}

#[tauri::command]
fn extra_close(id: u32) {
    let removed = {
        let mut g = EXTRA.lock().expect("extra mutex");
        g.iter().position(|c| c.id == id).map(|pos| g.remove(pos))
    };
    if let Some(mut conn) = removed {
        conn.stop.store(true, Ordering::SeqCst);
        conn.conn.shutdown();
        let done = conn.done.clone();
        drop(conn.conn);
        // 等待读线程退出并释放克隆句柄（最多 150ms），避免立即重开同串口报拒绝访问
        let deadline = Instant::now() + Duration::from_millis(150);
        while !done.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

#[tauri::command]
fn extra_list() -> Vec<serde_json::Value> {
    EXTRA
        .lock()
        .expect("extra mutex")
        .iter()
        .map(|c| serde_json::json!({ "id": c.id, "label": c.label }))
        .collect()
}

/// 中控：往指定那条连接写（释放全局 EXTRA 锁后再在阻塞线程池执行写 I/O，
/// 避免慢写/挂死阻塞 extra_close、其他连接或 Tokio 异步工作线程）
#[tauri::command]
async fn extra_write(
    id: u32,
    payload: String,
    mode: String,
    line_ending: String,
    raw: Option<bool>,
) -> Result<usize, String> {
    let bytes = encode_payload(&payload, &mode, &line_ending, raw.unwrap_or(false))?;
    if bytes.is_empty() {
        return Err("没有可发送的内容".into());
    }
    let (mut writer, stop, write_lock) = {
        let g = EXTRA.lock().expect("extra mutex");
        let c = g
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("连接 {id} 不存在（可能已断开）"))?;
        (c.conn.try_clone()?, c.stop.clone(), c.write_lock.clone())
    };
    let len = bytes.len();
    tauri::async_runtime::spawn_blocking(move || {
        let _w = write_lock.lock().expect("extra write mutex");
        if stop.load(Ordering::SeqCst) {
            return Err(format!("连接 {id} 已断开"));
        }
        writer
            .write_paced_until(&bytes, || stop.load(Ordering::SeqCst))
            .map_err(|e| format!("发送失败: {e}"))?;
        Ok(len)
    })
    .await
    .map_err(|e| format!("发送任务异常: {e}"))?
}

/// 「关闭到托盘」开关：关窗时不退出，只把窗口藏起来（前端把这个偏好放到 localStorage 里，
/// 启动时通过命令同步过来）
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn set_close_to_tray(v: bool) {
    CLOSE_TO_TRAY.store(v, Ordering::Relaxed);
}

// Subclass the HWND on the UI thread and before its first visible frame.
// Reapply DWM attributes after restoring a minimized finder, without adding
// a background watcher for this short-lived secondary window.
async fn show_search_window(search: tauri::WebviewWindow, restore: bool) -> Result<(), String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    let window = search.clone();
    search
        .run_on_main_thread(move || {
            let result = (|| -> tauri::Result<()> {
                if restore {
                    window.unminimize()?;
                }
                #[cfg(windows)]
                {
                    install_frame_proc(&window);
                    strip_native_frame(&window);
                    if window.is_maximized().unwrap_or(false) {
                        fit_work_area(&window);
                    }
                }
                window.show()?;
                window.set_focus()
            })();
            let _ = tx.try_send(result.map_err(|e| e.to_string()));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().await.ok_or("搜索窗口已关闭")?
}

fn restored_window_flags() -> tauri_plugin_window_state::StateFlags {
    use tauri_plugin_window_state::StateFlags;
    // Never replay legacy native title bars or override the startup show order.
    StateFlags::all() & !StateFlags::VISIBLE & !StateFlags::DECORATIONS
}

#[test]
fn search_window_restores_geometry_but_not_a_native_title_bar() {
    use tauri_plugin_window_state::StateFlags;
    let flags = restored_window_flags();
    assert!(!flags.intersects(StateFlags::VISIBLE | StateFlags::DECORATIONS));
    assert!(flags.contains(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED));
}

// Build off the Windows event loop. A stable label lets the existing
// window-state plugin restore the last monitor, position and dimensions.
#[tauri::command]
async fn toggle_global_search(app: AppHandle, english: bool, focus_only: bool) -> Result<(), String> {
    if let Some(search) = app.get_webview_window("search") {
        if focus_only {
            return show_search_window(search, true).await;
        }
        return search.close().map_err(|e| e.to_string());
    }
    let title = if english {
        "Search — KDock"
    } else {
        "搜索 — KDock"
    };
    let search = tauri::WebviewWindowBuilder::new(
        &app,
        "search",
        tauri::WebviewUrl::App("search.html".into()),
    )
    .title(title)
    .inner_size(740.0, 540.0)
    .min_inner_size(420.0, 280.0)
    .resizable(true)
    .decorations(false)
    .skip_taskbar(false)
    .center()
    .visible(false)
    .build()
    .map_err(|e| e.to_string())?;
    show_search_window(search, false).await
}

#[tauri::command]
async fn close_global_search(app: AppHandle) -> Result<(), String> {
    if let Some(search) = app.get_webview_window("search") {
        search.close().map_err(|e| e.to_string())?;
    }
    focus_main(&app);
    Ok(())
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

// ── 界面偏好（主题 / 配色 / 语言）─────────────────────────────────
// 为什么不只用 WebView 的 localStorage：localStorage 按 **origin** 隔离 ——
// dev 模式跑的是 http://localhost:1420，打包后是 http://tauri.localhost，
// 两边各存一份，于是"开发时挑的主题配色，换成 exe 就没了"。
// 这里往 app_data 目录落一份 JSON，前端两个 origin 共用同一个文件。
pub(crate) fn ui_prefs_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("建目录 {} 失败: {e}", dir.display()))?;
    Ok(dir.join("ui-prefs.json"))
}

/// 读界面偏好。没有文件（第一次跑这个版本）就返回空对象，让前端把现有选择写上来。
#[tauri::command]
fn ui_prefs_get(app: AppHandle) -> Result<serde_json::Value, String> {
    Ok(atomic_file::read_object(&ui_prefs_path(&app)?)?.unwrap_or_else(|| serde_json::json!({})))
}

/// 写界面偏好（先写临时文件再改名，写一半崩了不会把好文件弄坏）
#[tauri::command]
fn ui_prefs_set(app: AppHandle, prefs: serde_json::Value) -> Result<(), String> {
    atomic_file::save_object(&ui_prefs_path(&app)?, &prefs)
}

// Read the preference without creating a directory on a read-only import.
pub(crate) fn preferred_output_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    let path = app.path().app_data_dir().ok()?.join("ui-prefs.json");
    let prefs = std::fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&prefs).ok()?;
    let dir = std::path::PathBuf::from(value.get("outputDir")?.as_str()?.trim());
    dir.is_absolute().then_some(dir)
}

/// 用户指定的输出/日志根目录。其余模块的 tool-output、分析日志、采集日志
/// 都通过这里落盘；留空或路径不可用时沿用各自的默认位置。
pub(crate) fn configured_output_dir(app: &AppHandle) -> Option<std::path::PathBuf> {
    let dir = preferred_output_dir(app)?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

pub(crate) fn configured_output_subdir(
    app: &AppHandle,
    child: &str,
) -> Option<std::path::PathBuf> {
    let dir = configured_output_dir(app)?.join(child);
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

/// 工作区（任意目录）的 git 快照："Agent 信息"面板显示当前工作区 git 信息用。
/// 不是 git 仓库就返回 `repo: false`，不报错（工作区经常就是个普通目录）。
#[tauri::command]
fn workspace_git(path: String) -> serde_json::Value {
    if !std::path::Path::new(&path).is_dir() {
        return serde_json::json!({ "repo": false, "error": "目录不存在" });
    }
    let run = |args: &[&str]| -> Option<String> {
        let mut c = std::process::Command::new("git");
        c.arg("-C")
            .arg(&path)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：别弹黑框
        }
        let out = device_command::run(&mut c, "Git 状态", std::time::Duration::from_secs(10),
            4 * 1024 * 1024, None, || false).ok()?;
        Some(out.stdout.trim().to_string())
    };
    let Some(branch) = run(&["rev-parse", "--abbrev-ref", "HEAD"]) else {
        return serde_json::json!({ "repo": false, "path": path });
    };
    let head = run(&["log", "-1", "--pretty=%h %s"]).unwrap_or_default();
    let status = run(&["status", "--porcelain"]).unwrap_or_default();
    let (mut staged, mut modified, mut untracked) = (0u32, 0u32, 0u32);
    for line in status.lines() {
        let x = line.chars().next().unwrap_or(' ');
        let y = line.chars().nth(1).unwrap_or(' ');
        if x == '?' && y == '?' {
            untracked += 1;
            continue;
        }
        if x != ' ' {
            staged += 1;
        }
        if y != ' ' {
            modified += 1;
        }
    }
    serde_json::json!({
        "repo": true, "path": path, "branch": branch, "head": head,
        "staged": staged, "modified": modified, "untracked": untracked,
        "dirty": staged + modified + untracked,
    })
}

/// Windows 友好端口名：`Win32_PnPEntity.Name` 就是 "USB-SERIAL CH340 (COM7)" 这种。
/// 一次 PowerShell 查询把整张表拿回来，缓存起来（只在插拔时刷新）。
static FRIENDLY: LazyLock<Mutex<std::collections::HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));

#[cfg(windows)]
fn refresh_friendly() {
    use std::os::windows::process::CommandExt;
    let script = "Get-CimInstance Win32_PnPEntity | ForEach-Object { $_.Name } | \
                  Where-Object { $_ -match '\\(COM[0-9]+\\)' }";
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000);
    let Ok(out) = device_command::run(&mut cmd, "串口名称", std::time::Duration::from_secs(12),
        1024 * 1024, None, || false) else { return };
    let text = out.stdout;
    let mut map = FRIENDLY.lock().expect("friendly mutex");
    map.clear();
    for line in text.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        // 取最后一个 (COMxx)
        if let Some(start) = name.rfind('(') {
            let com = name[start + 1..].trim_end_matches(')').trim();
            if com.to_ascii_uppercase().starts_with("COM") {
                map.insert(com.to_string(), name.to_string());
            }
        }
    }
}

#[cfg(not(windows))]
fn refresh_friendly() {}

fn friendly_of(port: &str) -> Option<String> {
    let map = FRIENDLY.lock().expect("friendly mutex");
    map.get(port).cloned()
}

/// 端口插拔监听：后端每 1.5s 看一次串口集合，变了才推 `ports-changed`（前端不用再轮询）。
fn spawn_port_watcher(app: AppHandle) {
    std::thread::spawn(move || {
        let mut last: Vec<String> = Vec::new();
        let mut first = true;
        loop {
            let now: Vec<String> = match serialport::available_ports() {
                Ok(ps) => ps.iter().map(|p| p.port_name.clone()).collect(),
                Err(_) => Vec::new(),
            };
            if now != last {
                last = now.clone();
                refresh_friendly();
                let list: Vec<PortInfo> = serialport::available_ports()
                    .map(|ps| ps.iter().map(describe).collect())
                    .unwrap_or_default();
                let _ = app.emit("ports-changed", list);
                if !first {
                    let _ = app.emit("ports-changed-note", now.clone());
                }
            }
            first = false;
            std::thread::sleep(std::time::Duration::from_millis(1500));
        }
    });
}

#[derive(Debug, Clone, Serialize)]
pub struct Stats {
    pub slot_id: u32,
    pub connected: bool,
    pub listening: bool,
    pub reconnecting: bool,
    pub reconnect_attempt: u32,
    pub mode: Option<String>,
    pub label: Option<String>,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    /// tx/rx 的“字符数”(UTF-8 解码后计)，界面只统计这个，不统计时长
    pub tx_chars: u64,
    pub rx_chars: u64,
    pub elapsed_ms: u64,
    pub tx_rate: f64,
    pub rx_rate: f64,
    pub log_lines: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct MainSlotSummary {
    pub id: u32,
    #[serde(rename = "connectionId")]
    pub connection_id: Option<String>,
    pub connected: bool,
    pub listening: bool,
    pub reconnecting: bool,
    pub reconnect_attempt: u32,
    pub mode: Option<String>,
    pub label: Option<String>,
    pub tx_bytes: u64,
    pub rx_bytes: u64,
    pub log_lines: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Chunk {
    pub slot_id: u32,
    pub ts_ms: i64,
    pub hex: String,
    pub text: String,
    pub ascii: String,
}

/// 一次发送的结果。前端用它渲染 TX 行，显示的就是**真正写到线上的字节**，
/// 不会再出现"界面显示的和实际发出去的不一致"。
#[derive(Debug, Clone, Serialize)]
pub struct WriteAck {
    pub bytes: usize,
    pub hex: String,
    pub ascii: String,
    pub text: String,
}

// ── 应用状态 ──────────────────────────────────────────────────

pub struct AppState {
    // A removed tab may be recreated with the same id and generation counters.
    instance: u64,
    /// 稳定的主连接槽位编号（主连接#1, #2, ...；关闭其他槽位永不重排）。
    slot_id: u32,
    /// Serializes connection ownership changes. Reader shutdown, close and
    /// exclusive operations take this before touching `link`/`reader_stop`.
    lifecycle: Mutex<()>,
    /// 本槽位的独占操作锁（升级 / 设备文件收发），不同槽位之间互不阻塞。
    op_lock: Mutex<()>,
    /// 写端。`Some` 表示已经有可用连接。
    link: Mutex<Option<Conn>>,
    /// TCP Server 正在监听时的监听器。
    listener: Mutex<Option<kdock_core::net::TcpServer>>,
    /// TCP Server accept 线程退出并释放监听 socket 后置为 true，避免 close 后立即重开同端口 EADDRINUSE。
    listener_done: Mutex<Option<Arc<AtomicBool>>>,
    reader_stop: Mutex<Option<Arc<AtomicBool>>>,
    reader_done: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
    /// Logical connection generation. User open/close invalidate it; automatic
    /// reconnect keeps the same generation.
    link_session: AtomicU64,
    /// Reader-thread generation. A stale reader must never clear a newer link.
    reader_seq: AtomicU64,
    reconnecting: AtomicBool,
    reconnect_attempt: AtomicU32,
    closing: AtomicBool,
    log: Mutex<SessionLog>,
    /// Serialize TX logging with reader RX logging so an echo cannot be
    /// recorded before the write that caused it.
    log_order: Mutex<()>,
    /// 串行化本槽位主连接发送，避免并发写互相报错，也不阻塞 close/reconnect 或其他槽位。
    write_lock: Mutex<()>,
    timed_send: high_res_timer::SlotTimer,
    endpoint: Mutex<Option<Endpoint>>,
    opened_at: Mutex<Option<Instant>>,
    counters: Mutex<(u64, u64)>,
    /// (tx_chars, rx_chars): 发出/收到的“字符数”
    char_counts: Mutex<(u64, u64)>,
    /// 串口/TCP 的 RX 消息分帧。UDP 始终按数据报，SSH 始终按终端。
    rx_framing: Mutex<RxFramingConfig>,
    /// The reader and manual close drain the same tail, never a preview copy.
    rx_framer: Mutex<RxFramer>,
    /// 前端是否处于 ASCII 交互模式：开启时 reader 切到低延迟尾包直推，消除敲字回显卡顿。
    ascii_mode: AtomicBool,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new(1)
    }
}

impl AppState {
    pub fn new(slot_id: u32) -> Self {
        static NEXT_INSTANCE: AtomicU64 = AtomicU64::new(1);
        Self {
            instance: NEXT_INSTANCE.fetch_add(1, Ordering::Relaxed),
            slot_id: slot_id.max(1),
            lifecycle: Mutex::new(()),
            op_lock: Mutex::new(()),
            link: Mutex::new(None),
            listener: Mutex::new(None),
            listener_done: Mutex::new(None),
            reader_stop: Mutex::new(None),
            reader_done: Mutex::new(None),
            link_session: AtomicU64::new(0),
            reader_seq: AtomicU64::new(0),
            reconnecting: AtomicBool::new(false),
            reconnect_attempt: AtomicU32::new(0),
            closing: AtomicBool::new(false),
            log: Mutex::new(SessionLog::new()),
            log_order: Mutex::new(()),
            write_lock: Mutex::new(()),
            timed_send: high_res_timer::SlotTimer::default(),
            endpoint: Mutex::new(None),
            opened_at: Mutex::new(None),
            counters: Mutex::new((0, 0)),
            char_counts: Mutex::new((0, 0)),
            rx_framing: Mutex::new(RxFramingConfig::default()),
            rx_framer: Mutex::new(RxFramer::default()),
            ascii_mode: AtomicBool::new(false),
        }
    }

    // Recheck ownership *after* locking. Close invalidates both generations,
    // then drains under this lock, so no late read can affect another session.
    fn reader_framer(
        &self,
        session: u64,
        reader_id: u64,
    ) -> Option<std::sync::MutexGuard<'_, RxFramer>> {
        let framer = self.rx_framer.lock().expect("rx framer mutex");
        (self.link_session.load(Ordering::SeqCst) == session
            && self.reader_seq.load(Ordering::SeqCst) == reader_id)
            .then_some(framer)
    }

    fn take_rx_tail(&self) -> Option<RxRecord> {
        let mut framer = self.rx_framer.lock().expect("rx framer mutex");
        (!framer.pending.is_empty()).then(|| framer.take_all())
    }

    // Called under lifecycle. The reader releases its handle and signals
    // completion BEFORE attempting reader_exit_guard (which needs lifecycle).
    fn stop_reader(&self) -> Result<(), String> {
        if let Some(stop) = self.reader_stop.lock().expect("stop mutex").take() {
            stop.store(true, Ordering::SeqCst);
        }
        let mut done = self.reader_done.lock().expect("reader completion");
        if let Some(rx) = done.as_ref() {
            if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                rx.recv_timeout(Duration::from_secs(2))
            {
                return Err("读线程未能及时释放设备，已取消接管".into());
            }
        }
        done.take();
        Ok(())
    }

    fn handoff_reader(&self, finish: impl FnOnce(Option<RxRecord>)) -> Result<(), String> {
        self.stop_reader()?;
        self.reader_seq.fetch_add(1, Ordering::SeqCst);
        finish(self.take_rx_tail());
        Ok(())
    }

    /// Caller holds lifecycle. Never wait for a blocking socket read here.
    fn invalidate_and_drain_reader(&self) -> Option<RxRecord> {
        self.link_session.fetch_add(1, Ordering::SeqCst);
        self.reader_seq.fetch_add(1, Ordering::SeqCst);
        self.take_rx_tail()
    }

    // A listener keeps its session across peers. Keep lifecycle until the old
    // peer's final event is queued, or skip it if the reader has been replaced.
    fn reader_exit_guard(
        &self,
        session: u64,
        reader_id: u64,
    ) -> Option<std::sync::MutexGuard<'_, ()>> {
        let guard = self.lifecycle.lock().expect("lifecycle mutex");
        (self.link_session.load(Ordering::SeqCst) == session
            && self.reader_seq.load(Ordering::SeqCst) == reader_id)
            .then_some(guard)
    }

    fn clear_log_and_tail(&self, clear_preview: impl FnOnce()) {
        // Serialize against natural/manual close and the next RX event. Preserve
        // the connection's framing mode, byte counters and character counts.
        let _lifecycle = self.lifecycle.lock().expect("lifecycle mutex");
        let mut framer = self.rx_framer.lock().expect("rx framer mutex");
        framer.pending.clear();
        {
            let _order = self.log_order.lock().expect("log order mutex");
            self.log.lock().expect("log mutex").clear();
        }
        clear_preview();
    }

    fn is_busy(&self) -> bool {
        self.link.lock().expect("link mutex").is_some()
            || self.listener.lock().expect("listener mutex").is_some()
            || self.reconnecting.load(Ordering::Relaxed)
            || self.closing.load(Ordering::Acquire)
    }

    fn connection_id(&self) -> String {
        format!(
            "{}-{}-{}-{}",
            self.slot_id,
            self.instance,
            self.link_session.load(Ordering::SeqCst),
            self.reader_seq.load(Ordering::SeqCst)
        )
    }

    fn summary(&self) -> MainSlotSummary {
        // A busy lifecycle can still be displayed, but cannot be confirmed
        // for an upgrade until the UI obtains a consistent snapshot.
        let lifecycle = self.lifecycle.try_lock().ok();
        let connected = match self.link.try_lock() {
            Ok(g) => g.is_some(),
            Err(_) => self.endpoint.lock().map(|e| e.is_some()).unwrap_or(false),
        };
        let listening = self.listener.lock().expect("listener mutex").is_some();
        let endpoint = self.endpoint.lock().expect("endpoint mutex").clone();
        let connection_id = (lifecycle.is_some()
            && connected
            && endpoint.is_some()
            && !self.closing.load(Ordering::Acquire)
            && !self.reconnecting.load(Ordering::SeqCst))
        .then(|| self.connection_id());
        drop(lifecycle);
        let (tx_bytes, rx_bytes) = *self.counters.lock().expect("counters mutex");
        let log_lines = self.log.lock().expect("log mutex").len();
        MainSlotSummary {
            id: self.slot_id,
            connection_id,
            connected,
            listening,
            reconnecting: self.reconnecting.load(Ordering::SeqCst),
            reconnect_attempt: self.reconnect_attempt.load(Ordering::SeqCst),
            mode: endpoint.as_ref().map(|e| e.mode().to_string()),
            label: endpoint.as_ref().map(|e| e.label()),
            tx_bytes,
            rx_bytes,
            log_lines,
        }
    }
}

/// 主传输多实例连接池：按稳定序号（#1, #2, #3...）隔离每个标签页的连接、读线程、日志、分帧与统计；
/// `active_id` 指向当前前台标签页，兼容 Agent / 升级 / 文件管理等未传 `slot_id` 的旧调用。
pub struct MainLinks {
    slots: Mutex<BTreeMap<u32, Arc<AppState>>>,
    active_id: AtomicU32,
    active_epoch: AtomicU64,
    timers: high_res_timer::Timers,
}

impl Default for MainLinks {
    fn default() -> Self {
        Self::new()
    }
}

impl MainLinks {
    pub fn new() -> Self {
        let mut map = BTreeMap::new();
        map.insert(1, Arc::new(AppState::new(1)));
        Self {
            slots: Mutex::new(map),
            active_id: AtomicU32::new(1),
            active_epoch: AtomicU64::new(0),
            timers: high_res_timer::Timers::default(),
        }
    }

    pub fn active_id(&self) -> u32 {
        self.active_id.load(Ordering::Acquire).max(1)
    }

    pub fn slot(&self, slot_id: Option<u32>) -> Arc<AppState> {
        let id = slot_id.filter(|&v| v > 0).unwrap_or_else(|| self.active_id());
        let mut g = self.slots.lock().expect("main slots mutex");
        g.entry(id).or_insert_with(|| Arc::new(AppState::new(id))).clone()
    }

    pub fn activate(&self, slot_id: u32) -> Arc<AppState> {
        let id = slot_id.max(1);
        let mut slots = self.slots.lock().expect("main slots mutex");
        let previous = self.active_id();
        if id != previous {
            if let Some(slot) = slots.get(&previous) {
                slot.timed_send.deactivate();
            }
            self.active_epoch.fetch_add(1, Ordering::Release);
            self.active_id.store(id, Ordering::Release);
        }
        slots
            .entry(id)
            .or_insert_with(|| Arc::new(AppState::new(id)))
            .clone()
    }

    pub fn remove(&self, slot_id: u32) -> Option<Arc<AppState>> {
        let mut g = self.slots.lock().expect("main slots mutex");
        let removed = g.remove(&slot_id);
        if let Some(slot) = &removed {
            if slot_id == self.active_id() {
                self.active_epoch.fetch_add(1, Ordering::Release);
            }
            slot.timed_send.deactivate();
        }
        if g.is_empty() {
            g.insert(1, Arc::new(AppState::new(1)));
            self.active_id.store(1, Ordering::Release);
        } else if self.active_id.load(Ordering::Acquire) == slot_id {
            if let Some(&first_id) = g.keys().next() {
                self.active_id.store(first_id, Ordering::Release);
            }
        }
        removed
    }

    pub fn list_summaries(&self) -> Vec<MainSlotSummary> {
        let slots: Vec<Arc<AppState>> = {
            let g = self.slots.lock().expect("main slots mutex");
            g.values().cloned().collect()
        };
        slots.into_iter().map(|s| s.summary()).collect()
    }
}

pub(crate) fn active_main_slot_id(app: &AppHandle) -> u32 {
    app.try_state::<Arc<MainLinks>>()
        .map(|p| p.active_id())
        .unwrap_or(1)
}

fn resolve_main_slot(app: &AppHandle, slot_id: Option<u32>) -> Arc<AppState> {
    app.state::<Arc<MainLinks>>().slot(slot_id)
}

fn emit_link_state(app: &AppHandle, slot_id: u32, state: &str) {
    let _ = app.emit(
        "link://state",
        serde_json::json!({ "slot_id": slot_id, "state": state }),
    );
}

fn emit_link_error(app: &AppHandle, slot_id: u32, message: String) {
    let _ = app.emit(
        "link://error",
        serde_json::json!({ "slot_id": slot_id, "message": message }),
    );
}

fn emit_link_tail_clear(app: &AppHandle, slot_id: u32) {
    let _ = app.emit(
        "link://tail",
        serde_json::json!({ "slot_id": slot_id, "chunk": serde_json::Value::Null }),
    );
}

#[tauri::command]
fn main_slot_ensure(pool: State<'_, Arc<MainLinks>>, slot_id: u32) -> MainSlotSummary {
    pool.slot(Some(slot_id.max(1))).summary()
}

#[tauri::command]
fn main_slot_activate(pool: State<'_, Arc<MainLinks>>, slot_id: u32) -> MainSlotSummary {
    pool.activate(slot_id.max(1)).summary()
}

#[tauri::command]
async fn main_slot_remove(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    slot_id: u32,
) -> Result<bool, String> {
    let existing = {
        let g = pool.slots.lock().expect("main slots mutex");
        g.get(&slot_id).cloned()
    };
    if let Some(st) = existing {
        if st.is_busy() {
            let _ = close_main_state(&app, st);
        }
    }
    Ok(pool.remove(slot_id).is_some())
}

#[tauri::command]
fn main_slots_list(pool: State<'_, Arc<MainLinks>>) -> Vec<MainSlotSummary> {
    pool.list_summaries()
}

// ── reader 线程 ───────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
struct RxRecord {
    data: Vec<u8>,
    ts_ms: i64,
}

/// Count the lossy UTF-8 stream, independently of framing and read boundaries.
/// A trailing partial scalar already counts as one replacement. Re-evaluate
/// just those 1..=3 bytes with the next read and subtract that provisional one.
#[derive(Default)]
struct RxCharCounter {
    suffix: Vec<u8>,
}

impl RxCharCounter {
    fn add(&mut self, bytes: &[u8], datagram: bool) -> u64 {
        if datagram {
            return String::from_utf8_lossy(bytes).chars().count() as u64;
        }
        let mut joined = std::mem::take(&mut self.suffix);
        let previous = u64::from(!joined.is_empty());
        let input = if joined.is_empty() {
            bytes
        } else {
            joined.extend_from_slice(bytes);
            &joined[..]
        };
        let mut count = 0;
        let mut last_invalid = &[][..];
        for chunk in input.utf8_chunks() {
            count += chunk.valid().chars().count() as u64;
            last_invalid = chunk.invalid();
            count += u64::from(!last_invalid.is_empty());
        }
        if std::str::from_utf8(last_invalid).is_err_and(|e| e.error_len().is_none()) {
            self.suffix.extend_from_slice(last_invalid);
        }
        count - previous
    }
}

/// Accumulates stream bytes into RX messages without letting TX timing decide
/// where a response starts or ends.
#[derive(Debug, Default)]
struct RxFramer {
    pending: Vec<u8>,
    last_ts: i64,
    /// Auto starts in line-aware mode. After a message ends by idle time while
    /// no newline was ever seen, it stays in idle mode for the connection.
    auto_idle: bool,
    auto_saw_line: bool,
}

impl RxFramer {
    fn set_interactive(&mut self) {
        // SSH / ASCII prompts may have no newline. Keep splitting on lines
        // even after an idle flush, including when switching modes mid-read.
        self.auto_idle = false;
        self.auto_saw_line = true;
    }

    fn push(&mut self, chunk: &[u8], ts_ms: i64, mode: RxFramingMode) -> Vec<RxRecord> {
        if chunk.is_empty() {
            return Vec::new();
        }
        self.pending.extend_from_slice(chunk);
        self.last_ts = ts_ms;
        if mode == RxFramingMode::Idle || (mode == RxFramingMode::Auto && self.auto_idle) {
            return Vec::new();
        }
        let Some(pos) = self.pending.iter().rposition(|&b| b == b'\n') else {
            return Vec::new();
        };
        if mode == RxFramingMode::Auto {
            self.auto_saw_line = true;
        }
        // Keep trailing CR in LF+CR ("\n\r") line endings attached to the same
        // record so it is not stranded as a stray idle-flushed "\r" frame.
        let mut end = pos + 1;
        while self.pending.get(end) == Some(&b'\r') {
            end += 1;
        }
        vec![self.take_prefix(end)]
    }

    /// 控制字符判定：包含 NUL 或非文本 C0 控制符的数据流视为二进制，不做 UTF-8 尾部截留。
    fn has_binary_ctrl(buf: &[u8]) -> bool {
        buf.iter()
            .any(|&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x08 | 0x0C | 0x1B))
    }

    /// Returns the largest prefix length of `buf` that does not split a valid
    /// trailing UTF-8 multi-byte sequence.
    /// 仅当整段前缀本身是合法 UTF-8 文本（无二进制控制符）且末尾确为严格合法的不完整 UTF-8 引导序列
    /// （`error_len().is_none()`）时才截留 1~3 字节；GBK 中文与二进制协议帧一律整包放行，绝不切碎。
    fn utf8_safe_len(buf: &[u8]) -> usize {
        match std::str::from_utf8(buf) {
            Ok(_) => buf.len(),
            Err(e) => {
                if e.error_len().is_none() {
                    let safe = e.valid_up_to();
                    if !Self::has_binary_ctrl(&buf[..safe]) {
                        return safe;
                    }
                }
                buf.len()
            }
        }
    }

    /// A newline is retained inside the message for display. Only an observed
    /// idle gap closes an idle-framed message.
    fn take_idle(
        &mut self,
        mode: RxFramingMode,
        idle_for: Duration,
        gap: Duration,
    ) -> Option<RxRecord> {
        if self.pending.is_empty() || idle_for < gap {
            return None;
        }
        match mode {
            RxFramingMode::Line => None,
            RxFramingMode::Idle => Some(self.take_all()),
            RxFramingMode::Auto => {
                let flush_len = if idle_for >= gap.saturating_mul(4) {
                    self.pending.len()
                } else {
                    let safe = Self::utf8_safe_len(&self.pending);
                    if safe == 0 {
                        return None;
                    }
                    safe
                };
                // Auto remains line-aware after seeing text, but still flushes
                // a trailing prompt/no-newline fragment instead of stranding it.
                if !self.auto_saw_line {
                    self.auto_idle = true;
                }
                Some(self.take_prefix(flush_len))
            }
        }
    }

    fn take_oversize(&mut self, limit: usize) -> Option<RxRecord> {
        if self.pending.len() <= limit {
            return None;
        }
        let mut cut = limit;
        // Back up at most 3 bytes if `limit` lands on a UTF-8 continuation byte
        // so text streams are not split mid-codepoint into U+FFFD.
        let floor = cut.saturating_sub(3);
        while cut > floor && (self.pending[cut] & 0xC0) == 0x80 {
            cut -= 1;
        }
        if cut == 0 {
            cut = limit;
        }
        Some(self.take_prefix(cut))
    }

    fn take_all(&mut self) -> RxRecord {
        self.take_prefix(self.pending.len())
    }

    fn take_prefix(&mut self, len: usize) -> RxRecord {
        RxRecord {
            data: self.pending.drain(..len).collect(),
            ts_ms: self.last_ts,
        }
    }
}

fn log_rx(app: &AppHandle, state: &Arc<AppState>, data: &[u8], ts_ms: i64) {
    if data.is_empty() {
        return;
    }
    {
        let _order = state.log_order.lock().expect("log order mutex");
        state
            .log
            .lock()
            .expect("log mutex")
            .push(ts_ms, Direction::Rx, data.to_vec());
    }
    let payload = Chunk {
        slot_id: state.slot_id,
        ts_ms,
        hex: hex::bytes_to_hex(data),
        text: String::from_utf8_lossy(data).to_string(),
        ascii: hex::ascii_column(data),
    };
    let _ = app.emit("link://data", payload);
}

fn finish_rx(app: &AppHandle, st: &Arc<AppState>, tail: Option<RxRecord>) {
    if let Some(record) = tail {
        log_rx(app, st, &record.data, record.ts_ms);
    }
    emit_link_tail_clear(app, st.slot_id);
}

fn emit_rx_tail(app: &AppHandle, slot_id: u32, framer: &RxFramer) {
    let chunk = if framer.pending.is_empty() {
        None
    } else {
        Some(Chunk {
            slot_id,
            ts_ms: framer.last_ts,
            hex: hex::bytes_to_hex(&framer.pending),
            text: String::from_utf8_lossy(&framer.pending).to_string(),
            ascii: hex::ascii_column(&framer.pending),
        })
    };
    let _ = app.emit(
        "link://tail",
        serde_json::json!({ "slot_id": slot_id, "chunk": chunk }),
    );
}

enum ReaderStart<'a> {
    Open(String),
    Accepted(&'a str),
    Reconnected(u32),
}

impl AppState {
    /// Install the writer and publish the new connection under lifecycle.
    /// Only after this returns can the read thread publish EOF or an error.
    fn install_reader(
        &self,
        conn: Conn,
        session: u64,
        stop: Arc<AtomicBool>,
        interactive: bool,
        startup: Option<ReaderStart<'_>>,
        mut emit: impl FnMut(&str, serde_json::Value),
    ) -> Result<(u64, std::sync::mpsc::Sender<()>), String> {
        let _lifecycle = self.lifecycle.lock().expect("lifecycle mutex");
        if self.link_session.load(Ordering::SeqCst) != session || self.closing.load(Ordering::Acquire) {
            return Err("连接已取消或已切换".into());
        }
        let mut link = self.link.lock().expect("link mutex");
        if link.is_some() {
            return Err("已有一个连接，请先断开".into());
        }
        let reader_id = self.reader_seq.fetch_add(1, Ordering::SeqCst) + 1;
        *self.rx_framer.lock().expect("rx framer mutex") = RxFramer {
            auto_saw_line: interactive,
            ..RxFramer::default()
        };
        *self.reader_stop.lock().expect("stop mutex") = Some(stop);
        *link = Some(conn);
        drop(link);

        let log_start = |line: String| {
            let _order = self.log_order.lock().expect("log order mutex");
            self.log.lock().expect("log mutex")
                .push(now_ms(), Direction::Sys, line.into_bytes());
        };
        match startup {
            Some(ReaderStart::Open(line)) => log_start(line),
            Some(ReaderStart::Accepted(addr)) => {
                log_start(format!("客户端接入 {addr}"));
                emit("srv-client", format!("接入 {addr}").into());
                emit("link://state", serde_json::json!({ "slot_id": self.slot_id, "state": "connected" }));
            }
            Some(ReaderStart::Reconnected(attempt)) => {
                self.reconnect_attempt.store(0, Ordering::SeqCst);
                self.reconnecting.store(false, Ordering::SeqCst);
                emit("link://reconnected", serde_json::json!({ "slot_id": self.slot_id, "attempt": attempt }));
            }
            None => {}
        }
        let (release, done) = std::sync::mpsc::channel();
        *self.reader_done.lock().expect("reader completion") = Some(done);
        Ok((reader_id, release))
    }
}

fn start_reader(
    app: AppHandle,
    st: Arc<AppState>,
    conn: Conn,
    session: u64,
    stop: Arc<AtomicBool>,
    startup: Option<ReaderStart<'_>>,
) -> Result<(), String> {
    let mut reader = conn.try_clone()?;
    let is_datagram = !conn.is_stream();
    let is_terminal = conn.is_ssh();
    let initial_framing = *st.rx_framing.lock().expect("rx framing mutex");
    let initial_interactive = is_terminal || st.ascii_mode.load(Ordering::Relaxed);
    let initial_poll = if is_datagram || is_terminal {
        transport::POLL_TIMEOUT
    } else if initial_interactive {
        Duration::from_millis(8)
    } else {
        initial_framing.poll_timeout()
    };
    reader
        .set_read_timeout(initial_poll)
        .map_err(|e| format!("设置读超时失败: {e}"))?;
    let (reader_id, released) = st.install_reader(
        conn, session, stop.clone(), initial_interactive, startup,
        |event, payload| { let _ = app.emit(event, payload); },
    )?;

    let ep_for_reconnect = st.endpoint.lock().expect("endpoint mutex").clone();
    std::thread::spawn(move || {
        // link://data is a completed RX message (multi-line text stays in one
        // record); link://tail is only a live preview of the unfinished one.
        const FLUSH_IDLE: Duration = Duration::from_millis(60);
        const INTERACTIVE_POLL: Duration = Duration::from_millis(8);
        const INTERACTIVE_GAP: Duration = Duration::from_millis(16);
        const INTERACTIVE_TAIL: Duration = Duration::from_millis(8);
        const MAX_PENDING: usize = 64 * 1024;
        // UDP 数据报最大 65,507 B；用 4096 B 缓冲会导致 Windows 下收到 >4KB 报文直接报 WSAEMSGSIZE 断线
        let mut buf = vec![0u8; if is_datagram { 65_535 } else { READ_CHUNK }];
        let mut chars = RxCharCounter::default();
        let is_serial = reader.is_serial();
        let mut last_rx = Instant::now();
        let mut last_tail_at = Instant::now();
        let mut tail_dirty = false;
        let mut applied_poll = initial_poll;
        let mut fast_idle_streak: u32 = 0;
        let mut read_error: Option<String> = None;
        loop {
            if stop.load(Ordering::Relaxed)
                || st.link_session.load(Ordering::SeqCst) != session
                || st.reader_seq.load(Ordering::SeqCst) != reader_id
            {
                break;
            }
            let framing = *st.rx_framing.lock().expect("rx framing mutex");
            let interactive = is_terminal || st.ascii_mode.load(Ordering::Relaxed);
            let mode = if interactive {
                RxFramingMode::Auto
            } else {
                framing.mode
            };
            if !is_datagram && !is_terminal {
                let wanted = if interactive {
                    INTERACTIVE_POLL
                } else {
                    framing.poll_timeout()
                };
                if wanted != applied_poll {
                    if reader.set_read_timeout(wanted).is_ok() {
                        applied_poll = wanted;
                    }
                }
            }
            let read_started = Instant::now();
            match reader.read(&mut buf) {
                Ok(0) => {
                    fast_idle_streak = 0;
                    if !is_datagram {
                        break;
                    }
                }
                Ok(n) => {
                    fast_idle_streak = 0;
                    // The timestamp belongs to the read that completed the line,
                    // not an older byte still waiting in `pending`. Otherwise a
                    // fresh response can inherit a timestamp from minutes ago.
                    let read_ts = now_ms();
                    let Some(mut framer) = st.reader_framer(session, reader_id) else { break; };
                    if interactive {
                        framer.set_interactive();
                    }
                    // 统计按"实际收到的字节"算，跟后面怎么分行无关
                    st.counters.lock().expect("counters mutex").1 += n as u64;
                    st.char_counts.lock().expect("chars mutex").1 += chars.add(&buf[..n], is_datagram);
                    last_rx = Instant::now();
                    if is_datagram {
                        // UDP is already message-framed by the socket.
                        log_rx(&app, &st, &buf[..n], read_ts);
                        emit_link_tail_clear(&app, st.slot_id);
                        last_tail_at = Instant::now();
                        continue;
                    }
                    let was_empty = framer.pending.is_empty();
                    let records = framer.push(&buf[..n], read_ts, mode);
                    let mut emitted = records.len();
                    for record in records {
                        log_rx(&app, &st, &record.data, record.ts_ms);
                    }
                    while let Some(record) = framer.take_oversize(MAX_PENDING) {
                        log_rx(&app, &st, &record.data, record.ts_ms);
                        emitted += 1;
                    }
                    let tail_interval = if interactive { INTERACTIVE_TAIL } else { FLUSH_IDLE };
                    if emitted > 0 {
                        emit_rx_tail(&app, st.slot_id, &framer);
                        last_tail_at = Instant::now();
                        tail_dirty = false;
                    } else if !framer.pending.is_empty() {
                        if (interactive && was_empty) || last_tail_at.elapsed() >= tail_interval {
                            // Interactive terminal mode pushes echo bytes immediately instead of
                            // holding them for FLUSH_IDLE (60ms); continuous bursts stay throttled.
                            emit_rx_tail(&app, st.slot_id, &framer);
                            last_tail_at = Instant::now();
                            tail_dirty = false;
                        } else {
                            tail_dirty = true;
                        }
                    }
                }
                // 空闲（读超时 / 被打断 / 非阻塞无数据）不算错误。
                // 串口/TCP 的自动/空闲模式在这里收口整条消息。
                Err(ref e) if transport::is_idle_read_error(e) => {
                    if is_serial
                        && applied_poll >= Duration::from_millis(4)
                        && read_started.elapsed() < Duration::from_millis(2)
                    {
                        fast_idle_streak = fast_idle_streak.saturating_add(1);
                        if fast_idle_streak >= 5 {
                            if let Err(alive_err) = reader.check_serial_alive() {
                                read_error = Some(format!("串口已断开: {alive_err}"));
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                    } else {
                        fast_idle_streak = 0;
                    }
                    if is_datagram {
                        continue;
                    }
                    let gap = if interactive {
                        INTERACTIVE_GAP
                    } else {
                        Duration::from_millis(framing.gap_ms)
                    };
                    let tail_interval = if interactive { INTERACTIVE_TAIL } else { FLUSH_IDLE };
                    let Some(mut framer) = st.reader_framer(session, reader_id) else { break; };
                    if interactive {
                        framer.set_interactive();
                    }
                    if let Some(record) = framer.take_idle(mode, last_rx.elapsed(), gap) {
                        log_rx(&app, &st, &record.data, record.ts_ms);
                        emit_rx_tail(&app, st.slot_id, &framer);
                        last_tail_at = Instant::now();
                        tail_dirty = false;
                    } else if tail_dirty
                        && !framer.pending.is_empty()
                        && last_tail_at.elapsed() >= tail_interval
                    {
                        emit_rx_tail(&app, st.slot_id, &framer);
                        last_tail_at = Instant::now();
                        tail_dirty = false;
                    }
                }
                // UDP 收到 ICMP Port Unreachable 时 Windows 可能返回 ConnectionReset，不中断监听
                Err(ref e)
                    if is_datagram && e.kind() == std::io::ErrorKind::ConnectionReset =>
                {
                    continue;
                }
                Err(e) => {
                    if !stop.load(Ordering::SeqCst) {
                        read_error = Some(e.to_string());
                    }
                    break;
                }
            }
        }
        drop(reader);
        let _ = released.send(());
        let (_disconnected, will_reconnect) = {
            let Some(_lifecycle) = st.reader_exit_guard(session, reader_id) else {
                return;
            };
            if let Some(record) = st.take_rx_tail() {
                log_rx(&app, &st, &record.data, record.ts_ms);
                emit_link_tail_clear(&app, st.slot_id);
            }
            let will_reconnect = AUTO_RECONNECT.load(Ordering::Relaxed)
                && matches!(ep_for_reconnect, Some(Endpoint::TcpClient { .. }));
            let still_listening = st.listener.lock().expect("listener mutex").is_some();
            if will_reconnect {
                // Set before removing the link so is_busy cannot briefly report idle.
                st.reconnecting.store(true, Ordering::SeqCst);
            } else if !still_listening {
                *st.endpoint.lock().expect("endpoint mutex") = None;
                *st.opened_at.lock().expect("opened mutex") = None;
            }
            let Some(disconnected) = st.link.lock().expect("link mutex").take() else {
                return;
            };
            // start_reader needs lifecycle to publish the next peer's connected.
            if let Some(error) = read_error {
                emit_link_error(&app, st.slot_id, format!("读取失败: {error}"));
            } else {
                emit_link_state(&app, st.slot_id, "closed");
            }
            (disconnected, will_reconnect)
        };
        if will_reconnect {
            if let Some(ep @ Endpoint::TcpClient { .. }) = ep_for_reconnect {
                spawn_reconnect(app, st, ep, session, true);
            }
        }
    });
    Ok(())
}

// ── 命令 ──────────────────────────────────────────────────────

#[tauri::command]
fn list_ports() -> Result<Vec<PortInfo>, String> {
    match serialport::available_ports() {
        Ok(ports) => Ok(ports.iter().map(describe).collect()),
        Err(e) => Err(format!("枚举串口失败: {e}")),
    }
}

/// 打开连接。串口 / TCP Client / UDP 立刻建立；TCP Server 先监听，
/// 有客户端连进来后再把状态推给前端。
#[tauri::command]
async fn open_transport(
    app: AppHandle,
    endpoint: Endpoint,
    slot_id: Option<u32>,
) -> Result<String, String> {
    open_main_slot(&app, slot_id, endpoint, "user")
}

/// 打开主连接。界面的「连接」按钮和 agent 的 `port_open` 共用这一条 ——
/// `by` = "user" / "agent"：前端收到 `main://opened` 会把界面里的连接参数同步过去。
pub(crate) fn open_main_slot(
    app: &AppHandle,
    slot_id: Option<u32>,
    endpoint: Endpoint,
    by: &str,
) -> Result<String, String> {
    let st = resolve_main_slot(app, slot_id);
    let ep_json = serde_json::to_value(&endpoint).unwrap_or_default();
    let msg = open_main_inner(app, st.clone(), endpoint, None)?;
    let _ = app.emit(
        "main://opened",
        serde_json::json!({ "slot_id": st.slot_id, "by": by, "endpoint": ep_json }),
    );
    Ok(msg)
}

fn open_main_inner(
    app: &AppHandle,
    st: Arc<AppState>,
    endpoint: Endpoint,
    confirmed: Option<&agent_port::Target>,
) -> Result<String, String> {
    // File transfer and upgrade take this slot's op_lock while they exclusively own
    // the connection, so a new link cannot silently replace their handle.
    let _setup = st
        .op_lock
        .try_lock()
        .map_err(|_| "当前有独占连接的操作正在进行，请等待完成".to_string())?;
    if st.is_busy() {
        return Err("已有一个连接，请先断开".into());
    }
    let open_request = {
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if let Some(target) = confirmed {
            target.check(&st)?;
        }
        st.link_session.load(Ordering::SeqCst)
    };

    if let Endpoint::TcpServer { .. } = endpoint {
        let server = transport::bind_server(&endpoint)?;
        let port = server.local_port();
        let stop = Arc::new(AtomicBool::new(false));
        let listener_done = Arc::new(AtomicBool::new(false));
        let session;
        {
            let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
            if st.is_busy() {
                return Err("已有一个连接，请先断开".into());
            }
            if let Some(target) = confirmed {
                target.check(&st)?;
            }
            if st.link_session.load(Ordering::SeqCst) != open_request {
                return Err("连接请求已取消".into());
            }
            session = st.link_session.fetch_add(1, Ordering::SeqCst) + 1;
            st.reconnecting.store(false, Ordering::SeqCst);
            st.reconnect_attempt.store(0, Ordering::SeqCst);
            *st.counters.lock().expect("counters mutex") = (0, 0);
            *st.char_counts.lock().expect("chars mutex") = (0, 0);
            *st.opened_at.lock().expect("opened mutex") = Some(Instant::now());
            *st.endpoint.lock().expect("endpoint mutex") = Some(endpoint.clone());
            *st.reader_stop.lock().expect("stop mutex") = Some(stop.clone());
            *st.listener.lock().expect("listener mutex") = Some(server.clone());
            *st.listener_done.lock().expect("listener_done mutex") = Some(listener_done.clone());
            let _order = st.log_order.lock().expect("log order mutex");
            st.log.lock().expect("log mutex").push(
                now_ms(),
                Direction::Sys,
                format!("listen {}", endpoint.label()).into_bytes(),
            );
        }

        let handle = app.clone();
        let st2 = st.clone();
        std::thread::spawn(move || {
            struct DoneGuard(Arc<AtomicBool>);
            impl Drop for DoneGuard {
                fn drop(&mut self) {
                    self.0.store(true, Ordering::Release);
                }
            }
            // 字段顺序：先 drop server（关闭监听 socket），最后由 _done 标记退出完成
            let _done = DoneGuard(listener_done);
            let server = server;
            // 循环收：一个客户端断开后继续等下一个（设备重启/重连能自动接上），
            // 用户不用重新点"连接"。
            loop {
                if stop.load(Ordering::Relaxed)
                    || st2.link_session.load(Ordering::SeqCst) != session
                {
                    return;
                }
                let stream = match transport::accept_client(&server, &stop) {
                    Ok(Some(s)) => s,
                    Ok(None) => return,
                    Err(err) => {
                        let still_current = {
                            let _lifecycle = st2.lifecycle.lock().expect("lifecycle mutex");
                            if st2.link_session.load(Ordering::SeqCst) == session {
                                *st2.listener.lock().expect("listener mutex") = None;
                                *st2.endpoint.lock().expect("endpoint mutex") = None;
                                *st2.opened_at.lock().expect("opened mutex") = None;
                                true
                            } else {
                                false
                            }
                        };
                        if still_current {
                            emit_link_error(&handle, st2.slot_id, format!("TCP 监听异常退出: {err}"));
                            emit_link_state(&handle, st2.slot_id, "closed");
                        }
                        return;
                    }
                };
                if stop.load(Ordering::Relaxed)
                    || st2.link_session.load(Ordering::SeqCst) != session
                {
                    return;
                }
                let addr = stream
                    .peer_addr()
                    .map(|a| a.to_string())
                    .unwrap_or_else(|_| "?".to_string());
                // Publish connected after installing the link but before even
                // a peer that closes immediately can publish its final event.
                if let Err(e) = start_reader(
                    handle.clone(),
                    st2.clone(),
                    Conn::Tcp(stream),
                    session,
                    stop.clone(),
                    Some(ReaderStart::Accepted(&addr)),
                ) {
                    if !stop.load(Ordering::Relaxed)
                        && st2.link_session.load(Ordering::SeqCst) == session
                    {
                        emit_link_error(&handle, st2.slot_id, e);
                    }
                    continue;
                }
                // 等这条连接结束（reader 会在断开时把 link 清掉）；短轮询确保断开时及时释放监听 socket
                while st2.link.lock().expect("link mutex").is_some()
                    && !stop.load(Ordering::Relaxed)
                    && st2.link_session.load(Ordering::SeqCst) == session
                {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                if stop.load(Ordering::Relaxed)
                    || st2.link_session.load(Ordering::SeqCst) != session
                {
                    return;
                }
                let _order = st2.log_order.lock().expect("log order mutex");
                st2.log.lock().expect("log mutex").push(
                    now_ms(),
                    Direction::Sys,
                    format!("客户端断开 {addr}").into_bytes(),
                );
                drop(_order);
                let _ = handle.emit("srv-client", format!("断开 {addr}"));
            }
        });
        return Ok(format!("正在监听，端口 {port}（可反复接入）"));
    }

    let conn = transport::open_endpoint(&endpoint)?;
    // UDP 本地端口填 0 时把系统分配到的真实端口带回去，方便两个实例互指
    let local_hint = match conn.udp() {
        Some(ep) => format!("（本地端口 {}）", ep.local_port()),
        None => String::new(),
    };
    let stop = Arc::new(AtomicBool::new(false));
    let session;
    {
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if st.is_busy() {
            return Err("已有一个连接，请先断开".into());
        }
        if let Some(target) = confirmed {
            target.check(&st)?;
        }
        if st.link_session.load(Ordering::SeqCst) != open_request {
            return Err("连接请求已取消".into());
        }
        session = st.link_session.fetch_add(1, Ordering::SeqCst) + 1;
        st.reconnecting.store(false, Ordering::SeqCst);
        st.reconnect_attempt.store(0, Ordering::SeqCst);
        *st.counters.lock().expect("counters mutex") = (0, 0);
        *st.char_counts.lock().expect("chars mutex") = (0, 0);
        *st.opened_at.lock().expect("opened mutex") = Some(Instant::now());
        *st.endpoint.lock().expect("endpoint mutex") = Some(endpoint.clone());
    }
    if let Err(e) = start_reader(
        app.clone(),
        st.clone(),
        conn,
        session,
        stop,
        Some(ReaderStart::Open(format!("open {}{}", endpoint.label(), local_hint))),
    ) {
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if st.link_session.load(Ordering::SeqCst) == session {
            st.endpoint.lock().expect("endpoint mutex").take();
            *st.opened_at.lock().expect("opened mutex") = None;
        }
        return Err(e);
    }
    Ok(format!("已连接 {}{}", endpoint.label(), local_hint))
}

/// 断开 / 停止监听。
#[tauri::command]
async fn close_transport(app: AppHandle, slot_id: Option<u32>) -> Result<String, String> {
    close_main_slot(&app, slot_id)
}

/// 实时切换当前已打开串口的 DTR / RTS 控制线电平（未连接串口时静默返回）。
#[tauri::command]
fn set_serial_signals(
    pool: State<'_, Arc<MainLinks>>,
    dtr: Option<bool>,
    rts: Option<bool>,
    slot_id: Option<u32>,
) -> Result<(), String> {
    let state = pool.slot(slot_id);
    let hw_flow = {
        let ep = state.endpoint.lock().expect("endpoint mutex");
        match ep.as_ref() {
            Some(Endpoint::Serial { config, .. }) => {
                config.flow_control == kdock_core::FlowControlCfg::Hardware
            }
            _ => return Ok(()),
        }
    };
    let effective_rts = if hw_flow { None } else { rts };
    {
        let mut link = state.link.lock().expect("link mutex");
        if let Some(conn) = link.as_mut() {
            if conn.is_serial() {
                conn.set_serial_signals(dtr, effective_rts)?;
            } else {
                return Ok(());
            }
        } else {
            return Ok(());
        }
    }
    let mut ep = state.endpoint.lock().expect("endpoint mutex");
    if let Some(Endpoint::Serial { config, .. }) = ep.as_mut() {
        if let Some(level) = dtr {
            config.dtr = level;
        }
        if let Some(level) = effective_rts {
            config.rts = level;
        }
    }
    Ok(())
}

/// 断开主连接（界面「断开」和 agent 的 `port_close` 共用）
pub(crate) fn close_main_slot(app: &AppHandle, slot_id: Option<u32>) -> Result<String, String> {
    let st = resolve_main_slot(app, slot_id);
    close_main_state(app, st)
}

fn close_main_state(app: &AppHandle, st: Arc<AppState>) -> Result<String, String> {
    close_main_checked(app, st, None)
}

fn close_main_checked(
    app: &AppHandle,
    st: Arc<AppState>,
    confirmed: Option<&agent_port::Target>,
) -> Result<String, String> {
    let had_link;
    let listening;
    let listener_done;
    let label;
    {
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if let Some(target) = confirmed {
            target.check(&st)?;
        }
        if st.closing.swap(true, Ordering::SeqCst) {
            return Err("正在断开，请稍候".into());
        }
        st.reconnecting.store(false, Ordering::SeqCst);
        st.reconnect_attempt.store(0, Ordering::SeqCst);
        if let Some(flag) = st.reader_stop.lock().expect("stop mutex").take() {
            flag.store(true, Ordering::SeqCst);
        }
        listening = st.listener.lock().expect("listener mutex").take().is_some();
        listener_done = st
            .listener_done
            .lock()
            .expect("listener_done mutex")
            .take();
        let mut link = st.link.lock().expect("link mutex").take();
        had_link = link.is_some();
        if let Some(conn) = link.as_mut() {
            conn.shutdown();
        }
        drop(link);
        // Let the last completed read reach the framer before invalidation.
        // A broken driver must still allow the user to disconnect.
        let _ = st.stop_reader();
        finish_rx(app, &st, st.invalidate_and_drain_reader());
        label = st
            .endpoint
            .lock()
            .expect("endpoint mutex")
            .take()
            .map(|e| e.label());
        *st.opened_at.lock().expect("opened mutex") = None;
    }
    let had_connection = had_link || listening || label.is_some();
    if let Some(done) = listener_done {
        let deadline = Instant::now() + Duration::from_millis(250);
        while !done.load(Ordering::Acquire) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    if !had_connection {
        st.closing.store(false, Ordering::SeqCst);
        return Err("当前没有连接".into());
    }
    let label = label.unwrap_or_else(|| "?".into());
    let _order = st.log_order.lock().expect("log order mutex");
    st.log.lock().expect("log mutex").push(
        now_ms(),
        Direction::Sys,
        format!("close {label}").into_bytes(),
    );
    // Keep reopen blocked until the old preview is cleared and the log closed.
    st.closing.store(false, Ordering::SeqCst);
    Ok(format!("已断开 {label}"))
}

/// 发送。`mode` 取 `text` / `hex`，四种传输共用同一条路径。
#[tauri::command]
async fn write_data(
    app: AppHandle,
    payload: String,
    mode: String,
    line_ending: String,
    raw: Option<bool>,
    slot_id: Option<u32>,
) -> Result<WriteAck, String> {
    let is_raw = raw.unwrap_or(false);
    // Bind before queueing: resolving the active slot in the worker could
    // redirect a pending keystroke to a different tab or TCP peer.
    let target = WriteTarget::capture(resolve_main_slot(&app, slot_id));
    tauri::async_runtime::spawn_blocking(move || {
        write_to_target(target, &payload, &mode, &line_ending, is_raw)
    })
    .await
    .map_err(|e| format!("发送任务异常: {e}"))?
}

struct WriteTarget {
    state: Arc<AppState>,
    session: u64,
    reader_id: u64,
}

impl WriteTarget {
    fn capture(state: Arc<AppState>) -> Self {
        // reader_seq changes on every new peer, even when the listening
        // session survives. Sampling it first makes an intervening swap stale.
        let reader_id = state.reader_seq.load(Ordering::SeqCst);
        let session = state.link_session.load(Ordering::SeqCst);
        Self { state, session, reader_id }
    }

    fn current(&self) -> bool {
        !self.state.closing.load(Ordering::Acquire)
            && self.state.link_session.load(Ordering::SeqCst) == self.session
            && self.state.reader_seq.load(Ordering::SeqCst) == self.reader_id
    }

    fn record(&self, bytes: &[u8], raw: bool) -> Result<(), String> {
        let state = &self.state;
        let chars = String::from_utf8_lossy(bytes).chars().count() as u64;
        // Hold lifecycle only for the commit, never for blocking transport I/O.
        let _lifecycle = state.lifecycle.lock().expect("lifecycle mutex");
        if !self.current() || state.link.lock().expect("link mutex").is_none() {
            return Err("连接已断开或已切换，本次发送未写入日志".into());
        }
        let _order = state.log_order.lock().expect("log order mutex");
        {
            let mut log = state.log.lock().expect("log mutex");
            if raw {
                log.push_tx_coalesced(now_ms(), bytes.to_vec());
            } else {
                log.push(now_ms(), Direction::Tx, bytes.to_vec());
            }
        }
        state.counters.lock().expect("counters mutex").0 += bytes.len() as u64;
        state.char_counts.lock().expect("chars mutex").0 += chars;
        Ok(())
    }
}

fn write_to_target(
    target: WriteTarget,
    payload: &str,
    mode: &str,
    line_ending: &str,
    raw: bool,
) -> Result<WriteAck, String> {
    // `raw = true`：ASCII 交互(终端)模式专用 —— 一个字符都不加工，原样写出去。
    // 关键是"不剥末尾换行"：终端里敲回车本来就只发一个 "\r"，
    // 如果交给 `LineEnding::encode`，它会把末尾换行当成"用户多打的回车"剥掉，
    // 结果编码成空串，设备永远收不到回车（ASCII 模式下敲不动的根因）。
    let bytes: Vec<u8> = encode_payload(payload, mode, line_ending, raw)?;

    if bytes.is_empty() {
        return Err("没有可发送的内容".into());
    }

    write_encoded(&target, &bytes, raw, None)?;
    Ok(WriteAck {
        bytes: bytes.len(),
        hex: hex::bytes_to_hex(&bytes),
        ascii: hex::ascii_column(&bytes),
        text: String::from_utf8_lossy(&bytes).to_string(),
    })
}

// Timed runs encode the entire sequence before the first write. Reuse the
// normal serialization, generation checks, transport pacing and log commit.
// Never queue a timed frame behind a slow write and send it much later.
fn write_encoded(
    target: &WriteTarget,
    bytes: &[u8],
    raw: bool,
    stopped: Option<&dyn Fn() -> bool>,
) -> Result<(), String> {
    let state = &target.state;
    let _write_guard = if stopped.is_some() {
        state
            .write_lock
            .try_lock()
            .map_err(|_| "连接正在发送，定时任务已停止")?
    } else {
        state.write_lock.lock().expect("write mutex")
    };
    let cancel = || !target.current() || stopped.is_some_and(|f| f());
    if cancel() {
        return Err("连接已切换，本次发送已取消".into());
    }
    // 仅短探本槽位 op_lock（立即释放）：有独占升级/文件操作时不抢写，也不阻塞其他标签页连接。
    {
        let _op_probe = state
            .op_lock
            .try_lock()
            .map_err(|_| "当前有独占连接的操作正在进行，请等待完成".to_string())?;
    }
    // 先短暂持有 state.link 克隆写句柄后立刻释放，绝不跨阻塞写 I/O 持有 state.link 或 log_order：
    // 1) 避免 TCP 全双工收发时 log_rx 被 log_order 卡住导致死锁；
    // 2) 避免串口慢写期间阻塞读线程引发高波特率 RX 丢字节；
    // 3) 避免 SSH/TCP 写卡死时 close_main 拿不到 state.link 而无法 shutdown/kill。
    let mut writer = {
        let guard = state.link.lock().expect("link mutex");
        if cancel() {
            return Err("连接已切换，本次发送已取消".into());
        }
        let conn = guard
            .as_ref()
            .ok_or("还没有连接（TCP Server 需要先等客户端接入）")?;
        conn.try_clone()?
    };
    if stopped.is_some() {
        // 在实际写句柄上复核，部分平台的既有克隆不会同步超时选项。
        high_res_timer::require_bounded_write(&writer)?;
    }
    if raw {
        writer.write_interactive_until(bytes, cancel)
    } else {
        writer.write_paced_until(bytes, cancel)
    }
    .map_err(|e| format!("发送失败: {e}"))?;
    drop(writer);
    target.record(bytes, raw)
}

#[tauri::command]
fn get_log(pool: State<'_, Arc<MainLinks>>, slot_id: Option<u32>) -> Vec<LogLine> {
    pool.slot(slot_id).log.lock().expect("log mutex").lines().to_vec()
}

/// 页面缩放（设置里的"字号 × 放大"）。用 WebView 自己的页面缩放，所以控件、文本、字号一起变，
/// 而且是**叠加**在系统显示缩放之上的（系统 125% + 用户 110% = 实际 137.5%）。
#[tauri::command]
fn window_set_zoom(app: AppHandle, scale: f64) -> Result<(), String> {
    let s = if scale.is_finite() { scale.clamp(0.5, 3.0) } else { 1.0 };
    if let Some(w) = app.get_webview("main") {
        w.set_zoom(s).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 本机 IPv4 地址（agent 开 TCP 服务端 / UDP 时要告诉用户连哪个地址）。
/// 两条路：先按主机名解析（能拿到多张网卡的地址），拿不到再用"UDP connect 问路由"兜一下。
pub(crate) fn local_ips() -> Vec<String> {
    use std::net::ToSocketAddrs;
    let mut out: Vec<String> = Vec::new();
    if let Ok(name) = std::env::var("COMPUTERNAME") {
        if let Ok(list) = (name.as_str(), 0u16).to_socket_addrs() {
            for a in list {
                if let std::net::IpAddr::V4(v4) = a.ip() {
                    let s = v4.to_string();
                    if !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        }
    }
    if out.is_empty() {
        if let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0") {
            // UDP 的 connect 只是记下对端/问一下路由表，不会真的发包
            if s.connect("8.8.8.8:80").is_ok() {
                if let Ok(a) = s.local_addr() {
                    out.push(a.ip().to_string());
                }
            }
        }
    }
    out
}

#[tauri::command]
fn net_interfaces() -> Vec<serde_json::Value> {
    let script = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | \
        Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } | \
        Select-Object InterfaceAlias,IPAddress,InterfaceIndex | ConvertTo-Json -Compress";
    let mut cmd = std::process::Command::new("powershell");
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(out) = device_command::run(&mut cmd, "网络接口", std::time::Duration::from_secs(12),
        1024 * 1024, None, || false) else { return Vec::new() };
    let text = out.stdout;
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text.trim()) else {
        return Vec::new();
    };
    match v {
        serde_json::Value::Array(a) => a,
        serde_json::Value::Object(_) => vec![v],
        _ => Vec::new(),
    }
}

/// 剥离 ANSI / OSC / ConPTY 光标定位序列并应用退格，把终端流整理为可读纯文本：
/// - CSI 行列定位（如 `\x1b[4;1H`）和清屏（`\x1b[2J`）转成换行，避免 Windows ConPTY 把多行粘成一行；
/// - 其余 CSI / OSC / ESC 序列直接移除；
/// - 供 Agent `port_read` 与导出给文件管理器阅读的 `.log` 共用。
pub(crate) fn strip_ansi_for_text(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == 0x1B {
            if i + 1 >= bytes.len() {
                break;
            }
            match bytes[i + 1] {
                b']' => {
                    // OSC: ESC ] ... BEL or ESC \
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1B && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                b'[' => {
                    // CSI: ESC [ params intermediates final(@..=~)
                    let start = i + 2;
                    let mut j = start;
                    while j < bytes.len() && !(0x40..=0x7E).contains(&bytes[j]) {
                        j += 1;
                    }
                    if j < bytes.len() {
                        let final_b = bytes[j];
                        let params = &raw[start..j];
                        if matches!(final_b, b'H' | b'f')
                            || (final_b == b'J' && matches!(params, "2" | "3"))
                        {
                            if !out.is_empty() && !out.ends_with('\n') {
                                out.push('\n');
                            }
                        }
                        i = j + 1;
                        continue;
                    }
                    break;
                }
                b'(' | b')' => {
                    i = (i + 3).min(bytes.len());
                    continue;
                }
                _ => {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
            }
        }
        let ch = raw[i..].chars().next().unwrap();
        i += ch.len_utf8();
        match ch {
            '\r' => {}
            '\x08' => {
                if !out.ends_with('\n') {
                    out.pop();
                }
            }
            _ => out.push(ch),
        }
    }
    out
}

/// agent 查询只读取既有槽位，保留同一实例直至取完日志。
pub(crate) fn main_log_text_slot(
    app: &AppHandle,
    slot_id: Option<u32>,
    tail: usize,
) -> Result<String, String> {
    let state = app.state::<Arc<MainLinks>>().existing(slot_id)?;
    let actual_id = state.slot_id;
    let lines = {
        let log = state.log.lock().expect("log mutex");
        let lines = log.lines();
        lines[lines.len().saturating_sub(tail.max(1))..].to_vec()
    };
    if lines.is_empty() {
        return Ok(format!(
            "（主连接#{actual_id} 还没有任何收发记录 —— 用户可能还没连接，或者还没收发过）"
        ));
    }
    let mut out = String::new();
    for l in &lines {
        let dir = l.dir.tag();
        let stamp = match local_hms(l.ts_ms) {
            Some((h, m, s, ms)) => format!("{h:02}:{m:02}:{s:02}.{ms:03}"),
            None => format!("{}", l.ts_ms),
        };
        let text = String::from_utf8_lossy(&l.data);
        let stripped = strip_ansi_for_text(&text);
        let printable = !stripped.trim().is_empty()
            && stripped
                .chars()
                .all(|c| !c.is_control() || matches!(c, '\n' | '\t'));
        let body = if printable {
            stripped.trim_matches('\n').replace('\n', "↵")
        } else if text.trim().is_empty() {
            hex::bytes_to_hex(&l.data)
        } else {
            hex::bytes_to_hex(&l.data)
        };
        out.push_str(&format!("[{stamp}] {dir} {body}\n"));
    }
    Ok(out)
}

/// 渲染可供文件管理器 / 记事本直接搜索阅读的纯文本会话日志（UTF-8，自动剥离 ANSI 控制码）。
pub(crate) fn format_session_readable_log(lines: &[LogLine], header: Option<&str>) -> String {
    let mut out = String::new();
    if let Some(h) = header.map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str(&format!("# KDock Session Log | {h}\n"));
    }
    for l in lines {
        let dir = l.dir.tag();
        let stamp = match local_ymd_hms(l.ts_ms) {
            Some((y, mo, d, h, m, s, ms)) => {
                format!("{y:04}-{mo:02}-{d:02} {h:02}:{m:02}:{s:02}.{ms:03}")
            }
            None => format!("{}", l.ts_ms),
        };
        let raw = String::from_utf8_lossy(&l.data);
        let stripped = strip_ansi_for_text(&raw);
        let printable = !stripped.trim().is_empty()
            && stripped
                .chars()
                .all(|c| !c.is_control() || matches!(c, '\n' | '\t'));
        if printable {
            for seg in stripped.split('\n') {
                if seg.trim().is_empty() {
                    continue;
                }
                out.push_str(&format!("[{stamp} {dir}] {seg}\n"));
            }
        } else {
            out.push_str(&format!("[{stamp} {dir}] [HEX] {}\n", hex::bytes_to_hex(&l.data)));
        }
    }
    out
}

#[cfg(windows)]
fn local_ymd_hms(ts_ms: i64) -> Option<(u16, u16, u16, u16, u16, u16, u16)> {
    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    #[repr(C)]
    #[derive(Default)]
    struct SystemTimeW {
        year: u16,
        month: u16,
        dow: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        ms: u16,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn FileTimeToLocalFileTime(inp: *const FileTime, out: *mut FileTime) -> i32;
        fn FileTimeToSystemTime(ft: *const FileTime, st: *mut SystemTimeW) -> i32;
    }
    if ts_ms <= 0 {
        return None;
    }
    let ticks = (ts_ms as i128) * 10_000 + 116_444_736_000_000_000i128;
    let ft = FileTime {
        low: (ticks as u64 & 0xFFFF_FFFF) as u32,
        high: (ticks >> 32) as u32,
    };
    let mut lt = FileTime::default();
    let mut st = SystemTimeW::default();
    unsafe {
        if FileTimeToLocalFileTime(&ft, &mut lt) == 0 {
            return None;
        }
        if FileTimeToSystemTime(&lt, &mut st) == 0 {
            return None;
        }
    }
    Some((st.year, st.month, st.day, st.hour, st.minute, st.second, st.ms))
}

#[cfg(not(windows))]
fn local_ymd_hms(_ts_ms: i64) -> Option<(u16, u16, u16, u16, u16, u16, u16)> {
    None
}

/// 毫秒时间戳 → 本地钟点
fn local_hms(ts_ms: i64) -> Option<(u16, u16, u16, u16)> {
    local_ymd_hms(ts_ms).map(|(_, _, _, h, m, s, ms)| (h, m, s, ms))
}

#[tauri::command]
fn clear_log(app: AppHandle, pool: State<'_, Arc<MainLinks>>, slot_id: Option<u32>) {
    let slot = pool.slot(slot_id);
    slot.clear_log_and_tail(|| emit_link_tail_clear(&app, slot.slot_id));
}

#[tauri::command]
async fn get_stats(app: AppHandle, slot_id: Option<u32>) -> Result<Stats, String> {
    stats_of_slot(&app, slot_id)
}

/// 主连接状态（界面的 get_stats 与 agent 的 port_state 共用）
pub(crate) fn list_main_slots(app: &AppHandle) -> Vec<MainSlotSummary> {
    app.state::<Arc<MainLinks>>().list_summaries()
}

pub(crate) fn stats_of_slot(app: &AppHandle, slot_id: Option<u32>) -> Result<Stats, String> {
    let state = app.state::<Arc<MainLinks>>().existing(slot_id)?;
    let log = state.log.lock().expect("log mutex");
    // try_lock：设备读写/升级这类"独占连接"的操作会把 link 占住很久，
    // 而 get_stats 是前端每 500ms 轮询一次的 —— 用 lock() 会把主线程（同步命令跑在主线程）冻住，
    // 整个界面就"无响应"了。拿不到锁就按 endpoint 判断，够界面用。
    let connected = match state.link.try_lock() {
        Ok(g) => g.is_some(),
        Err(_) => state.endpoint.lock().map(|e| e.is_some()).unwrap_or(false),
    };
    let listening = state.listener.lock().expect("listener mutex").is_some();
    let endpoint = state.endpoint.lock().expect("endpoint mutex").clone();
    let opened = *state.opened_at.lock().expect("opened mutex");
    let (tx, rx) = *state.counters.lock().expect("counters mutex");
    let (tx_chars, rx_chars) = *state.char_counts.lock().expect("chars mutex");

    let elapsed_ms = opened.map(|t| t.elapsed().as_millis() as u64).unwrap_or(0);
    let secs = elapsed_ms as f64 / 1000.0;
    Ok(Stats {
        slot_id: state.slot_id,
        connected,
        listening,
        reconnecting: state.reconnecting.load(Ordering::SeqCst),
        reconnect_attempt: state.reconnect_attempt.load(Ordering::SeqCst),
        mode: endpoint.as_ref().map(|e| e.mode().to_string()),
        label: endpoint.as_ref().map(|e| e.label()),
        tx_bytes: tx,
        rx_bytes: rx,
        tx_chars,
        rx_chars,
        elapsed_ms,
        tx_rate: if secs > 0.0 { tx as f64 / secs } else { 0.0 },
        rx_rate: if secs > 0.0 { rx as f64 / secs } else { 0.0 },
        log_lines: log.len(),
    })
}

static ARCHIVE_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn write_session_pair(
    lines: &[LogLine],
    jsonl_text: &str,
    target_path: &std::path::Path,
    header: Option<&str>,
) -> Result<(), String> {
    let _guard = ARCHIVE_WRITE.lock().map_err(|_| "归档锁不可用")?;
    write_session_pair_locked(lines, jsonl_text, target_path, header)
}

fn write_session_pair_locked(
    lines: &[LogLine],
    jsonl_text: &str,
    target_path: &std::path::Path,
    header: Option<&str>,
) -> Result<(), String> {
    let readable = format_session_readable_log(lines, header);
    let ext = target_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "log" || ext == "txt" {
        return atomic_file::write(target_path, readable.as_bytes());
    }

    // Stage and sync both files before publishing either. Commit the
    // replayable JSONL last. A failed companion write must keep the old pair.
    let log_path = target_path.with_extension("log");
    let events = atomic_file::stage(target_path, jsonl_text.as_bytes())?;
    let log = atomic_file::stage(&log_path, readable.as_bytes())?;
    atomic_file::commit(log, &log_path)?;
    atomic_file::commit(events, target_path)
}

#[tauri::command]
fn save_session(
    pool: State<'_, Arc<MainLinks>>,
    path: String,
    slot_id: Option<u32>,
) -> Result<usize, String> {
    let st = pool.slot(slot_id);
    let header = st.endpoint.lock().expect("endpoint mutex").as_ref().map(|e| e.label());
    let log = st.log.lock().expect("log mutex").clone();
    let n = log.len();
    write_session_pair(log.lines(), &log.to_jsonl(), std::path::Path::new(&path), header.as_deref())?;
    Ok(n)
}

/// 自动将有流量的主连接会话归档到分类目录（同时落盘可读 `.log` 与可回放 `.jsonl`）；
/// 若 SSH 主机名随后识别出来导致目录迁移，自动清理旧路径及空文件夹。
#[tauri::command]
fn sync_session_archive(
    pool: State<'_, Arc<MainLinks>>,
    dir: String,
    file_stem: String,
    slot_id: Option<u32>,
    prev_stem_path: Option<String>,
    header: Option<String>,
) -> Result<Option<String>, String> {
    let clean_dir = dir.trim();
    let clean_stem = file_stem.trim();
    if clean_dir.is_empty() || clean_stem.is_empty() {
        return Ok(None);
    }
    let st = pool.slot(slot_id);
    let ep_label = st.endpoint.lock().expect("endpoint mutex").as_ref().map(|e| e.label());
    let log = st.log.lock().expect("log mutex").clone();
    if log.is_empty() {
        return Ok(None);
    }

    let stem_path = std::path::PathBuf::from(clean_dir).join(clean_stem);
    let jsonl_path = archive_file(&stem_path, ".jsonl");
    let hdr = header
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(ep_label.as_deref());
    archive_and_retire(log.lines(), &log.to_jsonl(), &jsonl_path, hdr, prev_stem_path.as_deref())?;
    Ok(Some(stem_path.to_string_lossy().to_string()))
}

fn archive_file(stem: &std::path::Path, suffix: &str) -> std::path::PathBuf {
    let mut path = stem.as_os_str().to_owned();
    path.push(suffix);
    path.into()
}

fn archive_and_retire(
    lines: &[LogLine],
    jsonl: &str,
    target: &std::path::Path,
    header: Option<&str>,
    previous: Option<&str>,
) -> Result<(), String> {
    let _guard = ARCHIVE_WRITE.lock().map_err(|_| "归档锁不可用")?;
    write_session_pair_locked(lines, jsonl, target, header)?;
    if let Some(prev) = previous.map(str::trim).filter(|s| !s.is_empty()) {
        let old = archive_file(std::path::Path::new(prev), ".jsonl");
        // Directory aliases and case-only moves may resolve to the same file.
        let (Ok(src), Ok(dst)) = (old.canonicalize(), target.canonicalize()) else {
            return Ok(());
        };
        if !src.as_os_str().eq_ignore_ascii_case(dst.as_os_str()) {
            let _ = std::fs::remove_file(&old);
            let _ = std::fs::remove_file(archive_file(std::path::Path::new(prev), ".log"));
            if let Some(dir) = old.parent().filter(|d| Some(*d) != target.parent()) {
                let _ = std::fs::remove_dir(dir);
            }
        }
    }
    Ok(())
}

#[test]
fn dotted_serial_stems_keep_both_archive_pairs() {
    let tmp = tempfile::tempdir().unwrap();
    for name in ["串口.1", "串口.2"] {
        let path = archive_file(&tmp.path().join(name), ".jsonl");
        archive_and_retire(&[], name, &path, None, None).unwrap();
    }
    for name in ["串口.1", "串口.2"] {
        assert_eq!(std::fs::read_to_string(tmp.path().join(format!("{name}.jsonl"))).unwrap(), name);
        assert!(tmp.path().join(format!("{name}.log")).exists());
    }
}

#[test]
fn companion_failure_keeps_previous_pair_until_both_archives_commit() {
    let tmp = tempfile::tempdir().unwrap();
    let prev = tmp.path().join("old");
    let target = tmp.path().join("new.jsonl");
    let log = target.with_extension("log");
    let save = || archive_and_retire(&[], "fresh", &target, None, prev.to_str());
    std::fs::write(prev.with_extension("log"), "old log").unwrap();
    std::fs::write(prev.with_extension("jsonl"), "old json").unwrap();
    std::fs::write(&target, "earlier").unwrap();
    std::fs::create_dir(&log).unwrap();
    assert!(save().unwrap_err().contains("new.log"));
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "earlier");
    for ext in ["log", "jsonl"] {
        assert!(prev.with_extension(ext).is_file());
    }
    std::fs::remove_dir(&log).unwrap();
    save().unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "fresh");
    assert!(log.is_file());
    assert!(!prev.with_extension("jsonl").exists() && !prev.with_extension("log").exists());
    archive_and_retire(
        &[],
        "next",
        &target,
        None,
        target.with_extension("1").to_str(),
    )
    .unwrap();
    assert!(target.is_file() && log.is_file());
}

#[tauri::command]
fn load_session(
    pool: State<'_, Arc<MainLinks>>,
    path: String,
    slot_id: Option<u32>,
) -> Result<usize, String> {
    let text = std::fs::read_to_string(&path).map_err(|e| format!("读取 {path} 失败: {e}"))?;
    let loaded = SessionLog::from_jsonl(&text).map_err(|e| format!("解析 {path} 失败: {e}"))?;
    let n = loaded.len();
    *pool.slot(slot_id).log.lock().expect("log mutex") = loaded;
    Ok(n)
}

#[tauri::command]
fn export_csv(
    pool: State<'_, Arc<MainLinks>>,
    path: String,
    slot_id: Option<u32>,
) -> Result<usize, String> {
    let st = pool.slot(slot_id);
    let log = st.log.lock().expect("log mutex").clone();
    let csv = log.to_csv();
    let n = log.len();
    if let Some(parent) = std::path::Path::new(&path).parent() {
        if !parent.as_os_str().is_empty() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    std::fs::write(&path, csv).map_err(|e| format!("写入 {path} 失败: {e}"))?;
    Ok(n)
}

#[tauri::command]
fn replay_plan(
    pool: State<'_, Arc<MainLinks>>,
    speed: f64,
    slot_id: Option<u32>,
) -> Vec<u64> {
    pool.slot(slot_id).log.lock().expect("log mutex").replay_gaps(speed)
}

/// 读超时常量暴露给前端展示（也顺手证明四种传输共用同一套 reader 节奏）。
#[tauri::command]
fn poll_timeout_ms() -> u64 {
    transport::POLL_TIMEOUT.as_millis() as u64
}

#[tauri::command]
fn get_rx_framing(pool: State<'_, Arc<MainLinks>>, slot_id: Option<u32>) -> RxFramingView {
    let st = pool.slot(slot_id);
    let config = *st.rx_framing.lock().expect("rx framing mutex");
    RxFramingView {
        mode: config.mode.as_str(),
        gap_ms: config.gap_ms,
    }
}

#[tauri::command]
fn set_rx_framing(
    pool: State<'_, Arc<MainLinks>>,
    mode: String,
    gap_ms: u64,
    slot_id: Option<u32>,
) -> RxFramingView {
    let st = pool.slot(slot_id);
    let config = RxFramingConfig::sanitized(RxFramingMode::parse(&mode), gap_ms);
    *st.rx_framing.lock().expect("rx framing mutex") = config;
    RxFramingView {
        mode: config.mode.as_str(),
        gap_ms: config.gap_ms,
    }
}

#[tauri::command]
fn set_ascii_mode(pool: State<'_, Arc<MainLinks>>, enabled: bool, slot_id: Option<u32>) {
    pool.slot(slot_id).ascii_mode.store(enabled, Ordering::Relaxed);
}

// ── 入口 ──────────────────────────────────────────────────────

// ---------------------------------------------------------------- 固件升级
// 极简界面: 本地/服务器选一个包 -> 看版本号 -> 点升级; 过程全部打到主输出窗口

#[derive(Default)]
struct UpgState {
    running: bool,
    percent: f64,
    text: String,
    round: u64,
    cleanup: Option<Arc<CleanupPlan>>,
    cleaning: bool,
}

struct CleanupPlan {
    slot_id: u32,
    connection_id: String,
    current_file: String,
    candidates: Vec<String>,
}

impl CleanupPlan {
    fn new(slot_id: u32, connection_id: String, check: &upgrade::UpgradeCheck) -> Self {
        Self {
            slot_id,
            connection_id,
            current_file: check.current_file.clone(),
            candidates: check
                .old_firmwares
                .iter()
                .filter(|item| !item.is_dir)
                .map(|item| item.name.clone())
                .collect(),
        }
    }

    fn selected(&self, names: Vec<String>, keep: Option<&str>) -> Result<Vec<String>, String> {
        // The device's result owns both sides of the allow-list. keepFile is
        // only a consistency check and can never override the protected name.
        if self.current_file.is_empty() || keep.is_some_and(|name| name != self.current_file) {
            return Err("当前固件已变更，请重新确认清理清单".into());
        }
        let mut selected: Vec<String> = Vec::new();
        for name in names {
            upgrade::validate_firmware_filename(&name)?;
            if name.eq_ignore_ascii_case(&self.current_file) || !self.candidates.contains(&name) {
                return Err("只能删除本轮清单内的旧固件，请重新确认".into());
            }
            if !selected.iter().any(|item| item.eq_ignore_ascii_case(&name)) {
                selected.push(name);
            }
        }
        Ok(selected)
    }
}

impl UpgState {
    fn begin_upgrade(&mut self) -> Result<(), String> {
        if self.running || self.cleaning {
            return Err("上一次升级或清理还没结束".into());
        }
        self.round = self.round.saturating_add(1);
        self.cleanup = None;
        self.running = true;
        self.percent = 0.0;
        self.text = "准备升级 ...".into();
        Ok(())
    }

    fn cleanup_binding(
        &self,
        slot_id: Option<u32>,
        connection_id: Option<&str>,
        keep: Option<&str>,
        active: u32,
    ) -> Result<Arc<CleanupPlan>, String> {
        if self.running || self.cleaning {
            return Err("当前正在升级或清理，请等待操作完成".into());
        }
        let plan = self
            .cleanup
            .as_ref()
            .ok_or("清理请求已失效，请重新确认设备")?;
        // Old dialogs carry only keepFile. Even identical names and firmware
        // lists cannot disambiguate two upgrades, possibly on different tabs.
        let matches = match (slot_id, connection_id) {
            (Some(id), Some(conn)) => id == plan.slot_id && conn == plan.connection_id,
            (None, None) => {
                self.round == 1
                    && active == plan.slot_id
                    && keep == Some(plan.current_file.as_str())
            }
            _ => false,
        };
        if !matches {
            return Err("无法确认清理请求属于本轮升级，请重新确认设备与固件清单".into());
        }
        Ok(plan.clone())
    }
}

// Recheck after waiting for the slot. Consume the exact plan once and
// exclude a new upgrade until the exclusive connection has been returned.
struct CleanupRun<'a>(&'a Mutex<UpgState>);

impl<'a> CleanupRun<'a> {
    fn claim(state: &'a Mutex<UpgState>, plan: &Arc<CleanupPlan>) -> Result<Self, String> {
        let mut status = state.lock().expect("upg mutex");
        if status.running
            || status.cleaning
            || !status
                .cleanup
                .as_ref()
                .is_some_and(|active| Arc::ptr_eq(active, plan))
        {
            return Err("清理清单已失效，请重新确认设备".into());
        }
        status.cleanup = None;
        status.cleaning = true;
        Ok(Self(state))
    }
}

impl Drop for CleanupRun<'_> {
    fn drop(&mut self) {
        self.0.lock().expect("upg mutex").cleaning = false;
    }
}

static UPG: LazyLock<Mutex<UpgState>> = LazyLock::new(|| Mutex::new(UpgState::default()));

#[derive(Serialize)]
struct UpgSnapshot {
    running: bool,
    percent: f64,
    text: String,
}

#[tauri::command]
fn upgrade_state() -> UpgSnapshot {
    let s = UPG.lock().expect("upg mutex");
    UpgSnapshot {
        running: s.running,
        percent: s.percent,
        text: s.text.clone(),
    }
}

fn upg_set(running: bool, percent: f64, text: impl Into<String>) {
    let mut s = UPG.lock().expect("upg mutex");
    s.running = running;
    s.percent = percent;
    s.text = text.into();
}

/// 一行升级输出: 进主输出窗口(SessionLog 的 SYS 行) + 前端事件
fn upg_log(app: &AppHandle, text: &str) {
    if let Some(pool) = app.try_state::<Arc<MainLinks>>() {
        let st = pool.slot(None);
        let _order = st.log_order.lock().expect("log order mutex");
        st.log
            .lock()
            .expect("log mutex")
            .push(now_ms(), Direction::Sys, text.as_bytes().to_vec());
    }
    let _ = app.emit("upgrade://log", text.to_string());
}

fn upg_progress(app: &AppHandle, pct: f64, text: impl Into<String>) {
    let t: String = text.into();
    upg_set(true, pct, t.clone());
    let _ = app.emit(
        "upgrade://state",
        serde_json::json!({"running": true, "percent": pct, "text": t}),
    );
}

/// 本地 .fw -> 版本等信息(只解析包头, 不重新上传数据)
#[tauri::command]
fn fw_info_local(name: String, data: Vec<u8>) -> Result<upgrade::FwInfo, String> {
    upgrade::parse_fw(&data, &name)
}

/// 服务器网址(manifest.json / firmware-data.json / 单个 .fw) -> 最新包的版本信息
#[tauri::command]
fn fw_info_server(url: String) -> Result<upgrade::FwInfo, String> {
    if url.trim().is_empty() {
        return Err("请填服务器地址".into());
    }
    let u = upgrade::normalize_server_url(&url);
    if u.to_lowercase().ends_with(".fw") {
        let data = upgrade::http_get(&u)?;
        return upgrade::parse_fw(&data, &u);
    }
    let items = upgrade::fetch_server_items(&u)?;
    let it = items.first().ok_or_else(|| "服务器上没有可用固件".to_string())?;
    let mut ver = it.version.clone();
    if !upgrade::ver_is_3seg(&ver) {
        ver.push_str(" (老的四段格式, 设备会拒)");
    }
    Ok(upgrade::FwInfo {
        version: ver,
        payload_size: 0,
        payload_crc32: it.payload_crc32.unwrap_or(0),
        file_size: it.size as u32,
        file_crc32: it.crc32.unwrap_or(0),
        board: it.board.clone(),
        name: it.name.clone(),
    })
}

// ── 设备文件: 列目录 / 把指定文件拉回本机(网口走服务通道, 串口走 cshell) ──

/// 独占当前连接做一件事(先停 reader，做完再把连接还给 reader)
fn with_link<T>(
    app: &AppHandle,
    st: &Arc<AppState>,
    f: impl FnOnce(Conn) -> (Result<T, String>, Conn),
) -> Result<T, String> {
    let _serial = st.op_lock.lock().unwrap_or_else(|e| e.into_inner());
    let session = st.link_session.load(Ordering::SeqCst);
    let conn = {
        // op_lock prevents new writes. Drain any writer which already passed
        // its probe before stopping the reader and handing off the link.
        let _writer = st.write_lock.lock().expect("write mutex");
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if st.link_session.load(Ordering::SeqCst) != session {
            return Err("连接已切换，请重试".into());
        }
        if st.link.lock().expect("link mutex").is_none() {
            return Err("还没有连接，请先连上设备".into());
        }
        st.handoff_reader(|tail| finish_rx(app, st, tail))?;
        st.link
            .lock()
            .expect("link mutex")
            .take()
            .ok_or_else(|| "还没有连接：先在这页(或【传输】页)连上设备".to_string())?
    };
    with_taken_link(app, st, session, conn, f)
}

fn with_taken_link<T>(
    app: &AppHandle,
    st: &Arc<AppState>,
    session: u64,
    conn: Conn,
    f: impl FnOnce(Conn) -> (Result<T, String>, Conn),
) -> Result<T, String> {
    let (res, back) = f(conn);
    if st.link_session.load(Ordering::SeqCst) == session {
        let stop = Arc::new(AtomicBool::new(false));
        if let Err(e) = start_reader(app.clone(), st.clone(), back, session, stop, None) {
            let cleared = {
                let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
                if st.link_session.load(Ordering::SeqCst) == session
                    && st.link.lock().expect("link mutex").is_none()
                    && st.listener.lock().expect("listener mutex").is_none()
                {
                    *st.endpoint.lock().expect("endpoint mutex") = None;
                    *st.opened_at.lock().expect("opened mutex") = None;
                    true
                } else {
                    false
                }
            };
            if cleared {
                emit_link_state(app, st.slot_id, "closed");
            }
            return Err(format!("用完把连接还回去失败: {e}"));
        }
    }
    res
}

fn does_list(
    app: &AppHandle,
    st: &Arc<AppState>,
    ep: &Endpoint,
    path: &str,
) -> Result<Vec<upgrade::SvcEntry>, String> {
    match ep {
        Endpoint::TcpClient { .. } => with_link(app, st, |conn| {
            let mut svc = upgrade::Svc::from_conn(conn);
            let r = svc.list_dir(path);
            (r, svc.into_conn())
        }),
        Endpoint::Serial { .. } => with_link(app, st, |mut conn| {
            let r = upgrade::serial_list(&mut conn, path);
            (r, conn)
        }),
        other => Err(format!(
            "当前是 {}，设备文件只支持【串口】或【TCP Client(6666)】",
            other.label()
        )),
    }
}

fn does_pull(
    app: &AppHandle,
    st: &Arc<AppState>,
    ep: &Endpoint,
    path: &str,
    save_to: &str,
) -> Result<upgrade::PullResult, String> {
    let a1 = app.clone();
    match ep {
        Endpoint::TcpClient { .. } => with_link(app, st, |conn| {
            let mut svc = upgrade::Svc::from_conn(conn);
            let a2 = a1.clone();
            let r = upgrade::svc_pull(&mut svc, path, save_to, move |s| upg_log(&a2, s));
            (r, svc.into_conn())
        }),
        Endpoint::Serial { .. } => with_link(app, st, |mut conn| {
            let a2 = a1.clone();
            let r = upgrade::serial_pull(&mut conn, path, save_to, move |s| upg_log(&a2, s));
            (r, conn)
        }),
        other => Err(format!(
            "当前是 {}，设备文件只支持【串口】或【TCP Client(6666)】",
            other.label()
        )),
    }
}

fn does_upload(
    app: &AppHandle,
    st: &Arc<AppState>,
    ep: &Endpoint,
    path: &str,
    data: &[u8],
) -> Result<u32, String> {
    let a1 = app.clone();
    match ep {
        Endpoint::TcpClient { .. } => with_link(app, st, |conn| {
            let mut svc = upgrade::Svc::from_conn(conn);
            let a2 = a1.clone();
            let r = upgrade::svc_upload(&mut svc, path, data, move |s| upg_log(&a2, s));
            (r, svc.into_conn())
        }),
        Endpoint::Serial { .. } => with_link(app, st, |mut conn| {
            let a2 = a1.clone();
            let r = upgrade::serial_upload(&mut conn, path, data, move |s| upg_log(&a2, s));
            (r, conn)
        }),
        other => Err(format!(
            "当前是 {}，设备文件只支持【串口】或【TCP Client(6666)】",
            other.label()
        )),
    }
}

/// 把本机文件写到设备上
#[tauri::command]
async fn device_upload(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    path: String,
    data: Vec<u8>,
) -> Result<u32, String> {
    if path.trim().is_empty() {
        return Err("没给设备上的目标路径".into());
    }
    if data.is_empty() {
        return Err("本机文件是空的".into());
    }
    let st = pool.slot(None);
    let ep = st
        .endpoint
        .lock()
        .expect("endpoint mutex")
        .clone()
        .ok_or_else(|| "还没有连接：先连上设备".to_string())?;
    tauri::async_runtime::spawn_blocking(move || does_upload(&app, &st, &ep, &path, &data))
        .await
        .map_err(|e| format!("线程失败: {e}"))?
}

/// 默认保存目录：有「下载」文件夹就用它，否则用用户主目录
#[tauri::command]
fn default_save_dir(app: AppHandle) -> String {
    if let Some(dir) = configured_output_dir(&app) {
        return dir.to_string_lossy().to_string();
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    let dl = std::path::Path::new(&home).join("Downloads");
    if dl.is_dir() {
        dl.to_string_lossy().to_string()
    } else {
        home
    }
}

/// 在资源管理器里打开一个目录（传输页顶部那行"日志路径"点一下就用它）
/// 算一个文件的校验值（CRC16/CRC32/MD5/SHA1/SHA256），可选只算某一段。
/// 放后端做：按 1MB 分块流式读，几百 MB 的固件也不会把前端卡住。
#[tauri::command]
async fn file_digest(
    path: String,
    offset: Option<u64>,
    length: Option<u64>,
) -> Result<serde_json::Value, String> {
    let off = offset.unwrap_or(0);
    let len = length.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || checksum::file_digest(&path, off, len))
        .await
        .map_err(|e| format!("校验任务失败: {e}"))?
}

/// 读一个文本文件（批量文本页的「导入…」和拖文件进来都用它）。
/// 走 Rust 而不是前端的 fs 插件：前端那条被文件选择器的授权框着，拖进来的路径读不了。
/// 默认上限 16MB（文本工具够用），超了直接说清楚；不是合法 UTF-8 时按替换字符给，并告诉前端。
#[tauri::command]
fn file_read_text(path: String, max_bytes: Option<u64>) -> Result<serde_json::Value, String> {
    let cap = max_bytes.unwrap_or(16 * 1024 * 1024);
    let meta = std::fs::metadata(&path).map_err(|e| format!("读不到文件: {e}"))?;
    if !meta.is_file() {
        return Err("这不是一个文件".into());
    }
    if meta.len() > cap {
        return Err(format!(
            "文件太大（{:.1} MB），这里最多读 {:.0} MB —— 先切一段再导吧",
            meta.len() as f64 / 1048576.0,
            cap as f64 / 1048576.0
        ));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读不到文件: {e}"))?;
    let (text, utf8) = match String::from_utf8(bytes.clone()) {
        Ok(t) => (t, true),
        Err(_) => (String::from_utf8_lossy(&bytes).to_string(), false),
    };
    let eol = if text.contains("\r\n") { "CRLF" } else if text.contains('\n') { "LF" } else { "—" };
    Ok(serde_json::json!({ "text": text, "bytes": bytes.len(), "utf8": utf8, "eol": eol }))
}
#[tauri::command]
async fn ocr_file(path: String, lang: Option<String>) -> Result<ocr::OcrOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ocr::recognize_path(std::path::Path::new(&path), lang.as_deref(), || false)
    })
    .await
    .map_err(|e| format!("文件 OCR 任务失败：{e}"))?
}

#[tauri::command]
async fn ocr_bytes(
    data_base64: String,
    ext: String,
    lang: Option<String>,
) -> Result<ocr::OcrOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = ocr::decode_base64(&data_base64)?;
        ocr::ocr_image_bytes(&bytes, &ext, lang.as_deref())
    })
    .await
    .map_err(|e| format!("图片 OCR 任务失败：{e}"))?
}

/// 读一个二进制文件并把内容按 base64 返回（逻辑分析仪的原始二进制导入用）。
/// 默认上限 64MB —— base64 之后还要过一遍 JSON，太大就别走了。
#[tauri::command]
fn file_read_bytes(path: String, max_bytes: Option<u64>) -> Result<serde_json::Value, String> {
    let cap = max_bytes.unwrap_or(64 * 1024 * 1024);
    let meta = std::fs::metadata(&path).map_err(|e| format!("读不到文件: {e}"))?;
    if !meta.is_file() { return Err("这不是一个文件".into()); }
    if meta.len() > cap {
        return Err(format!("文件太大（{:.1} MB），最多 {:.0} MB", meta.len() as f64 / 1048576.0, cap as f64 / 1048576.0));
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读不到文件: {e}"))?;
    Ok(serde_json::json!({ "bytes": base64_encode(&bytes), "size": bytes.len() }))
}

/// base64（标准字母表，带 padding）—— 只给上面那个命令用，不引依赖
pub(crate) fn base64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// 判断路径是否为支持的背景图片格式并返回对应 MIME。
fn bg_image_mime(path: &std::path::Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// 扫描用户选择的壁纸目录（含一层子目录，最多 500 张），供背景图轮播使用。
#[tauri::command]
fn bg_list_images(dir: String) -> Result<Vec<String>, String> {
    let root = std::path::PathBuf::from(dir.trim());
    if !root.is_dir() {
        return Err("目录不存在或不是文件夹".into());
    }
    let mut out: Vec<std::path::PathBuf> = Vec::new();
    let collect = |folder: &std::path::Path, recurse: bool, acc: &mut Vec<std::path::PathBuf>| {
        let Ok(rd) = std::fs::read_dir(folder) else { return };
        let mut subdirs = Vec::new();
        for entry in rd.flatten() {
            if acc.len() >= 500 {
                break;
            }
            let p = entry.path();
            if p.is_file() && bg_image_mime(&p).is_some() {
                acc.push(p);
            } else if recurse && p.is_dir() {
                subdirs.push(p);
            }
        }
        if recurse {
            for sub in subdirs {
                if acc.len() >= 500 {
                    break;
                }
                let Ok(rd2) = std::fs::read_dir(&sub) else { continue };
                for entry in rd2.flatten() {
                    if acc.len() >= 500 {
                        break;
                    }
                    let p = entry.path();
                    if p.is_file() && bg_image_mime(&p).is_some() {
                        acc.push(p);
                    }
                }
            }
        }
    };
    collect(&root, true, &mut out);
    out.sort_by(|a, b| a.to_string_lossy().to_lowercase().cmp(&b.to_string_lossy().to_lowercase()));
    Ok(out.into_iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

/// 安全读取单张本地背景图片（上限 25 MB），返回 base64 与 MIME，前端转为 ObjectURL 渲染。
#[tauri::command]
fn bg_load_image(path: String) -> Result<serde_json::Value, String> {
    let p = std::path::PathBuf::from(path.trim());
    let mime = bg_image_mime(&p).ok_or_else(|| "不支持的图片格式（支持 PNG/JPG/WebP/GIF/BMP/AVIF/SVG）".to_string())?;
    let meta = std::fs::metadata(&p).map_err(|e| format!("读不到图片: {e}"))?;
    if !meta.is_file() {
        return Err("所选路径不是文件".into());
    }
    const MAX_BG_BYTES: u64 = 25 * 1024 * 1024;
    if meta.len() > MAX_BG_BYTES {
        return Err(format!("图片太大（{:.1} MB），请控制在 25 MB 以内", meta.len() as f64 / 1048576.0));
    }
    let bytes = std::fs::read(&p).map_err(|e| format!("读不到图片: {e}"))?;
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    Ok(serde_json::json!({
        "b64": base64_encode(&bytes),
        "mime": mime,
        "name": name,
        "path": p.to_string_lossy(),
        "size": bytes.len(),
    }))
}

#[cfg(test)]
mod bg_image_tests {
    use super::*;

    #[test]
    fn bg_list_and_load_filters_images_only() {
        let dir = std::env::temp_dir().join(format!("kdock_bg_test_{}", std::process::id()));
        let sub = dir.join("sub");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&sub).unwrap();
        let p_png = dir.join("b.PNG");
        let p_jpg = sub.join("a.jpg");
        let p_txt = dir.join("notes.txt");
        std::fs::write(&p_png, [0x89u8, b'P', b'N', b'G']).unwrap();
        std::fs::write(&p_jpg, [0xFFu8, 0xD8, 0xFF]).unwrap();
        std::fs::write(&p_txt, b"ignore me").unwrap();

        let listed = bg_list_images(dir.to_string_lossy().into_owned()).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|p| p.ends_with("b.PNG")));
        assert!(listed.iter().any(|p| p.ends_with("a.jpg")));

        let loaded = bg_load_image(p_png.to_string_lossy().into_owned()).unwrap();
        assert_eq!(loaded["mime"], "image/png");
        assert_eq!(loaded["name"], "b.PNG");
        assert_eq!(loaded["size"], 4);
        assert!(!loaded["b64"].as_str().unwrap_or("").is_empty());
        assert!(bg_load_image(p_txt.to_string_lossy().into_owned()).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 按路径写文本文件（la_save 用：agent 没法走文件选择框）。上限 128MB。
#[tauri::command]
fn file_write_text(path: String, content: String) -> Result<serde_json::Value, String> {
    if content.len() > 128 * 1024 * 1024 { return Err("内容太大（>128MB）".into()); }
    if let Some(dir) = std::path::Path::new(&path).parent() {
        if !dir.as_os_str().is_empty() { std::fs::create_dir_all(dir).map_err(|e| format!("建目录失败: {e}"))?; }
    }
    std::fs::write(&path, content.as_bytes()).map_err(|e| format!("写不进去: {e}"))?;
    Ok(serde_json::json!({ "bytes": content.len() }))
}

#[tauri::command]
fn ensure_dir(path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("目录路径不能为空".into());
    }
    let p = std::path::PathBuf::from(trimmed);
    std::fs::create_dir_all(&p).map_err(|e| format!("创建目录失败 {trimmed}: {e}"))?;
    Ok(p.to_string_lossy().to_string())
}

const CONNECTION_NAMES_FILENAME: &str = "connection-names.json";

/// 读取消息保存目录中的独立连接命名文件（与会话日志分开存放，避免清理/覆盖日志时丢失命名）。
#[tauri::command]
fn read_connection_names(dir: String) -> serde_json::Value {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }
    let path = std::path::PathBuf::from(trimmed).join(CONNECTION_NAMES_FILENAME);
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| serde_json::json!({}))
}

/// 原子写入消息保存目录中的独立连接命名文件。
#[tauri::command]
fn write_connection_names(dir: String, data: serde_json::Value) -> Result<String, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err("目录路径不能为空".into());
    }
    let root = std::path::PathBuf::from(trimmed);
    std::fs::create_dir_all(&root).map_err(|e| format!("创建目录失败 {trimmed}: {e}"))?;
    let path = root.join(CONNECTION_NAMES_FILENAME);
    atomic_file::save_object(&path, &data)?;
    Ok(path.to_string_lossy().to_string())
}

fn resolve_existing_folder(path: &std::path::Path) -> Option<std::path::PathBuf> {
    if path.is_dir() {
        return Some(path.to_path_buf());
    }
    if path.is_file() {
        return path.parent().map(|p| p.to_path_buf());
    }
    let mut cur = path.parent();
    while let Some(p) = cur {
        if p.is_dir() {
            return Some(p.to_path_buf());
        }
        cur = p.parent();
    }
    None
}

#[tauri::command]
fn resolve_existing_dir(path: String) -> Option<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return None;
    }
    resolve_existing_folder(std::path::Path::new(trimmed))
        .map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(&path);
    let target = resolve_existing_folder(&p)
        .ok_or_else(|| format!("目录不存在: {path}"))?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("打开失败: {e}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        Err("只在 Windows 上实现了打开目录".into())
    }
}

/// 列设备上的目录
#[tauri::command]
async fn device_list(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    path: String,
) -> Result<Vec<upgrade::SvcEntry>, String> {
    let st = pool.slot(None);
    let ep = st
        .endpoint
        .lock()
        .expect("endpoint mutex")
        .clone()
        .ok_or_else(|| "还没有连接：先连上设备".to_string())?;
    let p = if path.trim().is_empty() { "/".to_string() } else { path.trim().to_string() };
    tauri::async_runtime::spawn_blocking(move || does_list(&app, &st, &ep, &p))
        .await
        .map_err(|e| format!("线程失败: {e}"))?
}

/// 把设备上的指定文件拉回本机
#[tauri::command]
async fn device_pull(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    path: String,
    save_to: String,
) -> Result<upgrade::PullResult, String> {
    if save_to.trim().is_empty() {
        return Err("没给保存路径".into());
    }
    let st = pool.slot(None);
    let ep = st
        .endpoint
        .lock()
        .expect("endpoint mutex")
        .clone()
        .ok_or_else(|| "还没有连接：先连上设备".to_string())?;
    tauri::async_runtime::spawn_blocking(move || does_pull(&app, &st, &ep, &path, &save_to))
        .await
        .map_err(|e| format!("线程失败: {e}"))?
}

/// 读服务器上的**全部**可用包(给版本下拉框用)：
/// 既能吃 manifest.json / firmware-data.json，也能直接吃一个 .fw 地址。
#[tauri::command]
fn server_fw_list(url: String) -> Result<Vec<upgrade::ServerItem>, String> {
    if url.trim().is_empty() {
        return Err("请填服务器地址".into());
    }
    let u = upgrade::normalize_server_url(&url);
    if u.to_ascii_lowercase().ends_with(".fw") {
        let data = upgrade::http_get(&u)?;
        let name = upgrade::url_basename(&u);
        let info = upgrade::parse_fw(&data, &name)?;
        return Ok(vec![upgrade::ServerItem {
            version: info.version,
            name,
            url: u,
            size: data.len() as u64,
            crc32: Some(info.file_crc32),
            payload_crc32: Some(info.payload_crc32),
            board: info.board,
        }]);
    }
    upgrade::fetch_server_items(&u)
}

impl MainLinks {
    fn contains_slot(&self, state: &Arc<AppState>) -> bool {
        self.slots
            .lock()
            .expect("main slots mutex")
            .get(&state.slot_id)
            .is_some_and(|slot| Arc::ptr_eq(slot, state))
    }

    fn upgrade_target(
        &self,
        slot_id: Option<u32>,
        connection_id: Option<&str>,
    ) -> Result<(WriteTarget, Endpoint), String> {
        // Never auto-create an explicit target or redirect it to the active tab.
        let id = slot_id.unwrap_or_else(|| self.active_id());
        let st = self
            .slots
            .lock()
            .expect("main slots mutex")
            .get(&id)
            .cloned()
            .ok_or("升级目标槽位不存在，请重新确认设备")?;
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        let target = WriteTarget::capture(st.clone());
        if !target.current()
            || st.reconnecting.load(Ordering::SeqCst)
            || connection_id.is_some_and(|value| value != st.connection_id())
        {
            return Err("升级目标连接已变化，请重新确认设备".into());
        }
        let endpoint = st.endpoint.lock().expect("endpoint mutex").clone();
        let link = st.link.lock().expect("link mutex");
        match (endpoint, link.as_ref()) {
            (Some(ep @ Endpoint::Serial { .. }), Some(Conn::Serial(_)))
            | (Some(ep @ Endpoint::TcpClient { .. }), Some(Conn::Tcp(_)))
            | (Some(ep @ Endpoint::Udp { .. }), Some(Conn::Udp(_))) => Ok((target, ep)),
            _ => Err("请先连接升级目标，支持串口、TCP Client 或 UDP".into()),
        }
    }

    // The caller holds op_lock. Reject a new reader even when the logical
    // session survived an automatic reconnect during firmware preparation.
    fn take_upgrade_link(&self, target: &WriteTarget, finish: impl FnOnce(Option<RxRecord>)) -> Result<Conn, String> {
        let st = &target.state;
        let _writer = st.write_lock.lock().expect("write mutex");
        let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
        if !self.contains_slot(st)
            || !target.current()
            || st.reconnecting.load(Ordering::SeqCst)
            || st.link.lock().expect("link mutex").is_none()
        {
            return Err("升级目标已断开或切换，升级已取消".into());
        }
        st.handoff_reader(finish)?;
        st.link
            .lock()
            .expect("link mutex")
            .take()
            .ok_or_else(|| "升级目标已断开，升级已取消".into())
    }
}

fn upgrade_log_for(app: &AppHandle, st: &AppState, text: &str) {
    {
        let _order = st.log_order.lock().expect("log order mutex");
        st.log
            .lock()
            .expect("log mutex")
            .push(now_ms(), Direction::Sys, text.as_bytes().to_vec());
    }
    let _ = app.emit("upgrade://log", text.to_string());
}

/// 点【升级】: 按当前连接方式自动选串口 / 网口
#[tauri::command]
fn start_upgrade(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    source: String,
    url: String,
    name: String,
    data: Vec<u8>,
    slot_id: Option<u32>,
    connection_id: Option<String>,
) -> Result<(), String> {
    let pool = pool.inner().clone();
    let (target, endpoint) = pool.upgrade_target(slot_id, connection_id.as_deref())?;
    let st = target.state.clone();
    let session = target.session;
    UPG.lock().expect("upg mutex").begin_upgrade()?;
    let _ = app.emit(
        "upgrade://state",
        serde_json::json!({"running": true, "percent": 0.0, "text": "准备升级 ..."}),
    );

    std::thread::spawn(move || {
        let _serial = st.op_lock.lock().unwrap_or_else(|e| e.into_inner());
        let a1 = app.clone();
        let log_slot = st.clone();
        let mut log = move |s: &str| upgrade_log_for(&a1, &log_slot, s);
        let a2 = app.clone();
        let mut prog = move |p: f64| {
            let t = if p >= 100.0 {
                "升级成功".to_string()
            } else if p >= 90.0 {
                "设备重启中，等待新固件 ...".to_string()
            } else if p >= 85.0 {
                "上传完成，设备侧校验中 ...".to_string()
            } else {
                format!("上传中 {:.0}%", p / 80.0 * 100.0)
            };
            upg_progress(&a2, p, t);
        };
        let mut ctx = upgrade::Ctx {
            log: &mut log,
            progress: &mut prog,
        };

        let mut link_taken = false;
        let result: Result<upgrade::UpgradeCheck, String> = (|| {
            // 1) 取固件(本地 or 服务器)
            let (fw_name, bytes) = if source == "server" {
                let url = upgrade::normalize_server_url(&url);
                // 前端把"版本下拉框选中的那一个"排在第一位；地址直接是 .fw 就单开一条
                let items = if url.to_ascii_lowercase().ends_with(".fw") {
                    let name = upgrade::url_basename(&url);
                    upgrade_log_for(&app, &st, &format!("[升级] 直接下载: {}\n", url));
                    vec![upgrade::ServerItem {
                        version: String::new(),
                        name,
                        url: url.clone(),
                        size: 0,
                        crc32: None,
                        payload_crc32: None,
                        board: String::new(),
                    }]
                } else {
                    upgrade_log_for(&app, &st, &format!("[升级] 服务器清单: {}\n", url));
                    upgrade::fetch_server_items(&url)?
                };
                let it = items.into_iter().next().ok_or("服务器没有提供固件")?;
                let ver = if it.version.is_empty() {
                    "(包内版本)".to_string()
                } else {
                    format!("v{}", it.version)
                };
                upgrade_log_for(&app, &st, &format!("[升级] 选中 {} {}\n", it.name, ver));
                let d = upgrade::download_fw(&mut ctx, &it)?;
                (it.name.clone(), d)
            } else {
                if data.is_empty() {
                    return Err("还没有选择固件文件".into());
                }
                let nm = if name.is_empty() {
                    "fw.fw".to_string()
                } else {
                    name.clone()
                };
                (nm, data)
            };
            let info = upgrade::parse_fw(&bytes, &fw_name)?;
            upgrade_log_for(
                &app,
                &st,
                &format!(
                    "[升级] 包: {}  v{}  payload {} B  crc32={:08X}\n",
                    info.name, info.version, info.payload_size, info.payload_crc32
                ),
            );

            // 2) 按当前连接方式升级。两种方式都要独占"当前连接":
            //    串口 -> 停 reader 拿串口; 网口 -> 停 reader 复用那条 TCP
            //    (F4 只有一条服务 socket, 再开第二条会被静默丢掉)
            let mut take_link = || {
                let conn = pool.take_upgrade_link(&target, |tail| finish_rx(&app, &st, tail))?;
                link_taken = true;
                Ok::<Conn, String>(conn)
            };

            match endpoint {
                Endpoint::TcpClient { host, port, .. } => {
                    if host.trim().is_empty() || port == 0 {
                        return Err("请填写 TCP 升级目标 IP 和端口".into());
                    }
                    let svc = upgrade::Svc::from_conn(take_link()?);
                    upgrade::net_upgrade_conn_checked(&mut ctx, svc, &host, port, &fw_name, &bytes)
                }
                Endpoint::Udp {
                    remote_host,
                    remote_port,
                    ..
                } => {
                    if remote_host.trim().is_empty() || remote_port == 0 {
                        return Err("UDP 升级要填目标 IP 和端口".into());
                    }
                    let svc = upgrade::Svc::from_conn(take_link()?);
                    upgrade::net_upgrade_conn_checked(
                        &mut ctx,
                        svc,
                        &remote_host,
                        remote_port,
                        &fw_name,
                        &bytes,
                    )
                }
                Endpoint::Serial { .. } => {
                    let mut conn = take_link()?;
                    upgrade::serial_upgrade_checked(&mut ctx, &mut conn, &fw_name, &bytes)
                }
                other => Err(format!(
                    "当前是 {} 连接, 升级请用【串口】或【TCP Client】(默认 6666 端口)",
                    other.label()
                )),
            }
        })();

        // 仅在真正接管过当前连接（link_taken=true）后才需要把连接重连还给界面；
        // 提前失败（如包格式错误、下载失败、不支持的端点）绝不能重复打开原连接或抢占串口。
        if link_taken {
            let ep = {
                let g = st.endpoint.lock().expect("endpoint mutex");
                g.clone()
            };
            // User disconnected or switched during upgrade: do not revive the
            // old endpoint, but still finish the upgrade status normally.
            if pool.contains_slot(&st) && st.link_session.load(Ordering::SeqCst) == session {
                if let Some(ep) = ep {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    let restored = match transport::open_endpoint(&ep) {
                        Ok(conn) => {
                            let stop = Arc::new(AtomicBool::new(false));
                            match start_reader(app.clone(), st.clone(), conn, session, stop, None) {
                                Ok(()) => true,
                                Err(e) => {
                                    upgrade_log_for(
                                        &app,
                                        &st,
                                        &format!(
                                            "[升级] 提示: 升级后自动重连失败({}), 请手动连接\n",
                                            e
                                        ),
                                    );
                                    false
                                }
                            }
                        }
                        Err(e) => {
                            upgrade_log_for(
                                &app,
                                &st,
                                &format!(
                                    "[升级] 提示: 升级后自动重连失败({}), 请手动点【连接】\n",
                                    e
                                ),
                            );
                            false
                        }
                    };
                    if !restored {
                        let cleared = {
                            let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
                            if st.link_session.load(Ordering::SeqCst) == session
                                && st.link.lock().expect("link mutex").is_none()
                                && st.listener.lock().expect("listener mutex").is_none()
                            {
                                *st.endpoint.lock().expect("endpoint mutex") = None;
                                *st.opened_at.lock().expect("opened mutex") = None;
                                true
                            } else {
                                false
                            }
                        };
                        if cleared {
                            emit_link_state(&app, st.slot_id, "closed");
                        }
                    }
                }
            }
        }

        match result {
            Ok(check) => {
                // Only the reader installed by our own restore is eligible for
                // cleanup. Taking the link and restoring it each advance the id.
                let cleanup = if check.old_firmwares.is_empty() {
                    None
                } else {
                    let _lifecycle = st.lifecycle.lock().expect("lifecycle mutex");
                    (pool.contains_slot(&st)
                        && st.link_session.load(Ordering::SeqCst) == session
                        && st.reader_seq.load(Ordering::SeqCst) == target.reader_id + 2
                        && st.link.lock().expect("link mutex").is_some()
                        && !st.closing.load(Ordering::Acquire))
                    .then(|| Arc::new(CleanupPlan::new(st.slot_id, st.connection_id(), &check)))
                };
                {
                    let mut status = UPG.lock().expect("upg mutex");
                    status.running = false;
                    status.percent = 100.0;
                    status.text = "升级成功".into();
                    status.cleanup = cleanup.clone();
                }
                upgrade_log_for(&app, &st, "\n[升级] 升级成功\n");
                let _ = app.emit(
                    "upgrade://state",
                    serde_json::json!({"running": false, "percent": 100.0, "text": "升级成功"}),
                );
                if let Some(plan) = cleanup {
                    let _ = app.emit(
                        "upgrade://cleanup",
                        serde_json::json!({
                            "slotId": plan.slot_id,
                            "connectionId": plan.connection_id,
                            "current_file": check.current_file,
                            "current_version": check.current_version,
                            "entries": check.old_firmwares,
                        }),
                    );
                }
            }
            Err(e) => {
                upg_set(false, 0.0, format!("升级失败: {}", e));
                upgrade_log_for(&app, &st, &format!("\n[升级] 失败: {}\n", e));
                let _ = app.emit(
                    "upgrade://state",
                    serde_json::json!({"running": false, "percent": 0.0,"text": format!("升级失败: {}", e)}),
                );
            }
        }
    });
    Ok(())
}

/// 升级成功后经用户明确确认，删除设备 `/firmware/` 下选中的旧版本 `.fw` 文件。
#[tauri::command]
async fn upgrade_delete_firmwares(
    app: AppHandle,
    pool: State<'_, Arc<MainLinks>>,
    names: Vec<String>,
    keep_file: Option<String>,
    slot_id: Option<u32>,
    connection_id: Option<String>,
) -> Result<serde_json::Value, String> {
    if names.is_empty() {
        return Ok(serde_json::json!({ "deleted": [], "failed": [] }));
    }
    let pool = pool.inner().clone();
    let plan = UPG.lock().expect("upg mutex").cleanup_binding(
        slot_id,
        connection_id.as_deref(),
        keep_file.as_deref(),
        pool.active_id(),
    )?;
    let clean_names = plan.selected(names, keep_file.as_deref())?;
    let (target, ep) = pool.upgrade_target(Some(plan.slot_id), Some(&plan.connection_id))?;
    tauri::async_runtime::spawn_blocking(move || {
        let st = target.state.clone();
        let _serial = st.op_lock.lock().unwrap_or_else(|e| e.into_inner());
        let _run = CleanupRun::claim(&UPG, &plan)?;
        let conn = pool.take_upgrade_link(&target, |tail| finish_rx(&app, &st, tail))?;
        let mut deleted: Vec<String> = Vec::new();
        let mut failed: Vec<serde_json::Value> = Vec::new();
        match ep {
            Endpoint::TcpClient { .. } | Endpoint::Udp { .. } => {
                with_taken_link(&app, &st, target.session, conn, |conn| {
                    let mut svc = upgrade::Svc::from_conn(conn);
                    for name in &clean_names {
                        let remote = format!("/firmware/{}", name);
                        match svc.delete_file(&remote) {
                            Ok(()) => {
                                upgrade_log_for(
                                    &app,
                                    &st,
                                    &format!("[升级] 已删除旧固件: {}\n", remote),
                                );
                                deleted.push(name.clone());
                            }
                            Err(err) => {
                                upgrade_log_for(
                                    &app,
                                    &st,
                                    &format!("[升级] 删除旧固件失败 {}: {}\n", remote, err),
                                );
                                failed.push(serde_json::json!({ "name": name, "error": err }));
                            }
                        }
                    }
                    (Ok(()), svc.into_conn())
                })?;
            }
            Endpoint::Serial { .. } => {
                with_taken_link(&app, &st, target.session, conn, |mut conn| {
                    for name in &clean_names {
                        let remote = format!("/firmware/{}", name);
                        match upgrade::serial_delete(&mut conn, &remote) {
                            Ok(()) => {
                                upgrade_log_for(
                                    &app,
                                    &st,
                                    &format!("[升级] 已删除旧固件: {}\n", remote),
                                );
                                deleted.push(name.clone());
                            }
                            Err(err) => {
                                upgrade_log_for(
                                    &app,
                                    &st,
                                    &format!("[升级] 删除旧固件失败 {}: {}\n", remote, err),
                                );
                                failed.push(serde_json::json!({ "name": name, "error": err }));
                            }
                        }
                    }
                    (Ok(()), conn)
                })?;
            }
            other => {
                return Err(format!(
                    "当前是 {}，清理设备固件只支持【串口】或【网口(TCP/UDP)】",
                    other.label()
                ));
            }
        }
        Ok(serde_json::json!({ "deleted": deleted, "failed": failed }))
    })
    .await
    .map_err(|e| format!("清理线程失败: {e}"))?
}

/// 内嵌一份图标做兜底：`app.default_window_icon()` 在开发运行时常常是 None
/// （图标是打包阶段才进资源的），结果就是**任务栏按钮和托盘都没有图标**。
fn fallback_icon() -> Option<tauri::image::Image<'static>> {
    tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")).ok()
}

/// 设置**大图标**（任务栏按钮 / Alt-Tab 用的那个）。
/// 为什么得自己来：tao 的 `set_window_icon` 内部只 `WM_SETICON(ICON_SMALL)`
/// （见 tao 源码 window.rs `IconType::Small`），大图标从来没设过 ——
/// 任务栏就只能退回 exe 图标，丢了就是空白/默认图标。
#[cfg(windows)]
fn set_big_icon(window: &tauri::WebviewWindow, img: &tauri::image::Image<'_>) {
    #[link(name = "user32")]
    extern "system" {
        fn CreateIconIndirect(info: *mut IconInfo) -> isize;
        fn SendMessageW(h: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn CreateBitmap(w: i32, h: i32, planes: u32, bpp: u32, bits: *const u8) -> isize;
    }
    #[repr(C)]
    struct IconInfo {
        f_icon: i32,
        x_hotspot: u32,
        y_hotspot: u32,
        hbm_mask: isize,
        hbm_color: isize,
    }
    const WM_SETICON: u32 = 0x0080;
    const ICON_BIG: usize = 1;
    let (w, h) = (img.width() as i32, img.height() as i32);
    if w <= 0 || h <= 0 {
        return;
    }
    // CreateBitmap 要的是 BGRA
    let mut bgra = Vec::with_capacity(img.rgba().len());
    for px in img.rgba().chunks_exact(4) {
        bgra.extend_from_slice(&[px[2], px[1], px[0], px[3]]);
    }
    unsafe {
        let color = CreateBitmap(w, h, 1, 32, bgra.as_ptr());
        let mask = CreateBitmap(w, h, 1, 1, std::ptr::null());
        if color == 0 || mask == 0 {
            return;
        }
        let mut info = IconInfo {
            f_icon: 1,
            x_hotspot: 0,
            y_hotspot: 0,
            hbm_mask: mask,
            hbm_color: color,
        };
        let hicon = CreateIconIndirect(&mut info);
        // CreateIconIndirect copies both bitmaps; free the source HBITMAPs to avoid GDI leaks.
        extern "system" {
            fn DeleteObject(ho: isize) -> i32;
        }
        DeleteObject(color);
        DeleteObject(mask);
        if hicon != 0 {
            if let Ok(hwnd) = window.hwnd() {
                SendMessageW(hwnd.0 as isize, WM_SETICON, ICON_BIG, hicon);
            }
        }
        // 位图交给系统句柄持有；HICON 故意不销毁 —— 它跟着窗口一辈子（进程退出时回收）
    }
}

/// 把窗口拉回显示器工作区。
/// 从 window-state 恢复出来的位置可能已经不在可见区域（换显示器/改缩放，或者存的是
/// 最大化时那个 -8 的坐标）—— 那就"看不见"了。这里把它夹回工作区内。
#[cfg(windows)]
fn clamp_to_work_area(w: &impl NativeWindowHandle) {
    #[repr(C)]
    struct RECT {
        l: i32,
        t: i32,
        r: i32,
        b: i32,
    }
    #[repr(C)]
    struct MONITORINFO {
        cb: u32,
        rc: RECT,
        work: RECT,
        flags: u32,
    }
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    #[link(name = "user32")]
    extern "system" {
        fn GetWindowRect(h: isize, r: *mut RECT) -> i32;
        fn SetWindowPos(h: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn MonitorFromWindow(h: isize, flags: u32) -> isize;
        fn GetMonitorInfoW(mon: isize, info: *mut MONITORINFO) -> i32;
    }
    let Some(hwnd) = w.native_hwnd() else { return };
    unsafe {
        let mut r = RECT { l: 0, t: 0, r: 0, b: 0 };
        if GetWindowRect(hwnd, &mut r) == 0 {
            return;
        }
        let mon = MonitorFromWindow(hwnd, 2);
        let mut mi = MONITORINFO {
            cb: std::mem::size_of::<MONITORINFO>() as u32,
            rc: RECT { l: 0, t: 0, r: 0, b: 0 },
            work: RECT { l: 0, t: 0, r: 0, b: 0 },
            flags: 0,
        };
        if mon == 0 || GetMonitorInfoW(mon, &mut mi) == 0 {
            return;
        }
        let work = mi.work;
        let (mut x, mut y) = (r.l, r.t);
        let (mut cx, mut cy) = (r.r - r.l, r.b - r.t);
        let mut moved = false;
        if cx > work.r - work.l {
            cx = work.r - work.l;
            moved = true;
        }
        if cy > work.b - work.t {
            cy = work.b - work.t;
            moved = true;
        }
        if x < work.l {
            x = work.l;
            moved = true;
        }
        if y < work.t {
            y = work.t;
            moved = true;
        }
        if x + cx > work.r {
            x = work.r - cx;
            moved = true;
        }
        if y + cy > work.b {
            y = work.b - cy;
            moved = true;
        }
        if moved {
            SetWindowPos(hwnd, 0, x, y, cx, cy, SWP_NOZORDER | SWP_NOACTIVATE);
        }
    }
}

// ── 启动画面 ──────────────────────────────────────────────────────
// 启动画面是 tauri.conf.json 的 `app.windows[0]`（label = "splash"）：Tauri 在 setup 之前就把它
// 建好了，比"前端跑起来"更早 —— "主窗口藏着、前端还没画出来"那段空白靠它顶着。主窗口在同配置里
// 也是 visible:false；前端把第一屏画完会调 `ui_ready`：关掉 splash、把主窗口放出来（另有 6 秒兜底）。
//
// 为什么不照以前那样由前端 invoke("splash_show") 来建：那条路上它必须等 index.html + main.js
// 下载解析执行完（实测温启动 ~900ms 才轮到它出现），而它又在第一屏画完时立刻被关掉，于是只活
// 0.35~0.55 秒 —— 看起来就像"没有启动画面"（实测时间线：0→940ms 屏幕上什么都没有）。
/// 启动阶段是否已经收尾（`ui_ready` 跑过）。启动画面只属于"启动那一下"：收尾之后再放出来，
/// 就是一个没边框、不在任务栏、还置顶的小窗，用户关不掉（它没有标题栏）。
static UI_READY_DONE: AtomicBool = AtomicBool::new(false);

// 启动画面的底色。WebView2 画出第一帧之前窗口里是**默认白底**（实测 t+0 整窗 #FFFFFF，
// t+120ms 才画上深色卡片），暗色界面上等于闪一下白，所以窗口一建好就把底色按用户主题定下来。
fn splash_bg_hsl(app: &AppHandle) -> (f64, f64, f64) {
    // A damaged settings file must not prevent startup. IPC reads and
    // writes still return its error instead of persisting this fallback.
    let prefs = ui_prefs_get(app.clone()).unwrap_or(serde_json::Value::Null);
    splash_prefs_hsl(&prefs)
}

fn splash_prefs_hsl(prefs: &serde_json::Value) -> (f64, f64, f64) {
    // The frontend resolves the actual background, including system mode.
    if let Some([h, s, l]) = prefs.get("splashBgHsl").and_then(|v| v.as_array()).map(Vec::as_slice) {
        if let (Some(h), Some(s), Some(l)) = (h.as_f64(), s.as_f64(), l.as_f64()) {
            if (0.0..=360.0).contains(&h) && (0.0..=100.0).contains(&s) && (0.0..=100.0).contains(&l) {
                return (h, s, l);
            }
        }
    }
    // Older installations may not have migrated their theme yet.
    let theme = prefs.get("theme").and_then(|v| v.as_str()).unwrap_or("dark");
    if theme == "light" {
        // 亮色主题：splash.html 的 --bg 不跟着配色走（保持 220 43% 97%）
        return (220.0, 43.0, 97.0);
    }
    // Legacy scheme hues are used only until the first resolved color is saved.
    let scheme = prefs.get("scheme").and_then(|v| v.as_str()).unwrap_or("ocean");
    let hue = match scheme {
        "slate" => 220.0,
        "ocean" => 205.0,
        "mint" => 167.0,
        "forest" => 128.0,
        "twilight" => 255.0,
        "amber" => 35.0,
        "sakura" => 338.0,
        _ => 205.0,
    };
    // dark / auto 都按暗色走：auto 要知道系统深浅色，为 WebView 首帧那几十毫秒去读注册表不值
    (hue, 24.0, 10.0)
}

/// HSL(h 0-360, s/l 0-100) → RGBA，和 CSS 的 hsl() 同一套算法。
fn hsl_to_rgb(h: f64, s: f64, l: f64) -> tauri::window::Color {
    let s = (s / 100.0).clamp(0.0, 1.0);
    let l = (l / 100.0).clamp(0.0, 1.0);
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = h.rem_euclid(360.0) / 60.0;
    let x = c * (1.0 - (hp % 2.0 - 1.0).abs());
    let (r, g, b) = match hp.floor() as i64 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = l - c / 2.0;
    let to8 = |v: f64| ((v + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    tauri::window::Color(to8(r), to8(g), to8(b), 255)
}

#[cfg(test)]
mod tests {
    use super::{
        encode_payload, format_session_readable_log, hsl_to_rgb, resolve_existing_folder,
        strip_ansi_for_text, write_session_pair, Direction, LogLine, MainLinks, RxFramer,
        RxFramingConfig, RxFramingMode,
    };
    use std::time::Duration;

    #[test]
    fn strip_ansi_and_readable_log_keep_ssh_and_conpty_output_searchable() {
        let conpty = "\x1b[?25lMicrosoft Windows\x1b[4;1H10001@HOST-PC C:\\Users\\10001>\x1b]0;conhost.exe\x07\x1b[?25hhostname\r\nHOST-PC\r\n";
        let clean = strip_ansi_for_text(conpty);
        assert!(clean.contains("Microsoft Windows\n10001@HOST-PC C:\\Users\\10001>hostname\nHOST-PC"));

        let lines = vec![
            LogLine::new(1_700_000_000_000, Direction::Rx, b"\x1b[?2004h\x1b]0;dev@board: ~\x07dev@board:~$ uname\r\n".to_vec()),
            LogLine::new(1_700_000_000_050, Direction::Rx, b"Linux aarch64\r\n".to_vec()),
            LogLine::new(1_700_000_000_100, Direction::Rx, vec![0x00, 0xFE, 0xFF]),
        ];
        let readable = format_session_readable_log(&lines, Some("SSH dev@10.0.0.2:22"));
        assert!(readable.contains("# KDock Session Log | SSH dev@10.0.0.2:22"));
        assert!(readable.contains("dev@board:~$ uname"));
        assert!(readable.contains("Linux aarch64"));
        assert!(readable.contains("[HEX] 00 FE FF"));
        assert!(!readable.contains('\x1b'));

        // Writing a .jsonl session automatically writes a companion readable .log file in the same folder.
        let dir = std::env::temp_dir().join(format!("kdock_pair_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let jsonl_path = dir.join("KDock-Sessions").join("board").join("2026-12-10_05-00-00_board.jsonl");
        let mut slog = kdock_core::session::SessionLog::new();
        for l in &lines {
            slog.push(l.ts_ms, l.dir, l.data.clone());
        }
        write_session_pair(&lines, &slog.to_jsonl(), &jsonl_path, Some("SSH dev@10.0.0.2:22")).unwrap();
        let companion_log = jsonl_path.with_extension("log");
        assert!(jsonl_path.is_file());
        assert!(companion_log.is_file());
        let log_body = std::fs::read_to_string(&companion_log).unwrap();
        assert!(log_body.contains("Linux aarch64"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_existing_folder_falls_back_to_nearest_parent() {
        let base = std::env::temp_dir().join(format!(
            "kdock_resolve_folder_test_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let sessions = base.join("KDock-Sessions");
        std::fs::create_dir_all(&sessions).unwrap();

        assert_eq!(resolve_existing_folder(&sessions), Some(sessions.clone()));
        let missing_target = sessions.join("COM7");
        assert_eq!(resolve_existing_folder(&missing_target), Some(sessions.clone()));
        let missing_deep = missing_target.join("nested").join("session.jsonl");
        assert_eq!(resolve_existing_folder(&missing_deep), Some(sessions.clone()));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn main_links_pool_isolates_slots_and_never_renumbers_remaining_tabs() {
        let pool = MainLinks::new();
        assert_eq!(pool.active_id(), 1);
        let s1 = pool.slot(Some(1));
        let s2 = pool.slot(Some(2));
        let s3 = pool.slot(Some(3));
        assert_eq!(s1.slot_id, 1);
        assert_eq!(s2.slot_id, 2);
        assert_eq!(s3.slot_id, 3);

        s1.log.lock().unwrap().push(100, Direction::Rx, b"COM3_DATA".to_vec());
        s2.log.lock().unwrap().push(101, Direction::Rx, b"COM5_DATA".to_vec());
        s3.log.lock().unwrap().push(102, Direction::Tx, b"TCP_CMD".to_vec());
        *s2.rx_framing.lock().unwrap() = RxFramingConfig::sanitized(RxFramingMode::Idle, 50);

        // Removing slot #2 must NOT renumber slot #3.
        pool.activate(2);
        assert_eq!(pool.active_id(), 2);
        assert!(pool.remove(2).is_some());
        assert_eq!(pool.active_id(), 1, "active falls back to first remaining slot");

        let ids: Vec<u32> = pool.list_summaries().into_iter().map(|s| s.id).collect();
        assert_eq!(ids, vec![1, 3]);
        assert_eq!(pool.slot(Some(1)).log.lock().unwrap().len(), 1);
        assert_eq!(pool.slot(Some(3)).log.lock().unwrap().len(), 1);
        assert_eq!(pool.slot(Some(1)).rx_framing.lock().unwrap().mode, RxFramingMode::Auto);

        // Removing all slots cleanly recreates slot #1 fallback.
        pool.remove(1);
        pool.remove(3);
        assert_eq!(pool.active_id(), 1);
        assert_eq!(pool.list_summaries().len(), 1);
    }

    #[test]
    fn encode_payload_hex_never_appends_line_ending() {
        let modbus = encode_payload("01 03 00 00 00 0A C5 CD", "hex", "crlf", false).unwrap();
        assert_eq!(modbus, vec![0x01, 0x03, 0x00, 0x00, 0x00, 0x0A, 0xC5, 0xCD]);
        let at = encode_payload("41 54 0D 0A", "hex", "lf", false).unwrap();
        assert_eq!(at, vec![0x41, 0x54, 0x0D, 0x0A]);
        let text = encode_payload("AT", "text", "crlf", false).unwrap();
        assert_eq!(text, b"AT\r\n");
        let raw = encode_payload("\r", "text", "crlf", true).unwrap();
        assert_eq!(raw, b"\r");
    }

    #[test]
    fn splash_resolved_color_takes_priority_and_invalid_values_fall_back() {
        use super::splash_prefs_hsl;
        use serde_json::json;
        let current = json!({"theme": "light", "splashBgHsl": [331.5, 66, 15]});
        assert_eq!(splash_prefs_hsl(&current), (331.5, 66.0, 15.0));
        for invalid in [json!([1, 3]), json!([361, 0, 0]), json!([1, -1, 20]),
                        json!([1, 4, 101]), json!([1, "2", 3]), json!([0, 0, 0, 0])] {
            let legacy = json!({"scheme": "forest", "splashBgHsl": invalid});
            assert_eq!(splash_prefs_hsl(&legacy), (128.0, 24.0, 10.0));
        }
        assert_eq!(splash_prefs_hsl(&json!({"theme": "light"})), (220.0, 43.0, 97.0));
        assert_eq!(splash_prefs_hsl(&json!(null)), (205.0, 24.0, 10.0));
    }

    /// 这两个值直接对应 splash.html 的底色：暗色 = hsl(205 24% 10%)（抓图实测就是 #131B20）、
    /// 亮色 = CSS 里写死的 hsl(220 43% 97%)。改了配色表就容易把这两处改脱钩，钉住。
    #[test]
    fn splash_background_matches_the_stylesheet() {
        let dark = hsl_to_rgb(205.0, 24.0, 10.0);
        assert_eq!((dark.0, dark.1, dark.2, dark.3), (19, 27, 32, 255));
        let light = hsl_to_rgb(220.0, 43.0, 97.0);
        assert_eq!((light.0, light.1, light.2, light.3), (244, 246, 251, 255));
        // 换个色相也要跟着走（森林绿：hsl(128 24% 10%)）
        let forest = hsl_to_rgb(128.0, 24.0, 10.0);
        assert!(forest.1 > forest.0 && forest.1 > forest.2);
    }

    #[test]
    fn clear_log_discards_only_the_selected_slots_tail_before_close() {
        let slot = super::AppState::new(1);
        let other = super::AppState::new(2);
        slot.log.lock().unwrap().push(10, Direction::Rx, b"previous".to_vec());
        slot.reader_framer(0, 0).unwrap().push(b"A", 20, RxFramingMode::Line);
        other.reader_framer(0, 0).unwrap().push(b"other", 30, RxFramingMode::Line);
        let mut cleared = false;
        slot.clear_log_and_tail(|| {
            assert!(slot.lifecycle.try_lock().is_err());
            assert!(slot.rx_framer.try_lock().is_err());
            assert_eq!(slot.log.lock().unwrap().len(), 0);
            cleared = true;
        });
        assert!(cleared);
        assert!(slot.invalidate_and_drain_reader().is_none());
        assert_eq!(other.take_rx_tail().unwrap().data, b"other");
    }

    #[test]
    fn clear_log_does_not_prefix_the_next_line_with_old_bytes() {
        let slot = super::AppState::new(1);
        let line = RxFramingMode::Line;
        slot.reader_framer(0, 0).unwrap().push(b"A", 10, line);
        slot.clear_log_and_tail(|| {});
        let rows = slot.reader_framer(0, 0).unwrap().push(b"B\n", 20, line);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].data, b"B\n");
        assert!(slot.invalidate_and_drain_reader().is_none());
    }

    #[test]
    fn queued_tx_is_cancelled_on_same_slot_reopen() {
        check_queued_tx_after_swap(true);
    }

    #[test]
    fn queued_tx_is_cancelled_on_listener_peer_replacement() {
        check_queued_tx_after_swap(false);
    }

    fn loopback_pair(listener: &std::net::TcpListener) -> (super::Conn, std::net::TcpStream) {
        let peer = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let (conn, _) = listener.accept().unwrap();
        (super::Conn::Tcp(conn), peer)
    }

    fn upgrade_test_slot(pool: &MainLinks, id: u32) -> std::net::TcpStream {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let (conn, peer) = loopback_pair(&listener);
        let slot = pool.slot(Some(id));
        *slot.endpoint.lock().unwrap() = Some(super::Endpoint::TcpClient {
            host: "127.0.0.1".into(),
            port: listener.local_addr().unwrap().port(),
            local_addr: None,
        });
        let session = slot.link_session.load(super::Ordering::SeqCst);
        slot.install_reader(
            conn,
            session,
            super::Arc::new(super::AtomicBool::new(false)),
            false,
            None,
            |_, _| {},
        )
        .unwrap();
        peer
    }

    #[test]
    fn upgrade_uses_confirmed_slot_even_when_another_tab_is_active() {
        let pool = MainLinks::new();
        let _a = upgrade_test_slot(&pool, 1);
        let _b = upgrade_test_slot(&pool, 2);
        let id = pool.slot(Some(1)).summary().connection_id.unwrap();
        let other = pool.activate(2);
        let (target, _) = pool.upgrade_target(Some(1), Some(&id)).unwrap();
        assert_eq!(target.state.slot_id, 1);
        assert_eq!(pool.upgrade_target(None, None).unwrap().0.state.slot_id, 2);
        assert!(pool.upgrade_target(Some(2), Some(&id)).is_err());
        assert!(pool.upgrade_target(Some(0), None).is_err());
        assert!(pool.upgrade_target(Some(99), None).is_err());
        assert_eq!(pool.list_summaries().len(), 2);
        target.state.reader_framer(target.session, target.reader_id).unwrap()
            .push(b"tail", 42, RxFramingMode::Line);
        assert!(matches!(
            pool.take_upgrade_link(&target, |tail| assert_eq!(tail.unwrap().data, b"tail")),
            Ok(super::Conn::Tcp(_))
        ));
        assert!(other.link.lock().unwrap().is_some());
    }

    #[test]
    fn upgrade_rejects_reconnect_and_same_number_recreation() {
        let pool = MainLinks::new();
        let _a = upgrade_test_slot(&pool, 1);
        let (target, _) = pool.upgrade_target(Some(1), None).unwrap();
        let slot = &target.state;
        let id = slot.summary().connection_id.unwrap();
        slot.link.lock().unwrap().take();
        assert!(pool.upgrade_target(Some(1), Some(&id)).is_err());
        let _b = upgrade_test_slot(&pool, 1);
        assert!(pool.upgrade_target(Some(1), Some(&id)).is_err());
        assert!(pool.take_upgrade_link(&target, |_| panic!("stale link")).is_err());
        assert!(slot.link.lock().unwrap().is_some());
        let (replaced, _) = pool.upgrade_target(Some(1), None).unwrap();
        pool.remove(1);
        let _c = upgrade_test_slot(&pool, 1);
        assert!(pool.upgrade_target(Some(1), Some(&id)).is_err());
        assert!(pool.take_upgrade_link(&replaced, |_| panic!("stale link")).is_err());
        assert!(pool.slot(Some(1)).link.lock().unwrap().is_some());
    }

    fn cleanup_plan(slot: u32, connection: &str) -> super::Arc<super::CleanupPlan> {
        super::Arc::new(super::CleanupPlan {
            slot_id: slot,
            connection_id: connection.into(),
            current_file: "active.fw".into(),
            candidates: vec!["old.fw".into(), "other.fw".into(), "active.fw".into()],
        })
    }
    fn finished_upgrade(status: &mut super::UpgState, slot: u32, connection: &str) {
        status.begin_upgrade().unwrap();
        status.running = false;
        status.cleanup = Some(cleanup_plan(slot, connection));
    }

    #[test]
    fn cleanup_is_bound_to_the_post_upgrade_connection() {
        let mut status = super::UpgState::default();
        let keep = Some("active.fw");
        assert!(status.cleanup_binding(None, None, keep, 2).is_err());
        finished_upgrade(&mut status, 2, "restored");
        assert!(status.cleanup_binding(None, None, keep, 2).is_ok());
        assert!(status.cleanup_binding(None, None, None, 2).is_err());
        assert!(status.cleanup_binding(None, None, keep, 1).is_err());
        assert!(status.cleanup_binding(Some(2), None, keep, 2).is_err());
        assert!(status
            .cleanup_binding(Some(1), Some("restored"), keep, 2)
            .is_err());
        assert!(status
            .cleanup_binding(Some(2), Some("original"), keep, 2)
            .is_err());
        assert!(status
            .cleanup_binding(Some(2), Some("restored"), keep, 1)
            .is_ok());
        status.running = true;
        assert!(status
            .cleanup_binding(Some(2), Some("restored"), keep, 2)
            .is_err());
    }

    #[test]
    fn delayed_cleanup_cannot_move_from_a_to_b_with_identical_names() {
        let mut status = super::UpgState::default();
        let keep = Some("active.fw");
        finished_upgrade(&mut status, 1, "a");
        let queued = status.cleanup_binding(None, None, keep, 1).unwrap();
        finished_upgrade(&mut status, 2, "b");
        let mut deleted = Vec::new();
        for (slot, conn) in [(None, None), (Some(1), Some("a")), (Some(2), Some("a"))] {
            if let Ok(plan) = status.cleanup_binding(slot, conn, keep, 2) {
                deleted.extend(plan.selected(vec!["old.fw".into()], keep).unwrap());
            }
        }
        assert!(deleted.is_empty());
        let state = super::Mutex::new(status);
        assert!(super::CleanupRun::claim(&state, &queued).is_err());
        let valid = state
            .lock()
            .unwrap()
            .cleanup_binding(Some(2), Some("b"), keep, 2)
            .unwrap();
        let run = super::CleanupRun::claim(&state, &valid).unwrap();
        assert!(state.lock().unwrap().begin_upgrade().is_err());
        assert!(super::CleanupRun::claim(&state, &valid).is_err());
        drop(run);
        assert!(super::CleanupRun::claim(&state, &valid).is_err());
        state.lock().unwrap().begin_upgrade().unwrap();
    }

    #[test]
    fn cleanup_rejects_a_reopened_or_recreated_slot_before_deletion() {
        let pool = MainLinks::new();
        let _a = upgrade_test_slot(&pool, 1);
        let slot = pool.slot(Some(1));
        let mut status = super::UpgState::default();
        let first = slot.connection_id();
        finished_upgrade(&mut status, 1, &first);
        slot.link.lock().unwrap().take();
        slot.link_session.fetch_add(1, super::Ordering::SeqCst);
        let _b = upgrade_test_slot(&pool, 1);
        let mut deleted = Vec::new();
        let mut attempt = |status: &super::UpgState| {
            for (id, conn) in [(None, None), (Some(1), Some(first.as_str()))] {
                if let Ok(plan) = status.cleanup_binding(id, conn, Some("active.fw"), 1) {
                    if pool
                        .upgrade_target(Some(plan.slot_id), Some(&plan.connection_id))
                        .is_ok()
                    {
                        deleted.extend(plan.selected(vec!["old.fw".into()], None).unwrap());
                    }
                }
            }
        };
        attempt(&status);
        pool.remove(1);
        let _c = upgrade_test_slot(&pool, 1);
        attempt(&status);
        let new_id = pool.slot(Some(1)).connection_id();
        finished_upgrade(&mut status, 1, &new_id);
        attempt(&status);
        assert!(deleted.is_empty());
        assert!(status
            .cleanup_binding(Some(1), Some(&new_id), None, 1)
            .is_ok());
    }

    #[test]
    fn cleanup_validates_the_entire_selection_before_deleting_any_file() {
        let plan = cleanup_plan(1, "a");
        let mut deleted = Vec::new();
        for (name, keep) in [
            ("active.fw", None),
            ("ACTIVE.FW", Some("active.fw")),
            ("missing.fw", None),
            ("other.fw", Some("fake.fw")),
            ("../old.fw", None),
        ] {
            if let Ok(approved) = plan.selected(vec!["old.fw".into(), name.into()], keep) {
                deleted.extend(approved);
            }
        }
        assert!(deleted.is_empty());
        deleted.extend(
            plan.selected(
                vec!["other.fw".into(), "old.fw".into(), "old.fw".into()],
                Some("active.fw"),
            )
            .unwrap(),
        );
        assert_eq!(deleted, vec!["other.fw", "old.fw"]);
    }

    fn check_queued_tx_after_swap(reopen: bool) {
        use super::{write_to_target, AppState, Arc, AtomicBool, Ordering, WriteTarget};
        use std::io::Read;
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let slot = Arc::new(AppState::new(1));
        let install = |session| {
            let (conn, peer) = loopback_pair(&listener);
            slot.install_reader(
                conn, session, Arc::new(AtomicBool::new(false)), false, None, |_, _| {},
            ).unwrap();
            peer
        };
        let _peer_a = install(0);
        let stale_completion = WriteTarget::capture(slot.clone());
        let mut peer_b = std::thread::scope(|scope| {
            let guard = slot.write_lock.lock().unwrap();
            let (queued, ready) = std::sync::mpsc::sync_channel(0);
            let original = slot.clone();
            let request = scope.spawn(move || {
                let target = WriteTarget::capture(original);
                queued.send(()).unwrap();
                write_to_target(target, "A", "text", "none", true)
            });
            ready.recv().unwrap();
            {
                let _life = slot.lifecycle.lock().unwrap();
                if reopen {
                    slot.invalidate_and_drain_reader();
                    slot.link_session.fetch_add(1, Ordering::SeqCst);
                }
                slot.link.lock().unwrap().take();
            }
            let peer = install(slot.link_session.load(Ordering::SeqCst));
            drop(guard);
            let error = request.join().unwrap().err().expect("stale write accepted");
            assert!(error.contains("取消"));
            peer
        });
        assert!(stale_completion.record(b"A", true).is_err());
        assert_eq!(slot.log.lock().unwrap().len(), 0);
        assert_eq!(*slot.counters.lock().unwrap(), (0, 0));
        // Positive control and EOF let us check every byte without a timing race.
        write_to_target(WriteTarget::capture(slot.clone()), "42", "hex", "none", false).unwrap();
        slot.link.lock().unwrap().take();
        let mut received = Vec::new();
        peer_b.read_to_end(&mut received).unwrap();
        assert_eq!(received, b"B");
        assert_eq!(slot.counters.lock().unwrap().0, 1);
    }

    #[test]
    fn reconnected_is_published_before_immediate_peer_eof() {
        use super::{AppState, Arc, AtomicBool, Ordering, ReaderStart};
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let (conn, peer) = loopback_pair(&listener);
        let mut reader = conn.try_clone().unwrap();
        reader.set_read_timeout(Duration::from_secs(3)).unwrap();
        peer.shutdown(std::net::Shutdown::Both).unwrap();
        let slot = AppState::new(7);
        slot.reconnecting.store(true, Ordering::SeqCst);
        slot.reconnect_attempt.store(3, Ordering::SeqCst);
        let mut events = Vec::new();
        let (id, _released) = slot.install_reader(
            conn, 0, Arc::new(AtomicBool::new(false)), false,
            Some(ReaderStart::Reconnected(3)),
            |name, payload| {
                assert!(slot.lifecycle.try_lock().is_err());
                assert!(slot.link.lock().unwrap().is_some());
                assert!(!slot.reconnecting.load(Ordering::SeqCst));
                assert_eq!(slot.reconnect_attempt.load(Ordering::SeqCst), 0);
                assert_eq!(payload, serde_json::json!({"slot_id": 7, "attempt": 3}));
                events.push(name.to_string());
            },
        ).unwrap();
        assert_eq!(reader.read(&mut [0; 1]).unwrap(), 0);
        let _exit = slot.reader_exit_guard(0, id).unwrap();
        events.push("closed".into());
        assert_eq!(events, ["link://reconnected", "closed"]);
    }

    #[test]
    fn tcp_listener_serializes_peer_exit_and_rejects_late_closed() {
        let slot = super::AppState::new(1);
        let session = 0;
        let mut events = vec!["connected A"];
        {
            let _exit = slot.reader_exit_guard(session, 0).unwrap();
            // A second peer cannot enter start_reader's critical section yet.
            assert!(slot.lifecycle.try_lock().is_err());
            events.push("closed A");
        }
        {
            let _start = slot.lifecycle.lock().unwrap();
            slot.reader_seq.fetch_add(1, super::Ordering::SeqCst);
            events.push("connected B");
        }
        if slot.reader_exit_guard(session, 0).is_some() {
            events.push("late closed A");
        }
        assert!(slot.reader_exit_guard(session, 1).is_some());
        assert_eq!(events, ["connected A", "closed A", "connected B"]);
    }

    #[test]
    fn manual_close_drains_once_and_rejects_readers_after_reconnect() {
        use super::AppState;
        let first = AppState::new(1);
        let other = AppState::new(2);
        let line = RxFramingMode::Line;
        other.reader_framer(0, 0).unwrap().push(b"other", 30, line);
        let records = first.reader_framer(0, 0).unwrap().push(b"ok\npartial", 40, line);
        assert_eq!(records[0].data, b"ok\n");
        let tail = first.invalidate_and_drain_reader().unwrap();
        assert_eq!((tail.data.as_slice(), tail.ts_ms), (&b"partial"[..], 40));
        assert!(first.take_rx_tail().is_none());
        first.reader_framer(1, 1).unwrap().push(b"new", 50, line);
        assert!(first.reader_framer(0, 1).is_none());
        assert!(first.reader_framer(1, 0).is_none());
        assert_eq!(first.take_rx_tail().unwrap().data, b"new");
        assert_eq!(other.take_rx_tail().unwrap().data, b"other");
    }

    #[test]
    fn close_collects_in_flight_bytes_but_never_replays_complete_lines() {
        let slot = super::AppState::new(1);
        std::thread::scope(|scope| {
            let mut reader = slot.reader_framer(0, 0).unwrap();
            let close = scope.spawn(|| {
                let _lifecycle = slot.lifecycle.lock().unwrap();
                slot.invalidate_and_drain_reader()
            });
            reader.push(b"pending", 10, RxFramingMode::Line);
            drop(reader);
            assert_eq!(close.join().unwrap().unwrap().data, b"pending");
        });
        let lines = slot.reader_framer(1, 1).unwrap().push(b"done\n", 20, RxFramingMode::Line);
        assert_eq!(lines.len(), 1);
        assert!(slot.invalidate_and_drain_reader().is_none());
    }

    #[test]
    fn rx_char_count_matches_whole_stream_for_every_split() {
        let data = b"A\xe4\xb8\xad\xf0\x9f\x90\x89\xff\xe2\x82Z\xf0\x90";
        for width in 1..=data.len() {
            let mut counter = super::RxCharCounter::default();
            let mut count = 0;
            let mut end = 0;
            for chunk in data.chunks(width) {
                count += counter.add(chunk, false);
                end += chunk.len();
                let expected = String::from_utf8_lossy(&data[..end]).chars().count() as u64;
                assert_eq!(count, expected, "width {width}, end {end}");
                assert!(counter.suffix.len() <= 3);
            }
        }
        let mut udp = super::RxCharCounter::default();
        assert_eq!(udp.add(b"\xe4\xb8", true), 1);
        assert_eq!(udp.add(b"\xad", true), 1);
    }

    #[test]
    fn line_mode_keeps_newlines_inside_the_record_and_tail_pending() {
        let mut framer = RxFramer::default();
        assert!(framer
            .push(b"partial", 10, RxFramingMode::Line)
            .is_empty());
        let records = framer.push(b" line\nnext", 20, RxFramingMode::Line);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].data, b"partial line\n");
        assert_eq!(records[0].ts_ms, 20);
        assert_eq!(framer.pending, b"next");
        let records = framer.push(b" tail\n", 30, RxFramingMode::Line);
        assert_eq!(records[0].data, b"next tail\n");
        assert_eq!(records[0].ts_ms, 30);
        assert!(framer.pending.is_empty());
    }

    #[test]
    fn line_mode_keeps_lfcr_together_without_stranding_cr() {
        let mut framer = RxFramer::default();
        let records = framer.push(b"line1\n\r", 10, RxFramingMode::Auto);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].data, b"line1\n\r");
        assert!(framer.pending.is_empty());
        assert!(framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(50),
                Duration::from_millis(20),
            )
            .is_none());

        let records = framer.push(b"line2\n\rnext", 20, RxFramingMode::Auto);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].data, b"line2\n\r");
        assert_eq!(framer.pending, b"next");

        // Split "\n" + "\r\n" across chunks keeps all raw bytes intact.
        let mut framer = RxFramer::default();
        let first = framer.push(b"a\n\r", 10, RxFramingMode::Auto);
        let second = framer.push(b"\nb\r\r\n", 20, RxFramingMode::Auto);
        assert_eq!(first[0].data, b"a\n\r");
        assert_eq!(second[0].data, b"\nb\r\r\n");
        assert!(framer.pending.is_empty());
    }

    #[test]
    fn idle_mode_closes_without_newline_but_not_before_the_gap() {
        let mut framer = RxFramer::default();
        assert!(framer
            .push(b"A0000028D000", 30, RxFramingMode::Idle)
            .is_empty());
        assert!(framer
            .take_idle(
                RxFramingMode::Idle,
                Duration::from_millis(19),
                Duration::from_millis(20),
            )
            .is_none());
        let record = framer
            .take_idle(
                RxFramingMode::Idle,
                Duration::from_millis(20),
                Duration::from_millis(20),
            )
            .expect("idle gap closes the message");
        assert_eq!(record.data, b"A0000028D000");
        assert_eq!(record.ts_ms, 30);
        assert!(framer.pending.is_empty());
    }

    #[test]
    fn auto_switches_to_idle_for_binary_and_keeps_continuous_stream_together() {
        let mut framer = RxFramer::default();
        assert!(framer
            .push(b"A0000028", 40, RxFramingMode::Auto)
            .is_empty());
        let first = framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(20),
                Duration::from_millis(20),
            )
            .expect("first no-newline response closes by idle");
        assert_eq!(first.data, b"A0000028");

        assert!(framer
            .push(b"D000", 41, RxFramingMode::Auto)
            .is_empty());
        assert!(framer
            .push(b"04000102", 42, RxFramingMode::Auto)
            .is_empty());
        let second = framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(20),
                Duration::from_millis(20),
            )
            .expect("continuous chunks stay in one message until the stream idles");
        assert_eq!(second.data, b"D00004000102");
        assert_eq!(second.ts_ms, 42);
    }

    #[test]
    fn auto_flushes_a_text_prompt_but_keeps_newline_awareness() {
        let mut framer = RxFramer::default();
        let lines = framer.push(b"ready\nprompt> ", 50, RxFramingMode::Auto);
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0].data, b"ready\n");
        let prompt = framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(20),
                Duration::from_millis(20),
            )
            .expect("trailing prompt is not stranded");
        assert_eq!(prompt.data, b"prompt> ");
        let next = framer.push(b"done\n", 51, RxFramingMode::Auto);
        assert_eq!(next[0].data, b"done\n");
        assert!(!framer.auto_idle);
    }

    #[test]
    fn auto_idle_flush_holds_incomplete_utf8_until_next_chunk_or_long_gap() {
        let mut framer = RxFramer::default();
        let text = "配置来源 : /config.json";
        let raw = text.as_bytes();
        // Split right inside the second Chinese character (bytes 3..6 -> cut at 5)
        let _ = framer.push(&raw[..5], 10, RxFramingMode::Auto);
        let first = framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(4),
                Duration::from_millis(4),
            )
            .expect("complete first character flushes");
        assert_eq!(std::str::from_utf8(&first.data).unwrap(), "配");
        let _ = framer.push(&raw[5..], 12, RxFramingMode::Auto);
        let rest = framer
            .take_idle(
                RxFramingMode::Auto,
                Duration::from_millis(4),
                Duration::from_millis(4),
            )
            .expect("remaining utf-8 completes cleanly");
        assert_eq!(std::str::from_utf8(&rest.data).unwrap(), "置来源 : /config.json");
        assert!(framer.pending.is_empty());
    }

    #[test]
    fn binary_and_gbk_frames_are_never_sliced_by_utf8_holdback() {
        // 1) Modbus RTU 二进制帧以 0xC4 结尾，在 Auto 和 Idle 下都必须完整输出
        let modbus = [0x01u8, 0x03, 0x02, 0x00, 0x1A, 0xC4];
        for mode in [RxFramingMode::Auto, RxFramingMode::Idle] {
            let mut framer = RxFramer::default();
            let _ = framer.push(&modbus, 10, mode);
            let rec = framer
                .take_idle(mode, Duration::from_millis(20), Duration::from_millis(20))
                .expect("modbus frame flushes intact");
            assert_eq!(rec.data, modbus);
            assert!(framer.pending.is_empty());
        }

        // 2) GBK 编码 "中文" (D6 D0 CE C4)：前缀非 UTF-8，在 Auto/Idle 下绝不能在 0xC4 处腰斩
        let gbk = [0xD6u8, 0xD0, 0xCE, 0xC4];
        for mode in [RxFramingMode::Auto, RxFramingMode::Idle] {
            let mut framer = RxFramer::default();
            let _ = framer.push(&gbk, 20, mode);
            let rec = framer
                .take_idle(mode, Duration::from_millis(20), Duration::from_millis(20))
                .expect("gbk frame flushes intact");
            assert_eq!(rec.data, gbk);
            assert!(framer.pending.is_empty());
        }

        // 3) 显式 Idle 模式下，即使前缀恰好是可见 ASCII + 尾字节 0xC4 也必须整帧输出
        let ascii_tail_c4 = [0x41u8, 0x42, 0x43, 0xC4];
        let mut framer = RxFramer::default();
        let _ = framer.push(&ascii_tail_c4, 30, RxFramingMode::Idle);
        let rec = framer
            .take_idle(
                RxFramingMode::Idle,
                Duration::from_millis(20),
                Duration::from_millis(20),
            )
            .expect("idle mode flushes raw bytes intact");
        assert_eq!(rec.data, ascii_tail_c4);
    }
}

fn ui_ready_impl(app: &AppHandle) {
    UI_READY_DONE.store(true, Ordering::Relaxed);
    if let Some(w) = app.get_window("main") {
        let visible = w.is_visible().unwrap_or(true);
        if !visible {
            #[cfg(windows)]
            {
                strip_native_frame(&w);   // 先修样式再显示，免得闪一下原生边框
                if w.is_maximized().unwrap_or(false) {
                    // 显示前先贴好：状态是 window-state 恢复出来的，那条路没走过 win_ctl
                    fit_work_area(&w);
                } else {
                    // 非最大化：位置可能是坏的（换显示器/缩放/存了 -8 这种坐标）→ 夹回工作区
                    clamp_to_work_area(&w);
                }
            }
            let _ = w.show();
            let _ = w.set_focus();
            // 显示这一下会让 Windows 按"恢复出来的最大化尺寸"再排一次版（那条路没走过 win_ctl），
            // 所以显示之后再补一次贴工作区，别让任务栏被压住哪怕一秒
            #[cfg(windows)]
            {
                if w.is_maximized().unwrap_or(false) {
                    fit_work_area(&w);   // 立刻补一次（多半能贴上）
                }
                let w2 = w.clone();
                let queued = window_frame::epoch(w.native_hwnd().unwrap_or_default());
                std::thread::spawn(move || {
                    for ms in [60u64, 200, 500, 1200] {
                        std::thread::sleep(Duration::from_millis(ms));
                        let target = w2.clone();
                        if w2.run_on_main_thread(move || {
                            window_frame::refit(&target, queued, true, false);
                        }).is_err() {
                            break;
                        }
                    }
                });
            }
        }
    }
    if let Some(s) = app.get_webview_window("splash") {
        let _ = s.close();
    }
}

/// 前端第一屏画好了（main() 末尾调）
#[tauri::command]
fn ui_ready(app: AppHandle) {
    ui_ready_impl(&app);
}

/// 前端刚跑起来时（main() 最开始）调一下。正常情况下启动画面**早就有了** —— 它在
/// tauri.conf.json 里声明、由 Tauri 在 setup 之前建好、setup 里显示出来，比这里早得多；
/// 这一下只是再确保它在最前面。
/// 真没有（配置那条路没建起来）才补建一个：那时前端已经跑起来、主 webview 早就绪，创建稳。
/// 但启动阶段一旦收尾就绝不再建/再放：那时放出来的窗口没人会关，会变成一个没边框、
/// 不在任务栏、还置顶的常驻小窗。
#[tauri::command]
async fn splash_show(app: AppHandle) -> Result<(), String> {
    if UI_READY_DONE.load(Ordering::Relaxed) {
        return Ok(()); // 启动阶段已经结束（ui_ready 跑过），别再放出来
    }
    if let Some(sp) = app.get_webview_window("splash") {
        let _ = sp.show();
        let _ = sp.set_always_on_top(true);
        return Ok(()); // 已经有了：只把它在最前面顶一下
    }
    // 图标做成 'static 的 owned Image：`default_window_icon()` 借的是 app，
    // 直接 cloned() 会因生命周期不够长编译不过（E0597）
    let icon: Option<tauri::image::Image<'static>> = app
        .default_window_icon()
        .map(|i| tauri::image::Image::new_owned(i.rgba().to_vec(), i.width(), i.height()))
        .or_else(fallback_icon);
    let built = tauri::WebviewWindowBuilder::new(
        &app,
        "splash",
        tauri::WebviewUrl::App("splash.html".into()),
    )
    .title("KDock")
    .inner_size(380.0, 260.0)
    .resizable(false)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    // 先不显示：窗口"创建"这一下就会带着 WS_CAPTION 亮一帧（实测约 250ms 的边框），
    // 等下面把边框处理和图标都做完再 show()，用户就看不到那三条边
    .visible(false)
    .center()
    .build();
    let Ok(sp) = built else { return Ok(()) };
    #[cfg(windows)]
    {
        install_frame_proc(&sp);
        strip_native_frame(&sp);
        // 创建那一下是按"带标题栏的窗口"算的外框（380x260 的客户区 → 396x269 的窗口），
        // 边框清掉之后客户区会撑满那 396x269。这里显式再定一次尺寸，启动画面就是干净的
        // 380x260（不依赖任何"恢复"来的值）。
        let _ = sp.set_size(tauri::PhysicalSize::new(380, 260));
        let _ = sp.center();
    }
    if let Some(icon) = icon {
        let _ = sp.set_icon(icon.clone());
        #[cfg(windows)]
        set_big_icon(&sp, &icon);
    }
    let _ = sp.show();
    let _ = sp.set_always_on_top(true);
    Ok(())
}

/// 老版本的应用数据目录名（改名前叫 serialtool）。只用于一次性搬迁。
const LEGACY_APP_DIR: &str = "com.kyin.serialtool";
/// 现在的目录名（和 tauri.conf.json 的 identifier 一致）。
const CURRENT_APP_DIR: &str = "com.kyin.kdock";

/// 把旧目录整份复制到新目录（只在"新目录不存在、旧目录存在"时做一次）。
/// 复制而不是移动：万一新版有问题，旧版本仍然能正常打开。
fn migrate_legacy_data_dir() {
    let Ok(base) = std::env::var("APPDATA") else { return };
    let old = std::path::Path::new(&base).join(LEGACY_APP_DIR);
    let new = std::path::Path::new(&base).join(CURRENT_APP_DIR);
    if new.exists() || !old.exists() {
        return;
    }
    if copy_dir_all(&old, &new).is_ok() {
        // 留个标记，方便排查"我的配置怎么过来的"
        let _ = std::fs::write(new.join("migrated-from.txt"), format!("{LEGACY_APP_DIR}\n"));
    }
}

fn copy_dir_all(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let dst = to.join(entry.file_name());
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_dir_all(&entry.path(), &dst)?;
        } else if ty.is_file() {
            let _ = std::fs::copy(entry.path(), &dst);
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 先确认起得来：缺 WebView2 时 Tauri 在 windows 子系统里是静默失败（双击没反应、没提示），
    // 这里在建任何窗口之前查一次注册表，缺了就弹框 —— 可以直接帮用户装好。
    // 统一进程回收：必须在任何 `Command::spawn()` 之前把 KDock 自己放进 Job Object。
    // 只登记子进程不够 —— adb 在登记前 fork 的 server 会逃出 Job（实测会残留）。
    if let Some(err) = process_guard::init() {
        eprintln!("[process_guard] {err}");
    }
    if !webview2::ensure() {
        return;
    }
    // 目录名从 com.kyin.serialtool 换成了 com.kyin.kdock（应用改名）。老用户第一次跑新版时把
    // 旧的配置/会话/技能/密钥整份搬过去一次，别让人白配一遍。
    // 必须在建任何窗口/插件之前做：window-state 和 store 都是在 setup 阶段读这些文件的。
    migrate_legacy_data_dir();
    // 调试口子：设了 KDOCK_DEBUG_PORT，就让 WebView2 打开远程调试端口（**只在 debug 构建里生效**）。
    // 用途是用 CDP 脚本驱动界面做回归测试（npm run dev 起的 dev 模式同样适用）；release 包里这段不存在。
    #[cfg(debug_assertions)]
    if let Ok(port) = std::env::var("KDOCK_DEBUG_PORT") {
        if !port.trim().is_empty() {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                format!("--remote-debugging-port={}", port.trim()),
            );
        }
    }
    let mut builder = tauri::Builder::default();
    // 原生文件对话框 / 文件读写：WebView 里 window.prompt 是空实现，靠这两个插件兜住
    builder = builder
        // 单实例必须**第一个**装：第二个实例直接退出去叫醒已有窗口，
        // 不去碰 WebView2 的用户数据目录（两个实例抢同一个目录 = HRESULT(0x8007139F) 起不来）
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if agent::schedule::handle_cli_argv(app, &argv) {
                return;
            }
            focus_main(app);
            if let Some(w) = app.get_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // 窗口位置/大小记忆。
        // **不要**让它恢复/保存"可见性"：启动画面靠 visible=false 先把主窗口藏起来，
        // 插件一恢复 visible=true 就直接把主窗口顶上来了（实测：主窗口比启动画面还先出现）
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(restored_window_flags())
                // 启动画面**不进**这套记录：它尺寸是定死的（380x260），"恢复"它没有任何意义，
                // 反而会出事 —— 插件会在它显示出来之后把尺寸改成上一轮存下的值，而 tao 改尺寸时
                // 会顺手把 WS_CAPTION/WS_THICKFRAME 写回样式，于是右边/底边就闪出一条原生边框
                // （实测抓到：396x269 显示正常 → 428x377 并带 8px 非客户区）。
                .with_denylist(&["splash"])
                .build(),
        );
    #[cfg(windows)]
    {
        // 开机自启（Windows 下写注册表 Run 项）
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
    }
    builder = builder
        .on_window_event(|window, event| {
            if window.label() == "search" && matches!(event, tauri::WindowEvent::Destroyed) {
                agent::search::cancel();
                let _ = window.app_handle().emit_to("main", "finder:closed", ());
            }
            if window.label() != "main" {
                return;
            }
            #[cfg(windows)]
            if matches!(event, tauri::WindowEvent::Resized(_)) {
                window_frame::notify(window);
            }
            // Never leave a secondary window holding the process open or
            // displaying results after the main window is sent to the tray.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(search) = window.app_handle().get_webview_window("search") {
                    let _ = search.close();
                }
                if CLOSE_TO_TRAY.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .setup(|app| {
            // SSH(plink) 的主机指纹缓存：放在应用数据目录里，跟别的配置一处（「设置 → 缓存」能一起看）
            if let Ok(d) = app.path().app_data_dir() {
                transport::set_hostkey_cache(d.join("ssh_hostkeys.txt"));
            }
            // 老版常驻技能迁移可能把后来被关闭的技能正文留在了 AGENTS.md。
            // 启动时先清一次，保证新会话不会在系统提示里看到已停用技能。
            let _ = agent::store::prune_disabled_migrated_guidance(app.handle());
            // 它内部要跑 PowerShell + WMI（好几秒），别挡着窗口显示 —— 丢后台线程慢慢补名字
            std::thread::spawn(refresh_friendly);
            agent::schedule::start(app.handle().clone());
            agent::schedule::handle_startup_cli(app.handle());
            if std::env::var("KDOCK_AUTOMATION_RUN").is_ok() {
                let app_bg = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(350));
                    if let Some(w) = app_bg.get_window("main") {
                        let _ = w.hide();
                    }
                    if let Some(w) = app_bg.get_window("splash") {
                        let _ = w.hide();
                    }
                });
            }
            netip::start_monitor(app.handle().clone());
            // 任务栏/标题栏图标：显式再设一次。
            // 实测这台机器上 WM_GETICON 的**大图标是 0**（只有小图标有值），
            // 任务栏按钮于是显示成空白/默认图标。
            // 优先用打包进去的图标；没有（开发运行时常见）就用源码里内嵌的那份。
            // 都做成 'static 的 owned Image —— 启动画面和托盘两步都要用同一个。
            let icon: Option<tauri::image::Image<'static>> = app
                .default_window_icon()
                .map(|i| tauri::image::Image::new_owned(i.rgba().to_vec(), i.width(), i.height()))
                .or_else(fallback_icon);
            // ── 先把启动画面顶上去 ──
            // 它是 tauri.conf.json 里的 windows[0]，Tauri 在 setup **之前**就建好了，那时主 webview
            // 还在加载 index.html（前面那 ~0.9 秒就是它）。这里只做三件事：修边框 → 设底色 → 显示。
            // 顺序有讲究：先修边框再 show()，用户就看不到那三面系统边；底色要在 show() **之前**设，
            // 否则先闪一帧白（WebView2 的默认底色是白的，页面还没画上去）。
            if let Some(sp) = app.get_webview_window("splash") {
                #[cfg(windows)]
                {
                    install_frame_proc(&sp);
                    strip_native_frame(&sp);
                    // 创建那一下是按"带标题栏的窗口"算的外框（380x260 的客户区 → 396x269 的窗口），
                    // 边框清掉之后客户区会撑满那 396x269。这里显式再定一次尺寸，启动画面就是干净的
                    // 380x260（不依赖任何"恢复"来的值）。
                    let _ = sp.set_size(tauri::PhysicalSize::new(380, 260));
                    let _ = sp.center();
                }
                let (hue, sat, lig) = splash_bg_hsl(app.handle());
                let _ = sp.set_background_color(Some(hsl_to_rgb(hue, sat, lig)));
                if let Some(icon) = icon.clone() {
                    let _ = sp.set_icon(icon.clone());
                    #[cfg(windows)]
                    set_big_icon(&sp, &icon);
                }
                let _ = sp.show();
                let _ = sp.set_always_on_top(true);
            }
            // 自绘标题栏：把原生窗体边框去掉（decorations=false 在 Windows 上还会剩一圈）
            #[cfg(windows)]
            if let Some(w) = app.get_webview_window("main") {
                install_frame_proc(&w);      // 非客户区彻底清零（WM_NCCALCSIZE），从根上不留边框
                strip_native_frame(&w);
                // "隐藏 + 最大化"是 window-state 恢复出来的，而那次最大化发生在子类化之前，
                // 尺寸是按整块显示器算的（这台机器上是 2576x1408@-8,-8）。子类装好之后直接贴回
                // 工作区就行 —— **不要**再"取消最大化 + 重新最大化"：tao 的取消最大化走的是
                // ShowWindow(SW_RESTORE)，那会把还藏着的主窗口显示出来，开机就闪一个没画内容的
                // 空窗口（实测 8ms 轮询在 8 次启动里抓到 6 次，闪一下就在 -8,-8 那个尺寸位置）。
                if w.is_maximized().unwrap_or(false) {
                    fit_work_area(&w);
                }
                // 兜底：上面任何一步若让窗口露了头，这里按原状态藏回去（tao 的 hide() 在这种
                // "它以为已经隐藏"的情况下是空操作，所以走 Win32）
                if !w.is_visible().unwrap_or(false) {
                    hide_native(&w);
                }
                // 之后由守护线程盯着：最大化状态一变就重清样式 + 贴回工作区（普通线程，不引 tokio）
                spawn_frame_watcher(w.clone());
            }
            // 图标已经设给启动画面了；主窗口（长期存在的那个）这边再设一次
            if let Some(icon) = icon.clone() {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.set_icon(icon.clone());   // 小图标（tao 只做这个）
                    #[cfg(windows)]
                    set_big_icon(&w, &icon);            // 大图标得自己设
                }
            }
            // 兜底：前端 6 秒内没喊"画好了"（比如脚本报错），也把主窗口放出来，
            // 别让人一直对着启动画面等
            {
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    ui_ready_impl(&h);
                });
            }
            spawn_port_watcher(app.handle().clone());
            // 托盘：显示主窗口 / 退出（左键点图标也能把窗口叫回来）
            let show = tauri::menu::MenuItem::with_id(app, "show", "打开主界面", true, None::<&str>)?;
            let quit = tauri::menu::MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = tauri::menu::Menu::with_items(app, &[&show, &quit])?;
            let mut tray = tauri::tray::TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("KDock")
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => focus_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // 左键单击 = 打开主界面（原来只 show()，窗口最小化时等于没反应）
                    if let tauri::tray::TrayIconEvent::Click { button, .. } = event {
                        if button == tauri::tray::MouseButton::Left {
                            focus_main(tray.app_handle());
                        }
                    }
                });
            if let Some(icon) = icon.clone() {
                tray = tray.icon(icon);
            }
            tray.build(app)?;
            Ok(())
        });
    builder
        .manage(Arc::new(debug::DebugState::default()))
        .manage(Arc::new(MainLinks::new()))
        .manage(Arc::new(agent::AgentState::default()))
        .manage(agent::talk::Talk::default())
        .invoke_handler(tauri::generate_handler![
            list_ports,
            main_slot_ensure,
            main_slot_activate,
            main_slot_remove,
            main_slots_list,
            open_transport,
            close_transport,
            set_serial_signals,
            write_data,
            high_res_timer::timed_send_start,
            high_res_timer::timed_send_stop,
            high_res_timer::timed_send_state,
            get_log,
            clear_log,
            get_stats,
            save_session,
            sync_session_archive,
            load_session,
            export_csv,
            replay_plan,
            poll_timeout_ms,
            get_rx_framing,
            set_rx_framing,
            set_ascii_mode,
            fw_info_local,
            fw_info_server,
            server_fw_list,
            default_save_dir,
            ensure_dir,
            read_connection_names,
            write_connection_names,
            resolve_existing_dir,
            open_folder,
            file_digest,
            file_read_text,
            file_read_bytes,
            ocr_file,
            ocr::clipboard::ocr_clipboard_image,
            ocr_bytes,
            bg_list_images,
            bg_load_image,
            theme_wallpaper::theme_wallpaper_import,
            theme_wallpaper::theme_wallpaper_load,
            theme_wallpaper::theme_wallpaper_list,
            theme_wallpaper::theme_wallpaper_delete,
            file_write_text,
            env_setup::env_scan,
            logic::logic_devices,
            logic::logic_cancel,
            logic::dsview_decoders,
            logic::dsview_decode,
            net_interfaces,
            netip::netip_status,
            netip::netip_settings,
            netip::netip_refresh,
            usb::cmsis_probe_detail,
            usb::usb_diag,
            usb::usb_diag_elevated,
            usbcapture::usbpcap_info,
            usbcapture::usbpcap_start,
            usbcapture::usbpcap_stop,
            netcapture::tshark_info,
            netcapture::tshark_start,
            netcapture::tshark_stop,
            logic::logic_capture,
            env_setup::env_install,
            storage::command_table_get,
            storage::command_table_save,
            storage::cache_items,
            storage::cache_delete,
            storage::app_restart,
            device_list,
            device_pull,
            device_upload,
            start_upgrade,
            upgrade_delete_firmwares,
            upgrade_state,
            set_close_to_tray,
            show_main_window,
            toggle_global_search,
            close_global_search,
            ui_prefs_get,
            ui_prefs_set,
            app_update::app_update_check,
            app_update::app_update_state,
            app_update::app_update_download,
            app_update::app_update_launch,
            ssh_auth::ssh_secret_set,
            ssh_auth::ssh_secret_get,
            ssh_auth::ssh_secret_delete,
            workspace_git,
            ui_ready,
            splash_show,
            set_auto_reconnect,
            extra_open,
            extra_close,
            extra_list,
            extra_write,
            flash_run,
            flash_stop,
            flash_scripts,
            flash_cfg_text,
            flash_jlink_devices,
            local_run,
            file_size,
            win_ctl,
            win_frame_info,
            win_move,
            win_resize,
            flash_tools,
            pyocd_targets,
            capture_list,
            capture_start,
            capture_stop,
            write_temp_file,
            scope_open,
            scope_close,
            scope_cmd,
            scope_wave,
                scope_info,
                scope_measure,
                scope_waveform,
                scope_screenshot,
                scope_save_png,
                scope_control,
                // ── 共享内部浏览器（WebView2 子视图）──
                kb_show,
                kb_bounds,
                kb_hide,
                kb_hide_all,
                kb_reload,
                kb_url,
                kb_open,
            kb_stop,
                kb_navigate,
                kb_back,
                kb_source,
                kb_inspect,
                kb_current_url,
                kb_pages,
                kb_page_new,
                kb_page_activate,
                kb_page_close,
                kb_read_dom,
                // ── 文件管理：FTP / FTPS / TFTP（客户端 + 内置 TFTP 服务端）──
                netfs::netfs_open,
                netfs::netfs_close,
                netfs::netfs_sessions,
                netfs::netfs_list,
                netfs::netfs_stat,
                netfs::netfs_get,
                netfs::netfs_put,
                netfs::netfs_put_file,
                netfs::transfer::netfs_cancel,
                netfs::transfer::netfs_local_list,
                netfs::netfs_mkdir,
                netfs::netfs_delete,
                netfs::netfs_rename,
                netfs::tftp_server_start,
                netfs::tftp_server_stop,
                netfs::tftp_server_state,
                // ── 安卓（ADB）：设备 / shell / 推拉 / APK / 投屏 / 反向控制 / scrcpy ──
                android::adb_status,
                android::adb_devices,
                android::adb_mdns,
                android::adb_connect,
                android::adb_pair,
                android::adb_disconnect,
                android::adb_shell,
                android::files::adb_file_list,
                android::files::adb_file_mkdir,
                android::files::adb_file_delete,
                android::adb_push,
                android::adb_pull,
                android::adb_install,
                android::adb_uninstall,
                android::adb_packages,
                android::adb_screenshot,
                android::adb_mirror_start,
                android::adb_mirror_stop,
                android::adb_input,
                android::adb_scrcpy_run,
                android::adb_scrcpy_stop,
                android::adb_scrcpy_state,
                // ── 屏幕共享：VNC（含键鼠回传）+ RTSP / RTMP / H.264（FFmpeg 解码）──
                remote_screen::rs_open,
                remote_screen::rs_stop,
                remote_screen::rs_stop_all,
                remote_screen::rs_list,
                remote_screen::history::rs_history_list,
                remote_screen::history::rs_history_save,
                remote_screen::history::rs_history_remove,
                remote_screen::rs_pointer,
                remote_screen::rs_key,
                remote_screen::rs_snapshot,
                remote_screen::rs_ffmpeg,
            // ── Agent ──
            agent::agent_config_get,
            agent::talk::agent_talk,
            agent::fingerprint::agent_fingerprint_registry,
            agent::agent_provider_save,
            agent::agent_provider_delete,
            agent::agent_provider_set_active,
            agent::agent_secret_set,
            agent::agent_models,
            agent::agent_ping_provider,
            agent::agent_probe_models,
            agent::agent_probe_chat,
            agent::agent_probe_reasoning,
            agent::agent_sessions,
            agent::agent_session_new,
            agent::agent_session_load,
            agent::search::agent_search_messages,
            agent::agent_session_delete,
            agent::agent_session_rename,
            agent::model_manifest::agent_model_summary,
            agent::agent_session_set_workspace,
                agent::agent_session_set_provider,
            agent::agent_session_set_reasoning,
            agent::agent_session_set_perm,
            agent::agent_session_set_sandbox,
            agent::agent_sandbox_info,
            agent::agent_session_set_goal,
            agent::agent_approval_result,
            agent::agent_workspace_write_bytes,
            agent::materials::agent_attach,
            agent::materials::agent_document,
            agent::materials::agent_page_ocr,
            agent::materials::agent_latex,
            agent::agent_send,
            agent::agent_running,
            agent::agent_stop,
            agent::agent_compact,
            agent::agent_provider_balance,
            agent::agent_speed_get,
            agent::agent_context_breakdown,
            agent::agent_host_result,
            agent::agent_skills,
            agent::agent_skills_effective,
            agent::agent_skill_read,
            agent::agent_skill_save,
            agent::agent_skill_delete,
            agent::agent_skill_set_enabled,
            agent::agent_skill_import,
            agent::agent_skills_dir,
            agent::agent_slash_list,
            agent::agent_slash_dir,
            agent::agent_slash_save,
            agent::agent_slash_delete,
            agent::schedule::agent_schedule_add,
            agent::schedule::agent_schedule_list,
            agent::schedule::agent_schedule_cancel,
            agent::pricing::agent_pricing_calendar,
            // ── 三层上下文：内置指令 / 技能（全局·工作区） / 指导文件 / 工具开关 / 骨架 ──
            agent::agent_tools_list,
            agent::agent_tool_set,
            agent::agent_tools_bulk_set,
            agent::agent_guidance_get,
            agent::agent_guidance_set,
            agent::agent_skills_workspace,
            agent::agent_skill_convert,
            agent::agent_skill_archive,
            agent::agent_skill_archive_restore,
            agent::agent_skill_archive_delete,
            agent::agent_migrate_always_skills,
            agent::agent_tools,
            agent::agent_workspaces,
            agent::agent_workspace_new,
            agent::agent_workspace_delete,
            agent::agent_workspace_rename,
            agent::agent_workspace_write,
            agent::agent_workspace_read,
            wave::inspector_wave,
            agent::terminal::inspector_shell,
            agent::inspector::inspector_file,
            agent::inspector::inspector_serial,
            agent::inspector::inspector_run,
            agent::inspector::inspector_stop,
            agent::inspector::inspector_diff,
            agent::browser_open_external,
            agent::mcp_list,
            agent::mcp_save,
            agent::mcp_delete,
            agent::mcp_test,
            agent::mcp_call,
            agent::mcp_tools,
            agent::mcp_path_hint,
            window_set_zoom,
            debug::debug_gdb_start,
            debug::debug_gdb_stop,
            debug::debug_gdb_cmd,
            debug::debug_server_start,
            debug::debug_server_stop,
            debug::debug_status,
            runtime_graph::runtime_analyzer_status,
            runtime_graph::runtime_prepare,
            runtime_graph::runtime_analyze,
            runtime_graph::runtime_stop,
            text_diff::compare_texts
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(pool) = app.try_state::<Arc<MainLinks>>() {
                    pool.timers.shutdown();
                }
                logic::shutdown();
                agent::terminal::shutdown();
                agent::mcp::shutdown_all();
                runtime_graph::cleanup();
                process_guard::cleanup_all();
            }
        });
}
