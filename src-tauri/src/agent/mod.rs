//! Agent：一个能自己动手的调试助手（二级菜单"Agent"）。
//!
//! 结构上跟 juanx 学的是这几点：**供应商 profile 与密钥分开存**、**工具目录是能力的唯一来源**、
//! **上下文按预算组装**；不学的是它的重量（不引异步运行时、不建数据库）。
//!
//! 一条回合（turn）的流程：
//! ```text
//! agent_send -> [压缩?] -> 组装 messages -> POST /chat/completions(流式)
//!            -> 有 tool_calls 就执行 -> 结果回填 -> 再来一轮（最多 MAX_ROUNDS 轮）
//!            -> 没有工具调用就收尾；全过程每一步都追加写进会话 JSONL
//! ```

pub mod anthropic;
mod approval;
mod builtin;
mod diagnostics;
pub mod fingerprint;
pub(crate) mod model_manifest;
pub mod inspector;
pub mod llm;
pub mod materials;
pub mod mcp;
pub mod pricing;
mod redact;
pub mod sandbox;
pub mod schedule;
pub mod search;
pub mod store;
pub mod talk;
pub mod terminal;
mod tool_output;
pub mod tools;
mod visual_feedback;

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use store::{Event, Provider};
use tools::{Link, ToolCtx};

/// 100 轮先提醒，150 轮才停。固定轮数只是安全网；真正的浪费要靠更高层
/// 工具和无进展检测来减少。
const SOFT_ROUND_CHECKPOINT: usize = 100;
const MAX_ROUNDS: usize = 150;
/// 连续做完全相同的工具调用时，先提醒，再在明显卡死时停下。
const REPEAT_WARN: usize = 3;
const REPEAT_STOP: usize = 6;
/// 被 max_tokens 截断后自动续写的次数上限（续写是"接着说完"，不是重跑）
const MAX_TRUNC_CONTINUE: usize = 3;

#[derive(Debug, PartialEq, Eq)]
enum Truncation {
    Complete,
    FollowUp,
    Continue,
    Exhausted,
}

fn check_truncation(out: &mut llm::ChatOut, used: usize, pending: bool) -> Truncation {
    if !matches!(out.finish.as_str(), "length" | "max_tokens" | "max_output_tokens") {
        return Truncation::Complete;
    }
    // The entire batch is incomplete, even when its first call was valid JSON.
    out.tool_calls.clear();
    if pending {
        Truncation::FollowUp
    } else if used < MAX_TRUNC_CONTINUE {
        Truncation::Continue
    } else {
        Truncation::Exhausted
    }
}

/// 当前这一轮是否被要求停止。工具层里的长循环（读串口、传文件、烧录、升级…）不在 turn 的
/// 调用栈上，拿不到那一轮的 `Arc<AtomicBool>`，所以这里挂一个进程级标志给它们查。
pub static STOPPED: AtomicBool = AtomicBool::new(false);

thread_local! {
    /// 当前工具线程所属会话的停止标志。工具里的长循环优先看它，
    /// 这样 A 会话点停止不会把 B 会话的 link_read/烧录一起停掉。
    static CURRENT_STOP: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

#[inline]
pub fn stop_requested() -> bool {
    CURRENT_STOP.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(|f| f.load(Ordering::Relaxed))
            .unwrap_or_else(|| STOPPED.load(Ordering::Relaxed))
    })
}

/// 工作区里的项目级说明文件（跟 Codex 的 AGENTS.md 一个意思）
// 工作区指导文件名（AGENTS.md）—— 读写都走 store::read_workspace_guidance / agent_guidance_*

#[derive(Default)]
pub struct AgentState {
    /// 每个会话自己的链路：两个会话同时 link_open 不会互相顶掉。
    pub links: Mutex<HashMap<String, Arc<Mutex<Link>>>>,
    /// 每个会话自己的运行句柄：stop 和"边跑边补话"都不能跨会话串台。
    pub runs: Mutex<HashMap<String, Arc<RunHandle>>>,
    /// host 工具会直接操作同一个界面（示波器/流程/逻辑分析仪），
    /// 多会话同时调用时串行执行，避免两路 UI 操作互相打断。
    pub host_gate: Mutex<()>,
    /// 多个 Agent/子 Agent 对工作区的写操作串行化。读操作和调查仍可并行；
    /// 命令执行也拿同一把锁，避免一个构建过程与另一个写文件互相踩踏。
    pub workspace_write_gate: Mutex<()>,
    /// 传输页那条主连接是多会话共享的；写入/开关串行化，避免字节交错。
    pub port_gate: Mutex<()>,
    pub host_waiters: Mutex<HashMap<u64, (String, Sender<Result<String, String>>)>>,
    pub host_seq: std::sync::atomic::AtomicU64,
    /// perm=ask 时要等用户点"允许/拒绝"
    approve_waiters: Mutex<approval::Inbox>,
    pub approve_seq: std::sync::atomic::AtomicU64,
    /// 屏幕会话 → 打开它的 agent 会话。防止 A 关掉 B 的屏幕。
    pub screen_owners: Mutex<HashMap<u32, String>>,
    /// 只读工具的短 TTL 结果缓存：同一会话重复读同一个文件/搜索词时不再重新扫。
    pub read_cache: Mutex<HashMap<String, (Instant, String)>>,
    /// 已删除的会话 ID：防止删除瞬间并发的 `link_open` 重新插回并泄漏硬件句柄。
    pub deleted_sessions: Mutex<std::collections::HashSet<String>>,
}

pub struct RunHandle {
    pub stop: Arc<AtomicBool>,
    /// 运行中用户"补充"的话：等这一轮的下一个边界再并进对话。
    pub pending: Mutex<Vec<String>>,
    // Per-run only. Do not persist binary data or replay it to another provider.
    vision: Vec<String>,
    manual_compaction: bool,
}

impl RunHandle {
    fn new() -> Self {
        Self {
            stop: Arc::new(AtomicBool::new(false)),
            pending: Mutex::new(Vec::new()),
            vision: Vec::new(),
            manual_compaction: false,
        }
    }
}

enum SlotEnd {
    Stale,
    Idle,
    Stopped(Vec<String>),
    Continue(Arc<RunHandle>, Vec<String>),
}

/// Finish a run atomically with respect to `agent_send`: either remove its slot
/// or replace it with a new run carrying messages that arrived after the last
/// turn boundary. `agent_send` uses the same runs→pending lock order, so a
/// supplemental message cannot fall into a detached handle and be lost.
fn finish_run_slot(
    st: &AgentState,
    session: &str,
    handle: &Arc<RunHandle>,
) -> SlotEnd {
    let mut runs = st.runs.lock().unwrap_or_else(|e| e.into_inner());
    let mine = runs
        .get(session)
        .map(|h| Arc::ptr_eq(h, handle))
        .unwrap_or(false);
    if !mine {
        return SlotEnd::Stale;
    }
    // Take the queue under the same lock as both enqueue and Stop.
    let pending = std::mem::take(&mut *handle.pending.lock().unwrap_or_else(|e| e.into_inner()));
    if handle.stop.load(Ordering::Relaxed) {
        runs.remove(session);
        return SlotEnd::Stopped(pending);
    }
    if pending.is_empty() {
        runs.remove(session);
        return SlotEnd::Idle;
    }
    let next = Arc::new(RunHandle::new());
    runs.insert(session.to_string(), next.clone());
    SlotEnd::Continue(next, pending)
}

/// Mark every matching run while holding the same lock used by agent_send and
/// finish_run_slot. If a run swaps its slot just before this call, the new slot
/// is still in the map and gets the stop signal; if it swaps afterwards, it sees
/// the stopped old handle and refuses to create a replacement.
fn mark_runs_stopped(
    st: &AgentState,
    wanted: Option<&std::collections::HashSet<String>>,
) -> Result<Vec<String>, String> {
    Ok(stop_and_collect(st, wanted, None)?.0)
}

fn stop_and_collect(
    st: &AgentState,
    wanted: Option<&std::collections::HashSet<String>>,
    take_for: Option<&str>,
) -> Result<(Vec<String>, Vec<String>), String> {
    let mut batch = Vec::new();
    let runs = st.runs.lock().map_err(|_| "run mutex".to_string())?;
    let mut stopped = Vec::new();
    for (sid, handle) in runs.iter() {
        if wanted.map(|set| set.contains(sid)).unwrap_or(true) {
            if take_for == Some(sid.as_str()) {
                // The turn also drains pending without locking runs. Publish
                // stop and take this queue under the same pending lock.
                let mut pending = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
                handle.stop.store(true, Ordering::Relaxed);
                batch = std::mem::take(&mut *pending);
            } else {
                handle.stop.store(true, Ordering::Relaxed);
            }
            stopped.push(sid.clone());
        }
    }
    Ok((stopped, batch))
}

fn rescan_stopped_family(
    st: &AgentState,
    wanted: &mut std::collections::HashSet<String>,
    current: std::collections::HashSet<String>,
) -> Result<(), String> {
    let before = wanted.len();
    wanted.extend(current);
    if wanted.len() != before {
        mark_runs_stopped(st, Some(wanted))?;
    }
    Ok(())
}

fn session_closure(
    metas: &[(String, String)],
    root: &str,
) -> std::collections::HashSet<String> {
    let mut wanted: std::collections::HashSet<String> = std::iter::once(root.to_string()).collect();
    loop {
        let before = wanted.len();
        for (id, parent) in metas {
            if !parent.is_empty() && wanted.contains(parent) {
                wanted.insert(id.clone());
            }
        }
        if wanted.len() == before {
            return wanted;
        }
    }
}

impl AgentState {
    fn update_approvals<T>(
        &self,
        app: &AppHandle,
        edit: impl FnOnce(&mut approval::Waiters, &mut approval::Events) -> Result<T, String>,
    ) -> Result<T, String> {
        approval::update(&self.approve_waiters, edit, |name, payload| {
            emit(app, name, payload)
        })
    }

    pub fn running(&self, session: Option<&str>) -> bool {
        self.runs
            .lock()
            .map(|g| match session {
                Some(id) => g.contains_key(id),
                None => !g.is_empty(),
            })
            .unwrap_or(false)
    }
    pub fn running_sessions(&self) -> Vec<String> {
        self.runs
            .lock()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default()
    }
    pub fn link_for(&self, session: &str) -> Result<Arc<Mutex<Link>>, String> {
        let mut g = self.links.lock().map_err(|_| "link mutex".to_string())?;
        if self
            .deleted_sessions
            .lock()
            .map(|d| d.contains(session))
            .unwrap_or(false)
        {
            return Err("该会话已删除，链路已关闭".into());
        }
        Ok(g.entry(session.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(Link::default())))
            .clone())
    }
    /// 删除会话时关闭并释放该会话通过 `link_open` 持有的串口/网络句柄，避免句柄泄漏到程序退出。
    /// `slot.lock()` 可能在长耗时 I/O（串口读写/升级）期间阻塞，因此放后台线程异步关闭，绝不卡死 UI 主线程。
    pub fn link_close_session(&self, session: &str) {
        let removed = {
            let mut g = match self.links.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            if let Ok(mut del) = self.deleted_sessions.lock() {
                del.insert(session.to_string());
            }
            g.remove(session)
        };
        if let Some(slot) = removed {
            std::thread::spawn(move || {
                if let Ok(mut link) = slot.lock() {
                    if let Some(mut conn) = link.conn.take() {
                        conn.shutdown();
                    }
                    link.label.clear();
                }
            });
        }
    }
    pub fn cache_get(&self, session: &str, tool: &str, args: &Value) -> Option<String> {
        let key = format!("{session}|{tool}|{args}");
        let mut g = self.read_cache.lock().ok()?;
        if let Some((at, v)) = g.get(&key) {
            if at.elapsed() < Duration::from_secs(90) {
                return Some(v.clone());
            }
        }
        g.remove(&key);
        None
    }
    pub fn cache_put(&self, session: &str, tool: &str, args: &Value, text: &str) {
        if let Ok(mut g) = self.read_cache.lock() {
            if g.len() > 128 {
                g.clear();
            }
            g.insert(
                format!("{session}|{tool}|{args}"),
                (Instant::now(), text.to_string()),
            );
        }
    }
    pub fn cache_clear(&self, session: &str) {
        if let Ok(mut g) = self.read_cache.lock() {
            g.retain(|k, _| !k.starts_with(&format!("{session}|")));
        }
    }
}

// ── 小工具 ──────────────────────────────────────────────────────────

fn emit(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn tool_round_signature(calls: &[llm::ToolCall]) -> String {
    calls
        .iter()
        .map(|c| format!("{}:{}", c.name, redact::safe_args(&c.name, &c.args())))
        .collect::<Vec<_>>()
        .join("|")
}

fn workspace_of(app: &AppHandle, session_id: &str) -> std::path::PathBuf {
    let meta = store::session_meta_of(app, session_id);
    match meta {
        Some(m) if !m.workspace.trim().is_empty() => {
            let p = std::path::PathBuf::from(&m.workspace);
            let _ = std::fs::create_dir_all(&p);
            p
        }
        _ => store::default_workspace(app),
    }
}

fn resolve_provider(app: &AppHandle, want: Option<&str>) -> Result<(Provider, String), String> {
    let cfg = store::load_providers(app)?;
    if cfg.providers.is_empty() {
        return Err(
            "还没有可用的模型：打开「设置」（左下角齿轮，或 Ctrl+,）→ 模型与供应商 → \
                    添加模型 → 选择厂家预设，再粘上你的 API Key 保存即可。"
                .into(),
        );
    }
    let provider = store::find_provider(&cfg, want).ok_or("找不到这个供应商 profile")?;
    let key = store::secret_get(app, &provider.api_key_ref)?.unwrap_or_default();
    if key.trim().is_empty() && !provider.api_key_ref.trim().is_empty() {
        return Err(format!(
            "供应商「{}」还没填 API Key（或解不开）：设置 → 模型与供应商 → 在 API Key 那一栏粘贴后保存。",
            provider.name
        ));
    }
    Ok((provider, key))
}

// ── 配置 / 供应商 ───────────────────────────────────────────────────

// ── 出字速度统计（只统计"模型正在出字"的那段） ──────────────────────
// 存 agent/speed.json：每个 profile 记最近一次 + 累计平均。
// 平均是**加权**的：总 token / 总毫秒，不是"每次速度求平均"（那样短回答会污染结果）。
const SPEED_ALGO: u64 = 2;

static SPEED_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn speed_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(store::agent_dir(app)?.join("speed.json"))
}

pub fn load_speed(app: &AppHandle) -> Value {
    let value = std::fs::read_to_string(speed_path(app).unwrap_or_default())
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .filter(|v| v.is_object())
        .unwrap_or_else(|| json!({}));
    // Older samples mixed billed completion tokens with a visible-output time
    // window. They cannot be repaired after the fact, so start a clean series.
    if value.get("__algo").and_then(|v| v.as_u64()) != Some(SPEED_ALGO) {
        return json!({ "__algo": SPEED_ALGO });
    }
    value
}

/// 删 profile 时把它的速度记录也删掉，免得列表里留一堆用不上的条目
pub fn forget_speed(app: &AppHandle, provider_id: &str) {
    let _guard = SPEED_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_speed(app);
    let removed = all
        .as_object_mut()
        .map(|m| m.remove(provider_id).is_some())
        .unwrap_or(false);
    if !removed {
        return;
    }
    if let Ok(p) = speed_path(app) {
        if let Err(e) = crate::atomic_file::save_object(&p, &all) {
            eprintln!("保存速度记录失败：{e}");
        }
    }
}

/// 记一次出字速度。tokens 只数实际流出来的正文、思考和工具参数。
pub fn record_speed(app: &AppHandle, provider_id: &str, tokens: u64, gen_ms: u64) {
    if provider_id.trim().is_empty() || tokens < 4 || gen_ms < 120 {
        return; // 太短的一段（几乎瞬间返回）算出来没意义
    }
    let _guard = SPEED_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = load_speed(app);
    let entry = all
        .as_object_mut()
        .map(|m| {
            m.entry(provider_id.to_string())
                .or_insert_with(|| json!({"tokens": 0, "ms": 0, "samples": 0}))
                .clone()
        })
        .unwrap_or_else(|| json!({}));
    let tot_tokens = entry.get("tokens").and_then(|v| v.as_u64()).unwrap_or(0) + tokens;
    let tot_ms = entry.get("ms").and_then(|v| v.as_u64()).unwrap_or(0) + gen_ms;
    let samples = entry.get("samples").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
    let last = tokens as f64 * 1000.0 / gen_ms as f64;
    let avg = if tot_ms > 0 {
        tot_tokens as f64 * 1000.0 / tot_ms as f64
    } else {
        0.0
    };
    let rounded = |x: f64| (x * 10.0).round() / 10.0;
    let val = json!({
        "last": rounded(last), "avg": rounded(avg),
        "tokens": tot_tokens, "ms": tot_ms, "samples": samples, "at": now_ms(),
    });
    if let Some(m) = all.as_object_mut() {
        m.insert("__algo".into(), json!(SPEED_ALGO));
        m.insert(provider_id.to_string(), val.clone());
    }
    if let Ok(p) = speed_path(app) {
        if let Err(e) = crate::atomic_file::save_object(&p, &all) {
            eprintln!("保存速度记录失败：{e}");
        }
    }
    drop(_guard);
    emit(
        app,
        "agent://speed",
        json!({ "id": provider_id, "stat": val, "all": all }),
    );
}

#[tauri::command]
pub fn agent_speed_get(app: AppHandle) -> Value {
    load_speed(&app)
}

fn streamed_speed_tokens(out: &llm::ChatOut) -> u64 {
    let mut tokens = llm::estimate_tokens(&out.content) + llm::estimate_tokens(&out.reasoning);
    for call in &out.tool_calls {
        tokens += llm::estimate_tokens(&call.name) + llm::estimate_tokens(&call.raw_args);
    }
    tokens as u64
}

#[tauri::command]
pub async fn agent_config_get(app: AppHandle) -> Result<Value, String> {
    let cfg = store::load_providers(&app)?;
    Ok(json!({
        "activeId": cfg.active_id,
        "providers": cfg.providers,
        "secrets": store::secret_names(&app)?,
        "secretScheme": store::secret_scheme(),
        "workspace": store::default_workspace(&app).to_string_lossy(),
        "dataDir": store::agent_dir(&app).map(|d| d.to_string_lossy().to_string()).unwrap_or_default(),
        // 真实状态：前端切页/重连后靠它把"思考中"同步回来
        "running": app.state::<Arc<AgentState>>().running(None),
        "link": link_snapshot(&app, None),
    }))
}

/// 查这个供应商的余额（目前只接了 DeepSeek 的 /user/balance，别的厂商返回 supported=false）
#[tauri::command]
pub async fn agent_provider_balance(app: AppHandle, id: String) -> Result<Value, String> {
    let (provider, key) = resolve_provider(&app, Some(&id))?;
    tauri::async_runtime::spawn_blocking(move || llm::balance(&provider, &key))
        .await
        .map_err(|e| format!("查询余额任务失败: {e}"))?
}

/// 链路快照。**用 try_lock**：设备读写/升级/link_read 这些长操作会把 link 独占很久，
/// 而这些命令是同步跑在主线程上的 —— 一旦用 lock() 就会把整个界面冻住
/// （实测：长 link_read 期间前端每 1.5 秒轮询一次，最后被 Windows 判成"无响应"杀掉）。
/// 拿不到锁就返回 busy，界面照常。
fn link_snapshot(app: &AppHandle, session: Option<&str>) -> Value {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    if let Some(sid) = session {
        let link = st.links.lock().ok().and_then(|g| g.get(sid).cloned());
        let Some(link) = link else {
            return json!({ "connected": false, "label": "" });
        };
        if let Ok(g) = link.try_lock() {
            return json!({ "connected": g.conn.is_some(), "label": g.label.clone() });
        }
        return json!({ "connected": null, "label": "", "busy": true });
    }
    if let Ok(g) = st.links.try_lock() {
        let all = g
            .iter()
            .map(|(sid, l)| {
                let (connected, label) = l
                    .try_lock()
                    .map(|x| (x.conn.is_some(), x.label.clone()))
                    .unwrap_or((false, String::new()));
                json!({ "session": sid, "connected": connected, "label": label })
            })
            .collect::<Vec<_>>();
        return json!(all);
    }
    json!({ "busy": true })
}

#[tauri::command]
pub fn agent_provider_save(
    app: AppHandle,
    provider: Value,
    make_active: bool,
) -> Result<Value, String> {
    let mut parsed: Provider = serde_json::from_value(provider.clone())
        .map_err(|e| format!("模型配置无效：{e}"))?;
    parsed.id = parsed.id.trim().to_owned();
    let id = parsed.id.clone();
    if id.is_empty() {
        return Err("profile id 不能为空".into());
    }
    store::edit_providers(&app, |cfg| {
        match cfg.providers.iter().position(|p| p.id == id) {
            Some(i) => {
                parsed.merge_efforts(&cfg.providers[i], &provider);
                cfg.providers[i] = parsed;
            }
            None => cfg.providers.push(parsed),
        }
        if make_active {
            cfg.active_id = Some(id);
        } else if cfg.active_id.is_none() {
            cfg.active_id = cfg.providers.first().map(|p| p.id.clone());
        }
        Ok(())
    })?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn agent_provider_delete(app: AppHandle, id: String) -> Result<Value, String> {
    let mut removed = None;
    let cfg = store::edit_providers(&app, |cfg| {
        removed = cfg.providers.iter().find(|p| p.id == id).cloned();
        cfg.providers.retain(|p| p.id != id);
        if cfg.active_id.as_deref() == Some(id.as_str()) {
            cfg.active_id = cfg.providers.first().map(|p| p.id.clone());
        }
        Ok(())
    })?;
    if let Some(p) = removed {
        let still_uses = |key_name: &str| {
            cfg.providers
                .iter()
                .any(|other| other.id == key_name || other.api_key_ref.trim() == key_name)
        };
        if !still_uses(&p.id) {
            store::secret_set(&app, &p.id, "")?;
        }
        let key_ref = p.api_key_ref.trim();
        if !key_ref.is_empty() && key_ref != p.id && !still_uses(key_ref) {
            store::secret_set(&app, key_ref, "")?;
        }
    }
    forget_speed(&app, &id);
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn agent_provider_set_active(app: AppHandle, id: String) -> Result<Value, String> {
    store::edit_providers(&app, |cfg| {
        if !cfg.providers.iter().any(|p| p.id == id) {
            return Err("没有这个 profile".into());
        }
        cfg.active_id = Some(id);
        Ok(())
    })?;
    Ok(json!({ "ok": true }))
}

/// 存 API Key（Windows 上按当前用户 DPAPI 加密）
#[tauri::command]
pub fn agent_secret_set(app: AppHandle, name: String, value: String) -> Result<Value, String> {
    if name.trim().is_empty() {
        return Err("密钥名不能为空".into());
    }
    store::secret_set(&app, name.trim(), &value)?;
    Ok(json!({ "ok": true, "scheme": store::secret_scheme() }))
}

/// 拉模型列表，给下拉框用（读已保存的 profile）
#[tauri::command]
pub async fn agent_models(app: AppHandle, id: String) -> Result<Vec<String>, String> {
    let (provider, key) = resolve_provider(&app, Some(&id))?;
    tauri::async_runtime::spawn_blocking(move || llm::list_models(&provider, &key))
        .await
        .map_err(|e| format!("拉取模型列表失败: {e}"))?
}

/// 连通性自检：发一句最短的话过去（读已保存的 profile）
#[tauri::command]
pub async fn agent_ping_provider(app: AppHandle, id: String) -> Result<String, String> {
    let (provider, key) = resolve_provider(&app, Some(&id))?;
    tauri::async_runtime::spawn_blocking(move || ping_once(&provider, &key))
        .await
        .map_err(|e| format!("连通性自检任务失败: {e}"))?
}

fn ping_once(provider: &Provider, key: &str) -> Result<String, String> {
    let msgs = vec![
        json!({"role":"system","content":"只回复 ok"}),
        json!({"role":"user","content":"ping"}),
    ];
    let stop = AtomicBool::new(false);
    let out = llm::chat(provider, key, &msgs, &[], &stop, &mut llm::NullSink)?;
    // 显示真正用到的地址：Anthropic 协议走的是 /v1/messages，不是 /chat/completions
    let url = if llm::is_anthropic(provider) {
        anthropic::messages_url(&provider.endpoint)
    } else {
        provider.chat_url()
    };
    Ok(format!(
        "通了：{} · {}\n地址 {}\n回复 {:?}\ntokens in={} out={}",
        provider.name,
        provider.model,
        url,
        out.content.trim(),
        out.usage.prompt_tokens,
        out.usage.completion_tokens
    ))
}

/// 用**表单里刚填的值**试连（不必先保存）—— 填完 Key 就能点
#[tauri::command]
pub async fn agent_probe_models(
    app: AppHandle,
    provider: Provider,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    if provider.endpoint.trim().is_empty() {
        return Err("先填地址（endpoint）".into());
    }
    let key = form_key(&app, &provider, api_key)?;
    tauri::async_runtime::spawn_blocking(move || llm::list_models(&provider, &key))
        .await
        .map_err(|e| format!("探测模型列表失败: {e}"))?
}

#[tauri::command]
pub async fn agent_probe_chat(
    app: AppHandle,
    provider: Provider,
    api_key: Option<String>,
) -> Result<String, String> {
    if provider.endpoint.trim().is_empty() {
        return Err("先填地址（endpoint）".into());
    }
    if provider.model.trim().is_empty() {
        return Err("先填模型名".into());
    }
    let key = form_key(&app, &provider, api_key)?;
    tauri::async_runtime::spawn_blocking(move || ping_once(&provider, &key))
        .await
        .map_err(|e| format!("探测对话连通性失败: {e}"))?
}

/// 对同一模型实际发出多档思考请求，记录响应里可见的 reasoning、耗时和 token。
/// 注意：很多厂商只返回最终答案、不暴露隐藏 CoT；这种情况下只能证明请求参数和
/// 延迟/输出差异，不能把 reasoning 字符数当成模型内部真实思考量的绝对证明。
#[tauri::command]
pub async fn agent_probe_reasoning(
    app: AppHandle,
    provider: Provider,
    api_key: Option<String>,
    efforts: Option<Vec<String>>,
) -> Result<Value, String> {
    if provider.endpoint.trim().is_empty() {
        return Err("先填地址（endpoint）".into());
    }
    if provider.model.trim().is_empty() {
        return Err("先填模型名".into());
    }
    let key = form_key(&app, &provider, api_key)?;
    tauri::async_runtime::spawn_blocking(move || probe_reasoning_core(provider, &key, efforts))
        .await
        .map_err(|e| format!("探测思考强度失败: {e}"))?
}

fn probe_reasoning_core(
    mut provider: Provider,
    key: &str,
    efforts: Option<Vec<String>>,
) -> Result<Value, String> {
    provider.normalize_efforts();
    let mut requested = efforts.unwrap_or_default();
    requested.retain(|v| store::REASONING_EFFORTS.contains(&v.trim()));
    let mut seen = std::collections::BTreeSet::new();
    requested.retain(|v| seen.insert(v.clone()));
    if requested.is_empty() {
        requested = if provider.reasoning_effort.trim().is_empty() {
            vec![String::new()]
        } else {
            vec![provider.reasoning_effort.clone()]
        };
    }
    let prompt = "请先认真比较三种解法，再只回答最终数字：37 × 43 = ?";
    let mut results = Vec::new();
    for effort in requested {
        let mut p = provider.clone();
        p.reasoning_effort = effort.clone();
        p.max_output_tokens = p.max_output_tokens.clamp(1_024, 4_096);
        let messages = vec![json!({ "role": "user", "content": prompt })];
        let stop = AtomicBool::new(false);
        match llm::chat(&p, key, &messages, &[], &stop, &mut llm::NullSink) {
            Ok(out) => results.push(json!({
                "effort": if effort.is_empty() { "default" } else { effort.as_str() },
                "ok": true,
                "reasoning_chars": out.reasoning.chars().count(),
                "reasoning_preview": out.reasoning.chars().take(240).collect::<String>(),
                "answer": out.content.chars().take(160).collect::<String>(),
                "finish": out.finish,
                "prompt_tokens": out.usage.prompt_tokens,
                "completion_tokens": out.usage.completion_tokens,
                "first_ms": out.first_ms,
                "gen_ms": out.gen_ms,
                "response_model": out.response_model,
                "system_fingerprint": out.system_fingerprint,
            })),
            Err(e) => results.push(json!({
                "effort": if effort.is_empty() { "default" } else { effort.as_str() },
                "ok": false,
                "error": e,
            })),
        }
    }
    Ok(json!({
        "prompt": prompt,
        "provider": provider.id,
        "model": provider.model,
        "results": results,
        "note": "真实请求结果；若 reasoning_chars=0，说明接口没有暴露思考正文，不能据此判定没有思考。"
    }))
}

/// 表单里没填 Key 就退回密钥库里存的那把（改完别的字段直接测也能用）
fn form_key(app: &AppHandle, provider: &Provider, typed: Option<String>) -> Result<String, String> {
    let typed = typed.unwrap_or_default();
    if !typed.trim().is_empty() {
        return Ok(typed);
    }
    let name = if provider.api_key_ref.trim().is_empty() {
        provider.id.as_str()
    } else {
        provider.api_key_ref.as_str()
    };
    Ok(store::secret_get(app, name)?.unwrap_or_default())
}

/// 设当前会话的权限（read / ask / auto）
#[tauri::command]
pub fn agent_session_set_perm(app: AppHandle, id: String, perm: String) -> Result<Value, String> {
    let st = app.state::<Arc<AgentState>>();
    let (meta, approved) = st.update_approvals(&app, |pending, events| {
        let meta = store::session_set_permission(&app, &id, &perm)?;
        let (approved, resolved) = approval::change(pending, &id, &meta.perm);
        for event in resolved {
            events.resolved(event);
        }
        Ok((meta, approved))
    })?;
    append_state_note(&app, &id);
    Ok(json!({ "ok": true, "perm": meta.perm, "autoApproved": approved }))
}

/// 设置本会话的命令执行边界。`workspace` = Windows AppContainer，
/// `trusted` = 明确使用宿主权限。网络能力默认关闭，只有 sandbox=true 时才可能开启。
#[tauri::command]
pub fn agent_session_set_sandbox(
    app: AppHandle,
    id: String,
    mode: String,
    network: Option<bool>,
) -> Result<Value, String> {
    let parsed = sandbox::SandboxMode::parse(&mode);
    let meta = app.state::<Arc<AgentState>>().update_approvals(&app, |pending, events| {
        let meta = store::session_set_sandbox(&app, &id, parsed, network)?;
        approval::cancel_stale(pending, &meta, events);
        Ok(meta)
    })?;
    if parsed != sandbox::SandboxMode::Trusted { terminal::close(&id); }
    append_state_note(&app, &id);
    Ok(json!({
        "ok": true,
        "mode": meta.sandbox_mode,
        "network": meta.sandbox_network,
        "policy": sandbox::policy_for(parsed, meta.sandbox_network),
        "implementation": sandbox::describe().unwrap_or_else(|e| json!({ "error": e }))
    }))
}

#[tauri::command]
pub fn agent_sandbox_info() -> Value {
    sandbox::describe().unwrap_or_else(|e| json!({ "ok": false, "error": e }))
}

/// 设置/清除本次会话的目标（`/goal xxx` / `/goal clear`）。
/// 目标存在会话 meta 里，每一轮都会拼进系统提示 —— 相当于一个"一直记着"的长期指令。
#[tauri::command]
pub fn agent_session_set_goal(app: AppHandle, id: String, goal: String) -> Result<Value, String> {
    let text = goal.trim().to_string();
    let clearing = matches!(text.as_str(), "" | "clear" | "清除" | "清空");
    let meta = store::session_edit(&app, &id, |meta| {
        meta.goal = if clearing { String::new() } else { text };
        meta.updated = now_ms();
        Ok(())
    })?;
    append_state_note(&app, &id);
    Ok(json!({ "ok": true, "goal": meta.goal, "cleared": clearing }))
}

/// 把"当前权限 / 目标 / 称呼"追加成一条注记（内容没变就不追加，免得洪泛历史）
fn append_state_note(app: &AppHandle, session_id: &str) {
    let Some(m) = store::session_meta_of(app, session_id) else {
        return;
    };
    let Some(note) = state_note(
        &m.perm,
        &m.sandbox_mode,
        m.sandbox_network,
        &m.goal,
        &names_line(app, session_id),
    ) else {
        return;
    };
    let events = store::session_read(app, session_id);
    let same = matches!(events.last(), Some(Event::State { text, .. }) if text == &note);
    if !same {
        let _ = store::session_append(app, session_id, &Event::State { text: note, ts: 0 });
    }
}

/// 技能开关，旧调用默认操作全局技能。
#[tauri::command]
pub fn agent_skill_set_enabled(
    app: AppHandle,
    name: String,
    on: bool,
    scope: Option<String>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let path = store::skill_set_enabled(
        &app,
        &name,
        on,
        scope.as_deref().unwrap_or("global"),
        workspace
            .as_deref()
            .filter(|w| !w.trim().is_empty())
            .map(std::path::Path::new),
    )?;
    Ok(json!({ "ok": true, "path": path, "enabled": on }))
}

/// 从本机导入技能（SKILL.md 或装着它的目录）
#[tauri::command]
pub fn agent_skill_import(app: AppHandle, path: String) -> Result<Value, String> {
    let p = store::skill_import(&app, &path)?;
    Ok(json!({ "ok": true, "path": p }))
}

// ── 斜杠指令（/xxx）─────────────────────────────────────────────────
// 内置那些（/goal /compact /new /perm /stop /model /rename /skills /help）在前端 agSlash 里；
// 这里管**用户自己加**的：一条 .md 一条指令，放 agent/slash/ 下，frontmatter 写 name / description，
// 正文就是提示词模板 —— `{{args}}` 会替换成"斜杠指令后面跟的参数"，没写就附在末尾。
// 「用 skill 或其它手段提供指令」就靠这个目录：把文件丢进去即可（技能作者也能随技能一起分发）。
const SLASH_EXAMPLE: &str = "---\nname: explain\ndescription: 用三句话解释刚才那段输出（不跑工具）\n---\n\n用三句话解释上面最后一段输出或结果，别调用任何工具，中文，直接给结论。\n\n（提示：正文里写 {{args}} 的位置会被换成「/指令 后面跟的参数」；不写就附在末尾。）\n";

fn slash_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let d = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent")
        .join("slash");
    std::fs::create_dir_all(&d).map_err(|e| format!("建 {} 失败: {e}", d.display()))?;
    // 第一次跑：给一条示例，让用户知道格式
    if std::fs::read_dir(&d)
        .map(|mut i| i.next().is_none())
        .unwrap_or(false)
    {
        crate::atomic_file::write(&d.join("explain.md"), SLASH_EXAMPLE.as_bytes())?;
    }
    Ok(d)
}

#[derive(serde::Serialize)]
pub struct SlashCmd {
    pub name: String,
    pub description: String,
    pub body: String,
    pub path: String,
}

/// 列出自定义斜杠指令（/help 与设置页都用它）
#[tauri::command]
pub fn agent_slash_list(app: AppHandle) -> Vec<SlashCmd> {
    let Ok(dir) = slash_dir(&app) else {
        return Vec::new();
    };
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out: Vec<SlashCmd> = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("md") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&p) else {
            continue;
        };
        let (fm, body) = store::parse_frontmatter(&text);
        let name = fm.get("name").cloned().unwrap_or_else(|| {
            p.file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default()
        });
        let name = name.trim().trim_start_matches('/').to_string();
        if name.is_empty() {
            continue;
        }
        out.push(SlashCmd {
            name,
            description: fm
                .get("description")
                .cloned()
                .unwrap_or_default()
                .trim()
                .to_string(),
            body: body.trim().to_string(),
            path: p.to_string_lossy().to_string(),
        });
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

/// 斜杠指令目录（设置页「打开目录」用）
#[tauri::command]
pub fn agent_slash_dir(app: AppHandle) -> String {
    slash_dir(&app)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 存一条自定义斜杠指令
#[tauri::command]
pub fn agent_slash_save(
    app: AppHandle,
    name: String,
    description: String,
    body: String,
) -> Result<String, String> {
    let slug = store::slugify(&name);
    if slug.trim().is_empty() {
        return Err("名字不能为空".into());
    }
    let p = slash_dir(&app)?.join(format!("{slug}.md"));
    let text = format!(
        "---\nname: {}\ndescription: {}\n---\n\n{}\n",
        name.trim(),
        description.trim(),
        body.trim()
    );
    crate::atomic_file::write(&p, text.as_bytes())?;
    Ok(p.to_string_lossy().to_string())
}

/// 删一条自定义斜杠指令
#[tauri::command]
pub fn agent_slash_delete(app: AppHandle, name: String) -> Result<(), String> {
    let p = slash_dir(&app)?.join(format!("{}.md", store::slugify(&name)));
    if p.exists() {
        std::fs::remove_file(&p).map_err(|e| format!("删 {} 失败: {e}", p.display()))?;
    }
    Ok(())
}

/// 技能目录（"打开技能目录"用）
#[tauri::command]
pub fn agent_skills_dir(app: AppHandle) -> String {
    store::skills_dir(&app)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// 前端把"允许/拒绝"点完送回来
#[tauri::command]
pub fn agent_approval_result(
    app: AppHandle,
    id: u64,
    ok: bool,
    always: Option<String>,
    session: Option<String>,
) -> Result<Value, String> {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    st.update_approvals(&app, |pending, events| {
        let grant = if ok { always.as_deref() } else { None };
        let Some(waiter) = approval::take(pending, id, session.as_deref(), grant)? else {
            return Ok(json!({ "ok": false, "reason": "审批已撤销或过期" }));
        };
        let notify = |event| events.resolved(event);
        let Some(meta) = store::session_meta_of(&app, &waiter.sid) else {
            waiter.finish(id, "deleted", false, notify);
            return Ok(json!({ "ok": false, "reason": "原会话已不存在" }));
        };
        if !waiter.current(&meta)
            || meta.perm == "read"
            || waiter.cancelled()
            || store::tools_off(&app).contains(&waiter.tool)
        {
            let reason = waiter.cancel_reason().unwrap_or("perm_changed");
            waiter.finish(id, reason, false, notify);
            return Ok(json!({ "ok": false, "reason": "当前权限或工具状态已变化" }));
        }
        if let Some(rule) = grant {
            if let Err(e) = store::session_grant(&app, &waiter, rule) {
                waiter.finish(id, "decided", false, notify);
                return Err(e);
            }
        }
        waiter.finish(id, "decided", ok, notify);
        Ok(json!({ "ok": true, "allowed": grant }))
    })
}

/// 把"文本"页/附件写进工作区（二进制也用这个）
#[tauri::command]
pub fn agent_workspace_write_bytes(
    app: AppHandle,
    session_id: String,
    path: String,
    data: Vec<u8>,
) -> Result<String, String> {
    let ws = workspace_of(&app, &session_id);
    std::fs::create_dir_all(&ws).map_err(|e| format!("建工作区失败: {e}"))?;
    let target = store::resolve_in_workspace(&ws, &path)?;
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&target, &data).map_err(|e| format!("写失败: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

// ── 会话 ────────────────────────────────────────────────────────────

#[tauri::command]
pub fn agent_sessions(app: AppHandle) -> Vec<store::SessionMeta> {
    store::sessions_list(&app)
}

#[tauri::command]
pub fn agent_session_new(
    app: AppHandle,
    title: Option<String>,
    provider_id: Option<String>,
    ws_id: Option<String>,
    perm: Option<String>,
    sandbox_mode: Option<String>,
    sandbox_network: Option<bool>,
) -> Result<store::SessionMeta, String> {
    let prefs = store::SessionPreferences { perm, sandbox_mode, sandbox_network };
    create_session(&app, title, provider_id, ws_id, None, prefs)
}

fn new_session(
    app: &AppHandle,
    title: Option<String>,
    provider_id: Option<String>,
    ws_id: Option<String>,
    child: Option<store::ChildSession<'_>>,
) -> Result<store::SessionMeta, String> {
    create_session(app, title, provider_id, ws_id, child, Default::default())
}

fn create_session(
    app: &AppHandle,
    title: Option<String>,
    provider_id: Option<String>,
    ws_id: Option<String>,
    child: Option<store::ChildSession<'_>>,
    prefs: store::SessionPreferences,
) -> Result<store::SessionMeta, String> {
    let cfg = store::load_providers(app)?;
    let list = store::ensure_workspaces(app)?;
    // Never apply a vanished workspace's permissions to the fallback directory.
    if ws_id.as_ref().is_some_and(|id| !id.is_empty() && !list.iter().any(|w| &w.id == id)) {
        return Err("工作区已不存在，请重新选择".into());
    }
    let ws_entry = ws_id
        .as_deref()
        .and_then(|id| list.iter().find(|w| w.id == id))
        .or_else(|| list.first())
        .ok_or("缺少工作区")?;
    if ws_entry.id == "default" {
        std::fs::create_dir_all(&ws_entry.path).map_err(|e| format!("创建工作区失败：{e}"))?;
    }
    workspace_key(&ws_entry.path)?;
    store::session_new(
        app,
        title.as_deref().unwrap_or(""),
        ws_entry,
        cfg,
        provider_id,
        child,
        prefs,
    )
}

#[tauri::command]
pub async fn agent_session_load(app: AppHandle, id: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || store::session_snapshot(&app, &id))
        .await
        .map_err(|e| format!("读取会话任务失败: {e}"))?
}

#[tauri::command]
pub fn agent_session_delete(app: AppHandle, id: String) -> Result<Value, String> {
    store::session_delete_with_cleanup(&app, &id, || {
        let _ = stop_sessions(app.clone(), Some(id.clone()), "deleted", false);
        if let Some(st) = app.try_state::<Arc<AgentState>>() {
            st.link_close_session(&id);
            st.cache_clear(&id);
        }
        terminal::close(&id);
    })?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn agent_session_rename(app: AppHandle, id: String, title: String) -> Result<Value, String> {
    let saved = store::session_edit(&app, &id, |meta| {
        meta.rename_manual(title);
        meta.updated = now_ms();
        Ok(())
    })?;
    emit(&app, "agent://session", json!(saved));
    Ok(json!({ "ok": true, "title_version": saved.title_version }))
}

/// 会话中途换模型：把"这个会话用哪个 profile"也一起改掉。
/// 不这么做的话会出现两套口径 —— 发送时用的是全局 active（`agent_send` 带过去的 providerId），
/// 而会话自己记的还是旧 profile：上下文面板显示的窗口、压缩判断的预算全是旧模型的。
#[tauri::command]
pub fn agent_session_set_provider(
    app: AppHandle,
    id: String,
    provider_id: String,
) -> Result<Value, String> {
    let cfg = store::load_providers(&app)?;
    let p = cfg
        .providers
        .iter()
        .find(|x| x.id == provider_id)
        .ok_or("找不到这个供应商 profile")?;
    let meta = store::session_edit(&app, &id, |meta| {
        let effort_supported = meta.reasoning_effort.is_empty()
            || p.reasoning_efforts
                .iter()
                .any(|v| v == &meta.reasoning_effort);
        if meta.provider_id != provider_id || meta.model != p.model || !effort_supported {
            meta.provider_id = provider_id;
            meta.model = p.model.clone();
            meta.reasoning_effort = p.reasoning_effort.clone();
            meta.updated = now_ms();
        }
        Ok(())
    })?;
    Ok(json!({
        "ok": true,
        "provider": meta.provider_id,
        "model": meta.model,
        "reasoning_effort": meta.reasoning_effort
    }))
}

#[tauri::command]
pub fn agent_session_set_reasoning(
    app: AppHandle,
    id: String,
    effort: String,
) -> Result<Value, String> {
    let cfg = store::load_providers(&app)?;
    let meta = store::session_edit(&app, &id, |meta| {
        let provider = cfg
            .providers
            .iter()
            .find(|x| x.id == meta.provider_id)
            .ok_or("找不到这个供应商 profile")?;
        let requested = effort.trim();
        if !requested.is_empty() && !provider.reasoning_efforts.iter().any(|v| v == requested) {
            return Err(format!("这个模型没有启用思考强度 {}", requested));
        }
        if meta.reasoning_effort != requested {
            meta.reasoning_effort = requested.to_string();
            meta.updated = now_ms();
        }
        Ok(())
    })?;
    Ok(json!({ "ok": true, "reasoning_effort": meta.reasoning_effort }))
}

fn workspace_key(path: &str) -> Result<std::path::PathBuf, String> {
    let dir = std::path::Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("请选择已存在的工作区目录：{path}"));
    }
    let real = dir.canonicalize().map_err(|e| format!("无法访问目录 {path}：{e}"))?;
    #[cfg(windows)]
    let real = std::path::PathBuf::from(real.to_string_lossy().to_lowercase());
    Ok(real)
}

#[tauri::command]
pub fn agent_session_set_workspace(
    app: AppHandle,
    id: String,
    path: String,
) -> Result<Value, String> {
    let key = workspace_key(&path)?;
    if terminal::rebind(&id, || {
        let mut changed = false;
        store::session_edit(&app, &id, |meta| {
            changed = workspace_key(&meta.workspace).as_ref().ok() != Some(&key);
            if changed {
                meta.workspace = path.clone();
            }
            Ok(())
        })?;
        Ok(changed)
    })? {
        cancel_stale_approvals(&app, &id)?;
    }
    Ok(json!({ "ok": true, "workspace": path }))
}

fn cancel_stale_approvals(app: &AppHandle, id: &str) -> Result<(), String> {
    app.state::<Arc<AgentState>>().update_approvals(app, |pending, events| {
        let meta = store::session_meta_of(app, id).ok_or("会话已不存在")?;
        approval::cancel_stale(pending, &meta, events);
        Ok(())
    })
}

// ── 工作区 ──────────────────────────────────────────────────────────

#[tauri::command]
pub fn agent_workspaces(app: AppHandle) -> Result<Vec<store::Workspace>, String> {
    store::ensure_workspaces(&app)
}

#[tauri::command]
pub fn agent_workspace_new(
    app: AppHandle,
    path: String,
    name: Option<String>,
) -> Result<store::Workspace, String> {
    let key = workspace_key(&path)?;
    store::edit_workspaces(&app, |list| {
        if let Some(existing) = list.iter().find(|w| {
            w.path == path || workspace_key(&w.path).as_ref().ok() == Some(&key)
        }) {
            return Ok(existing.clone());
        }
        let w = store::new_workspace(&path, name.as_deref().unwrap_or(""));
        list.push(w.clone());
        Ok(w)
    })
}

#[tauri::command]
pub fn agent_workspace_delete(app: AppHandle, id: String) -> Result<Value, String> {
    if id == "default" {
        return Err("默认工作区不能删".into());
    }
    store::edit_workspaces(&app, |list| {
        let fallback = list
            .iter()
            .find(|w| w.id == "default")
            .cloned()
            .ok_or("缺少默认工作区，已取消删除")?;
        let mut moved_sessions = 0usize;
        for session in store::sessions_list(&app) {
            if session.ws != id {
                continue;
            }
            if terminal::rebind(&session.id, || {
                let mut rebound = false;
                store::session_edit(&app, &session.id, |moved| {
                    if moved.ws == id {
                        moved.ws = "default".into();
                        moved.workspace = fallback.path.clone();
                        rebound = true;
                    }
                    Ok(())
                })?;
                Ok(rebound)
            })? {
                cancel_stale_approvals(&app, &session.id)?;
                moved_sessions += 1;
            }
        }
        list.retain(|w| w.id != id);
        Ok(json!({ "ok": true, "moved_sessions": moved_sessions }))
    })
}

/// 只改名字（路径不动，免得把会话里的相对路径搞乱）
#[tauri::command]
pub fn agent_workspace_rename(app: AppHandle, id: String, name: String) -> Result<Value, String> {
    store::edit_workspaces(&app, |list| {
        if let Some(w) = list.iter_mut().find(|w| w.id == id) {
            w.name = name;
        }
        Ok(json!({ "ok": true }))
    })
}

// ── 技能 ────────────────────────────────────────────────────────────

#[tauri::command]
pub fn agent_skills(app: AppHandle) -> Vec<store::SkillInfo> {
    store::skills_list(&app)
}

#[tauri::command]
pub fn agent_skills_effective(app: AppHandle, workspace: Option<String>) -> Vec<store::SkillInfo> {
    store::skills_effective(
        &app,
        workspace
            .as_deref()
            .filter(|w| !w.trim().is_empty())
            .map(std::path::Path::new),
    )
}

#[tauri::command]
pub fn agent_skill_read(
    app: AppHandle,
    name: String,
    scope: Option<String>,
    workspace: Option<String>,
    resource: Option<String>,
) -> Result<String, String> {
    store::skill_read_scoped(
        &app,
        workspace
            .as_deref()
            .filter(|w| !w.trim().is_empty())
            .map(std::path::Path::new),
        scope.as_deref().unwrap_or("global"),
        &name,
        resource.as_deref(),
    )
}

fn skill_workspace(scope: &str, workspace: Option<&str>) -> Result<std::path::PathBuf, String> {
    match scope {
        "workspace" => workspace
            .filter(|w| !w.trim().is_empty())
            .map(std::path::PathBuf::from)
            .ok_or_else(|| "要指定工作区".into()),
        "global" => Ok(std::path::PathBuf::new()),
        _ => Err("仅支持修改全局和项目技能".into()),
    }
}

#[tauri::command]
pub fn agent_skill_save(
    app: AppHandle,
    name: String,
    content: String,
    scope: Option<String>,
    workspace: Option<String>,
) -> Result<String, String> {
    let scope = scope.as_deref().unwrap_or("global");
    let ws = skill_workspace(scope, workspace.as_deref())?;
    store::skill_write_in(&app, &ws, scope, &name, &content)
}

#[tauri::command]
pub fn agent_skill_delete(
    app: AppHandle,
    name: String,
    scope: Option<String>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let scope = scope.as_deref().unwrap_or("global");
    let ws = skill_workspace(scope, workspace.as_deref())?;
    store::skill_delete_in(&app, &ws, scope, &name)?;
    Ok(json!({"ok":true,"archived":scope=="workspace"}))
}

#[tauri::command]
pub fn agent_tools() -> Vec<Value> {
    tools::catalog()
        .iter()
        .map(|t| json!({ "name": t.name, "description": t.description, "host": t.host }))
        .collect()
}

// ── 上下文组装 / 压缩 ───────────────────────────────────────────────

/// 工具清单（只读 + 开关）。注意：开关按会话冻结，改了要**新会话**才生效
/// （工具定义在 prompt 最前面，中途改会把整段历史和前缀缓存一起作废）。
#[tauri::command]
pub fn agent_tools_list(app: AppHandle) -> Vec<Value> {
    let off = store::tools_off(&app);
    tools::catalog()
        .iter()
        .map(|t| {
            json!({
                "name": t.name, "description": t.description, "host": t.host,
                "danger": tools::is_dangerous(&t.name),
                "category": tools::tool_category(t.name),
                "core": tools::is_core_tool(t.name),
                "enabled": !off.contains(&t.name.to_string()),
                "bytes": serde_json::to_string(&tools::schema_json(std::slice::from_ref(t), true)).map(|s| s.len()).unwrap_or(0),
            })
        })
        .collect()
}

#[tauri::command]
pub fn agent_tool_set(app: AppHandle, name: String, on: bool) -> Result<Value, String> {
    if !tools::is_known(&name) {
        return Err(format!("没有这个工具：{name}"));
    }
    if !on && tools::is_core_tool(&name) {
        return Err(format!("{name} 是基本工具，不允许关闭"));
    }
    store::tools_off_set(&app, &name, !on)?;
    Ok(
        json!({ "ok": true, "note": "下个新会话生效（工具定义在请求最前面，中途改会让整个前缀缓存作废）" }),
    )
}

#[tauri::command]
pub fn agent_tools_bulk_set(
    app: AppHandle,
    category: Option<String>,
    on: bool,
) -> Result<Value, String> {
    let names: Vec<String> = tools::catalog()
        .into_iter()
        .filter(|t| {
            category
                .as_deref()
                .map(|c| c == "全部" || tools::tool_category(t.name) == c)
                .unwrap_or(true)
        })
        .filter(|t| on || !tools::is_core_tool(t.name))
        .map(|t| t.name.to_string())
        .collect();
    store::tools_off_set_many(&app, &names, !on)?;
    let skipped = tools::catalog()
        .iter()
        .filter(|t| {
            !on && category
                .as_deref()
                .map(|c| c == "全部" || tools::tool_category(t.name) == c)
                .unwrap_or(true)
                && tools::is_core_tool(t.name)
        })
        .count();
    Ok(json!({
        "ok": true,
        "changed": names.len(),
        "skippedCore": skipped,
        "note": format!("已{} {} 个工具；{} 个基本工具保持开启。对新会话生效。", if on { "开启" } else { "关闭" }, names.len(), skipped)
    }))
}

/// 全局指导文件（AGENTS.md）：人格 / 口吻 / 通用规矩 —— "一直在场"的东西写这儿，不写技能
#[tauri::command]
pub fn agent_guidance_get(app: AppHandle, workspace: Option<String>) -> Value {
    let ws = workspace
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from);
    json!({
        "globalPath": store::global_guidance_path(&app).map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        "global": store::read_global_guidance(&app),
        "workspace": ws.as_ref().map(|w| store::read_workspace_guidance(w)).unwrap_or_default(),
        "workspacePath": ws.as_ref().map(|w| w.join("AGENTS.md").to_string_lossy().to_string()).unwrap_or_default(),
    })
}

#[tauri::command]
pub fn agent_guidance_set(
    app: AppHandle,
    text: String,
    workspace: bool,
    path: Option<String>,
) -> Result<Value, String> {
    if workspace {
        let ws = path
            .filter(|p| !p.trim().is_empty())
            .ok_or("要指定工作区")?;
        let ws = std::path::PathBuf::from(ws);
        std::fs::create_dir_all(&ws).map_err(|e| e.to_string())?;
        let p = ws.join("AGENTS.md");
        crate::atomic_file::write(&p, text.as_bytes())?;
        return Ok(json!({ "ok": true, "path": p.to_string_lossy() }));
    }
    let p = store::write_global_guidance(&app, &text)?;
    Ok(json!({ "ok": true, "path": p }))
}

/// 项目技能，含已停用项，优先使用 .kdock/skills。
#[tauri::command]
pub fn agent_skills_workspace(workspace: String) -> Vec<store::SkillInfo> {
    if workspace.trim().is_empty() {
        return Vec::new();
    }
    store::workspace_skills(&std::path::PathBuf::from(workspace))
}

/// 全局技能 → 工作区专属（先归档备份，再从全局移除）
#[tauri::command]
pub fn agent_skill_convert(
    app: AppHandle,
    name: String,
    workspace: String,
) -> Result<Value, String> {
    let r = store::skill_convert_to_workspace(&app, &name, &workspace)?;
    Ok(json!({ "ok": true, "detail": r }))
}

#[tauri::command]
pub fn agent_skill_archive(app: AppHandle) -> Vec<store::ArchiveInfo> {
    store::archive_list(&app)
}

#[tauri::command]
pub fn agent_skill_archive_restore(
    app: AppHandle,
    name: String,
    scope: Option<String>,
    workspace: Option<String>,
) -> Result<Value, String> {
    let scope = scope.unwrap_or_else(|| "global".into());
    let r = store::archive_restore(&app, &name, &scope, workspace.as_deref().unwrap_or(""))?;
    Ok(json!({ "ok": true, "path": r }))
}

#[tauri::command]
pub fn agent_skill_archive_delete(app: AppHandle, name: String) -> Result<Value, String> {
    store::archive_delete(&app, &name)?;
    Ok(json!({ "ok": true }))
}

/// 把老的「常驻技能」迁移成全局指导文件（AGENTS.md）。
/// 常驻那套已经不用了：人格/身份这类"一直在场"的东西按 Codex 的分工应该写指导文件，
/// 技能则回到"索引里一行、正文按需读"。迁移是**保行为**的：正文照样每轮都在，只是换了载体。
#[tauri::command]
pub fn agent_migrate_always_skills(app: AppHandle) -> Value {
    let Some(p) = store::skills_always_path_pub(&app) else {
        return json!({ "migrated": 0 });
    };
    let slugs = store::skills_always(&app);
    if slugs.is_empty() {
        return json!({ "migrated": 0 });
    }
    let list = store::skills_list(&app);
    let mut body = String::new();
    for s in list
        .iter()
        .filter(|s| s.enabled && slugs.contains(&s.slug))
    {
        let Ok(text) = store::skill_read_scoped(&app, None, "global", &s.slug, None) else {
            continue;
        };
        let (_, b) = store::parse_frontmatter(&text);
        if b.trim().is_empty() {
            continue;
        }
        body.push_str(&format!("## {}\n{}\n\n", s.slug, b.trim()));
    }
    if body.trim().is_empty() {
        return json!({ "migrated": 0 });
    }
    let old = store::read_global_guidance(&app);
    let merged = if old.trim().is_empty() {
        format!("# 全局指导（从常驻技能迁移而来）\n\n{body}")
    } else {
        format!("{old}\n\n{}", body)
    };
    let r = store::write_global_guidance(&app, &merged);
    if r.is_ok() {
        // 老文件改名留档：不删，用户能对拍
        let _ = std::fs::rename(&p, p.with_extension("json.migrated"));
    }
    json!({
        "migrated": body.lines().filter(|l| l.starts_with("## ")).count(),
        "slugs": slugs,
        "note": r.ok().unwrap_or_default(),
    })
}

/// 会话内称呼那一行（第一轮由模型从"用户自称 / 身份技能"里总结出来；没定下来就返回空串，
/// 免得凭空编出真实姓名）。
fn names_line(app: &AppHandle, session_id: &str) -> String {
    let Some(m) = store::session_meta_of(app, session_id) else {
        return String::new();
    };
    let u = m.user_name.trim();
    let a = m.agent_name.trim();
    if u.is_empty() && a.is_empty() {
        return String::new();
    }
    format!(
        "本会话里的称呼：{}（用户） / {}（你自己）。对话里就按这个称呼来回，别用别的名字。\n",
        if u.is_empty() { "用户" } else { u },
        if a.is_empty() { "Agent" } else { a },
    )
}

/// 系统提示（= 前缀骨架）。**只放"一个会话里不会变"的东西**：
/// 内置指令 + 工作区路径 + 静态权限规则 + 技能索引 + 两份指导文件。
/// 权限值 / 目标 / 称呼这类会变的，走 `Event::State` 注记追加在尾部 ——
/// 前缀里改一个字，它后面的整段历史缓存就全作废，这是命中率的第一杀手。
fn system_prompt(app: &AppHandle, workspace: &std::path::Path) -> String {
    let mut p = String::new();
    // ① 内置指令（只读、可选项可关）—— 角色 / 连接用法 / 做事原则 / 上下文卫生
    p.push_str(&builtin::text());
    // ② 全局指导（个人约定，跟项目无关）
    let g = store::read_global_guidance(app);
    if !g.trim().is_empty() {
        p.push_str(
            "\n全局指导（AGENTS.md，用户自己的持久约定：人格 / 口吻 / 通用规矩，优先遵守）：\n",
        );
        p.push_str(g.trim());
        p.push('\n');
    }
    // ④ 权限：这里只写**静态规则**；当前值走"会话状态注记"（见 Event::State），
    //    免得用户切一次权限就把整个前缀（含全部历史）的缓存打掉
    p.push_str(
        "\n权限（当前值以最新一条「会话状态」注记为准，没有注记就是「需要批准」）：\n\
         · 只读：写设备/写文件/跑命令/烧录都会被后端直接拒绝，别去试；\n\
         · 需要批准：危险动作前系统会弹给用户点允许，你只管说明你要做什么；\n\
         · 自动：危险动作也会直接执行，做完必须汇报清楚。\n\n",
    );
    /* ⑤ 以下都是**跟着工作区变**的东西，放最后 ——
    "先稳后变"是有意的：前缀缓存从第 0 个 token 开始比，换工作区时前面那段照样命中。 */
    p.push_str(&format!(
        "工作区（相对路径都相对它）：{}\n",
        workspace.to_string_lossy()
    ));
    p.push_str(&store::skills_index_for(app, workspace));
    p.push('\n');
    let w = store::read_workspace_guidance(workspace);
    if !w.trim().is_empty() {
        p.push_str("\n工作区指导（本项目的 AGENTS.md，比全局指导更具体，优先遵守）：\n");
        p.push_str(w.trim());
        p.push('\n');
    }
    p
}

/// 会话状态注记：权限 / 目标 / 称呼。变了才追加一条（尾部几十 token），
/// 不再每次改动都重写系统提示。
fn state_note(
    perm: &str,
    sandbox_mode: &str,
    sandbox_network: bool,
    goal: &str,
    names: &str,
) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    let mode = sandbox::SandboxMode::parse(sandbox_mode);
    let network_allowed = mode == sandbox::SandboxMode::Trusted || sandbox_network;
    parts.push(format!(
        "权限={}",
        match perm {
            "read" => "只读",
            "auto" => "自动",
            _ => "需要批准",
        }
    ));
    parts.push(format!(
        "命令沙箱={}；网络={}；扩展/MCP 工具未加载时先用 tool_search + tool_load 按需加载",
        match mode {
            sandbox::SandboxMode::Workspace => "工作区 AppContainer",
            sandbox::SandboxMode::Trusted => "完全访问",
        },
        if network_allowed {
            "允许（命令可联网；web_fetch / web_download / browser_* 可用）"
        } else {
            "禁止（命令和 web_fetch / web_download / browser_* 均不可用）"
        }
    ));
    if mode == sandbox::SandboxMode::Trusted {
        parts.push(
            "完全访问：write/edit/mkdir 可使用工作区外绝对路径；run/test 的 cwd 也可指向工作区外"
                .to_string(),
        );
    }
    parts.push(
        "workspace_read 支持 PDF/DOCX/XLSX/PPTX，page 从 1 起，引用附件原文写 [文件相对路径#p页码]。图像只在本轮有图片块时可见，否则使用 image_ocr 并说明限制。生成 PDF 用 tool_load 加载 latex_report，失败时提供完整的 latex 围栏代码（article + fontspec，中文用 Microsoft YaHei）。公式用 $...$ 或 $$...$$。封装必须核对型号、脚数和手册，source 写明出处页码，未知尺寸标示意。消息图表=可用（```visualize JSON``` 支持 line/area/bar/barh/scatter/pie/donut/sparkline/pinout/bitfield/timing/svg，也可直接输出 ```svg``` 矢量图）"
            .to_string(),
    );
    parts.push("右栏工具：inspector_open 展示工作区文档、串口或 Git；wave_inspect 对最近采集分段统计，无需发送原始波形。完全访问下 terminal_start/input/read/close 使用会话专属交互终端。需要等待时单独调用 agent_wait 暂停本轮，计时结束后会在本会话继续，检查实际结果，勿盲目循环。".to_string());
    if !goal.trim().is_empty() {
        parts.push(format!("目标={}", goal.trim()));
    }
    if !names.trim().is_empty() {
        parts.push(names.trim().trim_end_matches('。').to_string());
    }
    Some(format!("<会话状态>{}</会话状态>", parts.join("；")))
}

/// 冻结的骨架：本会话第一次请求时生成并写进 meta，之后原样复用。
/// 想改（改了技能/指导文件/工具开关）：**新开会话**就吃新的 ——
/// 会话中途不动它是有意的：前缀稳，缓存才命中。
fn system_prompt_frozen(app: &AppHandle, session_id: &str, workspace: &std::path::Path) -> String {
    if let Some(m) = store::session_meta_of(app, session_id) {
        if !m.system_prompt.trim().is_empty() {
            return m.system_prompt;
        }
    }
    let text = system_prompt(app, workspace);
    store::session_edit(app, session_id, |m| {
        if m.system_prompt.trim().is_empty() {
            m.system_prompt = text.clone();
        }
        Ok(())
    })
    .map(|m| m.system_prompt)
    .unwrap_or(text)
}

/// 本会话冻结的工具清单（第一次请求时快照）。返回名字表（顺序固定）。
fn tools_frozen(app: &AppHandle, session_id: &str) -> Vec<String> {
    if let Some(m) = store::session_meta_of(app, session_id) {
        if !m.tools.is_empty() {
            return m.tools;
        }
    }
    let off = store::tools_off(app);
    // 新会话默认只带核心工具包，其余内置/MCP 工具由 tool_search +
    // tool_load 按需扩展。这样工具 schema 不再从第一轮就吃掉大量上下文。
    let names: Vec<String> = tools::catalog()
        .iter()
        .filter(|t| tools::is_core_tool(t.name) && !off.contains(&t.name.to_string()))
        .map(|t| t.name.to_string())
        .collect();
    store::session_edit(app, session_id, |m| {
        if m.tools.is_empty() {
            m.tools = names.clone();
        }
        Ok(())
    })
    .map(|m| m.tools)
    .unwrap_or(names)
}

/// 按会话冻结的**完整工具 schema**拼出请求前缀。
///
/// 为什么不只冻结名字：MCP 服务原地升级时，工具名可能不变，但 description /
/// inputSchema 会变；只按名字重建仍会在用户不知情时让整段前缀缓存失效。
/// 旧会话没有单独的 schema 快照文件时，这里首次补齐；此后本会话完全复用该文件。
fn tools_schema_frozen(app: &AppHandle, session_id: &str) -> Vec<Value> {
    let snapshot = store::session_tool_schemas_get(app, session_id);
    if !snapshot.is_empty() {
        return snapshot;
    }

    let names = tools_frozen(app, session_id);
    let all = tools::schema_json(&tools::catalog(), true);
    let mut frozen: Vec<Value> = Vec::new();
    for n in &names {
        if let Some(v) = all
            .iter()
            .find(|v| v["function"]["name"].as_str() == Some(n.as_str()))
        {
            frozen.push(v.clone());
        }
    }
    let (mcp_schemas, _) = mcp::all_tool_schemas_cached(app);
    for s in mcp_schemas {
        if let Some(n) = s["function"]["name"].as_str() {
            if names.iter().any(|x| x == n) {
                frozen.push(s);
            }
        }
    }
    let _ = store::session_tool_schemas_save(app, session_id, &frozen);
    frozen
}

/// 请求前"裁剪"：只影响**这一次请求**，不写文件（codex 里叫 for_prompt）。
/// 从摘要之后的第一条开始，按 token 预算丢掉最老的几轮；至少留最后两轮。
/// 请求前的裁剪。两个要点：
///   · 触发线 80%、但**一次降到 60%**（水位线，不是贴着砍）—— 贴着砍会逐轮往前滑，
///     每轮都变成"从裁剪点往后全 miss"，前缀缓存等于白建；
///   · 估算口径要含工具定义（它在 prompt 最前面，也是最大的一块）。
#[cfg(test)]
fn trim_for_request(messages: Vec<Value>, budget: usize, tools_tokens: usize) -> Vec<Value> {
    trim_for_request_detailed(messages, budget, tools_tokens).0
}

#[derive(Debug, Clone, Copy)]
struct TrimStats {
    before: usize,
    after: usize,
    trigger: usize,
    target: usize,
    messages_before: usize,
    messages_after: usize,
    did_trim: bool,
}

fn trim_for_request_detailed(
    messages: Vec<Value>,
    budget: usize,
    tools_tokens: usize,
) -> (Vec<Value>, TrimStats) {
    let trigger = budget * 8 / 10;
    let target = budget * 6 / 10;
    let messages_before = messages.len();
    let used = llm::estimate_messages_tokens(&messages) + tools_tokens;
    if used <= trigger {
        return (
            messages,
            TrimStats {
                before: used,
                after: used,
                trigger,
                target,
                messages_before,
                messages_after: messages_before,
                did_trim: false,
            },
        );
    }
    // 第 0 条是系统提示，可能第 1 条是摘要 —— 这两个都不动
    let head = if messages.len() > 1
        && messages[1].get("role").and_then(|r| r.as_str()) == Some("user")
        && messages[1]
            .get("content")
            .and_then(|c| c.as_str())
            .map(|c| c.starts_with("<对话摘要>"))
            .unwrap_or(false)
    {
        2
    } else {
        1
    };
    let mut cut = head;
    let mut cur = messages.clone();
    while llm::estimate_messages_tokens(&cur) + tools_tokens > target {
        // 找下一个"轮次边界"（必须落在 user 消息，确保裁剪后第一条非 system 消息是 user，兼容 Anthropic 等严格接口）
        let mut next = cut;
        while next < messages.len() {
            let m = &messages[next];
            let is_user = m.get("role").and_then(|r| r.as_str()) == Some("user");
            if next > cut && is_user {
                break;
            }
            next += 1;
        }
        if next >= messages.len() || messages.len() - next < 3 {
            break; // 再切就只剩系统提示了，别切
        }
        cut = next;
        // 注意：这里必须从 cut 开始，而不是从 head 开始。否则 cut 只在循环里前进，
        // 返回的 cur 却始终是完整历史 —— 裁剪看起来跑了，实际一条都没删。
        cur = messages[cut..].to_vec();
        cur.insert(0, messages[0].clone());
        if head == 2 {
            cur.insert(1, messages[1].clone());
        }
    }
    let after = llm::estimate_messages_tokens(&cur) + tools_tokens;
    let stats = TrimStats {
        before: used,
        after,
        trigger,
        target,
        messages_before,
        messages_after: cur.len(),
        did_trim: cut > head,
    };
    (cur, stats)
}

fn tool_msg(id: &str, text: &str) -> Value {
    json!({ "role": "tool", "tool_call_id": id, "content": text })
}

/// 工具结果进入上下文前的预算。
///
/// 原来的 260-token 一刀切会把串口帧和示波器读数截在关键字段中间。这里按
/// “工具类型 × 当前上下文大小”分配预算：小上下文模型收紧，大上下文模型留足
/// 本工具真正要用的细节。无论最终预算多少，全文都会落盘并可 output_read 回查。
#[derive(Debug, Clone, Copy)]
struct ToolResultBudget {
    tokens: usize,
    head_pct: usize,
    error_lines: bool,
}

impl ToolResultBudget {
    fn new(tokens: usize, head_pct: usize, error_lines: bool) -> Self {
        Self { tokens, head_pct, error_lines }
    }
}

fn tool_result_budget(tool: &str, context_tokens: usize) -> ToolResultBudget {
    // 上下文压力系数：>=256K 用 100%，128K 约 88%，32K 约 62%，8K 降到 50%。
    let pressure = (context_tokens as f64 / 256_000.0).clamp(0.5, 1.0);
    let scaled = |base: usize| ((base as f64 * pressure).round() as usize).max(120);
    match tool {
        "output_read" => ToolResultBudget::new(scaled(900), 70, false),
        "skill_read" | "skill_list" => ToolResultBudget::new(scaled(1_800), 80, false),
        "link_read" | "port_read" => ToolResultBudget::new(scaled(720), 45, true),
        "scope_measure" => ToolResultBudget::new(scaled(520), 80, false),
        // Wave reports already contain at most 32 min/max pairs. Never cut their JSON header.
        "scope_waveform" | "wave_inspect" => ToolResultBudget::new(900, 80, false),
        "terminal_read" | "terminal_start" => ToolResultBudget::new(scaled(1200), 35, true),
        "la_read" | "la_state" | "la_decoders" => ToolResultBudget::new(scaled(1600), 80, false),
        "workspace_read" | "document_read" | "web_fetch" | "browser_read" | "browser_snapshot"
        | "screen_ocr" | "image_ocr" | "ocr_read" => ToolResultBudget::new(scaled(1400), 75, false),
        "edithere_status" | "edithere_export" | "edithere_annotate" => {
            ToolResultBudget::new(scaled(1400), 85, false)
        }
        "parallel_read" | "tool_batch" => ToolResultBudget::new(scaled(1800), 65, true),
        "flash" | "firmware_upgrade" | "ssh_run" => ToolResultBudget::new(scaled(720), 35, true),
        other if other.starts_with("mcp__") => ToolResultBudget::new(scaled(480), 45, true),
        _ => ToolResultBudget::new(scaled(260), 60, false),
    }
}

/// 按和 llm::estimate_tokens 相同的口径，取开头不超过 budget token 的字符
fn take_head_tokens(text: &str, budget: usize) -> String {
    let mut ascii = 0usize;
    let mut wide = 0usize;
    let mut end = 0usize;
    for (i, c) in text.char_indices() {
        let a = ascii + usize::from(c.is_ascii());
        let w = wide + usize::from(!c.is_ascii());
        if a.div_ceil(4) + w > budget { break; }
        ascii = a; wide = w; end = i + c.len_utf8();
    }
    text[..end].to_string()
}

/// 取结尾不超过 budget token 的字符
fn take_tail_tokens(text: &str, budget: usize) -> String {
    let mut ascii = 0usize;
    let mut wide = 0usize;
    let mut start = text.len();
    for (i, c) in text.char_indices().rev() {
        let a = ascii + usize::from(c.is_ascii());
        let w = wide + usize::from(!c.is_ascii());
        if a.div_ceil(4) + w > budget { break; }
        ascii = a; wide = w; start = i;
    }
    text[start..].to_string()
}

/// 从长输出中间挑出真正影响调试结论的行：错误/超时/CRC/ACK/断言。
fn take_signal_lines(text: &str, budget: usize) -> String {
    if budget == 0 { return String::new(); }
    let mut picked = std::collections::VecDeque::with_capacity(12);
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() {
            continue;
        }
        let low = l.to_ascii_lowercase();
        let hit = [
            "error",
            "err",
            "fail",
            "failed",
            "timeout",
            "timed out",
            "crc",
            "checksum",
            "nack",
            "nak",
            "reject",
            "panic",
            "assert",
            "exception",
            "denied",
            "refused",
            "disconnect",
            "错误",
            "失败",
            "超时",
            "校验",
            "异常",
            "拒绝",
            "断开",
        ]
        .iter()
        .any(|k| low.contains(k));
        if hit {
            if picked.len() == 12 {
                picked.pop_front();
            }
            picked.push_back(l);
        }
    }
    if picked.is_empty() { return String::new(); }
    take_tail_tokens(&picked.make_contiguous().join("\n"), budget)
}

/// 超长的工具结果：按工具类型保留头/尾/关键错误行，全文落盘。
// Prefer a valid summary with the locations of protocol errors to a split JSON response.
fn logic_report(text: &str, saved: Option<&str>, limit: usize) -> Option<String> {
    let mut v: Value = serde_json::from_str(text).ok()?;
    let mut decoders = v.get_mut("解码器")?.as_array_mut()?.drain(..).collect::<Vec<_>>();
    let measures = v.get_mut("测量")?.as_array_mut()?.drain(..).collect::<Vec<_>>();
    v["标记"] = json!([]);
    v["提示"] = json!("仅摘要。用 la_read 指定 decoder、start、count 或 errors_only 读局部；完整结果用 output_read。");
    v["output_read"] = json!(saved);
    v["解码器数量"] = json!(decoders.len());
    v["通道数量"] = json!(measures.len());
    decoders.sort_by_key(|d|std::cmp::Reverse(d["错误"].as_u64().unwrap_or(0)));
    for d in &mut decoders {
        let obj=d.as_object_mut()?;
        obj.remove("项");
        obj.remove("配置");
        obj.remove("本次返回");
    }
    let mut remaining=limit.saturating_sub(llm::estimate_tokens(&v.to_string()));
    for (field,rows) in [("解码器",decoders),("测量",measures)] {
        for row in rows {
            let cost=llm::estimate_tokens(&row.to_string())+1;
            if cost>remaining {break}
            remaining-=cost;
            v[field].as_array_mut()?.push(row);
        }
    }
    Some(v.to_string())
}

fn cap_tool_result(
    app: &AppHandle,
    sid: &str,
    tool: &str,
    text: &str,
    context_tokens: usize,
) -> String {
    tool_output::render(tool, text, context_tokens, |raw| {
        store::tool_output_write(app, sid, tool, raw).ok()
    })
}

/// 把会话事件翻译成 OpenAI 的 messages。
/// 两条硬规矩：
/// 1. tool_call 和它的 tool 结果必须成对、顺序不能乱；
/// 2. 推理模型（DeepSeek/GLM 的 thinking 档）在**带工具调用那一轮**，
///    必须把 reasoning_content 原样带回去，否则下一轮直接 HTTP 400。
fn events_to_messages(
    app: &AppHandle,
    session_id: &str,
    events: &[Event],
    workspace: &std::path::Path,
) -> Vec<Value> {
    fn flush(out: &mut Vec<Value>, text: &mut String) {
        let t = text.trim();
        if !t.is_empty() {
            out.push(json!({ "role": "assistant", "content": t }));
        }
        text.clear();
    }

    // 压缩是"追加一条 summary + 跳过它覆盖的那段"，原文还在文件里（可以用 history_search 回查）。
    let skip = store::summary_upto(events).min(events.len());
    // 是不是"思考型"模型：只看当前活跃窗口（skip 之后）是否出现过 reasoning，
    // 避免压缩/换到非思考模型后一直注入 reasoning_content。
    let thinking = events[skip..]
        .iter()
        .any(|e| matches!(e, Event::Assistant { reasoning, .. } if !reasoning.trim().is_empty()));

    let mut out = vec![
        json!({ "role": "system", "content": system_prompt_frozen(app, session_id, workspace) }),
    ];

    if let Some(sum) = store::summary_text(events) {
        out.push(json!({ "role": "user", "content": format!(
            "<对话摘要>\n下面是我们之前聊过的内容摘要（原始记录还在，要细节可以用 history_search 工具按关键词回查）：\n{sum}\n</对话摘要>"
        ) }));
    }

    let mut pend_text = String::new();
    let mut pend_reason = String::new();
    let mut i = skip;
    while i < events.len() {
        match &events[i] {
            Event::Summary { .. } => {
                i += 1;
            }
            Event::User { text, .. } => {
                flush(&mut out, &mut pend_text);
                pend_reason.clear();
                out.push(json!({ "role": "user", "content": text }));
                i += 1;
            }
            Event::Assistant {
                text, reasoning, ..
            } => {
                pend_text.push_str(text);
                pend_reason.push_str(reasoning);
                i += 1;
            }
            Event::ToolCall { .. } => {
                let mut calls: Vec<Value> = Vec::new();
                let mut ids: Vec<String> = Vec::new();
                while i < events.len() {
                    if let Event::ToolCall { id, name, args, .. } = &events[i] {
                        ids.push(id.clone());
                        calls.push(json!({
                            "id": id, "type": "function",
                            "function": { "name": name, "arguments": args.to_string() }
                        }));
                        i += 1;
                    } else {
                        break;
                    }
                }
                let mut msg = json!({
                    "role": "assistant",
                    "content": if pend_text.trim().is_empty() { Value::Null } else { json!(pend_text) },
                    "tool_calls": calls
                });
                if thinking {
                    msg["reasoning_content"] = json!(pend_reason.trim());
                }
                out.push(msg);
                pend_text.clear();
                pend_reason.clear();
                let mut answered: Vec<String> = Vec::new();
                // 工具执行期间（例如用户切权限/改目标/自动命名）可能插进 Event::State 或 Event::Note，
                // 不能因此截断并丢弃真实 ToolResult；先把它们暂存到所有 ToolResult 之后再发出。
                let mut deferred_states: Vec<String> = Vec::new();
                while i < events.len() {
                    match &events[i] {
                        Event::ToolResult { id, text, ok, .. } => {
                            let body = if *ok {
                                text.clone()
                            } else {
                                format!("[工具失败] {text}")
                            };
                            out.push(tool_msg(id, &body));
                            answered.push(id.clone());
                            i += 1;
                        }
                        Event::State { text, .. } if answered.len() < ids.len() => {
                            deferred_states.push(text.clone());
                            i += 1;
                        }
                        Event::Note { .. } if answered.len() < ids.len() => {
                            i += 1;
                        }
                        _ => break,
                    }
                }
                for id in ids {
                    if !answered.contains(&id) {
                        out.push(tool_msg(&id, "[这次调用没有结果：上一轮被中断]"));
                    }
                }
                for st_text in deferred_states {
                    out.push(json!({ "role": "user", "content": st_text }));
                }
            }
            // 状态注记：夹在对话里的小标签（权限/目标/称呼的变更），消息流里必须看得见
            Event::State { text, .. } => {
                flush(&mut out, &mut pend_text);
                pend_reason.clear();
                out.push(json!({ "role": "user", "content": text }));
                i += 1;
            }
            Event::ToolResult { .. } | Event::Note { .. } => {
                i += 1;
            }
        }
    }
    flush(&mut out, &mut pend_text);
    out
}

/// 历史太长就压缩：把靠前的部分交给模型总结成一段，然后重写会话文件
/// 估算/摘要用的事件文本：**不含 reasoning**（思考内容不回传，也就不占输入预算）
fn event_brief(e: &Event) -> String {
    match e {
        Event::Assistant { text, .. } => format!("assistant: {text}"),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

fn compact_if_needed(
    app: &AppHandle,
    provider: &Provider,
    key: &str,
    session_id: &str,
    origin: &str,
    stop: &AtomicBool,
) -> Option<String> {
    if stop.load(Ordering::Relaxed) { return None; }
    let events = store::session_read(app, session_id);
    let ws = workspace_of(app, session_id);
    let messages = events_to_messages(app, session_id, &events, &ws);
    let budget = provider.input_budget() as usize;
    if budget == 0 {
        return None;
    }
    // 优先信 provider 上一次报的 prompt_tokens（比本地估算准得多），估算只当兜底
    let estimate = llm::estimate_messages_tokens(&messages) as u64;
    let reported = store::session_meta_of(app, session_id)
        .map(|m| m.last_tokens)
        .unwrap_or(0);
    let used = estimate.max(reported) as usize;
    let trigger = budget * 8 / 10;
    let keep_target = budget * 8 / 10;
    // 留 20% 余量给这轮新增的东西
    if used < trigger {
        diagnostics::context_event(
            app,
            session_id,
            provider,
            "compact_skip",
            json!({
                "reason": "below_trigger",
                "origin": origin,
                "estimated": estimate,
                "reported": reported,
                "used": used,
                "trigger": trigger,
                "target": keep_target,
            }),
        );
        return None;
    }
    // 要压多少？算出来的不是"压一半"，而是"这轮超出预算的部分 + 一点余量"：
    // 目标是把请求拉回预算的 80%。只有能腾出这么多，压缩才有意义。
    // 只算"还没被摘要覆盖"的那部分历史。
    // 注意口径：`used` 是 provider 报的（含系统提示 + 工具 schema），本地估算不含工具 schema，
    // 所以先把本地估算按观测到的比例换算到 provider 口径，否则阈值永远追不上。
    let covered = store::summary_upto(&events).min(events.len());
    let raw_history: usize = events[covered..]
        .iter()
        .filter(|e| !matches!(e, Event::Summary { .. }))
        .map(|e| llm::estimate_tokens(&event_brief(e)) + 4)
        .sum();
    let est_full = llm::estimate_messages_tokens(&messages).max(1) as f64;
    let ratio = ((used as f64) / est_full).clamp(0.5, 4.0);
    let history_tokens = ((raw_history as f64) * ratio) as usize;
    let need = used.saturating_sub(keep_target).max(200);
    if history_tokens < 400 {
        // 历史本来就没多少：大头是系统提示 + 工具定义（每个工具都带 schema），压历史救不了。
        // 这种话每个会话只说一次，别每轮刷屏。
        let note = format!(
            "这轮上下文 {used} tokens 超预算 {budget}，但可压的对话历史只有约 {history_tokens} tokens —— \
             大头是系统提示 + 工具定义，压历史救不了，换个上下文更大的模型最省事。"
        );
        // 诊断结论只弹一次 toast（不进对话、不落盘），别把对话刷满系统消息
        let mut notify = false;
        if store::session_edit(app, session_id, |m| {
            notify = !m.warned_overhead;
            m.warned_overhead = true;
            Ok(())
        })
        .is_ok()
            && notify
        {
            emit(
                app,
                "agent://toast",
                json!({ "text": note.replace('\n', " ") }),
            );
        }
        diagnostics::context_event(
            app,
            session_id,
            provider,
            "compact_skip",
            json!({
                "reason": "history_too_small",
                "origin": origin,
                "estimated": estimate,
                "reported": reported,
                "used": used,
                "trigger": trigger,
                "target": keep_target,
                "historyTokens": history_tokens,
            }),
        );
        return None;
    }
    // **渐进式**：从最老的未覆盖事件（covered）往前攒够 need_local 就切；
    // 两个硬约束：至少留最后两条（最新一问一答），切点不能落在 tool 结果中间。
    let drop_want = need.min(history_tokens * 6 / 10).max(300);
    let need_local = ((drop_want as f64) / ratio).max(60.0) as usize;
    let max_cut = events.len().saturating_sub(2);
    let mut keep_from = covered;
    let mut acc = 0usize;
    while keep_from < max_cut && acc < need_local {
        if !matches!(events[keep_from], Event::Summary { .. }) {
            acc += llm::estimate_tokens(&event_brief(&events[keep_from])) + 4;
        }
        keep_from += 1;
    }
    while keep_from < events.len() && matches!(events[keep_from], Event::ToolResult { .. }) {
        keep_from += 1;
    }
    if keep_from <= covered || keep_from >= events.len() {
        diagnostics::context_event(
            app,
            session_id,
            provider,
            "compact_skip",
            json!({
                "reason": "no_safe_cut",
                "origin": origin,
                "used": used,
                "trigger": trigger,
                "target": keep_target,
                "historyTokens": history_tokens,
            }),
        );
        return Some(format!(
            "上下文估算 {used} tokens 超预算 {budget}，历史也凑不够一段可压的（这一轮先照常跑）"
        ));
    }
    emit(
        app,
        "agent://note",
        json!({ "session": session_id, "text": "上下文接近上限，正在压缩早期对话…" }),
    );
    let dropped: Vec<&Event> = events[covered..keep_from]
        .iter()
        .filter(|e| !matches!(e, Event::Summary { .. }))
        .collect();
    // 摘要请求也得塞得下：只取要丢掉那段的**后半截**（越近越重要），并留出预算
    let mut transcript = String::new();
    let mut rev: Vec<&Event> = dropped.clone();
    rev.reverse();
    let cap = (budget / 2).max(600);
    for e in rev {
        let line = event_brief(e);
        if llm::estimate_tokens(&transcript) + llm::estimate_tokens(&line) > cap {
            break;
        }
        transcript = format!("{line}\n{transcript}");
    }
    let prev = store::summary_text(&events).unwrap_or_default();
    let prompt = format!(
        "把下面这段设备调试对话压缩成一份**交接摘要**，用中文，按小节写，不要寒暄、不要复述原文：\n\
         ## 任务与背景\n## 已经确认的事实（设备/口径/版本号/路径/串口或 IP/命令）\n\
         ## 已完成与结论\n## 没做完 / 下一步\n## 失败过的做法和原因\n## 用户定下的约束和禁止项\n\n\
         只写确实出现过的信息，不确定就别写；不要贴大段原始日志。\n\
         {}\n\n---- 新增的对话（把它并进上面的摘要）----\n{}",
        if prev.trim().is_empty() { String::new() } else { format!("---- 之前的摘要（在此基础上补充，别丢信息）----\n{prev}") },
        transcript.chars().take(60_000).collect::<String>());
    let msgs = vec![
        json!({ "role": "system", "content": "你是负责压缩上下文的助手。直接输出摘要正文，不要输出思考过程、不要复述提示词。\
摘要里**不要**复述下面的东西（它们每一轮都在系统提示里，原样还给下一轮，写了就是重复占钱）：\
系统提示里的规矩与角色设定、指导文件（AGENTS.md）的内容、技能索引、环境信息（工作区路径、会话 id、模型名）。\
只总结**用户和助手说过、做过**的事：目标与结论、已经验证过的关键数据（命令、输出要点、参数）、\
改过哪些文件/服务、还没做完的事与下一步。用简短的单行要点，别写成大段散文。" }),
        json!({ "role": "user", "content": prompt }),
    ];
    // 摘要这条也要留足输出额度：推理模型会把小额度全花在思考上、正文为空
    let mut summary_text = String::new();
    let mut last_err = String::new();
    let first_budget = provider.max_output_tokens.max(4000);
    let second_budget = first_budget.max(8000);
    let retry_budgets: Vec<u32> = if second_budget > first_budget {
        vec![first_budget, second_budget]
    } else {
        vec![first_budget]
    };
    for budget_try in retry_budgets {
        if stop.load(Ordering::Relaxed) {
            return None;
        }
        let mut big = provider.clone();
        big.max_output_tokens = budget_try;
        let started = now_ms();
        let result = llm::chat(&big, key, &msgs, &[], stop, &mut llm::NullSink);
        if let Ok(out) = &result {
            record_aux_usage(app, session_id, &big, out, started, "compact");
            if out.stopped || stop.load(Ordering::Relaxed) { return None; }
        }
        match result {
            Ok(o) if !o.content.trim().is_empty() => {
                summary_text = o.content.trim().to_string();
                break;
            }
            Ok(o) => {
                last_err = format!(
                    "模型没给正文（finish={}，正文 {} 字，思考 {} 字，额度 {}）",
                    if o.finish.is_empty() { "?" } else { &o.finish },
                    o.content.chars().count(),
                    o.reasoning.chars().count(),
                    budget_try
                );
            }
            Err(e) => last_err = e,
        }
    }
    if stop.load(Ordering::Relaxed) { return None; }
    match if summary_text.is_empty() {
        Err(last_err)
    } else {
        Ok(summary_text)
    } {
        Ok(summary) => match store::session_mark_summary(app, session_id, keep_from, &summary) {
            Ok(()) => {
                // 清零旧的 last_tokens，避免下一轮拿压缩前的 reported 值立即再次触发压缩。
                let _ = store::session_edit(app, session_id, |meta| {
                    meta.last_tokens = 0;
                    meta.updated = now_ms();
                    Ok(())
                });
                let dropped_count = keep_from.saturating_sub(covered);
                diagnostics::context_event(
                    app,
                    session_id,
                    provider,
                    "compact_summary",
                    json!({
                        "origin": origin,
                        "estimated": estimate,
                        "reported": reported,
                        "used": used,
                        "trigger": trigger,
                        "target": keep_target,
                        "historyTokens": history_tokens,
                        "keepFrom": keep_from,
                        "droppedEvents": dropped_count,
                        "summaryChars": summary.chars().count(),
                    }),
                );
                emit(
                    app,
                    "agent://note",
                    json!({ "session": session_id,
                        "text": format!("已压缩上下文：收拢 {} 条早期记录为摘要（{} -> 预算 {} tokens）", dropped_count, used, budget) }),
                );
                Some(format!("已压缩：{} 条 -> 摘要", dropped_count))
            }
            Err(e) => Some(format!("压缩后重写会话失败：{e}")),
        },
        Err(e) => {
            diagnostics::context_event(
                app,
                session_id,
                provider,
                "compact_failed",
                json!({
                    "origin": origin,
                    "used": used,
                    "trigger": trigger,
                    "target": keep_target,
                    "historyTokens": history_tokens,
                    "keepFrom": keep_from,
                    "error": e,
                }),
            );
            // 摘要失败也要保留之前的有效摘要，不能覆盖丢失。
            let note_tail = format!("（新增段落自动摘要失败：{e}。原文仍在会话文件里，可用 history_search 回查）");
            let combined = if prev.trim().is_empty() {
                note_tail
            } else {
                format!("{}\n\n{}", prev.trim(), note_tail)
            };
            let _ = store::session_mark_summary(app, session_id, keep_from, &combined);
            let _ = store::session_edit(app, session_id, |meta| {
                meta.last_tokens = 0;
                Ok(())
            });
            Some(format!("摘要没成功（{e}），已保留旧摘要并跳过本段"))
        }
    }
}

// ── 跑一轮 ──────────────────────────────────────────────────────────

// Queuing for an interactive canvas must be cancellable too. A different
// session may hold the gate for several minutes.
fn host_gate_until(
    st: &AgentState,
    deadline: Instant,
    stopped: impl Fn() -> bool,
) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    loop {
        if stopped() {
            return Err("用户停止了这一轮".into());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err("等待前端工具空闲超时".into());
        }
        match st.host_gate.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(left.min(Duration::from_millis(25)))
            }
            Err(std::sync::TryLockError::Poisoned(_)) => return Err("前端工具锁不可用".into()),
        }
    }
}

fn emit_host_cancel(app: &AppHandle, id: u64, session: &str) {
    emit(
        app,
        "agent://host_cancel",
        json!({"id":id,"session":session}),
    );
}

// Exactly one of stop, timeout or the frontend result owns each sender.
// Notify the actual canvas before waking its caller and releasing the gate.
fn cancel_host_waiters(
    st: &AgentState,
    wanted: Option<&std::collections::HashSet<String>>,
    mut cancel: impl FnMut(u64, &str),
) -> Result<(), String> {
    let pending: Vec<_> = {
        let mut waiters = st.host_waiters.lock().map_err(|_| "host mutex")?;
        let ids: Vec<_> = waiters
            .iter()
            .filter(|(_, (sid, _))| {
                wanted
                    .map(|sessions| sessions.contains(sid))
                    .unwrap_or(true)
            })
            .map(|(&id, _)| id)
            .collect();
        ids.into_iter()
            .filter_map(|id| waiters.remove(&id).map(|(sid, tx)| (id, sid, tx)))
            .collect()
    };
    for (id, sid, tx) in pending {
        cancel(id, &sid);
        let _ = tx.send(Err("用户停止了这一轮".into()));
    }
    Ok(())
}

fn resolve_host_result(
    st: &AgentState,
    id: u64,
    result: Result<String, String>,
) -> Result<bool, String> {
    let pending = st
        .host_waiters
        .lock()
        .map_err(|_| "host mutex")?
        .remove(&id);
    Ok(match pending {
        Some((_, tx)) => tx.send(result).is_ok(),
        None => false,
    })
}

fn host_reply(
    st: &AgentState,
    session: &str,
    deadline: Instant,
    stopped: impl Fn() -> bool,
    send: impl FnOnce(u64) -> Result<(), String>,
    cancel: impl FnOnce(u64, &str),
) -> Result<String, String> {
    let id = st.host_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = std::sync::mpsc::channel();
    st.host_waiters
        .lock()
        .map_err(|_| "前端等待队列不可用")?
        .insert(id, (session.to_string(), tx));
    let result = (|| {
        if stopped() {
            return Err("用户停止了这一轮".into());
        }
        if Instant::now() >= deadline {
            return Err("等待前端工具结果超时".into());
        }
        send(id)?;
        loop {
            if stopped() {
                return Err("用户停止了这一轮".into());
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err("等待前端工具结果超时".into());
            }
            match rx.recv_timeout(left.min(Duration::from_millis(50))) {
                Ok(_) if stopped() => return Err("用户停止了这一轮".into()),
                Ok(result) => return result,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("前端工具调用中断".into()),
            }
        }
    })();
    let pending = st
        .host_waiters
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    // agent_stop and agent_host_result take the sender first. If it remains
    // here, this call timed out or stopped before the frontend could reply.
    if let Some((sid, _)) = pending {
        if result.is_err() {
            cancel(id, &sid);
        }
    }
    result
}

fn host_call(
    app: &AppHandle,
    st: &AgentState,
    session: &str,
    tool: &str,
    args: &Value,
    timeout_ms: u64,
) -> Result<String, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let _gate = host_gate_until(st, deadline, stop_requested)?;
    let live = store::session_meta_of(app, session).ok_or("会话已不存在")?;
    if store::tools_off(app).iter().any(|name| name == tool)
        || !tools::can_dispatch(&live, tool, args, true)
    {
        return Err("排队期间权限或工具开关发生变化".into());
    }
    host_reply(
        st,
        session,
        deadline,
        stop_requested,
        |id| {
            // Serialize publication with removal. A stop that took the sender
            // before this point must not leave a subsequently opened canvas.
            let waiters = st.host_waiters.lock().map_err(|_| "host mutex")?;
            if !waiters.contains_key(&id) || stop_requested() {
                return Err("用户停止了这一轮".into());
            }
            app.emit(
                "agent://host_call",
                json!({"id":id,"session":session,"tool":tool,"args":args}),
            )
            .map_err(|e| format!("无法发送前端工具 {tool}：{e}"))
        },
        |id, sid| emit_host_cancel(app, id, sid),
    )
    .map_err(|e| format!("{tool}：{e}"))
}

/// perm=ask：把"要不要执行 xxx"推给前端，等用户点
fn ask_user(
    expected: &store::SessionMeta,
    unchanged: bool,
    app: &AppHandle,
    st: &AgentState,
    session: &str,
    tool: &str,
    args: &Value,
) -> Result<bool, String> {
    if stop_requested() {
        return Ok(false);
    }
    let id = st.approve_seq.fetch_add(1, Ordering::Relaxed) + 1;
    let (tx, rx) = std::sync::mpsc::channel();
    let immediate = st.update_approvals(app, |pending, events| {
        let meta = store::session_meta_of(app, session).ok_or("会话已不存在")?;
        if stop_requested() || meta.perm == "read" || meta.approval_epoch != expected.approval_epoch {
            return Ok(Some(false));
        }
        if meta.perm == "auto" || (unchanged && approval::allowed(&meta, tool, args)) {
            return Ok(Some(true));
        }
        let waiter = approval::Pending::new(session, tool, args, tx).bind(&meta, args, unchanged);
        if waiter.join_or_insert(pending, id) {
            events.requested(json!({"id": id, "session": session, "tool": tool, "args": args}));
        }
        Ok(None)
    })?;
    if let Some(allowed) = immediate {
        return Ok(allowed);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(300);
    let r = loop {
        if stop_requested() {
            break Ok(false);
        }
        let rem = deadline.saturating_duration_since(std::time::Instant::now());
        if rem.is_zero() {
            break Err(std::sync::mpsc::RecvTimeoutError::Timeout);
        }
        match rx.recv_timeout(rem.min(Duration::from_millis(200))) {
            Ok(ok) => break Ok(ok),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(e) => break Err(e),
        }
    };
    st.update_approvals(app, |pending, events| {
        if let Some(waiter) = pending.remove(&id) {
            let reason = if stop_requested() { "stopped" } else { "timeout" };
            waiter.finish(id, reason, false, |v| events.resolved(v));
        }
        Ok(())
    })?;
    match r {
        Ok(ok) => Ok(ok),
        Err(_) => Err("等你点允许/拒绝等太久了（5 分钟），这次先跳过".into()),
    }
}

/// 把"运行中补进来的话"落成正式的 user 事件（每一轮开始前调一次）。
/// 不打断正在进行的流式输出，只在"轮次边界"并入 —— 和 codex 的插入方式一致。
fn drain_pending(
    app: &AppHandle,
    pending: &Mutex<Vec<String>>,
    session_id: &str,
) -> Result<usize, String> {
    let items: Vec<String> = {
        let mut g = pending.lock().map_err(|_| "pending mutex".to_string())?;
        std::mem::take(&mut *g)
    };
    persist_users(app, session_id, &items)
}

fn persist_users(app: &AppHandle, session_id: &str, items: &[String]) -> Result<usize, String> {
    for text in items {
        store::session_append(
            app,
            session_id,
            &Event::User {
                text: text.clone(),
                ts: 0,
            },
        )?;
        emit(
            app,
            "agent://user",
            json!({ "session": session_id, "text": text }),
        );
    }
    if !items.is_empty() {
        if let Some(meta) = store::session_touch(app, session_id) {
            emit(app, "agent://session", json!(meta));
        }
    }
    Ok(items.len())
}

/// 第一轮聊完，把"新会话"改成一句像样的标题
fn maybe_auto_title(app: &AppHandle, session_id: &str, provider: &Provider, key: &str, stop: &AtomicBool) {
    let Some(meta) = store::session_meta_of(app, session_id) else {
        return;
    };
    if meta.title_manual || meta.title_version != 0 || !store::placeholder_title(&meta.title) {
        return;
    }
    let events = store::session_read(app, session_id);
    let first_user = events.iter().find_map(|e| match e {
        Event::User { text, .. } => Some(text.clone()),
        _ => None,
    });
    let Some(first) = first_user else { return };
    let fallback: String = {
        let one_line = first.split_whitespace().collect::<Vec<_>>().join(" ");
        one_line.chars().take(18).collect()
    };
    // A queued user message increments turns before the first response. Reserve
    // the auto-title once under the session lock instead of counting messages.
    // Publish a useful local fallback even if the title request times out.
    if fallback.is_empty() || stop.load(Ordering::Relaxed) {
        return;
    }
    let Ok(snapshot) = store::session_edit(app, session_id, |meta| {
        meta.try_auto_title(session_id, 0, &fallback, stop.load(Ordering::Relaxed))?;
        meta.updated = now_ms();
        Ok(())
    }) else { return };
    let version = snapshot.title_version;
    emit(app, "agent://session", json!(snapshot));
    // 一次调用顺便把"会话内怎么称呼用户 / 怎么自称"也定下来（多要两行，几乎不加钱）。
    // 依据只有用户自称与技能里的身份；明确要求**不要编造或使用真实姓名**。
    let skills = store::skills_index(app);
    let sys = identity_prompt(&skills);
    let msgs = vec![
        json!({"role":"system","content": sys}),
        json!({"role":"user","content": first.chars().take(600).collect::<String>()}),
    ];
    // 起名字这步要小心：GLM 这类"先想再答"的模型，max_tokens 给小了会**只输出思考、正文为空**，
    // 所以先给 512，还是空就再加到 2048 重试一次。
    let mut title = String::new();
    let mut user_name = String::new();
    let mut agent_name = String::new();
    for budget in [512u32, 2048u32] {
        let mut tiny = provider.clone();
        tiny.max_output_tokens = budget;
        if stop.load(Ordering::Relaxed) { return; }
        let started = now_ms();
        match llm::chat(&tiny, key, &msgs, &[], stop, &mut llm::NullSink) {
            Ok(o) => {
                record_aux_usage(app, session_id, &tiny, &o, started, "title");
                if o.stopped || stop.load(Ordering::Relaxed) { return; }
                // 三行：标题 / 用户称呼 / agent 称呼。模型可能不按格式来（实测首轮
                // 就调工具时会回一段 <tool_call> XML），所以先做形状校验，坏的回退。
                if let Some((t, u, a)) = parse_title_reply(&o.content) {
                    title = t;
                    user_name = u;
                    agent_name = a;
                    break;
                }
            }
            Err(_) => continue,
        }
    }
    if title.is_empty() {
        return;
    }
    // 命名返回时，在同一把锁内判断标题是否已被手动修改。
    if let Ok(meta) = store::session_edit(app, session_id, |meta| {
        meta.try_auto_title(session_id, version, &title, stop.load(Ordering::Relaxed))?;
        if user_name_supported_by_message(&user_name, &first) {
            meta.user_name = user_name.trim().to_string();
        }
        if !agent_name.trim().is_empty() {
            meta.agent_name = agent_name.trim().to_string();
        }
        meta.updated = now_ms();
        Ok(())
    }) {
        // 只刷新标题，不往对话里塞系统消息（名字本来就显示在对话头上）
        emit(app, "agent://session", json!(meta));
        // 称呼是**会话状态**：用一条注记告诉模型（别写进系统提示，那样每轮前缀都不一样了）
        if !meta.user_name.trim().is_empty() || !meta.agent_name.trim().is_empty() {
            append_state_note(app, session_id);
        }
    }
}

fn identity_prompt(skills: &str) -> String {
    format!(
        "下面是一段对话的第一句。请输出**三行**，每行都不带引号、句号或序号：\n\
         第一行：给这段对话起的标题，不超过 12 个字。\n\
         第二行：在这个会话里怎么称呼「用户」，不超过 16 个字。**只能**使用用户在当前第一句里\
         明确写出的自称（例如「我是…」「叫我…」）；不得从技能名、技能说明、工作区名、文件名、\
         代码、设备名或对话内容推测。没有明确自称就写「用户」；**不要猜测、编造或使用真实姓名**。\n\
         第三行：在这个会话里「你自己」叫什么，不超过 16 个字 —— 只根据下面技能里的身份/人格设定\
         （例如某个身份或人格技能规定了名字就用它）；没有依据就写「Agent」；**不要编造真实姓名**。\n\
         只输出这三行，不要解释。\n\n已安装技能（仅用于判断 Agent 自己的身份，不得用于推断用户）：\n{skills}"
    )
}

fn user_name_supported_by_message(candidate: &str, first_user_message: &str) -> bool {
    let name = candidate.trim();
    if name.is_empty() || matches!(name, "用户" | "你") {
        return false;
    }
    first_user_message.to_lowercase().contains(&name.to_lowercase())
}

/// 标题/称呼行去引号、句号和首尾空白
fn clean_title_line(s: &str) -> String {
    s.trim()
        .trim_matches(|c: char| {
            c == '"' || c == '\'' || c == '「' || c == '」' || c == '。' || c == '\n' || c == ' '
        })
        .trim()
        .to_string()
}

/// 一行能不能当标题/称呼：拒绝工具调用 XML、JSON、Markdown 尖括号等
fn title_line_is_plain(s: &str) -> bool {
    if s.is_empty() {
        return false;
    }
    let low = s.to_ascii_lowercase();
    if low.contains("tool_call")
        || low.contains("arguments")
        || low.contains("\"name\"")
        || s.contains('<')
        || s.contains('>')
        || s.contains('{')
        || s.contains('}')
        || s.contains('\u{0}')
    {
        return false;
    }
    // 只有标点/空白的行不是标题
    s.chars().any(|c| c.is_alphanumeric() || !c.is_ascii())
}

/// 解析自动起标题的三行回复。任一关键行形状不对就整体返回 None，
/// 让调用方用首句兜底，绝不把工具调用片段写进 meta。
fn parse_title_reply(content: &str) -> Option<(String, String, String)> {
    let mut lines = content
        .lines()
        .map(clean_title_line)
        .filter(|s| !s.is_empty());
    let title = lines.next()?;
    if title.chars().count() > 24 || !title_line_is_plain(&title) {
        return None;
    }
    let raw_user = lines.next().unwrap_or_default();
    let raw_agent = lines.next().unwrap_or_default();
    let pick_name = |s: String| {
        if title_line_is_plain(&s) && s.chars().count() <= 16 {
            s
        } else {
            String::new()
        }
    };
    Some((title, pick_name(raw_user), pick_name(raw_agent)))
}

enum SinkMsg {
    Delta(String),
    /// 思考内容（推理模型才有）：前端拿它显示"思考过程"块
    Reasoning(String),
}

/// 把流式增量按 ~40ms 合批推给前端，避免一个字一个事件
struct BatchedSink<'a> {
    tx: Sender<SinkMsg>,
    secrets: &'a redact::Secrets,
    content: String,
    reasoning: String,
    last: std::time::Instant,
    in_reasoning: bool,
}

impl<'a> BatchedSink<'a> {
    fn new(tx: Sender<SinkMsg>, secrets: &'a redact::Secrets) -> Self {
        Self {
            tx,
            secrets,
            content: String::new(),
            reasoning: String::new(),
            last: std::time::Instant::now(),
            in_reasoning: false,
        }
    }

    fn flush(&mut self, finished: bool) {
        let buf = if self.in_reasoning {
            &mut self.reasoning
        } else {
            &mut self.content
        };
        if buf.is_empty() {
            return;
        }
        let text = self.secrets.drain_public(buf, finished);
        self.last = std::time::Instant::now();
        if text.is_empty() {
            return;
        }
        let msg = if self.in_reasoning {
            SinkMsg::Reasoning(text)
        } else {
            SinkMsg::Delta(text)
        };
        let _ = self.tx.send(msg);
    }

    fn finish(mut self) {
        self.in_reasoning = !self.in_reasoning;
        self.flush(true);
        self.in_reasoning = !self.in_reasoning;
        self.flush(true);
    }

    fn push(&mut self, text: &str, reasoning: bool) {
        // The UI joins each stream separately. A partial secret must survive
        // both a timed flush and an intervening fragment of the other stream.
        if self.in_reasoning != reasoning {
            self.flush(false);
            self.in_reasoning = reasoning;
        }
        let buf = if reasoning {
            &mut self.reasoning
        } else {
            &mut self.content
        };
        buf.push_str(text);
        if buf.len() >= 24 || self.last.elapsed() > Duration::from_millis(40) {
            self.flush(false);
        }
    }
}

impl llm::ChatSink for BatchedSink<'_> {
    fn delta(&mut self, text: &str) {
        self.push(text, false);
    }
    fn reasoning(&mut self, text: &str) {
        self.push(text, true);
    }
}

/// 命令白名单前缀匹配：防 shell 串联/重定向绕过（`git status && evil`）和前缀粘连（`ls` 命中 `lsof`）。
fn allow_cmd_matches(cmd: &str, prefix: &str) -> bool {
    let cmd = cmd.trim();
    let prefix = prefix.trim();
    if cmd.is_empty() || prefix.is_empty() {
        return false;
    }
    if cmd.contains('&')
        || cmd.contains("||")
        || cmd.contains(';')
        || cmd.contains('|')
        || cmd.contains('`')
        || cmd.contains("$(")
        || cmd.contains('\n')
        || cmd.contains('\r')
        || cmd.contains('>')
        || cmd.contains('<')
    {
        return false;
    }
    match cmd.strip_prefix(prefix) {
        Some("") => true,
        Some(rest) => rest.starts_with(|c: char| c.is_whitespace()),
        None => false,
    }
}

fn record_aux_usage(
    app: &AppHandle, session_id: &str, provider: &Provider, out: &llm::ChatOut,
    started: i64, purpose: &'static str,
) {
    if out.usage.prompt_tokens == 0 && out.usage.completion_tokens == 0 { return; }
    if let Err(e) = record_usage(app, session_id, provider, out, started, purpose) {
        emit(app, "agent://error", json!({ "session": session_id, "text": format!("用量记录失败: {e}") }));
    }
}

struct UsageRecord<'a> {
    provider: &'a Provider,
    out: &'a llm::ChatOut,
    request_started_ms: i64,
    purpose: &'static str,
    peak: bool,
}

fn apply_usage(
    meta: &mut store::SessionMeta,
    record: UsageRecord<'_>,
    resolved: &model_manifest::Resolved<'_>,
    manifest_version: u64,
) -> Option<(f64, String)> {
    let UsageRecord { provider, out, request_started_ms, purpose, peak } = record;
    let fp = &resolved.fp;
    let has_usage = out.usage.prompt_tokens > 0 || out.usage.completion_tokens > 0;
    let usage_ts = now_ms();
    if purpose == "chat" {
        meta.model_fingerprint = fp.name.clone();
        meta.fingerprint_model = fp.model.clone();
        meta.fingerprint_system = fp.system.clone();
        meta.fingerprint_family = fp.family.clone();
        meta.fingerprint_family_source = fp.family_source.clone();
        meta.fingerprint_provider = provider.id.clone();
        meta.fingerprint_at = usage_ts;
        if has_usage { meta.last_tokens = out.usage.prompt_tokens; }
    }
    // Some streams report a model and fingerprint but omit usage.
    if !has_usage { return None; }
    let charge = meta.record_charge(resolved.pricing, peak, &out.usage);
    // 会话级账本：Agent 信息面板用它算 token 消费 / 缓存命中率 / 花费
    meta.total_prompt = meta.total_prompt.saturating_add(out.usage.prompt_tokens);
    meta.total_completion = meta.total_completion.saturating_add(out.usage.completion_tokens);
    meta.total_cache_hit = meta.total_cache_hit.saturating_add(out.usage.cache_hit_tokens);
    meta.total_cache_miss = meta.total_cache_miss.saturating_add(out.usage.cache_miss_tokens);
    // 逐轮留档：界面能画出"命中率/Δ 的走势"，排障时能一眼看出是哪一轮掉的
    meta.usage_recent.push(json!({
        "purpose": purpose,
        "ts": usage_ts,
        "request_ts": request_started_ms,
        "prompt": out.usage.prompt_tokens,
        "hit": out.usage.cache_hit_tokens,
        "miss": out.usage.cache_miss_tokens,
        "out": out.usage.completion_tokens,
        "provider": provider.id.clone(),
        "model": provider.model.clone(),
        "peak": peak,
        "cost": charge.as_ref().map(|c| c.0),
        "currency": charge.as_ref().map(|c| &c.1),
        "fingerprint": fp.name.clone(),
        "matchStatus": resolved.status,
        "manifestVersion": manifest_version,
        "response_model": out.response_model.clone(),
        "system_fingerprint": out.system_fingerprint.clone(),
    }));
    if meta.usage_recent.len() > 40 {
        let drop = meta.usage_recent.len() - 40;
        meta.usage_recent.drain(..drop);
    }
    charge
}

fn record_usage(
    app: &AppHandle, session_id: &str, provider: &Provider, out: &llm::ChatOut,
    request_started_ms: i64, purpose: &'static str,
) -> Result<(), String> {
    let manifest = model_manifest::load(app);
    let resolved = manifest.resolve(provider, &out.response_model, &out.system_fingerprint);
    let peak = resolved.pricing
        .map(|p| p.peak_enabled && pricing::is_peak_at(app, request_started_ms))
        .unwrap_or(false);
    let mut charge = None;
    let saved = store::session_edit(app, session_id, |meta| {
        let record = UsageRecord { provider, out, request_started_ms, purpose, peak };
        charge = apply_usage(meta, record, &resolved, manifest.version);
        Ok(())
    })?;
    // Never broadcast a provisional charge if persisting the ledger failed.
    let mut event = manifest.usage_event(&saved, &resolved, &out.usage, charge.as_ref())?;
    event["purpose"] = json!(purpose);
    emit(app, "agent://usage", event);
    Ok(())
}

// An unwinding turn has no caller left to launch a successor.
fn release_run_slot(st: &AgentState, session: &str, handle: &Arc<RunHandle>) -> bool {
    let mut runs = st.runs.lock().unwrap_or_else(|e| e.into_inner());
    if !runs.get(session).is_some_and(|current| Arc::ptr_eq(current, handle)) {
        return false;
    }
    runs.remove(session);
    true
}

/// 保证即使 run_turn 内部意外 panic，也会释放运行槽并通知前端恢复空闲。
struct RunSlotGuard {
    app: AppHandle,
    st: Arc<AgentState>,
    session_id: String,
    handle: Arc<RunHandle>,
    disarmed: bool,
}

impl Drop for RunSlotGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        CURRENT_STOP.with(|slot| *slot.borrow_mut() = None);
        if !release_run_slot(&self.st, &self.session_id, &self.handle) {
            return;
        }
        let _ = drain_pending(&self.app, &self.handle.pending, &self.session_id);
        emit(
            &self.app,
            "agent://error",
            json!({ "session": self.session_id, "text": "Agent 内部执行异常中断，已自动恢复空闲状态" }),
        );
        emit(
            &self.app,
            "agent://state",
            json!({ "running": false, "session": self.session_id }),
        );
        emit(&self.app, "agent://done", json!({ "session": self.session_id }));
    }
}

// Builder::spawn drops the closure on failure. Retain the initial batch until
// launch succeeds, including a possible handoff from the preceding turn.
fn launch_registered(
    st: &AgentState, session: &str, handle: &Arc<RunHandle>, messages: Vec<String>,
    start: impl FnOnce(Arc<Vec<String>>) -> std::io::Result<()>,
) -> Result<(), (std::io::Error, Vec<String>)> {
    let batch = Arc::new(messages);
    start(batch.clone()).map_err(|error| {
        release_run_slot(st, session, handle);
        let mut unsent = Arc::unwrap_or_clone(batch);
        let mut queued = handle.pending.lock().unwrap_or_else(|e| e.into_inner());
        unsent.append(&mut queued);
        (error, unsent)
    })
}

fn spawn_turn(
    app: &AppHandle, session: &str, provider: Provider, key: String, messages: Vec<String>,
    announce: bool, handle: Arc<RunHandle>,
) -> Result<(), String> {
    let st = app.state::<Arc<AgentState>>();
    let app2 = app.clone();
    let sid = session.to_string();
    let worker_handle = handle.clone();
    launch_registered(&st, session, &handle, messages, move |batch| {
        std::thread::Builder::new().name("agent-turn".into()).spawn(move || {
            run_turn(app2, sid, provider, key, batch, announce, worker_handle)
        }).map(|_| ())
    }).map_err(|(error, unsent)| {
        let detail = match persist_users(app, session, &unsent) {
            Ok(n) => format!("已保存 {n} 条消息"),
            Err(e) => format!("保存消息失败：{e}"),
        };
        if !st.running(Some(session)) {
            emit(app, "agent://state", json!({ "session": session, "running": false }));
            emit(app, "agent://done", json!({ "session": session }));
        }
        format!("启动 Agent 线程失败：{error}，{detail}")
    })
}

fn run_turn(
    app: AppHandle,
    session_id: String,
    provider: Provider,
    key: String,
    messages: Arc<Vec<String>>,
    announce_users: bool,
    handle: Arc<RunHandle>,
) {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    let mut slot_guard = RunSlotGuard {
        app: app.clone(),
        st: st.clone(),
        session_id: session_id.clone(),
        handle: handle.clone(),
        disarmed: false,
    };
    let stop = handle.stop.clone();
    let ws = workspace_of(&app, &session_id);
    let _ = std::fs::create_dir_all(&ws);
    emit(
        &app,
        "agent://state",
        json!({ "running": true, "session": session_id }),
    );

    // goal / 称呼这类"会话状态"走注记（见 Event::State），不再进系统提示
    let _ = append_state_note(&app, &session_id);
    let vision_turn = messages.first().cloned().unwrap_or_default();
    let mut completed_response = false;
    let result: Result<(), String> = (|| {
        for text in messages.iter() {
            store::session_append(
                &app,
                &session_id,
                &Event::User {
                    text: text.clone(),
                    ts: 0,
                },
            )?;
            if announce_users {
                emit(
                    &app,
                    "agent://user",
                    json!({ "session": session_id, "text": text }),
                );
            }
        }
        if let Some(meta) = store::session_touch(&app, &session_id) {
            emit(&app, "agent://session", json!(meta));
        }
        if let Some(note) = compact_if_needed(&app, &provider, &key, &session_id, "turn", &stop) {
            // 也写进会话文件：不然 done 时按文件重画，这条提示就没了
            let _ = store::session_append(
                &app,
                &session_id,
                &Event::Note {
                    text: note.clone(),
                    ts: 0,
                },
            );
            emit(
                &app,
                "agent://note",
                json!({ "session": session_id, "text": note }),
            );
        }
        // MCP 的工具是动态的，但**不能每轮都去 spawn 一遍问 tools/list**：
        // 一是慢（npx 握手好几秒），二是 tools 在 prompt 前缀里，清单一变前缀缓存就整段失效。
        // all_tool_schemas_cached 按"配置指纹 + 10 分钟"复用，并把顺序排死。
        // 顺手把本会话工作区告诉 MCP 层：filesystem 这类 server 会把它当成可访问目录加进去
        mcp::set_extra_roots(vec![ws.to_string_lossy().to_string()]);
        // 截断续写的次数（跨轮累计，别每轮清零 —— 不然就变成"无限续写"了）
        let mut trunc_continues = 0usize;
        let mut last_round_sig = String::new();
        let mut secrets = redact::Secrets::default();
        let mut repeated_rounds = 0usize;
        let mut repeat_warned = false;
        let mut soft_checkpoint_sent = false;
        for round in 0..MAX_ROUNDS {
            if stop.load(Ordering::Relaxed) {
                store::session_append(
                    &app,
                    &session_id,
                    &Event::Note {
                        text: "用户停止".into(),
                        ts: 0,
                    },
                )?;
                return Ok(());
            }
            // 运行中用户补进来的话：在这个轮次边界并进去，下一轮模型就能看到
            drain_pending(&app, &handle.pending, &session_id)?;
            let events = store::session_read(&app, &session_id);
            // tool_load / tool_refresh 会清掉 schema 快照；每轮重新取一次。
            // 没变化时仍然复用冻结文件，不会每轮重新探测 MCP。
            let tools_schema = tools_schema_frozen(&app, &session_id);
            let budget_now = provider.input_budget() as usize;
            // 摘要之外的再裁一道（只影响这次请求）。口径要和 provider 对齐：
            // 工具定义也在 prompt 里，估算时得一起算，否则阈值永远踩不准（estimate_tokens 已按 token 估算，不能再 / 4）
            let tools_est =
                llm::estimate_tokens(&serde_json::to_string(&tools_schema).unwrap_or_default());
            let (mut messages, trim) = trim_for_request_detailed(
                events_to_messages(&app, &session_id, &events, &ws),
                budget_now.max(1),
                tools_est + handle.vision.len() * 2048,
            );
            materials::add_vision(&mut messages, &vision_turn, &handle.vision);
            if trim.before > trim.trigger || trim.did_trim {
                let reported = store::session_meta_of(&app, &session_id)
                    .map(|m| m.last_tokens)
                    .unwrap_or(0);
                diagnostics::context_event(
                    &app,
                    &session_id,
                    &provider,
                    if trim.did_trim {
                        "request_trim"
                    } else {
                        "request_trim_limited"
                    },
                    json!({
                        "origin": "turn",
                        "round": round + 1,
                        "reported": reported,
                        "tools": tools_est,
                        "before": trim.before,
                        "after": trim.after,
                        "trigger": trim.trigger,
                        "target": trim.target,
                        "removedTokens": trim.before.saturating_sub(trim.after),
                        "messagesBefore": trim.messages_before,
                        "messagesAfter": trim.messages_after,
                    }),
                );
            }
            emit(
                &app,
                "agent://round",
                json!({ "session": session_id, "round": round + 1,
                "messages": messages.len(),
                "tokens": llm::estimate_messages_tokens(&messages) }),
            );

            let (tx, rx) = std::sync::mpsc::channel::<SinkMsg>();
            let app2 = app.clone();
            let sid = session_id.clone();
            let pump = std::thread::spawn(move || {
                while let Ok(msg) = rx.recv() {
                    match msg {
                        SinkMsg::Delta(t) => {
                            emit(&app2, "agent://delta", json!({ "session": sid, "text": t }))
                        }
                        SinkMsg::Reasoning(t) => emit(
                            &app2,
                            "agent://reason",
                            json!({ "session": sid, "text": t }),
                        ),
                    }
                }
            });
            // Newly supplied credentials are known only once complete tool
            // arguments have been parsed. Earlier rounds are already covered.
            let mut sink = BatchedSink::new(tx, &secrets);
            // 计费按请求发起时刻归属峰/谷时段；同一任务跨过边界时，各轮各算各的。
            let request_started_ms = now_ms();
            let out = llm::chat(&provider, &key, &messages, &tools_schema, &stop, &mut sink);
            sink.finish();
            let _ = pump.join();
            let mut out = out.map_err(|e| secrets.text(&e.to_string()))?;
            let truncation = check_truncation(
                &mut out, trunc_continues,
                handle.pending.lock().map(|p| !p.is_empty()).unwrap_or(false),
            );
            let parsed_calls: Vec<(&llm::ToolCall, Result<Value, String>)> = out
                .tool_calls
                .iter()
                .map(|call| (call, call.parse_args()))
                .collect();
            for (call, parsed) in &parsed_calls {
                if let Ok(args) = parsed {
                    secrets.learn(&call.name, args);
                }
            }

            // 有思考也要落盘：带工具调用的那一轮，下一轮必须把 reasoning_content 带回去
            if !out.content.trim().is_empty() || !out.reasoning.trim().is_empty() {
                store::session_append(
                    &app,
                    &session_id,
                    &Event::Assistant {
                        text: secrets.text(&out.content),
                        reasoning: secrets.text(&out.reasoning),
                        ts: 0,
                        model: provider.model.clone(),
                    },
                )?;
            }
            record_usage(&app, &session_id, &provider, &out, request_started_ms, "chat")?;
            // 出字速度只统计实际流出来的正文、思考和工具参数。厂商 usage 可能包含
            // 未暴露的思考 token，和可见流的计时段不是同一个口径，不能直接相除。
            if out.gen_ms > 0 {
                let toks = streamed_speed_tokens(&out);
                record_speed(&app, &provider.id, toks, out.gen_ms);
            }

            if out.stopped {
                store::session_append(
                    &app,
                    &session_id,
                    &Event::Note {
                        text: "用户停止（模型流已断）".into(),
                        ts: 0,
                    },
                )?;
                return Ok(());
            }
            // 被 max_tokens 截断：正文可能一个字都没吐（思考就把额度吃光了）——
            // 直接结束的话，用户看到的是"它停在那儿、什么都没说"，还以为是 bug。
            // 和 codex / opencode 一样：自动接着把它说完（续写最多 MAX_TRUNC_CONTINUE 次）。
            if truncation == Truncation::FollowUp {
                continue;
            }
            if truncation == Truncation::Exhausted {
                return Err(format!(
                    "模型输出仍被截断，已自动续写 {MAX_TRUNC_CONTINUE} 次。本轮未完成，未执行截断的工具调用。"
                ));
            }
            if truncation == Truncation::Continue {
                // Input can arrive while the previous response is being persisted.
                if handle.pending.lock().is_ok_and(|p| !p.is_empty()) {
                    continue;
                }
                trunc_continues += 1;
                store::session_append(
                    &app,
                    &session_id,
                    &Event::Note {
                        text: format!(
                            "模型输出撞到 max_tokens 上限被截断（finish={}），自动续写第 {} / {} 次",
                            out.finish, trunc_continues, MAX_TRUNC_CONTINUE
                        ),
                        ts: 0,
                    },
                )?;
                let cue = if out.content.trim().is_empty() {
                    "上一轮思考耗尽了输出额度导致正文为空，请直接给出简洁的结论或下一步行动。"
                } else {
                    "上一条输出因达到最大输出长度被截断，请紧接着继续输出剩余内容（不要重复前面已写过的部分）。"
                };
                store::session_append(
                    &app,
                    &session_id,
                    &Event::State {
                        text: format!("<会话状态>\n{cue}\n</会话状态>"),
                        ts: 0,
                    },
                )?;
                emit(
                    &app,
                    "agent://note",
                    json!({ "session": session_id, "text": "输出被截断，自动续写…" }),
                );
                continue;
            }
            if out.tool_calls.is_empty() {
                // 跑着的时候用户又补了话：别收尾，带着新要求继续
                if !handle.pending.lock().map(|p| p.is_empty()).unwrap_or(true) {
                    continue;
                }
                // 什么产出都没有（正文空、思考空、也没工具调用）：说清楚，别静默结束
                if out.content.trim().is_empty() && !out.reasoning.trim().is_empty() {
                    return Err("模型仅返回了思考内容，没有正文或工具调用，本轮未完成。".into());
                }
                if out.content.trim().is_empty() {
                    store::session_append(&app, &session_id, &Event::Note {
                        text: format!(
                            "模型这一轮没有任何产出（finish={}，prompt {} / completion {} tokens）。\
                             可以再说一次让它继续，或者换一个模型 / 调大输出上限。",
                            if out.finish.is_empty() { "?" } else { &out.finish },
                            out.usage.prompt_tokens, out.usage.completion_tokens
                        ),
                        ts: 0,
                    })?;
                } else {
                    completed_response = true;
                }
                return Ok(());
            }
            let round_sig = tool_round_signature(&out.tool_calls);
            if !round_sig.is_empty() && round_sig == last_round_sig {
                repeated_rounds += 1;
            } else {
                repeated_rounds = 0;
                repeat_warned = false;
            }
            last_round_sig = round_sig;
            if repeated_rounds + 1 == REPEAT_WARN && !repeat_warned {
                repeat_warned = true;
                let text = format!(
                    "检测到同一组工具调用连续重复 {} 次，可能没有推进。下一步请换方法、合并操作，或先说明阻塞点。",
                    REPEAT_WARN
                );
                store::session_append(
                    &app,
                    &session_id,
                    &Event::State {
                        text: format!("<会话状态>\n{text}\n</会话状态>"),
                        ts: 0,
                    },
                )?;
                emit(&app, "agent://note", json!({ "session": session_id, "text": text }));
            } else if repeated_rounds + 1 >= REPEAT_STOP {
                let text = format!(
                    "同一组工具调用已连续重复 {} 次，为避免无效循环先停下。请换一条路径，或发送“继续”并说明新的做法。",
                    REPEAT_STOP
                );
                store::session_append(
                    &app,
                    &session_id,
                    &Event::Note {
                        text: text.clone(),
                        ts: 0,
                    },
                )?;
                emit(&app, "agent://note", json!({ "session": session_id, "text": text }));
                return Ok(());
            }
            if round + 1 == SOFT_ROUND_CHECKPOINT && !soft_checkpoint_sent {
                soft_checkpoint_sent = true;
                let text = format!(
                    "已经跑了 {} 轮工具，任务仍在继续；还有 {} 轮安全余量。若一直重复同一步，请换方法或先汇报阻塞点。",
                    SOFT_ROUND_CHECKPOINT,
                    MAX_ROUNDS - SOFT_ROUND_CHECKPOINT
                );
                store::session_append(
                    &app,
                    &session_id,
                    &Event::State {
                        text: format!("<会话状态>\n{text}\n</会话状态>"),
                        ts: 0,
                    },
                )?;
                emit(&app, "agent://note", json!({ "session": session_id, "text": text }));
            }
            // 先把本轮所有 ToolCall 连续落盘，再逐个执行并写 ToolResult，保持多工具调用消息结构完整。
            for (call, parsed) in &parsed_calls {
                let args = parsed
                    .as_ref()
                    .map(|raw| secrets.args(&call.name, raw))
                    .unwrap_or_else(|_| json!({}));
                store::session_append(
                    &app,
                    &session_id,
                    &Event::ToolCall {
                        id: call.id.clone(),
                        name: call.name.clone(),
                        args: args.clone(),
                        ts: 0,
                    },
                )?;
                emit(
                    &app,
                    "agent://tool_call",
                    json!({ "session": session_id, "round": round + 1,
                    "id": call.id, "name": call.name, "args": args }),
                );
            }
            // 执行工具（逐个，串行 —— 设备类操作没必要并行，还容易打架）
            let single_call = parsed_calls.len() == 1;
            for (call, parsed) in parsed_calls {
                if stop.load(Ordering::Relaxed) {
                    return Ok(());
                }
                let args = match parsed {
                    Ok(v) => v,
                    Err(parse_err) => {
                        let parse_err = cap_tool_result(
                            &app,
                            &session_id,
                            &call.name,
                            &parse_err,
                            provider.context_window as usize,
                        );
                        store::session_append(
                            &app,
                            &session_id,
                            &Event::ToolResult {
                                id: call.id.clone(),
                                name: call.name.clone(),
                                ok: false,
                                text: parse_err.clone(),
                                ts: 0,
                            },
                        )?;
                        emit(
                            &app,
                            "agent://tool_result",
                            json!({ "session": session_id, "id": call.id, "name": call.name,
                                "args": json!({}), "ok": false, "text": parse_err }),
                        );
                        continue;
                    }
                };
                // 权限可以在回合运行中切换。每个工具执行前重新读取，不能复用
                // turn 开始时的旧快照，否则切到“自动”后后续工具仍会逐条审批。
                let live_meta = store::session_meta_of(&app, &session_id).ok_or("会话已不存在")?;
                if !live_meta.workspace.trim().is_empty()
                    && std::path::Path::new(&live_meta.workspace) != ws
                {
                    return Err("工作区已切换，本轮工具调用已取消".into());
                }
                let ctx = ToolCtx {
                    app: &app,
                    state: &st,
                    workspace: ws.clone(),
                    session: &session_id,
                    perm: &live_meta.perm,
                    approval_epoch: live_meta.approval_epoch,
                    secrets: &secrets,
                    approve: &|tool: &str, a: &Value| {
                        let display = secrets.args(tool, a);
                        ask_user(&live_meta, display == *a, &app, &st, &session_id, tool, &display)
                    },
                    allowed: &|tool: &str, a: &Value| {
                        approval::allowed(&live_meta, tool, a)
                    },
                    host: &|tool: &str, a: &Value, t: u64| {
                        host_call(&app, &st, &session_id, tool, a, t)
                    },
                    log: &|s: &str| emit(&app, "agent://log", json!({ "text": secrets.text(s) })),
                };
                // 工具里的长循环通过 thread-local 看到"本会话"的停止标志，
                // 不会因为另一个会话点停止而提前退出。
                CURRENT_STOP.with(|slot| *slot.borrow_mut() = Some(stop.clone()));
                let result = if !single_call && call.name == "agent_wait" {
                    Err("agent_wait 必须单独调用，先处理其他工具的结果".into())
                } else { tools::execute(&ctx, &call.name, &args) };
                let (ok, text) = match result {
                    Ok(t) => (true, t),
                    Err(e) => (false, e),
                };
                CURRENT_STOP.with(|slot| *slot.borrow_mut() = None);
                let args = secrets.args(&call.name, &args);
                let text = if ok && call.name == "output_read" {
                    text
                } else {
                    secrets.text(&text)
                };
                let text = cap_tool_result(
                    &app,
                    &session_id,
                    &call.name,
                    &text,
                    provider.context_window as usize,
                );
                store::session_append(
                    &app,
                    &session_id,
                    &Event::ToolResult {
                        id: call.id.clone(),
                        name: call.name.clone(),
                        ok,
                        text: text.clone(),
                        ts: 0,
                    },
                )?;
                emit(
                    &app,
                    "agent://tool_result",
                    json!({ "session": session_id,
                    "id": call.id, "name": call.name, "args": args, "ok": ok, "text": text }),
                );
                if ok && call.name == "agent_wait" {
                    completed_response = true;
                    return Ok(());
                }
                // A killed tool returns immediately. Do not append later calls from
                // the same model response and pretend the stopped turn continued.
                if stop.load(Ordering::Relaxed) {
                    return Ok(());
                }
            }
        }
        store::session_append(
            &app,
            &session_id,
            &Event::Note {
                text: format!("已经连续跑了 {MAX_ROUNDS} 轮工具，先停下；需要继续就说一声"),
                ts: 0,
            },
        )?;
        Ok(())
    })();

    let turn_failed = result.is_err();
    if let Err(e) = result {
        let _ = store::session_append(
            &app,
            &session_id,
            &Event::Note {
                text: format!("出错: {e}"),
                ts: 0,
            },
        );
        emit(
            &app,
            "agent://error",
            json!({ "session": session_id, "text": e }),
        );
    }
    // 起会话名放在最后、另开线程：失败或被停止的轮次不白花额外请求。
    if completed_response && !turn_failed && !stop.load(Ordering::Relaxed) {
        let app2 = app.clone();
        let sid = session_id.clone();
        let prov = provider.clone();
        let k = key.clone();
        let cancelled = stop.clone();
        let _ = std::thread::Builder::new().name("agent-title".into())
            .spawn(move || maybe_auto_title(&app2, &sid, &prov, &k, &cancelled));
    }
    let end = finish_run_slot(&st, &session_id, &handle);
    slot_guard.disarmed = true;
    match end {
        SlotEnd::Stale => return,
        SlotEnd::Stopped(messages) => {
            if let Err(e) = persist_users(&app, &session_id, &messages) {
                emit(&app, "agent://error", json!({ "session": session_id, "text": e }));
            }
        }
        SlotEnd::Continue(next, messages) => {
            if let Err(e) = spawn_turn(&app, &session_id, provider, key, messages, true, next) {
                emit(&app, "agent://error", json!({ "session": session_id, "text": e }));
            }
            return;
        }
        SlotEnd::Idle => {}
    }
    if st.running(Some(&session_id)) { return; }
    emit(
        &app,
        "agent://state",
        json!({ "running": false, "session": session_id }),
    );
    emit(
        &app,
        "agent://done",
        json!({ "session": session_id, "stopped": stop.load(Ordering::Relaxed) }),
    );
}

/// 发一条消息给 agent（后台跑，立刻返回）
#[tauri::command]
pub fn agent_send(
    app: AppHandle,
    session_id: String,
    text: String,
    provider_id: Option<String>,
    vision: Option<materials::VisionInput>,
) -> Result<Value, String> {
    send_message(app, session_id, text, provider_id, vision, false)
}

fn send_message(
    app: AppHandle,
    session_id: String,
    text: String,
    provider_id: Option<String>,
    vision: Option<materials::VisionInput>,
    announce: bool,
) -> Result<Value, String> {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    if text.trim().is_empty() {
        return Err("内容是空的".into());
    }
    let meta = store::session_meta_of(&app, &session_id).ok_or("找不到这个会话")?;
    let want = provider_id
        .filter(|s| !s.trim().is_empty())
        .or(Some(meta.provider_id.clone()));
    // 先解析供应商/密钥再占运行槽。否则解析失败时，另一条已经排进该槽的
    // 补充消息会随着槽被删除而静默丢失。
    let (mut provider, key) = match resolve_provider(&app, want.as_deref()) {
        Ok(v) => v,
        Err(e) => return Err(e),
    };
    provider.reasoning_effort =
        provider.effective_reasoning_effort(&meta.reasoning_effort);
    // **同步占坑**：判断和插入/排队在同一把锁里。运行中的补充消息进入
    // pending；run_turn 收尾时会在同一把锁下接续，不会落进已脱离 map 的句柄。
    let mut new_run = RunHandle::new();
    if let Some(input) = vision {
        new_run.vision = input.check(&provider)?;
    }
    let handle = Arc::new(new_run);
    {
        let mut g = st.runs.lock().map_err(|_| "run mutex".to_string())?;
        // Deletion may have completed during provider lookup. Either this run
        // is visible to agent_stop, or the metadata is already gone.
        if store::session_meta_of(&app, &session_id).is_none() {
            return Err("会话已删除".into());
        }
        if let Some(cur) = g.get(&session_id).cloned() {
            if cur.manual_compaction { return Err("请等手动压缩结束后再发送消息".into()); }
            if !handle.vision.is_empty() { return Err("请等当前轮结束后再发送图片".into()); }
            if cur.stop.load(Ordering::Relaxed) {
                return Err("当前轮正在停止，等会话空闲后再发送".into());
            }
            let mut pend = cur
                .pending
                .lock()
                .map_err(|_| "pending mutex".to_string())?;
            if pend.len() >= 8 {
                return Err("补充的消息排太多了（8 条），等这一轮跑完再发".into());
            }
            pend.push(text.clone());
            drop(pend);
            drop(g);
            emit(
                &app,
                "agent://queued",
                json!({ "session": session_id, "text": text }),
            );
            return Ok(json!({ "ok": true, "queued": true }));
        }
        g.insert(session_id.clone(), handle.clone());
    }
    STOPPED.store(false, Ordering::Relaxed);
    spawn_turn(&app, &session_id, provider, key, vec![text], announce, handle)?;
    Ok(json!({ "ok": true }))
}

/// 前端可以用它确认"指定会话到底在不在跑"（事件丢了的兜底）。
/// `session` 为空时只返回全局状态，不改变任何会话的运行态。
#[tauri::command]
pub async fn agent_running(app: AppHandle, session: Option<String>) -> Value {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    let running = st.running(session.as_deref());
    let stop_req = if let Some(sid) = session.as_deref() {
        st.runs
            .lock()
            .ok()
            .and_then(|g| g.get(sid).map(|h| h.stop.load(Ordering::Relaxed)))
            .unwrap_or(false)
    } else {
        STOPPED.load(Ordering::Relaxed)
    };
    json!({
        "running": running,
        "sessions": st.running_sessions(),
        "link": link_snapshot(&app, session.as_deref()),
        "stopRequested": stop_req,
    })
}

/// 停止指定会话（不传 session 时兼容旧行为：停止所有会话）。
#[tauri::command]
pub fn agent_stop(
    app: AppHandle, session: Option<String>, discard_pending: Option<bool>,
) -> Result<Value, String> {
    stop_sessions(app, session, "stopped", discard_pending.unwrap_or(false))
}

fn stop_sessions(
    app: AppHandle, session: Option<String>, reason: &str, discard: bool,
) -> Result<Value, String> {
    let take_for = session.as_deref().filter(|_| discard);
    let mut batch = Vec::new();
    let st = app.state::<Arc<AgentState>>().inner().clone();
    let family = |root: &str| {
        let metas: Vec<_> = store::sessions_list(&app)
            .into_iter()
            .map(|m| (m.id, m.parent_session))
            .collect();
        session_closure(&metas, root)
    };
    let mut wanted = session.as_deref().map(family);
    let n = st.update_approvals(&app, |pending, events| {
        batch = stop_and_collect(&st, wanted.as_ref(), take_for)?.1;
        if let (Some(root), Some(ids)) = (session.as_deref(), wanted.as_mut()) {
            // A child may have appeared between the first scan and the stop signal.
            rescan_stopped_family(&st, ids, family(root))?;
        } else {
            // 只有未指定会话时才动全局 STOPPED，升级/烧录等非 agent 操作仍用它。
            STOPPED.store(true, Ordering::Relaxed);
        }
        Ok(approval::cancel(
            pending,
            |sid| wanted.as_ref().is_none_or(|ids| ids.contains(sid)),
            reason,
            |v| events.resolved(v),
        ))
    })?;
    cancel_host_waiters(&st, wanted.as_ref(), |id, sid| {
        emit_host_cancel(&app, id, sid)
    })?;
    let mut result = json!({ "ok": true, "approvalsResolved": n });
    if take_for.is_some() { result["pending"] = json!(batch); }
    Ok(result)
}

/// 前端把 host 工具的结果送回来
#[tauri::command]
pub fn agent_host_result(
    app: AppHandle,
    id: u64,
    ok: bool,
    result: String,
) -> Result<Value, String> {
    let st = app.state::<Arc<AgentState>>().inner().clone();
    if resolve_host_result(&st, id, if ok { Ok(result) } else { Err(result) })? {
        Ok(json!({ "ok": true }))
    } else {
        Ok(json!({ "ok": false, "reason": "已经没有等这个 id 的调用了" }))
    }
}

/// 把文本页的内容写进当前会话的工作区（前端"存到工作区"用）
#[tauri::command]
pub fn agent_workspace_write(
    app: AppHandle,
    session_id: String,
    path: String,
    content: String,
) -> Result<String, String> {
    let ws = workspace_of(&app, &session_id);
    std::fs::create_dir_all(&ws).map_err(|e| format!("建工作区失败: {e}"))?;
    let target = store::resolve_in_workspace(&ws, &path)?;
    if let Some(parent) = target.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&target, content).map_err(|e| format!("写失败: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

/// 读文件（文本页"打开文件"用；绝对路径只读）。
#[tauri::command]
pub fn agent_workspace_read(
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<String, String> {
    let ws = workspace_of(&app, &session_id);
    let target = store::resolve_read_path(&ws, &path)?;
    std::fs::read_to_string(&target).map_err(|e| format!("读失败: {e}"))
}

#[tauri::command]
pub fn browser_open_external(path: String) -> Result<(), String> {
    let target = validate_external_target(&path)?;
    #[cfg(windows)]
    {
        open_with_shell(target)
    }
    #[cfg(not(windows))]
    {
        Err(format!("这个平台上请自己打开：{target}"))
    }
}

fn validate_external_target(path: &str) -> Result<&str, String> {
    let target = path.trim();
    if target.is_empty() {
        return Err("没有可打开的地址".into());
    }
    if target.contains('\0') {
        return Err("地址包含非法字符".into());
    }
    Ok(target)
}

#[cfg(windows)]
fn open_with_shell(target: &str) -> Result<(), String> {
    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            op: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }
    let op: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let file: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    // ShellExecuteW receives the target as data. Unlike `cmd /C start`, `&`,
    // `|`, `^` and `%` inside a URL/path are never interpreted as shell syntax.
    let code = unsafe {
        ShellExecuteW(
            0,
            op.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if code <= 32 {
        Err(format!("打开失败（ShellExecuteW {code}）: {target}"))
    } else {
        Ok(())
    }
}

// ── MCP ─────────────────────────────────────────────────────────────

#[tauri::command]
pub fn mcp_list(app: AppHandle) -> Result<Vec<mcp::McpServer>, String> {
    mcp::load(&app)
}

#[tauri::command]
pub fn mcp_save(app: AppHandle, server: mcp::McpServer) -> Result<Value, String> {
    if server.id.trim().is_empty() {
        return Err("id 不能为空".into());
    }
    mcp::edit(&app, |list| {
        match list.iter().position(|s| s.id == server.id) {
            Some(i) => list[i] = server,
            None => list.push(server),
        }
    })?;
    mcp::invalidate_cache(); // 配置变了：工具清单缓存作废
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn mcp_delete(app: AppHandle, id: String) -> Result<Value, String> {
    mcp::edit(&app, |list| list.retain(|s| s.id != id))?;
    mcp::invalidate_cache();
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn mcp_test(app: AppHandle, id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || mcp::describe(&app, &id))
        .await
        .map_err(|e| format!("MCP 测试任务失败: {e}"))?
}

#[tauri::command]
pub async fn mcp_call(app: AppHandle, id: String, tool: String, args: Value) -> Result<String, String> {
    let srv = mcp::find(&app, &id)?.ok_or("找不到这个 MCP 服务")?;
    tauri::async_runtime::spawn_blocking(move || mcp::call_tool(&srv, &tool, &args))
        .await
        .map_err(|e| format!("MCP 调用任务失败: {e}"))?
}

#[tauri::command]
pub async fn mcp_tools(app: AppHandle, id: String) -> Result<Vec<Value>, String> {
    let srv = mcp::find(&app, &id)?.ok_or("找不到这个 MCP 服务")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (_info, tools) = mcp::probe(&srv)?;
        Ok(tools)
    })
    .await
    .map_err(|e| format!("MCP 工具列举失败: {e}"))?
}

#[tauri::command]
pub fn mcp_path_hint(app: AppHandle) -> String {
    mcp::dir_hint(&app)
}

/// 手动压缩一次上下文
#[tauri::command]
pub async fn agent_compact(app: AppHandle, session_id: String) -> Result<Value, String> {
    let meta = store::session_meta_of(&app, &session_id).ok_or("找不到这个会话")?;
    let (provider, key) = resolve_provider(&app, Some(&meta.provider_id))?;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<Arc<AgentState>>().inner().clone();
        let handle = Arc::new(RunHandle { manual_compaction: true, ..RunHandle::new() });
        {
            let mut runs = st.runs.lock().map_err(|_| "run mutex".to_string())?;
            if runs.contains_key(&session_id) { return Err("请等当前轮结束后再压缩".into()); }
            runs.insert(session_id.clone(), handle.clone());
        }
        let mut guard = RunSlotGuard {
            app: app.clone(), st: st.clone(), session_id: session_id.clone(),
            handle: handle.clone(), disarmed: false,
        };
        let note = compact_if_needed(&app, &provider, &key, &session_id, "manual", &handle.stop);
        release_run_slot(&st, &session_id, &handle);
        guard.disarmed = true;
        if handle.stop.load(Ordering::Relaxed) { return Err("已停止压缩".into()); }
        Ok(json!({ "ok": true, "note": note.unwrap_or_else(|| "上下文还很富裕，不用压缩".into()) }))
    })
    .await
    .map_err(|e| format!("压缩任务失败: {e}"))?
}

/// 查这个供应商的余额（目前只接了 DeepSeek 的 /user/balance，别的厂商返回 supported=false）

/// 上下文成分分析：把"这一轮到底是谁在占 token"拆开 ——
/// system 提示 / 工具定义 schema / 摘要 / 用户消息 / 助手回复 / 工具调用与结果 / 剩余可用。
/// 口径跟真实请求尽量对齐：摘要顶掉的旧事件不再计入类目，单独报"被压缩掉的量"。
#[tauri::command]
pub fn agent_context_breakdown(app: AppHandle, session_id: String) -> Result<Value, String> {
    let cfg = store::load_providers(&app)?;
    let meta = store::session_meta_of(&app, &session_id);
    let ws = workspace_of(&app, &session_id);
    // 工具 schema 里的 MCP filesystem 参数跟工作区有关：算统计时也用同一组 roots，
    // 否则会先用空 roots 起一个 MCP 进程，再为真实工作区起第二个。
    mcp::set_extra_roots(vec![ws.to_string_lossy().to_string()]);
    let events = store::session_read(&app, &session_id);
    let est = |s: &str| llm::estimate_tokens(s);

    // 系统提示按"冻结的那份"算（冻结了就用冻结的，没冻结才现算）—— 界面显示的才是真实的
    let sys_text = meta
        .as_ref()
        .map(|m| m.system_prompt.clone())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| system_prompt(&app, &ws));
    let sys = est(&sys_text);
    // 三层分项：内置指令 / 技能索引 / 指导文件（都从同一份系统提示文本里量，口径一致）
    let builtin_tok = est(&builtin::text());
    let index_tok = est(&store::skills_index_for(&app, &ws));
    let guidance_tok =
        est(&store::read_global_guidance(&app)) + est(&store::read_workspace_guidance(&ws));
    // 工具定义：按本会话冻结的清单算（和实际发出去的一致）
    let schema = tools_schema_frozen(&app, &session_id);
    let tools_tok = est(&serde_json::to_string(&schema).unwrap_or_default());
    let covered = store::summary_upto(&events).min(events.len());
    let summary = est(&store::summary_text(&events).unwrap_or_default());

    let (mut user, mut assistant, mut tool, mut note, mut mcp) = (0usize, 0usize, 0usize, 0usize, 0usize);
    let mut dropped = 0usize;
    for (i, e) in events.iter().enumerate() {
        let in_dropped = i < covered;
        let cost = match e {
            Event::Summary { .. } => 0,
            Event::User { text, .. } => est(text) + 4,
            Event::Assistant { text, .. } => est(text) + 4,
            Event::ToolCall { name, args, .. } => est(name) + est(&args.to_string()) + 8,
            Event::ToolResult { text, .. } => est(text) + 12,
            Event::Note { text, .. } => est(text),
            Event::State { text, .. } => est(text) + 4,
        };
        if in_dropped {
            dropped += cost;
            continue;
        }
        match e {
            Event::User { .. } => user += cost,
            Event::Assistant { .. } => assistant += cost,
            Event::ToolCall { name, .. } if name.starts_with("mcp__") => mcp += cost,
            Event::ToolResult { name, .. } if name.starts_with("mcp__") => mcp += cost,
            Event::ToolCall { .. } | Event::ToolResult { .. } => tool += cost,
            Event::Note { .. } | Event::State { .. } => note += cost,
            Event::Summary { .. } => {}
        }
    }

    let prov = store::find_provider(&cfg, meta.as_ref().map(|m| m.provider_id.as_str()));
    let ctx = prov.as_ref().map(|p| p.context_window).unwrap_or(0);
    let reserve = prov.as_ref().map(|p| p.max_output_tokens).unwrap_or(0);
    let budget = ctx.saturating_sub(reserve) as usize;
    let estimated = sys + tools_tok + summary + user + assistant + tool + mcp;
    let reported = meta.as_ref().map(|m| m.last_tokens).unwrap_or(0) as usize;
    let scale = context_estimate_scale(estimated, reported);
    let calibrated = |value: usize| {
        if scale == 1.0 {
            value
        } else {
            ((value as f64) * scale).round() as usize
        }
    };
    let used = if reported > 0 { reported } else { estimated };

    Ok(json!({
        "system": calibrated(sys),
        "systemBuiltin": calibrated(builtin_tok),
        "systemSkills": calibrated(index_tok),
        "systemGuidance": calibrated(guidance_tok),
        "tools": calibrated(tools_tok),
        "summary": calibrated(summary),
        "user": calibrated(user),
        "assistant": calibrated(assistant),
        "tool": calibrated(tool),
        "mcpTool": calibrated(mcp),
        "note": calibrated(note),
        "dropped": calibrated(dropped),     // 已被摘要顶掉、不再进请求的那部分
        "coveredEvents": covered,
        "used": used,
        "estimated": estimated,
        "estimateScale": scale,
        "calibrated": reported > 0,
        "free": budget.saturating_sub(used),
        "contextWindow": ctx,
        "reserve": reserve,
        "budget": budget,
        "lastPromptTokens": reported,
        "model": prov.as_ref().map(|p| p.model.clone()).unwrap_or_default(),
        "kind": prov.as_ref().map(|p| p.kind.clone()).unwrap_or_default(),
        "events": events.len(),
    }))
}

fn context_estimate_scale(estimated: usize, reported: usize) -> f64 {
    if estimated == 0 || reported == 0 {
        return 1.0;
    }
    ((reported as f64) / (estimated as f64)).clamp(0.25, 8.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> Value {
        json!({ "role": role, "content": content })
    }

    #[test]
    fn public_streams_hide_known_values_across_flushes_and_interleaved_reasoning() {
        use llm::ChatSink;
        let mut secrets = redact::Secrets::default();
        secrets.learn("ssh_run", &json!({"password":"密值-🙂-42"}));
        let (tx, rx) = std::sync::mpsc::channel();
        let mut sink = BatchedSink::new(tx, &secrets);
        sink.delta("正文 密值-");
        sink.flush(false);
        sink.reasoning("分析 密");
        sink.flush(false);
        sink.delta("🙂");
        sink.reasoning("值-🙂-");
        sink.delta("-42 完成");
        sink.reasoning("42 结束");
        sink.finish();
        let (mut text, mut reasoning) = (String::new(), String::new());
        for msg in rx {
            match msg {
                SinkMsg::Delta(fragment) => text.push_str(&fragment),
                SinkMsg::Reasoning(fragment) => reasoning.push_str(&fragment),
            }
        }
        assert_eq!(text, "正文 [已隐藏] 完成");
        assert_eq!(reasoning, "分析 [已隐藏] 结束");
    }

    #[test]
    fn context_estimate_is_scaled_to_provider_usage() {
        assert!((context_estimate_scale(80_000, 124_000) - 1.55).abs() < 0.001);
        assert_eq!(context_estimate_scale(0, 124_000), 1.0);
        assert_eq!(context_estimate_scale(80_000, 0), 1.0);
    }

    #[test]
    fn state_note_uses_effective_network_permission() {
        let trusted = state_note("ask", "trusted", false, "", "").unwrap();
        assert!(trusted.contains("网络=允许"));
        let offline = state_note("ask", "workspace", false, "", "").unwrap();
        assert!(offline.contains("网络=禁止"));
        let online = state_note("ask", "workspace", true, "", "").unwrap();
        assert!(online.contains("网络=允许"));
    }

    #[test]
    fn external_open_target_rejects_empty_and_nul() {
        assert!(validate_external_target("  ").is_err());
        assert!(validate_external_target("https://example.com\0calc").is_err());
        assert_eq!(
            validate_external_target(" https://example.com/?a=1&b=2 ").unwrap(),
            "https://example.com/?a=1&b=2"
        );
    }

    #[test]
    fn trim_for_request_really_drops_old_rounds() {
        let mut messages = vec![msg("system", "stable system prompt")];
        for i in 0..12 {
            messages.push(msg("user", &format!("question {i} {}", "x".repeat(400))));
            messages.push(msg("assistant", &format!("answer {i} {}", "y".repeat(400))));
        }
        let kept = trim_for_request(messages.clone(), 1_200, 100);
        assert!(kept.len() < messages.len(), "裁剪必须真的删掉旧轮次");
        assert_eq!(kept[0]["role"], "system", "系统提示不能被裁");
        assert!(kept.len() >= 3, "至少留最后两轮");
        assert_ne!(
            kept[1]["content"], messages[1]["content"],
            "保留区不能还是从第一条历史开始"
        );
    }

    #[test]
    fn trim_for_request_keeps_summary_and_tool_pairs_valid() {
        let mut messages = vec![
            msg("system", "stable system prompt"),
            msg("user", "<对话摘要>\n早期内容\n</对话摘要>"),
            msg("user", &format!("old question {}", "x".repeat(500))),
            json!({
                "role": "assistant", "content": null,
                "tool_calls": [{"id": "c1", "type": "function",
                    "function": {"name": "workspace_list", "arguments": "{}"}}]
            }),
            json!({ "role": "tool", "tool_call_id": "c1", "content": "old result" }),
            msg("assistant", "old answer"),
        ];
        for i in 0..10 {
            messages.push(msg("user", &format!("new {i} {}", "z".repeat(500))));
            messages.push(msg("assistant", &format!("reply {i} {}", "w".repeat(500))));
        }
        let kept = trim_for_request(messages, 1_000, 0);
        assert_eq!(kept[0]["role"], "system");
        assert!(
            kept[1]["content"]
                .as_str()
                .unwrap_or("")
                .starts_with("<对话摘要>"),
            "摘要要保留在系统提示后面"
        );
        for (i, m) in kept.iter().enumerate() {
            if m["role"] == "tool" {
                assert!(
                    i > 0
                        && kept[i - 1]["role"] == "assistant"
                        && kept[i - 1].get("tool_calls").is_some(),
                    "tool 结果不能和它的 tool_call 拆开"
                );
            }
        }
    }

    #[test]
    fn trim_for_request_keeps_short_history_intact() {
        let messages = vec![
            msg("system", "sys"),
            msg("user", "hi"),
            msg("assistant", "hello"),
        ];
        let kept = trim_for_request(messages.clone(), 10_000, 0);
        assert_eq!(kept.len(), messages.len());
    }

    #[test]
    fn tool_result_budget_scales_with_context_and_keeps_kind_specific_limits() {
        let small = tool_result_budget("port_read", 8_000);
        let large = tool_result_budget("port_read", 256_000);
        assert!(large.tokens > small.tokens, "大上下文应允许保留更多工具结果");
        assert!(small.error_lines && large.error_lines, "串口结果要优先保留错误行");

        let scope = tool_result_budget("scope_measure", 128_000);
        let mcp = tool_result_budget("mcp__filesystem__read_file", 128_000);
        let la = tool_result_budget("la_read", 128_000);
        let generic = tool_result_budget("other", 128_000);
        assert!(scope.tokens > generic.tokens);
        assert!(mcp.tokens > generic.tokens, "MCP 第三方结果应有独立预算");
        assert!(mcp.error_lines, "MCP 长输出要保留错误行");
        assert!(la.tokens > generic.tokens && !la.error_lines);
    }

    #[test]
    fn large_logic_results_keep_error_positions_and_retrieval_path() {
        let input=json!({"解码器":[{"错误":0,"项":[1]},{"错误":3,"首个错误采样点":4200,"项":[1,2,3]}],"测量":[]});
        let summary=logic_report(&input.to_string(),Some("result.txt"),800).unwrap();
        let report:Value=serde_json::from_str(&summary).unwrap();
        assert_eq!(report["解码器"][0]["首个错误采样点"],4200);
        assert_eq!(report["output_read"],"result.txt");
        assert!(report["解码器"][0].get("项").is_none());
    }

    #[test]
    fn signal_lines_survive_long_output_truncation() {
        let mut lines = Vec::new();
        for i in 0..80 {
            lines.push(format!("[{i:03}] RX normal frame {:04X}", i));
        }
        lines.insert(38, "[038] RX CRC mismatch seq=17".to_string());
        lines.insert(64, "[064] RX timeout waiting for ACK".to_string());
        let signals = take_signal_lines(&lines.join("\n"), 900);
        assert!(signals.contains("CRC mismatch"), "CRC 错误不能被头尾截断吃掉");
        assert!(signals.contains("timeout waiting for ACK"), "超时必须保留");
        assert!(!signals.contains("normal frame 020"), "正常帧不应占关键行预算");
    }

    #[test]
    fn full_tool_schema_snapshot_preserves_mcp_description_and_parameters() {
        let first = json!([{ "type": "function", "function": {
            "name": "mcp__demo__read", "description": "v1",
            "parameters": {"type": "object", "properties": {}}
        }}]);
        let second = json!([{ "type": "function", "function": {
            "name": "mcp__demo__read", "description": "v2",
            "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}
        }}]);
        assert_ne!(first, second, "同名 MCP 工具升级时完整 schema 会变化");
        // 会话保存的是第一次拿到的完整 JSON；旧实现只保存工具名，升级后会重建出 v2。
        let encoded = serde_json::to_string(&first).unwrap();
        assert!(encoded.contains("v1"));
    }
    #[test]
    fn title_reply_accepts_plain_three_lines() {
        let got = parse_title_reply("RTSP 推流排查\n用户\n小卡").unwrap();
        assert_eq!(got, ("RTSP 推流排查".into(), "用户".into(), "小卡".into()));
        let only_title = parse_title_reply("串口调试").unwrap();
        assert_eq!(
            only_title,
            ("串口调试".into(), String::new(), String::new())
        );
    }

    #[test]
    fn title_reply_rejects_tool_call_markup() {
        let bad = "<tool_call>\n{\"name\":\"workspace_write\",\"arguments\":{\"path\":\"x\"}}\n</tool_call>";
        assert!(parse_title_reply(bad).is_none(), "工具调用片段不能当标题");
        assert!(parse_title_reply("<tool_call>\n用户\nAgent").is_none());
        // 名字行坏了只丢名字，标题仍然可用
        let got = parse_title_reply("正常标题\n{\"name\":\"x\"}\nAgent").unwrap();
        assert_eq!(got.0, "正常标题");
        assert!(got.1.is_empty());
        assert_eq!(got.2, "Agent");
    }

    #[test]
    fn user_identity_requires_an_explicit_self_reference() {
        assert!(user_name_supported_by_message("任工", "我是任工，帮我检查串口"));
        assert!(user_name_supported_by_message("小卡", "叫我小卡就行"));
        assert!(!user_name_supported_by_message("任工", "用 kyin-identity 技能检查一下设备"));
        assert!(!user_name_supported_by_message("小卡", "帮我调试 MainLoop"));
        assert!(!user_name_supported_by_message("用户", "我是任工"));
        assert!(!user_name_supported_by_message("你", "我是任工"));
    }

    #[test]
    fn identity_prompt_uses_skills_only_for_agent_name() {
        let prompt = identity_prompt("kyin-identity — 小卡的人格设定");
        assert!(prompt.contains("只能**使用用户在当前第一句里明确写出的自称"));
        assert!(prompt.contains("不得从技能名"));
        assert!(prompt.contains("仅用于判断 Agent 自己的身份"));
    }

    #[test]
    fn token_slicers_stay_under_budget_and_respect_utf8() {
        let ascii = "a".repeat(10_000);
        let head = take_head_tokens(&ascii, 50);
        let tail = take_tail_tokens(&ascii, 50);
        assert!(llm::estimate_tokens(&head) <= 50);
        assert!(llm::estimate_tokens(&tail) <= 50);
        assert!(head.len() > 0 && tail.len() > 0);

        let chinese = "中文测试".repeat(1000);
        let h = take_head_tokens(&chinese, 50);
        let t = take_tail_tokens(&chinese, 50);
        assert!(llm::estimate_tokens(&h) <= 50);
        assert!(llm::estimate_tokens(&t) <= 50);
        assert!(h.is_char_boundary(h.len()) && t.is_char_boundary(0));
    }

    #[test]
    fn truncated_batches_never_dispatch_even_after_retries_or_follow_up() {
        for finish in ["length", "max_tokens", "max_output_tokens"] {
            for (used, pending, expected) in [
                (0, false, Truncation::Continue),
                (MAX_TRUNC_CONTINUE, false, Truncation::Exhausted),
                (MAX_TRUNC_CONTINUE, true, Truncation::FollowUp),
            ] {
                let mut out = llm::ChatOut::default();
                out.finish = finish.into();
                out.reasoning = "partial".into();
                for raw in ["{}", "{"] {
                    out.tool_calls.push(llm::ToolCall {
                        id: "partial".into(), name: "workspace_write".into(), raw_args: raw.into(),
                    });
                }
                assert_eq!(check_truncation(&mut out, used, pending), expected);
                assert!(out.tool_calls.is_empty());
            }
        }
    }

    #[test]
    fn speed_tokens_use_visible_stream_not_billed_completion_tokens() {
        let mut out = llm::ChatOut::default();
        out.content = "abcd".into();
        out.reasoning = "中文".into();
        out.tool_calls.push(llm::ToolCall {
            id: "call".into(),
            name: "run".into(),
            raw_args: "{}".into(),
        });
        out.usage.completion_tokens = 5_000;
        assert_eq!(streamed_speed_tokens(&out), 5);
    }

    #[test]
    fn tool_round_signature_ignores_ids_but_keeps_arguments() {
        let a = vec![
            llm::ToolCall {
                id: "call-a".into(),
                name: "workspace_read".into(),
                raw_args: r#"{"paths":["src/a.c"]}"#.into(),
            },
            llm::ToolCall {
                id: "call-b".into(),
                name: "workspace_list".into(),
                raw_args: r#"{"path":"."}"#.into(),
            },
        ];
        let b = vec![
            llm::ToolCall {
                id: "call-c".into(),
                name: "workspace_read".into(),
                raw_args: r#"{"paths":["src/a.c"]}"#.into(),
            },
            llm::ToolCall {
                id: "call-d".into(),
                name: "workspace_list".into(),
                raw_args: r#"{"path":"."}"#.into(),
            },
        ];
        assert_eq!(tool_round_signature(&a), tool_round_signature(&b));
        assert_ne!(tool_round_signature(&a), "workspace_read");
    }

    #[test]
    fn agent_state_isolates_links_and_runs_per_session() {
        let st = AgentState::default();
        let a = st.link_for("session-a").unwrap();
        let b = st.link_for("session-b").unwrap();
        assert!(!Arc::ptr_eq(&a, &b), "两个会话必须拿到不同的链路对象");
        a.lock().unwrap().label = "A".into();
        assert_eq!(b.lock().unwrap().label, "", "A 的链路状态不能污染 B");

        st.runs
            .lock()
            .unwrap()
            .insert("session-a".into(), Arc::new(RunHandle::new()));
        assert!(st.running(Some("session-a")));
        assert!(!st.running(Some("session-b")));
        assert_eq!(st.running_sessions(), vec!["session-a".to_string()]);

        let a = RunHandle::new();
        let b = RunHandle::new();
        a.pending.lock().unwrap().push("only-a".into());
        assert_eq!(a.pending.lock().unwrap().len(), 1);
        assert!(b.pending.lock().unwrap().is_empty(), "补充消息不能串到另一个会话");
    }

    #[test]
    fn auxiliary_usage_is_billed_without_replacing_the_chat_context() {
        let manifest: model_manifest::Manifest = serde_json::from_value(json!({
            "schemaVersion": 1, "version": 7, "models": []
        })).unwrap();
        let mut meta: store::SessionMeta = serde_json::from_value(json!({
            "id":"s","title":"t","created":0,"updated":0,
            "last_tokens":123,"model_fingerprint":"chat"
        })).unwrap();
        let mut provider: Provider = serde_json::from_value(json!({
            "id":"local", "name":"example", "endpoint":"https://example.invalid", "model":"test"
        })).unwrap();
        provider.pricing = Some(store::ModelPricing {
            currency: "USD".into(), offpeak_miss: 1.0, ..Default::default()
        });
        let resolved = manifest.resolve(&provider, "test", "");
        let mut out = llm::ChatOut::default();
        out.usage.prompt_tokens = 10;
        out.usage.cache_miss_tokens = 10;
        out.usage.completion_tokens = 3;
        for purpose in ["compact", "title"] {
            let record = UsageRecord {
                provider: &provider, out: &out, request_started_ms: 100, purpose, peak: false,
            };
            assert!(apply_usage(&mut meta, record, &resolved, manifest.version).is_some());
        }
        assert_eq!((meta.total_prompt, meta.total_completion, meta.total_cache_miss), (20, 6, 20));
        assert_eq!(meta.cost_prompt_tokens, 20);
        assert!(meta.cost_total["USD"] > 0.0);
        assert_eq!(meta.usage_recent[0]["purpose"], "compact");
        assert_eq!(meta.usage_recent[1]["purpose"], "title");
        assert_eq!(meta.last_tokens, 123);
        assert_eq!(meta.model_fingerprint, "chat");
    }

    #[test]
    fn abnormal_exit_drops_only_its_own_slot_without_an_orphan_successor() {
        let st = AgentState::default();
        let old = Arc::new(RunHandle::new());
        old.pending.lock().unwrap().push("queued".into());
        st.runs.lock().unwrap().insert("s".into(), old.clone());
        assert!(release_run_slot(&st, "s", &old));
        assert!(!st.running(Some("s")));
        assert_eq!(old.pending.lock().unwrap().len(), 1);
        let next = Arc::new(RunHandle::new());
        st.runs.lock().unwrap().insert("s".into(), next);
        assert!(!release_run_slot(&st, "s", &old));
        assert!(st.running(Some("s")));
    }

    #[test]
    fn workspace_keys_require_existing_directories() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("Ws");
        let path = dir.to_str().unwrap();
        assert!(workspace_key(path).is_err());
        assert!(workspace_key(".").is_err());
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("file");
        std::fs::write(&file, b"").unwrap();
        assert!(workspace_key(file.to_str().unwrap()).is_err());
        let key = workspace_key(path).unwrap();
        assert_eq!(key, workspace_key(&format!("{path}/.")).unwrap());
        #[cfg(windows)]
        assert_eq!(key, workspace_key(&path.replace('\\', "/").to_lowercase()).unwrap());
    }

    #[test]
    fn spawn_failure_preserves_initial_and_queued_text_for_both_entry_points() {
        for rollover in [false, true] {
            let st = AgentState::default();
            let initial = Arc::new(RunHandle::new());
            st.runs.lock().unwrap().insert("s".into(), initial.clone());
            let (handle, batch) = if rollover {
                initial.pending.lock().unwrap().push("first".into());
                let SlotEnd::Continue(next, messages) = finish_run_slot(&st, "s", &initial)
                    else { panic!("expected rollover") };
                (next, messages)
            } else {
                (initial, vec!["first".into()])
            };
            let (_, saved) = launch_registered(&st, "s", &handle, batch, |_| {
                let runs = st.runs.lock().unwrap();
                runs["s"].pending.lock().unwrap().push("second".into());
                Err(std::io::Error::other("injected spawn failure"))
            }).unwrap_err();
            assert_eq!(saved, ["first", "second"]);
            assert!(!st.running(Some("s")));
        }
    }

    #[test]
    fn failed_launch_cannot_remove_a_replacement() {
        let st = AgentState::default();
        let old = Arc::new(RunHandle::new());
        let next = Arc::new(RunHandle::new());
        st.runs.lock().unwrap().insert("s".into(), old.clone());
        let (_, saved) = launch_registered(&st, "s", &old, vec!["old".into()], |_| {
            st.runs.lock().unwrap().insert("s".into(), next.clone());
            Err(std::io::Error::other("injected spawn failure"))
        }).unwrap_err();
        assert_eq!(saved, ["old"]);
        assert!(Arc::ptr_eq(&st.runs.lock().unwrap()["s"], &next));
    }

    #[test]
    fn finishing_run_carries_pending_messages_into_next_slot() {
        let st = AgentState::default();
        let old = Arc::new(RunHandle::new());
        st.runs
            .lock()
            .unwrap()
            .insert("session-a".into(), old.clone());
        old.pending.lock().unwrap().push("补充一".into());
        old.pending.lock().unwrap().push("补充二".into());

        let SlotEnd::Continue(next, messages) = finish_run_slot(&st, "session-a", &old)
            else { panic!("expected next run") };
        assert_eq!(messages, vec!["补充一".to_string(), "补充二".to_string()]);
        let current = st.runs.lock().unwrap().get("session-a").cloned().unwrap();
        assert!(Arc::ptr_eq(&current, &next), "运行槽必须原子切换到下一轮");
        assert!(next.pending.lock().unwrap().is_empty());

        let stopped = Arc::new(RunHandle::new());
        stopped.stop.store(true, Ordering::Relaxed);
        st.runs
            .lock()
            .unwrap()
            .insert("session-b".into(), stopped.clone());
        assert!(matches!(finish_run_slot(&st, "session-b", &stopped), SlotEnd::Stopped(_)));
        assert!(!st.running(Some("session-b")), "停止后不能自动续跑");
    }

    #[test]
    fn visual_host_wait_cancels_while_queued_or_displayed_without_leaving_a_sender() {
        use std::cell::Cell;
        let state = AgentState::default();
        let deadline = Instant::now() + Duration::from_secs(2);
        let busy = state.host_gate.lock().unwrap();
        assert!(host_gate_until(&state, deadline, || true).is_err());
        assert!(host_gate_until(&state, Instant::now(), || false).is_err());
        drop(busy);
        let stopped = Cell::new(false);
        let cancelled = Cell::new(0);
        let result = host_reply(
            &state,
            "session",
            deadline,
            || stopped.get(),
            |id| {
                assert!(state.host_waiters.lock().unwrap().contains_key(&id));
                stopped.set(true);
                Ok(())
            },
            |id, _| cancelled.set(id),
        );
        assert!(result.is_err() && cancelled.get() > 0);
        assert!(state.host_waiters.lock().unwrap().is_empty());
        assert!(host_reply(
            &state,
            "session",
            Instant::now(),
            || false,
            |_| panic!("expired requests must not open the canvas"),
            |_, _| {}
        )
        .is_err());
        assert!(state.host_waiters.lock().unwrap().is_empty());
        let result = host_reply(
            &state,
            "session",
            deadline,
            || false,
            |id| {
                assert!(resolve_host_result(&state, id, Ok("done".into())).unwrap());
                Ok(())
            },
            |_, _| panic!("completed request must not be cancelled"),
        );
        assert_eq!(result.unwrap(), "done");
        assert!(state.host_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn visual_host_parent_stop_targets_only_its_own_descendants_and_ids() {
        let st = AgentState::default();
        let mut rx = Vec::new();
        for (id, sid) in [
            (11, "child"),
            (12, "grandchild"),
            (13, "other"),
            (14, "child"),
        ] {
            let (tx, receiver) = std::sync::mpsc::channel();
            st.host_waiters.lock().unwrap().insert(id, (sid.into(), tx));
            rx.push(receiver);
        }
        let wanted = session_closure(
            &[
                ("child".into(), "parent".into()),
                ("grandchild".into(), "child".into()),
            ],
            "parent",
        );
        let mut events = Vec::new();
        cancel_host_waiters(&st, Some(&wanted), |id, sid| {
            events.push((id, sid.to_owned()))
        })
        .unwrap();
        events.sort();
        assert_eq!(
            events,
            [
                (11, "child".into()),
                (12, "grandchild".into()),
                (14, "child".into())
            ]
        );
        for i in [0, 1, 3] {
            assert!(rx[i].try_recv().unwrap().is_err());
        }
        assert_eq!(st.host_waiters.lock().unwrap().len(), 1);
        assert!(!resolve_host_result(&st, 11, Ok("late".into())).unwrap());
        assert!(resolve_host_result(&st, 13, Ok("other done".into())).unwrap());
        assert_eq!(rx[2].try_recv().unwrap().unwrap(), "other done");
        assert!(st.host_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn visual_host_stop_all_notifies_every_canvas_once() {
        let st = AgentState::default();
        let mut rx = Vec::new();
        for (id, sid) in [(1, "a"), (3, "b")] {
            let (tx, receiver) = std::sync::mpsc::channel();
            st.host_waiters.lock().unwrap().insert(id, (sid.into(), tx));
            rx.push(receiver);
        }
        let mut events = Vec::new();
        for _ in 0..2 {
            cancel_host_waiters(&st, None, |id, sid| events.push((id, sid.to_owned()))).unwrap();
        }
        events.sort();
        assert_eq!(events, [(1, "a".into()), (3, "b".into())]);
        assert!(rx.iter().all(|r| r.try_recv().unwrap().is_err()));
        assert!(st.host_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn visual_host_timeout_removes_the_waiter_and_ignores_late_results() {
        let st = AgentState::default();
        let mut cancelled = None;
        let result = host_reply(
            &st,
            "child",
            Instant::now() + Duration::from_millis(25),
            || false,
            |_| Ok(()),
            |id, sid| cancelled = Some((id, sid.to_owned())),
        );
        assert!(result.unwrap_err().contains("超时"));
        assert_eq!(cancelled, Some((1, "child".to_string())));
        assert!(!resolve_host_result(&st, 1, Ok("late".into())).unwrap());
        assert!(st.host_waiters.lock().unwrap().is_empty());
    }

    #[test]
    fn stop_rescan_cancels_late_child_without_touching_other_runs() {
        let st = AgentState::default();
        let root = Arc::new(RunHandle::new());
        let child = Arc::new(RunHandle::new());
        let other = Arc::new(RunHandle::new());
        let mut wanted = session_closure(&[], "root");
        {
            let mut runs = st.runs.lock().unwrap();
            runs.insert("root".into(), root.clone());
            runs.insert("late".into(), child.clone());
            runs.insert("other".into(), other.clone());
        }
        mark_runs_stopped(&st, Some(&wanted)).unwrap();
        assert!(root.stop.load(Ordering::Relaxed));
        assert!(!child.stop.load(Ordering::Relaxed));
        let now = session_closure(&[("late".into(), "root".into())], "root");
        rescan_stopped_family(&st, &mut wanted, now).unwrap();
        assert!(child.stop.load(Ordering::Relaxed));
        assert!(!other.stop.load(Ordering::Relaxed));
        let mut pending = approval::Waiters::new();
        let (tx, rx) = std::sync::mpsc::channel();
        pending.insert(1, approval::Pending::new("late", "flash", &json!({}), tx));
        let n = approval::cancel(&mut pending, |sid| wanted.contains(sid), "stopped", |_| {});
        assert_eq!(n, 1);
        assert_eq!(rx.try_recv(), Ok(false));
    }

    #[test]
    fn session_stop_closure_includes_nested_subagents() {
        let metas = vec![
            ("child".to_string(), "root".to_string()),
            ("grandchild".to_string(), "child".to_string()),
            ("unrelated".to_string(), "other".to_string()),
        ];
        let ids = session_closure(&metas, "root");
        assert!(ids.contains("child"));
        assert!(ids.contains("grandchild"));
        assert!(!ids.contains("unrelated"));
    }

    #[test]
    fn stop_targets_the_current_slot_after_supplement_rollover() {
        let st = AgentState::default();
        let old = Arc::new(RunHandle::new());
        old.pending.lock().unwrap().push("continue".into());
        st.runs
            .lock()
            .unwrap()
            .insert("session".into(), old.clone());

        // The finishing turn swaps to a new run handle before Stop acquires the
        // runs lock. mark_runs_stopped must still stop the handle now in the map.
        let SlotEnd::Continue(next, _) = finish_run_slot(&st, "session", &old)
            else { panic!("expected pending turn") };
        let wanted = std::collections::HashSet::from(["session".to_string()]);
        let stopped = mark_runs_stopped(&st, Some(&wanted)).unwrap();
        assert_eq!(stopped, vec!["session".to_string()]);
        assert!(next.stop.load(Ordering::Relaxed));
        assert!(matches!(finish_run_slot(&st, "session", &next), SlotEnd::Stopped(_)));
    }

    #[test]
    fn stop_returns_only_unconsumed_text_from_the_requested_session() {
        let st = AgentState::default();
        let parent = Arc::new(RunHandle::new());
        let child = Arc::new(RunHandle::new());
        for (sid, h) in [("parent", &parent), ("child", &child)] {
            h.pending.lock().unwrap().push(sid.into());
            st.runs.lock().unwrap().insert(sid.into(), h.clone());
        }
        let wanted = std::collections::HashSet::from(["parent".into(), "child".into()]);
        let (_, batch) = stop_and_collect(&st, Some(&wanted), Some("parent")).unwrap();
        assert_eq!(batch, ["parent"]);
        assert!(matches!(finish_run_slot(&st, "parent", &parent), SlotEnd::Stopped(v) if v.is_empty()));
        assert!(matches!(finish_run_slot(&st, "child", &child), SlotEnd::Stopped(v) if v == ["child"]));
        assert!(stop_and_collect(&st, Some(&wanted), Some("parent")).unwrap().1.is_empty());
    }

    #[test]
    fn stopping_keeps_queued_supplements_for_user_event_flush() {
        let st = AgentState::default();
        let handle = Arc::new(RunHandle::new());
        st.runs
            .lock()
            .unwrap()
            .insert("session".into(), handle.clone());

        // The old implementation could read false here and skip the final drain.
        assert!(!handle.stop.load(Ordering::Relaxed));
        {
            let runs = st.runs.lock().unwrap();
            runs["session"].pending.lock().unwrap().push("补充不能丢".into());
        }
        let wanted = std::collections::HashSet::from(["session".to_string()]);
        mark_runs_stopped(&st, Some(&wanted)).unwrap();
        assert_eq!(
            handle.pending.lock().unwrap().clone(),
            vec!["补充不能丢".to_string()],
            "stop must leave queued text available for persistence",
        );
        let SlotEnd::Stopped(messages) = finish_run_slot(&st, "session", &handle)
            else { panic!("stop must return the pending batch") };
        assert_eq!(messages, ["补充不能丢"]);
        assert!(handle.pending.lock().unwrap().is_empty());
        assert!(!st.running(Some("session")));
        assert!(matches!(finish_run_slot(&st, "session", &handle), SlotEnd::Stale));
    }

    #[test]
    fn finishing_and_supplemental_send_never_lose_the_message() {
        use std::sync::Barrier;

        for i in 0..100 {
            let st = Arc::new(AgentState::default());
            let old = Arc::new(RunHandle::new());
            st.runs
                .lock()
                .unwrap()
                .insert("race".into(), old.clone());
            let barrier = Arc::new(Barrier::new(3));
            let st_finish = st.clone();
            let old_finish = old.clone();
            let b1 = barrier.clone();
            let finish = std::thread::spawn(move || {
                b1.wait();
                finish_run_slot(&st_finish, "race", &old_finish)
            });
            let st_send = st.clone();
            let b2 = barrier.clone();
            let message = format!("supplement-{i}");
            let send_message = message.clone();
            let send = std::thread::spawn(move || {
                b2.wait();
                let mut runs = st_send.runs.lock().unwrap();
                if let Some(cur) = runs.get("race").cloned() {
                    cur.pending.lock().unwrap().push(send_message);
                } else {
                    let next = Arc::new(RunHandle::new());
                    next.pending.lock().unwrap().push(send_message);
                    runs.insert("race".into(), next);
                }
            });
            barrier.wait();
            let carried = match finish.join().unwrap() {
                SlotEnd::Continue(_, messages) => Some(messages),
                SlotEnd::Idle => None,
                _ => panic!("unexpected stop or slot replacement"),
            };
            send.join().unwrap();

            let current = st.runs.lock().unwrap().get("race").cloned().unwrap();
            let pending = current.pending.lock().unwrap().clone();
            assert!(
                carried
                    .as_ref()
                    .map(|messages| messages.contains(&message))
                    .unwrap_or(false)
                    || pending.contains(&message),
                "iteration {i}: supplemental message was lost"
            );
        }
    }

    #[test]
    fn reasoning_probe_sends_each_effort_and_records_visible_reasoning() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut buf = [0u8; 4096];
                let body_start;
                loop {
                    let n = stream.read(&mut buf).unwrap();
                    raw.extend_from_slice(&buf[..n]);
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        body_start = pos + 4;
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&raw[..body_start]);
                let len = head.lines()
                    .find_map(|line| line.strip_prefix("Content-Length: "))
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                while raw.len() < body_start + len {
                    let n = stream.read(&mut buf).unwrap();
                    raw.extend_from_slice(&buf[..n]);
                }
                let body: Value = serde_json::from_slice(&raw[body_start..body_start + len]).unwrap();
                seen.push(body.get("reasoning_effort").and_then(|v| v.as_str()).unwrap_or("").to_string());
                let response = serde_json::json!({
                    "id": "probe",
                    "model": "mock-model",
                    "choices": [{
                        "message": {
                            "role": "assistant",
                            "content": "1591",
                            "reasoning_content": "先分解乘法，再合并结果"
                        },
                        "finish_reason": "stop"
                    }],
                    "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20}
                }).to_string();
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    response.len(), response
                );
                stream.write_all(reply.as_bytes()).unwrap();
            }
            seen
        });

        let provider: Provider = serde_json::from_value(json!({
            "id": "mock", "name": "mock",
            "endpoint": format!("http://127.0.0.1:{port}/v1"),
            "model": "mock-model", "supports_stream": false,
            "reserve_output": 2048,
            "reasoning_efforts": ["low", "high"],
            "reasoning_effort": "high"
        })).unwrap();
        let result = probe_reasoning_core(
            provider,
            "test-key",
            Some(vec!["low".into(), "high".into()]),
        ).unwrap();
        assert_eq!(result["results"][0]["reasoning_chars"], 11);
        assert_eq!(result["results"][1]["reasoning_chars"], 11);
        assert_eq!(server.join().unwrap(), vec!["low".to_string(), "high".to_string()]);
    }
}
