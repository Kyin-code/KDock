use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::CREATE_BREAKAWAY_FROM_JOB;

const UPDATE_MANIFEST_URL: &str =
    "https://github.com/Kyin-code/KDock/releases/download/test-latest/kdock-update.json";
const DOWNLOAD_PREFIX: &str = "https://github.com/Kyin-code/KDock/releases/download/";
const RELEASE_PREFIX: &str = "https://github.com/Kyin-code/KDock/releases/";
const PROXY_ENV_KEYS: &[&str] = &[
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
];

#[derive(Debug, Deserialize)]
struct Manifest {
    schema: u32,
    version: String,
    build: String,
    #[serde(default)]
    published_at: String,
    #[serde(default)]
    notes: String,
    installer_url: String,
    #[serde(default)]
    sha256: String,
    release_url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    current_version: String,
    current_build: String,
    latest_version: String,
    latest_build: String,
    available: bool,
    installer_url: String,
    sha256: String,
    release_url: String,
    published_at: String,
    notes: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedUpdate {
    path: String,
    sha256: String,
    bytes: u64,
    verified: bool,
    silent_update: bool,
    install_dir: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadStatus {
    active: bool,
    download_id: u64,
    url: String,
    sha256: String,
    phase: String,
    pct: i64,
    received: u64,
    total: u64,
    downloaded: Option<DownloadedUpdate>,
    error: String,
}

type SharedDownloadResult = Arc<(Mutex<Option<Result<DownloadedUpdate, String>>>, Condvar)>;

struct DownloadHubInner {
    next_id: u64,
    status: UpdateDownloadStatus,
    done: Option<SharedDownloadResult>,
}

struct DownloadHub {
    inner: Mutex<DownloadHubInner>,
}

enum DownloadTicket {
    Owner {
        id: u64,
    },
    Joined {
        status: UpdateDownloadStatus,
        done: SharedDownloadResult,
    },
}

impl DownloadHub {
    fn new() -> Self {
        Self {
            inner: Mutex::new(DownloadHubInner {
                next_id: 0,
                status: UpdateDownloadStatus::default(),
                done: None,
            }),
        }
    }

    fn status(&self) -> UpdateDownloadStatus {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .status
            .clone()
    }

    fn begin_or_join(&self, url: &str, expected: &str) -> Result<DownloadTicket, String> {
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if g.status.active {
            if g.status.url == url && g.status.sha256 == expected {
                if let Some(done) = g.done.clone() {
                    return Ok(DownloadTicket::Joined {
                        status: g.status.clone(),
                        done,
                    });
                }
            }
            return Err("已有更新正在后台下载，请等待完成后重试".into());
        }
        g.next_id = g.next_id.saturating_add(1);
        let id = g.next_id;
        let done: SharedDownloadResult = Arc::new((Mutex::new(None), Condvar::new()));
        g.status = UpdateDownloadStatus {
            active: true,
            download_id: id,
            url: url.to_string(),
            sha256: expected.to_string(),
            phase: "download".into(),
            pct: 0,
            received: 0,
            total: 0,
            downloaded: None,
            error: String::new(),
        };
        g.done = Some(done);
        Ok(DownloadTicket::Owner { id })
    }

    fn update_progress(
        &self,
        id: u64,
        phase: &str,
        pct: i64,
        received: u64,
        total: u64,
    ) -> (i64, u64) {
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if !g.status.active || g.status.download_id != id {
            return (pct, received);
        }
        let (mono_pct, mono_got) = if phase == "download" && g.status.phase == "download" {
            (
                if pct >= 0 {
                    pct.max(g.status.pct)
                } else {
                    g.status.pct
                },
                received.max(g.status.received),
            )
        } else {
            (pct, received)
        };
        g.status.phase = phase.to_string();
        g.status.pct = mono_pct;
        g.status.received = mono_got;
        if total > 0 {
            g.status.total = total;
        }
        (mono_pct, mono_got)
    }

    fn finish(&self, id: u64, result: Result<DownloadedUpdate, String>) {
        let done = {
            let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            if g.status.download_id != id {
                return;
            }
            g.status.active = false;
            match &result {
                Ok(info) => {
                    g.status.phase = "done".into();
                    g.status.pct = 100;
                    g.status.received = info.bytes;
                    g.status.total = info.bytes;
                    g.status.downloaded = Some(info.clone());
                    g.status.error.clear();
                }
                Err(err) => {
                    g.status.phase = "error".into();
                    g.status.error = err.clone();
                    g.status.downloaded = None;
                }
            }
            g.done.take()
        };
        if let Some(done) = done {
            let (lock, cv) = &*done;
            let mut slot = lock.lock().unwrap_or_else(|p| p.into_inner());
            *slot = Some(result);
            cv.notify_all();
        }
    }

    fn wait_result(done: &SharedDownloadResult) -> Result<DownloadedUpdate, String> {
        let (lock, cv) = &**done;
        let mut slot = lock.lock().unwrap_or_else(|p| p.into_inner());
        while slot.is_none() {
            slot = cv.wait(slot).unwrap_or_else(|p| p.into_inner());
        }
        slot.clone()
            .unwrap_or_else(|| Err("更新下载状态异常".into()))
    }
}

static DOWNLOAD_HUB: LazyLock<DownloadHub> = LazyLock::new(DownloadHub::new);

struct DownloadGuard<'a> {
    hub: &'a DownloadHub,
    id: u64,
    finished: bool,
}

impl<'a> DownloadGuard<'a> {
    fn complete(
        mut self,
        result: Result<DownloadedUpdate, String>,
        on_done: impl FnOnce(&DownloadedUpdate),
    ) -> Result<DownloadedUpdate, String> {
        self.finished = true;
        self.hub.finish(self.id, result.clone());
        // An event listener can immediately query app_update_state or rejoin.
        // Publish only after committing the snapshot and waking existing callers.
        if let Ok(info) = &result {
            on_done(info);
        }
        result
    }
}

impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.hub
                .finish(self.id, Err("更新下载任务意外中止".into()));
        }
    }
}

fn valid_release_url(url: &str, download: bool) -> bool {
    let prefix = if download { DOWNLOAD_PREFIX } else { RELEASE_PREFIX };
    let Some(rest) = url.strip_prefix(prefix) else {
        return false;
    };
    if rest.is_empty() || url.contains('\0') || rest.contains('\\') {
        return false;
    }
    let path_only = rest.split(['?', '#']).next().unwrap_or("");
    let lower = path_only.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return false;
    }
    !path_only.split('/').any(|seg| seg == "." || seg == "..")
}

fn update_available(
    current_version: &Version,
    current_build: &str,
    latest_version: &Version,
    latest_build: &str,
) -> bool {
    if latest_version > current_version {
        return true;
    }
    latest_version == current_version
        && !current_build.is_empty()
        && current_build != "dev"
        && !latest_build.is_empty()
        && !current_build.eq_ignore_ascii_case(latest_build)
}

fn parse_manifest(raw: &str) -> Result<Manifest, String> {
    let mut manifest: Manifest =
        serde_json::from_str(raw).map_err(|e| format!("更新清单格式错误：{e}"))?;
    if manifest.schema != 1 {
        return Err(format!("不支持的更新清单版本：{}", manifest.schema));
    }
    Version::parse(&manifest.version).map_err(|e| format!("更新清单版本号无效：{e}"))?;
    if !valid_release_url(&manifest.installer_url, true) {
        return Err("更新清单的安装包地址不属于 KDock Release".into());
    }
    if !valid_sha256(&manifest.sha256) {
        return Err("更新清单缺少有效的 64 位十六进制 SHA-256".into());
    }
    manifest.sha256.make_ascii_lowercase();
    if !valid_release_url(&manifest.release_url, false) {
        return Err("更新清单的 Release 地址无效".into());
    }
    Ok(manifest)
}

fn check_manifest(
    current_version: &str,
    current_build: &str,
    raw: &str,
) -> Result<UpdateCheck, String> {
    let manifest = parse_manifest(raw)?;
    let current =
        Version::parse(current_version).map_err(|e| format!("当前应用版本号无效：{e}"))?;
    let latest =
        Version::parse(&manifest.version).map_err(|e| format!("更新清单版本号无效：{e}"))?;
    Ok(UpdateCheck {
        current_version: current.to_string(),
        current_build: current_build.to_string(),
        latest_version: latest.to_string(),
        latest_build: manifest.build.clone(),
        available: update_available(&current, current_build, &latest, &manifest.build),
        installer_url: manifest.installer_url,
        sha256: manifest.sha256,
        release_url: manifest.release_url,
        published_at: manifest.published_at,
        notes: manifest.notes,
    })
}

fn has_env_proxy() -> bool {
    PROXY_ENV_KEYS.iter().any(|key| {
        std::env::var_os(key)
            .map(|value| !value.to_string_lossy().trim().is_empty())
            .unwrap_or(false)
    })
}

fn proxy_url_from_server(value: &str) -> Option<String> {
    let raw = value.trim();
    if raw.is_empty() {
        return None;
    }

    let selected = if raw.contains('=') {
        let mut http = None;
        for part in raw.split(';') {
            let Some((name, value)) = part.split_once('=') else {
                continue;
            };
            let value = value.trim();
            if value.is_empty() {
                continue;
            }
            match name.trim().to_ascii_lowercase().as_str() {
                "https" => return Some(with_http_scheme(value)),
                "http" => http = Some(value),
                _ => {}
            }
        }
        http?
    } else {
        raw
    };

    let lower = selected.to_ascii_lowercase();
    if lower.starts_with("socks") || lower.starts_with("ftp") {
        return None;
    }
    Some(with_http_scheme(selected))
}

fn with_http_scheme(value: &str) -> String {
    if value.contains("://") {
        value.to_string()
    } else {
        format!("http://{value}")
    }
}

#[cfg(windows)]
fn windows_system_proxy() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").ok()?;
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    proxy_url_from_server(&server)
}

#[cfg(not(windows))]
fn windows_system_proxy() -> Option<String> {
    None
}

#[cfg(windows)]
fn windows_pac_proxy(url: &str) -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        .ok()?;
    let pac_url: String = key.get_value("AutoConfigURL").ok()?;
    if pac_url.trim().is_empty() {
        return None;
    }

    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpCloseHandle, WinHttpGetProxyForUrl, WinHttpOpen, WINHTTP_AUTOPROXY_CONFIG_URL,
        WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_ACCESS_TYPE_NAMED_PROXY,
        WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_PROXY_INFO,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }
    fn pwstr(value: windows_sys::core::PWSTR) -> String {
        if value.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        unsafe {
            while *value.add(len) != 0 {
                len += 1;
            }
            String::from_utf16_lossy(std::slice::from_raw_parts(value, len))
        }
    }

    let agent = wide("KDock-update");
    let pac = wide(&pac_url);
    let target = wide(url);
    unsafe {
        let session = WinHttpOpen(
            agent.as_ptr(),
            WINHTTP_ACCESS_TYPE_NO_PROXY,
            std::ptr::null(),
            std::ptr::null(),
            0,
        );
        if session.is_null() {
            return None;
        }
        let mut options = WINHTTP_AUTOPROXY_OPTIONS::default();
        options.dwFlags = WINHTTP_AUTOPROXY_CONFIG_URL;
        options.lpszAutoConfigUrl = pac.as_ptr();
        options.fAutoLogonIfChallenged = 1;
        let mut info = WINHTTP_PROXY_INFO::default();
        let ok = WinHttpGetProxyForUrl(session, target.as_ptr(), &mut options, &mut info);
        let proxy = if ok != 0 && info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
            proxy_url_from_server(&pwstr(info.lpszProxy))
        } else {
            None
        };
        if !info.lpszProxy.is_null() {
            GlobalFree(info.lpszProxy.cast());
        }
        if !info.lpszProxyBypass.is_null() {
            GlobalFree(info.lpszProxyBypass.cast());
        }
        WinHttpCloseHandle(session);
        proxy
    }
}

#[cfg(not(windows))]
fn windows_pac_proxy(_url: &str) -> Option<String> {
    None
}

fn is_loopback_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

fn update_agent(url: &str) -> Result<ureq::Agent, String> {
    let mut builder = ureq::AgentBuilder::new()
        .user_agent(concat!("KDock/", env!("CARGO_PKG_VERSION")))
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(30))
        .timeout_write(std::time::Duration::from_secs(30))
        .redirects(10);

    if is_loopback_url(url) {
        builder = builder.try_proxy_from_env(false);
    } else if !has_env_proxy() {
        if let Some(proxy_url) = windows_system_proxy().or_else(|| windows_pac_proxy(url)) {
            let proxy = ureq::Proxy::new(&proxy_url)
                .map_err(|e| format!("Windows 系统代理配置无效（{proxy_url}）：{e}"))?;
            builder = builder.proxy(proxy);
        }
    }
    Ok(builder.build())
}

fn fetch_manifest() -> Result<String, String> {
    let agent = update_agent(UPDATE_MANIFEST_URL)?;
    let response = agent
        .get(UPDATE_MANIFEST_URL)
        .set("Accept", "application/json")
        .set("Cache-Control", "no-cache")
        .set("Pragma", "no-cache")
        .timeout(std::time::Duration::from_secs(8))
        .call()
        .map_err(|e| format!("检查更新失败：{e}"))?;
    response
        .into_string()
        .map_err(|e| format!("读取更新清单失败：{e}"))
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sha256_hex(hasher: Sha256) -> String {
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn installer_file_name(url: &str) -> Result<String, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("安装包地址无效：{e}"))?;
    let name = parsed
        .path_segments()
        .and_then(|mut parts| parts.next_back())
        .unwrap_or("")
        .trim();
    let lower = name.to_ascii_lowercase();
    if !lower.starts_with("kdock_")
        || !lower.ends_with("_x64-setup.exe")
        || name.len() > 160
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err("更新清单里的安装包文件名无效".into());
    }
    Ok(name.to_string())
}

fn update_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("拿不到应用本地数据目录：{e}"))?
        .join("updates");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建更新目录失败：{e}"))?;
    Ok(dir)
}

fn install_dir_from_exe(exe: &Path) -> Option<PathBuf> {
    let dir = exe.parent()?;
    dir.join("uninstall.exe").is_file().then(|| dir.to_path_buf())
}

fn installed_app_dir() -> Option<PathBuf> {
    install_dir_from_exe(&std::env::current_exe().ok()?)
}

fn silent_installer_args() -> [&'static str; 4] {
    ["/S", "/UPDATE", "/NS", "/R"]
}

const DEFAULT_DOWNLOAD_WORKERS: usize = 6;
const DEFAULT_MIN_SEGMENTED_BYTES: u64 = 2 * 1024 * 1024;
const MIN_CHUNK_BYTES: u64 = 256 * 1024;
const MAX_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CHUNK_RETRIES: usize = 4;
const IO_BUF_BYTES: usize = 256 * 1024;
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, Copy)]
struct DownloadConfig {
    min_segmented_bytes: u64,
    chunk_size_override: Option<u64>,
    max_workers: usize,
}

impl Default for DownloadConfig {
    fn default() -> Self {
        Self {
            min_segmented_bytes: DEFAULT_MIN_SEGMENTED_BYTES,
            chunk_size_override: None,
            max_workers: DEFAULT_DOWNLOAD_WORKERS,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct DownloadState {
    version: u32,
    url: String,
    expected_sha256: String,
    #[serde(default)]
    etag: String,
    total: u64,
    chunk_size: u64,
    completed: Vec<bool>,
}

fn estimate_percent(received: u64, total: u64) -> i64 {
    if total == 0 {
        -1
    } else {
        ((received.saturating_mul(100)) / total).min(100) as i64
    }
}

fn parse_content_range_total(header: &str) -> Option<u64> {
    let rest = header.trim().strip_prefix("bytes ")?;
    let (range_part, total_part) = rest.split_once('/')?;
    if range_part.trim() == "*" || total_part.trim() == "*" {
        return None;
    }
    let total: u64 = total_part.trim().parse().ok()?;
    (total > 0).then_some(total)
}

fn content_range_matches(
    header: &str,
    expected_start: u64,
    expected_end: u64,
    expected_total: u64,
) -> bool {
    let Some(rest) = header.trim().strip_prefix("bytes ") else {
        return false;
    };
    let Some((range, total)) = rest.split_once('/') else {
        return false;
    };
    let Some((s, e)) = range.split_once('-') else {
        return false;
    };
    s.trim().parse::<u64>().ok() == Some(expected_start)
        && e.trim().parse::<u64>().ok() == Some(expected_end)
        && (total.trim() == "*" || total.trim().parse::<u64>().ok() == Some(expected_total))
}

fn compute_chunk_size(total: u64, override_size: Option<u64>) -> u64 {
    if let Some(size) = override_size {
        return size.max(1);
    }
    if total >= 16 * 1024 * 1024 {
        MAX_CHUNK_BYTES
    } else {
        (total / 12).clamp(MIN_CHUNK_BYTES, MAX_CHUNK_BYTES)
    }
}

fn chunk_bounds(idx: usize, chunk_size: u64, total: u64) -> (u64, u64) {
    let start = (idx as u64).saturating_mul(chunk_size);
    let end = start.saturating_add(chunk_size).min(total).saturating_sub(1);
    (start, end)
}

fn hash_file_sha256(path: &Path) -> Result<(u64, String), String> {
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("读取安装包失败：{e}"))?;
    hash_installer(&mut file)
}

fn hash_installer(file: &mut std::fs::File) -> Result<(u64, String), String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; IO_BUF_BYTES];
    let mut bytes = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取安装包失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        bytes += n as u64;
    }
    Ok((bytes, sha256_hex(hasher)))
}

fn load_resume_state(
    state_path: &Path,
    part_path: &Path,
    url: &str,
    expected: &str,
    total: u64,
    chunk_size: u64,
    chunk_count: usize,
) -> Option<DownloadState> {
    if !valid_sha256(expected) {
        return None;
    }
    let part_len = part_path.metadata().ok()?.len();
    if part_len != total {
        return None;
    }
    let raw = std::fs::read_to_string(state_path).ok()?;
    let state: DownloadState = serde_json::from_str(&raw).ok()?;
    if state.version != 1
        || state.url != url
        || state.expected_sha256 != expected
        || state.total != total
        || state.chunk_size != chunk_size
        || state.completed.len() != chunk_count
    {
        return None;
    }
    Some(state)
}

fn save_resume_state(state_path: &Path, state: &DownloadState) -> Result<(), String> {
    crate::atomic_file::write_json(state_path, state)
}

fn publish_installer(part: &Path, dst: &Path) -> Result<(), String> {
    // The verified .part is already in the destination directory. Never
    // unlink the previous installer before the OS replaces it.
    std::fs::OpenOptions::new()
        .write(true)
        .open(part)
        .and_then(|file| file.sync_all())
        .map_err(|e| format!("同步安装包失败：{e}"))?;
    std::fs::rename(part, dst).map_err(|e| format!("替换安装包 {} 失败：{e}", dst.display()))
}

enum RefreshUrlError {
    Gone(u16),
    Other,
}

fn refresh_range_url(original_url: &str) -> Result<String, RefreshUrlError> {
    let agent = update_agent(original_url).map_err(|_| RefreshUrlError::Other)?;
    let resp = agent
        .get(original_url)
        .set("Accept", "application/octet-stream")
        .set("Range", "bytes=0-0")
        .timeout(Duration::from_secs(30))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code @ (404 | 410), _) => RefreshUrlError::Gone(code),
            _ => RefreshUrlError::Other,
        })?;
    let resolved = resp.get_url().to_string();
    let _ = std::io::copy(&mut resp.into_reader().take(16), &mut std::io::sink());
    Ok(resolved)
}

fn stream_response_to_part<F>(
    response: ureq::Response,
    part: &Path,
    expected: &str,
    mut progress: F,
) -> Result<(u64, String), String>
where
    F: FnMut(&str, i64, u64, u64),
{
    let total: u64 = response
        .header("Content-Length")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let mut reader = response.into_reader();
    let file = std::fs::File::create(part)
        .map_err(|e| format!("创建临时安装包失败：{e}"))?;
    let mut out = BufWriter::with_capacity(IO_BUF_BYTES, file);
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_pct = -2i64;
    let mut last_emit = Instant::now();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(n) => n,
            Err(e) => {
                drop(out);
                std::fs::remove_file(part).ok();
                return Err(format!(
                    "下载中断（已接收 {} MB）：{e}",
                    received / 1_048_576
                ));
            }
        };
        if n == 0 {
            break;
        }
        out.write_all(&buf[..n])
            .map_err(|e| format!("写入临时安装包失败：{e}"))?;
        hasher.update(&buf[..n]);
        received += n as u64;
        let pct = estimate_percent(received, total);
        if pct != last_pct || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
            last_pct = pct;
            last_emit = Instant::now();
            progress("download", pct, received, total);
        }
    }
    out.flush()
        .map_err(|e| format!("刷新临时安装包失败：{e}"))?;
    drop(out);
    if total > 0 && received != total {
        std::fs::remove_file(part).ok();
        return Err(format!(
            "下载不完整：收到 {received} 字节，应为 {total} 字节"
        ));
    }
    progress("verify", 100, received, total);
    let actual = sha256_hex(hasher);
    if actual != expected {
        std::fs::remove_file(part).ok();
        return Err(format!(
            "安装包 SHA-256 校验失败：期望 {expected}，实际 {actual}"
        ));
    }
    Ok((received, actual))
}

fn download_segmented<F>(
    original_url: &str,
    resolved_url: String,
    etag: &str,
    total: u64,
    part: &Path,
    state_path: &Path,
    expected: &str,
    config: DownloadConfig,
    progress: &mut F,
) -> Result<(u64, String), String>
where
    F: FnMut(&str, i64, u64, u64) + Send,
{
    let chunk_size = compute_chunk_size(total, config.chunk_size_override);
    let chunk_count = total.div_ceil(chunk_size) as usize;
    let state = match load_resume_state(
        state_path,
        part,
        original_url,
        expected,
        total,
        chunk_size,
        chunk_count,
    ) {
        Some(existing) => existing,
        None => {
            let fresh = DownloadState {
                version: 1,
                url: original_url.to_string(),
                expected_sha256: expected.to_string(),
                etag: etag.to_string(),
                total,
                chunk_size,
                completed: vec![false; chunk_count],
            };
            save_resume_state(state_path, &fresh)?;
            let file =
                std::fs::File::create(part).map_err(|e| format!("创建临时安装包失败：{e}"))?;
            file.set_len(total)
                .map_err(|e| format!("预分配安装包空间失败：{e}"))?;
            fresh
        }
    };

    let mut initial_received = 0u64;
    let mut pending = VecDeque::new();
    for (idx, &done) in state.completed.iter().enumerate() {
        let (start, end) = chunk_bounds(idx, chunk_size, total);
        if done {
            initial_received += end - start + 1;
        } else {
            pending.push_back(idx);
        }
    }

    let initial_pct = estimate_percent(initial_received, total);
    progress("download", initial_pct, initial_received, total);

    if !pending.is_empty() {
        let worker_count = config.max_workers.max(1).min(pending.len());
        let queue = Arc::new(Mutex::new(pending));
        let state_mu = Arc::new(Mutex::new(state));
        let received = Arc::new(AtomicU64::new(initial_received));
        let failed = Arc::new(AtomicBool::new(false));
        let first_err: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let active_url = Arc::new(RwLock::new(resolved_url));
        let refresh_mu = Arc::new(Mutex::new(()));
        let progress_mu = Mutex::new((&mut *progress, initial_pct, initial_received, Instant::now()));

        std::thread::scope(|scope| {
            for _ in 0..worker_count {
                let queue = Arc::clone(&queue);
                let state_mu = Arc::clone(&state_mu);
                let received = Arc::clone(&received);
                let failed = Arc::clone(&failed);
                let first_err = Arc::clone(&first_err);
                let active_url = Arc::clone(&active_url);
                let refresh_mu = Arc::clone(&refresh_mu);
                let progress_mu = &progress_mu;

                scope.spawn(move || {
                    let mut file = match std::fs::OpenOptions::new().write(true).open(part) {
                        Ok(f) => f,
                        Err(e) => {
                            failed.store(true, Ordering::Relaxed);
                            let mut err = first_err.lock().unwrap_or_else(|p| p.into_inner());
                            if err.is_none() {
                                *err = Some(format!("打开临时安装包失败：{e}"));
                            }
                            return;
                        }
                    };
                    let mut agent: Option<ureq::Agent> = None;
                    let mut buf = vec![0u8; 64 * 1024];

                    loop {
                        if failed.load(Ordering::Relaxed) {
                            break;
                        }
                        let idx = {
                            let mut q = queue.lock().unwrap_or_else(|p| p.into_inner());
                            q.pop_front()
                        };
                        let Some(idx) = idx else {
                            break;
                        };
                        let (start, end) = chunk_bounds(idx, chunk_size, total);
                        let expected_len = end - start + 1;
                        let range_header = format!("bytes={start}-{end}");
                        let mut chunk_ok = false;
                        let mut last_err = String::new();

                        for attempt in 0..=MAX_CHUNK_RETRIES {
                            if failed.load(Ordering::Relaxed) {
                                break;
                            }
                            if attempt > 0 {
                                let delay_ms = match attempt {
                                    1 => 300,
                                    2 => 800,
                                    3 => 1500,
                                    _ => 2500,
                                };
                                std::thread::sleep(Duration::from_millis(delay_ms));
                                agent = None;
                            }

                            let target_url = active_url
                                .read()
                                .unwrap_or_else(|p| p.into_inner())
                                .clone();
                            if agent.is_none() {
                                match update_agent(&target_url) {
                                    Ok(built) => agent = Some(built),
                                    Err(e) => {
                                        last_err = e;
                                        continue;
                                    }
                                }
                            }

                            let resp = match agent
                                .as_ref()
                                .unwrap()
                                .get(&target_url)
                                .set("Accept", "application/octet-stream")
                                .set("Range", &range_header)
                                .timeout(Duration::from_secs(90))
                                .call()
                            {
                                Ok(r) => r,
                                Err(ureq::Error::Status(code @ (403 | 404 | 410), _)) => {
                                    // GitHub Release 签名直链（SAS token）可能在慢速下载或断点续传时过期，
                                    // 遇 403/404/410 回源原 Release 地址刷新签名链接后重试（加锁避免并发重复刷新）。
                                    last_err = format!("分片请求返回 HTTP {code}");
                                    let _guard = refresh_mu.lock().unwrap_or_else(|p| p.into_inner());
                                    let current = active_url
                                        .read()
                                        .unwrap_or_else(|p| p.into_inner())
                                        .clone();
                                    if current == target_url {
                                        match refresh_range_url(original_url) {
                                            Ok(fresh) => {
                                                *active_url
                                                    .write()
                                                    .unwrap_or_else(|p| p.into_inner()) = fresh;
                                            }
                                            Err(RefreshUrlError::Gone(gone)) => {
                                                // 滚动 Release 已覆盖旧版安装包，直接中止重试交给上层刷新清单。
                                                last_err = format!("安装包地址已失效（status code {gone}）");
                                                break;
                                            }
                                            Err(RefreshUrlError::Other) => {}
                                        }
                                    }
                                    agent = None;
                                    continue;
                                }
                                Err(e) => {
                                    last_err = format!("分片下载失败：{e}");
                                    agent = None;
                                    continue;
                                }
                            };

                            if resp.status() != 206 {
                                last_err = format!(
                                    "服务器未返回 206 分片响应（HTTP {}）",
                                    resp.status()
                                );
                                agent = None;
                                continue;
                            }
                            if let Some(cr) = resp.header("Content-Range") {
                                if !content_range_matches(cr, start, end, total) {
                                    last_err = format!("分片范围不匹配：{cr}");
                                    agent = None;
                                    continue;
                                }
                            }

                            if let Err(e) = file.seek(SeekFrom::Start(start)) {
                                last_err = format!("定位临时安装包失败：{e}");
                                break;
                            }
                            let mut writer = BufWriter::with_capacity(IO_BUF_BYTES, &mut file);
                            let mut reader = resp.into_reader();
                            let mut attempt_got = 0u64;
                            let mut stream_err: Option<String> = None;

                            while attempt_got < expected_len {
                                let remaining = (expected_len - attempt_got) as usize;
                                let read_cap = buf.len().min(remaining);
                                match reader.read(&mut buf[..read_cap]) {
                                    Ok(0) => {
                                        stream_err = Some(format!(
                                            "分片数据不完整：收到 {attempt_got} / {expected_len} 字节"
                                        ));
                                        break;
                                    }
                                    Ok(n) => {
                                        if let Err(e) = writer.write_all(&buf[..n]) {
                                            stream_err = Some(format!("写入临时安装包失败：{e}"));
                                            break;
                                        }
                                        attempt_got += n as u64;
                                        let now_got = received
                                            .fetch_add(n as u64, Ordering::Relaxed)
                                            .saturating_add(n as u64)
                                            .min(total);
                                        if let Ok(mut pg) = progress_mu.try_lock() {
                                            let mono_got = now_got.max(pg.2);
                                            let pct = estimate_percent(mono_got, total).max(pg.1);
                                            if pct != pg.1
                                                || pg.3.elapsed() >= PROGRESS_EMIT_INTERVAL
                                            {
                                                pg.1 = pct;
                                                pg.2 = mono_got;
                                                pg.3 = Instant::now();
                                                (pg.0)("download", pct, mono_got, total);
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        stream_err = Some(format!("读取分片中断：{e}"));
                                        break;
                                    }
                                }
                            }

                            if stream_err.is_none() {
                                // 触发一次 EOF 读让 ureq 感知响应结束并把 TLS 连接放回 Keep-Alive 连接池
                                let mut eof = [0u8; 1];
                                match reader.read(&mut eof) {
                                    Ok(0) => {}
                                    Ok(_) => {
                                        stream_err = Some("分片响应超出预期长度".into());
                                    }
                                    Err(e) => {
                                        stream_err = Some(format!("读取分片尾失败：{e}"));
                                    }
                                }
                            }
                            if stream_err.is_none() {
                                if let Err(e) = writer.flush().and_then(|_| writer.get_ref().sync_data()) {
                                    stream_err = Some(format!("刷新临时安装包失败：{e}"));
                                }
                            }
                            drop(writer);

                            if let Some(err) = stream_err {
                                received.fetch_sub(attempt_got, Ordering::Relaxed);
                                last_err = err;
                                agent = None;
                                continue;
                            }

                            let mut st = state_mu.lock().unwrap_or_else(|p| p.into_inner());
                            st.completed[idx] = true;
                            if let Err(e) = save_resume_state(state_path, &st) {
                                st.completed[idx] = false;
                                failed.store(true, Ordering::Relaxed);
                                let mut error = first_err.lock().unwrap_or_else(|p| p.into_inner());
                                *error = Some(format!("保存下载断点失败：{e}"));
                                return;
                            }
                            chunk_ok = true;
                            break;
                        }

                        if !chunk_ok {
                            failed.store(true, Ordering::Relaxed);
                            let mut err = first_err.lock().unwrap_or_else(|p| p.into_inner());
                            if err.is_none() {
                                let got_mb = received.load(Ordering::Relaxed) / 1_048_576;
                                *err = Some(format!(
                                    "下载中断（已保存断点 {got_mb} MB，可点击重试继续）：{last_err}"
                                ));
                            }
                            break;
                        }
                    }
                });
            }
        });

        let maybe_err = first_err.lock().unwrap_or_else(|p| p.into_inner()).take();
        if let Some(err) = maybe_err {
            return Err(err);
        }
    }

    progress("verify", 100, total, total);
    let (bytes, actual) = hash_file_sha256(part)?;
    if bytes != total {
        std::fs::remove_file(part).ok();
        std::fs::remove_file(state_path).ok();
        return Err(format!("下载不完整：收到 {bytes} 字节，应为 {total} 字节"));
    }
    if actual != expected {
        std::fs::remove_file(part).ok();
        std::fs::remove_file(state_path).ok();
        return Err(format!(
            "安装包 SHA-256 校验失败：期望 {expected}，实际 {actual}"
        ));
    }
    std::fs::remove_file(state_path).ok();
    Ok((bytes, actual))
}

fn download_to_path<F>(
    url: &str,
    dst: &Path,
    expected_sha256: &str,
    progress: F,
) -> Result<(u64, String), String>
where
    F: FnMut(&str, i64, u64, u64) + Send,
{
    download_to_path_with_config(url, dst, expected_sha256, DownloadConfig::default(), progress)
}

fn download_to_path_with_config<F>(
    url: &str,
    dst: &Path,
    expected_sha256: &str,
    config: DownloadConfig,
    mut progress: F,
) -> Result<(u64, String), String>
where
    F: FnMut(&str, i64, u64, u64) + Send,
{
    if !valid_sha256(expected_sha256) {
        return Err("安装包 SHA-256 格式无效".into());
    }
    let expected = expected_sha256.to_ascii_lowercase();
    if dst.is_file() {
        let (bytes, actual) = hash_file_sha256(dst)?;
        if actual == expected {
            progress("verify", 100, bytes, bytes);
            return Ok((bytes, actual));
        }
    }

    let name = dst
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "KDock-update.exe".into());
    let part = dst.with_file_name(format!("{name}.part"));
    let state_path = dst.with_file_name(format!("{name}.part.json"));
    progress("download", 0, 0, 0);

    let agent = update_agent(url)?;
    let probe = agent
        .get(url)
        .set("Accept", "application/octet-stream")
        .set("Range", "bytes=0-0")
        .timeout(Duration::from_secs(900))
        .call();

    let (received, actual) = match probe {
        Ok(resp) if resp.status() == 206 => {
            let resolved_url = resp.get_url().to_string();
            let etag = resp.header("ETag").unwrap_or("").trim().to_string();
            let total = resp
                .header("Content-Range")
                .and_then(parse_content_range_total);
            let _ = std::io::copy(&mut resp.into_reader().take(16), &mut std::io::sink());

            if let Some(total) = total.filter(|&t| t >= config.min_segmented_bytes) {
                download_segmented(
                    url,
                    resolved_url,
                    &etag,
                    total,
                    &part,
                    &state_path,
                    &expected,
                    config,
                    &mut progress,
                )?
            } else {
                std::fs::remove_file(&part).ok();
                std::fs::remove_file(&state_path).ok();
                let resp = agent
                    .get(&resolved_url)
                    .set("Accept", "application/octet-stream")
                    .timeout(Duration::from_secs(900))
                    .call()
                    .map_err(|e| format!("下载更新失败：{e}"))?;
                stream_response_to_part(resp, &part, &expected, &mut progress)?
            }
        }
        Ok(resp) => {
            // 服务器不支持 Range（直接返回 200 全量响应）：复用本次连接流式写入，不浪费往返。
            std::fs::remove_file(&part).ok();
            std::fs::remove_file(&state_path).ok();
            stream_response_to_part(resp, &part, &expected, &mut progress)?
        }
        Err(ureq::Error::Status(416, _)) => {
            std::fs::remove_file(&part).ok();
            std::fs::remove_file(&state_path).ok();
            let resp = agent
                .get(url)
                .set("Accept", "application/octet-stream")
                .timeout(Duration::from_secs(900))
                .call()
                .map_err(|e| format!("下载更新失败：{e}"))?;
            stream_response_to_part(resp, &part, &expected, &mut progress)?
        }
        Err(e) => return Err(format!("下载更新失败：{e}")),
    };

    publish_installer(&part, dst)?;
    Ok((received, actual))
}

#[tauri::command]
pub fn app_update_state() -> UpdateDownloadStatus {
    DOWNLOAD_HUB.status()
}

#[tauri::command]
pub async fn app_update_download(
    app: AppHandle,
    url: String,
    sha256: String,
) -> Result<DownloadedUpdate, String> {
    if !valid_release_url(&url, true) {
        return Err("更新地址不属于 KDock Release".into());
    }
    if !valid_sha256(&sha256) {
        return Err("安装包 SHA-256 格式无效".into());
    }
    let expected = sha256.to_ascii_lowercase();
    match DOWNLOAD_HUB.begin_or_join(&url, &expected)? {
        DownloadTicket::Joined { status, done } => {
            // 页面刷新后前端重连进行中的后台下载：立刻回放当前进度快照并共享同一次下载结果，
            // 绝不启动第二个并发下载去踩同一个 .part 文件或交替发出倒退的进度事件。
            let _ = app.emit(
                "app-update://progress",
                serde_json::json!({
                    "phase": status.phase,
                    "pct": status.pct,
                    "received": status.received,
                    "total": status.total,
                    "url": status.url,
                    "downloadId": status.download_id,
                }),
            );
            tauri::async_runtime::spawn_blocking(move || DownloadHub::wait_result(&done))
                .await
                .map_err(|e| format!("更新下载任务失败：{e}"))?
        }
        DownloadTicket::Owner { id } => {
            let name = match installer_file_name(&url) {
                Ok(n) => n,
                Err(e) => {
                    DOWNLOAD_HUB.finish(id, Err(e.clone()));
                    return Err(e);
                }
            };
            let dir = match update_dir(&app) {
                Ok(d) => d,
                Err(e) => {
                    DOWNLOAD_HUB.finish(id, Err(e.clone()));
                    return Err(e);
                }
            };
            let dst = dir.join(name);
            let install_dir = installed_app_dir();
            let task_app = app.clone();
            let url_for_event = url.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let guard = DownloadGuard {
                    hub: &DOWNLOAD_HUB,
                    id,
                    finished: false,
                };
                let res = fetch_manifest()
                    .and_then(|raw| authorize_download(&raw, &url, &expected))
                    .and_then(|_| {
                        download_to_path(&url, &dst, &expected, |phase, pct, got, total| {
                            let (mono_pct, mono_got) =
                                DOWNLOAD_HUB.update_progress(id, phase, pct, got, total);
                            let _ = task_app.emit(
                                "app-update://progress",
                                serde_json::json!({
                                    "phase": phase,
                                    "pct": mono_pct,
                                    "received": mono_got,
                                    "total": total,
                                    "url": url_for_event,
                                    "downloadId": id,
                                }),
                            );
                        })
                    })
                    .map(|(bytes, actual)| DownloadedUpdate {
                        path: dst.to_string_lossy().to_string(),
                        sha256: actual,
                        bytes,
                        verified: true,
                        silent_update: install_dir.is_some(),
                        install_dir: install_dir
                            .map(|path| path.to_string_lossy().to_string())
                            .unwrap_or_default(),
                    });
                guard.complete(res, |info| {
                    let _ = app.emit(
                        "app-update://progress",
                        serde_json::json!({
                            "phase": "done",
                            "pct": 100,
                            "received": info.bytes,
                            "total": info.bytes,
                            "url": url,
                            "downloadId": id,
                        }),
                    );
                })
            })
            .await
            .map_err(|e| format!("更新下载任务失败：{e}"))?
        }
    }
}

// The IPC request and restored ready state are not sources of trust.
// Bind both the URL and its digest to the current fixed Release manifest.
fn authorize_download(raw: &str, url: &str, expected: &str) -> Result<(), String> {
    let manifest = parse_manifest(raw)?;
    if url != manifest.installer_url || !manifest.sha256.eq_ignore_ascii_case(expected) {
        return Err("安装包地址或 SHA-256 与当前更新清单不一致，请重新检查更新".into());
    }
    Ok(())
}

struct VerifiedInstaller {
    path: PathBuf,
    // On Windows, block writes and replacement until process creation returns.
    _file: std::fs::File,
}

fn verify_installer(base: &Path, requested: &Path, raw: &str) -> Result<VerifiedInstaller, String> {
    let manifest = parse_manifest(raw)?;
    let expected_name = installer_file_name(&manifest.installer_url)?;
    let base = base
        .canonicalize()
        .map_err(|e| format!("解析更新目录失败：{e}"))?;
    let path = requested
        .canonicalize()
        .map_err(|e| format!("安装包不存在或无法访问：{e}"))?;
    if path.parent() != Some(base.as_path()) || !path.is_file() || requested.is_symlink() {
        return Err("拒绝启动非更新目录内的常规文件".into());
    }
    if !path
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case(&expected_name))
    {
        return Err("安装包文件名与当前更新清单不一致，请重新下载".into());
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ
    }
    let mut file = options
        .open(&path)
        .map_err(|e| format!("打开安装包失败：{e}"))?;
    let (bytes, actual) = hash_installer(&mut file)?;
    if bytes == 0 || actual != manifest.sha256 {
        return Err("安装包 SHA-256 校验失败，请重新下载".into());
    }
    Ok(VerifiedInstaller { path, _file: file })
}

// This command remains the only launch path, invoked after the user's
// explicit confirmation. Neither check, download nor state recovery runs it.
#[tauri::command]
pub async fn app_update_launch(
    app: AppHandle,
    path: String,
    silent: Option<bool>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = update_dir(&app)?;
        let verified = verify_installer(&base, Path::new(&path), &fetch_manifest()?)?;
        launch_verified(&verified, silent.unwrap_or(false))
    })
    .await
    .map_err(|e| format!("更新安装任务失败：{e}"))?
}

fn launch_verified(verified: &VerifiedInstaller, silent: bool) -> Result<(), String> {
    let file = &verified.path;
    let mut command = std::process::Command::new(file);
    if let Some(parent) = file.parent() {
        command.current_dir(parent);
    }
    if silent {
        if installed_app_dir().is_none() {
            return Err("未检测到 KDock 安装版，请使用手动安装".into());
        }
        command.args(silent_installer_args());
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_BREAKAWAY_FROM_JOB);
    command
        .spawn()
        .map_err(|e| format!("启动安装程序失败：{e}"))?;
    Ok(())
}

/// Startup-only check. The frontend calls this once, outside the UI-ready path.
#[tauri::command]
pub async fn app_update_check(app: AppHandle) -> Result<UpdateCheck, String> {
    let current_version = app.package_info().version.to_string();
    let current_build = env!("KDOCK_BUILD_ID").to_string();
    tauri::async_runtime::spawn_blocking(move || {
        check_manifest(&current_version, &current_build, &fetch_manifest()?)
    })
    .await
    .map_err(|e| format!("检查更新任务失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    fn manifest(version: &str, build: &str) -> String {
        serde_json::json!({
            "schema": 1,
            "version": version,
            "build": build,
            "published_at": "2026-11-02T00:00:00Z",
            "notes": "test",
            "installer_url": "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.1_x64-setup.exe",
            "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "release_url": "https://github.com/Kyin-code/KDock/releases/tag/test-latest"
        })
        .to_string()
    }

    #[test]
    fn version_and_build_comparison_handles_rolling_test_builds() {
        let newer = check_manifest("0.3.0", "aaaa", &manifest("0.3.1", "bbbb")).unwrap();
        assert!(newer.available);

        let same = check_manifest("0.3.1", "bbbb", &manifest("0.3.1", "bbbb")).unwrap();
        assert!(!same.available);

        let rebuild = check_manifest("0.3.1", "aaaa", &manifest("0.3.1", "bbbb")).unwrap();
        assert!(rebuild.available);

        let local_dev =
            check_manifest("0.3.1", "dev", &manifest("0.3.1", "bbbb")).unwrap();
        assert!(!local_dev.available);

        let older = check_manifest("0.3.2", "cccc", &manifest("0.3.1", "bbbb")).unwrap();
        assert!(!older.available);
    }

    #[test]
    fn update_manifest_rejects_external_download_urls() {
        let mut value: serde_json::Value =
            serde_json::from_str(&manifest("0.3.1", "bbbb")).unwrap();
        value["installer_url"] = serde_json::json!("https://example.com/setup.exe");
        let err = parse_manifest(&value.to_string()).unwrap_err();
        assert!(err.contains("不属于 KDock Release"));
    }

    #[test]
    fn update_manifest_requires_exact_sha256_for_download_and_launch() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("KDock_0.3.1_x64-setup.exe");
        std::fs::write(&file, b"test fixture").unwrap();
        let base = manifest("0.3.1", "bbbb");
        let url = parse_manifest(&base).unwrap().installer_url;
        for sha in [
            None,
            Some(String::new()),
            Some("a".repeat(63)),
            Some("g".repeat(64)),
            Some("a".repeat(65)),
            Some(format!("{} ", "a".repeat(64))),
        ] {
            let mut value: serde_json::Value = serde_json::from_str(&base).unwrap();
            if let Some(ref digest) = sha {
                value["sha256"] = serde_json::json!(digest);
            } else {
                value.as_object_mut().unwrap().remove("sha256");
            }
            let raw = value.to_string();
            assert!(check_manifest("0.3.0", "old", &raw).is_err());
            assert!(authorize_download(&raw, &url, &"a".repeat(64)).is_err());
            assert!(verify_installer(tmp.path(), &file, &raw).is_err());
            let err = download_to_path(
                "invalid",
                &file,
                sha.as_deref().unwrap_or(""),
                |_, _, _, _| panic!("no download expected"),
            )
            .unwrap_err();
            assert!(err.contains("SHA-256"));
            assert_eq!(std::fs::read(&file).unwrap(), b"test fixture");
        }
    }

    #[test]
    fn download_binds_the_request_to_the_current_release() {
        let raw = manifest("0.3.1", "bbbb");
        let url = parse_manifest(&raw).unwrap().installer_url;
        assert!(authorize_download(&raw, &url, &"A".repeat(64)).is_ok());
        assert!(authorize_download(&raw, &url, &"b".repeat(64)).is_err());
        assert!(authorize_download(&raw, &url.replace("0.3.1", "0.3.0"), &"a".repeat(64)).is_err());
        assert!(authorize_download(&raw, &url, "").is_err());
    }

    #[test]
    fn launch_rehashes_ready_file_and_rejects_tampering_and_old_manifests() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("updates");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("KDock_0.3.1_x64-setup.exe");
        let body = b"local installer fixture";
        std::fs::write(&file, body).unwrap();
        let mut value: serde_json::Value =
            serde_json::from_str(&manifest("0.3.1", "bbbb")).unwrap();
        let sha = format!("{:X}", Sha256::digest(body));
        assert_eq!(sha.len(), 64);
        value["sha256"] = serde_json::json!(sha);
        let raw = value.to_string();
        let checked = verify_installer(&dir, &file, &raw).unwrap();
        assert_eq!(checked.path, file.canonicalize().unwrap());
        #[cfg(windows)]
        assert!(std::fs::write(&file, b"replacement").is_err());
        drop(checked);
        assert!(verify_installer(&dir, &file, &manifest("0.3.1", "later")).is_err());
        let outside = tmp.path().join(file.file_name().unwrap());
        std::fs::write(&outside, body).unwrap();
        assert!(verify_installer(&dir, &outside, &raw).is_err());
        let wrong = dir.join("KDock_0.3.0_x64-setup.exe");
        std::fs::write(&wrong, body).unwrap();
        assert!(verify_installer(&dir, &wrong, &raw).is_err());
        std::fs::write(&file, b"edited after download").unwrap();
        assert!(verify_installer(&dir, &file, &raw).is_err());
    }

    #[test]
    #[ignore = "requires access to the public GitHub release"]
    fn live_rolling_update_manifest_is_readable() {
        let raw = fetch_manifest().expect("fetch live update manifest");
        let info = check_manifest("0.3.12", "historical-build", &raw).expect("parse live manifest");
        assert!(info.available, "0.3.12 should see the newer rolling build");
        assert!(info.installer_url.starts_with(DOWNLOAD_PREFIX));
        assert!(valid_sha256(&info.sha256));
    }

    #[test]
    fn windows_proxy_server_prefers_https_then_http() {
        assert_eq!(
            proxy_url_from_server("http=127.0.0.1:7891;https=127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(
            proxy_url_from_server("http=127.0.0.1:7891"),
            Some("http://127.0.0.1:7891".into())
        );
        assert_eq!(
            proxy_url_from_server("127.0.0.1:7890"),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(proxy_url_from_server("socks=127.0.0.1:7890"), None);
        assert_eq!(proxy_url_from_server(""), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_system_proxy_is_valid_when_enabled() {
        if let Some(url) = windows_system_proxy() {
            assert!(ureq::Proxy::new(&url).is_ok(), "invalid Windows proxy: {url}");
        }
    }

    #[test]
    fn loopback_downloads_never_use_system_proxy() {
        assert!(is_loopback_url(
            "http://127.0.0.1:9876/KDock_0.3.5_x64-setup.exe"
        ));
        assert!(is_loopback_url(
            "http://localhost:9876/KDock_0.3.5_x64-setup.exe"
        ));
        assert!(!is_loopback_url(
            "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.5_x64-setup.exe"
        ));
    }

    #[test]
    fn silent_installer_reuses_previous_location_and_restarts() {
        assert_eq!(silent_installer_args(), ["/S", "/UPDATE", "/NS", "/R"]);
    }

    #[test]
    fn silent_update_is_only_enabled_for_an_installed_copy() {
        let temp = std::env::temp_dir().join(format!(
            "kdock-installed-copy-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp).unwrap();
        let exe = temp.join("kdock.exe");
        std::fs::write(&exe, b"exe").unwrap();
        assert_eq!(install_dir_from_exe(&exe), None);
        std::fs::write(temp.join("uninstall.exe"), b"uninstaller").unwrap();
        assert_eq!(install_dir_from_exe(&exe).as_deref(), Some(temp.as_path()));
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn update_installer_name_is_strict() {
        assert_eq!(
            installer_file_name(
                "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.5_x64-setup.exe"
            )
            .unwrap(),
            "KDock_0.3.5_x64-setup.exe"
        );
        assert!(installer_file_name("https://github.com/Kyin-code/KDock/releases/download/test-latest/other.exe").is_err());
        assert!(installer_file_name("https://github.com/Kyin-code/KDock/releases/download/test-latest/../x.exe").is_err());
    }

    fn serve_once(body: Vec<u8>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 2048];
            let _ = stream.read(&mut request);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.write_all(&body).unwrap();
        });
        format!("http://{addr}/KDock_0.3.5_x64-setup.exe")
    }

    #[test]
    fn installer_commit_failure_keeps_old_package_and_resume_errors_propagate() {
        let temp = tempfile::tempdir().unwrap();
        let dst = temp.path().join("package.exe");
        let part = temp.path().join("package.exe.part");
        std::fs::write(&dst, b"previous").unwrap();
        assert!(publish_installer(&part, &dst).is_err());
        assert_eq!(std::fs::read(&dst).unwrap(), b"previous");
        std::fs::write(&part, b"next").unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _hold = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(1)
                .open(&dst)
                .unwrap();
            assert!(publish_installer(&part, &dst).is_err());
            assert_eq!(std::fs::read(&dst).unwrap(), b"previous");
            assert!(part.is_file());
        }
        publish_installer(&part, &dst).unwrap();
        assert_eq!(std::fs::read(&dst).unwrap(), b"next");
        assert!(!part.exists());
        let state = DownloadState {
            version: 1,
            url: String::new(),
            expected_sha256: String::new(),
            etag: "one".into(),
            total: 4,
            chunk_size: 4,
            completed: vec![false],
        };
        let state_path = temp.path().join("package.exe.part.json");
        std::fs::create_dir(&state_path).unwrap();
        assert!(save_resume_state(&state_path, &state).is_err());
    }

    #[test]
    fn update_download_verifies_hash_and_removes_bad_partial_file() {
        let temp = std::env::temp_dir().join(format!(
            "kdock-app-update-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp).unwrap();
        let dst = temp.join("KDock_0.3.5_x64-setup.exe");
        let body = b"fake installer payload".to_vec();
        let mut hasher = Sha256::new();
        hasher.update(&body);
        let hash = sha256_hex(hasher);

        let url = serve_once(body.clone());
        let (bytes, actual) =
            download_to_path(&url, &dst, &hash, |_, _, _, _| {}).unwrap();
        assert_eq!(bytes as usize, body.len());
        assert_eq!(actual, hash);
        assert_eq!(std::fs::read(&dst).unwrap(), body);
        #[cfg(windows)]
        assert!(
            std::fs::read(format!("{}:Zone.Identifier", dst.display())).is_err(),
            "程序内下载不应写入 Mark-of-the-Web"
        );

        std::fs::remove_file(&dst).unwrap();
        let url = serve_once(body);
        let bad = "0".repeat(64);
        let err = download_to_path(&url, &dst, &bad, |_, _, _, _| {}).unwrap_err();
        assert!(err.contains("校验失败"));
        assert!(!dst.exists());
        assert!(!dst.with_file_name("KDock_0.3.5_x64-setup.exe.part").exists());
        let _ = std::fs::remove_dir_all(temp);
    }

    fn parse_request_range(req: &str) -> Option<(u64, u64)> {
        for line in req.lines() {
            if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("range") {
                    let rest = v.trim().strip_prefix("bytes=")?;
                    let (s, e) = rest.split_once('-')?;
                    return Some((s.trim().parse().ok()?, e.trim().parse().ok()?));
                }
            }
        }
        None
    }

    struct RangeServer {
        url: String,
        stop: Arc<AtomicBool>,
        range_requests: Arc<AtomicU64>,
        redirect_hits: Arc<AtomicU64>,
    }

    impl Drop for RangeServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
        }
    }

    fn spawn_range_server(
        body: Vec<u8>,
        fail_after_chunks: Option<u64>,
        expire_first_cdn_once: bool,
    ) -> RangeServer {
        let cdn_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        cdn_listener.set_nonblocking(true).unwrap();
        let cdn_addr = cdn_listener.local_addr().unwrap();

        let origin_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        origin_listener.set_nonblocking(true).unwrap();
        let origin_addr = origin_listener.local_addr().unwrap();

        let stop = Arc::new(AtomicBool::new(false));
        let range_requests = Arc::new(AtomicU64::new(0));
        let redirect_hits = Arc::new(AtomicU64::new(0));
        let cdn_gen = Arc::new(AtomicU64::new(1));
        let expired_once = Arc::new(AtomicBool::new(false));

        // Origin server: always 302 redirects to current CDN token URL.
        {
            let stop = Arc::clone(&stop);
            let redirect_hits = Arc::clone(&redirect_hits);
            let cdn_gen = Arc::clone(&cdn_gen);
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    match origin_listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let mut buf = [0u8; 4096];
                            let _ = stream.read(&mut buf);
                            let gen = cdn_gen.fetch_add(1, Ordering::Relaxed);
                            redirect_hits.fetch_add(1, Ordering::Relaxed);
                            let resp = format!(
                                "HTTP/1.1 302 Found\r\nLocation: http://{cdn_addr}/asset?gen={gen}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        // CDN server: serves HTTP 206 Range requests concurrently (1 thread per connection).
        {
            let stop = Arc::clone(&stop);
            let range_requests = Arc::clone(&range_requests);
            let body = Arc::new(body);
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    match cdn_listener.accept() {
                        Ok((mut stream, _)) => {
                            let body = Arc::clone(&body);
                            let range_requests = Arc::clone(&range_requests);
                            let expired_once = Arc::clone(&expired_once);
                            std::thread::spawn(move || {
                                let _ = stream.set_nonblocking(false);
                                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                                loop {
                                    let mut buf = [0u8; 4096];
                                    let Ok(n) = stream.read(&mut buf) else { break };
                                    if n == 0 {
                                        break;
                                    }
                                    let req = String::from_utf8_lossy(&buf[..n]);
                                    let first_line = req.lines().next().unwrap_or("");
                                    let is_gen1 = first_line.contains("gen=1");
                                    let Some((start, end)) = parse_request_range(&req) else {
                                        let resp = format!(
                                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                            body.len()
                                        );
                                        let _ = stream.write_all(resp.as_bytes());
                                        let _ = stream.write_all(&body);
                                        break;
                                    };
                                    let is_probe = start == 0 && end == 0;
                                    if !is_probe
                                        && expire_first_cdn_once
                                        && is_gen1
                                        && !expired_once.swap(true, Ordering::Relaxed)
                                    {
                                        let resp = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                        let _ = stream.write_all(resp.as_bytes());
                                        break;
                                    }
                                    if !is_probe {
                                        let count = range_requests.fetch_add(1, Ordering::Relaxed) + 1;
                                        if let Some(limit) = fail_after_chunks {
                                            if count > limit {
                                                let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                                let _ = stream.write_all(resp.as_bytes());
                                                break;
                                            }
                                        }
                                    }
                                    let end_clamped = end.min(body.len() as u64 - 1);
                                    let slice = &body[start as usize..=end_clamped as usize];
                                    let resp = format!(
                                        "HTTP/1.1 206 Partial Content\r\nETag: \"v1\"\r\nAccept-Ranges: bytes\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                                        start,
                                        end_clamped,
                                        body.len(),
                                        slice.len()
                                    );
                                    if stream.write_all(resp.as_bytes()).is_err()
                                        || stream.write_all(slice).is_err()
                                    {
                                        break;
                                    }
                                }
                            });
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
        }

        RangeServer {
            url: format!("http://{origin_addr}/KDock_0.3.49_x64-setup.exe"),
            stop,
            range_requests,
            redirect_hits,
        }
    }

    #[test]
    fn content_range_parsers_validate_bounds() {
        assert_eq!(parse_content_range_total("bytes 0-0/96783412"), Some(96783412));
        assert_eq!(parse_content_range_total("bytes 0-0/*"), None);
        assert_eq!(parse_content_range_total("bytes */100"), None);
        assert!(content_range_matches("bytes 100-199/1000", 100, 199, 1000));
        assert!(!content_range_matches("bytes 0-199/1000", 100, 199, 1000));
        assert!(!content_range_matches("bytes 100-199/999", 100, 199, 1000));
    }

    #[test]
    fn segmented_range_download_handles_redirect_sas_refresh_and_resume() {
        let temp = std::env::temp_dir().join(format!(
            "kdock-app-update-range-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp).unwrap();
        let dst = temp.join("KDock_0.3.49_x64-setup.exe");
        let part = temp.join("KDock_0.3.49_x64-setup.exe.part");
        let state_file = temp.join("KDock_0.3.49_x64-setup.exe.part.json");

        // 96 KiB deterministic payload split into 6 chunks of 16 KiB.
        let body: Vec<u8> = (0..(96 * 1024))
            .map(|i| ((i * 31 + 17) & 0xff) as u8)
            .collect();
        let mut hasher = Sha256::new();
        hasher.update(&body);
        let hash = sha256_hex(hasher);
        let cfg = DownloadConfig {
            min_segmented_bytes: 32 * 1024,
            chunk_size_override: Some(16 * 1024),
            max_workers: 4,
        };

        // 1) Multi-worker Range download across 302 redirect + 403 SAS token refresh.
        let server = spawn_range_server(body.clone(), None, true);
        let (bytes, actual) =
            download_to_path_with_config(&server.url, &dst, &hash, cfg, |_, _, _, _| {}).unwrap();
        assert_eq!(bytes as usize, body.len());
        assert_eq!(actual, hash);
        assert_eq!(std::fs::read(&dst).unwrap(), body);
        assert!(!part.exists());
        assert!(!state_file.exists());
        assert!(
            server.redirect_hits.load(Ordering::Relaxed) >= 2,
            "403 expired CDN link must refresh via original release URL"
        );
        drop(server);
        std::fs::remove_file(&dst).unwrap();

        // 2) Interrupted segmented download keeps .part + .part.json and resumes remaining chunks.
        let flaky = spawn_range_server(body.clone(), Some(3), false);
        let single_worker = DownloadConfig {
            min_segmented_bytes: 32 * 1024,
            chunk_size_override: Some(16 * 1024),
            max_workers: 1,
        };
        let err =
            download_to_path_with_config(&flaky.url, &dst, &hash, single_worker, |_, _, _, _| {})
                .unwrap_err();
        assert!(err.contains("已保存断点"), "unexpected error: {err}");
        assert!(part.exists(), "interrupted download must keep .part for resume");
        assert!(state_file.exists(), "interrupted download must keep .part.json for resume");
        let saved: DownloadState =
            serde_json::from_str(&std::fs::read_to_string(&state_file).unwrap()).unwrap();
        assert_eq!(saved.completed.iter().filter(|&&c| c).count(), 3);
        drop(flaky);

        // Resume against a healthy server using the same URL recorded in state (simulate retry on same endpoint).
        let healthy = spawn_range_server(body.clone(), None, false);
        let mut patched = saved;
        patched.url = healthy.url.clone();
        save_resume_state(&state_file, &patched).unwrap();

        let (bytes, actual) =
            download_to_path_with_config(&healthy.url, &dst, &hash, cfg, |_, _, _, _| {}).unwrap();
        assert_eq!(bytes as usize, body.len());
        assert_eq!(actual, hash);
        assert_eq!(std::fs::read(&dst).unwrap(), body);
        assert_eq!(
            healthy.range_requests.load(Ordering::Relaxed),
            3,
            "resumed download must fetch only the 3 remaining chunks"
        );
        assert!(!state_file.exists());

        // 3) Bad SHA-256 on segmented download removes both .part and .part.json.
        std::fs::remove_file(&dst).unwrap();
        let bad = "f".repeat(64);
        let err = download_to_path_with_config(&healthy.url, &dst, &bad, cfg, |_, _, _, _| {})
            .unwrap_err();
        assert!(err.contains("校验失败"));
        assert!(!dst.exists());
        assert!(!part.exists());
        assert!(!state_file.exists());
        let _ = std::fs::remove_dir_all(temp);
    }

    #[test]
    fn download_done_observer_sees_committed_snapshot_and_skips_errors() {
        let hub = DownloadHub::new();
        let start = || {
            let DownloadTicket::Owner { id } = hub.begin_or_join("test", &"a".repeat(64)).unwrap()
            else {
                panic!("previous download still active");
            };
            DownloadGuard {
                hub: &hub,
                id,
                finished: false,
            }
        };
        let info = DownloadedUpdate {
            path: "test.exe".into(),
            sha256: "a".repeat(64),
            bytes: 123,
            verified: true,
            silent_update: false,
            install_dir: String::new(),
        };
        let guard = start();
        let id = guard.id;
        let mut observed = false;
        guard.complete(Ok(info), |done| {
            let snapshot = hub.status();
            assert!(!snapshot.active);
            assert_eq!(snapshot.download_id, id);
            assert_eq!(snapshot.phase, "done");
            assert_eq!(snapshot.downloaded.unwrap().bytes, done.bytes);
            observed = true;
        }).unwrap();
        assert!(observed);
        let err = start().complete(Err("failed".into()), |_| panic!("false done"));
        assert!(err.is_err());
        assert_eq!(hub.status().phase, "error");
    }

    #[test]
    fn download_hub_deduplicates_concurrent_same_url_and_keeps_progress_monotonic() {
        let hub = Arc::new(DownloadHub::new());
        let url = "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.49_x64-setup.exe";
        let sha = "a".repeat(64);

        let owner = hub.begin_or_join(url, &sha).unwrap();
        let owner_id = match owner {
            DownloadTicket::Owner { id, .. } => id,
            DownloadTicket::Joined { .. } => panic!("first caller must own the download"),
        };

        // Monotonic progress clamp: a lower pct/received on the same download_id cannot regress.
        assert_eq!(hub.update_progress(owner_id, "download", 30, 300, 1000), (30, 300));
        assert_eq!(hub.update_progress(owner_id, "download", 18, 180, 1000), (30, 300));
        assert_eq!(hub.update_progress(owner_id, "download", 45, 450, 1000), (45, 450));

        // A second caller for a different URL is rejected cleanly.
        let other = hub.begin_or_join(
            "https://github.com/Kyin-code/KDock/releases/download/test-latest/KDock_0.3.50_x64-setup.exe",
            &sha,
        );
        assert!(other.is_err());

        // A second caller for the SAME URL (e.g. after WebView reload) joins instead of restarting.
        let joined = hub.begin_or_join(url, &sha).unwrap();
        let (joined_status, done) = match joined {
            DownloadTicket::Joined { status, done } => (status, done),
            DownloadTicket::Owner { .. } => panic!("duplicate caller must join in-flight download"),
        };
        assert!(joined_status.active);
        assert_eq!(joined_status.pct, 45);
        assert_eq!(joined_status.received, 450);

        let waiter = std::thread::spawn(move || DownloadHub::wait_result(&done));
        let expected_done = DownloadedUpdate {
            path: "C:\\updates\\KDock_0.3.49_x64-setup.exe".into(),
            sha256: sha.clone(),
            bytes: 1000,
            verified: true,
            silent_update: true,
            install_dir: "C:\\KDock".into(),
        };
        hub.finish(owner_id, Ok(expected_done.clone()));

        let got = waiter.join().unwrap().unwrap();
        assert_eq!(got.path, expected_done.path);
        assert_eq!(got.bytes, 1000);
        let final_st = hub.status();
        assert!(!final_st.active);
        assert_eq!(final_st.pct, 100);
        assert!(final_st.downloaded.is_some());
    }
}
