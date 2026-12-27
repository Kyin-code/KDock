use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::Manager;

struct RuntimeProc {
    child: Child,
    port: u16,
    root: String,
    blob_spec: String,
    vector_base: String,
}

struct GraphSnapshot {
    root: String,
    filepath: String,
    scope: String,
    data: Value,
}

// One analyzer is shared by the UI and Agent. Only the latest request may
// replace it, retry an analysis or publish a graph. Stop invalidates even
// requests that are still queued in the blocking pool.
#[derive(Default)]
struct RuntimeState {
    generation: u64,
    process: Option<RuntimeProc>,
    warmed: bool,
    // Bounded history for Agent queries. UI results stay with their caller.
    graphs: std::collections::VecDeque<(String, u64, Arc<GraphSnapshot>)>,
}

impl RuntimeState {
    fn begin(&mut self) -> u64 {
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }

    fn check(&self, generation: u64) -> Result<(), String> {
        if self.generation != generation {
            return Err("分析已停止或已被新请求替代".into());
        }
        Ok(())
    }

    fn detach(&mut self, generation: u64) -> Result<Option<RuntimeProc>, String> {
        self.check(generation)?;
        Ok(self.process.take())
    }

    fn publish(
        &mut self,
        generation: u64,
        session: &str,
        snapshot: &Arc<GraphSnapshot>,
    ) -> Result<Option<Arc<GraphSnapshot>>, String> {
        self.check(generation)?;
        let evicted = if self.graphs.len() >= 8 { self.graphs.pop_front() } else { None };
        self.graphs.push_back((session.to_owned(), generation, snapshot.clone()));
        Ok(evicted.map(|(_, _, graph)| graph))
    }

    fn lookup(&self, session: &str, graph_id: Option<&str>) -> Option<(u64, Arc<GraphSnapshot>)> {
        self.graphs.iter().rev()
            .find(|(owner, id, _)| owner == session && graph_id.is_none_or(|key| key == id.to_string()))
            .map(|(_, id, graph)| (*id, graph.clone()))
    }

    fn stop(&mut self) -> Option<RuntimeProc> {
        self.begin();
        self.process.take()
    }
}

static RUNTIME: LazyLock<Mutex<RuntimeState>> = LazyLock::new(|| Mutex::new(RuntimeState::default()));
// Serialize cold starts, never status or stop. No process I/O under RUNTIME.
static STARTUP: Mutex<()> = Mutex::new(());

fn runtime() -> Result<std::sync::MutexGuard<'static, RuntimeState>, String> {
    RUNTIME.lock().map_err(|_| "分析器锁不可用".to_string())
}

const ANALYZER_DIR: &str = "bingraph";
const ANALYZER_PY: &str = "python\\python.exe";

/// `canonicalize()` on Windows returns `\\?\D:\...`. angr/cle cannot use that
/// form for its RTDB storage and fails with "No writable directory found".
fn native_path_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(rest) = raw.strip_prefix("\\\\?\\UNC\\") {
        format!("\\\\{rest}")
    } else if let Some(rest) = raw.strip_prefix("\\\\?\\") {
        rest.to_string()
    } else {
        raw.into_owned()
    }
}

fn analyzer_log_path(app: &tauri::AppHandle) -> PathBuf {
    crate::configured_output_subdir(app, "logs")
        .map(|dir| dir.join("kdock-bingraph.log"))
        .unwrap_or_else(|| std::env::temp_dir().join("kdock-bingraph.log"))
}

fn cache_path_is_usable(path: &Path) -> bool {
    if !path.to_string_lossy().is_ascii() {
        return false;
    }
    if std::fs::create_dir_all(path).is_err() {
        return false;
    }
    let probe = path.join(format!(".write-test-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(probe);
            true
        }
        Err(_) => false,
    }
}

/// angr's RTDB/LMDB layer fails when its path contains non-ASCII characters.
/// Keep the cache outside the firmware directory and prefer locations that
/// remain ASCII even when the Windows account name is localized.
fn rtdb_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Ok(dir) = app.path().app_cache_dir() {
        candidates.push(dir.join("rtdb"));
    }
    candidates.push(std::env::temp_dir().join("kdock-rtdb"));
    #[cfg(windows)]
    if let Some(public) = std::env::var_os("PUBLIC") {
        candidates.push(PathBuf::from(public).join("KDock").join("rtdb"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("rtdb-cache"));
        }
    }
    if let Ok(dir) = std::env::current_dir() {
        candidates.push(dir.join(".rtdb-cache"));
    }
    for candidate in candidates {
        if cache_path_is_usable(&candidate) {
            return Ok(candidate);
        }
    }
    Err("无法创建纯 ASCII 的 RTDB 缓存目录。请将 KDock 安装到英文路径，或设置可写的 PUBLIC 目录。".into())
}

fn resource_roots(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(p) = app.path().resource_dir() {
        out.push(p.join("resources").join(ANALYZER_DIR));
        out.push(p.join(ANALYZER_DIR));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            out.push(dir.join("resources").join(ANALYZER_DIR));
            out.push(dir.join(ANALYZER_DIR));
            out.push(dir.join("_up_").join("resources").join(ANALYZER_DIR));
            out.push(dir.join("_up_").join(ANALYZER_DIR));
        }
    }
    out
}

fn find_build_script(app: &tauri::AppHandle) -> Option<PathBuf> {
    let rel = Path::new("tools").join("bingraph").join("build-portable.ps1");
    let mut roots = Vec::new();
    if let Ok(dir) = app.path().resource_dir() {
        roots.push(dir.clone());
        roots.push(dir.join("_up_"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            roots.push(dir.to_path_buf());
            roots.push(dir.join("_up_").join("resources"));
            roots.push(dir.join("_up_"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    roots.into_iter().map(|root| root.join(&rel)).find(|path| path.is_file())
}

fn find_python(app: &tauri::AppHandle) -> Option<(PathBuf, PathBuf)> {
    let mut explicit = Vec::new();
    if let Ok(dir) = app.path().app_local_data_dir() {
        explicit.push(dir.join(ANALYZER_DIR));
    }
    if let Ok(dir) = app.path().app_data_dir() {
        explicit.push(dir.join(ANALYZER_DIR));
    }
    for dir in explicit {
        let py = dir.join(ANALYZER_PY);
        if py.is_file() && dir.join("run.py").is_file() {
            return Some((py, dir));
        }
    }
    for root in resource_roots(app) {
        for sub in [
            ANALYZER_DIR.to_string(),
            "resources/bingraph".to_string(),
            "_up_/resources/bingraph".to_string(),
            "_up_/bingraph".to_string(),
        ] {
            let dir = root.join(sub);
            let py = dir.join(ANALYZER_PY);
            if py.is_file() && dir.join("run.py").is_file() { return Some((py, dir)); }
        }
        let py = root.join(ANALYZER_PY);
        if py.is_file() && root.join("run.py").is_file() { return Some((py, root.clone())); }
    }
    if let Ok(base) = app.path().resource_dir() {
        if let Ok(entries) = std::fs::read_dir(base) {
            for entry in entries.flatten() {
                let dir = entry.path();
                if dir.join(ANALYZER_PY).is_file() && dir.join("run.py").is_file() {
                    return Some((dir.join(ANALYZER_PY), dir));
                }
            }
        }
    }
    None
}

fn healthy(raw: &[u8]) -> bool {
    let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") else { return false };
    let head = String::from_utf8_lossy(&raw[..end]);
    let mut status = head.lines().next().unwrap_or("").split_whitespace();
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("200") {
        return false;
    }
    let Ok(spec) = serde_json::from_slice::<Value>(&raw[end + 4..]) else { return false };
    spec["openapi"].is_string() && ["/api/functions/json", "/api/runtime/json"].iter()
        .all(|path| spec["paths"][*path]["get"].is_object())
}

fn probe(port: u16, cancelled: &impl Fn() -> bool) -> bool {
    let Ok(mut s) = TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(180),
    ) else { return false };
    let short = Some(Duration::from_millis(220));
    // The bundled FastAPI OpenAPI handler returns a fixed-size JSON response.
    if s.set_read_timeout(short).is_err() || s.set_write_timeout(short).is_err()
        || s.write_all(b"GET /openapi.json HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err()
    {
        return false;
    }
    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    let deadline = Instant::now() + Duration::from_secs(2);
    while !cancelled() && Instant::now() < deadline && raw.len() < 1024 * 1024 {
        match s.read(&mut buf) {
            Ok(0) => return healthy(&raw),
            Ok(n) => raw.extend_from_slice(&buf[..n]),
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => break,
        }
    }
    false
}

fn startup_budget(warm: bool) -> Duration {
    Duration::from_secs(if warm { 45 } else { 120 })
}

// The portable interpreter may predate a KDock update. Prefer the
// app's bundled launcher (trusted resource tree only) over its old copy.
fn launcher_root(resources: &Path, fallback: &Path) -> PathBuf {
    for rel in ["_up_/tools/bingraph/src", "tools/bingraph/src"] {
        let dir = resources.join(rel);
        if dir.join("run.py").is_file() && dir.join("bingraph_native/intel_hex.py").is_file() {
            return dir;
        }
    }
    fallback.to_path_buf()
}

fn launch_command(py: &Path, pkg: &Path, root: &str, port: u16) -> Command {
    let mut cmd = Command::new(py);
    cmd.arg(pkg.join("run.py"))
        .arg("--root").arg(root).arg("server").arg("--port").arg(port.to_string())
        .env("PYTHONIOENCODING", "utf-8").env("PYTHONUTF8", "1");
    cmd
}

// Expose only known diagnostic categories. Even the final line of a traceback
// can contain absolute paths, credentials or the firmware filename.
fn startup_tail(path: &Path, offset: u64) -> String {
    use std::io::{Seek, SeekFrom};
    let read = || -> std::io::Result<Vec<u8>> {
        let mut f = std::fs::File::open(path)?;
        let size = f.metadata()?.len();
        f.seek(SeekFrom::Start(offset.max(size.saturating_sub(8192))))?;
        let mut buf = Vec::new();
        f.take(8192).read_to_end(&mut buf)?;
        Ok(buf)
    };
    let bytes = read().unwrap_or_default();
    let mut tags = Vec::new();
    for line in String::from_utf8_lossy(&bytes).lines().rev() {
        if let Some(tag) = ["ModuleNotFoundError", "ImportError", "OSError", "UnicodeDecodeError",
            "UnicodeEncodeError", "FileNotFoundError", "PermissionError", "RuntimeError",
            "Address already in use", "WinError", "Traceback", "angr", "Uvicorn running",
            "Application startup complete", "Waiting for application startup", "Started server process"]
            .into_iter().find(|tag| line.contains(tag))
        {
            if !tags.contains(&tag) { tags.push(tag); }
            if tags.len() == 3 { break; }
        }
    }
    tags.reverse();
    if tags.is_empty() { "无可公开的启动记录".into() } else { tags.join(" → ") }
}

fn free_port() -> Result<u16, String> {
    let l = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("找不到空闲端口：{e}"))?;
    l.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

fn wait_ready(
    budget: Duration,
    cancelled: &impl Fn() -> bool,
    mut exited: impl FnMut() -> std::io::Result<Option<std::process::ExitStatus>>,
    mut ready: impl FnMut() -> bool,
) -> Result<(), String> {
    let started = Instant::now();
    loop {
        if cancelled() { return Err("分析启动已取消".into()); }
        if started.elapsed() >= budget {
            return Err(format!("分析器就绪超时（{} 秒）", budget.as_secs()));
        }
        if let Some(status) = exited().map_err(|_| "检查分析器进程失败")? {
            return Err(format!("分析器启动后退出（{status}）"));
        }
        if ready() && !cancelled() { return Ok(()); }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn terminate(process: Option<RuntimeProc>) {
    if let Some(mut p) = process {
        if !matches!(p.child.try_wait(), Ok(Some(_))) {
            crate::process_guard::terminate_tree(&mut p.child);
        }
    }
}

fn check_agent(agent: bool) -> Result<(), String> {
    if agent && crate::agent::stop_requested() { return Err("分析已取消".into()); }
    Ok(())
}

fn reusable_port(
    port: Option<u16>, probe: impl FnOnce(u16) -> bool, cancelled: impl Fn() -> bool,
) -> Result<Option<u16>, String> {
    // A probe may return either outcome just as the Agent cancels. Neither
    // outcome authorizes tearing down a shared analyzer after cancellation.
    let ready = port.filter(|&p| probe(p));
    if cancelled() { return Err("分析启动已取消".into()); }
    Ok(ready)
}

#[derive(Debug)]
enum AnalysisFailure {
    InvalidRequest(String),
    Retryable(String),
}

impl From<String> for AnalysisFailure {
    fn from(value: String) -> Self { Self::Retryable(value) }
}

impl From<&str> for AnalysisFailure {
    fn from(value: &str) -> Self { Self::Retryable(value.into()) }
}

impl std::fmt::Display for AnalysisFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidRequest(msg) | Self::Retryable(msg) => f.write_str(msg),
        }
    }
}

fn check_http_status(head: &str, body: &[u8]) -> Result<(), AnalysisFailure> {
    let mut fields = head.lines().next().unwrap_or("").split_whitespace();
    if !matches!(fields.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
        return Err("分析器响应格式错误".into());
    }
    match fields.next().and_then(|s| s.parse::<u16>().ok()) {
        Some(200) => Ok(()),
        Some(status @ 400..=499) => {
            let payload = (body.len() <= 4096).then(|| serde_json::from_slice::<Value>(body).ok()).flatten();
            let reason = match payload.as_ref().and_then(|p| p["code"].as_str()) {
                Some("hex_format") => "Intel HEX 记录格式或长度错误，请重新导出",
                Some("hex_checksum") => "Intel HEX 校验和错误，请检查文件是否损坏",
                Some("hex_incomplete") => "Intel HEX 缺少数据或结束记录，请重新导出完整文件",
                Some("hex_limit") => "HEX 数据量或分段过多，请缩小分析范围",
                Some("hex_overlap") => "HEX 地址区间重叠，请检查导出设置",
                Some("hex_arch") => "HEX 不含架构信息且无法识别向量表，请指定架构和入口或使用 AXF/ELF",
                Some("hex_entry") => "HEX 入口缺失或不在有效代码区，请填写复位入口地址或使用 AXF/ELF",
                Some("hex_file") => "无法读取 HEX，请检查文件和访问权限",
                Some("hex_load" | "hex_analysis" | "hex_empty") => "HEX 无法生成函数图，请核对架构与入口或使用带符号的 AXF/ELF",
                _ => "请检查固件文件及分析参数",
            };
            Err(AnalysisFailure::InvalidRequest(format!("分析器返回 HTTP {status}，{reason}")))
        }
        Some(code @ 100..=599) => Err(format!("分析器返回 HTTP {code}，请检查本机分析器日志").into()),
        _ => Err("分析器响应状态无效".into()),
    }
}

fn read_analysis(
    mut reader: impl Read,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    let mut raw = Vec::new();
    let mut buf = [0u8; 16384];
    let mut idle = Instant::now();
    loop {
        check()?;
        match reader.read(&mut buf) {
            Ok(0) => { check()?; return Ok(raw); }
            Ok(n) => {
                idle = Instant::now();
                raw.extend_from_slice(&buf[..n]);
            }
            Err(e) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {
                if idle.elapsed() >= Duration::from_secs(180) { return Err("读取分析结果超时".into()); }
            }
            Err(_) => return Err("读取分析结果失败".into()),
        }
    }
}

fn ensure(
    app: &tauri::AppHandle,
    generation: u64,
    root: &str,
    blob_spec: &str,
    vector_base: &str,
    agent: bool,
) -> Result<u16, String> {
    let started = Instant::now();
    let cancelled = || (agent && crate::agent::stop_requested())
        || !runtime().is_ok_and(|s| s.generation == generation);
    let root = Path::new(root).canonicalize().map_err(|e| format!("固件目录无效：{e}"))?;
    if !root.is_dir() { return Err("固件目录不是文件夹".into()); }
    let root_s = native_path_string(&root);
    let _startup = loop {
        if cancelled() { return Err("分析启动已取消".into()); }
        match STARTUP.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::Poisoned(_)) => return Err("分析器启动锁不可用".into()),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    let existing = {
        let state = runtime()?;
        state.check(generation)?;
        state.process.as_ref().filter(|p| {
            p.root == root_s && p.blob_spec == blob_spec && p.vector_base == vector_base
        }).map(|p| p.port)
    };
    if let Some(port) = reusable_port(existing, |p| probe(p, &cancelled), &cancelled)? {
        check_agent(agent)?;
        runtime()?.check(generation)?;
        return Ok(port);
    }
    check_agent(agent)?;
    let previous = runtime()?.detach(generation)?;
    terminate(previous);
    let (py, pkg) = find_python(app).ok_or_else(|| {
        "未找到便携分析器。请到「环境配置 → 固件运行结构分析器」点一键准备。".to_string()
    })?;
    let port = free_port()?;
    let log_path = analyzer_log_path(app);
    let logfile = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("创建分析器日志失败：{e}"))?;
    let rtdb = rtdb_cache_dir(app)?;
    let offset = logfile.metadata().map_err(|_| "无法定位启动日志起点")?.len();
    let budget = startup_budget(runtime()?.warmed);
    let launcher = app.path().resource_dir().map(|root| launcher_root(&root, &pkg)).unwrap_or(pkg);
    let mut cmd = launch_command(&py, &launcher, &root_s, port);
    let hex = blob_spec.starts_with('{');
    cmd
        .env("BINGRAPH_NATIVE_BLOB_SPECS", if hex { "" } else { blob_spec })
        .env("BINGRAPH_NATIVE_HEX_OPTIONS", if hex { blob_spec } else { "" })
        .env("BINGRAPH_NATIVE_VECTOR_BASE", vector_base)
        .env("RTDB_BASE", rtdb)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(logfile));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    if cancelled() { return Err("分析启动已取消".into()); }
    let prepared = started.elapsed();
    let child = crate::process_guard::spawn(&mut cmd).map_err(|e| format!("启动分析器失败：{e}"))?;
    let launched = started.elapsed();
    let mut process = RuntimeProc {
        child, port, root: root_s,
        blob_spec: blob_spec.to_string(),
        vector_base: vector_base.to_string(),
    };
    // A stop can arrive during spawn, readiness probing or just before install.
    let ready = wait_ready(budget, &cancelled, || process.child.try_wait(),
        || probe(port, &cancelled)).and_then(|()| {
        let state = runtime()?;
        state.check(generation)?;
        Ok(state)
    });
    let timing = format!("准备 {} ms，创建进程 {} ms，等待就绪 {} ms", prepared.as_millis(),
        (launched - prepared).as_millis(), (started.elapsed() - launched).as_millis());
    match ready {
        Ok(mut state) => {
            if let Err(e) = check_agent(agent) {
                drop(state);
                terminate(Some(process));
                return Err(e);
            }
            state.warmed = true;
            state.process = Some(process);
            eprintln!("[runtime] {timing}");
        }
        Err(error) => {
            terminate(Some(process));
            if cancelled() { return Err("分析启动已取消".into()); }
            runtime()?.warmed = false;
            let tail = startup_tail(&log_path, offset);
            return Err(format!("{error}。{timing}。kdock-bingraph.log 本次摘要：{tail}。请重试，若仍失败请检查分析器依赖与缓存目录权限。"));
        }
    }
    Ok(port)
}

fn get_json(port: u16, path: &str, check: &impl Fn() -> Result<(), String>) -> Result<Value, AnalysisFailure> {
    check()?;
    let addr = format!("127.0.0.1:{port}");
    let mut s = TcpStream::connect_timeout(
        &addr.parse().map_err(|_| "分析器端口无效".to_string())?,
        Duration::from_secs(3),
    ).map_err(|e| format!("连接分析器失败：{e}"))?;
    s.set_write_timeout(Some(Duration::from_secs(3))).map_err(|_| "无法设置分析请求超时")?;
    check()?;
    s.set_read_timeout(Some(Duration::from_millis(220))).map_err(|_| "无法设置分析读取超时")?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nAccept: application/json\r\n\r\n");
    s.write_all(req.as_bytes()).map_err(|e| format!("请求分析器失败：{e}"))?;
    let raw = read_analysis(s, check)?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("分析器响应格式错误")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut body = raw[split + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        let mut out = Vec::new();
        let mut i = 0;
        while i < body.len() {
            let Some(end) = body[i..].windows(2).position(|w| w == b"\r\n") else { break; };
            let line = String::from_utf8_lossy(&body[i..i + end]);
            let n = usize::from_str_radix(line.trim(), 16).unwrap_or(0);
            if n == 0 { break; }
            i += end + 2;
            if n > body.len() - i { break; }
            out.extend_from_slice(&body[i..i + n]);
            i += n + 2;
        }
        body = out;
    }
    check_http_status(&head, &body)?;
    serde_json::from_slice(&body).map_err(|_| AnalysisFailure::from("分析结果不是有效 JSON"))
}

fn filepath_url(filepath: &str) -> String {
    let mut out = String::new();
    for b in filepath.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(*b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn analyze_sync(
    app: &tauri::AppHandle,
    generation: u64,
    session: Option<&str>,
    root: &str,
    filepath: &str,
    scope: &str,
    blob_base: &str,
    blob_arch: &str,
    blob_entry: &str,
    vector_base: &str,
) -> Result<Value, String> {
    let base = blob_base.trim();
    let arch = blob_arch.trim();
    let entry = blob_entry.trim();
    let vector = vector_base.trim();
    let name = filepath.rsplit(['/', '\\']).next().unwrap_or(filepath);
    let blob_spec = if name.to_ascii_lowercase().ends_with(".hex") {
        json!({"name":name, "arch":arch, "entry":entry}).to_string()
    } else if !base.is_empty() {
        let arch = if arch.is_empty() { "ARMCortexM" } else { arch };
        if entry.is_empty() {
            format!("{name}:{base}:{arch}")
        } else {
            format!("{name}:{base}:{arch}:{entry}")
        }
    } else {
        String::new()
    };
    let api = if scope == "all" {
        "/api/functions/json"
    } else {
        "/api/runtime/json"
    };
    let mut path = format!("{api}?filepath={}", filepath_url(filepath));
    if !entry.is_empty() {
        path.push_str("&entry=");
        path.push_str(&filepath_url(entry));
    }
    // A failed request may leave angr's project/cache in a dead state. Stop
    // that process and retry once with a fresh analyzer instead of making
    // every later click fail against the same broken instance.
    let mut port = ensure(app, generation, root, &blob_spec, vector, session.is_some())?;
    let check = || {
        check_agent(session.is_some())?;
        runtime()?.check(generation)
    };
    check()?;
    let mut data = match get_json(port, &path, &check) {
        Ok(v) => v,
        Err(AnalysisFailure::InvalidRequest(reason)) => return Err(reason),
        Err(AnalysisFailure::Retryable(first)) => {
            check()?;
            let failed = runtime()?.detach(generation)?;
            terminate(failed);
            let retry_port = ensure(app, generation, root, &blob_spec, vector, session.is_some())?;
            check()?;
            let value = get_json(retry_port, &path, &check).map_err(|second| {
                format!("{first}\n已重启分析器重试一次，仍失败：{second}")
            });
            check()?;
            port = retry_port;
            value?
        }
    };
    check()?;
    if let Some(obj) = data.as_object_mut() {
        obj.insert("analyzerPort".into(), json!(port));
        obj.insert("root".into(), json!(root));
        obj.insert("scope".into(), json!(scope));
        obj.insert("graphId".into(), json!(generation.to_string()));
    }
    if let Some(owner) = session {
        let snapshot = Arc::new(GraphSnapshot {
            root: root.to_string(),
            filepath: filepath.to_string(),
            scope: scope.to_string(),
            data: data.clone(),
        });
        check()?;
        let old = runtime()?.publish(generation, owner, &snapshot)?;
        drop(old);
    }
    Ok(data)
}

pub(crate) fn agent_analyze(
    app: &tauri::AppHandle,
    session: &str,
    path: &str,
    scope: &str,
    blob_base: &str,
    blob_arch: &str,
    blob_entry: &str,
    vector_base: &str,
) -> Result<String, String> {
    let file = Path::new(path)
        .canonicalize()
        .map_err(|e| format!("固件文件无效：{e}"))?;
    if !file.is_file() {
        return Err("固件路径不是文件".into());
    }
    let root = file
        .parent()
        .ok_or_else(|| "无法确定固件目录".to_string())?;
    let filepath = file
        .file_name()
        .ok_or_else(|| "固件文件名为空".to_string())?
        .to_string_lossy()
        .to_string();
    let root_s = native_path_string(root);
    let generation = runtime()?.begin();
    let data = analyze_sync(
        app,
        generation,
        Some(session),
        &root_s,
        &filepath,
        scope,
        blob_base,
        blob_arch,
        blob_entry,
        vector_base,
    )?;
    let nodes = data.get("nodes").and_then(Value::as_array).cloned().unwrap_or_default();
    let incoming = nodes
        .iter()
        .map(|n| {
            (
                n.get("addr").and_then(Value::as_str).unwrap_or("").to_string(),
                n.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
            )
        })
        .collect::<std::collections::HashMap<_, _>>();
    let mut caller_count = std::collections::HashMap::<String, usize>::new();
    for n in &nodes {
        for call in n.get("calls").and_then(Value::as_array).into_iter().flatten() {
            if let Some(addr) = call.get("addr").and_then(Value::as_str) {
                *caller_count.entry(addr.to_string()).or_default() += 1;
            }
        }
    }
    let mut ranked = nodes
        .iter()
        .map(|n| {
            let addr = n.get("addr").and_then(Value::as_str).unwrap_or("");
            let calls = n.get("calls").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
            (
                calls + caller_count.get(addr).copied().unwrap_or(0),
                json!({
                    "addr": addr,
                    "name": n.get("name").and_then(Value::as_str).unwrap_or(""),
                    "calls": calls,
                    "callers": caller_count.get(addr).copied().unwrap_or(0),
                    "size": n.get("size").and_then(Value::as_u64).unwrap_or(0),
                    "blocks": n.get("blocks").and_then(Value::as_u64).unwrap_or(0),
                }),
            )
        })
        .collect::<Vec<_>>();
    ranked.sort_by(|a, b| b.0.cmp(&a.0));
    let roots = data
        .get("roots")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(30)
                .filter_map(Value::as_str)
                .map(|addr| {
                    json!({
                        "addr": addr,
                        "name": incoming.get(addr).cloned().unwrap_or_default(),
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let summary = json!({
        "graphId": generation.to_string(),
        "file": file.to_string_lossy(),
        "scope": scope,
        "entry": data.get("entry").cloned().unwrap_or(Value::Null),
        "entryName": data.get("entryName").cloned().unwrap_or(Value::Null),
        "functions": data.get("totalFunctions").and_then(Value::as_u64).unwrap_or(nodes.len() as u64),
        "nodes": nodes.len(),
        "calls": data.get("totalCalls").and_then(Value::as_u64).unwrap_or(0),
        "interrupts": data.get("interrupts").and_then(Value::as_array).map(Vec::len).unwrap_or(0),
        "roots": roots,
        "topFunctions": ranked.into_iter().take(30).map(|(_, v)| v).collect::<Vec<_>>(),
        "next": "用 runtime_graph_query 按函数名或地址查看 callers / calls",
    });
    serde_json::to_string_pretty(&summary).map_err(|e| e.to_string())
}

pub(crate) fn agent_query(session: &str, graph_id: Option<&str>, query: &str, limit: usize) -> Result<String, String> {
    let (id, graph) = runtime()?.lookup(session, graph_id)
        .ok_or_else(|| "当前会话未找到此运行图，请先调用 runtime_graph_analyze".to_string())?;
    let nodes = graph
        .data
        .get("nodes")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Err("query 不能为空".into());
    }
    let hex = needle.trim_start_matches("0x");
    let by_addr = nodes
        .iter()
        .filter_map(|n| {
            let addr = n.get("addr").and_then(Value::as_str)?;
            Some((addr.to_string(), n.clone()))
        })
        .collect::<std::collections::HashMap<_, _>>();
    let mut callers = std::collections::HashMap::<String, Vec<Value>>::new();
    for n in &nodes {
        let src_addr = n.get("addr").and_then(Value::as_str).unwrap_or("");
        let src_name = n.get("name").and_then(Value::as_str).unwrap_or("");
        for call in n.get("calls").and_then(Value::as_array).into_iter().flatten() {
            if let Some(dst) = call.get("addr").and_then(Value::as_str) {
                callers.entry(dst.to_string()).or_default().push(json!({
                    "addr": src_addr,
                    "name": src_name,
                    "site": call.get("site").cloned().unwrap_or(Value::Null),
                }));
            }
        }
    }
    let hits = nodes
        .iter()
        .filter(|n| {
            let name = n.get("name").and_then(Value::as_str).unwrap_or("").to_lowercase();
            let addr = n.get("addr").and_then(Value::as_str).unwrap_or("").to_lowercase();
            name.contains(&needle) || addr.contains(hex)
        })
        .take(limit.clamp(1, 50))
        .map(|n| {
            let addr = n.get("addr").and_then(Value::as_str).unwrap_or("");
            let calls = n
                .get("calls")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .take(40)
                        .map(|c| {
                            json!({
                                "addr": c.get("addr").cloned().unwrap_or(Value::Null),
                                "name": c.get("name").cloned().unwrap_or(Value::Null),
                                "site": c.get("site").cloned().unwrap_or(Value::Null),
                                "mnemonic": c.get("mnemonic").cloned().unwrap_or(Value::Null),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            json!({
                "addr": addr,
                "name": n.get("name").cloned().unwrap_or(Value::Null),
                "size": n.get("size").cloned().unwrap_or(Value::Null),
                "blocks": n.get("blocks").cloned().unwrap_or(Value::Null),
                "calls": calls,
                "callers": callers.get(addr).cloned().unwrap_or_default(),
            })
        })
        .collect::<Vec<_>>();
    if hits.is_empty() {
        return Err(format!("没有找到函数：{query}（先 runtime_graph_analyze）"));
    }
    serde_json::to_string_pretty(&json!({
        "graphId": id.to_string(),
        "file": graph.filepath,
        "root": graph.root,
        "scope": graph.scope,
        "matches": hits,
        "knownFunctions": by_addr.len(),
    }))
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn runtime_analyzer_status(app: tauri::AppHandle) -> Value {
    let found = find_python(&app);
    let running = runtime().ok().and_then(|g| g.process.as_ref().map(|p| p.port));
    json!({
        "installed": found.is_some(),
        "path": found.map(|(p, _)| p.to_string_lossy().to_string()),
        "running": running.is_some(),
        "port": running,
        "python": "portable / bundled",
        "version": "pybingraph-native 0.1.0 / Python 3.13",
    })
}

#[tauri::command]
pub async fn runtime_prepare(app: tauri::AppHandle) -> Result<Value, String> {
    let dir = app.path().app_local_data_dir()
        .map_err(|e| format!("无法定位应用数据目录：{e}"))?
        .join(ANALYZER_DIR);
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(_) = find_python(&app) {
            return Ok(json!({ "installed": true, "message": "分析器已经就绪" }));
        }
        std::fs::create_dir_all(&dir).map_err(|e| format!("创建分析器目录失败：{e}"))?;
        let script = find_build_script(&app).ok_or_else(|| {
            "当前构建没有携带分析器安装脚本；请从正式安装包或完整运行包启动 KDock。".to_string()
        })?;
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&script)
            .arg("-OutDir").arg(&dir)
            .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        crate::device_command::run(&mut cmd, "分析器准备", std::time::Duration::from_secs(600),
            8 * 1024 * 1024, None, || false)?;
        Ok(json!({ "installed": true, "path": dir.to_string_lossy(), "message": "便携分析器已安装" }))
    }).await.map_err(|e| format!("准备任务失败：{e}"))?
}

#[tauri::command]
pub async fn runtime_analyze(
    app: tauri::AppHandle,
    root: String,
    filepath: String,
    scope: Option<String>,
    blob_base: Option<String>,
    blob_arch: Option<String>,
    blob_entry: Option<String>,
    vector_base: Option<String>,
) -> Result<Value, String> {
    let generation = runtime()?.begin();
    tauri::async_runtime::spawn_blocking(move || {
        analyze_sync(
            &app,
            generation,
            None,
            &root,
            &filepath,
            scope.as_deref().unwrap_or("runtime"),
            blob_base.as_deref().unwrap_or(""),
            blob_arch.as_deref().unwrap_or(""),
            blob_entry.as_deref().unwrap_or(""),
            vector_base.as_deref().unwrap_or(""),
        )
    }).await.map_err(|e| format!("分析任务失败：{e}"))?
}

#[tauri::command]
pub async fn runtime_stop() {
    let process = runtime().ok().and_then(|mut state| state.stop());
    if process.is_some() {
        let _ = tauri::async_runtime::spawn_blocking(move || terminate(process)).await;
    }
}

pub fn cleanup() {
    let process = runtime().ok().and_then(|mut state| state.stop());
    terminate(process);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unicode_firmware_launch_uses_separate_arguments_and_utf8_query() {
        for root in [r"C:\测试 目录\Keil", r"C:\firmware\Keil"] {
            let cmd = launch_command(Path::new("python.exe"), Path::new("分析"), root, 1234);
            let args: Vec<_> = cmd.get_args().collect();
            assert_eq!(args[1], "--root");
            assert_eq!(args[2], root);
            assert_eq!(args[3], "server");
        }
        assert_eq!(filepath_url("目录/板 A.axf"), "%E7%9B%AE%E5%BD%95%2F%E6%9D%BF%20A.axf");
    }

    #[test]
    fn hot_reuse_rechecks_cancellation_before_detach_or_request() {
        for healthy in [false, true] {
            let stopped = std::cell::Cell::new(false);
            let port = reusable_port(Some(4321), |_| {
                stopped.set(true);
                healthy
            }, || stopped.get());
            assert!(port.unwrap_err().contains("取消"));
            assert_eq!(reusable_port(Some(4321), |_| healthy, || false).unwrap(), healthy.then_some(4321));
        }
        let polls = std::cell::Cell::new(0);
        let result = read_analysis(&b"result"[..], &|| {
            polls.set(polls.get() + 1);
            if polls.get() > 1 { Err("分析已取消".into()) } else { Ok(()) }
        });
        assert!(result.unwrap_err().contains("取消"));
    }

    #[test]
    fn hex_routes_consume_chunked_422_without_exposing_server_details() {
        use std::io::{BufRead, BufReader};
        for route in ["/api/functions/json", "/api/runtime/json"] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut io = BufReader::new(socket);
                let mut line = String::new();
                io.read_line(&mut line).unwrap();
                assert!(line.starts_with(&format!("GET {route}?filepath=board.hex ")));
                loop {
                    line.clear();
                    if io.read_line(&mut line).unwrap() == 0 || line == "\r\n" { break; }
                }
                let body = r#"{"code":"hex_checksum","details":"secret trace"}"#;
                write!(io.get_mut(), "HTTP/1.1 422 secret\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n", body.len()).unwrap();
            });
            let error = get_json(port, &format!("{route}?filepath=board.hex"), &|| Ok(())).unwrap_err();
            server.join().unwrap();
            let AnalysisFailure::InvalidRequest(msg) = error else { panic!("must not retry 422"); };
            assert!(msg.contains("校验和") && !msg.contains("secret"));
        }
    }

    #[test]
    fn analyzer_status_never_includes_raw_http_or_paths() {
        assert!(check_http_status("HTTP/1.1 200 OK", b"").is_ok());
        for header in [r"HTTP/1.1 500 C:\private\token", "HTTP/1.0 2000 token", "token"] {
            let err = check_http_status(header, b"").unwrap_err().to_string();
            assert!(!err.contains("private") && !err.contains("token"));
        }
    }

    #[test]
    fn hex_client_errors_are_terminal_and_only_show_whitelisted_diagnostics() {
        for code in ["hex_checksum", "hex_format", "hex_entry", "hex_arch", "hex_incomplete", "/secret"] {
            let body = json!({"code":code,"detail":"private path and stack"}).to_string();
            let failure = check_http_status("HTTP/1.1 422 secret", body.as_bytes()).unwrap_err();
            let AnalysisFailure::InvalidRequest(msg) = failure else { panic!("must not retry"); };
            assert!(msg.contains("422") && !msg.contains("private") && !msg.contains("secret"));
            if code == "hex_checksum" { assert!(msg.contains("校验和")); }
        }
        assert!(matches!(check_http_status("HTTP/1.1 400 Bad", b"untrusted"), Err(AnalysisFailure::InvalidRequest(_))));
        assert!(matches!(check_http_status("HTTP/1.1 503 Down", b""), Err(AnalysisFailure::Retryable(_))));
    }

    #[test]
    fn installed_analyzer_prefers_bundled_hex_capable_launcher() {
        let resources = tempfile::tempdir().unwrap();
        let old = Path::new("previous");
        assert_eq!(launcher_root(resources.path(), old), old);
        let src = resources.path().join("_up_/tools/bingraph/src");
        std::fs::create_dir_all(src.join("bingraph_native")).unwrap();
        std::fs::write(src.join("run.py"), "").unwrap();
        std::fs::write(src.join("bingraph_native/intel_hex.py"), "").unwrap();
        assert_eq!(launcher_root(resources.path(), old), src);
    }

    #[test]
    fn startup_wait_distinguishes_cold_timeout_cancel_and_ready() {
        assert_eq!(startup_budget(false).as_secs(), 120);
        assert_eq!(startup_budget(true).as_secs(), 45);
        assert!(wait_ready(Duration::ZERO, &|| false, || panic!(), || panic!()).unwrap_err().contains("超时"));
        let stopped = std::cell::Cell::new(false);
        let err = wait_ready(startup_budget(false), &|| stopped.get(), || Ok(None),
            || { stopped.set(true); true }).unwrap_err();
        assert!(err.contains("取消"));
        assert!(wait_ready(startup_budget(true), &|| false, || Ok(None), || true).is_ok());
        assert!(!healthy(b"HTTP/1.1 503 Wait\r\n\r\n{}"));
        assert!(!healthy(b"HTTP/1.1 200 OK\r\n\r\n<html>login</html>"));
        assert!(healthy(b"HTTP/1.1 200 OK\r\n\r\n{\"openapi\":\"3.1\",\"paths\":{\"/api/functions/json\":{\"get\":{}},\"/api/runtime/json\":{\"get\":{}}}}"));
    }

    #[test]
    fn startup_log_only_reports_current_safe_categories() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kdock-bingraph.log");
        let old = b"PermissionError old\n";
        std::fs::write(&path, old).unwrap();
        std::fs::OpenOptions::new().append(true).open(&path).unwrap()
            .write_all(b"ImportError C:\\private\\file secret\n").unwrap();
        assert_eq!(startup_tail(&path, old.len() as u64), "ImportError");
    }

    #[test]
    fn stop_invalidates_queued_start_retry_and_publication() {
        let mut state = RuntimeState::default();
        let pending = state.begin();
        assert!(state.check(pending).is_ok());
        assert!(state.stop().is_none()); // still probing, no published child
        assert!(state.detach(pending).is_err());
        assert!(state.check(pending).is_err());
    }

    #[test]
    fn stale_failure_cannot_detach_or_supersede_the_new_request() {
        let mut state = RuntimeState::default();
        let old = state.begin();
        let current = state.begin();
        assert!(state.detach(old).is_err());
        assert!(state.check(old).is_err());
        assert!(state.detach(current).is_ok());
        assert!(state.check(current).is_ok()); // legitimate retry keeps its ticket
    }

    #[test]
    fn late_graph_cannot_replace_the_last_success_after_supersession_or_stop() {
        let snapshot = |file: &str| Arc::new(GraphSnapshot {
            root: "fw".into(),
            filepath: file.into(),
            scope: "all".into(),
            data: Value::Null,
        });
        let mut state = RuntimeState::default();
        let old = state.begin();
        let current = state.begin();
        state.publish(current, "one", &snapshot("new.elf")).unwrap();
        assert!(state.publish(old, "one", &snapshot("old.elf")).is_err());
        state.stop();
        assert!(state.publish(current, "one", &snapshot("late.elf")).is_err());
        assert_eq!(state.lookup("one", None).unwrap().1.filepath, "new.elf");
        assert!(state.lookup("two", None).is_none());
        assert!(state.lookup("two", Some(&current.to_string())).is_none());
        assert!(state.lookup("one", Some(&old.to_string())).is_none());
    }

    #[test]
    fn windows_extended_paths_are_removed_before_starting_angr() {
        assert_eq!(
            native_path_string(Path::new(r"\\?\D:\firmware\build")),
            r"D:\firmware\build"
        );
        assert_eq!(
            native_path_string(Path::new(r"\\?\UNC\nas\share\build")),
            r"\\nas\share\build"
        );
        assert_eq!(
            native_path_string(Path::new(r"D:\firmware\build")),
            r"D:\firmware\build"
        );
    }

    #[test]
    fn agent_query_returns_calls_and_callers() {
        if let Ok(mut g) = runtime() {
            g.graphs.push_back(("query-test".into(), 123, Arc::new(GraphSnapshot {
                root: r"D:\fw".into(),
                filepath: "demo.elf".into(),
                scope: "all".into(),
                data: json!({
                    "nodes": [
                        {"addr":"10","name":"main","size":32,"blocks":2,"calls":[
                            {"addr":"20","name":"worker","site":"12","mnemonic":"bl worker"}
                        ]},
                        {"addr":"20","name":"worker","size":16,"blocks":1,"calls":[]}
                    ]
                }),
            })));
        }
        let text = agent_query("query-test", Some("123"), "worker", 8).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(value["matches"][0]["name"], "worker");
        assert_eq!(value["matches"][0]["callers"][0]["name"], "main");
        assert_eq!(agent_query("query-test", None, "main", 8).unwrap().contains("\"worker\""), true);
        if let Ok(mut g) = runtime() {
            g.graphs.retain(|(owner, _, _)| owner != "query-test");
        }
    }
}
