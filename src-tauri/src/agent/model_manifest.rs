//! Offline model catalogue. The local JSON is the update surface, not a URL.
//! A profile id scopes all price and checkpoint overrides to its provider.
use super::{
    fingerprint,
    store::{self, ModelPricing, Provider, SessionMeta},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::Read,
    path::Path,
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const BUILTIN: &str = include_str!("model-manifest.json");
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Manifest {
    schema_version: u32,
    pub(super) version: u64,
    #[serde(default)]
    display_currency: Option<String>,
    #[serde(default)]
    fx_rates: BTreeMap<String, f64>,
    models: Vec<Model>,
    #[serde(skip)]
    pub(super) overlay: fingerprint::Overlay,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Model {
    provider: String,
    family: String,
    id: String,
    #[serde(default)]
    family_fallback: bool,
    #[serde(default)]
    context_window: Option<u32>,
    #[serde(default, deserialize_with = "manifest_pricing")]
    pricing: Option<ModelPricing>,
    #[serde(default)]
    checkpoints: BTreeMap<String, String>,
}

// A misspelled price must invalidate the update, not become a zero price
// through the legacy provider format's serde(default) fields.
fn manifest_pricing<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ModelPricing>, D::Error> {
    use serde::de::Error;
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Price {
        currency: String,
        #[serde(default)]
        peak_enabled: bool,
        peak_hit: Option<f64>,
        peak_miss: Option<f64>,
        peak_out: Option<f64>,
        offpeak_hit: f64,
        offpeak_miss: f64,
        offpeak_out: f64,
    }
    let Some(p) = Option::<Price>::deserialize(deserializer)? else {
        return Ok(None);
    };
    if p.peak_enabled && (p.peak_hit.is_none() || p.peak_miss.is_none() || p.peak_out.is_none()) {
        return Err(D::Error::custom("missing peak prices"));
    }
    Ok(Some(ModelPricing {
        currency: p.currency,
        peak_enabled: p.peak_enabled,
        peak_hit: p.peak_hit.unwrap_or_default(),
        peak_miss: p.peak_miss.unwrap_or_default(),
        peak_out: p.peak_out.unwrap_or_default(),
        offpeak_hit: p.offpeak_hit,
        offpeak_miss: p.offpeak_miss,
        offpeak_out: p.offpeak_out,
    }))
}

fn currency(s: &str) -> bool {
    s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase())
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 192
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.:/".contains(&c))
}

fn in_family(id: &str, family: &str) -> bool {
    id.strip_prefix(family)
        .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with(['-', '.', ':', '_']))
}

fn parse(bytes: &[u8]) -> Option<Manifest> {
    let mut m: Manifest = serde_json::from_slice(bytes).ok()?;
    if m.schema_version != 1
        || m.version == 0
        || m.models.is_empty()
        || m.models.len() > 4096
        || m.display_currency.as_ref().is_some_and(|s| !currency(s))
        || m.fx_rates.iter().any(|(key, rate)| {
            !key.split_once("_TO_")
                .is_some_and(|(a, b)| currency(a) && currency(b) && a != b)
                || !rate.is_finite()
                || *rate <= 0.0
        })
    {
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut fallbacks = BTreeSet::new();
    for model in &mut m.models {
        model.provider.make_ascii_lowercase();
        model.family.make_ascii_lowercase();
        model.id.make_ascii_lowercase();
        let pattern = &model.id;
        let family = &model.family;
        let valid = if let Some((prefix, suffix)) = pattern.split_once('*') {
            // One nonempty wildcard field; never interpret the rule as a regex.
            !suffix.contains('*')
                && identifier(&format!("{prefix}{suffix}"))
                && (prefix.is_empty() && suffix.starts_with('-') && suffix.len() > 1
                    || !prefix.is_empty() && in_family(prefix, family))
        } else {
            identifier(pattern) && in_family(pattern, family)
        };
        if !valid
            || !identifier(&model.provider)
            || !identifier(family)
            || !ids.insert((&model.provider, family, pattern))
            || (model.family_fallback && !fallbacks.insert((&model.provider, family)))
            || model.context_window == Some(0)
            || model.checkpoints.iter().any(|(key, id)| {
                !identifier(key) || !identifier(id) || !in_family(&id.to_ascii_lowercase(), family)
            })
        {
            return None;
        }
        if let Some(p) = &model.pricing {
            if !currency(&p.currency) || !p.valid() {
                return None;
            }
        }
    }
    Some(m)
}

fn read_file(path: &Path) -> Option<Vec<u8>> {
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= MAX_BYTES as usize).then_some(bytes)
}

fn choose(current: Option<&[u8]>, cached: Option<&[u8]>) -> (Manifest, bool) {
    let cache = cached.and_then(parse);
    if let Some(fresh) = current.and_then(parse) {
        if cache
            .as_ref()
            .is_none_or(|old| fresh.version >= old.version)
        {
            return (fresh, current != cached);
        }
    }
    (
        cache.unwrap_or_else(|| parse(BUILTIN.as_bytes()).expect("built-in model manifest")),
        false,
    )
}

pub(super) fn load(app: &AppHandle) -> Manifest {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(base) = app.path().app_local_data_dir() else {
        return choose(None, None).0;
    };
    let path = base.join("model-manifest.cache.json");
    let current = read_file(&base.join("model-manifest.json"));
    let cache = read_file(&path);
    let (mut m, update) = choose(current.as_deref(), cache.as_deref());
    m.overlay = fingerprint::load_overlay(&base);
    if update {
        if let Some(bytes) = current {
            // Cache the validated bytes verbatim, including optional fields.
            let _ = crate::atomic_file::write(&path, &bytes);
        }
    }
    m
}

impl Model {
    fn rank(&self, id: &str) -> Option<(u8, usize, usize)> {
        if !in_family(id, &self.family) {
            return None;
        }
        if id == self.id {
            return Some((3, id.len(), self.family.len()));
        }
        if let Some((prefix, suffix)) = self.id.split_once('*') {
            if id.len() > prefix.len() + suffix.len()
                && id.starts_with(prefix)
                && id.ends_with(suffix)
            {
                return Some((2, prefix.len() + suffix.len(), self.family.len()));
            }
        }
        self.family_fallback.then_some((1, self.family.len(), 0))
    }
}

pub(super) struct Resolved<'a> {
    pub fp: fingerprint::Fingerprint,
    pub pricing: Option<&'a ModelPricing>,
    pub status: &'static str,
    context: Option<u32>,
}

impl Manifest {
    pub(super) fn resolve<'a>(
        &'a self,
        p: &'a Provider,
        observed: &str,
        system: &str,
    ) -> Resolved<'a> {
        let mut fp = fingerprint::compute_with(p, observed, system, &self.overlay);
        let id = fp.model.to_ascii_lowercase();
        let valid = identifier(&id);
        let family = self
            .models
            .iter()
            .filter(|m| {
                valid && m.provider.eq_ignore_ascii_case(p.id.trim()) && in_family(&id, &m.family)
            })
            .max_by_key(|m| m.family.len());
        // An exact id within this provider takes priority over a nested
        // family's fallback. Only wildcard/fallback rules need the longest family.
        let matched = self
            .models
            .iter()
            .filter(|m| {
                family.is_some_and(|f| {
                    m.provider == f.provider && (m.id == id || m.family == f.family)
                })
            })
            .filter_map(|m| m.rank(&id).map(|rank| (rank, m)))
            .max_by_key(|(rank, _)| *rank);
        let mut status = "unmatched";
        let mut context = None;
        let mut pricing = p.pricing.as_ref().filter(|p| p.valid());
        if let Some(((level, _, _), model)) = matched {
            status = match level {
                3 => "exact",
                2 => "wildcard",
                _ => "family",
            };
            context = model.context_window;
            pricing = pricing.or(model.pricing.as_ref());
            fp.family = model.family.clone();
            fp.family_source = "manifest".to_string();
            if let Some(checkpoint) = model.checkpoints.get(&fp.system) {
                fp.name = checkpoint.clone();
                fp.exact = true;
            }
        }
        // A checkpoint for a different family must not override an observed id.
        let wrong_family =
            matched.is_some_and(|(_, m)| !in_family(&fp.name.to_ascii_lowercase(), &m.family));
        if (wrong_family || fp.name == "unknown") && !fp.model.is_empty() {
            fp.name = fp.model.clone();
            fp.exact = false;
        }
        Resolved {
            fp,
            pricing,
            status,
            context,
        }
    }

    pub(super) fn usage_event(
        &self,
        saved: &SessionMeta,
        resolved: &Resolved<'_>,
        usage: &super::llm::Usage,
        charge: Option<&(f64, String)>,
    ) -> Result<Value, String> {
        let mut event = self.billing(saved, None, resolved.pricing)?;
        let fields = event.as_object_mut().expect("billing returns an object");
        fields.remove("breakdown");
        let fp = &resolved.fp;
        let usage_fields = json!({
            "session": saved.id, "prompt": usage.prompt_tokens, "completion": usage.completion_tokens,
            "total": usage.total_tokens, "cacheHit": usage.cache_hit_tokens, "cacheMiss": usage.cache_miss_tokens,
            "matchStatus": resolved.status, "manifestVersion": self.version,
            "fingerprint": fp.name, "modelId": fp.model,
            "fingerprintStatus": fp.status(),
            "turnCost": charge.map(|c| c.0), "turnCurrency": charge.map(|c| &c.1),
        });
        if let Value::Object(data) = usage_fields {
            fields.extend(data);
        }
        Ok(event)
    }

    fn billing(
        &self,
        meta: &SessionMeta,
        preferred: Option<&str>,
        price: Option<&ModelPricing>,
    ) -> Result<Value, String> {
        let ledger = &meta.cost_total;
        let preferred = preferred.map(|s| s.trim().to_ascii_uppercase());
        if preferred.as_ref().is_some_and(|code| !currency(code)) {
            return Err("无效的显示币种".to_string());
        }
        let display = preferred
            .or_else(|| self.display_currency.clone())
            .or_else(|| {
                price
                    .map(|p| p.currency.trim().to_ascii_uppercase())
                    .filter(|s| currency(s))
            })
            .or_else(|| ledger.keys().find(|code| currency(code)).cloned());
        let mut has_amount = false;
        let mut amount: f64 = 0.0;
        let mut unconverted = false;
        let mut breakdown = Vec::new();
        for (code, value) in ledger {
            breakdown.push(json!({"currency":code, "amount":value}));
            let rate = display.as_ref().and_then(|target| {
                if code == target || *value == 0.0 {
                    Some(1.0)
                } else {
                    self.fx_rates.get(&format!("{code}_TO_{target}")).copied()
                }
            });
            if let Some(next) = rate.map(|r| amount + value * r).filter(|n| n.is_finite()) {
                amount = next;
                has_amount = true;
            } else if *value != 0.0 {
                unconverted = true;
            }
        }
        let covered = meta.cost_prompt_tokens >= meta.total_prompt
            && meta.cost_completion_tokens >= meta.total_completion;
        Ok(json!({
            "displayCurrency": display, "displayAmount": has_amount.then_some(amount), "displayComplete": covered && !unconverted,
            "hasUnconverted": unconverted, "breakdown": breakdown
        }))
    }
}

#[tauri::command]
pub(crate) fn agent_model_summary(
    app: AppHandle,
    session_id: String,
    display_currency: Option<String>,
) -> Result<Value, String> {
    let meta = store::session_meta_of(&app, &session_id).ok_or("找不到这个会话")?;
    if meta.id != session_id {
        return Err("会话标识不一致".into());
    }
    let cfg = store::load_providers(&app)?;
    let manifest = load(&app);
    let provider = store::find_provider(&cfg, Some(&meta.provider_id));
    let resolved = provider.as_ref().map(|p| {
        if p.id == meta.fingerprint_provider {
            manifest.resolve(p, &meta.fingerprint_model, &meta.fingerprint_system)
        } else {
            manifest.resolve(p, "", "")
        }
    });
    let mut summary = manifest.billing(
        &meta,
        display_currency.as_deref(),
        resolved.as_ref().and_then(|r| r.pricing),
    )?;
    summary["manifestVersion"] = json!(manifest.version);
    summary["matchStatus"] = json!(resolved.as_ref().map_or("unmatched", |r| r.status));
    summary["modelId"] = json!(resolved
        .as_ref()
        .map_or(meta.model.as_str(), |r| r.fp.model.as_str()));
    summary["fingerprint"] = json!(resolved
        .as_ref()
        .map_or(meta.model_fingerprint.as_str(), |r| r.fp.name.as_str()));
    summary["family"] = json!(resolved.as_ref().map(|r| &r.fp.family));
    summary["pricing"] = json!(resolved.as_ref().and_then(|r| r.pricing));
    summary["contextWindow"] = json!(resolved.as_ref().and_then(|r| r.context));
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalogue() -> Vec<u8> {
        serde_json::to_vec(&json!({
            "schemaVersion":1, "version":5, "displayCurrency":"CNY",
            "models":[
                {"provider":"p","family":"nova","id":"nova","familyFallback":true},
                {"provider":"p","family":"nova","id":"*-1214","contextWindow":4000},
                {"provider":"p","family":"nova","id":"nova-*-1214","contextWindow":8000,
                 "pricing":{"currency":"USD","peak_enabled":false,"offpeak_hit":0.5,"offpeak_miss":2.5,"offpeak_out":4.0}},
                {"provider":"p","family":"nova","id":"nova-pro-1214","contextWindow":16000,
                 "checkpoints":{"abc":"nova-pro-1214.1"}}
            ]
        })).unwrap()
    }

    #[test]
    fn invalid_prices_are_not_silently_treated_as_free() {
        for pricing in [
            json!({"currency":"CNY"}),
            json!({"currency":"USD", "offpeak_hit":1, "offpeak_miss":1, "offpeak_out":1, "peak_enabled":true}),
            json!({"currency":"USD", "offpeak_hit":1, "offpeak_miss":-1, "offpeak_out":1}),
            json!({"currency":"USD", "offpeak_hit":1, "offpeak_miss":1, "offpeak_out":1, "unrecognized":2}),
        ] {
            let mut v: Value = serde_json::from_slice(&catalogue()).unwrap();
            v["models"][0]["pricing"] = pricing;
            assert!(parse(&serde_json::to_vec(&v).unwrap()).is_none());
        }
    }

    #[test]
    fn a_specific_family_does_not_inherit_a_broader_familys_price() {
        let mut v: Value = serde_json::from_slice(&catalogue()).unwrap();
        v["models"].as_array_mut().unwrap().push(json!({
            "provider":"p", "family":"nova-v2", "id":"nova-v2-pro"
        }));
        let m = parse(&serde_json::to_vec(&v).unwrap()).unwrap();
        let p = provider("p");
        let r = m.resolve(&p, "nova-v2-fast-1214", "");
        assert_eq!(r.status, "unmatched");
        assert!(r.pricing.is_none());
    }

    fn session() -> SessionMeta {
        serde_json::from_value(json!({"id":"s","title":"t","created":0,"updated":0})).unwrap()
    }

    fn billed_event(m: &Manifest, p: &Provider, id: &str, meta: &mut SessionMeta) -> Value {
        let resolved = m.resolve(p, id, "");
        let usage = super::super::llm::Usage {
            prompt_tokens: 1_000_000,
            cache_miss_tokens: 1_000_000,
            completion_tokens: 0,
            cache_hit_tokens: 0,
            total_tokens: 1_000_000,
        };
        meta.total_prompt += usage.prompt_tokens;
        let charge = meta.record_charge(resolved.pricing, false, &usage);
        let event = m
            .usage_event(meta, &resolved, &usage, charge.as_ref())
            .unwrap();
        let summary = m.billing(meta, None, resolved.pricing).unwrap();
        for field in [
            "displayCurrency",
            "displayAmount",
            "displayComplete",
            "hasUnconverted",
        ] {
            assert!(event.get(field).is_some());
            assert_eq!(event[field], summary[field], "{field}");
        }
        event
    }

    #[test]
    fn exact_id_beats_a_more_specific_family_fallback() {
        let mut data: Value = serde_json::from_slice(&catalogue()).unwrap();
        data["models"].as_array_mut().unwrap().extend([
            json!({"provider":"p","family":"nova","id":"nova-v2-pro","contextWindow":8192}),
            json!({"provider":"p","family":"nova-v2","id":"nova-v2","familyFallback":true,"contextWindow":4096}),
        ]);
        let m = parse(&serde_json::to_vec(&data).unwrap()).unwrap();
        let p = provider("p");
        let r = m.resolve(&p, "nova-v2-pro", "");
        assert_eq!((r.status, r.context), ("exact", Some(8192)));
        let other = m.resolve(&p, "nova-v2-lite-1214", "");
        assert_eq!((other.status, other.context), ("family", Some(4096)));
        assert!(other.pricing.is_none());
    }

    #[test]
    fn missing_or_empty_profile_price_uses_manifest_without_inventing_cny() {
        let m = parse(&catalogue()).unwrap();
        for price in [
            json!({"currency":"USD"}),
            json!({"currency":"", "peak_enabled":false,
            "offpeak_hit":1,"offpeak_miss":55,"offpeak_out":1}),
        ] {
            let mut data = serde_json::to_value(provider("p")).unwrap();
            data["pricing"] = price;
            let p: Provider = serde_json::from_value(data).unwrap();
            let mut meta = session();
            let event = billed_event(&m, &p, "nova-fast-1214", &mut meta);
            assert_eq!(event["turnCost"], 2.5);
            assert_eq!(event["turnCurrency"], "USD");
            assert_eq!(event["hasUnconverted"], true);
            assert_eq!(event["displayComplete"], false);
            assert!(event["displayAmount"].is_null());
            assert!(!meta.cost_total.contains_key("CNY"));
        }
    }

    #[test]
    fn usage_distinguishes_unpriced_from_explicit_zero() {
        let mut m = parse(&catalogue()).unwrap();
        m.display_currency = None;
        let mut p = provider("p");
        let mut meta = session();
        let event = billed_event(&m, &p, "other", &mut meta);
        assert_eq!(event["displayComplete"], false);
        for key in [
            "turnCost",
            "turnCurrency",
            "displayAmount",
            "displayCurrency",
        ] {
            assert_eq!(event.get(key), Some(&Value::Null));
        }
        assert_eq!(meta.cost_prompt_tokens, 0);
        assert!(meta.cost_total.is_empty());
        p.pricing = Some(ModelPricing {
            currency: "usd".into(),
            ..Default::default()
        });
        let mut fresh = session();
        let free = billed_event(&m, &p, "nova-fast-1214", &mut fresh);
        assert_eq!(free["turnCurrency"], "USD");
        assert_eq!(free["turnCost"], 0.0);
        assert_eq!(free["displayAmount"], 0.0);
        assert_eq!(free["displayComplete"], true);
        assert_eq!(fresh.cost_prompt_tokens, 1_000_000);
    }

    #[test]
    fn event_requires_the_correct_fx_direction() {
        let mut m = parse(&catalogue()).unwrap();
        let p = provider("p");
        let mut meta = session();
        meta.cost_total.insert("CNY".to_owned(), 3.0);
        m.fx_rates.insert("CNY_TO_USD".into(), 0.1);
        let a = billed_event(&m, &p, "nova-fast-1214", &mut meta);
        assert_eq!(a["displayAmount"], 3.0);
        assert_eq!(a["hasUnconverted"], true);
        assert_eq!(a["displayComplete"], false);
        m.fx_rates.insert("USD_TO_CNY".into(), 7.0);
        let b = billed_event(&m, &p, "nova-fast-1214", &mut meta);
        assert_eq!(b["displayAmount"], 38.0);
        assert_eq!(b["displayComplete"], true);
    }

    #[test]
    fn invalid_or_overflowing_charges_do_not_cover_tokens() {
        let mut meta = session();
        let usage = super::super::llm::Usage {
            prompt_tokens: 2_000_000,
            cache_miss_tokens: 2_000_000,
            total_tokens: 2_000_000,
            completion_tokens: 0,
            cache_hit_tokens: 0,
        };
        for bad in [-1.0, f64::NAN, f64::INFINITY, f64::MAX] {
            let price = ModelPricing {
                currency: "USD".into(),
                offpeak_miss: bad,
                ..Default::default()
            };
            assert!(meta.record_charge(Some(&price), false, &usage).is_none());
            assert!(meta.cost_total.is_empty());
            assert_eq!(meta.cost_prompt_tokens, 0);
        }
    }

    fn provider(id: &str) -> Provider {
        serde_json::from_value(json!({"id":id, "name":"profile","endpoint":"","model":"nova"}))
            .unwrap()
    }

    #[test]
    fn resolves_observed_ids_and_scopes_wildcards_to_provider_and_family() {
        let m = parse(&catalogue()).unwrap();
        let p = provider("p");
        let exact = m.resolve(&p, "NOVA-pro-1214", "abc");
        assert_eq!((exact.status, exact.context), ("exact", Some(16000)));
        assert_eq!(exact.fp.name, "nova-pro-1214.1");
        let wildcard = m.resolve(&p, "nova-fast-1214", "");
        assert_eq!(
            (wildcard.status, wildcard.context),
            ("wildcard", Some(8000))
        );
        assert_eq!(wildcard.pricing.unwrap().cost(false, 0, 1_000_000, 0), 2.5);
        assert_eq!(m.resolve(&p, "nova-1214", "").context, Some(4000));
        assert_eq!(m.resolve(&p, "nova-x-12140", "").status, "family");
        assert_eq!(
            m.resolve(&provider("other"), "nova-1214", "").status,
            "unmatched"
        );
        for name in ["novax-1214", "other-1214", "nova-[-1214"] {
            let r = m.resolve(&p, name, "");
            assert_eq!(r.status, "unmatched");
            assert_eq!(r.fp.name, name);
            assert!(r.pricing.is_none());
        }
    }

    #[test]
    fn invalid_or_older_catalogue_falls_back_to_verified_local_copy() {
        let good = catalogue();
        let builtin = BUILTIN.as_bytes();
        assert!(choose(Some(&good), None).1);
        assert!(!choose(Some(&good), Some(&good)).1);
        assert_eq!(choose(Some(b"bad"), Some(&good)).0.version, 5);
        assert_eq!(choose(Some(builtin), Some(&good)).0.version, 5);
        assert_eq!(choose(None, Some(b"bad")).0.version, 1);
        let mut invalid: Value = serde_json::from_slice(&good).unwrap();
        for id in ["*", "nova-**", "other-*", "nova-[x]"] {
            invalid["models"][0]["id"] = json!(id);
            assert!(parse(&serde_json::to_vec(&invalid).unwrap()).is_none());
        }
        for (field, val) in [
            ("schemaVersion", json!(2)),
            ("fxRates", json!({"USD_TO_CNY":0.0})),
            ("displayCurrency", json!("$")),
        ] {
            let mut bad: Value = serde_json::from_slice(&good).unwrap();
            bad[field] = val;
            assert!(parse(&serde_json::to_vec(&bad).unwrap()).is_none());
        }
    }

    #[test]
    fn one_currency_never_adds_unconverted_amounts_or_mutates_the_ledger() {
        let mut m = parse(&catalogue()).unwrap();
        let mut meta: SessionMeta = serde_json::from_value(json!({
            "id":"s","title":"t","created":0,"updated":0,
            "cost_total":{"CNY":3.0,"USD":2.0}
        }))
        .unwrap();
        let b = m.billing(&meta, None, None).unwrap();
        assert_eq!(b["displayCurrency"], "CNY");
        assert_eq!(b["displayAmount"], 3.0);
        assert_eq!(b["displayComplete"], false);
        assert_eq!(b["hasUnconverted"], true);
        assert_eq!(b["breakdown"].as_array().unwrap().len(), 2);
        m.fx_rates.insert("USD_TO_CNY".into(), 7.0);
        let b = m.billing(&meta, None, None).unwrap();
        assert_eq!(b["displayAmount"], 17.0);
        assert_eq!(b["displayComplete"], true);
        let usd = m.billing(&meta, Some("usd"), None).unwrap();
        assert_eq!(usd["displayCurrency"], "USD");
        assert_eq!(usd["displayAmount"], 2.0);
        assert_eq!(usd["hasUnconverted"], true);
        assert_eq!(meta.cost_total["USD"], 2.0);
        assert!(m.billing(&meta, Some("$"), None).is_err());
        meta.total_prompt = 100;
        assert_eq!(
            m.billing(&meta, None, None).unwrap()["displayComplete"],
            false
        );
    }
}
