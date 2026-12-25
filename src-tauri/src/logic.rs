//! 逻辑分析仪真机采集：调用外部的 `sigrok-cli`。
//!
//! 为什么不自己写 USB：fx2lafw（老款 Saleae Logic / 各种 FX2 分析仪）、saleae-logic16、
//! DSLogic 这一票设备的协议，sigrok 已经维护了十几年。我们复用它的驱动层，只负责
//! 「列设备 → 起一次采集 → 把采样数据交给前端」，换设备不用改代码。
//! 代价是机器上得有 sigrok-cli（「环境配置」页可以一键装）。

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
mod operation;
use operation::Operation;
use std::process::Command;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::env_setup;

/// sigrok-cli 可能在的地方（PATH 之外）
const EXE_EXTRA: &str =
    "C:\\Program Files\\sigrok\\sigrok-cli;C:\\Program Files\\sigrok;D:\\ENV;F:\\ENV;I:\\ENV";

/// 前端一次最多拿多少点（8 通道 × 2000 万点 = 160MB 的 bits，已经够狠了）
const MAX_SAMPLES: u64 = 20_000_000;

/// 只复用成功发现该设备的引擎，避免另一套 CLI 已安装但驱动缺失时选错。
#[derive(Clone)]
struct Device {
    cli: PathBuf,
    channels: Option<usize>,
}
static DEVICES: LazyLock<Mutex<HashMap<String, Device>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 从 `--show` / `--scan` 的 "… with N channels:" 里拿总通道数
fn parse_total_channels(text: &str) -> Option<usize> {
    for line in text.lines() {
        let Some((_, tail)) = line.split_once(" with ") else {
            continue;
        };
        let Some((num, _)) = tail.split_once(" channels") else {
            continue;
        };
        if let Ok(n) = num.trim().parse::<usize>() {
            return Some(n);
        }
    }
    None
}

fn total_channels(cli: &Path, id: &str, op: &Operation) -> Result<usize, String> {
    if let Some(n) = DEVICES
        .lock()
        .ok()
        .and_then(|m| m.get(id).filter(|d| d.cli == cli).and_then(|d| d.channels))
    {
        return Ok(n);
    }
    let (show, _) = run_both(cli, &["-d", id, "--show"], op)?;
    let n = parse_total_channels(&show).unwrap_or(0);
    Ok(n)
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
    if let Some(cli) = DEVICES
        .lock()
        .ok()
        .and_then(|m| m.get(device).map(|d| d.cli.clone()))
    {
        if cli.is_file() {
            return Some(cli);
        }
    }
    if device.starts_with("dreamsourcelab-dslogic") {
        if let Some(p) = find_dsview_cli() {
            return Some(p);
        }
    }
    find_cli().or_else(find_dsview_cli)
}

fn run_both(cli: &Path, args: &[&str], op: &Operation) -> Result<(String, String), String> {
    let output = crate::device_command::run(
        Command::new(cli).args(args),
        "sigrok-cli 探测",
        Duration::from_secs(12),
        1024 * 1024,
        None,
        || op.cancelled(),
    )?;
    Ok((output.stdout, output.stderr))
}

#[tauri::command]
pub fn logic_cancel(kind: String, request_id: Option<String>) -> Result<bool, String> {
    if !matches!(kind.as_str(), "scan" | "capture" | "decode") {
        return Err("未知逻辑分析任务".into());
    }
    Ok(operation::cancel(
        &kind,
        request_id.as_deref().unwrap_or_default(),
    ))
}

pub(crate) fn shutdown() {
    operation::shutdown();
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
    if hz > 0.0 && hz < 1e12 {
        Some(hz as u64)
    } else {
        None
    }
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
        let Some((id, rest)) = l.split_once(" - ") else {
            continue;
        };
        if !device_id(id) {
            continue;
        }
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
        let (Some(num), Some(unit)) = (it.next(), it.next()) else {
            break;
        };
        match parse_hz(num, unit) {
            Some(v) => out.push(v),
            None => break,
        }
    }
    out
}

/// Short reads may be exactly half of a wide capture. Length alone must
/// never turn such a capture into a full set of single-byte samples.
fn infer_bps(
    device: &str,
    total: usize,
    channels: &[String],
    requested: u64,
    bytes: usize,
) -> Result<usize, String> {
    if !(1..=MAX_SAMPLES).contains(&requested)
        || !(1..=16).contains(&channels.len())
        || bytes == 0
        || (total > 0 && channels.len() > total)
    {
        return Err("采样长度或通道数异常".into());
    }
    let driver = device.split(':').next().unwrap_or("");
    let width = match driver {
        "dreamsourcelab-dslogic" | "saleae-logic16" => 2,
        _ if channels.len() > 8 => 2,
        "fx2lafw" => {
            let mut wide = false;
            for name in channels {
                let index = name
                    .trim_start_matches(['D', 'd'])
                    .parse::<usize>()
                    .ok()
                    .filter(|&i| i < 16 && (total == 0 || i < total))
                    .ok_or("FX2 通道序号无效，无法确认采样位宽")?;
                wide |= index >= 8;
            }
            if wide {
                2
            } else {
                1
            }
        }
        _ if (1..=8).contains(&total) => 1,
        _ if bytes as u64 > requested => 2,
        _ => return Err("当前驱动的采样位宽不明确，拒绝猜测短采数据".into()),
    };
    if bytes % width != 0 || bytes / width > requested as usize {
        return Err("采样数据不完整或超过请求点数".into());
    }
    Ok(width)
}

fn devices_blocking(op: &Operation) -> Result<Value, String> {
    let mut programs = Vec::new();
    for cli in [find_cli(), find_dsview_cli()].into_iter().flatten() {
        if !programs.contains(&cli) {
            programs.push(cli);
        }
    }
    if programs.is_empty() {
        return Err("未找到 sigrok-cli，请在环境配置中安装或检查 PATH".into());
    }
    let mut devices = Vec::new();
    let mut warnings = Vec::new();
    let mut raw = Vec::new();
    let mut successful = None;
    let mut available = HashMap::new();
    let dsview = find_dsview_cli();
    for cli in programs {
        op.check()?;
        match run_both(&cli, &["--scan"], op) {
            Ok((out, err)) => {
                successful.get_or_insert_with(|| cli.clone());
                raw.extend(
                    out.lines()
                        .take(8)
                        .map(|l| l.chars().take(400).collect::<String>()),
                );
                if !err.trim().is_empty() {
                    warnings.push(err.trim().chars().take(1000).collect::<String>());
                }
                for d in parse_devices(&out) {
                    if devices.len() >= 64 {
                        warnings.push("仅显示前 64 台设备".into());
                        break;
                    }
                    let Some(id) = d["id"].as_str() else { continue };
                    let prefer =
                        id.starts_with("dreamsourcelab-dslogic") && dsview.as_ref() == Some(&cli);
                    if available.contains_key(id) && !prefer {
                        continue;
                    }
                    available.insert(
                        id.to_owned(),
                        Device {
                            cli: cli.clone(),
                            channels: d["channels"].as_array().map(Vec::len).filter(|n| *n > 0),
                        },
                    );
                    if let Some(old) = devices.iter_mut().find(|x: &&mut Value| x["id"] == d["id"])
                    {
                        *old = d;
                    } else {
                        devices.push(d);
                    }
                }
            }
            Err(e) => warnings.push(e),
        }
    }
    op.check()?;
    let cli = successful.ok_or_else(|| warnings.join("\n"))?;
    for d in &mut devices {
        op.check()?;
        let id = d["id"].as_str().unwrap_or_default().to_owned();
        let info = available.get_mut(&id).ok_or("设备未被扫描引擎识别")?;
        let engine = &info.cli;
        let mut rates = Vec::new();
        for attempt in 0..2 {
            match run_both(engine, &["-d", &id, "--show"], op) {
                Ok((show, err)) => {
                    if !err.trim().is_empty() {
                        warnings.push(err.trim().chars().take(600).collect::<String>());
                    }
                    if let Some(n) = parse_total_channels(&show) {
                        info.channels = Some(n);
                    }
                    rates = parse_rates(&show);
                    if !rates.is_empty() {
                        break;
                    }
                }
                Err(e) => {
                    warnings.push(format!("{id} {e}"));
                    break;
                }
            }
            if attempt == 0 {
                for _ in 0..8 {
                    op.check()?;
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        d["rates"] = json!(rates);
    }
    op.check()?;
    if let Ok(mut old) = DEVICES.lock() {
        *old = available;
    }
    warnings.truncate(6);
    Ok(
        json!({"cli":cli.to_string_lossy(),"devices":devices,"warnings":warnings,"raw":raw.join("\n")}),
    )
}

fn device_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_.:=/+".contains(c))
}

fn validate_capture(device: &str, rate: u64, n: u64, channels: &[String]) -> Result<(), String> {
    if !device_id(device) {
        return Err("设备标识无效，请重新扫描".into());
    }
    if rate == 0 || rate > 1_000_000_000_000 {
        return Err("采样率无效".into());
    }
    if !(1..=MAX_SAMPLES).contains(&n) || n.div_ceil(rate) > 600 {
        return Err("采集需 1 到 20000000 点且不超过 600 秒".into());
    }
    if !(1..=16).contains(&channels.len()) {
        return Err("请选 1 到 16 个通道".into());
    }
    let mut seen = std::collections::HashSet::new();
    if channels.iter().any(|name| {
        name.is_empty()
            || name.len() > 64
            || name.starts_with('-')
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
            || !seen.insert(name)
    }) {
        return Err("采样通道名称无效或重复".into());
    }
    Ok(())
}

fn capture_blocking(
    app: &tauri::AppHandle,
    device: &str,
    rate: u64,
    n: u64,
    channels: &[String],
    op: &Operation,
) -> Result<Value, String> {
    validate_capture(device, rate, n, channels)?;
    op.check()?;
    let cli = cli_for(device).ok_or("未找到 sigrok-cli，请检查环境配置")?;
    let total = total_channels(&cli, device, op)?;
    let dir = crate::configured_output_subdir(app, "logic").unwrap_or_else(std::env::temp_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let scratch = tempfile::Builder::new()
        .prefix("kdock-capture-")
        .tempdir_in(dir)
        .map_err(|e| e.to_string())?;
    let bin = scratch.path().join("samples.bin");
    let mut cmd = Command::new(&cli);
    cmd.args([
        "-d",
        device,
        "-C",
        &channels.join(","),
        "--config",
        &format!("samplerate={rate}"),
        "--samples",
        &n.to_string(),
        "-O",
        "binary",
        "-o",
    ])
    .arg(&bin);
    let out = crate::device_command::run(
        &mut cmd,
        "sigrok 采集",
        Duration::from_secs(n.div_ceil(rate) + 30),
        512 * 1024,
        Some((&bin, n * 2)),
        || op.cancelled(),
    )?;
    let logtxt = format!("{}\n{}", out.stderr, out.stdout);
    let bytes = match std::fs::File::open(&bin) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take(n * 2 + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| e.to_string())?;
            bytes
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("读取采样失败，{e}")),
    };
    op.check()?;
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
    capture_payload(device, total, channels, rate, n, &bytes, &logtxt)
}

fn capture_payload(
    device: &str, total: usize, channels: &[String], rate: u64, n: u64,
    bytes: &[u8], logtxt: &str,
) -> Result<Value, String> {
    let bps = infer_bps(device, total, channels, n, bytes.len())?;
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
        "data": crate::base64_encode(bytes),
        "warning": warning,
        "log": logtxt.lines().take(6).collect::<Vec<_>>().join("\n"),
    }))
}

/// 列出 sigrok 能看到的设备（含各自通道与支持的采样率）
#[tauri::command]
pub async fn logic_devices(request_id: Option<String>) -> Result<Value, String> {
    let op = Operation::begin("scan", request_id)?;
    tauri::async_runtime::spawn_blocking(move || devices_blocking(&op))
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
    request_id: Option<String>,
) -> Result<Value, String> {
    let op = Operation::begin("capture", request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        capture_blocking(&app, &device, rate, samples, &channels, &op)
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
    let Ok(rd) = std::fs::read_dir(&root) else {
        return out;
    };
    for e in rd.flatten() {
        let pd = e.path().join("pd.py");
        if !pd
            .symlink_metadata()
            .is_ok_and(|meta| meta.is_file() && meta.len() <= 2 * 1024 * 1024)
        {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&pd) else {
            continue;
        };
        let grab = |key: &str| {
            text.lines().find_map(|l| {
                let l = l.trim();
                let rest = l.strip_prefix(key)?.trim_start();
                let rest = rest.strip_prefix('=')?.trim();
                let v = rest.trim_matches(|c| c == '\'' || c == '"');
                (!v.is_empty()).then(|| v.to_string())
            })
        };
        let (Some(id), Some(name)) = (grab("id"), grab("name")) else {
            continue;
        };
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

#[cfg(test)]
fn vcd_from_samples(
    path: &Path,
    rate: u64,
    channels: &[String],
    samples: &[u8],
    bps: usize,
) -> Result<(), String> {
    write_vcd(path, rate, channels, samples, bps, || false)
}

fn write_vcd(
    path: &Path,
    rate: u64,
    channels: &[String],
    samples: &[u8],
    bps: usize,
    cancelled: impl Fn() -> bool,
) -> Result<(), String> {
    use std::io::{BufWriter, Write};
    if !(1..=1_000_000_000).contains(&rate)
        || !matches!(bps, 1 | 2)
        || channels.is_empty()
        || channels.len() > bps * 8
        || samples.is_empty()
        || samples.len() % bps != 0
    {
        return Err("VCD 需要完整采样、1 或 2 字节位宽和 1 Hz 到 1 GHz 的采样率".into());
    }
    let n = samples.len() / bps;
    if n > 2_000_000 {
        return Err("DSView 单次最多解码 2000000 点，请缩小范围".into());
    }
    let mut names = std::collections::HashSet::new();
    let mut signals = Vec::new();
    for (i, ch) in channels.iter().enumerate() {
        if ch.len() > 256 {
            return Err("通道名过长".into());
        }
        let name = vcd_ident_name(ch, i);
        if !names.insert(name.clone()) {
            return Err("清洗后的 VCD 通道名重复".into());
        }
        signals.push((vcd_code(i), name));
    }
    if cancelled() {
        return Err("解码已取消".into());
    }
    let file = std::fs::File::create_new(path).map_err(|e| format!("创建 VCD 失败，{e}"))?;
    let mut sink = BufWriter::new(file);
    let mut emit = || -> std::io::Result<()> {
        writeln!(sink, "$timescale 1ns $end\n$scope module logic $end")?;
        for (code, name) in &signals {
            writeln!(sink, "$var wire 1 {code} {name} $end")?;
        }
        writeln!(sink, "$upscope $end\n$enddefinitions $end\n#0\n$dumpvars")?;
        let value =
            |chunk: &[u8]| u16::from_le_bytes([chunk[0], chunk.get(1).copied().unwrap_or(0)]);
        let mask = ((1u32 << signals.len()) - 1) as u16;
        let mut previous = value(&samples[..bps]) & mask;
        for (i, (code, _)) in signals.iter().enumerate() {
            writeln!(sink, "{}{code}", (previous >> i) & 1)?;
        }
        writeln!(sink, "$end")?;
        for (i, chunk) in samples.chunks_exact(bps).enumerate().skip(1) {
            if i % 4096 == 0 && cancelled() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "VCD 转换已取消",
                ));
            }
            let bits = value(chunk) & mask;
            let mut changed = previous ^ bits;
            if changed == 0 {
                continue;
            }
            writeln!(sink, "#{}", i as u64 * 1_000_000_000 / rate)?;
            while changed != 0 {
                let c = changed.trailing_zeros() as usize;
                writeln!(sink, "{}{}", (bits >> c) & 1, signals[c].0)?;
                changed &= changed - 1;
            }
            previous = bits;
        }
        writeln!(sink, "#{}", n as u64 * 1_000_000_000 / rate)?;
        sink.flush()
    };
    emit().map_err(|e| e.to_string())
}

fn decoder_spec(decoder: &str, params: &str) -> Result<String, String> {
    let valid = |id: &str| {
        !id.is_empty()
            && id.len() <= 128
            && !id.starts_with('-')
            && id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_-.".contains(c))
    };
    if !valid(decoder) || params.len() > 4096 {
        return Err("解码器标识或参数长度无效".into());
    }
    let mut spec = decoder.to_owned();
    if params.trim().is_empty() {
        return Ok(spec);
    }
    let mut keys = std::collections::HashSet::new();
    for item in params.split([',', ':']) {
        let (key, value) = item.trim().split_once('=').ok_or("解码参数应为 键=值")?;
        let (key, value) = (key.trim(), value.trim());
        if !valid(key)
            || !keys.insert(key)
            || value.is_empty()
            || value.chars().any(char::is_control)
        {
            return Err("解码参数无效或重复".into());
        }
        spec.push_str(&format!(":{key}={value}"));
    }
    Ok(spec)
}

// VCD is emitted in 1 ns ticks. The decoder reports input ticks after
// downsampling, not indices in KDock's original sample array.
struct SampleAxis {
    rate: u64,
    stride: u64,
    ticks: u64,
    samples: u64,
}
impl SampleAxis {
    fn new(rate: u64, n: usize) -> Self {
        // Called only after write_vcd has validated the rate, width and length.
        let stride = if 1_000_000_000 % rate == 0 {
            1_000_000_000 / rate
        } else {
            (1_000_000_000 / (8 * rate)).max(1)
        };
        let samples = n as u64;
        let ticks = samples * 1_000_000_000 / rate / stride;
        Self {
            rate,
            stride,
            ticks,
            samples,
        }
    }
    fn index(&self, tick: u64) -> Result<u64, String> {
        if tick >= self.ticks {
            return Err("解码标注超过实际采样区间".into());
        }
        let value = ((tick + 1) * self.stride * self.rate - 1) / 1_000_000_000;
        if value >= self.samples {
            return Err("解码标注超过实际采样点数".into());
        }
        Ok(value)
    }
}

fn annotations(out: &str, axis: &SampleAxis) -> Result<Vec<Value>, String> {
    let mut items = Vec::new();
    for line in out.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((range, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let Some((a, b)) = range.trim_end_matches(':').split_once('-') else {
            continue;
        };
        let (Ok(start), Ok(end)) = (a.parse::<u64>(), b.parse::<u64>()) else {
            continue;
        };
        if start > end {
            return Err("解码输出的采样区间倒置".into());
        }
        let (start, end) = (axis.index(start)?, axis.index(end)?);
        let text = rest.split_once(": ").map(|(_, t)| t).unwrap_or(rest).trim();
        if items.len() >= 100_000 || text.len() > 8192 {
            return Err("解码标注过多或过长，请缩小采样范围".into());
        }
        items.push(json!({"start":start,"end":end,"text":text}));
    }
    if items.is_empty() && !out.trim().is_empty() {
        return Err("无法识别解码器的采样编号输出".into());
    }
    Ok(items)
}

#[tauri::command]
pub async fn dsview_decode(
    rate: u64,
    channels: Vec<String>,
    samples: Vec<u8>,
    bps: usize,
    decoder: String,
    params: String,
    request_id: Option<String>,
) -> Result<Value, String> {
    let op = Operation::begin("decode", request_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let spec = decoder_spec(&decoder, &params)?;
        let cli = find_dsview_cli().ok_or("先装「DSView 解码引擎」")?;
        let scratch = tempfile::tempdir().map_err(|e| e.to_string())?;
        let path = scratch.path().join("samples.vcd");
        write_vcd(&path, rate, &channels, &samples, bps, || op.cancelled())?;
        let axis = SampleAxis::new(rate, samples.len() / bps);
        let format = format!("vcd:skip=0:downsample={}", axis.stride);
        let mut cmd = Command::new(cli);
        cmd.arg("-i").arg(&path).args([
            "-I",
            &format,
            "-P",
            &spec,
            "-A",
            &decoder,
            "--protocol-decoder-samplenum",
        ]);
        let output = crate::device_command::run(
            &mut cmd,
            "DSView 解码",
            Duration::from_secs(60),
            8 * 1024 * 1024,
            None,
            || op.cancelled(),
        )?;
        let items = annotations(&output.stdout, &axis)?;
        op.check()?;
        let log = output.stderr.lines().take(6).collect::<Vec<_>>().join("\n");
        Ok(json!({"decoder":decoder,"items":items,"log":log}))
    })
    .await
    .map_err(|e| format!("后台任务失败，{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pwm_ch1_preserves_twenty_and_eighty_percent_in_both_sample_widths() {
        use base64::Engine;
        let channels = ["D0".to_string(), "D1".to_string()];
        for (driver, width) in [("fx2lafw", 1), ("saleae-logic16", 2)] {
            for high in [2, 8] {
                let mut raw = Vec::new();
                for i in 0..100 {
                    let level = (i % 10 < high) as u8;
                    // D0 is the inverse of D1, with unrelated high channels.
                    raw.push((level << 1) | (level ^ 1));
                    if width == 2 { raw.push(0xA5); }
                }
                let packet = capture_payload(driver, 16, &channels, 1_000_000, 100, &raw, "").unwrap();
                assert_eq!(packet["bps"], width);
                assert_eq!(packet["n"], 100);
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(packet["data"].as_str().unwrap()).unwrap();
                assert_eq!(bytes, raw);
                let levels: Vec<_> = bytes.chunks_exact(width).map(|b| (b[0] >> 1) & 1).collect();
                assert_eq!(levels.iter().filter(|&&v| v == 1).count(), high * 10);
                assert_eq!(levels[high - 1], 1);
                assert_eq!(levels[high], 0);
            }
        }
    }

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
        assert_eq!(
            parse_rates(show),
            vec![20_000, 100_000, 1_000_000, 24_000_000]
        );
    }

    #[test]
    fn infer_bps_uses_the_driver_even_for_short_captures() {
        let low = vec!["D0".into(), "D1".into()];
        let high = vec!["D9".into()];
        let wide = (0..12).map(|i| format!("D{i}")).collect::<Vec<_>>();
        assert_eq!(infer_bps("fx2lafw", 16, &low, 200000, 200000).unwrap(), 1);
        assert_eq!(infer_bps("fx2lafw", 16, &high, 200000, 200000).unwrap(), 2);
        assert_eq!(infer_bps("fx2lafw", 16, &wide, 200000, 400000).unwrap(), 2);
        assert_eq!(infer_bps("fx2lafw", 8, &low, 200000, 123455).unwrap(), 1);
        assert!(infer_bps("fx2lafw", 16, &wide, 100, 199).is_err());
        assert_eq!(
            infer_bps("dreamsourcelab-dslogic:conn=1.8", 16, &low, 100, 100).unwrap(),
            2
        );
        assert_eq!(infer_bps("saleae-logic16", 16, &low, 100, 40).unwrap(), 2);
        assert!(infer_bps("unknown", 16, &low, 100, 100).is_err());
        assert!(infer_bps("unknown", 0, &low, 100, 50).is_err());
    }

    #[test]
    fn vcd_from_samples_sanitizes_names_and_groups_simultaneous_edges() {
        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join("changes.vcd");
        let channels = vec![
            "CH0 UART".to_string(),
            "CH1 PWM".to_string(),
            "  ".to_string(),
        ];
        // 4 samples at 1 MHz (1000ns per sample):
        // sample 0: 0b001 (CH0=1, CH1=0, CH2=0)
        // sample 1: 0b001 (no change)
        // sample 2: 0b110 (all 3 flip simultaneously at 2000ns)
        // sample 3: 0b110 (no change)
        let samples = vec![0b001u8, 0b001, 0b110, 0b110];
        vcd_from_samples(&tmp, 1_000_000, &channels, &samples, 1).unwrap();
        let text = std::fs::read_to_string(&tmp).unwrap();
        assert!(
            text.contains("$var wire 1 ! CH0_UART $end"),
            "spaces must be sanitized: {text}"
        );
        assert!(
            text.contains("$var wire 1 \" CH1_PWM $end"),
            "spaces must be sanitized: {text}"
        );
        assert!(
            text.contains("$var wire 1 # CH2 $end"),
            "blank name must fallback: {text}"
        );
        assert!(
            text.contains("#0\n$dumpvars\n1!\n0\"\n0#\n$end\n"),
            "initial dumpvars missing: {text}"
        );
        // Simultaneous changes at t=2000ns must share ONE #2000 timestamp!
        assert_eq!(
            text.matches("#2000\n").count(),
            1,
            "duplicate #2000 timestamp: {text}"
        );
        assert!(
            text.contains("#2000\n0!\n1\"\n1#\n"),
            "simultaneous transitions not grouped: {text}"
        );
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

    #[test]
    fn capture_rejects_flag_injection_duplicates_zero_and_truncated_samples() {
        let channels = vec!["D0".into(), "D1".into()];
        assert!(validate_capture("fx2lafw:conn=1.2", 24_000_000, 500, &channels).is_ok());
        for id in ["--scan", "", "x\n-y"] {
            assert!(validate_capture(id, 100, 10, &channels).is_err());
        }
        for n in [0, MAX_SAMPLES + 1] {
            assert!(validate_capture("fx2lafw", 100, n, &channels).is_err());
        }
        for invalid in [vec!["D0".into(), "D0".into()], vec!["D1,D2".into()]] {
            assert!(validate_capture("fx2lafw", 100, 50, &invalid).is_err());
        }
        assert!(infer_bps("saleae-logic16", 16, &channels, 10, 19).is_err());
        assert!(infer_bps("fx2lafw", 8, &channels, 10, 22).is_err());
    }

    #[test]
    fn vcd_rejects_partial_words_duplicate_signals_and_excess_samples() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("test.vcd");
        let ch = vec!["D0".into()];
        assert!(vcd_from_samples(&p, 1, &ch, &[1, 0, 0], 2).is_err());
        assert!(vcd_from_samples(&p, 1, &ch, &[1], usize::MAX).is_err());
        assert!(vcd_from_samples(&p, 1, &["a b".into(), "a$b".into()], &[1], 1).is_err());
        assert!(vcd_from_samples(&p, 1, &ch, &vec![0; 2_000_001], 1).is_err());
        assert!(write_vcd(&p, 1, &ch, &[0], 1, || true).is_err());
        assert!(!p.exists());
    }

    #[test]
    fn protocol_decoder_has_one_decoder_and_valid_sample_ranges() {
        assert_eq!(
            decoder_spec("uart", "rx=D0, baudrate=115200").unwrap(),
            "uart:rx=D0:baudrate=115200"
        );
        assert!(decoder_spec("uart,spi", "").is_err());
        assert!(decoder_spec("uart", "rx=D0:rx=D3").is_err());
        let axis = SampleAxis::new(1_000_000, 13);
        assert_eq!(
            annotations("0-12: uart-1: A\n", &axis).unwrap()[0]["text"],
            "A"
        );
        assert!(annotations("12-0 uart: invalid", &axis).is_err());
        assert!(annotations("0-13 uart: invalid", &axis).is_err());
        assert!(annotations("0-18446744073709551615 uart: invalid", &axis).is_err());
        assert!(annotations("unexpected diagnostic", &axis).is_err());
        assert!(annotations("", &axis).unwrap().is_empty());
    }

    #[test]
    fn vcd_decoder_ticks_map_back_to_sample_indices() {
        for rate in [1, 100_000, 24_000_000, 800_000_000, 1_000_000_000] {
            let axis = SampleAxis::new(rate, 100);
            for i in 0..100 {
                let t = i * 1_000_000_000 / rate / axis.stride;
                assert_eq!(axis.index(t).unwrap(), i);
            }
            assert!(axis.index(axis.ticks).is_err());
        }
    }
}
