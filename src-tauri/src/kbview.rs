//! KDock 的共享内部浏览器：往主窗口里贴 **WebView2 子视图**。
//!
//! 为什么要这么干：KDock 自己的界面是纯 HTML（CSP 里 `frame-src 'none'`），而 Dify 这种
//! 现代网页通常是重前端（React + JS 渲染），拿 HTTP "抓正文"的路子只能
//! 拿到一个空壳。所以这里用 Tauri 的多 WebView 能力，把外部页面当成"窗口里的另一块画布"
//! 铺在指定矩形上 —— 位置与大小由前端按 DOM 里那块占位区的实际坐标算好传进来（CSS 像素，
//! 相对窗口客户区）。
//!
//! 注意：
//! - 子视图是**盖在** HTML 上的原生层，所以它盖住的区域里 HTML 收不到点击；工具条/地址栏
//!   要放在占位区之外。
//! - 弹出的浮层（设置弹窗等）也会被它盖住，所以浮层打开时前端会调 `kb_hide_all`。
//! - 这里只管理共享视图的显示、导航和只读 DOM 抽取。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Webview, WebviewBuilder, WebviewUrl,
};

// Lock order when both are needed: LOADS then VIEWS. Querying the URL or
// tab list needs only LOADS, never a WebView handle or native dispatcher.
static LOADS: LazyLock<Mutex<HashMap<String, LoadState>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static VIEWS: LazyLock<Mutex<HashMap<String, Webview>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// 每个页面独立串行，页面之间可以并行工作。两个会话操作同一页时，仍不能让
/// DOM 动作落到导航中的半成品页面上。
static BROWSER_OPS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACTIVE_PAGE: LazyLock<Mutex<String>> = LazyLock::new(|| Mutex::new("browser".into()));
static PAGE_SEQ: AtomicU64 = AtomicU64::new(1);

fn page_gate(kind: &str) -> Result<Arc<Mutex<()>>, String> {
    let mut gates = BROWSER_OPS.lock().map_err(|_| "浏览器操作锁不可用".to_string())?;
    Ok(gates
        .entry(kind.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(())))
        .clone())
}

pub fn new_page_id() -> String {
    format!(
        "browser-{}-{}",
        std::process::id(),
        PAGE_SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

pub fn active_page() -> String {
    ACTIVE_PAGE
        .lock()
        .map(|s| s.clone())
        .unwrap_or_else(|_| "browser".into())
}

pub fn activate(kind: &str) {
    for wv in views(Some(kind)) {
        let _ = wv.hide();
    }
    if let Ok(mut active) = ACTIVE_PAGE.lock() {
        *active = kind.to_string();
    }
}

// The registry is a snapshot cache. Native calls, waits and event emission
// always happen after releasing it, including callbacks on the UI thread.
#[derive(Default)]
struct LoadState {
    generation: u64,
    installed: bool,
    revision: u64,
    loading: bool,
    last_url: String,
    title: String,
    icon: String,
    request: u64,
    request_started: bool,
    request_finished: bool,
    cancelled: bool,
    timer: Option<std::sync::mpsc::Sender<()>>,
    started: Option<Instant>,
}

const PAGE_TIMEOUT: Duration = Duration::from_secs(30);

fn sequence() -> u64 {
    PAGE_SEQ.fetch_add(1, Ordering::Relaxed)
}

impl LoadState {
    fn start(&mut self, url: &str) -> u64 {
        if self.generation == 0 || !self.installed {
            self.generation = sequence();
        }
        self.timer.take();
        self.request = sequence();
        self.revision = sequence();
        self.loading = true;
        self.cancelled = false;
        self.request_started = false;
        self.request_finished = false;
        self.started = Some(Instant::now());
        self.title.clear();
        self.icon.clear();
        self.last_url = url.to_owned();
        self.request
    }

    fn cancel(&mut self, expected: Option<u64>) -> bool {
        if !self.loading || expected.is_some_and(|request| self.request != request) {
            return false;
        }
        self.timer.take();
        self.revision = sequence();
        self.cancelled = true;
        self.loading = false;
        true
    }

    fn record(&mut self, generation: u64, url: &str, event: PageLoadEvent) -> Option<u64> {
        if self.generation != generation || self.cancelled || url == "about:blank" {
            return None;
        }
        match event {
            PageLoadEvent::Started => {
                if !self.loading {
                    // An in-page link or history change started a fresh navigation.
                    self.start(url);
                } else if !self.request_started && !self.last_url.is_empty() && self.last_url != url {
                    return None;
                }
                self.request_started = true;
                self.last_url = url.to_owned();
            }
            PageLoadEvent::Finished => {
                if !self.loading || !self.request_started || self.last_url != url {
                    return None;
                }
                self.loading = false;
                self.request_finished = true;
                self.timer.take();
            }
        }
        self.revision = sequence();
        Some(self.revision)
    }
}

fn cloned_view(kind: &str) -> Option<Webview> {
    VIEWS.lock().ok()?.get(kind).cloned()
}

fn view_snapshot(kind: &str) -> Option<(Webview, u64)> {
    let loads = LOADS.lock().ok()?;
    let state = loads.get(kind)?;
    Some((cloned_view(kind)?, state.revision))
}

fn view(kind: &str) -> Result<Webview, String> {
    view_snapshot(kind).map(|(v, _)| v).ok_or_else(|| "浏览器还没有打开页面".into())
}

fn views(except: Option<&str>) -> Vec<Webview> {
    VIEWS.lock().map(|views| views.iter()
        .filter(|(k, _)| Some(k.as_str()) != except)
        .map(|(_, view)| view.clone()).collect()).unwrap_or_default()
}

fn current_revision(kind: &str, revision: u64) -> bool {
    LOADS.lock().is_ok_and(|m| m.get(kind).is_some_and(|s| s.revision == revision && !s.cancelled))
}

fn cache_metadata(kind: &str, generation: u64, revision: Option<u64>, title: Option<&str>, icon: Option<&str>) -> Option<String> {
    let mut loads = LOADS.lock().ok()?;
    let s = loads.get_mut(kind)?;
    if s.generation != generation || s.cancelled || s.loading || revision.is_some_and(|v| s.revision != v) {
        return None;
    }
    if let Some(text) = title { s.title = text.to_owned(); }
    if let Some(url) = icon { s.icon = url.to_owned(); }
    Some(s.last_url.clone())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Page {
    pub url: String,
    pub title: String,
    pub text: String,
    pub html: String,
    pub links: Vec<Link>,
    #[serde(default)]
    pub fetched_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Link {
    pub text: String,
    pub href: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PageInfo {
    pub id: String,
    pub url: String,
    pub title: String,
    pub icon: String,
    pub loading: bool,
    pub active: bool,
}

fn clamp_min(v: f64) -> f64 {
    if v.is_finite() && v > 1.0 {
        v
    } else {
        1.0
    }
}

/// Agent may pass a bare domain. The shared view only accepts web URLs; explicit
/// non-web schemes such as `file:` or `javascript:` should not reach WebView2.
fn normalize_url(input: &str) -> Result<tauri::Url, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("网址是空的".into());
    }
    let lower = raw.to_ascii_lowercase();
    let candidate = if lower.starts_with("http://") || lower.starts_with("https://") {
        raw.to_string()
    } else if lower.contains("://")
        || ["javascript:", "data:", "file:", "mailto:", "about:"]
            .iter()
            .any(|scheme| lower.starts_with(scheme))
    {
        return Err("共享浏览器只支持 http:// 和 https:// 网址".into());
    } else {
        format!("https://{raw}")
    };
    let parsed: tauri::Url = candidate
        .parse()
        .map_err(|e| format!("这个地址打不开（{raw}）：{e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("共享浏览器只支持 http:// 和 https:// 网址".into());
    }
    Ok(parsed)
}

fn navigation_allowed(url: &tauri::Url) -> bool {
    matches!(url.scheme(), "http" | "https") || (url.scheme() == "about" && url.path() == "blank")
}

fn js_string_value(raw: String) -> String {
    serde_json::from_str::<serde_json::Value>(&raw)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or(raw)
}

fn stop_request(app: &AppHandle, kind: &str, expected: Option<u64>, error: Option<&str>) -> Result<(), String> {
    let (view, url, revision) = {
        let mut loads = LOADS.lock().map_err(|_| "浏览器缓存不可用")?;
        let Some(state) = loads.get_mut(kind) else { return Ok(()) };
        if !state.cancel(expected) { return Ok(()); }
        (cloned_view(kind), state.last_url.clone(), state.revision)
    };
    let mut payload = serde_json::json!({
        "page": kind, "url": url, "loading": false, "cancelled": error.is_none(),
    });
    if let Some(reason) = error { payload["error"] = reason.into(); }
    let _ = app.emit("kb://page", payload);
    if let Some(wv) = view {
        #[cfg(windows)]
        {
            let id = kind.to_owned();
            wv.with_webview(move |native| {
                // Stop was queued on the UI thread. A later request must survive it.
                if LOADS.lock().is_ok_and(|m| m.get(&id).is_some_and(|s| s.revision == revision && s.cancelled)) {
                    unsafe {
                        if let Ok(core) = native.controller().CoreWebView2() {
                            let _ = core.Stop();
                        }
                    }
                }
            }).map_err(|e| e.to_string())?;
        }
        #[cfg(not(windows))]
        {
            let _ = revision;
            wv.eval("window.stop()").map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn stop(app: &AppHandle, kind: &str) -> Result<(), String> {
    stop_request(app, kind, None, None)
}

fn watch(app: &AppHandle, kind: &str, request: u64, timeout: Duration) {
    let (tx, rx) = std::sync::mpsc::channel();
    {
        let Ok(mut loads) = LOADS.lock() else { return };
        let Some(state) = loads.get_mut(kind) else { return };
        if state.request != request || !state.loading || state.timer.is_some() { return; }
        state.timer = Some(tx);
    }
    let handle = app.clone();
    let id = kind.to_string();
    let timer = std::thread::Builder::new().name("kb-load-timeout".into()).spawn(move || {
        if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) = rx.recv_timeout(timeout) {
            let message = format!("页面加载超时（{} 秒），请重试或检查网络", timeout.as_secs());
            eprintln!("[browser] navigation timeout {} ms", timeout.as_millis());
            let _ = stop_request(&handle, &id, Some(request), Some(&message));
        }
    });
    if timer.is_err() {
        let _ = stop_request(app, kind, Some(request), Some("无法创建页面加载计时器"));
    }
}

fn record_load(kind: &str, generation: u64, url: &str, event: PageLoadEvent) -> Option<(u64, u64)> {
    let mut loads = LOADS.lock().ok()?;
    let state = loads.get_mut(kind)?;
    let revision = state.record(generation, url, event)?;
    if !state.loading {
        if let Some(elapsed) = state.started.take().map(|t| t.elapsed()).filter(|d| *d >= Duration::from_secs(2)) {
            eprintln!("[browser] load completed in {} ms", elapsed.as_millis());
        }
    }
    Some((revision, state.request))
}

fn load_snapshot(kind: &str) -> Option<(bool, bool, bool, bool)> {
    LOADS.lock().ok().and_then(|m| {
        m.get(kind).map(|s| {
            (
                s.loading,
                s.request_started,
                s.request_finished,
                s.cancelled,
            )
        })
    })
}

fn timeout_message(_kind: &str, timeout: Duration) -> String {
    format!("等待页面加载超时（{} 秒），请检查网络或重试", timeout.as_secs())
}

/// Wait until the current top-level document is not loading.
pub fn wait_for_load(kind: &str, timeout: Duration) -> Result<(), String> {
    let started = Instant::now();
    loop {
        match load_snapshot(kind) {
            Some((_, _, _, true)) => return Err("页面加载已取消".into()),
            Some((false, _, _, false)) => return Ok(()),
            _ => {}
        }
        if started.elapsed() >= timeout {
            return Err(timeout_message(kind, timeout));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

/// Wait for the navigation request that was issued after `navigate_to`.
/// A Finished event from the previously loading page is ignored until a new
/// Started event has been observed for this request. The final quiet window
/// absorbs common immediate client-side redirects.
fn wait_for_request(
    kind: &str,
    request: u64,
    quiet: Duration,
    timeout: Duration,
) -> Result<(), String> {
    let started = Instant::now();
    let mut quiet_since: Option<Instant> = None;
    loop {
        let current = LOADS.lock().ok().and_then(|m| {
            m.get(kind).map(|s| {
                (
                    s.request == request && !s.cancelled,
                    s.request_started,
                    s.request_finished,
                    s.loading,
                )
            })
        });
        if !matches!(current, Some((true, _, _, _))) {
            return Err("页面已关闭或导航已取消".into());
        }
        if let Some((matches, saw_start, saw_finish, loading)) = current {
            if matches && saw_start && saw_finish && !loading {
                let since = quiet_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= quiet {
                    return Ok(());
                }
            } else {
                quiet_since = None;
            }
        }
        if started.elapsed() >= timeout {
            return Err(timeout_message(kind, timeout));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

fn navigate_to(
    app: &AppHandle, kind: &str, url: &str, timeout: Duration,
    placement: (f64, f64, f64, f64),
) -> Result<u64, String> {
    let parsed = normalize_url(url)?;
    let (generation, request, existing) = {
        let mut loads = LOADS.lock().map_err(|_| "浏览器缓存不可用")?;
        let state = loads.entry(kind.to_owned()).or_default();
        let request = state.start(parsed.as_str());
        (state.generation, request, cloned_view(kind))
    };
    watch(app, kind, request, timeout);
    let result = if let Some(wv) = existing {
        wv.navigate(parsed).map(|_| None).map_err(|e| format!("跳转失败：{e}"))
    } else {
        let (x, y, w, h) = placement;
        create_view(app, kind, generation, parsed, x, y, w, h).map(Some)
    };
    let mut created = match result {
        Ok(view) => view,
        Err(e) => {
            let _ = stop_request(app, kind, Some(request), Some("创建或导航失败，请重试"));
            return Err(e);
        }
    };
    {
        let mut loads = LOADS.lock().map_err(|_| "浏览器缓存不可用")?;
        if let Some(s) = loads.get_mut(kind).filter(|s| {
            s.generation == generation && s.request == request && !s.cancelled
        }) {
            if let Some(view) = created.take() {
                let mut views = VIEWS.lock().map_err(|_| "浏览器句柄不可用")?;
                views.insert(kind.to_string(), view);
                s.installed = true;
            }
            return Ok(request);
        }
    }
    // The user closed the page or cancelled while add_child ran on the UI thread.
    if let Some(view) = created { let _ = view.close(); }
    Err("页面已关闭或导航已取消".into())
}

fn create_view(
    app: &AppHandle, kind: &str, generation: u64, parsed: tauri::Url,
    x: f64, y: f64, w: f64, h: f64,
) -> Result<Webview, String> {
    let pos = LogicalPosition::new(x, y);
    let size = LogicalSize::new(clamp_min(w), clamp_min(h));
    let win = app.get_window("main").ok_or("找不到主窗口")?;
    let app_handle = app.clone();
    let kind_for_load = kind.to_string();
    let app_title_change = app.clone();
    let kind_title_change = kind.to_string();
    let wv = win
        .add_child(
            WebviewBuilder::new(format!("kb-{kind}-{generation}"), WebviewUrl::External(parsed))
                // A page must not be able to turn the embedded browser into a
                // local-file or custom-protocol viewer after the first load.
                .on_navigation(|url| navigation_allowed(url))
                .on_document_title_changed(move |_webview, title| {
                    let Some(url) = cache_metadata(&kind_title_change, generation, None, Some(&title), None) else {
                        return;
                    };
                    if !url.is_empty() {
                        let _ = app_title_change.emit(
                            "kb://page",
                            serde_json::json!({
                                "page": kind_title_change,
                                "url": url,
                                "title": title,
                                "loading": false,
                            }),
                        );
                    }
                })
                .on_page_load(move |webview, payload| {
                    let url = payload.url().to_string();
                    let event = payload.event();
                    let Some((revision, request)) = record_load(&kind_for_load, generation, &url, event) else { return };
                    if event == PageLoadEvent::Started {
                        watch(&app_handle, &kind_for_load, request, PAGE_TIMEOUT);
                    }
                    let _ = app_handle.emit(
                        "kb://page",
                        serde_json::json!({
                            "page": kind_for_load,
                            "url": url,
                            "loading": event == PageLoadEvent::Started,
                        }),
                    );
                    if event != PageLoadEvent::Finished {
                        return;
                    }
                    // Instrument fetch/XHR and runtime errors early enough for agent
                    // actions performed after the load to be observable.
                    let _ = webview.eval(BROWSER_PROBE_JS);

                    // The page-load hook only carries the URL. Query the real title
                    // after the document is ready and publish it to the Agent pane.
                    let app_title = app_handle.clone();
                    let kind_title = kind_for_load.clone();
                    let url_title = url.clone();
                    let _ = webview.eval_with_callback("document.title || ''", move |raw| {
                        let title = js_string_value(raw);
                        if cache_metadata(&kind_title, generation, Some(revision), Some(&title), None).is_some() {
                            let _ = app_title.emit(
                                "kb://page",
                                serde_json::json!({
                                    "page": kind_title,
                                    "url": url_title,
                                    "title": title,
                                    "loading": false,
                                }),
                            );
                        }
                    });
                    let app_icon = app_handle.clone();
                    let kind_icon = kind_for_load.clone();
                    let _ = webview.eval_with_callback(FAVICON_JS, move |raw| {
                        let icon = js_string_value(raw);
                        let icon = if icon.starts_with("data:image/")
                            || icon.starts_with("http://")
                            || icon.starts_with("https://")
                        {
                            icon
                        } else {
                            String::new()
                        };
                        if icon.is_empty() {
                            return;
                        }
                        if cache_metadata(&kind_icon, generation, Some(revision), None, Some(&icon)).is_none() {
                            return;
                        }
                        let _ = app_icon.emit(
                            "kb://favicon",
                            serde_json::json!({ "page": kind_icon, "icon": icon }),
                        );
                    });
                }),
            pos,
            size,
        )
        .map_err(|e| format!("建内置浏览器失败：{e}"))?;
    // 新建的原生子视图默认是可见的。Agent 用 0×0 建页时先藏起来，等浏览器页
    // 按真实占位区调用 show 再显示，避免窗口左上角闪过一块原生网页。
    if w <= 1.0 || h <= 1.0 {
        if let Err(e) = wv.hide() {
            let _ = wv.close();
            return Err(e.to_string());
        }
    }
    Ok(wv)
}

/// 贴上一块（第一次创建子 WebView；已经建过时只调整位置并显示）
pub fn show(
    app: &AppHandle,
    kind: &str,
    url: &str,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    activate(kind);
    let gate = page_gate(kind)?;
    let _op = gate.lock().map_err(|_| "浏览器操作锁不可用")?;
    if let Ok(wv) = view(kind) {
        let pos = LogicalPosition::new(x, y);
        let size = LogicalSize::new(clamp_min(w), clamp_min(h));
        // Agent 用 0×0 只做跳转时不要把已隐藏的视图露出来；浏览器页随后
        // 会按真实占位区调用一次 show 把它放好。
        let placement_only = w <= 1.0 || h <= 1.0;
        wv.set_position(pos).map_err(|e| e.to_string())?;
        wv.set_size(size).map_err(|e| e.to_string())?;
        // show 只负责显示与布局；显式导航走 navigate，避免布局刷新把用户在
        // 站内跳转或登录后的页面拽回地址栏旧值。首次创建时 WebviewUrl 已加载 URL。
        if !placement_only {
            wv.show().map_err(|e| e.to_string())?;
        } else {
            wv.hide().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    navigate_to(app, kind, url, PAGE_TIMEOUT, (x, y, w, h)).map(|_| ())
}

/// 只挪位置 / 改大小（页面切换、拖分栏、改窗口大小时调）
pub fn bounds(app: &AppHandle, kind: &str, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    let _ = app;
    if let Ok(wv) = view(kind) {
        wv.set_position(LogicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
        wv.set_size(LogicalSize::new(clamp_min(w), clamp_min(h)))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn hide(kind: &str) {
    if let Ok(wv) = view(kind) { let _ = wv.hide(); }
}

pub fn hide_all() {
    for wv in views(None) { let _ = wv.hide(); }
}

/// 共享浏览器唯一入口：已有视图就导航，没有就创建一块隐藏视图。调用方不需要
/// 先猜视图是否存在，避免 Agent 刚建页、前端事件还没到时重复创建或只挪位置。
fn open_inner(app: &AppHandle, kind: &str, url: &str, timeout: Duration) -> Result<u64, String> {
    let result = navigate_to(app, kind, url, timeout, (0.0, 0.0, 0.0, 0.0));
    if result.is_ok() {
        if let Ok(mut active) = ACTIVE_PAGE.lock() {
            *active = kind.to_string();
        }
        let _ = app.emit("kb://active", serde_json::json!({ "page": kind }));
    }
    result
}

fn browser_page_url(url: String) -> Option<String> {
    if url.eq_ignore_ascii_case("about:blank") {
        None
    } else {
        Some(url)
    }
}

pub fn open(app: &AppHandle, kind: &str, url: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    open_inner(app, kind, url, PAGE_TIMEOUT).map(|_| ())
}

/// Navigation used by Agent tools. Calls are serialized because the browser is
/// a single shared page; each caller waits for its own navigation to settle.
pub fn open_and_wait(
    app: &AppHandle,
    kind: &str,
    url: &str,
    timeout: Duration,
) -> Result<String, String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    open_and_wait_locked(app, kind, url, timeout)
}

fn open_and_wait_locked(
    app: &AppHandle,
    kind: &str,
    url: &str,
    timeout: Duration,
) -> Result<String, String> {
    let request = open_inner(app, kind, url, timeout)?;
    wait_for_request(kind, request, Duration::from_millis(300), timeout)?;
    current_url(kind).ok_or_else(|| "页面加载后没有可用地址".to_string())
}

/// Navigate and read in one serialized operation. This prevents another Agent
/// session from replacing the page between browser_read(url)'s navigation and
/// its DOM read.
pub fn open_and_read_json(
    app: &AppHandle,
    kind: &str,
    url: &str,
    timeout: Duration,
) -> Result<String, String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    open_and_wait_locked(app, kind, url, timeout)?;
    read_dom_json_inner(kind)
}

/// 刷新（重载当前地址）
pub fn reload(kind: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    let url = current_url(kind).ok_or("这块还没打开过")?;
    navigate_inner(kind, &url)
}

/// 这块现在停在哪个地址（页面可能自己跳转过，比如登录后）—— 给地址栏回显用
pub fn current_url(kind: &str) -> Option<String> {
    let url = LOADS.lock().ok()?.get(kind)?.last_url.clone();
    browser_page_url(url)
}

pub fn pages() -> Vec<PageInfo> {
    let active = active_page();
    let mut out: Vec<PageInfo> = LOADS.lock().map(|m| m.iter()
        .filter(|(_, s)| s.installed || s.loading)
        .map(|(id, s)| PageInfo {
            url: browser_page_url(s.last_url.clone()).unwrap_or_default(),
            title: s.title.clone(),
            icon: s.icon.clone(),
            loading: s.loading,
            active: id == &active,
            id: id.clone(),
        }).collect()).unwrap_or_default();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

pub fn close_page(kind: &str) -> Result<String, String> {
    let (removed, next) = {
        let mut loads = LOADS.lock().map_err(|_| "浏览器缓存不可用")?;
        loads.remove(kind);
        let removed = VIEWS.lock().map_err(|_| "浏览器句柄不可用")?.remove(kind);
        let next = loads.keys().next().cloned().unwrap_or_else(|| "browser".into());
        (removed, next)
    };
    if let Some(view) = removed {
        let _ = view.close();
    }
    BROWSER_OPS.lock().map_err(|_| "浏览器操作锁不可用")?.remove(kind);
    if let Ok(mut active) = ACTIVE_PAGE.lock() {
        if active.as_str() == kind {
            *active = next.clone();
        }
    }
    Ok(next)
}

fn navigate_inner(kind: &str, url: &str) -> Result<(), String> {
    let wv = view(kind)?;
    navigate_to(wv.app_handle(), kind, url, PAGE_TIMEOUT, (0.0, 0.0, 0.0, 0.0)).map(|_| ())
}

pub fn navigate(kind: &str, url: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    navigate_inner(kind, url)
}

pub fn back(kind: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    let wv = view(kind)?;
    wv.eval("history.back()").map_err(|e| e.to_string())
}

pub fn source(app: &AppHandle, kind: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    let (wv, revision) = view_snapshot(kind).ok_or("浏览器还没有打开页面")?;
    let id = kind.to_owned();
    let app = app.clone();
    wv.eval_with_callback(
        "(() => (document.documentElement.outerHTML || '').slice(0, 1500000))()",
        move |s| {
            if !current_revision(&id, revision) { return; }
            let _ = app.emit("kb://source", js_string_value(s));
        },
    )
    .map_err(|e| e.to_string())
}

pub fn read_dom(app: &AppHandle, kind: &str) -> Result<(), String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    let (wv, revision) = view_snapshot(kind).ok_or("浏览器还没有打开页面")?;
    let id = kind.to_owned();
    let app = app.clone();
    let js = r#"
      (() => {
        const page = {
        url: location.href,
        title: document.title || '',
        text: (document.body && document.body.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1200000),
        html: (document.documentElement.outerHTML || '').slice(0, 1500000),
        links: [...document.querySelectorAll('a[href]')].slice(0, 200).map(a => ({text:(a.innerText||'').trim().slice(0,80), href:a.href}))
        };
        return JSON.stringify(page);
      })()
    "#;
    wv.eval_with_callback(js, move |s| {
        if !current_revision(&id, revision) { return; }
        let _ = app.emit("kb://dom", js_string_value(s));
    })
    .map_err(|e| e.to_string())
}

/// 同步读取当前 WebView2 的 DOM。Agent 工具在命令线程里调用；回调通过 channel
/// 回来，避免为了读一次网页就复制一套浏览器/会话。
pub fn read_dom_json(kind: &str) -> Result<String, String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    read_dom_json_inner(kind)
}

fn read_dom_json_inner(kind: &str) -> Result<String, String> {
    wait_for_load(kind, Duration::from_secs(8))?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    let js = r#"
      (() => {
        const page = {
          url: location.href,
          title: document.title || '',
          text: (document.body && document.body.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1200000),
          html: (document.documentElement.outerHTML || '').slice(0, 1500000),
          links: [...document.querySelectorAll('a[href]')].slice(0, 200).map(a => ({text:(a.innerText||'').trim().slice(0,80), href:a.href})),
          fetched_ms: Date.now()
        };
        return JSON.stringify(page);
      })()
    "#;
    {
        let (wv, revision) = view_snapshot(kind).ok_or("浏览器还没有打开页面")?;
        let id = kind.to_owned();
        wv.eval_with_callback(js, move |s| {
            if current_revision(&id, revision) { let _ = tx.send(s); }
        })
        .map_err(|e| e.to_string())?;
    }
    let raw = rx
        .recv_timeout(std::time::Duration::from_secs(8))
        .map_err(|e| format!("读取当前页超时：{e}"))?;
    // WebView2 会把 JS 返回的字符串再 JSON 编码一层；剥到对象 JSON。
    Ok(js_string_value(raw))
}

fn eval_json(kind: &str, js: String) -> Result<String, String> {
    let gate = page_gate(kind)?;
    let _op = gate
        .lock()
        .map_err(|_| "浏览器操作锁不可用".to_string())?;
    wait_for_load(kind, Duration::from_secs(8))?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    {
        let (wv, revision) = view_snapshot(kind).ok_or("浏览器还没有打开页面")?;
        let id = kind.to_owned();
        wv.eval_with_callback(js, move |s| {
            if current_revision(&id, revision) { let _ = tx.send(s); }
        })
        .map_err(|e| e.to_string())?;
    }
    let raw = rx
        .recv_timeout(Duration::from_secs(8))
        .map_err(|e| format!("执行页面动作超时：{e}"))?;
    Ok(js_string_value(raw))
}

/// 按 CSS 选择器或可见文字点击页面元素。只执行一条明确的 DOM click，
/// 不开放任意 JavaScript，避免模型把浏览器变成脚本执行器。
pub fn click_json(kind: &str, selector: &str, text: &str) -> Result<String, String> {
    let selector = serde_json::to_string(selector).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(text).map_err(|e| e.to_string())?;
    let js = format!(
        r#"(() => {{
          const selector = {selector};
          const wanted = ({text} || '').trim();
          const candidates = selector
            ? [...document.querySelectorAll(selector)]
            : [...document.querySelectorAll('a,button,input[type=button],input[type=submit],[role=button],label')];
          const target = candidates.find(el => {{
            if (!selector) return !!(wanted && ((el.innerText || el.value || el.getAttribute('aria-label') || '').trim().includes(wanted)));
            return true;
          }});
          if (!target) return JSON.stringify({{ok:false,error:'没有找到可点击元素',selector,wanted}});
          target.scrollIntoView({{block:'center',inline:'center'}});
          target.click();
          return JSON.stringify({{
            ok:true,
            tag: target.tagName,
            text:(target.innerText || target.value || '').trim().slice(0,160),
            url: location.href
          }});
        }})()"#
    );
    eval_json(kind, js)
}

/// 填写 input / textarea / contenteditable，并触发 input 与 change。
pub fn fill_json(
    kind: &str,
    selector: &str,
    text: &str,
    value: &str,
) -> Result<String, String> {
    let selector = serde_json::to_string(selector).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(text).map_err(|e| e.to_string())?;
    let value = serde_json::to_string(value).map_err(|e| e.to_string())?;
    let js = format!(
        r#"(() => {{
          const selector = {selector};
          const wanted = ({text} || '').trim();
          const value = {value};
          const candidates = selector
            ? [...document.querySelectorAll(selector)]
            : [...document.querySelectorAll('input,textarea,[contenteditable=true]')];
          const target = candidates.find(el => {{
            if (!selector) {{
              const label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || '';
              return !!(wanted && label.includes(wanted));
            }}
            return true;
          }});
          if (!target) return JSON.stringify({{ok:false,error:'没有找到输入元素',selector,wanted}});
          target.focus();
          if (target.isContentEditable) {{
            target.textContent = value;
          }} else {{
            const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (setter) setter.call(target, value); else target.value = value;
          }}
          target.dispatchEvent(new Event('input', {{bubbles:true}}));
          target.dispatchEvent(new Event('change', {{bubbles:true}}));
          return JSON.stringify({{
            ok:true,
            tag:target.tagName,
            name:target.name || '',
            value:String(value).slice(0,160)
          }});
        }})()"#
    );
    eval_json(kind, js)
}

/// Compact, structured page state for Agent decisions. Unlike raw HTML this
/// keeps only visible/interactable elements and bounded text.
pub fn snapshot_json(kind: &str, max_chars: usize) -> Result<String, String> {
    let max_chars = max_chars.clamp(500, 60_000);
    let js = format!(
        r#"(() => {{
          const maxChars = {max_chars};
          const visible = (el) => {{
            if (!el || !(el instanceof Element)) return false;
            const s = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1;
          }};
          const label = (el) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
            el.getAttribute('title') || el.innerText || el.value || el.name || '').trim().replace(/\s+/g, ' ').slice(0,180);
          const node = (el) => {{
            const r = el.getBoundingClientRect();
            return {{
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute('role') || '',
              type: el.getAttribute('type') || '',
              name: el.getAttribute('name') || '',
              id: el.id || '',
              text: label(el),
              value: ('value' in el ? String(el.value || '') : '').slice(0,180),
              disabled: !!el.disabled,
              checked: ('checked' in el ? !!el.checked : undefined),
              x: Math.round(r.x), y: Math.round(r.y),
              width: Math.round(r.width), height: Math.round(r.height)
            }};
          }};
          const all = [...document.querySelectorAll('a,button,input,textarea,select,[role=button],[role=link],[contenteditable=true]')]
            .filter(visible);
          const interactive = all.slice(0,300).map(node);
          const forms = [...document.forms].slice(0,30).map((f, i) => ({{
            index:i, id:f.id || '', name:f.name || '', action:f.action || '', method:(f.method||'').toUpperCase(),
            fields:[...f.elements].filter(visible).slice(0,80).map(node)
          }}));
          return JSON.stringify({{
            ok:true,
            url:location.href,
            title:document.title || '',
            readyState:document.readyState,
            text:(document.body?.innerText || '').replace(/\n{{3,}}/g,'\n\n').trim().slice(0,maxChars),
            interactive,
            forms,
            counts:{{interactive:all.length, inputs:all.filter(e=>['INPUT','TEXTAREA','SELECT'].includes(e.tagName)).length, links:document.links.length}}
          }});
        }})()"#
    );
    eval_json(kind, js)
}

/// Wait for one or more page conditions. Polling happens in Rust so each JS
/// round-trip remains a bounded state read rather than arbitrary script eval.
pub fn wait_for_json(
    kind: &str,
    selector: &str,
    text: &str,
    url_contains: &str,
    timeout_ms: u64,
) -> Result<String, String> {
    let timeout = Duration::from_millis(timeout_ms.clamp(100, 30_000));
    let start = Instant::now();
    loop {
        let selector = serde_json::to_string(selector).map_err(|e| e.to_string())?;
        let text = serde_json::to_string(text).map_err(|e| e.to_string())?;
        let url_contains = serde_json::to_string(url_contains).map_err(|e| e.to_string())?;
        let js = format!(
            r#"(() => {{
              const selector={selector}, wanted=({text}||'').trim(), urlWanted=({url_contains}||'').trim();
              const visible = (el) => {{
                if (!el) return false;
                const s=getComputedStyle(el), r=el.getBoundingClientRect();
                return s.display!=='none' && s.visibility!=='hidden' && r.width>1 && r.height>1;
              }};
              const node=selector ? document.querySelector(selector) : null;
              const body=(document.body?.innerText||'');
              const checks={{
                selector: !selector || !!node,
                visible: !selector || visible(node),
                text: !wanted || body.includes(wanted),
                url: !urlWanted || location.href.includes(urlWanted)
              }};
              return JSON.stringify({{ok:Object.values(checks).every(Boolean), checks, url:location.href, title:document.title||''}});
            }})()"#
        );
        let raw = eval_json(kind, js)?;
        let value: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("等待条件返回异常：{e}"))?;
        if value["ok"].as_bool().unwrap_or(false) {
            return Ok(raw);
        }
        if start.elapsed() >= timeout {
            return Err(format!(
                "等待页面条件超时 {}ms：{}",
                timeout.as_millis(),
                raw
            ));
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

pub fn assert_json(
    kind: &str,
    selector: &str,
    text: &str,
    url_contains: &str,
    value_equals: &str,
) -> Result<String, String> {
    let selector = serde_json::to_string(selector).map_err(|e| e.to_string())?;
    let text = serde_json::to_string(text).map_err(|e| e.to_string())?;
    let url_contains = serde_json::to_string(url_contains).map_err(|e| e.to_string())?;
    let value_equals = serde_json::to_string(value_equals).map_err(|e| e.to_string())?;
    let js = format!(
        r#"(() => {{
          const selector={selector}, wanted=({text}||'').trim(), urlWanted=({url_contains}||'').trim(), valueWanted={value_equals};
          const node=selector ? document.querySelector(selector) : null;
          const body=(document.body?.innerText||'');
          const checks={{
            selector: !selector || !!node,
            text: !wanted || body.includes(wanted),
            url: !urlWanted || location.href.includes(urlWanted),
            value: !valueWanted || (!!node && String(node.value ?? node.textContent ?? '') === valueWanted)
          }};
          return JSON.stringify({{ok:Object.values(checks).every(Boolean), checks, url:location.href, title:document.title||''}});
        }})()"#
    );
    eval_json(kind, js)
}

pub fn network_json(kind: &str, clear: bool) -> Result<String, String> {
    let clear_js = if clear { "true" } else { "false" };
    let js = format!(
        r#"(() => {{
          const obs = window.__kdockObs || {{network:[],errors:[]}};
          const resources = performance.getEntriesByType('resource').slice(-300).map(r => ({{
            kind:'resource', name:String(r.name||'').slice(0,500), type:r.initiatorType||'',
            start:Math.round(r.startTime||0), duration:Math.round(r.duration||0),
            transfer:r.transferSize||0, encoded:r.encodedBodySize||0
          }}));
          const result={{ok:true,url:location.href,network:[...resources,...obs.network].slice(-500),errors:obs.errors.slice(-100)}};
          if ({clear_js}) {{ obs.network=[]; obs.errors=[]; window.__kdockObs=obs; }}
          return JSON.stringify(result);
        }})()"#
    );
    eval_json(kind, js)
}

const FAVICON_JS: &str = r#"(async () => {
  try {
    const links = [...document.querySelectorAll(
      'link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]'
    )];
    let href = links.length ? links[links.length - 1].href : '';
    if (!href) href = new URL('/favicon.ico', location.origin).href;
    if (!href) return '';
    try {
      const response = await fetch(href, { credentials: 'include', cache: 'force-cache' });
      if (response.ok) {
        const blob = await response.blob();
        if (blob.size > 0 && blob.size <= 512 * 1024) {
          return await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => resolve(href);
            reader.readAsDataURL(blob);
          });
        }
      }
    } catch (_) {}
    return href;
  } catch (_) {
    return '';
  }
})()"#;

const BROWSER_PROBE_JS: &str = r#"(() => {
  if (window.__kdockProbeInstalled) return;
  window.__kdockProbeInstalled = true;
  const obs = window.__kdockObs = window.__kdockObs || { network: [], errors: [] };
  const push = (kind, data) => {
    if (kind === 'error') {
      obs.errors.push({ kind, message: String(data?.message || data || '').slice(0, 800), at: Date.now() });
      if (obs.errors.length > 100) obs.errors.shift();
      return;
    }
    obs.network.push({ kind, ...data, at: Date.now() });
    if (obs.network.length > 400) obs.network.shift();
  };
  const oldError = console.error;
  console.error = function(...args) {
    try { push('error', args.map(x => x?.message || String(x)).join(' ')); } catch (_) {}
    return oldError.apply(this, args);
  };
  addEventListener('error', e => push('error', e.error || e.message));
  addEventListener('unhandledrejection', e => push('error', e.reason || 'unhandled rejection'));
  const oldFetch = window.fetch;
  if (oldFetch) {
    window.fetch = async function(input, init) {
      const start = performance.now();
      const url = String(input?.url || input || '');
      const method = String(init?.method || input?.method || 'GET').toUpperCase();
      try {
        const res = await oldFetch.apply(this, arguments);
        push('network', { method, url: url.slice(0,500), status: res.status, duration: Math.round(performance.now()-start) });
        return res;
      } catch (e) {
        push('network', { method, url: url.slice(0,500), status: 0, error: String(e).slice(0,300), duration: Math.round(performance.now()-start) });
        throw e;
      }
    };
  }
  const oldOpen = XMLHttpRequest.prototype.open;
  const oldSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url) {
    this.__kdockReq = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), start: 0 };
    return oldOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function() {
    const req = this.__kdockReq || {};
    req.start = performance.now();
    this.addEventListener('loadend', () => push('network', {
      method: req.method || 'GET', url: String(req.url || '').slice(0,500), status: Number(this.status || 0),
      duration: Math.round(performance.now() - (req.start || performance.now()))
    }), { once: true });
    return oldSend.apply(this, arguments);
  };
})()"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_urls_accept_bare_domains_and_reject_non_web_schemes() {
        assert_eq!(
            normalize_url("example.com").unwrap().as_str(),
            "https://example.com/"
        );
        assert_eq!(
            normalize_url("localhost:1420").unwrap().as_str(),
            "https://localhost:1420/"
        );
        assert_eq!(
            normalize_url("http://127.0.0.1:1420/a").unwrap().as_str(),
            "http://127.0.0.1:1420/a"
        );
        assert!(normalize_url("file:///C:/secret.txt").is_err());
        assert!(normalize_url("javascript:alert(1)").is_err());
        assert!(normalize_url("   ").is_err());
        assert!(navigation_allowed(&"https://example.com/".parse().unwrap()));
        assert!(navigation_allowed(&"about:blank".parse().unwrap()));
        assert!(!navigation_allowed(
            &"file:///C:/secret.txt".parse().unwrap()
        ));
        assert!(!navigation_allowed(&"data:text/html,hi".parse().unwrap()));
    }

    #[test]
    fn eval_callback_string_is_decoded_once() {
        assert_eq!(js_string_value("\"<p>hi</p>\"".into()), "<p>hi</p>");
        assert_eq!(
            js_string_value("\"{\\\"url\\\":\\\"https://x\\\"}\"".into()),
            "{\"url\":\"https://x\"}"
        );
    }

    #[test]
    fn blank_placeholder_is_not_reported_as_a_page_url() {
        assert_eq!(browser_page_url("about:blank".into()), None);
        assert_eq!(
            browser_page_url("https://kyin.top/".into()),
            Some("https://kyin.top/".into())
        );
    }

    #[test]
    fn browser_pages_get_unique_ids_and_operation_gates() {
        let a = new_page_id();
        let b = new_page_id();
        assert_ne!(a, b);
        let ga = page_gate(&a).unwrap();
        let gb = page_gate(&b).unwrap();
        assert!(!Arc::ptr_eq(&ga, &gb), "different pages must not share the global operation lock");
        assert!(Arc::ptr_eq(&ga, &page_gate(&a).unwrap()));
    }

    #[test]
    fn stopped_or_superseded_loads_cannot_overwrite_live_state() {
        let mut s = LoadState::default();
        let first = s.start("https://first.example/");
        let old = s.generation;
        assert!(s.record(old, "https://first.example/", PageLoadEvent::Started).is_some());
        assert!(s.cancel(Some(first)));
        assert!(s.record(old, "https://first.example/", PageLoadEvent::Finished).is_none());
        let current = s.start("https://second.example/");
        assert_ne!(first, current);
        assert!(!s.cancel(Some(first)), "old deadline must not stop a new request");
        assert!(s.record(old, "https://first.example/", PageLoadEvent::Started).is_none());
        let generation = s.generation;
        s.record(generation, "https://second.example/", PageLoadEvent::Started).unwrap();
        assert!(s.record(generation, "https://first.example/", PageLoadEvent::Finished).is_none());
        assert!(s.loading);
        assert_eq!(s.last_url, "https://second.example/");
        assert!(s.cancel(None));
        assert!(!s.cancel(None));
    }

    #[test]
    fn cached_queries_and_stop_do_not_wait_for_busy_page_gate() {
        let id = new_page_id();
        let mut s = LoadState::default();
        let request = s.start("https://fixture.example/");
        let generation = s.generation;
        let revision = s.revision;
        LOADS.lock().unwrap().insert(id.clone(), s);
        let gate = page_gate(&id).unwrap();
        let busy = gate.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let page = id.clone();
        let thread = std::thread::spawn(move || {
            assert_eq!(current_url(&page).as_deref(), Some("https://fixture.example/"));
            assert!(pages().iter().any(|info| info.id == page && info.loading));
            assert!(LOADS.lock().unwrap().get_mut(&page).unwrap().cancel(Some(request)));
            assert!(wait_for_request(&page, request, Duration::ZERO, Duration::from_secs(10)).is_err());
            tx.send(()).unwrap();
        });
        let result = rx.recv_timeout(Duration::from_secs(2));
        drop(busy);
        thread.join().unwrap();
        result.unwrap();
        assert!(!current_revision(&id, revision));
        assert!(cache_metadata(&id, generation, Some(revision), Some("late"), None).is_none());
        // Simulate close at the registry boundary, without a live WebView.
        LOADS.lock().unwrap().remove(&id);
        BROWSER_OPS.lock().unwrap().remove(&id);
        assert!(record_load(&id, generation, "https://fixture.example/", PageLoadEvent::Finished).is_none());
        assert!(current_url(&id).is_none());
    }

    #[test]
    fn previous_page_finish_does_not_complete_new_navigation() {
        let kind = format!("race-{}", std::process::id());
        let (generation, request) = {
            let mut loads = LOADS.lock().unwrap();
            let state = loads.entry(kind.clone()).or_default();
            let request = state.start("https://new.example/");
            (state.generation, request)
        };

        // The old page may finish after the new request starts but before
        // WebView2 emits Started for the new URL.
        let _ = record_load(&kind, generation, "https://old.example/", PageLoadEvent::Finished);
        let snapshot = load_snapshot(&kind).unwrap();
        assert!(!snapshot.1, "new request must not have Started yet");
        assert!(!snapshot.2, "old Finished must not satisfy the new request");

        let _ = record_load(&kind, generation, "https://new.example/", PageLoadEvent::Started);
        let _ = record_load(&kind, generation, "https://new.example/", PageLoadEvent::Finished);
        wait_for_request(
            &kind,
            request,
            Duration::from_millis(1),
            Duration::from_secs(1),
        )
        .unwrap();
    }
}
