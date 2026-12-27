//! 模型指纹 -> 实际模型名。
//!
//! 只有能确认指向具体 checkpoint 的指纹才做版本映射（目前主要是 DeepSeek）。
//! `vllm-...`、`fp_...` 这类是服务栈/部署指纹，不冒充模型版本，改用响应里的
//! 具体 `model`；只有两者都给不出具体名称时才显示 `unknown`。

use std::collections::BTreeMap;
use std::sync::OnceLock;

use serde::Deserialize;

use super::store::Provider;

const REGISTRY_JSON: &str = include_str!("model_fingerprints.json");
const ATLAS_JSON: &str = include_str!("model_dna_atlas.json");

#[derive(Debug, Deserialize)]
struct Mapping {
    model: String,
}

#[derive(Debug, Deserialize)]
struct Registry {
    checkpoint_mappings: BTreeMap<String, Mapping>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AtlasFamily {
    id: String,
    display_name: String,
    #[serde(rename = "match")]
    match_terms: Vec<String>,
    #[serde(default)]
    model_ids: Vec<String>,
    source: String,
    #[serde(default)]
    vendor: String,
    #[serde(default)]
    publisher: String,
    #[serde(default)]
    vocab_size: serde_json::Value,
    #[serde(default)]
    model_type_patterns: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Atlas {
    version: u32,
    generated_at: String,
    sources: Sources,
    modeldna_families: Vec<AtlasFamily>,
    provenance_families: Vec<AtlasFamily>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sources {
    modeldna: Origin,
    provenance_kit: Origin,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Origin {
    repo: String,
    file: String,
    license: String,
    #[serde(default)]
    catalog_updated_at: String,
}

fn parse_atlas(bytes: &[u8]) -> Result<Atlas, String> {
    use std::collections::BTreeSet;
    if bytes.len() > LIMIT { return Err("家族库不能超过 1 MiB".into()); }
    let a: Atlas = serde_json::from_slice(bytes).map_err(|_| "家族库 JSON 格式或字段无效")?;
    let dna = &a.sources.modeldna;
    let kit = &a.sources.provenance_kit;
    if a.version != 1 || chrono::DateTime::parse_from_rfc3339(&a.generated_at).is_err()
        || chrono::DateTime::parse_from_rfc3339(&kit.catalog_updated_at).is_err()
        || dna.repo != "https://github.com/RadicalNotion/modeldna-cli"
        || kit.repo != "https://github.com/cisco-ai-defense/model-provenance-kit"
        || dna.file != "modeldna/bases.py" || kit.file != "src/provenancekit/data/database/catalog/"
        || !dna.catalog_updated_at.is_empty() || dna.license != "Apache-2.0" || kit.license != "Apache-2.0"
    { return Err("家族库版本、来源或时间无效".into()); }

    fn valid(s: &str) -> bool {
        !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(|c| c.is_control() || matches!(c, '<' | '>'))
    }
    fn vocab(n: &serde_json::Value) -> bool {
        n.as_u64().is_some_and(|n| (1..=100_000_000).contains(&n))
    }
    let mut models = BTreeSet::new();
    for (rows, source) in [(&a.modeldna_families, "modeldna"), (&a.provenance_families, "provenance-kit")] {
        let mut ids = BTreeSet::new();
        if !(1..=2048).contains(&rows.len()) { return Err("家族库条目数量无效".into()); }
        for row in rows {
            if row.source != source || !valid(&row.display_name) || !valid(&row.id)
                || !row.id.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
                || !ids.insert(&row.id) || !(1..=64).contains(&row.match_terms.len())
                || row.match_terms.iter().any(|t| !valid(t) || normalize_model(t) != *t)
            { return Err("家族名称、标识或匹配词无效".into()); }
            if source == "modeldna" {
                if !valid(&row.vendor) || !row.publisher.is_empty() || !row.model_ids.is_empty()
                    || row.model_type_patterns.is_empty() || row.model_type_patterns.iter().any(|t| !valid(t))
                    || !(vocab(&row.vocab_size) || row.vocab_size.as_array()
                        .is_some_and(|ns| !ns.is_empty() && ns.iter().all(vocab)))
                { return Err("ModelDNA 家族字段无效".into()); }
            } else if !valid(&row.publisher) || !row.vendor.is_empty() || !row.vocab_size.is_null()
                || !row.model_type_patterns.is_empty() || row.model_ids.is_empty()
                || row.model_ids.iter().any(|m| !valid(m) || !models.insert(m)) {
                return Err("Provenance 家族模型标识无效或重复".into());
            }
        }
    }
    Ok(a)
}

fn registry() -> &'static BTreeMap<String, Mapping> {
    static REGISTRY: OnceLock<BTreeMap<String, Mapping>> = OnceLock::new();
    &REGISTRY
        .get_or_init(|| {
            serde_json::from_str::<Registry>(REGISTRY_JSON)
                .map(|r| r.checkpoint_mappings)
                .unwrap_or_default()
        })
}

fn atlas() -> &'static Atlas {
    static ATLAS: OnceLock<Atlas> = OnceLock::new();
    ATLAS.get_or_init(|| parse_atlas(ATLAS_JSON.as_bytes()).expect("invalid bundled family atlas"))
}

const LIMIT: usize = 1024 * 1024;
const OFFICIAL: &str = "https://raw.githubusercontent.com/Kyin-code/KDock/main/src-tauri/src/agent/model_fingerprints.json";
const OFFICIAL_ATLAS: &str = "https://raw.githubusercontent.com/Kyin-code/KDock/main/src-tauri/src/agent/model_dna_atlas.json";
const ACTIVE: &str = "model-fingerprints.json";
const BACKUP: &str = "model-fingerprints.previous.json";
static REGISTRY_IO: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[derive(Clone, Default)]
pub(super) struct Overlay {
    pub(super) entries: BTreeMap<String, String>,
    updated: String,
    source: String,
    warning: String,
    atlas: Option<Atlas>,
    atlas_json: Option<String>,
}

fn mappings<'de, D: serde::Deserializer<'de>>(de: D) -> Result<BTreeMap<String, Entry>, D::Error> {
    struct Entries;
    impl<'de> serde::de::Visitor<'de> for Entries {
        type Value = BTreeMap<String, Entry>;
        fn expecting(&self, fmt: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            fmt.write_str("unique checkpoint mappings")
        }
        fn visit_map<M: serde::de::MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
            let mut entries = BTreeMap::new();
            while let Some((key, entry)) = map.next_entry::<String, Entry>()? {
                if entries.len() == 4096 || entries.insert(key.to_ascii_lowercase(), entry).is_some() {
                    return Err(serde::de::Error::custom("duplicate or excessive entries"));
                }
            }
            Ok(entries)
        }
    }
    de.deserialize_map(Entries)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    version: u32,
    #[serde(default)]
    updated_at: String,
    #[serde(deserialize_with = "mappings")]
    checkpoint_mappings: BTreeMap<String, Entry>,
    // Descriptive vendor observations are not checkpoint mappings.
    #[serde(default, rename = "vendors")]
    _vendors: BTreeMap<String, Vendor>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    model: String,
    #[serde(default, rename = "vendor")]
    _vendor: String,
    #[serde(default, rename = "sources")]
    _sources: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Vendor {
    #[serde(rename = "fingerprint_kind")]
    _kind: String,
    #[serde(default, rename = "model_source")]
    _model: String,
    #[serde(default, rename = "observations")]
    _observations: Vec<Observation>,
    #[serde(default, rename = "sources")]
    _sources: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Observation {
    #[serde(rename = "fingerprint")]
    _fingerprint: Option<String>,
    #[serde(rename = "model")]
    _model: String,
}

fn parse_document(bytes: &[u8], official: bool) -> Result<Overlay, String> {
    if bytes.len() > LIMIT { return Err("指纹库不能超过 1 MiB".into()); }
    let doc: Document = serde_json::from_slice(bytes).map_err(|_| "指纹库 JSON 格式或字段无效")?;
    if doc.version != 1 { return Err("仅支持版本 1 的指纹库".into()); }
    if (official || !doc.updated_at.is_empty()) && (doc.updated_at.len() != 10 ||
        chrono::NaiveDate::parse_from_str(&doc.updated_at, "%Y-%m-%d").is_err()) {
        return Err("指纹库更新日期无效".into());
    }
    if !(1..=4096).contains(&doc.checkpoint_mappings.len()) {
        return Err("指纹库应包含 1 至 4096 个映射".into());
    }
    let mut out = Overlay {
        updated: doc.updated_at,
        source: if official { "official" } else { "local" }.into(),
        ..Default::default()
    };
    for (key, entry) in doc.checkpoint_mappings {
        let key = key.to_ascii_lowercase();
        if key.is_empty() || key.len() > 192 || !key.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            || key.starts_with("vllm-") || key.starts_with("fp_")
            || entry.model.is_empty() || entry.model.len() > 192 || generic_alias(&entry.model)
            || entry.model.eq_ignore_ascii_case("unknown")
            || !entry.model.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/".contains(&b))
            || out.entries.insert(key, entry.model).is_some()
        {
            return Err("指纹库含无效或重复的指纹或模型名".into());
        }
    }
    Ok(out)
}

fn bounded_read(reader: impl std::io::Read) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader.take((LIMIT + 1) as u64).read_to_end(&mut bytes).map_err(|_| "指纹库读取失败")?;
    if bytes.len() > LIMIT { return Err("指纹库不能超过 1 MiB".into()); }
    Ok(bytes)
}

// Independent checkpoint and family layers share a single atomic commit.
// Old single-document imports remain readable. Never combine one download
// with the other layer from a failed or interrupted sync.
#[derive(serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    checkpoints: String,
    families: String,
    official: bool,
}

fn parse_snapshot(raw: &[u8]) -> Result<Overlay, String> {
    if let Ok(pair) = serde_json::from_slice::<Snapshot>(raw) {
        let mut overlay = parse_document(pair.checkpoints.as_bytes(), pair.official)?;
        overlay.atlas = Some(parse_atlas(pair.families.as_bytes())?);
        overlay.atlas_json = Some(pair.families);
        return Ok(overlay);
    }
    parse_document(raw, false)
}

fn read_doc(path: &std::path::Path) -> Option<Vec<u8>> {
    use std::io::Read;
    // Two JSON strings can double in size when quoted in the local envelope.
    const MAX: u64 = (4 * LIMIT + 1024) as u64;
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX { return None; }
    let mut bytes = Vec::new();
    std::fs::File::open(path).ok()?.take(MAX + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= MAX).then_some(bytes)
}

const ORIGIN: &str = "model-fingerprints.official.json";
const CACHE: &str = "model-fingerprints.cache.json";

fn current(base: &std::path::Path) -> Overlay {
    let path = base.join(ACTIVE);
    let cache = base.join(CACHE);
    let mut warning = String::new();
    for path in [&path, &cache, &base.join(BACKUP)] {
        if let Some(raw) = read_doc(path) {
            if let Ok(mut doc) = parse_snapshot(&raw) {
                if read_doc(&base.join(ORIGIN)).as_ref() == Some(&raw) {
                    doc.source = "official".into();
                }
                if warning.is_empty() && read_doc(&cache).as_ref() != Some(&raw)
                    && crate::atomic_file::write(&cache, &raw).is_err() {
                    warning = "当前库有效，但未能更新回退缓存".into();
                }
                doc.warning = warning;
                return doc;
            }
        }
        if path.symlink_metadata().is_ok() { warning = "本地指纹库不可用，已回退到可用版本".into(); }
    }
    Overlay { source: "builtin".into(), warning, ..Default::default() }
}

pub(super) fn load_overlay(base: &std::path::Path) -> Overlay {
    let _lock = REGISTRY_IO.lock().unwrap_or_else(|e| e.into_inner());
    current(base)
}

fn download(url: &str) -> Result<Vec<u8>, String> {
    if !matches!(url, OFFICIAL | OFFICIAL_ATLAS) { return Err("指纹库来源无效".into()); }
    use std::time::Duration;
    let agent = ureq::AgentBuilder::new().redirects(0)
        .timeout_connect(Duration::from_secs(5))
        .timeout(Duration::from_secs(15)).build();
    let response = agent.get(url).call().map_err(|_| "官方指纹库连接失败，已保留原库")?;
    if response.status() != 200 || response.get_url() != url {
        return Err("官方指纹库响应无效，已保留原库".into());
    }
    bounded_read(response.into_reader())
}

fn change(
    base: &std::path::Path, request: &serde_json::Value,
    fetch: impl Fn(&str) -> Result<Vec<u8>, String>,
) -> Result<Overlay, String> {
    let op = request["op"].as_str().ok_or("缺少指纹库操作")?;
    // Only the explicit sync action can invoke the network. Do not block
    // other model lookups on IO while downloading.
    let replacement = match op {
        "sync" => Some((fetch(OFFICIAL)?, Some(fetch(OFFICIAL_ATLAS)?))),
        "import" => {
            let text = request["json"].as_str().ok_or("请选择指纹库 JSON")?;
            if text.len() > LIMIT { return Err("指纹库不能超过 1 MiB".into()); }
            Some((text.as_bytes().to_vec(), None))
        }
        "status" | "lookup" | "refresh" | "reset" => None,
        _ => return Err("未知指纹库操作".into()),
    };
    let _lock = REGISTRY_IO.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((bytes, families)) = replacement {
        let next = parse_document(&bytes, op == "sync")?;
        let old = current(base);
        if op == "sync" && (next.updated.as_str() < builtin_date()
            || (!old.updated.is_empty() && next.updated < old.updated)) {
            return Err("官方指纹库日期较旧，已保留原库".into());
        }
        let families = if let Some(families) = families {
            let fresh = parse_atlas(&families)?;
            let timestamp = |atlas: &Atlas| chrono::DateTime::parse_from_rfc3339(&atlas.generated_at).unwrap();
            if timestamp(&fresh) < timestamp(atlas())
                || old.atlas.as_ref().is_some_and(|a| timestamp(&fresh) < timestamp(a)) {
                return Err("官方家族库日期较旧，已保留原库".into());
            }
            Some(String::from_utf8(families).map_err(|_| "家族库编码错误")?)
        } else {
            // A manual import replaces only the checkpoint layer.
            old.atlas_json
        };
        let bytes = if let Some(families) = families {
            serde_json::to_vec(&Snapshot {
                checkpoints: String::from_utf8(bytes).map_err(|_| "指纹库编码错误")?,
                families, official: op == "sync",
            }).map_err(|_| "无法保存指纹库")?
        } else { bytes };
        if let Some(previous) = read_doc(&base.join(CACHE)).filter(|b| parse_snapshot(b).is_ok()) {
            if previous != bytes {
                crate::atomic_file::write(&base.join(BACKUP), &previous).map_err(|_| "备份失败，已保留原库")?;
            }
        }
        crate::atomic_file::write(&base.join(ACTIVE), &bytes).map_err(|_| "导入失败，已保留原库")?;
    } else if op == "reset" {
        for name in [BACKUP, CACHE, ORIGIN, ACTIVE] {
            match std::fs::remove_file(base.join(name)) {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err("无法重置指纹库，请检查应用数据目录权限".into()),
            }
        }
    }
    Ok(current(base))
}

fn builtin_date() -> &'static str {
    static DATE: OnceLock<String> = OnceLock::new();
    DATE.get_or_init(|| serde_json::from_str::<serde_json::Value>(REGISTRY_JSON)
        .ok().and_then(|v| v["updated_at"].as_str().map(str::to_owned)).unwrap_or_default())
}

impl Fingerprint {
    pub(super) fn status(&self) -> &'static str {
        if self.exact { "exact" } else if !self.family.is_empty() { "family" } else { "unknown" }
    }
}

#[tauri::command]
pub async fn agent_fingerprint_registry(
    window: tauri::WebviewWindow, app: tauri::AppHandle, request: serde_json::Value,
) -> Result<serde_json::Value, String> {
    use serde_json::json;
    use tauri::Manager;
    if window.label() != "main" { return Err("仅主窗口可操作指纹库".into()); }
    tauri::async_runtime::spawn_blocking(move || {
        let base = app.path().app_local_data_dir().map_err(|_| "无法定位应用数据目录")?;
        let data = change(&base, &request, download)?;
        let mut out = json!({
            "version": 1, "builtinCount": registry().len(), "overlayCount": data.entries.len(),
            "source": data.source, "warning": data.warning,
            "updatedAt": if data.entries.is_empty() { builtin_date() } else {
                data.atlas.as_ref().map_or(data.updated.as_str(), |a| data.updated.as_str().max(&a.generated_at[..10]))
            },
        });
        if request["op"] == "lookup" {
            let field = |k: &str| request[k].as_str().unwrap_or("").trim();
            let provider: Provider = serde_json::from_value(json!({
                "id": field("provider"), "model": field("model"), "name":"", "endpoint":"",
            })).map_err(|_| "指纹查询参数无效")?;
            let mut manifest = super::model_manifest::load(&app);
            manifest.overlay = data;
            let fp = manifest.resolve(&provider, field("model"), field("system")).fp;
            out["status"] = json!(fp.status());
            out["name"] = json!(fp.name);
            out["model"] = json!(fp.model);
            out["system"] = json!(fp.system);
            out["family"] = json!(fp.family);
            out["familySource"] = json!(fp.family_source);
        }
        Ok(out)
    }).await.map_err(|_| "指纹库任务中断".to_string())?
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fingerprint {
    pub(super) exact: bool,
    /// 给用户看的真实模型名，无法识别时为 unknown。
    pub name: String,
    /// 响应里声明的模型（通常还是通用别名）。
    pub model: String,
    /// 原始 system_fingerprint。
    pub system: String,
    /// 公开 atlas 匹配出的模型族；空表示无法确认。
    pub family: String,
    /// 模型族数据来源（ModelDNA / Model Provenance Kit）。
    pub family_source: String,
}

fn known(system: &str) -> Option<&'static str> {
    let key = system.trim().to_ascii_lowercase();
    registry().get(&key).map(|m| m.model.as_str())
}

fn generic_alias(model: &str) -> bool {
    matches!(
        model.trim().to_ascii_lowercase().as_str(),
        "deepseek-flash" | "deepseek-chat" | "deepseek-reasoner"
    )
}

fn normalize_model(model: &str) -> String {
    model
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn resolve_family(model: &str, families: &Atlas) -> (String, String) {
    let haystack = format!(" {} ", normalize_model(model));
    let ignored = ["org", "ai", "the", "model", "family", "hf", "chat", "base", "instruct"];
    let mut best: Option<(usize, u8, &AtlasFamily, String)> = None;
    let groups = [
        (&families.provenance_families, 2u8, "Model Provenance Kit"),
        (&families.modeldna_families, 1u8, "ModelDNA Atlas"),
    ];
    for (families, priority, source_name) in groups {
        for family in families {
            for term in &family.match_terms {
                let term = term.trim().to_ascii_lowercase();
                if term.len() < 3 || ignored.contains(&term.as_str()) {
                    continue;
                }
                if !haystack.contains(&format!(" {term} ")) {
                    continue;
                }
                let score = (term.len(), priority);
                if best
                    .as_ref()
                    .map(|(len, p, _, _)| score > (*len, *p))
                    .unwrap_or(true)
                {
                    best = Some((
                        score.0,
                        score.1,
                        family,
                        if family.source.is_empty() {
                            source_name.to_string()
                        } else {
                            family.source.clone()
                        },
                    ));
                }
            }
        }
    }
    best.map(|(_, _, f, source)| (f.display_name.clone(), source))
        .unwrap_or_default()
}

#[cfg(test)]
pub fn compute(provider: &Provider, response_model: &str, system_fingerprint: &str) -> Fingerprint {
    compute_with(provider, response_model, system_fingerprint, &Overlay::default())
}

pub(super) fn compute_with(
    provider: &Provider, response_model: &str, system_fingerprint: &str, overlay: &Overlay,
) -> Fingerprint {
    let observed = response_model.trim();
    let model = if observed.is_empty() {
        provider.model.trim().to_string()
    } else {
        observed.to_string()
    };
    let system = system_fingerprint.trim().to_string();
    let matched = overlay.entries.get(&system.to_ascii_lowercase()).cloned()
        .or_else(|| known(&system).map(str::to_owned));
    let exact = matched.is_some();
    let name = matched
        .or_else(|| {
            if !model.is_empty() && !generic_alias(&model) {
                Some(model.clone())
            } else {
                None
            }
        })
        .unwrap_or_else(|| "unknown".to_string());
    let families = overlay.atlas.as_ref().unwrap_or_else(|| atlas());
    let (mut family, mut family_source) = resolve_family(&name, families);
    if family.is_empty() && name == "unknown" {
        (family, family_source) = resolve_family(&model, families);
    }
    Fingerprint {
        exact,
        name,
        model,
        system,
        family,
        family_source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_import_reload_fallback_and_reset_preserve_matching_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let p = provider("deepseek-flash");
        let offline = |_: &str| panic!("an offline operation attempted network access");
        let op = |op| change(base, &serde_json::json!({"op":op}), offline).unwrap();
        let lookup = |layer: &Overlay, model, system| compute_with(&p, model, system, layer);
        let original = op("status");
        assert_eq!(lookup(&original, "deepseek-flash", "").status(), "family");
        assert_eq!(lookup(&original, "unknown987654", "unlisted").status(), "unknown");
        let key = "bc19ba97cbe016479903222bb1578db6";
        let local = serde_json::json!({"version":1,"checkpoint_mappings":{(key):{"model":"DeepSeek-Local-1"}}});
        let import = |text: &str| change(base, &serde_json::json!({"op":"import","json":text}), offline);
        let imported = import(&local.to_string()).unwrap();
        let matched = lookup(&imported, "deepseek-flash", key);
        assert_eq!((matched.status(), matched.name.as_str()), ("exact","DeepSeek-Local-1"));
        assert_eq!(lookup(&load_overlay(base), "deepseek-flash", key), matched);
        assert!(import("{}").is_err());
        assert!(import(&local.to_string().replace("\"version\":1", "\"version\":2")).is_err());
        assert_eq!(lookup(&op("refresh"), "deepseek-flash", key), matched);
        std::fs::write(base.join(ACTIVE), b"broken").unwrap();
        let fallback = op("refresh");
        assert!(!fallback.warning.is_empty());
        assert_eq!(lookup(&fallback, "deepseek-flash", key), matched);
        assert_eq!(lookup(&op("reset"), "deepseek-flash", key).name, "DeepSeek-V4.1-Flash");
        assert_eq!(load_overlay(base).source, "builtin");
    }

    #[test]
    fn registry_sync_accepts_only_valid_bounded_data_and_preserves_good_copy() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let req = serde_json::json!({"op":"sync","url":"ignored"});
        let sync = |payload: &[u8]| change(base, &req, |url| Ok(if url == OFFICIAL { payload.to_vec() } else { ATLAS_JSON.as_bytes().to_vec() }));
        let valid = sync(REGISTRY_JSON.as_bytes()).unwrap();
        assert_eq!(valid.source, "official");
        assert_eq!(valid.entries.len(), registry().len());
        assert!(change(base, &req, |_| Err("network".into())).is_err());
        assert!(sync(b"bad data").is_err());
        let dup = br#"{"version":1,"checkpoint_mappings":{"a":{"model":"A"},"a":{"model":"B"}}}"#;
        assert!(parse_document(dup, false).is_err());
        assert!(parse_document(br#"{"version":1,"checkpoint_mappings":{"fp_abc":{"model":"fake"}}}"#, false).is_err());
        assert!(parse_document(br#"{"version":1,"checkpoint_mappings":{"abc":{"model":"m","extra":1}}}"#, false).is_err());
        assert!(sync(REGISTRY_JSON.replace(builtin_date(), "2020-01-01").as_bytes()).is_err());
        assert!(bounded_read(&vec![0; LIMIT + 1][..]).is_err());
        assert!(sync(&vec![0; LIMIT + 1]).is_err());
        assert_eq!(load_overlay(base).entries, valid.entries);
    }

    #[test]
    fn dual_registry_sync_is_all_or_nothing_and_import_preserves_families() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let request = serde_json::json!({"op":"sync"});
        let new_atlas = ATLAS_JSON.replacen("\"qwen3_5_text\"", "\"demo123\"", 1)
            .replacen("\"qwen3\"", "\"demo123\"", 2);
        let key = "bc19ba97cbe016479903222bb1578db6";
        let exact = REGISTRY_JSON.replace("DeepSeek-V4.1-Flash", "DeepSeek-Demo");
        let sync = |body: &[u8]| change(base, &request, |url| match url {
            OFFICIAL => Ok(exact.as_bytes().to_vec()),
            OFFICIAL_ATLAS => Ok(body.to_vec()),
            _ => unreachable!(),
        });
        let lookup = |data: &Overlay| compute_with(&provider("demo123"), "demo123", "", data);
        assert_eq!(lookup(&load_overlay(base)).status(), "unknown");
        let layer = sync(new_atlas.as_bytes()).unwrap();
        assert!(layer.entries[key].starts_with("DeepSeek-Demo"));
        assert_eq!(lookup(&load_overlay(base)).status(), "family");
        let before = read_doc(&base.join(ACTIVE)).unwrap();
        for bad in [b"{}".to_vec(), vec![0; LIMIT + 1], new_atlas.replace("Apache-2.0", "other").into_bytes()] {
            assert!(sync(&bad).is_err());
        }
        assert!(change(base, &request, |url| if url == OFFICIAL {
            Ok(REGISTRY_JSON.as_bytes().to_vec())
        } else { Err("network".into()) }).is_err());
        assert_eq!(read_doc(&base.join(ACTIVE)).unwrap(), before);
        let imported = change(base, &serde_json::json!({"op":"import","json":REGISTRY_JSON}), |_| unreachable!()).unwrap();
        assert_eq!(lookup(&imported).status(), "family");
        assert_eq!(imported.source, "local");
        std::fs::write(base.join(ACTIVE), "broken").unwrap();
        let recovered = load_overlay(base);
        assert_eq!(lookup(&recovered).status(), "family");
        assert!(!recovered.warning.is_empty());
        change(base, &serde_json::json!({"op":"reset"}), |_| unreachable!()).unwrap();
        assert_eq!(lookup(&load_overlay(base)).status(), "unknown");
        assert!(download("http://localhost/no").is_err());
    }

    fn provider(model: &str) -> Provider {
        serde_json::from_value(serde_json::json!({
            "id": "p", "name": "p", "endpoint": "https://api.example.com/v1", "model": model,
        }))
        .unwrap()
    }

    #[test]
    fn maps_known_deepseek_fingerprints_to_model_names() {
        let p = provider("deepseek-flash");
        let current = compute(
            &p,
            "deepseek-flash",
            "e72d3c7f663d3e1383b00b3884cb4501",
        );
        let previous = compute(
            &p,
            "deepseek-flash",
            "aeb56401ca74e127821c4f9126dcb669",
        );
        assert_eq!(current.name, "DeepSeek-V4.1-Flash-1017");
        assert_eq!(previous.name, "DeepSeek-V4.1-Flash");
    }

    #[test]
    fn maps_new_deepseek_flash_backend_fingerprint() {
        let p = provider("deepseek-flash");
        let f = compute(
            &p,
            "deepseek-flash",
            "bc19ba97cbe016479903222bb1578db6",
        );
        assert_eq!(f.name, "DeepSeek-V4.1-Flash");
        assert_eq!(f.family, "DeepSeek");
        assert_eq!(f.family_source, "provenance-kit");
    }

    #[test]
    fn maps_known_kimi_fingerprints_to_checkpoint_names() {
        let p = provider("kimi-k2.5");
        assert_eq!(
            compute(&p, "moonshotai/kimi-k2.5-0127", "fpv0_e0c12c89").name,
            "moonshotai/kimi-k2.5-0127"
        );
        assert_eq!(
            compute(&p, "moonshotai/kimi-k2.6-20260420", "fpv0_8cab9aba").name,
            "moonshotai/kimi-k2.6-20260420"
        );
        assert_eq!(
            compute(&p, "kimi-k2-0905-preview", "fpv0_e76aa377").name,
            "kimi-k2-0905-preview"
        );
    }

    #[test]
    fn unknown_fingerprint_is_explicit() {
        let p = provider("deepseek-flash");
        let f = compute(&p, "deepseek-flash", "ffffffffffffffffffffffffffffffff");
        assert_eq!(f.name, "unknown");
        assert_eq!(f.system, "ffffffffffffffffffffffffffffffff");
    }

    #[test]
    fn generic_alias_without_fingerprint_is_unknown() {
        let p = provider("deepseek-flash");
        assert_eq!(compute(&p, "deepseek-flash", "").name, "unknown");
        assert_eq!(
            compute(&p, "gpt-4o-2024-08-06", "").name,
            "gpt-4o-2024-08-06"
        );
    }

    #[test]
    fn serving_stack_fingerprint_uses_specific_response_model() {
        let p = provider("glm-5.3");
        let f = compute(&p, "glm-5.3", "vllm-0.23.0-tp8-ep-7f569517");
        assert_eq!(f.name, "glm-5.3");
    }

    #[test]
    fn registry_covers_requested_vendors() {
        let v: serde_json::Value = serde_json::from_str(REGISTRY_JSON).unwrap();
        for name in ["mimo", "glm", "deepseek", "kimi", "claude", "gpt", "grok"] {
            assert!(v["vendors"].get(name).is_some(), "缺少 {name}");
        }
    }

    #[test]
    fn atlas_resolves_kimi_glm_mimo_and_deepseek_families() {
        assert!(!atlas().provenance_families.is_empty());
        assert!(!atlas().modeldna_families.is_empty());
        assert!(atlas()
            .provenance_families
            .iter()
            .any(|f| f.match_terms.iter().any(|t| t == "deepseek")));
        let p = provider("x");
        assert_eq!(compute(&p, "kimi-k2.5", "").family, "Moonshot Kimi (K2, Kimi-Linear)");
        assert_eq!(compute(&p, "glm-5.3", "").family, "GLM");
        assert_eq!(compute(&p, "mimo-v2.5", "").family, "Xiaomi MiMo V2.x");
        assert_eq!(compute(&p, "deepseek-flash", "").family, "DeepSeek");
    }

    #[test]
    fn atlas_snapshot_has_unique_and_complete_coverage() {
        let atlas = atlas();
        let modeldna_ids: std::collections::BTreeSet<_> = atlas
            .modeldna_families
            .iter()
            .map(|family| family.id.as_str())
            .collect();
        let provenance_ids: std::collections::BTreeSet<_> = atlas
            .provenance_families
            .iter()
            .map(|family| family.id.as_str())
            .collect();
        let model_ids: Vec<_> = atlas
            .provenance_families
            .iter()
            .flat_map(|family| family.model_ids.iter().map(String::as_str))
            .collect();
        let unique_model_ids: std::collections::BTreeSet<_> = model_ids.iter().copied().collect();

        assert_eq!(modeldna_ids.len(), atlas.modeldna_families.len());
        assert_eq!(provenance_ids.len(), atlas.provenance_families.len());
        assert!(!model_ids.is_empty());
        assert_eq!(unique_model_ids.len(), model_ids.len());
    }
}
