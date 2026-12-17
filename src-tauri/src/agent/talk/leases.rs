//! Room-local, cooperative write leases. The room mutex serializes a whole
//! request. No host files are opened, so filesystem aliases (e.g. symlinks)
//! and edits outside the protocol cannot be detected here.
use super::*;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(180);
const PER_MEMBER: usize = 32;
const PER_ROOM: usize = 256;

#[derive(Default)]
pub(super) struct Leases(BTreeMap<String, Lease>);

struct Lease {
    owner: u64,
    path: String,
    // None is a task reservation. Only the host's task lifecycle can end it.
    until: Option<Instant>,
}

impl Lease {
    fn active(&self, now: Instant) -> bool {
        self.until.is_none_or(|until| until > now)
    }

    fn view(&self, now: Instant) -> Value {
        let Some(until) = self.until else {
            return json!({"owner":self.owner,"path":self.path,"reserved":true,"remainingSeconds":null});
        };
        let left = until.saturating_duration_since(now);
        let seconds = left.as_secs() + u64::from(left.subsec_nanos() != 0);
        json!({"owner":self.owner,"path":self.path,"remainingSeconds":seconds})
    }
}

// Keys use the same conservative Windows-style spelling on all platforms.
// Keep original component casing for display. Reject ambiguous Win32 aliases,
// drive prefixes, alternate data streams and parent traversal outright.
fn path_name(raw: &str) -> Result<String> {
    let path = raw.replace('\\', "/");
    if path.is_empty()
        || path.len() > 1024
        || path.starts_with('/')
        || path.ends_with('/')
        || path.ends_with("/.")
        || path.chars().any(|c| {
            c.is_control()
                || matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
    {
        return Err("paths".into());
    }
    let mut parts = Vec::new();
    for part in path.split('/').filter(|p| !matches!(*p, "" | ".")) {
        if part.ends_with([' ', '.']) || part.encode_utf16().count() > 255 {
            return Err("paths".into());
        }
        let stem = part
            .split('.')
            .next()
            .unwrap()
            .trim_end()
            .to_ascii_uppercase();
        if matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        {
            return Err("paths".into());
        }
        parts.push(part);
    }
    if parts.is_empty() {
        return Err("paths".into());
    }
    Ok(parts.join("/"))
}

fn parse(paths: &Value) -> Result<BTreeMap<String, String>> {
    let items = paths.as_array().ok_or("paths")?;
    if items.len() > PER_MEMBER {
        return Err("leaseLimit".into());
    }
    let mut result = BTreeMap::new();
    for item in items {
        let path = path_name(item.as_str().ok_or("paths")?)?;
        result.entry(path.to_uppercase()).or_insert(path);
    }
    Ok(result)
}

impl Leases {
    pub(super) fn has_owner(&self, owner: u64) -> bool {
        let now = Instant::now();
        self.0
            .values()
            .any(|lease| lease.owner == owner && lease.active(now))
    }

    pub(super) fn acquire(&mut self, owner: u64, paths: &Value) -> Result<Value> {
        self.claim(owner, paths, false)
    }

    pub(super) fn reserve(&mut self, owner: u64, paths: &Value) -> Result<Value> {
        self.claim(owner, paths, true)
    }

    fn claim(&mut self, owner: u64, paths: &Value, reserve: bool) -> Result<Value> {
        let requested = parse(paths)?;
        if requested.is_empty() {
            return Err("paths".into());
        }
        let now = Instant::now();
        self.0.retain(|_, lease| lease.active(now));
        // Completion drops all leases of the assignee. Never merge a new
        // job's reservations with leases left from an earlier job.
        let conflicts: Vec<_> = self
            .0
            .iter()
            .filter(|(key, lease)| {
                if lease.owner == owner {
                    reserve
                } else {
                    requested.contains_key(*key)
                }
            })
            .map(|(_, lease)| lease.view(now))
            .collect();
        if !conflicts.is_empty() {
            return Ok(json!({"ok":false,"error":"conflict","conflicts":conflicts}));
        }
        let extra = requested
            .keys()
            .filter(|key| !self.0.contains_key(*key))
            .count();
        let owned = self.0.values().filter(|lease| lease.owner == owner).count();
        if owned + extra > PER_MEMBER || self.0.len() + extra > PER_ROOM {
            return Err("leaseLimit".into());
        }
        // No partial acquisitions or renewals when any check fails.
        let mut granted = Vec::new();
        let until = (!reserve).then_some(now + TTL);
        for (key, path) in requested {
            let lease = self.0.entry(key).or_insert(Lease { owner, path, until });
            if lease.until.is_some() {
                lease.until = until;
            }
            granted.push(lease.path.clone());
        }
        if reserve {
            return Ok(json!({"ok":true,"paths":granted,"reserved":true,"ttlSeconds":null}));
        }
        Ok(json!({"ok":true,"paths":granted,"ttlSeconds":TTL.as_secs()}))
    }

    pub(super) fn release(&mut self, owner: u64, paths: &Value) -> Result<Value> {
        let keys = if paths.is_null() {
            BTreeMap::new()
        } else {
            parse(paths)?
        };
        self.expire();
        let mut released = Vec::new();
        self.0.retain(|key, lease| {
            if owner == lease.owner
                && lease.until.is_some()
                && (keys.is_empty() || keys.contains_key(key))
            {
                released.push(lease.path.clone());
                return false;
            }
            true
        });
        Ok(json!({"ok":true,"released":released}))
    }

    pub(super) fn drop_owner(&mut self, owner: u64) {
        self.0.retain(|_, lease| lease.owner != owner);
    }

    pub(super) fn expire(&mut self) -> bool {
        let before = self.0.len();
        let now = Instant::now();
        self.0.retain(|_, lease| lease.active(now));
        before != self.0.len()
    }

    pub(super) fn view(&self) -> Value {
        let now = Instant::now();
        Value::Array(
            self.0
                .values()
                .filter(|lease| lease.active(now))
                .map(|lease| lease.view(now))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn competing_agents_get_all_or_none_and_can_only_release_their_own() {
        let mut leases = Leases::default();
        let first = leases
            .acquire(2, &json!([r".\Src\界面.rs", "src//界面.RS"]))
            .unwrap();
        assert_eq!(first["paths"], json!(["Src/界面.rs"]));
        let denied = leases
            .acquire(3, &json!(["other.rs", "src/./界面.rs"]))
            .unwrap();
        assert_eq!(denied["ok"], false);
        assert_eq!(denied["conflicts"][0]["owner"], 2);
        assert_eq!(leases.view().as_array().unwrap().len(), 1);
        assert_eq!(
            leases.release(3, &json!(["src/界面.rs"])).unwrap()["released"],
            json!([])
        );
        assert_eq!(leases.view()[0]["owner"], 2);
        leases.release(2, &json!(["SRC/界面.rs"])).unwrap();
        assert_eq!(
            leases
                .acquire(3, &json!(["src/界面.rs", "other.rs"]))
                .unwrap()["ok"],
            true
        );
        leases.drop_owner(3);
        assert_eq!(leases.view(), json!([]));
    }

    #[test]
    fn ambiguous_paths_fail_without_partial_changes() {
        let mut leases = Leases::default();
        for raw in [
            "",
            ".",
            "..",
            "src/../a",
            "src/.",
            "/root",
            r"\\server\file",
            r"C:\file",
            "C:file",
            "name:stream",
            "src/",
            "a. /b",
            "file.",
            "NUL.exe",
            "lpt1",
            "COM¹.txt",
            "a\nb",
            "src/*.rs",
            "folder/.. ",
            "file\u{202e}.txt",
        ] {
            assert_eq!(
                leases.acquire(2, &json!(["valid", raw])).unwrap_err(),
                "paths",
                "{raw}"
            );
        }
        assert!(leases.acquire(2, &json!([])).is_err());
        assert_eq!(leases.view(), json!([]));
        leases.acquire(2, &json!(["valid"])).unwrap();
        assert!(leases.release(2, &json!(["valid", false])).is_err());
        assert_eq!(
            leases.release(2, &Value::Null).unwrap()["released"],
            json!(["valid"])
        );
    }

    #[test]
    fn renew_expire_and_reassign() {
        let mut leases = Leases::default();
        let files = json!(["a.rs", "b.rs"]);
        leases.acquire(2, &files).unwrap();
        leases.0.get_mut("A.RS").unwrap().until = Some(Instant::now() + Duration::from_secs(10));
        leases.acquire(2, &json!(["a.rs"])).unwrap();
        assert!(leases.view()[0]["remainingSeconds"].as_u64().unwrap() > 10);
        leases.0.get_mut("A.RS").unwrap().until = Some(Instant::now());
        assert!(leases.expire());
        assert!(!leases.expire());
        assert_eq!(leases.acquire(3, &json!(["a.rs"])).unwrap()["ok"], true);
        assert_eq!(
            leases.release(2, &json!([])).unwrap()["released"],
            json!(["b.rs"])
        );
        assert_eq!(leases.view()[0]["owner"], 3);
    }

    #[test]
    fn task_reservations_survive_renew_release_and_expiry() {
        let mut leases = Leases::default();
        let files = json!(["main.rs"]);
        let reserved = leases.reserve(2, &files).unwrap();
        assert_eq!(reserved["ok"], true);
        assert_eq!(reserved["reserved"], true);
        assert!(leases.has_owner(2));
        let denied = leases.acquire(3, &json!(["MAIN.rs", "other.rs"])).unwrap();
        assert_eq!(
            denied["conflicts"],
            json!([{"owner":2,"path":"main.rs","reserved":true,"remainingSeconds":null}])
        );
        assert!(!leases.has_owner(3));
        assert_eq!(leases.reserve(2, &files).unwrap()["error"], "conflict");
        assert_eq!(
            leases.acquire(2, &json!(["main.rs", "new.rs"])).unwrap()["ok"],
            true
        );
        assert_eq!(leases.release(2, &files).unwrap()["released"], json!([]));
        assert_eq!(
            leases.release(2, &Value::Null).unwrap()["released"],
            json!(["new.rs"])
        );
        assert!(!leases.expire());
        assert_eq!(leases.view(), denied["conflicts"]);
        leases.drop_owner(2);
        assert!(!leases.has_owner(2));
        assert_eq!(leases.reserve(3, &files).unwrap()["ok"], true);
    }

    #[test]
    fn reservations_cannot_take_over_old_work() {
        let mut leases = Leases::default();
        leases.acquire(2, &json!(["old.rs"])).unwrap();
        leases.acquire(3, &json!(["busy.rs"])).unwrap();
        let denied = leases.reserve(2, &json!(["other.rs", "busy.rs"])).unwrap();
        assert_eq!(denied["error"], "conflict");
        assert_eq!(denied["conflicts"].as_array().unwrap().len(), 2);
        assert_eq!(
            leases.reserve(2, &json!(["old.rs"])).unwrap()["error"],
            "conflict"
        );
        leases.0.get_mut("OLD.RS").unwrap().until = Some(Instant::now());
        assert!(!leases.has_owner(2));
        assert_eq!(leases.reserve(2, &json!(["other.rs"])).unwrap()["ok"], true);
    }

    #[test]
    fn capacity_limits_allow_renewal() {
        let mut leases = Leases::default();
        for owner in 1..=8 {
            let files = json!((0..32).map(|n| format!("{owner}/{n}")).collect::<Vec<_>>());
            leases.acquire(owner, &files).unwrap();
            assert_eq!(
                leases.acquire(owner, &json!(["extra"])).unwrap_err(),
                "leaseLimit"
            );
        }
        assert_eq!(
            leases.acquire(9, &json!(["extra"])).unwrap_err(),
            "leaseLimit"
        );
        assert_eq!(leases.acquire(8, &json!(["8/0"])).unwrap()["ok"], true);
    }
}
