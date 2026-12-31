//! Agent 的**存储层**：供应商配置 / API Key / 会话(JSONL) / 技能。
//!
//! 设计取舍（对着 juanx 那套抄结构、不抄重量）：
//! - 供应商 profile 和密钥**分开存**：profile 是普通 JSON（不含密钥，可以进 git、可以分享），
//!   密钥单独一个文件，Windows 上用 DPAPI 按当前用户加密（换用户/换机器解不开）。
//! - 会话不用数据库：一条事件一行 JSON（JSONL）**追加写**，崩了也只丢最后半行；
//!   元信息单独一个小 JSON（标题/时间/模型），列表就不用读全文。
//! - 技能就是一个目录一份 `SKILL.md`（YAML frontmatter: name/description），
//!   跟 Codex 一样：索引进上下文，正文按需读。

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

// ── 目录 ────────────────────────────────────────────────────────────

/// `<app_data_dir>/agent`（Windows 通常是 %APPDATA%\com.kyin.kdock\agent）
pub fn agent_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("拿不到应用数据目录: {e}"))?;
    let dir = base.join("agent");
    for sub in ["", "sessions", "skills", "skills-off", "workspace"] {
        let p = if sub.is_empty() { dir.clone() } else { dir.join(sub) };
        std::fs::create_dir_all(&p).map_err(|e| format!("建目录 {} 失败: {e}", p.display()))?;
    }
    Ok(dir)
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    crate::atomic_file::write_json(path, value)
}

// ── 供应商 profile ──────────────────────────────────────────────────

fn default_temperature() -> f32 { 0.2 }
fn default_context_window() -> u32 { 128_000 }
fn default_max_output_tokens() -> u32 { 32_768 }
fn default_max_messages() -> u32 { 40 }
fn default_true() -> bool { true }
fn default_kind() -> String { "openai".into() }

/// 输出额度既决定单次回复上限，也要从上下文窗口里扣掉。
/// 过低会让 reasoning 吃掉全部额度；过高会把输入预算挤成 0。
pub const MIN_OUTPUT_TOKENS: u32 = 1_024;
pub const MAX_OUTPUT_TOKENS: u32 = 65_536;
pub const MIN_INPUT_BUDGET: u32 = 4_096;

pub const REASONING_EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
];

/// 按百万 token 计价的模型价格。峰价 / 谷价分开存，币种由用户选。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelPricing {
    #[serde(default)]
    pub currency: String,
    /// 用户显式启用后才按峰谷切换；关闭时统一走谷价字段。
    #[serde(default = "default_true")]
    pub peak_enabled: bool,
    #[serde(default)]
    pub peak_hit: f64,
    #[serde(default)]
    pub peak_miss: f64,
    #[serde(default)]
    pub peak_out: f64,
    #[serde(default)]
    pub offpeak_hit: f64,
    #[serde(default)]
    pub offpeak_miss: f64,
    #[serde(default)]
    pub offpeak_out: f64,
}

// Reject an incomplete profile price before the legacy serde defaults can
// turn a missing rate into a free one. Retain the rest of the provider.
fn profile_pricing<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ModelPricing>, D::Error> {
    let raw = serde_json::Value::deserialize(deserializer)?;
    let present = |fields: &[&str]| fields.iter().all(|key| raw[*key].is_number());
    if !present(&["offpeak_hit", "offpeak_miss", "offpeak_out"])
        || (raw["peak_enabled"].as_bool().unwrap_or(true)
            && !present(&["peak_hit", "peak_miss", "peak_out"]))
    {
        return Ok(None);
    }
    Ok(serde_json::from_value::<ModelPricing>(raw)
        .ok()
        .filter(ModelPricing::valid))
}

impl ModelPricing {
    pub(super) fn valid(&self) -> bool {
        let currency = self.currency.trim();
        currency.len() == 3
            && currency.bytes().all(|b| b.is_ascii_alphabetic())
            && [
                self.peak_hit,
                self.peak_miss,
                self.peak_out,
                self.offpeak_hit,
                self.offpeak_miss,
                self.offpeak_out,
            ]
            .iter()
            .all(|v| v.is_finite() && *v >= 0.0)
    }
}

impl SessionMeta {
    /// Count coverage only after validating both the charge and new balance.
    /// A configured zero price still has a real currency and covers its tokens.
    pub(super) fn record_charge(
        &mut self,
        price: Option<&ModelPricing>,
        peak: bool,
        usage: &super::llm::Usage,
    ) -> Option<(f64, String)> {
        let price = price.filter(|p| p.valid())?;
        let cost = price.cost(
            peak,
            usage.cache_hit_tokens,
            usage.cache_miss_tokens,
            usage.completion_tokens,
        );
        let currency = price.currency.trim().to_ascii_uppercase();
        let balance = self.cost_total.get(&currency).copied().unwrap_or_default() + cost;
        if !cost.is_finite() || cost < 0.0 || !balance.is_finite() || balance < 0.0 {
            return None;
        }
        let prompt = self.cost_prompt_tokens.checked_add(usage.prompt_tokens)?;
        let completion = self
            .cost_completion_tokens
            .checked_add(usage.completion_tokens)?;
        self.cost_total.insert(currency.clone(), balance);
        self.cost_prompt_tokens = prompt;
        self.cost_completion_tokens = completion;
        Some((cost, currency))
    }
}

impl ModelPricing {
    pub fn cost(&self, peak: bool, hit: u64, miss: u64, out: u64) -> f64 {
        let (h, m, o) = if peak {
            (self.peak_hit, self.peak_miss, self.peak_out)
        } else {
            (self.offpeak_hit, self.offpeak_miss, self.offpeak_out)
        };
        (hit as f64 / 1e6) * h + (miss as f64 / 1e6) * m + (out as f64 / 1e6) * o
    }
}

/// 一个模型供应商 profile。`api_key_ref` 只是**密钥的名字**，密钥本体在 secrets 文件里。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Provider {
    pub id: String,
    pub name: String,
    /// 目前只做 OpenAI 兼容的 `/chat/completions`；留字段是为了以后接别的协议
    #[serde(default = "default_kind")]
    pub kind: String,
    /// 形如 `https://api.deepseek.com/v1`（不带 `/chat/completions`）
    pub endpoint: String,
    pub model: String,
    #[serde(default)]
    pub api_key_ref: String,
    #[serde(default = "default_temperature")]
    pub temperature: f32,
    /// 这个模型允许在对话里选择的思考强度。空列表表示不启用该选项。
    #[serde(default)]
    pub reasoning_efforts: Vec<String>,
    /// 默认思考强度：空=不发送；none/minimal/low/medium/high/xhigh/max/ultra。
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default = "default_context_window")]
    pub context_window: u32,
    #[serde(default = "default_max_output_tokens", alias = "reserve_output")]
    pub max_output_tokens: u32,
    #[serde(default = "default_max_messages")]
    pub max_messages: u32,
    #[serde(default = "default_true")]
    pub supports_tools: bool,
    #[serde(default = "default_true")]
    pub supports_stream: bool,
    #[serde(default)]
    pub supports_vision: bool,
    /// 老配置没有这一段；缺省时界面会按模型名给一份默认价格，保存后以这里为准。
    #[serde(default, deserialize_with = "profile_pricing")]
    pub pricing: Option<ModelPricing>,
}

impl Provider {
    pub fn normalize_limits(&mut self) {
        self.context_window = self.context_window.clamp(8_192, 10_000_000);
        let max_allowed = self
            .context_window
            .saturating_sub(MIN_INPUT_BUDGET)
            .min(MAX_OUTPUT_TOKENS)
            .max(MIN_OUTPUT_TOKENS);
        self.max_output_tokens = self.max_output_tokens.clamp(MIN_OUTPUT_TOKENS, max_allowed);
    }

    pub fn input_budget(&self) -> u32 {
        self.context_window
            .saturating_sub(self.max_output_tokens)
            .max(MIN_INPUT_BUDGET)
    }

    pub fn chat_url(&self) -> String {
        let base = self.endpoint.trim().trim_end_matches('/');
        if base.ends_with("/chat/completions") {
            base.to_string()
        } else if base.ends_with("/v1")
            || base.ends_with("/v2")
            || base.ends_with("/v3")
            || base.ends_with("/v4")
            || base.ends_with("/openai")
            || base.ends_with("/api/v3")
            || base.ends_with("/api/paas/v4")
        {
            format!("{base}/chat/completions")
        } else {
            format!("{base}/v1/chat/completions")
        }
    }
    pub fn models_url(&self) -> String {
        let base = self.endpoint.trim().trim_end_matches('/');
        let cut = base.find("/chat/completions").unwrap_or(base.len());
        let root = &base[..cut];
        if root.ends_with("/v1")
            || root.ends_with("/v2")
            || root.ends_with("/v3")
            || root.ends_with("/v4")
            || root.ends_with("/openai")
            || root.ends_with("/api/v3")
            || root.ends_with("/api/paas/v4")
        {
            format!("{root}/models")
        } else {
            format!("{root}/v1/models")
        }
    }
    /// 区分旧客户端未传字段和用户显式清空字段。
    pub(super) fn merge_efforts(&mut self, previous: &Self, raw: &serde_json::Value) {
        if raw.get("reasoning_efforts").is_none() {
            self.reasoning_efforts.clone_from(&previous.reasoning_efforts);
        }
        if raw.get("reasoning_effort").is_none() {
            self.reasoning_effort.clone_from(&previous.reasoning_effort);
        }
        self.normalize_efforts();
    }

    /// 迁移并规范化思考强度列表：去空白、去重、保持顺序；旧单值自动并入。
    pub fn normalize_efforts(&mut self) {
        let mut out: Vec<String> = Vec::new();
        for v in &self.reasoning_efforts {
            let s = v.trim();
            if REASONING_EFFORTS.contains(&s) && !out.iter().any(|x| x == s) {
                out.push(s.to_string());
            }
        }
        let single = self.reasoning_effort.trim();
        if REASONING_EFFORTS.contains(&single) && !out.iter().any(|x| x == single) {
            out.push(single.to_string());
        }
        self.reasoning_efforts = out;
        self.reasoning_effort = if REASONING_EFFORTS.contains(&single) {
            single.to_owned()
        } else {
            String::new()
        };
    }
    pub fn reasoning_effort(&self) -> Option<&str> {
        let s = self.reasoning_effort.trim();
        REASONING_EFFORTS.contains(&s).then_some(s)
    }
    /// Anthropic extended thinking 的预算（token）。none/空 表示不启用。
    pub fn anthropic_thinking_budget(&self) -> Option<u32> {
        let effort = self.reasoning_effort()?;
        if effort == "none" {
            return None;
        }
        // Anthropic requires budget_tokens < max_tokens. With the configured
        // minimum output there is no room for both thinking and a visible reply.
        if self.max_output_tokens <= MIN_OUTPUT_TOKENS {
            return None;
        }
        let requested = match effort {
            "minimal" => 1_024,
            "low" => 2_048,
            "medium" => 4_096,
            "high" => 8_192,
            "xhigh" => 16_384,
            "max" => 24_576,
            "ultra" => 32_768,
            _ => 4_096,
        };
        Some(
            requested
                .min(self.max_output_tokens.saturating_sub(1_024))
                .max(1_024),
        )
    }

    /// 会话选择的档位优先；不在该 profile 声明的列表里时回退到 profile 默认。
    pub fn effective_reasoning_effort(&self, requested: &str) -> String {
        let requested = requested.trim();
        if !requested.is_empty()
            && REASONING_EFFORTS.contains(&requested)
            && self.reasoning_efforts.iter().any(|v| v == requested)
        {
            requested.to_string()
        } else {
            self.reasoning_effort().unwrap_or_default().to_string()
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderConfig {
    #[serde(default)]
    pub active_id: Option<String>,
    #[serde(default)]
    pub providers: Vec<Provider>,
}

/// AMD Radeon Cloud free profiles were a built-in pilot. They are no longer
/// shipped or maintained, so old persisted copies are removed during load.
fn is_removed_free_provider(provider: &Provider) -> bool {
    let id = provider.id.trim().to_ascii_lowercase();
    let name = provider.name.trim();
    id.starts_with("amd-")
        || name.starts_with("AMD 免费 ·")
        || name.starts_with("AMD Free ·")
}

fn remove_legacy_free_providers(cfg: &mut ProviderConfig) -> Vec<String> {
    let removed: Vec<String> = cfg
        .providers
        .iter()
        .filter(|p| is_removed_free_provider(p))
        .map(|p| p.id.clone())
        .collect();
    if removed.is_empty() {
        return removed;
    }
    cfg.providers.retain(|p| !is_removed_free_provider(p));
    if cfg
        .active_id
        .as_ref()
        .is_some_and(|id| removed.iter().any(|old| old == id))
    {
        cfg.active_id = cfg.providers.first().map(|p| p.id.clone());
    }
    removed
}

pub fn providers_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("providers.json"))
}

// Only NotFound may supply an empty configuration. Serde accepts structs
// encoded as sequences, so check the on-disk object/array shape explicitly.
fn providers_at(
    path: &Path,
    change: impl FnOnce(&mut ProviderConfig) -> Result<bool, String>,
) -> Result<(ProviderConfig, Vec<String>), String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "供应商配置锁不可用")?;
    let invalid = || format!("{} 供应商配置格式错误，已保留原文件", path.display());
    let mut cfg = match crate::atomic_file::read_object(path)? {
        None => ProviderConfig::default(),
        Some(value) => {
            let entries = value["providers"].as_array().ok_or_else(invalid)?;
            if !entries.iter().all(serde_json::Value::is_object) {
                return Err(invalid());
            }
            serde_json::from_value::<ProviderConfig>(value).map_err(|_| invalid())?
        }
    };
    if cfg.providers.iter().any(|p| p.id.trim().is_empty()) {
        return Err(invalid());
    }
    let removed = remove_legacy_free_providers(&mut cfg);
    let changed = change(&mut cfg)?;
    if changed {
        remove_legacy_free_providers(&mut cfg);
    }
    for provider in &mut cfg.providers {
        provider.normalize_efforts();
        provider.normalize_limits();
    }
    if changed || !removed.is_empty() {
        write_json(path, &cfg)?;
    }
    Ok((cfg, removed))
}

fn with_providers(
    app: &AppHandle,
    change: impl FnOnce(&mut ProviderConfig) -> Result<bool, String>,
) -> Result<ProviderConfig, String> {
    let (cfg, removed) = providers_at(&providers_path(app)?, change)?;
    if !removed.is_empty() {
        edit_secrets(&secrets_path(app)?, |secrets| {
            secrets
                .entries
                .retain(|name, _| !removed.iter().any(|id| id == name));
            Ok(())
        })?;
    }
    Ok(cfg)
}

pub fn load_providers(app: &AppHandle) -> Result<ProviderConfig, String> {
    with_providers(app, |_| Ok(false))
}

pub fn edit_providers(
    app: &AppHandle,
    edit: impl FnOnce(&mut ProviderConfig) -> Result<(), String>,
) -> Result<ProviderConfig, String> {
    with_providers(app, |cfg| {
        edit(cfg)?;
        Ok(true)
    })
}

pub fn find_provider(cfg: &ProviderConfig, id: Option<&str>) -> Option<Provider> {
    let want = id
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
        .or_else(|| cfg.active_id.clone())?;
    cfg.providers.iter().find(|p| p.id == want).cloned()
}

// ── 密钥（Windows 用 DPAPI 按用户加密） ─────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct SecretsFile {
    /// name -> "dpapi:<b64>" 或 "plain:<b64>"
    entries: std::collections::BTreeMap<String, String>,
}

fn secrets_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("secrets.json"))
}

fn secrets_at(path: &Path) -> Result<SecretsFile, String> {
    let Some(value) = crate::atomic_file::read_object(path)? else {
        return Ok(SecretsFile::default());
    };
    let invalid = || format!("{} 密钥记录格式错误，已保留原文件", path.display());
    let file: SecretsFile = serde_json::from_value(value).map_err(|_| invalid())?;
    for raw in file.entries.values() {
        let Some(("plain" | "dpapi", body)) = raw.split_once(':') else {
            return Err(invalid());
        };
        if body.is_empty() || crate::upgrade::b64_encode(&crate::upgrade::b64_decode(body)) != body
        {
            return Err(invalid());
        }
    }
    Ok(file)
}

fn edit_secrets(
    path: &Path,
    change: impl FnOnce(&mut SecretsFile) -> Result<(), String>,
) -> Result<(), String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "密钥文件锁不可用")?;
    let mut file = secrets_at(path)?;
    let before = file.entries.clone();
    change(&mut file)?;
    if file.entries == before {
        return Ok(());
    }
    write_json(path, &file)
}

pub fn secret_get(app: &AppHandle, name: &str) -> Result<Option<String>, String> {
    let file = secrets_at(&secrets_path(app)?)?;
    file.entries
        .get(name)
        .map(|raw| {
            decode_secret(raw)
                .ok_or_else(|| "无法读取已保存的密钥，请检查原文件或系统用户".to_string())
        })
        .transpose()
}

pub fn secret_set(app: &AppHandle, name: &str, value: &str) -> Result<(), String> {
    edit_secrets(&secrets_path(app)?, |file| {
        if value.is_empty() {
            file.entries.remove(name);
        } else {
            file.entries.insert(name.to_string(), encode_secret(value)?);
        }
        Ok(())
    })
}

pub fn secret_names(app: &AppHandle) -> Result<Vec<String>, String> {
    Ok(secrets_at(&secrets_path(app)?)?
        .entries
        .into_keys()
        .collect())
}

/// 密钥方案说明（给 UI 显示用）
pub fn secret_scheme() -> &'static str {
    if cfg!(windows) { "dpapi" } else { "plain" }
}

fn encode_secret(value: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        let enc = dpapi::protect(value.as_bytes())?;
        return Ok(format!("dpapi:{}", crate::upgrade::b64_encode(&enc)));
    }
    #[cfg(not(windows))]
    {
        Ok(format!("plain:{}", crate::upgrade::b64_encode(value.as_bytes())))
    }
}

fn decode_secret(raw: &str) -> Option<String> {
    let (kind, body) = raw.split_once(':')?;
    let bytes = crate::upgrade::b64_decode(body);
    match kind {
        "plain" => String::from_utf8(bytes).ok(),
        "dpapi" => {
            #[cfg(windows)]
            {
                let out = dpapi::unprotect(&bytes).ok()?;
                String::from_utf8(out).ok()
            }
            #[cfg(not(windows))]
            {
                let _ = bytes;
                None
            }
        }
        _ => None,
    }
}

#[cfg(windows)]
mod dpapi {
    //! 直接用 crypt32 的 DPAPI：按**当前 Windows 用户**加密，别的用户/别的机器解不开。
    //! （跟本项目其它 Windows 调用一样走 `#[link] extern "system"`，不引新依赖。）
    use std::ffi::c_void;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            descr: *const u16,
            entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            descr: *mut *mut u16,
            entropy: *const DataBlob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x01;

    fn blob_of(data: &[u8]) -> (DataBlob, Vec<u8>) {
        let mut copy = data.to_vec();
        let blob = DataBlob { cb_data: copy.len() as u32, pb_data: copy.as_mut_ptr() };
        (blob, copy)
    }

    /// 附加熵：同一个用户下，别的程序拿不到这段数据（可选，但加上更稳）
    const ENTROPY: &[u8] = b"KDock.agent.v1";

    fn call(data: &[u8], protect: bool) -> Result<Vec<u8>, String> {
        let (in_blob, _keep) = blob_of(data);
        let (ent_blob, _keep2) = blob_of(ENTROPY);
        let mut out = DataBlob { cb_data: 0, pb_data: std::ptr::null_mut() };
        let ok = unsafe {
            if protect {
                CryptProtectData(&in_blob, std::ptr::null(), &ent_blob, std::ptr::null(),
                                 std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&in_blob, std::ptr::null_mut(), &ent_blob, std::ptr::null(),
                                   std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            }
        };
        if ok == 0 {
            return Err(format!("DPAPI 调用失败: {}", std::io::Error::last_os_error()));
        }
        let result = if out.cb_data == 0 || out.pb_data.is_null() {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec() }
        };
        if !out.pb_data.is_null() {
            unsafe { LocalFree(out.pb_data as *mut c_void) };
        }
        Ok(result)
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> { call(data, true) }
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> { call(data, false) }
}

// ── 会话（JSONL 追加写） ────────────────────────────────────────────

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 会话里的一条事件。**只追加**，不改旧行 —— 这样"改历史"是不可能的，也就不会写坏。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Event {
    /// 用户说的
    User { text: String, #[serde(default)] ts: i64 },
    /// 模型说的（可能是空文本 + 只有工具调用）。
    /// `reasoning` 是"思考"内容：DeepSeek/GLM 这类推理模型，**带工具调用时必须原样带回去**，
    /// 否则下一轮会直接 400（The `reasoning_content` in the thinking mode must be passed back）。
    /// `model` 是**当时**用的模型名（界面在每条回复下面显示"模型 · 完成时间"；
    /// 老会话没有这个字段，反序列化成空串 → 界面只显示时间）
    Assistant { text: String, #[serde(default)] reasoning: String, #[serde(default)] ts: i64, #[serde(default)] model: String },
    /// 模型要调一个工具
    ToolCall { id: String, name: String, args: serde_json::Value, #[serde(default)] ts: i64 },
    /// 工具跑完的结果
    ToolResult { id: String, name: String, ok: bool, text: String, #[serde(default)] ts: i64 },
    /// 上下文压缩后的摘要（老消息被它顶掉）
    Summary { text: String, upto: usize, #[serde(default)] ts: i64 },
    /// 系统提示/事件（比如"用户点了停止"）
    Note { text: String, #[serde(default)] ts: i64 },
    /// 会话状态注记（权限/目标/称呼这类"随时可能变"的东西）。
    /// 为什么不放系统提示里：系统提示是前缀，改一个字它后面的整段历史缓存全作废；
    /// 注记是**追加在尾部**的，只在变更那一轮多几十个 token。
    State { text: String, #[serde(default)] ts: i64 },
}

impl Event {
    /// 事件时间戳（落盘 JSON 里本来就有 `ts`，这里给 Rust 侧读同一份数据用）。
    #[allow(dead_code)]
    pub fn ts(&self) -> i64 {
        match self {
            Event::User { ts, .. }
            | Event::Assistant { ts, .. }
            | Event::ToolCall { ts, .. }
            | Event::ToolResult { ts, .. }
            | Event::Summary { ts, .. }
            | Event::Note { ts, .. }
            | Event::State { ts, .. } => *ts,
        }
    }
    pub fn stamp(mut self) -> Self {
        let t = now_ms();
        match &mut self {
            Event::User { ts, .. }
            | Event::Assistant { ts, .. }
            | Event::ToolCall { ts, .. }
            | Event::ToolResult { ts, .. }
            | Event::Summary { ts, .. }
            | Event::Note { ts, .. }
            | Event::State { ts, .. } => {
                if *ts == 0 { *ts = t; }
            }
        }
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionMeta {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub title_version: u64,
    #[serde(default)]
    pub title_manual: bool,
    pub created: i64,
    pub updated: i64,
    #[serde(default)]
    pub provider_id: String,
    #[serde(default)]
    pub model: String,
    /// 本会话覆盖的思考强度；空=采用 provider 默认。
    #[serde(default)]
    pub reasoning_effort: String,
    /// 这次会话的工作区（文件工具的根）
    #[serde(default)]
    pub workspace: String,
    #[serde(default)]
    pub turns: u32,
    /// 属于哪个工作区（workspaces.json 里的 id）
    #[serde(default)]
    pub ws: String,
    /// 上一次请求时 provider 自己报的 prompt_tokens —— 压缩判断以它为准（估算器太乐观）
    #[serde(default)]
    pub last_tokens: u64,
    /// 这个会话累计的 token 账（给"Agent 信息"面板算花费/缓存命中率用）
    #[serde(default)]
    pub total_prompt: u64,
    #[serde(default)]
    pub total_completion: u64,
    /// 命中前缀缓存的输入 token（DeepSeek: prompt_cache_hit_tokens）
    #[serde(default)]
    pub total_cache_hit: u64,
    /// 没命中缓存的输入 token（DeepSeek: prompt_cache_miss_tokens）
    #[serde(default)]
    pub total_cache_miss: u64,
    /// 本会话累计花费，按币种分开（请求发生时按当时的峰/谷价记账）。
    #[serde(default)]
    pub cost_total: std::collections::BTreeMap<String, f64>,
    /// 已经被 `cost_total` 覆盖的 token 数。用来识别升级前没有计费记账的旧 token。
    #[serde(default)]
    pub cost_prompt_tokens: u64,
    #[serde(default)]
    pub cost_completion_tokens: u64,
    /// 最近一次真实响应生成的模型指纹（短 ID）
    #[serde(default)]
    pub model_fingerprint: String,
    #[serde(default)]
    pub fingerprint_model: String,
    #[serde(default)]
    pub fingerprint_system: String,
    #[serde(default)]
    pub fingerprint_family: String,
    #[serde(default)]
    pub fingerprint_family_source: String,
    #[serde(default)]
    pub fingerprint_provider: String,
    #[serde(default)]
    pub fingerprint_at: i64,
    /// 已经提示过"大头是系统提示+工具定义"了（同一个会话只弹一次 toast）
    #[serde(default)]
    pub warned_overhead: bool,
    /// **冻结的上下文骨架**：本会话第一次请求时把系统提示定型存这儿，
    /// 之后每一轮原样复用 —— 磁盘上的技能/指导文件改了也不动它，前缀才能一直命中。
    /// （想让它重新生成：界面上点「刷新骨架」，代价是本会话缓存重置一次。）
    #[serde(default)]
    pub system_prompt: String,
    /// 本会话冻结的工具清单（名字，按顺序）。工具定义在请求最前面，一变全都作废，
    /// 所以也按会话冻住；新会话才吃新的开关。
    #[serde(default)]
    pub tools: Vec<String>,
    /// 工具 schema epoch。tool_load / tool_refresh 递增，用于明确缓存边界。
    #[serde(default)]
    pub tool_epoch: u64,
    /// 最近几轮的用量（每轮：prompt / 命中 / 未命中 / 输出），给界面看命中率走势。
    /// 只留最近 40 轮，不做累积（累积看 total_* 那几个）。
    #[serde(default)]
    pub usage_recent: Vec<serde_json::Value>,
    /// 权限：read(只读) / ask(危险动作先问) / auto(自动)
    #[serde(default = "default_perm")]
    pub perm: String,
    /// Bumped atomically when an outstanding approval must no longer dispatch.
    #[serde(default)]
    pub approval_epoch: u64,
    /// 命令执行边界：workspace=Windows AppContainer；trusted=明确使用宿主权限。
    #[serde(default = "default_sandbox")]
    pub sandbox_mode: String,
    /// AppContainer 是否授予 InternetClient 能力。默认关闭。
    #[serde(default)]
    pub sandbox_network: bool,
    /// 用户点过「本会话都允许」的工具名：这些不再弹审批（一次任务里点 20 多次太累）
    #[serde(default)]
    pub allow: Vec<String>,
    /// 细粒度命令白名单：`local_run`/`workspace_run`/`ssh_run` 允许的命令前缀
    #[serde(default)]
    pub allow_cmd: Vec<String>,
    /// 本会话的显式计划（plan_write 写入，供 plan_read/前端查看）
    #[serde(default)]
    pub plan: Vec<serde_json::Value>,
    /// 用户用 `/goal` 设定的目标（一直生效，每轮都会进系统提示）
    #[serde(default)]
    pub goal: String,
    /// 这个会话里怎么称呼用户（第一轮由模型从"用户自称 / 身份技能"里总结，≤16 字；空=用「你」）
    #[serde(default)]
    pub user_name: String,
    /// 这个会话里 agent 自称什么（同上；空=用「Agent」）
    #[serde(default)]
    pub agent_name: String,
    /// 由 subagent_spawn 创建时的父会话；只有父会话能 wait/read 它。
    #[serde(default)]
    pub parent_session: String,
    /// main / subagent / custom。旧会话默认为 main。
    #[serde(default = "default_agent_role")]
    pub agent_role: String,
    /// 子 Agent 的任务摘要，供侧栏和活动面板显示。
    #[serde(default)]
    pub task_summary: String,
}

fn default_perm() -> String {
    "ask".into()
}

fn default_sandbox() -> String {
    "workspace".into()
}

fn default_agent_role() -> String {
    "main".into()
}

fn sessions_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("sessions"))
}

pub(super) fn session_jsonl(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(sessions_dir(app)?.join(format!("{}.jsonl", safe_id(id))))
}
fn session_meta(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(sessions_dir(app)?.join(format!("{}.meta.json", safe_id(id))))
}

// One short critical section per metadata path. The registry is never held
// during file I/O. Weak entries let long-running apps discard inactive IDs.
fn with_session_lock<T>(meta: &Path, action: impl FnOnce() -> T) -> T {
    use std::collections::HashMap;
    use std::sync::{Arc, LazyLock, Mutex, Weak};
    type Locks = HashMap<std::ffi::OsString, Weak<Mutex<()>>>;
    static LOCKS: LazyLock<Mutex<Locks>> = LazyLock::new(|| Mutex::new(HashMap::new()));

    let key = meta.as_os_str().to_ascii_lowercase();
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            lock
        } else {
            locks.retain(|_, lock| lock.strong_count() != 0);
            let lock = Arc::new(Mutex::new(()));
            locks.insert(key, Arc::downgrade(&lock));
            lock
        }
    };
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    action()
}

fn with_live_session<T>(
    meta: &Path,
    action: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    with_session_lock(meta, || {
        if !meta.is_file() {
            return Err("会话已删除".into());
        }
        action()
    })
}

fn session_tools_schema(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    Ok(sessions_dir(app)?.join(format!("{}.tools.json", safe_id(id))))
}

/// 完整工具 schema 单独落一个会话文件：它只供请求与统计使用，不随 sessions_list
/// 重复传给前端，避免会话多时刷新会话树被几十 KB 的 schema 拖慢。
pub fn session_tool_schemas_get(app: &AppHandle, id: &str) -> Vec<serde_json::Value> {
    session_tools_schema(app, id)
        .ok()
        .and_then(|p| read_json(&p))
        .unwrap_or_default()
}

pub fn session_tool_schemas_save(app: &AppHandle, id: &str, schemas: &[serde_json::Value]) -> Result<(), String> {
    let path = session_tools_schema(app, id)?;
    with_live_session(&session_meta(app, id)?, || write_json(&path, &schemas))
}

pub fn session_tool_schemas_clear(app: &AppHandle, id: &str) -> Result<(), String> {
    let path = session_tools_schema(app, id)?;
    with_session_lock(&session_meta(app, id)?, || match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清除工具 schema 快照失败：{e}")),
    })
}

/// 只允许字母数字和 `-_.`，防止拿 id 拼路径时跑到外面去
pub fn safe_id(id: &str) -> String {
    let s: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_' || *c == '.')
        .collect();
    if s.is_empty() { "s".into() } else { s }
}

pub fn sessions_list(app: &AppHandle) -> Vec<SessionMeta> {
    let dir = match sessions_dir(app) { Ok(d) => d, Err(_) => return Vec::new() };
    // 会话一多，"每次都把所有 meta.json 读一遍"就很贵（agLoadTree 调用很频繁）。
    // 用 (文件名 + mtime) 当指纹缓存：目录没变就直接复用。
    let sig = dir_signature(&dir, ".meta.json");
    if let Some((s, v)) = SESSIONS_CACHE.lock().ok().and_then(|g| g.clone()) {
        if s == sig {
            return v;
        }
    }
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if let Some(id) = name.strip_suffix(".meta.json") {
                if let Some(mut meta) = read_json::<SessionMeta>(&path) {
                    if meta.id.is_empty() { meta.id = id.to_string(); }
                    out.push(meta);
                }
            }
        }
    }
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    if let Ok(mut g) = SESSIONS_CACHE.lock() {
        *g = Some((sig, out.clone()));
    }
    out
}

/// 会话列表缓存：(目录指纹, 列表)
static SESSIONS_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<(String, Vec<SessionMeta>)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

/// 目录指纹：只看"文件名 + 修改时间"，比把每个 JSON 读出来解析便宜得多
fn dir_signature(dir: &Path, suffix: &str) -> String {
    dir_signature_inner(dir, Some(suffix))
}

/// 同上，但不过滤后缀（技能目录那种"里面全是子目录"的场景用）
fn dir_signature_all(dir: &Path) -> String {
    dir_signature_inner(dir, None)
}

fn dir_signature_inner(dir: &Path, suffix: Option<&str>) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            if let Some(sfx) = suffix {
                if !n.ends_with(sfx) {
                    continue;
                }
            }
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir && suffix.is_none() {
                // 不过滤后缀时只关心目录（技能就是子目录）
                continue;
            }
            let meta = if suffix.is_none() {
                e.path().join("SKILL.md").metadata().or_else(|_| e.metadata())
            } else {
                e.metadata()
            };
            let (t, len) = meta
                .map(|m| {
                    let ms = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_millis())
                        .unwrap_or(0);
                    (ms, m.len())
                })
                .unwrap_or((0, 0));
            parts.push(format!("{n}:{t}:{len}"));
        }
    }
    parts.sort();
    parts.join("|")
}

fn make_session_id(ts: i64) -> String {
    static SESSION_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = SESSION_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    format!("s{ts}-{}-{seq}", std::process::id())
}

pub(super) struct ChildSession<'a> {
    pub parent: &'a str,
    pub role: String,
    pub summary: String,
}

/// Older clients used localized, sometimes numbered, placeholders. A rename
/// action is authoritative even when the user deliberately picks such a name.
pub(super) fn placeholder_title(title: &str) -> bool {
    let lower = title.trim().to_ascii_lowercase();
    lower.is_empty()
        || ["新会话", "new session"].iter().any(|prefix| {
            lower.strip_prefix(prefix).is_some_and(|rest| {
                let rest = rest.trim();
                let digits = rest.strip_prefix('#').unwrap_or(rest);
                rest.is_empty()
                    || (!digits.is_empty() && digits.bytes().all(|d| d.is_ascii_digit()))
            })
        })
}

impl SessionMeta {
    pub(super) fn rename_manual(&mut self, title: String) {
        self.title = title;
        self.title_manual = true;
        self.title_version = self.title_version.saturating_add(1);
    }

    pub(super) fn try_auto_title(
        &mut self,
        session: &str,
        expected: u64,
        title: &str,
        stopped: bool,
    ) -> Result<(), String> {
        if stopped
            || self.id != session
            || self.title_manual
            || self.title_version != expected
            || expected == u64::MAX
            || title.trim().is_empty()
            || (expected == 0 && !placeholder_title(&self.title))
        {
            return Err("自动命名已取消或标题已修改".into());
        }
        self.title = title.to_string();
        self.title_version += 1;
        Ok(())
    }
}

#[cfg(test)]
mod title_tests {
    use super::*;

    fn legacy(title: &str) -> SessionMeta {
        serde_json::from_value(serde_json::json!({
            "id":"a","title":title,"created":1,"updated":1,"turns":3
        }))
        .unwrap()
    }

    #[test]
    fn queued_messages_do_not_disqualify_the_first_success() {
        for initial in ["新会话", "新会话 2", "New session #3", ""] {
            let mut m = legacy(initial);
            m.try_auto_title("a", 0, "临时标题", false).unwrap();
            assert!(m.try_auto_title("a", 0, "重试", false).is_err());
            assert!(m.try_auto_title("b", 1, "串会话", false).is_err());
            assert!(m.try_auto_title("a", 1, "取消", true).is_err());
            m.try_auto_title("a", 1, "串口调试", false).unwrap();
            assert!(m.try_auto_title("a", 1, "迟到的回包", false).is_err());
            assert_eq!(m.title, "串口调试");
        }
    }

    #[test]
    fn manual_title_and_cancel_always_win() {
        let mut m = legacy("新会话");
        assert!(m.try_auto_title("a", 0, "cancel", true).is_err());
        assert_eq!(m.title_version, 0);
        m.try_auto_title("a", 0, "自动标题", false).unwrap();
        m.rename_manual("新会话".into());
        assert!(m.try_auto_title("a", 1, "late", false).is_err());
        assert!(m.try_auto_title("a", 2, "again", false).is_err());
        assert_eq!(m.title, "新会话");
        assert!(legacy("新会话设计")
            .try_auto_title("a", 0, "bad", false)
            .is_err());
    }
}

#[derive(Default)]
pub(super) struct SessionPreferences {
    pub perm: Option<String>,
    pub sandbox_mode: Option<String>,
    pub sandbox_network: Option<bool>,
}

impl SessionPreferences {
    fn normalized(self) -> (String, String, bool) {
        let perm = match self.perm.as_deref() {
            Some(p @ ("auto" | "read")) => p.to_owned(),
            _ => default_perm(),
        };
        let mode = super::sandbox::SandboxMode::parse(self.sandbox_mode.as_deref().unwrap_or(""));
        let network = mode == super::sandbox::SandboxMode::Workspace
            && self.sandbox_network.unwrap_or(false);
        (perm, mode.as_str().to_owned(), network)
    }
}

pub(super) fn session_new(
    app: &AppHandle,
    title: &str,
    workspace: &Workspace,
    cfg: ProviderConfig,
    provider: Option<String>,
    child: Option<ChildSession<'_>>,
    prefs: SessionPreferences,
) -> Result<SessionMeta, String> {
    let ts = now_ms();
    let (perm, sandbox_mode, sandbox_network) = prefs.normalized();
    let mut meta = SessionMeta {
        id: make_session_id(ts),
        title: if title.trim().is_empty() { "新会话".into() } else { title.trim().to_string() },
        title_version: 0,
        title_manual: !placeholder_title(title),
        created: ts,
        updated: ts,
        provider_id: String::new(),
        model: String::new(),
        reasoning_effort: String::new(),
        workspace: workspace.path.clone(),
        ws: workspace.id.clone(),
        last_tokens: 0,
        total_prompt: 0,
        total_completion: 0,
        total_cache_hit: 0,
        total_cache_miss: 0,
        cost_total: std::collections::BTreeMap::new(),
        cost_prompt_tokens: 0,
        cost_completion_tokens: 0,
        model_fingerprint: String::new(),
        fingerprint_model: String::new(),
        fingerprint_system: String::new(),
        fingerprint_family: String::new(),
        fingerprint_family_source: String::new(),
        fingerprint_provider: String::new(),
        fingerprint_at: 0,
        warned_overhead: false,
        system_prompt: String::new(),
        tools: Vec::new(),
        tool_epoch: 0,
        usage_recent: Vec::new(),
        turns: 0,
        perm,
        sandbox_mode,
        sandbox_network,
        allow: Vec::new(),
        allow_cmd: Vec::new(),
        approval_epoch: 0,
        plan: Vec::new(),
        goal: String::new(),
        user_name: String::new(),
        agent_name: String::new(),
        parent_session: String::new(),
        agent_role: default_agent_role(),
        task_summary: String::new(),
    };
    meta.provider_id = provider
        .filter(|id| !id.is_empty())
        .or(cfg.active_id)
        .unwrap_or_default();
    if let Some(p) = cfg.providers.iter().find(|p| p.id == meta.provider_id) {
        meta.model = p.model.clone();
        meta.reasoning_effort = p.reasoning_effort.clone();
    }

    // Publish once, with all identity and permission fields initialized. No
    // second write can undo a change made immediately after creation.
    let path = session_meta(app, &meta.id)?;
    let events = session_jsonl(app, &meta.id)?;
    let publish = |new: &SessionMeta| {
        std::fs::File::create(&events).map_err(|e| e.to_string())?;
        write_json(&path, new)
    };
    if let Some(child) = child {
        let parent_path = session_meta(app, child.parent)?;
        with_live_session(&parent_path, || {
            let parent = read_meta(&parent_path, child.parent)
                .filter(|m| m.id == child.parent && m.perm != "read")
                .ok_or("父会话已不可用或已改为只读")?;
            meta.perm = parent.perm;
            meta.sandbox_mode = parent.sandbox_mode;
            meta.sandbox_network = parent.sandbox_network;
            meta.reasoning_effort = parent.reasoning_effort;
            meta.allow = parent.allow;
            meta.allow_cmd = parent.allow_cmd;
            if !parent.workspace.trim().is_empty() {
                meta.workspace = parent.workspace;
            }
            meta.parent_session = parent.id;
            meta.agent_role = child.role;
            meta.task_summary = child.summary;
            publish(&meta)
        })?;
    } else {
        with_session_lock(&path, || publish(&meta))?;
    }
    Ok(meta)
}

mod changes;
pub(super) use changes::{
    session_edit, session_grant, session_set_permission, session_set_sandbox,
};

pub fn session_meta_of(app: &AppHandle, id: &str) -> Option<SessionMeta> {
    let path = session_meta(app, id).ok()?;
    read_meta(&path, id)
}

fn read_meta(path: &Path, id: &str) -> Option<SessionMeta> {
    let mut meta: SessionMeta = read_json(path)?;
    if meta.id.is_empty() { meta.id = id.to_string(); }
    Some(meta)
}

pub fn session_touch(app: &AppHandle, id: &str) -> Option<SessionMeta> {
    // A "turn" follows user messages, not model/tool round-trips. Counting the
    // event stream also keeps queued supplements and legacy sessions correct.
    let turns = session_read(app, id)
        .iter()
        .filter(|event| matches!(event, Event::User { .. }))
        .count() as u32;
    touch_meta(&session_meta(app, id).ok()?, id, turns)
}

fn touch_meta(path: &Path, id: &str, turns: u32) -> Option<SessionMeta> {
    // Re-read after counting, under the same lock as delete. A stale turn
    // cannot recreate metadata or undo a rename that finished meanwhile.
    with_session_lock(path, || {
        let mut meta = read_meta(path, id)?;
        meta.updated = now_ms();
        meta.turns = turns;
        write_json(path, &meta).ok()?;
        Some(meta)
    })
}

/// 逐行追加事件。上次崩溃若留下无换行的尾段，在其后补分隔符再写。
pub fn session_append(app: &AppHandle, id: &str, event: &Event) -> Result<(), String> {
    let path = session_jsonl(app, id)?;
    let mut public = event.clone().stamp();
    if let Event::ToolCall { name, args, .. } = &mut public {
        *args = super::redact::safe_args(name, args);
    }
    let mut line = serde_json::to_string(&public).map_err(|e| e.to_string())?;
    line.push('\n');
    append_line(&session_meta(app, id)?, &path, line.as_bytes())
}

fn append_line(meta: &Path, path: &Path, line: &[u8]) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    with_live_session(meta, || {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .append(true)
            .open(path)
            .map_err(|e| format!("打开会话文件失败: {e}"))?;
        let mut append = || -> std::io::Result<()> {
            if f.metadata()?.len() > 0 {
                let mut last = [0];
                f.seek(SeekFrom::End(-1))?;
                f.read_exact(&mut last)?;
                if last[0] != b'\n' {
                    // Isolate a damaged tail in place. A valid final record
                    // missing only the newline remains readable, too.
                    f.write_all(b"\n")?;
                }
            }
            f.write_all(line)?;
            f.flush()?;
            f.sync_data()
        };
        append().map_err(|e| format!("写会话 {} 失败: {e}", path.display()))
    })
}

/// history_search 也只读取脱敏后的事件，包含摘要之前的记录。
pub fn session_raw(app: &AppHandle, id: &str) -> String {
    session_read(app, id)
        .into_iter()
        .filter_map(|event| serde_json::to_string(&event).ok())
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn session_read(app: &AppHandle, id: &str) -> Vec<Event> {
    let Ok(path) = session_jsonl(app, id) else {
        return Vec::new();
    };
    read_events(&path)
}

fn read_events(path: &Path) -> Vec<Event> {
    let Ok(bytes) = std::fs::read(path) else {
        return Vec::new();
    };
    let mut events: Vec<Event> = bytes
        .split(|b| *b == b'\n')
        .filter_map(|line| serde_json::from_slice(line).ok())
        .collect();
    super::redact::history(&mut events);
    events
}

pub(super) fn session_snapshot(app: &AppHandle, id: &str) -> Result<serde_json::Value, String> {
    load_snapshot(&session_meta(app, id)?, id, || session_read(app, id))
}

fn load_snapshot(
    path: &Path,
    id: &str,
    read_events: impl FnOnce() -> Vec<Event>,
) -> Result<serde_json::Value, String> {
    if !path.is_file() {
        return Err("找不到这个会话".into());
    }
    // Let deletion proceed during the expensive history read and conversion.
    // Check again and attach fresh metadata only when the payload is ready.
    let mut snapshot = serde_json::json!({ "events": read_events() });
    with_live_session(path, || {
        let meta = read_meta(path, id).ok_or("找不到这个会话")?;
        snapshot["meta"] = serde_json::json!(meta);
        Ok(snapshot)
    })
}

pub fn session_delete(app: &AppHandle, id: &str) -> Result<(), String> {
    session_delete_with_cleanup(app, id, || {})
}

pub(super) fn session_delete_with_cleanup(
    app: &AppHandle,
    id: &str,
    on_removed: impl FnOnce(),
) -> Result<(), String> {
    remove_session_files(
        &session_meta(app, id)?,
        &session_jsonl(app, id)?,
        &session_tools_schema(app, id)?,
        on_removed,
    )
}

fn remove_session_files(
    meta: &Path,
    events: &Path,
    schema: &Path,
    on_removed: impl FnOnce(),
) -> Result<(), String> {
    fn remove(path: &Path, what: &str) -> Result<(), String> {
        match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除会话{what}失败: {e}")),
        }
    }
    // Metadata removal commits the deletion. Leave a failed session usable.
    // Never run link, terminal or task teardown while holding the file lock.
    let (events, schema) = with_session_lock(meta, || -> Result<_, String> {
        remove(meta, "元数据")?;
        Ok((remove(events, "记录"), remove(schema, "工具快照")))
    })?;
    on_removed();
    match (events, schema) {
        (Ok(()), Ok(())) => Ok(()),
        (Err(a), Err(b)) => Err(format!("会话已删除，{a}，{b}")),
        (Err(e), _) | (_, Err(e)) => Err(format!("会话已删除，{e}")),
    }
}

/// 压缩：**只追加**一条 summary 事件，标记"第 upto 条之前的内容已经被它顶替了"。
/// 原始事件一条都不删 —— 这跟 codex 的 rollout 一个意思：模型输入用摘要，
/// 但人（和 agent 自己用 history_search）还能翻到原文。
pub fn session_mark_summary(app: &AppHandle, id: &str, upto: usize, summary: &str) -> Result<(), String> {
    session_append(app, id, &Event::Summary { text: summary.to_string(), upto, ts: 0 })
}

/// 会话里"已经被摘要覆盖到第几条"（取最大值）
pub fn summary_upto(events: &[Event]) -> usize {
    events
        .iter()
        .filter_map(|e| match e {
            Event::Summary { upto, .. } => Some(*upto),
            _ => None,
        })
        .max()
        .unwrap_or(0)
}

/// 最后一条摘要的正文（拼起来：滚动摘要）
pub fn summary_text(events: &[Event]) -> Option<String> {
    let idx = events.iter().rposition(|e| matches!(e, Event::Summary { .. }))?;
    match &events[idx] {
        Event::Summary { text, .. } => Some(text.clone()),
        _ => None,
    }
}

// ── 工作区（像 Codex：工作区里装对话） ──────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    /// 这个工作区的根目录（agent 的文件工具都限制在里面）
    pub path: String,
    #[serde(default)]
    pub created: i64,
}

fn workspaces_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("workspaces.json"))
}

fn workspaces_at<T>(
    path: &Path,
    default_entry: impl FnOnce() -> Workspace,
    edit: impl FnOnce(&mut Vec<Workspace>) -> Result<T, String>,
) -> Result<T, String> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "工作区配置锁不可用")?;
    let invalid = || format!("{} 工作区配置格式错误，已保留原文件", path.display());
    let original = match crate::atomic_file::read_json::<serde_json::Value>(path)? {
        None => None,
        Some(value) => {
            let items = value.as_array().ok_or_else(invalid)?;
            if items.is_empty() || !items.iter().all(serde_json::Value::is_object) {
                return Err(invalid());
            }
            let list = serde_json::from_value::<Vec<Workspace>>(value).map_err(|_| invalid())?;
            if list
                .iter()
                .any(|w| w.id.trim().is_empty() || w.path.trim().is_empty())
            {
                return Err(invalid());
            }
            Some(list)
        }
    };
    // Do not initialize directories, migrate or touch session metadata
    // until the entire list has passed validation.
    let mut list = original.clone().unwrap_or_else(|| vec![default_entry()]);
    let result = edit(&mut list)?;
    if original.as_ref() != Some(&list) {
        write_json(path, &list)?;
    }
    Ok(result)
}

/// 默认工作区（就是 <app_data>/agent/workspace）
pub fn default_workspace_entry(app: &AppHandle) -> Workspace {
    let p = default_workspace(app);
    let _ = std::fs::create_dir_all(&p);
    Workspace {
        id: "default".into(),
        name: "默认工作区".into(),
        path: p.to_string_lossy().to_string(),
        created: now_ms(),
    }
}

/// 从 serial tool 改名成 KDock 时留下的历史遗留：默认工作区还指在旧的数据目录
/// （`%APPDATA%\com.kyin.serialtool\agent\workspace`）里。
/// 只迁移"确实是老的默认工作区"这一种（路径里带旧 app id、尾巴正好是 `agent\workspace`），
/// 用户自己挑的目录一律不动；旧目录里的文件**复制**过来，不删原件。
fn migrate_legacy_default_workspace(app: &AppHandle, list: &mut [Workspace]) {
    let newp = default_workspace(app);
    let news = newp.to_string_lossy().to_string();
    let mut moved: Vec<std::path::PathBuf> = Vec::new();
    let mut changed = false;
    for w in list.iter_mut() {
        if w.path == news {
            continue;
        }
        let low = w.path.to_lowercase();
        let is_legacy = low.contains("serialtool")
            && (low.ends_with("\\agent\\workspace") || low.ends_with("/agent/workspace"));
        if !is_legacy {
            continue;
        }
        moved.push(std::path::PathBuf::from(&w.path));
        w.path = news.clone();
        changed = true;
    }
    if !changed {
        return;
    }
    let _ = std::fs::create_dir_all(&newp);
    for old in &moved {
        copy_tree(old, &newp);
    }
    // 会话里记的工作区路径也一起换过来（不然 agent 还往旧目录里写）
    for m in sessions_list(app) {
        let hit = moved.iter().any(|o| o.to_string_lossy() == m.workspace.as_str());
        if !hit {
            continue;
        }
        let _ = session_edit(app, &m.id, |live| {
            if live.workspace == m.workspace {
                live.workspace = news.clone();
                if live.ws.is_empty() {
                    live.ws = list
                        .first()
                        .map(|w| w.id.clone())
                        .unwrap_or_else(|| "default".into());
                }
            }
            Ok(())
        });
    }
}

/// 尽力而为地把一个目录树复制过去（同名文件已存在就跳过，绝不覆盖、绝不删除）
fn copy_tree(from: &std::path::Path, to: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(from) else { return };
    for e in rd.flatten() {
        let src = e.path();
        let Some(name) = src.file_name() else { continue };
        let dst = to.join(name);
        if src.is_dir() {
            if std::fs::create_dir_all(&dst).is_ok() {
                copy_tree(&src, &dst);
            }
        } else if !dst.exists() {
            let _ = std::fs::copy(&src, &dst);
        }
    }
}

/// 只有文件缺失时才创建默认工作区。坏档不能触发旧目录迁移或重挂会话。
pub fn ensure_workspaces(app: &AppHandle) -> Result<Vec<Workspace>, String> {
    edit_workspaces(app, |list| Ok(list.clone()))
}

pub fn edit_workspaces<T>(
    app: &AppHandle,
    edit: impl FnOnce(&mut Vec<Workspace>) -> Result<T, String>,
) -> Result<T, String> {
    workspaces_at(
        &workspaces_path(app)?,
        || default_workspace_entry(app),
        |list| {
            migrate_legacy_default_workspace(app, list);
            attach_unassigned_sessions(app, list)?;
            edit(list)
        },
    )
}

fn attach_unassigned_sessions(app: &AppHandle, list: &[Workspace]) -> Result<(), String> {
    for m in sessions_list(app) {
        if !m.ws.is_empty() {
            continue;
        }
        session_edit(app, &m.id, |live| {
            if live.ws.is_empty() {
                let target = list
                    .iter()
                    .find(|w| !live.workspace.is_empty() && w.path == live.workspace)
                    .unwrap_or(&list[0]);
                live.ws = target.id.clone();
                if live.workspace.trim().is_empty() {
                    live.workspace = target.path.clone();
                }
            }
            Ok(())
        })?;
    }
    Ok(())
}

pub fn new_workspace(path: &str, name: &str) -> Workspace {
    let ts = now_ms();
    let p = PathBuf::from(path);
    let fallback = p
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "工作区".into());
    Workspace {
        id: format!("w{ts}"),
        name: if name.trim().is_empty() { fallback } else { name.trim().to_string() },
        path: path.to_string(),
        created: ts,
    }
}

// ── 技能（一份 SKILL.md 一个技能，跟 Codex 一个路子） ───────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SkillInfo {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub path: String,
    pub size: u64,
    pub enabled: bool,
    /// scope 来自实际目录，声明的 scope 不参与权限或优先级判断。
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub source: String,
    #[serde(default, rename = "declaredScope")]
    pub declared_scope: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub triggers: Vec<String>,
}

mod frontmatter;
mod skills;
pub(crate) use frontmatter::parse_frontmatter;
pub use skills::{
    effective as skills_effective, read_scoped as skill_read_scoped, skill_create, skill_delete_in,
    skill_read_in, skill_set_enabled, skill_update, skill_write_in, skills_index, skills_index_for,
    skills_list, workspace_skills,
};
use skills::{ensure_workspace_skill_dir, skill_dir_of};
#[cfg(test)]
use skills::{resolve_skill_dir, skill_read_error_text};

pub fn skills_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("skills"))
}

/// 停用的技能放这儿：目录位置本身就是"开关状态"，比在文件里记一个标记更直观
fn skills_off_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("skills-off"))
}

pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if c.is_ascii_alphanumeric() { out.push(c.to_ascii_lowercase()); }
        else if c == '-' || c == '_' || c == ' ' || c == '.' { out.push('-'); }
        else if !c.is_ascii() { out.push(c); }   // 中文技能名也允许
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() { "skill".into() } else { out }
}

/// 技能列表缓存：(目录指纹, 列表)
static SKILLS_CACHE: std::sync::LazyLock<std::sync::Mutex<Option<(String, Vec<SkillInfo>)>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(None));

// ── 常驻技能（每轮把正文注入系统提示的技能）──────────────────────────
// 技能正文平时是"按需读"：系统提示里只有一行索引（见 skills_index），正文要模型自己 skill_read。
// 这对"身份 / 口吻 / 说话规则"这类技能不够用 —— 问"你是谁"时没有任何线索提示它去读，读了也会
// 随轮次被 trim、被摘要挤掉。所以单独记一份"常驻"清单：勾上的技能，正文每轮拼进系统提示
// （系统提示永远不被裁剪和压缩，人格才能一直生效）。
// 三个"不动"：不动 SKILL.md（用户的原始技能一个字不用改）、不动 skills/ 目录结构（enabled 照旧）、
// 不动系统提示里那句通用角色描述（优先级由注入段自己声明）。
//
// 存成一串 slug 的 JSON 数组，**写之前排序去重**：系统提示是要吃前缀缓存的，顺序一变前缀就废。
#[allow(dead_code)]
pub const SKILLS_ALWAYS_LIMIT: usize = 16 * 1024;

fn skills_always_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(agent_dir(app)?.join("skills-always.json"))
}

/// 给迁移用：老「常驻技能」清单文件的路径（已经不参与系统提示了）
pub fn skills_always_path_pub(app: &AppHandle) -> Option<std::path::PathBuf> {
    skills_always_path(app).ok()
}

/// 常驻技能的 slug 清单（没文件 / 文件坏了都当"没有"）。排序去重，读的是纯文件，好测。
fn skills_always_read(path: &std::path::Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return Vec::new() };
    let mut out: Vec<String> = v
        .as_array()
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    out.sort();
    out.dedup();
    out
}

#[allow(dead_code)]
fn skills_always_write_to(path: &std::path::Path, slugs: &[String]) -> Result<(), String> {
    let mut v: Vec<String> = slugs.to_vec();
    v.sort();
    v.dedup();
    write_json(path, &v)
}

pub fn skills_always(app: &AppHandle) -> Vec<String> {
    match skills_always_path(app) {
        Ok(p) => skills_always_read(&p),
        Err(_) => Vec::new(),
    }
}

/// 从本机导入一个技能：给 `SKILL.md` 的路径，或者"装着 SKILL.md 的目录"
pub fn skill_import(app: &AppHandle, src: &str) -> Result<String, String> {
    let p = PathBuf::from(src.trim());
    let (md, folder) = if p.is_dir() {
        (p.join("SKILL.md"), p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "skill".into()))
    } else {
        let name = p
            .parent()
            .and_then(|d| d.file_name())
            .map(|s| s.to_string_lossy().to_string())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "skill".into()));
        (p.clone(), name)
    };
    let text = skills::read_text(&md)?;
    if frontmatter::parse(&text).0.fields.is_empty() {
        return Err("这个文件不像 SKILL.md（缺少 frontmatter）".into());
    }
    let (fm, _) = parse_frontmatter(&text);
    let slug = slugify(fm.get("name").cloned().unwrap_or(folder).as_str());
    let target = skill_dir_of(app, &slug)?;
    if p.is_dir() {
        let refs = skills::child(&p, "references")?;
        if refs.is_dir() {
            let dest = skills::child(&target, "references")?;
            if dest.exists() {
                return Err("已存在参考目录，未覆盖原技能".into());
            }
            copy_dir(&refs, &dest)?;
        }
    }
    skills::save(&target, &text)
}

/* ── 指导文件（AGENTS.md）："一直在场"的规则/人格走这里，而不是靠技能常驻 ─────────
   这是照 Codex 的分工来的：AGENTS.md 是**持久的、每轮都在**的项目/个人约定，
   技能（SKILL.md）是**按需读**的可复用流程。以前 KDock 用"常驻技能"把人格塞进系统提示，
   那是拿技能当指导文件用；现在把这条归位 —— 人格/身份/口吻写全局指导或工作区 AGENTS.md。 */

/// 全局指导：`agent/AGENTS.md`（个人级，一直在场）
pub fn global_guidance_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("AGENTS.md"))
}

/* ── 大工具结果的落盘（tool-output/）──────────────────────────────────────
   照 opencode 的做法：超过内联上限的工具结果**只截一段进上下文**，全文写到
   `agent/tool-output/` 下的文件里，并在结果里给出路径 —— 模型要看全量就用
   output_read 读那段文件。好处是"上下文里永远是小的"（Δ 小 → 缓存命中率高），
   信息又没丢。文件 7 天后自动清理（跟 opencode 的 RETENTION 一致）。 */

mod output;
pub use output::tool_output_read;
pub const TOOL_OUTPUT_KEEP_DAYS: u64 = 7;

pub fn tool_output_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = match crate::configured_output_subdir(app, "agent-tool-output") {
        Some(dir) => dir,
        None => agent_dir(app)?.join("tool-output"),
    };
    std::fs::create_dir_all(&d).map_err(|e| format!("建 {} 失败: {e}", d.display()))?;
    Ok(d)
}

/// 把全文写进去，返回路径。顺手清掉过期文件（只在写的时候清，够用了，不用后台任务）。
pub fn tool_output_write(
    app: &AppHandle,
    sid: &str,
    tool: &str,
    text: &str,
) -> Result<String, String> {
    let dir = tool_output_dir(app)?;
    let prefix = format!(
        "{}{}_{}_",
        output::prefix(sid)?,
        now_ms(),
        slugify(tool).chars().take(24).collect::<String>()
    );
    let mut file = tempfile::Builder::new()
        .prefix(&prefix)
        .suffix(".txt")
        .tempfile_in(&dir)
        .map_err(|e| e.to_string())?;
    file.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
    let (_, path) = file.keep().map_err(|e| e.to_string())?;
    let cutoff = now_ms() - (TOOL_OUTPUT_KEEP_DAYS as i64) * 86_400_000;
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("tool_") || !name.ends_with(".txt") {
                continue;
            }
            let old = std::fs::metadata(&p)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| (d.as_millis() as i64) < cutoff)
                .unwrap_or(false);
            if old {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
    Ok(path.to_string_lossy().to_string())
}

/* ── 工具清单开关：`agent/tools-off.json`（一串工具名）────────────────────────
   工具定义在请求的**最前面**，内容是十几个 KB 的大头。关掉用不上的工具能省 token，
   但**中途改会让整个前缀（含全部历史）作废** —— 所以开关按会话冻结：改了下一个新会话生效。 */

fn tools_off_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("tools-off.json"))
}

pub fn tools_off(app: &AppHandle) -> Vec<String> {
    let mut v: Vec<String> = tools_off_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    v.sort();
    v.dedup();
    v
}

pub fn tools_off_set(app: &AppHandle, name: &str, off: bool) -> Result<(), String> {
    tools_off_set_many(app, &[name.to_string()], off)
}

pub fn tools_off_set_many(app: &AppHandle, names: &[String], off: bool) -> Result<(), String> {
    let p = tools_off_path(app)?;
    let mut cur: Vec<String> = crate::atomic_file::read_json(&p)?.unwrap_or_default();
    for name in names {
        if off {
            if !cur.contains(name) {
                cur.push(name.clone());
            }
        } else {
            cur.retain(|x| x != name);
        }
    }
    cur.sort();
    cur.dedup();
    write_json(&p, &cur)
}

pub fn read_global_guidance(app: &AppHandle) -> String {
    global_guidance_path(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default()
}

pub fn write_global_guidance(app: &AppHandle, text: &str) -> Result<String, String> {
    let p = global_guidance_path(app)?;
    crate::atomic_file::write(&p, text.as_bytes())?;
    Ok(p.to_string_lossy().to_string())
}

/// 工作区指导：`<工作区>/AGENTS.md`
pub fn read_workspace_guidance(ws: &std::path::Path) -> String {
    std::fs::read_to_string(ws.join("AGENTS.md")).unwrap_or_default()
}

/* ── 技能归档（skill-archive/）：工作区技能的唯一备份 ──────────────────────
   为什么另开一个目录、不塞进 skills-off/：
     · skills_list() 会扫 skills/ 和 skills-off/ —— 放进去就会以"停用的全局技能"
       出现在全局列表里（还可能被误启用）。"全局停用"和"已下放到项目"是两回事。
     · 归档要额外记住"属于哪个工作区"，skills-off/ 那种"目录即状态"装不下。
     · 缓存页可以把归档单列一项，删除/还原都清楚。 */

pub fn skill_archive_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("skill-archive"))
}

mod archive;
pub use archive::{archive_delete, archive_list, archive_restore, archive_skill, ArchiveInfo};

fn copy_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fn copy(src: &Path, dst: &Path, depth: u32, budget: &mut (usize, u64)) -> Result<(), String> {
        if depth > 32 {
            return Err("技能目录嵌套过深".into());
        }
        skills::no_link(src)?;
        std::fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let p = entry.path();
            skills::no_link(&p)?;
            budget.0 = budget.0.checked_sub(1).ok_or("技能目录超过 4096 项")?;
            let to = dst.join(entry.file_name());
            if p.is_dir() {
                copy(&p, &to, depth + 1, budget)?;
            } else {
                let size = p.metadata().map_err(|e| e.to_string())?.len();
                budget.1 = budget.1.checked_sub(size).ok_or("技能目录超过 128 MiB")?;
                std::fs::copy(&p, &to).map_err(|e| format!("拷 {} 失败: {e}", p.display()))?;
            }
        }
        Ok(())
    }
    let parent = dst.parent().ok_or("缺少目标目录")?;
    skills::no_link(parent)?;
    skills::no_link(dst)?;
    if dst.exists() {
        return Err("已存在同名目录，未覆盖".into());
    }
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
    let stage = tmp.path().join("copy");
    if tmp
        .path()
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(src.canonicalize().map_err(|e| e.to_string())?)
    {
        return Err("不能复制到技能自身目录".into());
    }
    copy(src, &stage, 0, &mut (4096, 128 * 1024 * 1024))?;
    std::fs::rename(stage, dst).map_err(|e| e.to_string())
}

/// 把全局技能"转为工作区专属"：复制到 <工作区>/.kdock/skills/ + 归档一份备份 + 从全局移除。
/// 反向的"提升为全局"用 archive_restore(scope="global") 就够了。
pub fn skill_convert_to_workspace(app: &AppHandle, slug: &str, workspace: &str) -> Result<String, String> {
    if workspace.trim().is_empty() {
        return Err("要指定一个工作区".into());
    }
    let ws = PathBuf::from(workspace);
    std::fs::create_dir_all(&ws).map_err(|e| format!("建工作区失败: {e}"))?;
    let src = skill_dir_of(app, slug)?;
    if !skills::child(&src, "SKILL.md")?.is_file() {
        return Err(format!("没有这个技能：{slug}"));
    }
    if skills::project_dir(&ws, slug)?.is_some() {
        return Err("工作区已有同名技能".into());
    }
    let dst = skills::child(&ensure_workspace_skill_dir(&ws)?, slug)?;
    let backup = archive_skill(app, &src, workspace, "global")?;
    copy_dir(&src, &dst)?;
    if src.starts_with(skills_off_dir(app)?) {
        skills::skill_set_enabled(app, slug, false, "workspace", Some(&ws))?;
    }
    std::fs::remove_dir_all(&src).map_err(|e| format!("移除原技能失败: {e}"))?;
    Ok(format!("{}（备份在 {}）", dst.to_string_lossy(), backup))
}

fn migrated_always_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("skills-always.json.migrated"))
}

/// 用停用技能的原始正文精确移除旧迁移段。
/// 正文里可能自己就有 `## 1.` 这种标题，不能按“下一个 ##”粗暴截断。
fn remove_migrated_body(text: &str, slug: &str, body: &str) -> String {
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.as_str();
    let body = body.trim();
    let body = body.replace("\r\n", "\n").replace('\r', "\n");
    let body = body.as_str();
    if body.is_empty() {
        return text.to_string();
    }
    let with_heading = format!("## {slug}\n{body}");
    let mut joined = if text.contains(&with_heading) {
        text.replace(&with_heading, "")
    } else if text.contains(body) {
        // 兼容已经删过 slug 标题、但正文仍在的中间版本。
        text.replace(body, "")
    } else if let Some(pos) = body.find("\n## ") {
        // 兼容更早的中间版本：slug 标题和正文开头被误删，只剩正文里的后半段。
        let tail = &body[pos + 1..];
        if text.contains(tail) {
            text.replace(tail, "")
        } else {
            text.to_string()
        }
    } else {
        text.to_string()
    };
    while joined.contains("\n\n\n") {
        joined = joined.replace("\n\n\n", "\n\n");
    }
    if joined.trim() == "# 全局指导（从常驻技能迁移而来）" {
        String::new()
    } else {
        joined.trim().to_string()
    }
}

/// 清理旧版“常驻技能 → AGENTS.md”迁移留下的已停用技能正文。
/// 只处理迁移清单里记录过的 slug，不动用户手写的其它章节。
pub fn prune_disabled_migrated_guidance(app: &AppHandle) -> Result<usize, String> {
    let migrated = migrated_always_path(app)?;
    let slugs = skills_always_read(&migrated);
    if slugs.is_empty() {
        return Ok(0);
    }
    let enabled = skills_dir(app)?;
    let mut text = read_global_guidance(app);
    if text.trim().is_empty() {
        return Ok(0);
    }
    let mut removed = 0;
    for slug in slugs {
        if enabled.join(slugify(&slug)).is_dir() {
            continue;
        }
        let md = skills_off_dir(app)?.join(slugify(&slug)).join("SKILL.md");
        let Ok(source) = skills::read_text(&md) else {
            continue;
        };
        let (_, body) = parse_frontmatter(&source);
        let next = remove_migrated_body(&text, &slug, &body);
        if next != text {
            text = next;
            removed += 1;
        }
    }
    if removed > 0 {
        write_global_guidance(app, &text)?;
    }
    Ok(removed)
}

// ── 工作区 ──────────────────────────────────────────────────────────

pub fn default_workspace(app: &AppHandle) -> PathBuf {
    agent_dir(app).map(|d| d.join("workspace")).unwrap_or_else(|_| PathBuf::from("."))
}

/// 把相对路径钉在工作区内（拒绝绝对路径、`..` 逃逸以及符号链接/联接点越界）—— 文件工具的守门人
pub fn resolve_in_workspace(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim().replace('\\', "/");
    if rel.starts_with('/') || rel.contains(':') {
        return Err("只接受工作区内的相对路径".into());
    }
    let mut out = root.to_path_buf();
    for part in rel.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err("路径里不允许 ..".into()),
            other => out.push(other),
        }
    }
    // 防符号链接 / NTFS Junction 逃逸：校验最近已存在祖先目录的规范路径仍在工作区内。
    if let Ok(canon_root) = root.canonicalize() {
        let mut probe = out.as_path();
        while !probe.exists() {
            match probe.parent() {
                Some(parent) => probe = parent,
                None => break,
            }
        }
        if let Ok(canon_probe) = probe.canonicalize() {
            if !canon_probe.starts_with(&canon_root) {
                return Err("路径通过符号链接或目录联接跳出了工作区".into());
            }
        }
    }
    Ok(out)
}

/// Workspace tools keep their normal boundary. In trusted mode an explicit
/// absolute path may leave the workspace; relative `..` escapes stay rejected
/// so a typo cannot silently widen a relative path.
pub fn resolve_tool_path(
    root: &Path,
    requested: &str,
    allow_outside: bool,
) -> Result<PathBuf, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("路径不能为空".into());
    }
    let path = PathBuf::from(requested);
    if allow_outside && path.is_absolute() {
        return Ok(path);
    }
    resolve_in_workspace(root, requested)
}

/// Read-only file tools may inspect an absolute path anywhere the KDock process
/// can read. Relative paths keep the workspace boundary, and every mutating
/// workspace-mode tool continues to use `resolve_tool_path`.
pub fn resolve_read_path(root: &Path, requested: &str) -> Result<PathBuf, String> {
    let requested = requested.trim();
    if requested.is_empty() {
        return Err("路径不能为空".into());
    }
    let path = PathBuf::from(requested);
    if path.is_absolute() {
        return path
            .canonicalize()
            .map_err(|e| format!("读取路径不存在或不可访问: {requested}: {e}"));
    }
    resolve_in_workspace(root, requested)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_config_guard(
        name: &str,
        malformed: &[&str],
        valid: &str,
        attempt: impl Fn(&Path, &Path) -> Result<(), String>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(name);
        let (session, _, _) = test_session(dir.path());
        let before = std::fs::read(&session).unwrap();
        for text in malformed {
            std::fs::write(&path, text).unwrap();
            let error = attempt(&path, &session).unwrap_err();
            assert!(error.contains(name));
            assert_eq!(std::fs::read(&path).unwrap(), text.as_bytes());
            assert_eq!(std::fs::read(&session).unwrap(), before);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            std::fs::write(&path, valid).unwrap();
            let held = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&path)
                .unwrap();
            assert!(attempt(&path, &session).is_err());
            drop(held);
            assert_eq!(std::fs::read(&path).unwrap(), valid.as_bytes());
            assert_eq!(std::fs::read(&session).unwrap(), before);
        }
        #[cfg(not(windows))]
        let _ = valid;
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(attempt(&path, &session).is_err());
        assert_eq!(std::fs::read(&session).unwrap(), before);
        assert!(path.is_dir());
    }

    #[test]
    fn broken_workspaces_stop_before_defaults_migration_and_session_writes() {
        let old = r#"{"id":"default","name":"old","path":"serialtool/agent/workspace"}"#;
        let valid = format!("[{old}]");
        let mixed = format!("[{old},false]");
        assert_config_guard(
            "workspaces.json",
            &[
                "[",
                "{}",
                "null",
                "[]",
                "[{}]",
                &mixed,
                r#"[["default","name","path",1]]"#,
            ],
            &valid,
            |path, session| {
                workspaces_at(
                    path,
                    || panic!("present file must never initialize defaults"),
                    |list| {
                        std::fs::write(session, b"migrated").unwrap();
                        list.clear();
                        Ok(())
                    },
                )
            },
        );
    }

    #[test]
    fn broken_providers_block_insert_delete_and_related_writes() {
        for insert in [true, false] {
            assert_config_guard(
                "providers.json",
                &[
                    "{",
                    "null",
                    "{}",
                    "[]",
                    r#"{"providers":false}"#,
                    r#"{"providers":[{"id":"partial"}]}"#,
                    r#"{"active_id":1,"providers":[]}"#,
                ],
                r#"{"providers":[]}"#,
                |path, session| {
                    providers_at(path, |cfg| {
                        std::fs::write(session, b"changed").unwrap();
                        if insert {
                            cfg.providers.push(example_provider());
                        } else {
                            cfg.providers.clear();
                        }
                        Ok(true)
                    })?;
                    Ok(())
                },
            );
        }
    }

    fn example_provider() -> Provider {
        serde_json::from_value(serde_json::json!({
            "id":"local", "name":"Example","endpoint":"http://example.invalid","model":"test"
        }))
        .unwrap()
    }

    #[test]
    fn absent_configs_initialize_once_and_valid_updates_survive_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let workspaces = dir.path().join("workspaces.json");
        let providers = dir.path().join("providers.json");
        let first = workspaces_at(
            &workspaces,
            || Workspace {
                id: "default".into(),
                name: "workspace".into(),
                path: "project".into(),
                created: 1,
            },
            |list| Ok(list.clone()),
        )
        .unwrap();
        assert_eq!(first[0].id, "default");
        let second = workspaces_at(
            &workspaces,
            || panic!("already initialized"),
            |list| Ok(list.clone()),
        )
        .unwrap();
        assert_eq!(first, second);
        let (empty, _) = providers_at(&providers, |_| Ok(false)).unwrap();
        assert!(empty.providers.is_empty());
        providers_at(&providers, |cfg| {
            cfg.providers.push(example_provider());
            cfg.active_id = Some("local".into());
            Ok(true)
        })
        .unwrap();
        let (saved, _) = providers_at(&providers, |_| Ok(false)).unwrap();
        assert_eq!(saved.providers[0].id, "local");
        assert_eq!(saved.active_id.as_deref(), Some("local"));
        providers_at(&providers, |cfg| {
            cfg.providers.clear();
            cfg.active_id = None;
            Ok(true)
        })
        .unwrap();
        assert!(providers_at(&providers, |_| Ok(false))
            .unwrap()
            .0
            .providers
            .is_empty());
    }

    #[test]
    fn torn_jsonl_tail_isolated_on_reopen_without_losing_good_events() {
        let good = "{\"type\":\"user\",\"text\":\"之前\"}\n";
        let partial = "{\"type\":\"user\",\"text\":\"坏";
        let complete = "{\"type\":\"user\",\"text\":\"完整\"}";
        for (tail, count) in [
            (&partial.as_bytes()[..partial.len() - 1], 1),
            (b"{\"type\":".as_slice(), 1),
            (complete.as_bytes(), 2),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let (meta, path, _) = test_session(dir.path());
            let original = [good.as_bytes(), tail].concat();
            std::fs::write(&path, &original).unwrap();
            assert_eq!(read_events(&path).len(), count);
            append_line(&meta, &path, b"{\"type\":\"user\",\"text\":\"next\"}\n").unwrap();
            let events = read_events(&path);
            assert_eq!(events.len(), count + 1);
            assert!(matches!(&events[0],Event::User{text,..} if text == "之前"));
            assert!(matches!(&events[count],Event::User{text,..} if text == "next"));
            assert!(std::fs::read(&path).unwrap().starts_with(&original));
        }
    }

    #[test]
    fn secret_edits_preserve_bad_files_and_existing_entries() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("secrets.json");
        let add = |name: &str| {
            edit_secrets(&path, |file| {
                file.entries.insert(name.into(), "plain:QQ==".into());
                Ok(())
            })
        };
        add("one").unwrap();
        add("two").unwrap();
        assert_eq!(secrets_at(&path).unwrap().entries.len(), 2);
        for old in [
            "{",
            "{}",
            "[]",
            "[{}]",
            r#"{"entries":{"a":42}}"#,
            r#"{"entries":{"a":"unknown"}}"#,
            r#"{"entries":{"a":"dpapi:!!!!"}}"#,
        ] {
            std::fs::write(&path, old).unwrap();
            assert!(add("third").is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), old);
        }
    }

    fn test_session(dir: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let meta = dir.join("s.meta.json");
        let events = dir.join("s.jsonl");
        let schema = dir.join("s.tools.json");
        let value = serde_json::json!({"id":"s","title":"test","created":1,"updated":1});
        write_json(&meta, &value).unwrap();
        std::fs::write(&events, b"").unwrap();
        (meta, events, schema)
    }

    #[cfg(windows)]
    #[test]
    fn denied_meta_delete_preserves_live_session_until_retry() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (meta, events, schema) = test_session(dir.path());
        let state = crate::agent::AgentState::default();
        let remove = || remove_session_files(&meta, &events, &schema, || {
            state.link_close_session("s");
        });
        // Allow reads and writes while withholding FILE_SHARE_DELETE.
        let held = std::fs::OpenOptions::new().read(true).share_mode(3).open(&meta).unwrap();
        assert!(remove().unwrap_err().contains("元数据"));
        assert!(state.link_for("s").is_ok());
        append_line(&meta, &events, b"{}\n").unwrap();
        assert!(load_snapshot(&meta, "s", Vec::new).is_ok());
        drop(held);
        remove().unwrap();
        assert!(state.link_for("s").is_err());
        assert!(!meta.exists() && !events.exists());
    }

    #[test]
    fn partial_delete_runs_cleanup_and_reports_both_file_errors() {
        let dir = tempfile::tempdir().unwrap();
        let (meta, events, schema) = test_session(dir.path());
        std::fs::remove_file(&events).unwrap();
        std::fs::create_dir(&events).unwrap();
        std::fs::create_dir(&schema).unwrap();
        let mut closed = false;
        let error = remove_session_files(&meta, &events, &schema, || closed = true).unwrap_err();
        assert!(!meta.exists() && closed);
        assert!(error.contains("会话已删除"));
        assert!(error.contains("记录") && error.contains("工具快照"));
    }

    #[test]
    fn deletion_during_history_read_never_returns_a_stale_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let (meta, events, schema) = test_session(dir.path());
        let result = load_snapshot(&meta, "s", || {
            // Delete exactly between the initial check and payload publication.
            remove_session_files(&meta, &events, &schema, || {}).unwrap();
            Vec::new()
        });
        assert_eq!(result.unwrap_err(), "会话已删除");
    }

    #[test]
    fn delayed_touch_append_and_metadata_update_cannot_recreate_deleted_files() {
        let dir = tempfile::tempdir().unwrap();
        let (meta, events, schema) = test_session(dir.path());
        let before = touch_meta(&meta, "s", 1).unwrap();
        assert_eq!(before.turns, 1);
        std::thread::scope(|scope| {
            // Pause the old turn after reading the history, before writing.
            let (resume, paused) = std::sync::mpsc::channel();
            let path = &meta;
            let log = &events;
            let writer = scope.spawn(move || {
                paused.recv().unwrap();
                assert!(touch_meta(path, "s", 2).is_none());
                assert!(append_line(path, log, b"late\n").is_err());
                assert!(with_live_session(path, || write_json(path, &before)).is_err());
            });
            remove_session_files(&meta, &events, &schema, || {}).unwrap();
            resume.send(()).unwrap();
            writer.join().unwrap();
        });
        assert!(!meta.exists() && !events.exists() && !schema.exists());
    }

    #[test]
    fn delete_waits_for_an_in_flight_session_write() {
        let dir = tempfile::tempdir().unwrap();
        let (meta, events, schema) = test_session(dir.path());
        std::thread::scope(|scope| {
            let (opened, start) = std::sync::mpsc::channel();
            let path = &meta;
            let log = &events;
            let writer = scope.spawn(move || {
                with_live_session(path, || {
                    opened.send(()).unwrap();
                    std::fs::write(log, b"in flight\n").map_err(|e| e.to_string())
                }).unwrap()
            });
            start.recv().unwrap();
            remove_session_files(&meta, &events, &schema, || {}).unwrap();
            writer.join().unwrap();
        });
        assert!(!meta.exists() && !events.exists());
    }

    #[test]
    fn session_delete_is_idempotent_and_reports_partial_failures() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("test.meta.json");
        let events = dir.path().join("test.jsonl");
        let schema = dir.path().join("test.tools.json");
        let cleanups = std::cell::Cell::new(0);
        let remove = || remove_session_files(&meta, &events, &schema, || {
            cleanups.set(cleanups.get() + 1);
        });
        std::fs::create_dir(&meta).unwrap(); // deterministic remove_file error
        std::fs::write(&events, b"history").unwrap();
        assert!(remove().unwrap_err().contains("元数据"));
        assert_eq!(cleanups.get(), 0);
        assert_eq!(std::fs::read(&events).unwrap(), b"history");
        std::fs::remove_dir(&meta).unwrap();
        std::fs::write(&meta, b"{}").unwrap();
        std::fs::create_dir(&schema).unwrap();
        assert!(remove().unwrap_err().contains("工具快照"));
        assert_eq!(cleanups.get(), 1);
        assert!(!meta.exists() && !events.exists());
        std::fs::remove_dir(&schema).unwrap();
        std::fs::create_dir(&events).unwrap();
        std::fs::write(&schema, b"[]").unwrap();
        assert!(remove().unwrap_err().contains("记录"));
        assert!(!schema.exists());
        std::fs::remove_dir(&events).unwrap();
        remove().unwrap();
    }

    #[test]
    fn session_ids_are_unique_within_the_same_millisecond() {
        let ids: std::collections::HashSet<String> =
            (0..1000).map(|_| make_session_id(1_800_000_000_000)).collect();
        assert_eq!(ids.len(), 1000);
    }

    #[test]
    fn legacy_reserve_output_migrates_to_max_output_tokens() {
        let mut p: Provider = serde_json::from_value(serde_json::json!({
            "id": "legacy",
            "name": "legacy",
            "endpoint": "https://example.com/v1",
            "model": "m",
            "context_window": 1_000_000,
            "reserve_output": 1_000_000
        }))
        .unwrap();
        assert_eq!(p.max_output_tokens, 1_000_000);
        p.normalize_limits();
        assert_eq!(p.max_output_tokens, MAX_OUTPUT_TOKENS);
        assert_eq!(p.input_budget(), 1_000_000 - MAX_OUTPUT_TOKENS);
    }

    #[test]
    fn legacy_amd_free_profiles_are_removed_and_active_falls_back() {
        let provider = |id: &str, name: &str| -> Provider {
            serde_json::from_value(serde_json::json!({
                "id": id,
                "name": name,
                "endpoint": "https://example.com/v1",
                "model": "m"
            }))
            .unwrap()
        };
        let mut cfg = ProviderConfig {
            active_id: Some("amd-deepseek".into()),
            providers: vec![
                provider("amd-deepseek", "AMD 免费 · DeepSeek"),
                provider("custom", "My provider"),
                provider("amd-qwen", "AMD Free · Qwen"),
            ],
        };
        let removed = remove_legacy_free_providers(&mut cfg);
        assert_eq!(removed.len(), 2);
        assert_eq!(cfg.providers.len(), 1);
        assert_eq!(cfg.providers[0].id, "custom");
        assert_eq!(cfg.active_id.as_deref(), Some("custom"));
    }

    #[test]
    fn output_limit_never_eats_the_whole_context_window() {
        let mut p: Provider = serde_json::from_value(serde_json::json!({
            "id": "small",
            "name": "small",
            "endpoint": "https://example.com/v1",
            "model": "m",
            "context_window": 8192,
            "max_output_tokens": 65536
        }))
        .unwrap();
        p.normalize_limits();
        assert_eq!(p.context_window, 8192);
        assert_eq!(p.max_output_tokens, 4096);
        assert_eq!(p.input_budget(), 4096);
    }

    #[test]
    fn absolute_paths_are_readable_but_default_write_boundary_rejects_them() {
        let workspace = tmp_dir("read-scope-workspace");
        let outside = tmp_dir("read-scope-outside");
        let file = outside.join("outside.txt");
        std::fs::write(&file, "outside").unwrap();

        let absolute = file.to_string_lossy().to_string();
        assert_eq!(
            resolve_read_path(&workspace, &absolute).unwrap(),
            file.canonicalize().unwrap(),
            "absolute paths should be readable"
        );
        assert!(
            resolve_in_workspace(&workspace, &absolute).is_err(),
            "write tools must still reject absolute paths"
        );
        assert!(
            resolve_read_path(&workspace, "../outside.txt").is_err(),
            "relative workspace escapes should remain rejected"
        );

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn trusted_tools_can_use_absolute_paths_outside_workspace() {
        let workspace = tmp_dir("trusted-scope-workspace");
        let outside = tmp_dir("trusted-scope-outside");
        let file = outside.join("outside.txt");
        let absolute = file.to_string_lossy().to_string();

        assert!(
            resolve_tool_path(&workspace, &absolute, false).is_err(),
            "workspace mode must reject absolute paths"
        );
        assert_eq!(
            resolve_tool_path(&workspace, &absolute, true).unwrap(),
            file,
            "trusted mode should allow explicit absolute paths"
        );
        assert!(
            resolve_tool_path(&workspace, "../outside.txt", true).is_err(),
            "trusted mode must still reject relative path escapes"
        );

        let _ = std::fs::remove_dir_all(&workspace);
        let _ = std::fs::remove_dir_all(&outside);
    }

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kdock-store-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn always_list_round_trips_sorts_and_tolerates_garbage() {
        let d = tmp_dir("always");
        let p = d.join("skills-always.json");
        assert!(skills_always_read(&p).is_empty(), "没文件就该是空");
        skills_always_write_to(&p, &["b".into(), "a".into(), "a".into()]).unwrap();
        assert_eq!(skills_always_read(&p), vec!["a".to_string(), "b".to_string()], "要排序去重");
        std::fs::write(&p, "这不是 json").unwrap();
        assert!(skills_always_read(&p).is_empty(), "坏了当空，不能炸");
        std::fs::write(&p, r#"["a", 7, {"x":1}, null]"#).unwrap();
        assert_eq!(skills_always_read(&p), vec!["a".to_string()], "非字符串项跳过");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 两段索引：全局只有启用的进，工作区存在即进；顺序按 slug（前缀缓存要稳）
    #[test]
    fn workspace_skill_dir_is_created_with_gitignore() {
        let d = tmp_dir("wsskill");
        let dir = ensure_workspace_skill_dir(&d).unwrap();
        assert!(dir.is_dir(), "目录要由代码建出来");
        assert!(dir.join(".gitignore").exists(), "自带 .gitignore，别污染用户的仓库");
        // 放一个项目技能进去，能读出来、能按名字找到
        std::fs::create_dir_all(dir.join("proj-rules")).unwrap();
        std::fs::write(dir.join("proj-rules").join("SKILL.md"),
            "---\nname: proj-rules\ndescription: 本项目的规矩\n---\n正文").unwrap();
        let list = workspace_skills(&d);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].slug, "proj-rules");
        assert_eq!(list[0].scope, "workspace");
        assert!(list[0].enabled, "项目技能存在即生效");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// 停用技能不进索引，但用户明确点名时仍能按名字读到正文。
    #[test]
    fn disabled_skill_can_be_read_by_explicit_name_but_not_indexed() {
        let base = tmp_dir("skilloff");
        let enabled = base.join("skills");
        let disabled = base.join("skills-off");
        let ws = base.join("workspace");
        for d in [&enabled, &disabled, &ws] {
            std::fs::create_dir_all(d).unwrap();
        }
        // 同一个 slug 只存在于"停用"目录里
        std::fs::create_dir_all(disabled.join("secret")).unwrap();
        std::fs::write(disabled.join("secret").join("SKILL.md"), "停用的内容").unwrap();

        // 1) 按名读取会回退到停用目录
        let got = resolve_skill_dir(&ws, &enabled, &disabled, "secret").unwrap();
        assert_eq!(got, disabled.join("secret"), "按名读取应回退到 skills-off");
        assert_eq!(std::fs::read_to_string(got.join("SKILL.md")).unwrap(), "停用的内容");

        // 2) 启用的能正常解析
        std::fs::create_dir_all(enabled.join("active")).unwrap();
        std::fs::write(enabled.join("active").join("SKILL.md"), "启用的内容").unwrap();
        let got = resolve_skill_dir(&ws, &enabled, &disabled, "active").unwrap();
        assert_eq!(got, enabled.join("active"));

        // 3) 工作区技能优先于全局同名的
        let wsdir = ensure_workspace_skill_dir(&ws).unwrap().join("active");
        std::fs::create_dir_all(&wsdir).unwrap();
        std::fs::write(wsdir.join("SKILL.md"), "项目里的同名技能").unwrap();
        let got = resolve_skill_dir(&ws, &enabled, &disabled, "active").unwrap();
        assert_eq!(got, wsdir, "工作区技能要盖过全局的");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn missing_skill_message_points_to_list() {
        let missing = skill_read_error_text("no-such-skill");
        assert!(missing.contains("没有名为"), "要说清是不存在：{missing}");
        assert!(missing.contains("skill_list"), "要引导它去核对名字：{missing}");
    }

    #[test]
    fn migration_section_can_be_removed_without_touching_other_guidance() {
        let body = "## 1. 身份\n秘密正文\n\n## 2. 其它\n更多正文";
        let text = format!("# 全局指导（从常驻技能迁移而来）\n\n## kyin-identity\n{body}\n\n## keep\n用户手写\n");
        let got = remove_migrated_body(&text, "kyin-identity", body);
        assert!(!got.contains("秘密正文"));
        assert!(!got.contains("更多正文"));
        assert!(got.contains("## keep"));
        assert!(got.contains("用户手写"));

        // 中间版本曾只删掉第一段，只剩 `## 1.` 之后的正文。
        let broken = format!("# 全局指导（从常驻技能迁移而来）\n\n## 1. 身份\n秘密正文\n\n## 2. 其它\n更多正文\n\n## keep\n用户手写\n");
        let repaired = remove_migrated_body(&broken, "kyin-identity", body);
        assert!(!repaired.contains("秘密正文"));
        assert!(!repaired.contains("更多正文"));
        assert!(repaired.contains("## keep"));

        let crlf = text.replace('\n', "\r\n");
        let crlf_body = body.replace('\n', "\r\n");
        let normalized = remove_migrated_body(&crlf, "kyin-identity", &crlf_body);
        assert!(!normalized.contains("秘密正文"));
        assert!(normalized.contains("## keep"));
    }

    #[test]
    fn missing_effort_fields_keep_legacy_support_but_an_explicit_reset_clears_it() {
        let mut old = example_provider();
        old.reasoning_effort = " high ".into();
        let mut next = example_provider();
        next.merge_efforts(&old, &serde_json::json!({}));
        assert_eq!(next.reasoning_efforts, ["high"]);
        assert_eq!(next.effective_reasoning_effort("low"), "high");
        let mut reset = example_provider();
        reset.merge_efforts(&next, &serde_json::json!({
            "reasoning_effort": "", "reasoning_efforts": []
        }));
        assert!(reset.reasoning_efforts.is_empty());
        assert_eq!(reset.effective_reasoning_effort("high"), "");
        assert_eq!(reset.reasoning_effort(), None);
        let mut partial = example_provider();
        partial.reasoning_efforts = vec!["low".into()];
        partial.merge_efforts(&next, &serde_json::json!({"reasoning_efforts":["low"]}));
        assert_eq!(partial.reasoning_efforts, ["low", "high"]);
    }

    #[test]
    fn session_preferences_keep_workspace_network_opt_in() {
        assert_eq!(SessionPreferences::default().normalized(),
            ("ask".into(), "workspace".into(), false));
        let prefs = |mode: &str| SessionPreferences {
            perm: Some("read".into()), sandbox_mode: Some(mode.into()), sandbox_network: Some(true),
        }.normalized();
        assert_eq!(prefs("workspace"), ("read".into(), "workspace".into(), true));
        assert_eq!(prefs("trusted"), ("read".into(), "trusted".into(), false));
        assert_eq!(super::super::sandbox::policy_for(
            super::super::sandbox::SandboxMode::Trusted, false)["network"], true);
    }

    #[test]
    fn provider_effort_lists_are_normalized_and_session_override_is_bounded() {
        let mut provider: Provider = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "p", "endpoint": "https://example.invalid", "model": "m",
            "reasoning_efforts": ["low", "bogus", "high", "low"],
            "reasoning_effort": "medium"
        }))
        .unwrap();
        provider.normalize_efforts();
        assert_eq!(
            provider.reasoning_efforts,
            vec!["low".to_string(), "high".to_string(), "medium".to_string()]
        );
        assert_eq!(provider.reasoning_effort, "medium");
        assert_eq!(provider.effective_reasoning_effort("high"), "high");
        assert_eq!(provider.effective_reasoning_effort("ultra"), "medium");
        assert_eq!(provider.effective_reasoning_effort("bogus"), "medium");
        provider.reasoning_effort.clear();
        provider.normalize_efforts();
        assert!(provider.reasoning_effort.is_empty(), "空默认要继续表示不发送 reasoning_effort");
    }
}
