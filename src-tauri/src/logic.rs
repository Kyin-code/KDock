//! 逻辑分析仪真机采集：调用外部的 `sigrok-cli`。
//!
//! 为什么不自己写 USB：fx2lafw（老款 Saleae Logic / 各种 FX2 分析仪）、saleae-logic16、
//! DSLogic 这一票设备的协议，sigrok 已经维护了十几年。我们复用它的驱动层，只负责
//! 「列设备 → 起一次采集 → 把采样数据交给前端」，换设备不用改代码。
//! 代价是机器上得有 sigrok-cli（「环境配置」页可以一键装）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::env_setup;

static DSVIEW_SEQ: AtomicU64 = AtomicU64::new(1);

/// sigrok-cli 可能在的地方（PATH 之外）
const EXE_EXTRA: &str =
    "C:\\Program Files\\sigrok\\sigrok-cli;C:\\Program Files\\sigrok;D:\\ENV;F:\\ENV;I:\\ENV";

/// 前端一次最多拿多少点（8 通道 × 2000 万点 = 160MB 的 bits，已经够狠了）
const MAX_SAMPLES: u64 = 20_000_000;

/// 设备 id → 总通道数。libsigrok 的 unitsize 按驱动/设备定：
/// fx2lafw 8ch = 1 字节，16ch = 2 字节；DSLogic / saleae-logic16 恒为 2 字节。
static DEV_CHANS: LazyLock<Mutex<HashMap<String, usize>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// 从 `--show` / `--scan` 的 "… with N channels:" 里拿总通道数
fn parse_total_channels(text: &str) -> Option<usize> {
    for line in text.lines() {
        let Some((_, tail)) = line.split_once(" with ") else { continue };
        let Some((num, _)) = tail.split_once(" channels") else { continue };
        if let Ok(n) = num.trim().parse::<usize>() {
            return Some(n);
        }
    }
    None
}

fn total_channels(cli: &Path, id: &str) -> usize {
    if let Ok(g) = DEV_CHANS.lock() {
        if let Some(&n) = g.get(id) {
            return n;
        }
    }
    let (show, _) = run_both(cli, &["-d", id, "--show"]).unwrap_or_default();
    let n = parse_total_channels(&show).unwrap_or(8);
    if let Ok(mut g) = DEV_CHANS.lock() {
        g.insert(id.to_string(), n);
    }
    n
}

fn find_cli() -> Option<PathBuf> {
    env_setup::find_tool("sigrok-cli.exe", EXE_EXTRA)
}

/// DSView 引擎（夜间版 sigrok-cli + DSView 解码器）单独放一份，
/// 不碰 24M 那台设备用的老 sigrok-cli。
fn find_dsview_cli() -> Option<PathBuf> {
    let p = Path::new(&env_setup::env_dir())
        .join("dsview")
        .join("sigrok")
        .join("sigrok-cli.exe");
    p.is_file().then_some(p)
}

fn cli_for(device: &str) -> Option<PathBuf> {
    if device.starts_with("dreamsourcelab-dslogic") {
        if let Some(p) = find_dsview_cli() {
            return Some(p);
        }
    }
    find_cli().or_else(find_dsview_cli)
}

fn no_window(c: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：别闪黑框
    }
}

/// 跑一次 sigrok-cli，拿 (stdout, stderr)。stderr 里会有 "sr: …" 这类设备层警告
/// （典型：LIBUSB_ERROR_ACCESS = 设备被占用 / 需要重新插拔），要原样带回界面。
fn run_both(cli: &Path, args: &[&str]) -> Result<(String, String), String> {
    let mut c = Command::new(cli);
    c.args(args);
    no_window(&mut c);
    let out = c.output().map_err(|e| format!("启动 sigrok-cli 失败：{e}"))?;
    let so = String::from_utf8_lossy(&out.stdout).to_string();
    let se = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() && so.trim().is_empty() && se.trim().is_empty() {
        return Err(format!("sigrok-cli 退出码 {}", out.status.code().unwrap_or(-1)));
    }
    Ok((so, se))
}

fn parse_hz(num: &str, unit: &str) -> Option<u64> {
    let v: f64 = num.parse().ok()?;
    let m = match unit {
        "GHz" => 1e9,
        "MHz" => 1e6,
        "kHz" => 1e3,
        "Hz" => 1.0,
        _ => return None,
    };
    let hz = v * m;
    if hz > 0.0 && hz < 1e12 { Some(hz as u64) } else { None }
}

/// 解析 `--scan` 的输出：
/// `fx2lafw:conn=1.54 - Saleae Logic [S/N: Saleae Logic] with 8 channels: D0 D1 …`
fn parse_devices(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with("The following") || l.starts_with("demo -") {
            continue;
        }
        let Some((id, rest)) = l.split_once(" - ") else { continue };
        let (name, chans) = match rest.rsplit_once(" with ") {
            Some((nm, tail)) => {
                let ch: Vec<String> = tail
                    .split_once(": ")
                    .map(|(_, c)| {
                        c.split_whitespace()
                            .map(|s| s.trim_end_matches([',', '.']).to_string())
                            .filter(|s| !s.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                (nm.to_string(), ch)
            }
            None => (rest.to_string(), Vec::new()),
        };
        out.push(json!({ "id": id, "name": name, "channels": chans }));
    }
    out
}

/// 解析 `--show` 里的采样率表（"20 kHz (current)" …）
fn parse_rates(text: &str) -> Vec<u64> {
    let mut on = false;
    let mut out = Vec::new();
    for line in text.lines() {
        let l = line.trim();
        if !on {
            if l.starts_with("samplerate") && l.contains("supported") {
                on = true;
            }
            continue;
        }
        let mut it = l.split_whitespace();
        let (Some(num), Some(unit)) = (it.next(), it.next()) else { break };
        match parse_hz(num, unit) {
            Some(v) => out.push(v),
            None => break,
        }
    }
    out
}

/// 根据设备总通道数、本次启用通道数、请求点数和实际字节数推断每采样字节数（unitsize）。
/// 关键：16 通道设备只勾 <=8 路时，部分驱动/版本仍按 1 字节/采样输出；此时偶数点数的总字节数
/// 既能被 1 也能被 2 整除，必须先比对 requested*1 / requested*2，不能只靠取模。
fn infer_bps(total_chans: usize, enabled_chans: usize, requested: u64, byte_len: usize) -> Result<usize, String> {
    let default_bps = if total_chans > 8 { 2 } else { 1 };
    if requested > 0 {
        let req = requested as usize;
        if enabled_chans <= 8 && byte_len == req {
            return Ok(1);
        }
        if byte_len == req.saturating_mul(2) {
            return Ok(2);
        }
        if enabled_chans > 8 && byte_len % 2 == 0 {
            return Ok(2);
        }
    }
    if byte_len % default_bps == 0 {
        return Ok(default_bps);
    }
    let alt = if default_bps == 1 { 2 } else { 1 };
    if byte_len % alt == 0 {
        return Ok(alt);
    }
    Err(format!(
        "返回的数据长度不是 {} 字节/采样的整数倍（{} 字节）",
        default_bps, byte_len
    ))
}

fn devices_blocking() -> Result<Value, String> {
    let cli = find_cli().or_else(find_dsview_cli).ok_or_else(|| {
        "没找到 sigrok-cli.exe —— 去「环境配置」页装 sigrok-cli，或者把它的目录加进 PATH。".to_string()
    })?;
    let (scan, scan_err) = run_both(&cli, &["--scan"])?;
    let mut devs = parse_devices(&scan);
    // DSLogic 只在夜间版 sigrok 里；用独立的 DSView 引擎再扫一遍，老设备列表不受影响。
    if let Some(dcli) = find_dsview_cli() {
        if dcli != cli {
            if let Ok((scan2, _)) = run_both(&dcli, &["--scan"]) {
                for d in parse_devices(&scan2) {
                    if !devs.iter().any(|x| x["id"] == d["id"]) {
                        devs.push(d);
                    }
                }
            }
        }
    }
    let mut warnings: Vec<String> = scan_err
        .lines()
        .filter(|l| l.trim().starts_with("sr:"))
        .map(|l| l.trim().to_string())
        .collect();
    for d in devs.iter_mut() {
        let id = d["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() {
            continue;
        }
        let c = cli_for(&id).unwrap_or_else(|| cli.clone());
        let mut show = run_both(&c, &["-d", &id, "--show"]).map(|(o, _)| o).unwrap_or_default();
        let mut rates = parse_rates(&show);
        if rates.is_empty() {
            // 刚插上 / 刚启动时设备可能还没稳定，等一下再问一次
            std::thread::sleep(std::time::Duration::from_millis(400));
            show = run_both(&c, &["-d", &id, "--show"]).map(|(o, _)| o).unwrap_or_default();
            rates = parse_rates(&show);
        }
        if let Some(n) = parse_total_channels(&show) {
            if let Ok(mut g) = DEV_CHANS.lock() {
                g.insert(id.clone(), n);
            }
        }
        d["rates"] = json!(rates);
    }
    warnings.truncate(6);
    Ok(json!({
        "cli": cli.to_string_lossy(),
        "devices": devs,
        "warnings": warnings,
        "raw": scan.lines().take(8).collect::<Vec<_>>().join("\n"),
    }))
}

fn capture_blocking(
    app: &tauri::AppHandle,
    device: &str,
    rate: u64,
    samples: u64,
    channels: &[String],
) -> Result<Value, String> {
    let cli = cli_for(device).ok_or_else(|| {
        "没找到 sigrok-cli.exe —— 去「环境配置」页装 sigrok-cli，或者把它的目录加进 PATH。".to_string()
    })?;
    if device.trim().is_empty() {
        return Err("没有选设备".into());
    }
    if rate == 0 {
        return Err("采样率不能为 0".into());
    }
    if channels.is_empty() {
        return Err("至少要选一个通道".into());
    }
    if channels.len() > 16 {
        return Err("这一版最多支持 16 个通道".into());
    }
    let n = samples.clamp(1, MAX_SAMPLES);
    let ch = channels.join(",");
    // libsigrok 的 binary 输出是驱动给的 unitsize：
    //   fx2lafw 8ch = 1 字节 / 16ch = 2 字节；DSLogic、saleae-logic16 恒为 2 字节。
    // 先按设备总通道数定，再用实际文件长度兜底（两次采集之间设备换了也不至于解错）。
    let total = total_channels(&cli, device);
    let dir = crate::configured_output_subdir(app, "logic")
        .unwrap_or_else(|| std::env::temp_dir().join("kdock-la"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("建临时目录失败：{e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let bin = dir.join(format!("cap-{stamp}.bin"));
    let log = dir.join(format!("cap-{stamp}.log"));

    let mut c = Command::new(&cli);
    c.args([
        "-d", device,
        "-C", &ch,
        "--config", &format!("samplerate={rate}"),
        "--samples", &n.to_string(),
        "-O", "binary",
        "-o", bin.to_string_lossy().as_ref(),
    ]);
    no_window(&mut c);
    let lf = std::fs::File::create(&log).map_err(|e| format!("建日志失败：{e}"))?;
    c.stdout(Stdio::from(lf.try_clone().map_err(|e| e.to_string())?));
    c.stderr(Stdio::from(lf));

    let mut child = crate::process_guard::spawn(&mut c)
        .map_err(|e| format!("启动采集失败：{e}"))?;
    let timeout = Duration::from_secs(((n as f64 / rate as f64) + 30.0).min(600.0) as u64 + 1);
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(e) => return Err(format!("等待采集进程失败：{e}")),
        }
        if t0.elapsed() > timeout {
            crate::process_guard::terminate_tree(&mut child);
            let _ = std::fs::remove_file(&bin);
            return Err(format!("采集超时（{} 秒）", timeout.as_secs()));
        }
        std::thread::sleep(Duration::from_millis(40));
    }

    let bytes = std::fs::read(&bin).unwrap_or_default();
    let logtxt = std::fs::read_to_string(&log).unwrap_or_default();
    let _ = std::fs::remove_file(&bin);
    let _ = std::fs::remove_file(&log);
    if bytes.is_empty() {
        let msg = logtxt
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("")
            .trim()
            .to_string();
        let hint = if msg.contains("LIBUSB_ERROR_ACCESS") {
            "设备被占用 / 需要重新插拔（或让 Windows 重启一下这个 USB 设备）"
        } else if msg.contains("No such device") {
            "设备掉线了（检查线缆 / 重新插拔）"
        } else {
            ""
        };
        return Err(if msg.is_empty() {
            format!("没采到数据（设备 {device}）")
        } else if hint.is_empty() {
            format!("没采到数据：{msg}")
        } else {
            format!("没采到数据：{hint}｜{msg}")
        });
    }
    let bps = infer_bps(total, channels.len(), n, bytes.len())?;
    let got = (bytes.len() / bps) as u64;
    let warning = if got < n {
        Some(format!("设备只采到 {} / {} 点", got, n))
    } else {
        None
    };
    Ok(json!({
        "rate": rate,
        "n": got,
        "bps": bps,
        "requested": n,
        "channels": channels,
        "data": crate::base64_encode(&bytes),
        "warning": warning,
        "log": logtxt.lines().take(6).collect::<Vec<_>>().join("\n"),
    }))
}

/// 列出 sigrok 能看到的设备（含各自通道与支持的采样率）
#[tauri::command]
pub async fn logic_devices() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(devices_blocking)
        .await
        .map_err(|e| format!("后台任务失败：{e}"))?
}

/// 采一次：`-O binary` 的原始采样按通道位打包（1 字节 = 8 通道），base64 回前端
#[tauri::command]
pub async fn logic_capture(
    app: tauri::AppHandle,
    device: String,
    rate: u64,
    samples: u64,
    channels: Vec<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        capture_blocking(&app, &device, rate, samples, &channels)
    })
        .await
        .map_err(|e| format!("后台任务失败：{e}"))?
}

// ── DSView 解码：直接跑 DSView 自带的 Python 解码器 ───────────────────────
// 解码器来自 DSView 安装目录，安装时只做注册元数据适配（idn / 3 元组 / matched），
// 协议状态机保持 DSView 原样。

fn dsview_decoders_blocking() -> Vec<Value> {
    let root = Path::new(&env_setup::env_dir())
        .join("dsview")
        .join("sigrok")
        .join("share")
        .join("libsigrokdecode")
        .join("decoders");
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&root) else { return out };
    for e in rd.flatten() {
        let pd = e.path().join("pd.py");
        let Ok(text) = std::fs::read_to_string(&pd) else { continue };
        let grab = |key: &str| {
            text.lines()
                .find_map(|l| {
                    let l = l.trim();
                    let rest = l.strip_prefix(key)?.trim_start();
                    let rest = rest.strip_prefix('=')?.trim();
                    let v = rest.trim_matches(|c| c == '\'' || c == '"');
                    (!v.is_empty()).then(|| v.to_string())
                })
        };
        let (Some(id), Some(name)) = (grab("id"), grab("name")) else { continue };
        out.push(json!({
            "id": id,
            "name": name,
            "desc": grab("desc").unwrap_or_default(),
            "dir": e.file_name().to_string_lossy(),
        }));
    }
    out.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    out
}

#[tauri::command]
pub async fn dsview_decoders() -> Vec<Value> {
    tauri::async_runtime::spawn_blocking(dsview_decoders_blocking)
        .await
        .unwrap_or_default()
}

/// VCD `$var` 信号名不允许含空白或 `$`；清洗成合法标识符。
fn vcd_ident_name(raw: &str, idx: usize) -> String {
    let mut s = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.' {
            s.push(ch);
        } else if !s.ends_with('_') {
            s.push('_');
        }
    }
    let trimmed = s.trim_matches('_');
    if trimmed.is_empty() {
        format!("CH{idx}")
    } else {
        trimmed.to_string()
    }
}

fn vcd_code(idx: usize) -> String {
    let first = (33 + (idx % 94)) as u8 as char;
    if idx < 94 {
        first.to_string()
    } else {
        let second = (33 + ((idx / 94) % 94)) as u8 as char;
        format!("{second}{first}")
    }
}

fn vcd_from_samples(path: &Path, rate: u64, channels: &[String], samples: &[u8], bps: usize) -> Result<(), String> {
    use std::fmt::Write as _;
    if rate == 0 || bps == 0 || channels.is_empty() {
        return Err("采样率 / 通道 / 位宽不合法".into());
    }
    if channels.len() > bps * 8 {
        return Err(format!(
            "通道数（{}）超过每采样位宽上限（{}）",
            channels.len(),
            bps * 8
        ));
    }
    let n = (samples.len() / bps).min(2_000_000);
    if n == 0 {
        return Err("没有可解码的采样数据".into());
    }
    let codes: Vec<String> = (0..channels.len()).map(vcd_code).collect();
    let mut s = String::with_capacity(n / 4 + 4096);
    s.push_str("$timescale 1ns $end\n$scope module logic $end\n");
    for (i, ch) in channels.iter().enumerate() {
        let _ = writeln!(s, "$var wire 1 {} {} $end", codes[i], vcd_ident_name(ch, i));
    }
    s.push_str("$upscope $end\n$enddefinitions $end\n#0\n$dumpvars\n");
    let bit = |i: usize, c: usize| -> u8 {
        let byte = samples[i * bps + c / 8];
        (byte >> (c % 8)) & 1
    };
    for c in 0..channels.len() {
        let _ = writeln!(s, "{}{}", bit(0, c), codes[c]);
    }
    s.push_str("$end\n");
    let mut prev: Vec<u8> = (0..channels.len()).map(|c| bit(0, c)).collect();
    let mut last_t: u64 = 0;
    for i in 1..n {
        let mut changed: Vec<(usize, u8)> = Vec::new();
        for c in 0..channels.len() {
            let v = bit(i, c);
            if v != prev[c] {
                prev[c] = v;
                changed.push((c, v));
            }
        }
        if !changed.is_empty() {
            let t = (i as u128 * 1_000_000_000u128 / rate as u128) as u64;
            if t > last_t {
                let _ = writeln!(s, "#{t}");
                last_t = t;
            }
            for (c, v) in changed {
                let _ = writeln!(s, "{v}{}", codes[c]);
            }
        }
    }
    let end_t = (n as u128 * 1_000_000_000u128 / rate as u128) as u64;
    if end_t > last_t {
        let _ = writeln!(s, "#{end_t}");
    }
    std::fs::write(path, s).map_err(|e| e.to_string())
}

struct TempCleanup(Vec<PathBuf>);
impl Drop for TempCleanup {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// 用 DSView 解码器解一段原始采样（最多 2M 点）。params 是 CLI 形式的
/// `rxtx=D0,baudrate=115200`，原样交给 DSView 解码器。
#[tauri::command]
pub async fn dsview_decode(
    rate: u64,
    channels: Vec<String>,
    samples: Vec<u8>,
    bps: usize,
    decoder: String,
    params: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let cli = find_dsview_cli().ok_or_else(|| "先装「DSView 解码引擎」".to_string())?;
        let seq = DSVIEW_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let tmp = std::env::temp_dir().join(format!("kdock_dsview_{pid}_{seq}.vcd"));
        let tmp_out = std::env::temp_dir().join(format!("kdock_dsview_{pid}_{seq}.out"));
        let tmp_err = std::env::temp_dir().join(format!("kdock_dsview_{pid}_{seq}.err"));
        let _cleanup = TempCleanup(vec![tmp.clone(), tmp_out.clone(), tmp_err.clone()]);
        vcd_from_samples(&tmp, rate, &channels, &samples, bps)?;
        let mut spec = decoder.clone();
        if !params.trim().is_empty() {
            spec.push(':');
            spec.push_str(params.trim());
        }
        let mut c = Command::new(&cli);
        c.args([
            "-i", &tmp.to_string_lossy(), "-I", "vcd",
            "-P", &spec, "-A", &decoder, "--protocol-decoder-samplenum",
        ]);
        no_window(&mut c);
        let of = std::fs::File::create(&tmp_out).map_err(|e| format!("建临时输出失败：{e}"))?;
        let ef = std::fs::File::create(&tmp_err).map_err(|e| format!("建临时日志失败：{e}"))?;
        c.stdout(Stdio::from(of));
        c.stderr(Stdio::from(ef));
        let mut child = crate::process_guard::spawn(&mut c)
            .map_err(|e| format!("启动 DSView 解码失败：{e}"))?;
        let timeout = Duration::from_secs(60);
        let t0 = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {}
                Err(e) => return Err(format!("等待 DSView 解码进程失败：{e}")),
            }
            if t0.elapsed() > timeout {
                crate::process_guard::terminate_tree(&mut child);
                return Err("DSView 解码超时（60 秒）".into());
            }
            std::thread::sleep(Duration::from_millis(30));
        };
        let out = std::fs::read_to_string(&tmp_out).unwrap_or_default();
        let err = std::fs::read_to_string(&tmp_err).unwrap_or_default();
        if !status.success() && out.trim().is_empty() && err.trim().is_empty() {
            return Err(format!("sigrok-cli 退出码 {}", status.code().unwrap_or(-1)));
        }
        let mut items = Vec::new();
        for line in out.lines() {
            let Some((range, rest)) = line.split_once(' ') else { continue };
            let Some((a, b)) = range.split_once('-') else { continue };
            let (Ok(start), Ok(end)) = (a.trim().parse::<u64>(), b.trim().parse::<u64>()) else { continue };
            let text = rest.split_once(": ").map(|(_, t)| t).unwrap_or(rest).trim();
            items.push(json!({ "start": start, "end": end, "text": text }));
        }
        Ok(json!({ "decoder": decoder, "items": items, "log": err.lines().take(6).collect::<Vec<_>>().join("\n") }))
    })
    .await
    .map_err(|e| format!("后台任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_devices_skips_demo_and_extracts_channels() {
        let scan = "\
The following devices were found:
demo - Demo device with 13 channels: D0 D1 D2 D3 D4 D5 D6 D7 A0 A1 A2 A3 A4
fx2lafw:conn=1.54 - Saleae Logic [S/N: Saleae Logic] with 8 channels: D0 D1 D2 D3 D4 D5 D6 D7
dreamsourcelab-dslogic:conn=1.8 - DreamSourceLab DSLogic Plus with 16 channels: D0 D1 D2 D3 D4 D5 D6 D7 D8 D9 D10 D11 D12 D13 D14 D15
";
        let devs = parse_devices(scan);
        assert_eq!(devs.len(), 2);
        assert_eq!(devs[0]["id"], "fx2lafw:conn=1.54");
        assert_eq!(devs[0]["channels"].as_array().unwrap().len(), 8);
        assert_eq!(devs[1]["id"], "dreamsourcelab-dslogic:conn=1.8");
        assert_eq!(devs[1]["channels"].as_array().unwrap().len(), 16);
    }

    #[test]
    fn parse_rates_and_total_channels_handle_sigrok_show_output() {
        let show = "\
Driver functions:
    Logic analyzer
fx2lafw:conn=1.54 - Saleae Logic with 16 channels: D0 D1 D2 D3 D4 D5 D6 D7 D8 D9 D10 D11 D12 D13 D14 D15
Supported configuration options across all channel groups:
    samplerate - supported samplerates:
      20 kHz
      100 kHz
      1 MHz (current)
      24 MHz
    captureratio: 0 (current)
";
        assert_eq!(parse_total_channels(show), Some(16));
        assert_eq!(parse_rates(show), vec![20_000, 100_000, 1_000_000, 24_000_000]);
    }

    #[test]
    fn infer_bps_detects_1byte_pack_on_16ch_device_with_subset_channels() {
        // 16ch device, only 4 channels enabled, 200_000 samples requested, driver emitted 1 byte/sample:
        // 200_000 is divisible by both 1 and 2, so naive modulo-2 fails; infer_bps must pick 1!
        assert_eq!(infer_bps(16, 4, 200_000, 200_000).unwrap(), 1);
        // Same device emitting full 2 bytes/sample:
        assert_eq!(infer_bps(16, 4, 200_000, 400_000).unwrap(), 2);
        // 16ch device with 12 enabled channels:
        assert_eq!(infer_bps(16, 12, 200_000, 400_000).unwrap(), 2);
        // 8ch device with partial capture (short read):
        assert_eq!(infer_bps(8, 8, 200_000, 123_455).unwrap(), 1);
        // Invalid odd length on 16ch capture when 12 channels enabled:
        assert_eq!(infer_bps(16, 12, 100, 199).unwrap(), 1);
    }

    #[test]
    fn vcd_from_samples_sanitizes_names_and_groups_simultaneous_edges() {
        let tmp = std::env::temp_dir().join(format!(
            "kdock_logic_test_{}_{}.vcd",
            std::process::id(),
            DSVIEW_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _cleanup = TempCleanup(vec![tmp.clone()]);
        let channels = vec!["CH0 UART".to_string(), "CH1 PWM".to_string(), "  ".to_string()];
        // 4 samples at 1 MHz (1000ns per sample):
        // sample 0: 0b001 (CH0=1, CH1=0, CH2=0)
        // sample 1: 0b001 (no change)
        // sample 2: 0b110 (all 3 flip simultaneously at 2000ns)
        // sample 3: 0b110 (no change)
        let samples = vec![0b001u8, 0b001, 0b110, 0b110];
        vcd_from_samples(&tmp, 1_000_000, &channels, &samples, 1).unwrap();
        let text = std::fs::read_to_string(&tmp).unwrap();
        assert!(text.contains("$var wire 1 ! CH0_UART $end"), "spaces must be sanitized: {text}");
        assert!(text.contains("$var wire 1 \" CH1_PWM $end"), "spaces must be sanitized: {text}");
        assert!(text.contains("$var wire 1 # CH2 $end"), "blank name must fallback: {text}");
        assert!(text.contains("#0\n$dumpvars\n1!\n0\"\n0#\n$end\n"), "initial dumpvars missing: {text}");
        // Simultaneous changes at t=2000ns must share ONE #2000 timestamp!
        assert_eq!(text.matches("#2000\n").count(), 1, "duplicate #2000 timestamp: {text}");
        assert!(text.contains("#2000\n0!\n1\"\n1#\n"), "simultaneous transitions not grouped: {text}");
        assert!(text.ends_with("#4000\n"), "end timestamp missing: {text}");
    }

    #[test]
    fn vcd_from_samples_rejects_invalid_inputs() {
        let tmp = std::env::temp_dir().join("kdock_logic_invalid.vcd");
        assert!(vcd_from_samples(&tmp, 0, &["D0".into()], &[0], 1).is_err());
        assert!(vcd_from_samples(&tmp, 1_000_000, &[], &[0], 1).is_err());
        assert!(vcd_from_samples(&tmp, 1_000_000, &["D0".into()], &[], 1).is_err());
        let nine: Vec<String> = (0..9).map(|i| format!("D{i}")).collect();
        assert!(vcd_from_samples(&tmp, 1_000_000, &nine, &[0, 0], 1).is_err());
    }
}
