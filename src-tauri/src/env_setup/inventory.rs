//! One directory and one set of Python packages per environment scan.
//! Forced refresh and installation retire the whole previous generation.
use serde_json::Value;
use std::{
    collections::HashMap,
    io,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

pub(super) type Packages = HashMap<String, String>;
type ResultSet = Result<Value, String>;

struct Generation {
    dir: String,
    started: Instant,
    result: OnceLock<ResultSet>,
}

#[derive(Default)]
struct ScanCache(Mutex<Option<Arc<Generation>>>);

static SCAN_CACHE: ScanCache = ScanCache(Mutex::new(None));

impl ScanCache {
    fn begin(&self, dir: String, force: bool) -> Arc<Generation> {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old) = slot.as_ref() {
            if !force && old.dir == dir && old.started.elapsed() < Duration::from_secs(900) {
                return old.clone();
            }
        }
        let next = Arc::new(Generation {
            dir,
            started: Instant::now(),
            result: OnceLock::new(),
        });
        *slot = Some(next.clone());
        next
    }

    fn resolve(
        &self,
        generation: Arc<Generation>,
        scan: impl FnOnce(&str) -> ResultSet,
    ) -> ResultSet {
        // Share a single in-flight probe for concurrent callers. No cache
        // mutex is held during I/O and a late result cannot replace a newer one.
        let result = generation.result.get_or_init(|| scan(&generation.dir));
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let current = slot.as_ref().is_some_and(|s| Arc::ptr_eq(s, &generation));
        if result.is_err() {
            if current {
                *slot = None;
            }
        } else if !current {
            return Err("环境目录已切换或扫描已刷新，请使用最新扫描结果".into());
        }
        drop(slot);
        result.clone()
    }

    fn invalidate(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

pub(super) fn request(dir: String, force: bool) -> impl FnOnce(&tauri::AppHandle) -> ResultSet {
    // Allocate before scheduling on the blocking pool, in UI request order.
    let generation = SCAN_CACHE.begin(dir, force);
    move |app| SCAN_CACHE.resolve(generation, |root| super::env_scan_now(app, root))
}

// Failed installs can still change the environment before returning.
pub(super) struct Installing;
impl Installing {
    pub(super) fn begin() -> Self {
        SCAN_CACHE.invalidate();
        Self
    }
}
impl Drop for Installing {
    fn drop(&mut self) {
        SCAN_CACHE.invalidate();
    }
}

pub(super) fn packages(
    run: impl Fn(&str, &[&str]) -> io::Result<(i32, String)>,
) -> Result<Packages, String> {
    let mut failure = None;
    for (prog, pre) in [
        ("python.exe", &[][..]),
        ("py.exe", &["-3"][..]),
        ("python3.exe", &[][..]),
    ] {
        let mut args = pre.to_vec();
        args.extend([
            "-m",
            "pip",
            "list",
            "--format=freeze",
            "--disable-pip-version-check",
        ]);
        let output = match run(prog, &args) {
            Ok((0, text)) => text,
            Ok((_, text))
                if [
                    "no module named pip",
                    "python was not found",
                    "no installed python",
                    "no suitable python runtime",
                ]
                .iter()
                .any(|reason| text.to_ascii_lowercase().contains(reason)) =>
            {
                continue
            }
            Ok((code, _)) => {
                failure = Some(format!("{prog} 查询 pip 包失败（退出码 {code}）"));
                continue;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => {
                failure = Some(format!("{prog} 查询 pip 包失败：{e}"));
                continue;
            }
        };
        let mut packages = Packages::new();
        for line in output.lines() {
            if let Some((name, version)) = line.trim().split_once("==") {
                let key = name.trim().to_lowercase().replace('_', "-");
                if !key.is_empty() && !version.trim().is_empty() {
                    packages.insert(key, version.trim().into());
                }
            }
        }
        return Ok(packages);
    }
    // A machine without Python/pip is a valid scan with no Python packages.
    match failure {
        Some(error) => Err(error),
        None => Ok(Packages::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn force_scan_sees_uninstalled_packages_and_directory_switches() {
        let cache = ScanCache::default();
        let first = cache.begin("A".into(), false);
        let scan = |dir: &str, output: &str| {
            let packages = packages(|_, _| Ok((0, output.to_string())))?;
            Ok(json!({"dir":dir,"present":packages.contains_key("python-can")}))
        };
        let old = cache
            .resolve(first, |dir| scan(dir, "python_can==1.2"))
            .unwrap();
        assert_eq!(old["present"], true);
        assert_eq!(
            cache
                .resolve(cache.begin("A".into(), false), |_| panic!())
                .unwrap(),
            old
        );
        let fresh = cache
            .resolve(cache.begin("A".into(), true), |dir| scan(dir, "pip==3"))
            .unwrap();
        assert_eq!(fresh["present"], false);
        let next = cache
            .resolve(cache.begin("B".into(), false), |dir| scan(dir, "pip==3"))
            .unwrap();
        assert_eq!(next["dir"], "B");
        assert_eq!(super::super::expand_vars_in("%ENVDIR%/bin", "A"), "A/bin");
    }

    #[test]
    fn delayed_scan_cannot_repopulate_cache_and_failure_is_retryable() {
        let cache = ScanCache::default();
        let old = cache.begin("A".into(), false);
        let new = cache.begin("A".into(), true);
        assert_eq!(cache.resolve(new, |_| Ok(json!("fresh"))).unwrap(), "fresh");
        assert!(cache.resolve(old, |_| Ok(json!("late"))).is_err());
        assert_eq!(
            cache
                .resolve(cache.begin("A".into(), false), |_| panic!())
                .unwrap(),
            "fresh"
        );
        cache.invalidate();
        let failed = cache.begin("A".into(), false);
        let same = cache.begin("A".into(), false);
        assert!(Arc::ptr_eq(&failed, &same));
        let error = cache
            .resolve(failed, |_| Err("broken probe".into()))
            .unwrap_err();
        assert_eq!(cache.resolve(same, |_| panic!()).unwrap_err(), error);
        let retry = cache.resolve(cache.begin("A".into(), false), |_| Ok(json!("retry")));
        assert_eq!(retry.unwrap(), "retry");
    }

    #[test]
    fn missing_interpreters_differ_from_a_broken_package_query() {
        let absent = packages(|_, _| Err(io::ErrorKind::NotFound.into())).unwrap();
        assert!(absent.is_empty());
        assert!(packages(|_, _| Ok((1, "No module named pip".into())))
            .unwrap()
            .is_empty());
        let broken = packages(|_, _| Ok((1, "python_can==invalid".into()))).unwrap_err();
        assert!(broken.contains("退出码 1"));
        let fallback = packages(|exe, _| match exe {
            "python.exe" => Ok((1, "failure".into())),
            _ => Ok((0, "python_can==4.1".into())),
        })
        .unwrap();
        assert_eq!(fallback["python-can"], "4.1");
    }
}
