//! 安卓（ADB）页的后端：设备列表 / shell / 推拉文件 / 装 APK / 投屏（抓屏轮询）/ 反向控制。
//!
//! 设计要点：
//!   · adb 和 scrcpy 都当**外部程序**用（跟 ssh / ffmpeg 一个路子）：装不装、装哪儿由用户决定，
//!     我们只负责找、调、把输出画出来；「环境配置」页有一键安装；
//!   · 投屏走 `adb exec-out screencap -p`（PNG）轮询 → 解码 → 缩放 → JPEG → 界面显示。
//!     为什么不用 scrcpy 内嵌：scrcpy 的解码在它自己的 SDL 窗口里，塞不进 WebView；
//!     所以这里给两条路 —— 内置轮询投屏（能点在画面上反向控制）+ 一键起 scrcpy（独立窗口、更丝滑）；
//!   · `exec-out` 是二进制安全的（`shell` 会把 \n 变成 \r\n，PNG 就烂了），所以抓屏必须用它。

use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::env_setup;

const ADB_EXTRA: &str = "%ENVDIR%\\adb;%ENVDIR%;%LOCALAPPDATA%\\Android\\Sdk\\platform-tools;%USERPROFILE%\\platform-tools;%USERPROFILE%\\AppData\\Local\\Android\\Sdk\\platform-tools;C:\\platform-tools;D:\\platform-tools;C:\\Android\\platform-tools;D:\\Android\\platform-tools;E:\\platform-tools";
const SCRCPY_EXTRA: &str = "%ENVDIR%\\scrcpy;%ENVDIR%;%USERPROFILE%\\scrcpy;%LOCALAPPDATA%\\scrcpy;C:\\scrcpy;D:\\scrcpy;E:\\scrcpy";

pub fn find_adb() -> Option<std::path::PathBuf> {
    env_setup::find_tool("adb.exe", ADB_EXTRA)
}

pub fn find_scrcpy() -> Option<std::path::PathBuf> {
    env_setup::find_tool("scrcpy.exe", SCRCPY_EXTRA)
}

fn adb_path() -> Result<std::path::PathBuf, String> {
    find_adb().ok_or_else(|| {
        "没找到 adb.exe。到「环境配置 → Android Platform Tools（adb）」点一键安装，或者把解压好的 platform-tools 目录加到 PATH".to_string()
    })
}

/// 跑一条 adb 命令，拿 (退出码, stdout, stderr)
fn adb_run(args: &[&str], timeout_ms: u64) -> Result<(i32, String, String), String> {
    let exe = adb_path()?;
    let mut c = std::process::Command::new(exe);
    c.args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = crate::process_guard::spawn(&mut c).map_err(|e| format!("起 adb 失败: {e}"))?;
    // 简单超时：到点就杀（adb 自己也有超时，但 server 卡死时得有人管）
    let t0 = Instant::now();
    let out = child.stdout.take();
    let err = child.stderr.take();
    let h1 = out.map(|mut s| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = s.by_ref().take(16 * 1024 * 1024 + 1).read_to_end(&mut b);
            b
        })
    });
    let h2 = err.map(|mut s| {
        std::thread::spawn(move || {
            let mut b = Vec::new();
            let _ = s.by_ref().take(16 * 1024 * 1024 + 1).read_to_end(&mut b);
            b
        })
    });
    let code = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(st) => break st.code().unwrap_or(-1),
            None => {
                if t0.elapsed().as_millis() as u64 > timeout_ms {
                    crate::process_guard::terminate_tree(&mut child);
                    // Arguments can contain a pairing code or private shell input.
                    return Err(format!("adb 命令超时（{timeout_ms} ms）"));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    };
    let so = h1.and_then(|h| h.join().ok()).unwrap_or_default();
    let se = h2.and_then(|h| h.join().ok()).unwrap_or_default();
    if so.len() > 16 * 1024 * 1024 || se.len() > 16 * 1024 * 1024 {
        return Err("ADB 输出超过 16 MiB，请缩小范围".into());
    }
    Ok((code, String::from_utf8_lossy(&so).to_string(), String::from_utf8_lossy(&se).to_string()))
}

pub(crate) mod files;
use files::Action;

fn device_serial(serial: &str) -> Result<&str, String> {
    let serial = serial.trim();
    if serial.is_empty()
        || serial.starts_with('-')
        || serial.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("请先明确选择设备序列号".into());
    }
    Ok(serial)
}

fn sdev(serial: &str) -> Result<Vec<String>, String> {
    Ok(vec!["-s".into(), device_serial(serial)?.into()])
}

const ADB_PROBE_TIMEOUT: Duration = Duration::from_secs(3);

fn classify_version(code: i32, output: &str) -> (&'static str, String) {
    if code != 0 {
        return ("version_failed", String::new());
    }
    for line in output.lines().map(str::trim) {
        if let Some(version) = line.strip_prefix("Android Debug Bridge version ") {
            let mut parts = version.split('.');
            if (0..3).all(|_| parts.next().is_some_and(|part| {
                !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())
            })) && parts.next().is_none() {
                return ("ready", line.into());
            }
        }
    }
    ("invalid_version", String::new())
}

fn probe_version(path: &std::path::Path) -> (&'static str, String) {
    let started = Instant::now();
    match crate::device_command::run_status(
        std::process::Command::new(path).arg("version"),
        "adb version", ADB_PROBE_TIMEOUT, 64 * 1024, None, || false,
    ) {
        Ok((code, output)) => classify_version(code, &output.stdout),
        Err(err) if err.kind() == std::io::ErrorKind::TimedOut
            || started.elapsed() >= ADB_PROBE_TIMEOUT => ("timeout", String::new()),
        Err(_) => ("launch_failed", String::new()),
    }
}

fn adb_probe(
    path: Option<std::path::PathBuf>,
    scrcpy: Option<std::path::PathBuf>,
    probe: impl FnOnce(&std::path::Path) -> (&'static str, String),
) -> Value {
    let (reason, version) = match path.as_deref() {
        Some(exe) => probe(exe),
        None => ("missing", String::new()),
    };
    json!({
        "ok": reason == "ready",
        "reason": reason,
        "path": path.unwrap_or_default().to_string_lossy(),
        "version": version,
        "scrcpy": scrcpy.map(|p| p.to_string_lossy().into_owned()),
    })
}

/// Discovery and process startup can block even for a missing or broken SDK.
/// Never start the adb server or enumerate devices during this probe.
#[tauri::command]
pub async fn adb_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| adb_probe(find_adb(), find_scrcpy(), probe_version))
        .await
        .map_err(|e| format!("ADB 检测失败：{e}"))
}

#[cfg(test)]
mod probe_tests {
    use super::*;

    #[test]
    fn executable_presence_is_not_a_successful_probe() {
        let banner = "Android Debug Bridge version 1.0.41";
        let missing = adb_probe(None, Some("scrcpy.exe".into()), |_| panic!("no executable"));
        assert_eq!(missing["reason"], "missing");
        assert_eq!(missing["scrcpy"], "scrcpy.exe");
        for (code, out, expected) in [
            (1, banner, "version_failed"),
            (0, "", "invalid_version"),
            (0, "Android Debug Bridge version broken", "invalid_version"),
            (0, "noise\r\nAndroid Debug Bridge version 1.0.41\r\nVersion 35", "ready"),
        ] {
            let s = adb_probe(Some("设备/adb.exe".into()), None, |_| classify_version(code, out));
            assert_eq!(s["reason"], expected);
            assert_eq!(s["ok"], expected == "ready");
            assert_eq!(s["path"], "设备/adb.exe");
            assert!(s["scrcpy"].is_null());
        }
        for reason in ["timeout", "launch_failed"] {
            let s = adb_probe(Some("adb.exe".into()), None, |_| (reason, String::new()));
            assert_eq!(s["ok"], false);
            assert_eq!(s["reason"], reason);
        }
    }
}

/// 列设备（`adb devices -l` 解析成结构）
#[tauri::command]
pub fn adb_devices() -> Result<Vec<Value>, String> {
    let (code, out, err) = adb_run(&["devices", "-l"], 15_000)?;
    parse_devices(code, &out, &err)
}

fn parse_devices(code: i32, out: &str, err: &str) -> Result<Vec<Value>, String> {
    if code != 0 {
        return Err(format!("adb devices 失败 ({code})：{} {}", err.trim(), out.trim()));
    }
    let mut list = Vec::new();
    for line in out.lines().skip(1) {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut it = line.split_whitespace();
        let serial = it.next().unwrap_or("").to_string();
        let state = it.next().unwrap_or("").to_string();
        let mut model = String::new();
        let mut product = String::new();
        let mut device = String::new();
        let mut transport = String::new();
        for kv in it {
            if let Some((k, v)) = kv.split_once(':') {
                match k {
                    "model" => model = v.replace('_', " "),
                    "product" => product = v.to_string(),
                    "device" => device = v.to_string(),
                    "transport_id" => transport = v.to_string(),
                    _ => {}
                }
            }
        }
        list.push(json!({
            "serial": serial, "state": state, "model": model, "product": product,
            "device": device, "transport": transport,
        }));
    }
    if list.is_empty() && !err.trim().is_empty() {
        return Err(err.trim().to_string());
    }
    Ok(list)
}

/// 把 "IP" / "IP:端口" 拼成 adb 要的 target（默认 5555）
fn adb_target(host: &str, port: Option<u16>, def_port: u16) -> Result<String, String> {
    let h = host.trim();
    let invalid = "设备端口必须是 1 到 65535 的整数";
    if h.is_empty() || h.starts_with('-') || h.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("要填有效的设备地址（IP 或 IP:端口）".into());
    }
    if port == Some(0) {
        return Err(invalid.into());
    }
    let (address, embedded) = if h.starts_with('[') {
        let (ip, rest) = h.split_once(']').ok_or("IPv6 地址缺少右方括号")?;
        ip[1..]
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| "IPv6 地址无效")?;
        let suffix = if rest.is_empty() {
            None
        } else {
            Some(rest.strip_prefix(':').ok_or(invalid)?)
        };
        (format!("{ip}]"), suffix)
    } else if h.parse::<std::net::Ipv6Addr>().is_ok() {
        (format!("[{h}]"), None)
    } else if let Some((name, suffix)) = h.split_once(':') {
        if name.is_empty() {
            return Err("设备地址为空".into());
        }
        (name.to_string(), Some(suffix))
    } else {
        (h.to_string(), None)
    };
    let selected = if let Some(raw) = embedded {
        if !raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid.into());
        }
        raw.parse::<u16>().map_err(|_| invalid)?
    } else {
        port.unwrap_or(def_port)
    };
    if selected == 0 {
        return Err(invalid.into());
    }
    Ok(format!("{address}:{selected}"))
}

fn device_state_for_serial(devices_output: &str, serial: &str) -> Option<String> {
    devices_output.lines().skip(1).find_map(|line| {
        let mut parts = line.split_whitespace();
        (parts.next() == Some(serial)).then(|| parts.next().unwrap_or("unknown").to_string())
    })
}

/// 无线调试列表（Android 11+ 的 `adb mdns services`）：配对/连接前先看这个
#[tauri::command]
pub fn adb_mdns() -> Result<Value, String> {
    let (code, out, err) = adb_run(&["mdns", "services"], 15_000)?;
    mdns_result(code, &out, &err)
}

fn mdns_result(code: i32, out: &str, err: &str) -> Result<Value, String> {
    if code != 0 || (out.trim().is_empty() && !err.trim().is_empty()) {
        let detail: String = err.trim().chars().take(400).collect();
        return Err(format!("adb mDNS 发现设备失败（退出码 {code}） {detail}")
            .trim_end()
            .to_string());
    }
    let list: Vec<String> = out
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.to_lowercase().starts_with("list of discovered"))
        .map(|l| l.to_string())
        .collect();
    Ok(json!({ "raw": out.trim(), "list": list }))
}

/// 连一台（已配对的）无线调试设备：`adb connect IP[:端口]`，默认 5555
#[tauri::command]
pub fn adb_connect(host: String, port: Option<u16>) -> Result<Value, String> {
    let target = adb_target(&host, port, 5555)?;
    let (code, out, err) = adb_run(&["connect", &target], 30_000)?;
    let text = format!("{}{}", out.trim(), err.trim());
    let low = text.to_lowercase();
    // adb 的"失败"并不总体现在退出码上：得看词
    let bad = ["failed", "cannot", "refused", "unable", "no route", "timed out"]
        .iter()
        .any(|k| low.contains(k));
    if code != 0 || bad {
        return Err(format!(
            "连 {target} 失败：{text}\n（Android 11+ 的无线调试要先在设备上打开「无线调试」，\
             用设备上显示的配对码在这里先配对；配对端口和连接端口不是同一个）"
        ));
    }
    let mut state = String::new();
    for _ in 0..10 {
        if let Ok((0, devices, _)) = adb_run(&["devices"], 8_000) {
            state = device_state_for_serial(&devices, &target).unwrap_or_default();
            if state == "device" {
                break;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    if state != "device" {
        return Err(format!(
            "已连接 {target}，但设备状态是 {}；请在手机上确认无线调试授权后重试",
            if state.is_empty() { "未出现" } else { state.as_str() }
        ));
    }
    Ok(json!({ "target": target, "code": code, "text": text, "state": state }))
}

/// 配对新设备（Android 11+）：`adb pair IP:配对端口 配对码`
#[tauri::command]
pub fn adb_pair(host: String, port: Option<u16>, code: String) -> Result<Value, String> {
    let target = adb_target(&host, port, 0)?;
    validate_pairing_code(&code)?;
    let (exit, out, err) = adb_run(&["pair", &target, &code], 60_000)?;
    pair_result(&target, exit, &out, &err)
}

fn validate_pairing_code(code: &str) -> Result<(), String> {
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("配对码必须恰好为 6 位半角数字".into());
    }
    Ok(())
}

fn pair_result(target: &str, exit: i32, out: &str, err: &str) -> Result<Value, String> {
    let confirmed = out.lines().chain(err.lines()).any(|line| {
        let line = line.trim().to_ascii_lowercase();
        line == "successfully paired" || line.starts_with("successfully paired to ")
    });
    // Neither stream is safe to return; adb may echo its command line.
    if exit != 0 || !confirmed || adb_failure(out) || adb_failure(err) {
        return Err(format!(
            "配对 {target} 未成功（退出码 {exit}），请核对配对端口、配对码和设备状态"
        ));
    }
    Ok(json!({"target":target,"code":exit,"text":"配对成功"}))
}

fn adb_failure(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    [
        "failure",
        "failed",
        "cannot ",
        "can't ",
        "could not",
        "unable to",
        "denied",
        "unauthorized",
        "not found",
        "not connected",
        "offline",
        "no devices",
        "unknown command",
        "unknown package",
        "exception",
        "invalid argument",
        "refused",
        "error:",
        "error ",
        "more than one device",
        "no such device",
        "usage: input",
    ]
    .iter()
    .any(|word| lower.contains(word))
        || lower.lines().any(|line| line.trim() == "error")
}

fn checked_adb(op: &str, code: i32, out: &str, err: &str) -> Result<String, String> {
    let text = [out.trim(), err.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let confirmed = match op {
        "install" | "uninstall" => text
            .lines()
            .any(|s| s.trim().eq_ignore_ascii_case("success")),
        "disconnect" => text
            .lines()
            .any(|s| s.trim().to_ascii_lowercase().starts_with("disconnected ")),
        "input" => true, // input normally succeeds without output
        _ => false,
    };
    if code != 0 || !confirmed || adb_failure(&text) {
        return Err(format!(
            "adb {op} 未成功（退出码 {code}） {}",
            text.chars().take(600).collect::<String>()
        ));
    }
    Ok(text)
}

/// 断开一台无线调试设备：`adb disconnect IP[:端口]`
#[tauri::command]
pub fn adb_disconnect(host: String, port: Option<u16>) -> Result<Value, String> {
    let target = adb_target(&host, port, 5555)?;
    let (code, out, err) = adb_run(&["disconnect", &target], 20_000)?;
    let text = checked_adb("disconnect", code, &out, &err)?;
    Ok(json!({ "target": target, "code": code, "text": text }))
}

/// 跑一条 shell 命令（点一次跑一条，不是长连接）
#[tauri::command]
pub fn adb_shell(serial: String, cmd: String, timeout_ms: Option<u64>) -> Result<Value, String> {
    let mut args = sdev(&serial)?;
    args.push("shell".into());
    args.push(cmd.clone());
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, timeout_ms.unwrap_or(20_000))?;
    Ok(json!({ "code": code, "stdout": out, "stderr": err }))
}

/// 本机 → 设备
#[tauri::command]
pub fn adb_push(serial: String, local: String, remote: String) -> Result<Value, String> {
    let args = files::arguments(&serial, Action::Push(&local, &remote))?;
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, 10 * 60_000)?;
    if code != 0 {
        return Err(format!("{}{}", out.trim(), err.trim()));
    }
    Ok(json!({ "code": code, "text": out.trim() }))
}

/// 设备 → 本机
#[tauri::command]
pub fn adb_pull(serial: String, remote: String, save_to: String) -> Result<Value, String> {
    let args = files::arguments(&serial, Action::Pull(&remote, &save_to))?;
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, 10 * 60_000)?;
    if code != 0 {
        return Err(format!("{}{}", out.trim(), err.trim()));
    }
    let size = std::fs::metadata(&save_to).map(|m| m.len()).unwrap_or(0);
    Ok(json!({ "code": code, "text": out.trim(), "bytes": size }))
}

/// 装 APK
#[tauri::command]
pub fn adb_install(serial: String, apk: String, reinstall: Option<bool>) -> Result<Value, String> {
    let args = files::arguments(&serial, Action::Install(&apk, reinstall.unwrap_or(false)))?;
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, 5 * 60_000)?;
    let text = checked_adb("install", code, &out, &err)?;
    Ok(json!({ "code": code, "text": text, "ok": true }))
}

/// 卸 App
#[tauri::command]
pub fn adb_uninstall(serial: String, pkg: String) -> Result<Value, String> {
    let args = files::arguments(&serial, Action::Uninstall(&pkg))?;
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, 120_000)?;
    let text = checked_adb("uninstall", code, &out, &err)?;
    Ok(json!({ "code": code, "text": text }))
}

/// 装没装某个包 / 列出第三方包（简版包管理）
#[tauri::command]
pub fn adb_packages(serial: String, filter: Option<String>) -> Result<Vec<String>, String> {
    let mut args = sdev(&serial)?;
    args.extend(["shell".into(), "pm list packages -3".into()]);
    let a: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a, 30_000)?;
    if code != 0 { return Err(format!("读取应用列表失败 ({code}) {}", err.trim())); }
    let f = filter.unwrap_or_default().to_lowercase();
    let mut v: Vec<String> = out
        .lines()
        .filter_map(|l| l.trim().strip_prefix("package:"))
        .map(|s| s.trim().to_string())
        .filter(|s| files::package_name(s))
        .filter(|s| f.is_empty() || s.to_lowercase().contains(&f))
        .collect();
    v.sort();
    v.dedup();
    if v.is_empty() && !err.trim().is_empty() {
        return Err(err.trim().to_string());
    }
    Ok(v)
}

/* ───────────────────── 投屏：screencap 轮询 → JPEG ───────────────────── */

static MIR_STOP: LazyLock<Mutex<Option<Arc<AtomicBool>>>> = LazyLock::new(|| Mutex::new(None));
static MIR_SESSION: AtomicU64 = AtomicU64::new(0);

fn wait_capture(
    timeout: Duration,
    stop: Option<&AtomicBool>,
    mut finished: impl FnMut() -> Result<bool, String>,
) -> Result<(), String> {
    let start = Instant::now();
    loop {
        if stop.is_some_and(|flag| flag.load(Ordering::Acquire)) {
            return Err("投屏已停止".into());
        }
        if start.elapsed() >= timeout {
            return Err("截图超时，请检查设备连接".into());
        }
        if finished()? {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn capture_pipe(r: impl Read, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    r.take(limit + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "ADB 输出超过大小限制",
        ));
    }
    Ok(buf)
}

fn read_capture(
    mut child: std::process::Child,
    timeout: Duration,
    stop: Option<&AtomicBool>,
) -> Result<Vec<u8>, String> {
    // Each pipe can block independently, including after the other reaches EOF.
    // Never wait on a pipe reader until it and the child have both finished.
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        crate::process_guard::terminate_tree(&mut child);
        return Err("拿不到 adb 输出".into());
    };
    let out = std::thread::spawn(move || capture_pipe(stdout, 64 * 1024 * 1024));
    let err = std::thread::spawn(move || capture_pipe(stderr, 64 * 1024));
    let mut status = None;
    let result = wait_capture(timeout, stop, || {
        if status.is_none() {
            status = child
                .try_wait()
                .map_err(|e| format!("等待 adb 失败: {e}"))?;
        }
        Ok(status.is_some() && out.is_finished() && err.is_finished())
    });
    if let Err(reason) = result {
        if status.is_none() {
            crate::process_guard::terminate_tree(&mut child);
        }
        return Err(reason);
    }
    let png = out
        .join()
        .map_err(|_| "截图读取线程异常")?
        .map_err(|e| format!("读截图失败: {e}"))?;
    let error = err
        .join()
        .map_err(|_| "截图错误读取线程异常")?
        .map_err(|e| format!("读 adb 错误输出失败: {e}"))?;
    if !status.is_some_and(|s| s.success()) || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(format!(
            "截图失败，未收到有效 PNG。{}",
            String::from_utf8_lossy(&error).trim()
        ));
    }
    Ok(png)
}

fn replace_mirror(active: &mut Option<Arc<AtomicBool>>, stop: Arc<AtomicBool>) {
    if let Some(previous) = active.replace(stop) {
        previous.store(true, Ordering::Release);
    }
}

#[cfg(windows)]
fn begin_mirror(serial: &str) -> Result<(u64, Arc<AtomicBool>), String> {
    device_serial(serial)?;
    let stop = Arc::new(AtomicBool::new(false));
    let session = {
        let mut active = MIR_STOP.lock().expect("mirror mutex");
        replace_mirror(&mut active, stop.clone());
        MIR_SESSION.fetch_add(1, Ordering::Relaxed) + 1
    };
    Ok((session, stop))
}

#[cfg(windows)]
fn probe_mirror(serial: &str, stop: Arc<AtomicBool>) -> Result<(), String> {
    // Register before the probe so stop or another start also cancels a
    // pending probe. A late failure cannot clear the new owner's flag.
    if let Err(e) = screencap(serial, 20_000, Some(&stop)) {
        let mut active = MIR_STOP.lock().expect("mirror mutex");
        if active.as_ref().is_some_and(|s| Arc::ptr_eq(s, &stop)) {
            active.take();
        }
        return Err(e);
    }
    if stop.load(Ordering::Acquire) {
        return Err("投屏已停止".into());
    }
    Ok(())
}

/// 抓一帧（PNG 字节）
fn screencap(serial: &str, timeout_ms: u64, stop: Option<&AtomicBool>) -> Result<Vec<u8>, String> {
    let mut args = sdev(serial)?;
    let exe = adb_path()?;
    let mut c = std::process::Command::new(exe);
    args.extend(["exec-out".into(), "screencap -p".into()]);
    c.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let child = crate::process_guard::spawn(&mut c).map_err(|e| format!("起 adb 失败: {e}"))?;
    read_capture(child, Duration::from_millis(timeout_ms), stop)
}

/// 抓一帧存成 PNG（另存为…）
#[tauri::command]
pub fn adb_screenshot(serial: String, save_to: String) -> Result<Value, String> {
    let png = screencap(&serial, 20_000, None)?;
    std::fs::write(&save_to, &png).map_err(|e| format!("写 {} 失败: {e}", save_to))?;
    Ok(json!({ "bytes": png.len(), "path": save_to }))
}

#[cfg(windows)]
#[tauri::command]
pub async fn adb_mirror_start(
    app: AppHandle,
    serial: String,
    fps: u32,
    quality: u8,
    scale: f32,
) -> Result<u64, String> {
    let (session, stop) = begin_mirror(&serial)?;
    let probe_stop = stop.clone();
    let probe_serial = serial.clone();
    tauri::async_runtime::spawn_blocking(move || probe_mirror(&probe_serial, probe_stop))
        .await
        .map_err(|e| format!("投屏首帧任务失败：{e}"))??;
    let app2 = app.clone();
    let fps = fps.clamp(1, 30);
    let frame_ms = (1000 / fps.max(1)) as u64;
    let quality = quality.clamp(20, 95);
    let scale = if scale <= 0.0 {
        1.0
    } else {
        scale.clamp(0.1, 1.0)
    };
    std::thread::spawn(move || {
        loop {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let t0 = Instant::now();
            match screencap(&serial, 20_000, Some(&stop)) {
                _ if stop.load(Ordering::Acquire) => break,
                Ok(png) => {
                    let img = image::load_from_memory_with_format(&png, image::ImageFormat::Png);
                    match img {
                        Ok(img) => {
                            let full = img.to_rgb8();
                            let (fw, fh) = full.dimensions();
                            let w = (((fw as f32) * scale) as u32).max(1);
                            let h = (((fh as f32) * scale) as u32).max(1);
                            let rgb = if (w, h) == (fw, fh) {
                                full
                            } else {
                                image::imageops::resize(
                                    &full,
                                    w,
                                    h,
                                    image::imageops::FilterType::Triangle,
                                )
                            };
                            let mut buf: Vec<u8> = Vec::with_capacity(256 * 1024);
                            use image::ImageEncoder;
                            let ok = image::codecs::jpeg::JpegEncoder::new_with_quality(
                                &mut buf, quality,
                            )
                            .write_image(rgb.as_raw(), w, h, image::ColorType::Rgb8.into())
                            .is_ok();
                            if ok && !stop.load(Ordering::Acquire) {
                                let _ = app2.emit(
                                    "adb://frame",
                                    json!({
                                        "session": session, "w": w, "h": h, "srcW": fw, "srcH": fh,
                                        "bytes": buf.len(), "data": crate::upgrade::b64_encode(&buf),
                                    }),
                                );
                            }
                        }
                        Err(_) if stop.load(Ordering::Acquire) => break,
                        Err(e) => {
                            let _ = app2.emit(
                                "adb://error",
                                json!({ "session": session, "msg": format!("解码 PNG 失败: {e}") }),
                            );
                        }
                    }
                }
                Err(e) => {
                    let _ = app2.emit("adb://error", json!({ "session": session, "msg": e }));
                    std::thread::sleep(Duration::from_millis(600));
                }
            }
            let used = t0.elapsed().as_millis() as u64;
            if used < frame_ms {
                std::thread::sleep(Duration::from_millis(frame_ms - used));
            }
        }
        let _ = app2.emit("adb://stopped", json!({ "session": session }));
    });
    Ok(session)
}

#[cfg(not(windows))]
#[tauri::command]
pub fn adb_mirror_start(_app: AppHandle, _serial: String, _fps: u32, _quality: u8, _scale: f32) -> Result<u64, String> {
    Err("投屏解码用的是 image crate，这个平台没编进去".into())
}

#[tauri::command]
pub fn adb_mirror_stop() {
    if let Some(s) = MIR_STOP.lock().expect("mirror mutex").take() {
        s.store(true, Ordering::Release);
    }
}

/* ───────────────────── 反向控制（点在画面上） ───────────────────── */

fn sh_quote(s: &str) -> String {
    // adb shell 里那一层 shell 的引号：用单引号包起来，内部的单引号按 shell 规矩转义
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn adb_key(value: &str) -> Result<String, String> {
    if (1..=3).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(value.to_owned());
    }
    let name = value.strip_prefix("KEYCODE_").unwrap_or(value);
    if matches!(
        name,
        "BACK"
            | "HOME"
            | "APP_SWITCH"
            | "POWER"
            | "VOLUME_UP"
            | "VOLUME_DOWN"
            | "VOLUME_MUTE"
            | "ENTER"
            | "DEL"
            | "FORWARD_DEL"
            | "SPACE"
            | "TAB"
            | "MENU"
            | "ESCAPE"
            | "DPAD_UP"
            | "DPAD_DOWN"
            | "DPAD_LEFT"
            | "DPAD_RIGHT"
            | "DPAD_CENTER"
            | "CAMERA"
            | "SEARCH"
            | "WAKEUP"
            | "SLEEP"
            | "MEDIA_PLAY_PAUSE"
            | "MEDIA_NEXT"
            | "MEDIA_PREVIOUS"
            | "MEDIA_STOP"
    ) || (name.len() == 1 && name.as_bytes()[0].is_ascii_uppercase())
    {
        return Ok(format!("KEYCODE_{name}"));
    }
    Err("请使用已支持的 Android 按键名或 1 至 3 位数字键码".into())
}

/// 触摸 / 按键：点在投屏画面上就是它。
/// kind: tap | swipe | key | text
#[tauri::command]
pub fn adb_input(
    serial: String,
    kind: String,
    a: Option<f64>,
    b: Option<f64>,
    c: Option<f64>,
    d: Option<f64>,
    text: Option<String>,
    duration: Option<u64>,
) -> Result<Value, String> {
    let cmd = match kind.as_str() {
        "tap" => format!(
            "input tap {} {}",
            a.unwrap_or(0.0) as i64,
            b.unwrap_or(0.0) as i64
        ),
        "swipe" => format!(
            "input swipe {} {} {} {} {}",
            a.unwrap_or(0.0) as i64,
            b.unwrap_or(0.0) as i64,
            c.unwrap_or(0.0) as i64,
            d.unwrap_or(0.0) as i64,
            duration.unwrap_or(200)
        ),
        "key" => format!("input keyevent {}", adb_key(text.as_deref().unwrap_or(""))?),
        "text" => {
            // 空格在 input text 里要写成 %s，其余特殊字符让 shell 别解释
            let t = text.unwrap_or_default().replace(' ', "%s");
            format!("input text {}", sh_quote(&t))
        }
        other => {
            return Err(format!(
                "不认识的输入类型：{other}（tap / swipe / key / text）"
            ))
        }
    };
    let mut args = sdev(&serial)?;
    args.push("shell".into());
    args.push(cmd.clone());
    let a2: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let (code, out, err) = adb_run(&a2, 15_000)?;
    checked_adb("input", code, &out, &err)?;
    Ok(json!({ "code": code, "cmd": cmd, "stdout": out, "stderr": err }))
}

/* ───────────────────── scrcpy（独立窗口，外部程序） ───────────────────── */

static SCRCPY: LazyLock<Mutex<Option<std::process::Child>>> = LazyLock::new(|| Mutex::new(None));

fn monitor_scrcpy(mut pipe: impl Read + Send + 'static, failed: Arc<AtomicBool>) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 2048];
        let mut tail = Vec::new();
        while let Ok(n) = pipe.read(&mut buf) {
            if n == 0 {
                break;
            }
            tail.extend_from_slice(&buf[..n]);
            if adb_failure(&String::from_utf8_lossy(&tail)) {
                failed.store(true, Ordering::Release);
            }
            let keep = tail.len().saturating_sub(128);
            tail.drain(..keep);
        }
    });
}

fn probe_scrcpy(
    duration: Duration,
    mut probe: impl FnMut() -> Result<Option<i32>, String>,
    failed: &AtomicBool,
) -> Result<(), String> {
    let start = Instant::now();
    loop {
        if let Some(code) = probe()? {
            return Err(format!(
                "scrcpy 启动后立即退出（退出码 {code}），请检查设备和启动参数"
            ));
        }
        if failed.load(Ordering::Acquire) {
            return Err("scrcpy 报告启动错误，请检查设备连接和授权".into());
        }
        if start.elapsed() >= duration {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

// Keep Windows paths intact. Backslashes only escape double quotes in
// pairs according to the Windows argv convention. No shell expansion.
fn scrcpy_args(input: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut arg = String::new();
    let mut quoted = false;
    let mut active = false;
    let mut slashes = 0;
    for ch in input.chars() {
        if ch == '\\' {
            slashes += 1;
            active = true;
            continue;
        }
        let count = if ch == '"' { slashes / 2 } else { slashes };
        arg.extend(std::iter::repeat_n('\\', count));
        if ch == '"' {
            if slashes % 2 == 0 {
                quoted = !quoted;
            } else {
                arg.push('"');
            }
            active = true;
        } else if !quoted && ch.is_whitespace() {
            if active {
                args.push(std::mem::take(&mut arg));
                active = false;
            }
        } else {
            arg.push(ch);
            active = true;
        }
        slashes = 0;
    }
    if quoted {
        return Err("scrcpy 参数双引号未闭合".into());
    }
    arg.extend(std::iter::repeat_n('\\', slashes));
    if active {
        args.push(arg);
    }
    Ok(args)
}

/// 起 scrcpy（独立窗口）。参数原样透传，方便用户自己加 --max-size / --bit-rate 这些。
#[tauri::command]
pub async fn adb_scrcpy_run(serial: String, args: Option<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || start_scrcpy(serial, args))
        .await
        .map_err(|e| format!("scrcpy 启动任务失败: {e}"))?
}

fn start_scrcpy(serial: String, args: Option<String>) -> Result<Value, String> {
    let selected = sdev(&serial)?;
    let mut active = SCRCPY.lock().expect("scrcpy mutex");
    let exe = find_scrcpy().ok_or_else(|| {
        "没找到 scrcpy.exe。到「环境配置 → scrcpy」点一键安装（或者把 scrcpy 的 zip 丢进 <exe 同目录>\\drivers\\scrcpy\\ 再点一次）".to_string()
    })?;
    let mut c = std::process::Command::new(&exe);
    c.args(selected);
    if let Some(a) = args.filter(|a| !a.trim().is_empty()) {
        c.args(scrcpy_args(&a)?);
    }
    c.stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child =
        crate::process_guard::spawn(&mut c).map_err(|e| format!("起 scrcpy 失败: {e}"))?;
    let failed = Arc::new(AtomicBool::new(false));
    if let Some(pipe) = child.stdout.take() {
        monitor_scrcpy(pipe, failed.clone());
    }
    if let Some(pipe) = child.stderr.take() {
        monitor_scrcpy(pipe, failed.clone());
    }
    let pid = child.id();
    let previous = active.replace(child);
    drop(active);
    if let Some(mut child) = previous {
        if !matches!(child.try_wait(), Ok(Some(_))) {
            crate::process_guard::terminate_tree(&mut child);
        }
    }
    let result = probe_scrcpy(
        Duration::from_millis(750),
        || {
            let mut active = SCRCPY.lock().expect("scrcpy mutex");
            let child = active
                .as_mut()
                .filter(|c| c.id() == pid)
                .ok_or("scrcpy 已停止或被替换")?;
            child
                .try_wait()
                .map(|s| s.map(|s| s.code().unwrap_or(-1)))
                .map_err(|e| format!("检查 scrcpy 失败: {e}"))
        },
        &failed,
    );
    if let Err(reason) = result {
        let mut active = SCRCPY.lock().expect("scrcpy mutex");
        if active.as_ref().is_some_and(|c| c.id() == pid) {
            if let Some(mut c) = active.take() {
                if !matches!(c.try_wait(), Ok(Some(_))) {
                    crate::process_guard::terminate_tree(&mut c);
                }
            }
        }
        return Err(reason);
    }
    Ok(json!({ "pid": pid, "exe": exe.to_string_lossy() }))
}

#[tauri::command]
pub fn adb_scrcpy_stop() {
    let current = SCRCPY.lock().expect("scrcpy mutex").take();
    if let Some(mut child) = current {
        if !matches!(child.try_wait(), Ok(Some(_))) {
            crate::process_guard::terminate_tree(&mut child);
        }
    }
}

#[tauri::command]
pub fn adb_scrcpy_state() -> Value {
    let mut g = SCRCPY.lock().expect("scrcpy mutex");
    let running = match g.as_mut() {
        Some(c) => matches!(c.try_wait(), Ok(None)),
        None => false,
    };
    json!({ "running": running, "path": find_scrcpy().map(|p| p.to_string_lossy().to_string()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SERVICE: &str = "adb-device _adb-tls-pairing._tcp 192.0.2.1:37001";

    #[test]
    fn mdns_rejects_nonzero_exit_even_with_valid_service() {
        let err = mdns_result(1, SERVICE, "daemon error").unwrap_err();
        assert!(err.contains("退出码 1"));
    }

    #[test]
    fn failed_device_query_never_reports_a_partial_device_list() {
        let text = "List of devices attached\nabc device model:Demo";
        assert!(parse_devices(1, text, "failed").unwrap_err().contains("failed"));
        assert_eq!(parse_devices(0, text, "").unwrap()[0]["serial"], "abc");
    }

    #[test]
    fn mdns_never_lists_stderr_as_a_device() {
        assert!(mdns_result(0, "", SERVICE).is_err());
        assert!(mdns_result(1, "", "daemon unavailable").is_err());
    }

    #[test]
    fn mdns_success_uses_only_stdout_without_the_header() {
        let out = format!("List of discovered mdns services\n{SERVICE}\r\n");
        let result = mdns_result(0, &out, "diagnostic").unwrap();
        assert_eq!(result["list"], json!([SERVICE]));
        assert_eq!(result["raw"], out.trim());
        assert_eq!(mdns_result(0, "", "").unwrap()["list"], json!([]));
    }

    #[test]
    fn wireless_target_rejects_invalid_ports_in_both_forms() {
        for host in [
            "dev:0",
            "dev:",
            "dev:-1",
            "dev:+1",
            "dev:1.5",
            "dev:65536",
            "dev:９９",
            "dev:1:2",
            ":42",
            "[::1]:0",
            "[::1]:65537",
            "[::1]:x",
        ] {
            assert!(adb_target(host, Some(42), 5555).is_err(), "{host}");
        }
        assert!(adb_target("dev", Some(0), 5555).is_err());
        assert!(adb_target("dev", None, 0).is_err());
        assert_eq!(adb_target("dev:1", None, 0).unwrap(), "dev:1");
        assert_eq!(adb_target("dev", Some(65535), 0).unwrap(), "dev:65535");
        assert_eq!(adb_target("[::1]:123", None, 0).unwrap(), "[::1]:123");
        assert_eq!(adb_target("::1", None, 5555).unwrap(), "[::1]:5555");
    }

    #[test]
    fn pairing_requires_six_ascii_digits_clean_exit_and_no_echo() {
        for code in [
            "",
            "12345",
            "1234567",
            "１２３４５６",
            "12345a",
            " 012345",
            "012345 ",
        ] {
            assert!(validate_pairing_code(code).is_err());
        }
        validate_pairing_code("012345").unwrap();
        let success = "Successfully paired to dev:1 [guid=012345]";
        let result = pair_result("dev:1", 0, success, "").unwrap();
        assert!(!result.to_string().contains("012345"));
        for (code, out, err) in [
            (1, success, ""),
            (0, success, "error: 012345"),
            (0, "unsuccessfully paired", ""),
            (0, "", "012345"),
        ] {
            assert!(!pair_result("dev:1", code, out, err)
                .unwrap_err()
                .contains("012345"));
        }
    }

    #[test]
    fn device_actions_never_fall_back_to_default_serial() {
        for serial in ["", "  ", "\t", "-d", "a\nb"] {
            assert!(sdev(serial).is_err());
        }
        assert_eq!(sdev(" dev:5555 ").unwrap(), ["-s", "dev:5555"]);
    }

    #[test]
    fn package_actions_need_explicit_success_and_clean_exit() {
        for op in ["install", "uninstall"] {
            assert!(checked_adb(op, 0, "Running\nSuccess\n", "").is_ok());
            for (code, out, err) in [
                (1, "Success", ""),
                (0, "Success", "Failure [blocked]"),
                (0, "Success", "Error: denied"),
                (0, "", ""),
                (0, "not Success", ""),
            ] {
                assert!(checked_adb(op, code, out, err).is_err());
            }
        }
    }
    #[test]
    fn disconnect_and_input_reject_device_side_errors() {
        assert!(checked_adb("disconnect", 0, "disconnected device:5555", "").is_ok());
        assert!(checked_adb("input", 0, "", "").is_ok());
        for op in ["disconnect", "input"] {
            for (code, out, err) in [
                (1, "", ""),
                (0, "error: device offline", ""),
                (0, "", "SecurityException"),
                (0, "", "no such device"),
                (0, "", "Permission denied"),
            ] {
                assert!(checked_adb(op, code, out, err).is_err());
            }
        }
    }
    #[test]
    fn scrcpy_quotes_preserve_spaces_and_windows_paths() {
        let args = scrcpy_args(r#"--record="D:\my clips\one.mp4" "" "a\"b" --no-audio"#).unwrap();
        assert_eq!(args, [r"--record=D:\my clips\one.mp4", "", "a\"b", "--no-audio"]);
        assert!(scrcpy_args("\"oops").is_err());
    }

    #[test]
    fn scrcpy_fast_exit_and_startup_errors_fail_the_probe() {
        let flag = AtomicBool::new(false);
        let mut n = 0;
        let res = probe_scrcpy(
            Duration::from_secs(1),
            || {
                n += 1;
                Ok((n > 1).then_some(0))
            },
            &flag,
        );
        assert!(res.is_err());
        assert!(probe_scrcpy(Duration::ZERO, || Ok(None), &flag).is_ok());
        flag.store(true, Ordering::Release);
        assert!(probe_scrcpy(Duration::ZERO, || Ok(None), &flag).is_err());
    }

    #[test]
    fn replacement_stops_only_the_previous_mirror() {
        let first = Arc::new(AtomicBool::new(false));
        let second = Arc::new(AtomicBool::new(false));
        let mut current = Some(first.clone());
        replace_mirror(&mut current, second.clone());
        assert!(first.load(Ordering::Acquire));
        assert!(!second.load(Ordering::Acquire));
        assert!(Arc::ptr_eq(current.as_ref().unwrap(), &second));
    }

    #[test]
    fn capture_timeout_does_not_wait_for_a_silent_pipe() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let writer = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let reader = listener.accept().unwrap().0;
        reader
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let blocked = std::thread::spawn(move || capture_pipe(reader, 32));
        let start = Instant::now();
        let result = wait_capture(
            Duration::from_millis(60),
            None,
            || Ok(blocked.is_finished()),
        );
        assert!(result.unwrap_err().contains("超时"));
        assert!(start.elapsed() < Duration::from_secs(2));
        drop(writer);
        blocked.join().unwrap().unwrap();
        let stop = AtomicBool::new(true);
        assert!(wait_capture(Duration::from_secs(3), Some(&stop), || panic!("cancelled")).is_err());
        assert!(capture_pipe(&b"12345"[..], 4).is_err());
        assert_eq!(capture_pipe(&b"1234"[..], 4).unwrap(), b"1234");
    }

    #[test]
    fn key_events_accept_only_one_known_name_or_decimal_code() {
        for key in ["3", "4", "187", "26", "KEYCODE_HOME", "DPAD_LEFT", "A"] {
            assert!(adb_key(key).is_ok());
        }
        for key in [
            "",
            "HOME BACK",
            "4\r",
            "4\n",
            "4;",
            "-1",
            "1234",
            "４",
            "KEYCODE_",
            "UNKNOWN_KEY",
            " HOME",
        ] {
            assert!(adb_key(key).is_err());
        }
    }

    #[test]
    fn shell_quoting_survives_single_quotes() {
        assert_eq!(sh_quote("a b"), "'a b'");
        assert_eq!(sh_quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn connected_state_is_read_from_adb_devices() {
        let output = "List of devices attached\n192.168.1.33:42117\tdevice product:test model:Phone\n";
        assert_eq!(
            device_state_for_serial(output, "192.168.1.33:42117").as_deref(),
            Some("device")
        );
        assert_eq!(
            device_state_for_serial(output, "192.168.1.33:42118").as_deref(),
            None
        );
    }
}
