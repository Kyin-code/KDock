//! Process-local, cooperative write leases. All rooms linked to a project
//! share one mutex for the whole check-and-claim operation. No host files
//! are opened, so aliases and edits outside the protocol cannot be detected.
use super::*;
use std::collections::BTreeMap;
use std::sync::{LazyLock, MutexGuard, Weak};
use std::time::{Duration, Instant};

const TTL: Duration = Duration::from_secs(180);
const PER_MEMBER: usize = 32;
const PER_ROOM: usize = 256;

// Only room handles keep a project alive. Never hold the registry while
// acquiring the project mutex, or acquire a room mutex from the project.
type Project = Mutex<Table>;
static PROJECTS: LazyLock<Mutex<BTreeMap<String, Weak<Project>>>> = LazyLock::new(Default::default);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

#[derive(Default)]
struct Table {
    files: BTreeMap<String, Lease>,
    generation: u64,
}

impl Table {
    fn retain(&mut self, keep: impl FnMut(&String, &mut Lease) -> bool) {
        let before = self.files.len();
        self.files.retain(keep);
        if self.files.len() != before {
            self.generation += 1;
        }
    }
}

#[derive(Default)]
pub(super) struct Leases {
    project: Arc<Project>,
    // A freshly reopened room has the same persistent ID, but a different
    // handle. A late drop from the previous listener cannot clear its leases.
    room: Arc<str>,
    seen: u64,
    closed: bool,
}

struct Lease {
    room: Arc<str>,
    owner: u64,
    path: String,
    // None is a task reservation. Only the host's task lifecycle can end it.
    until: Option<Instant>,
}

impl Lease {
    fn in_room(&self, room: &Arc<str>) -> bool {
        Arc::ptr_eq(&self.room, room)
    }

    fn owned_by(&self, room: &Arc<str>, owner: u64) -> bool {
        self.owner == owner && self.in_room(room)
    }

    fn active(&self, now: Instant) -> bool {
        self.until.is_none_or(|until| until > now)
    }

    fn view(&self, room: &Arc<str>, now: Instant) -> Value {
        let seconds = self.until.map(|until| {
            let left = until.saturating_duration_since(now);
            left.as_secs() + u64::from(left.subsec_nanos() != 0)
        });
        let mut info = json!({"owner":self.owner,"path":self.path,"remainingSeconds":seconds});
        if self.until.is_none() {
            info["reserved"] = json!(true);
        }
        if !self.in_room(room) {
            info["owner"] = Value::Null;
            info["otherRoom"] = json!(true);
        }
        info
    }
}

// Keys use the same conservative Windows-style spelling on all platforms.
// Keep original component casing for display. Reject ambiguous Win32 aliases,
// drive prefixes, alternate data streams and parent traversal outright.
pub(super) fn path_name(raw: &str) -> Result<String> {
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
    pub(super) fn project(project_key: &str, room_id: &str) -> Self {
        if project_key.is_empty() {
            return Self::default();
        }
        let mut registry = lock(&PROJECTS);
        registry.retain(|_, weak| weak.strong_count() != 0);
        let project = registry
            .get(project_key)
            .and_then(Weak::upgrade)
            .unwrap_or_else(|| {
                let project = Arc::<Project>::default();
                registry.insert(project_key.into(), Arc::downgrade(&project));
                project
            });
        Self {
            project,
            room: room_id.into(),
            seen: 0,
            closed: false,
        }
    }

    pub(super) fn has_owner(&self, owner: u64) -> bool {
        let table = lock(&self.project);
        let now = Instant::now();
        table
            .files
            .values()
            .any(|lease| lease.owned_by(&self.room, owner) && lease.active(now))
    }

    pub(super) fn acquire(&mut self, owner: u64, paths: &Value) -> Result<Value> {
        self.claim(owner, paths, false)
    }

    pub(super) fn reserve(&mut self, owner: u64, paths: &Value) -> Result<Value> {
        self.claim(owner, paths, true)
    }

    fn claim(&mut self, owner: u64, paths: &Value, reserve: bool) -> Result<Value> {
        if self.closed {
            return Err("missing".into());
        }
        let requested = parse(paths)?;
        if requested.is_empty() {
            return Err("paths".into());
        }
        let mut table = lock(&self.project);
        let now = Instant::now();
        table.retain(|_, lease| lease.active(now));
        // Completion drops all leases of the assignee. Never merge a new
        // job's reservations with leases left from an earlier job.
        let conflicts: Vec<_> = table
            .files
            .iter()
            .filter(|(key, lease)| {
                if lease.owned_by(&self.room, owner) {
                    reserve
                } else {
                    requested.contains_key(*key)
                }
            })
            .map(|(_, lease)| lease.view(&self.room, now))
            .collect();
        if !conflicts.is_empty() {
            return Ok(json!({"ok":false,"error":"conflict","conflicts":conflicts}));
        }
        let extra = requested
            .keys()
            .filter(|key| !table.files.contains_key(*key))
            .count();
        let local = table
            .files
            .values()
            .filter(|lease| lease.in_room(&self.room));
        let owned = local.clone().filter(|lease| lease.owner == owner).count();
        if owned + extra > PER_MEMBER || local.count() + extra > PER_ROOM {
            return Err("leaseLimit".into());
        }
        // No partial acquisitions or renewals when any check fails.
        let mut granted = Vec::new();
        let until = (!reserve).then_some(now + TTL);
        for (key, path) in requested {
            let lease = table.files.entry(key).or_insert_with(|| Lease {
                room: self.room.clone(),
                owner,
                path,
                until,
            });
            if lease.until.is_some() {
                lease.until = until;
            }
            granted.push(lease.path.clone());
        }
        table.generation += 1;
        self.seen = table.generation;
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
        let mut table = lock(&self.project);
        let now = Instant::now();
        let mut released = Vec::new();
        table.retain(|key, lease| {
            if !lease.active(now) {
                return false;
            }
            if lease.owned_by(&self.room, owner)
                && lease.until.is_some()
                && (keys.is_empty() || keys.contains_key(key))
            {
                released.push(lease.path.clone());
                return false;
            }
            true
        });
        self.seen = table.generation;
        Ok(json!({"ok":true,"released":released}))
    }

    pub(super) fn drop_owner(&mut self, owner: u64) {
        let mut table = lock(&self.project);
        table.retain(|_, lease| !lease.owned_by(&self.room, owner));
        self.seen = table.generation;
    }

    pub(super) fn drop_room(&mut self) {
        if !self.closed {
            self.closed = true;
            lock(&self.project).retain(|_, lease| !lease.in_room(&self.room));
        }
    }

    pub(super) fn expire(&mut self) -> bool {
        let mut table = lock(&self.project);
        let now = Instant::now();
        table.retain(|_, lease| lease.active(now));
        // Also invalidate the host's incremental feed on another room's writes.
        let changed = self.seen != table.generation;
        self.seen = table.generation;
        changed
    }

    pub(super) fn view(&self) -> Value {
        let table = lock(&self.project);
        let now = Instant::now();
        Value::Array(
            table
                .files
                .values()
                .filter(|lease| lease.active(now))
                .map(|lease| lease.view(&self.room, now))
                .collect(),
        )
    }
}

impl Drop for Leases {
    fn drop(&mut self) {
        self.drop_room();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_lock_rejects_missing_or_wrong_root_without_acquiring_or_extending() {
        let tmp = tempfile::tempdir().unwrap();
        let mut d = Data::new("Test", "Host").unwrap();
        let owner = d.add("Writer", "agent", None, "", "").unwrap();
        d.manage_authorization(&json!({
            "op":"grant", "memberId":owner, "version":0, "mode":"write",
            "worktreeRoot":tmp.path(), "paths":["file.rs"], "ttlSeconds":300
        })).unwrap();
        let missing = json!({"paths":["file.rs"], "authorizationVersion":1});
        let mut wrong = missing.clone();
        wrong["worktreeRoot"] = json!("wrong");
        let mut valid = missing.clone();
        valid["worktreeRoot"] = d.policy(owner)["authorization"]["worktreeRoot"].clone();
        for bad in [&missing, &wrong] {
            assert_eq!(d.lease_request(owner, "lock", bad).unwrap_err(), "worktreeRoot");
            assert!(!d.leases.has_owner(owner));
        }
        assert_eq!(d.lease_request(owner, "lock", &valid).unwrap()["ok"], true);
        let until = Instant::now() + Duration::from_secs(30);
        lock(&d.leases.project).files.get_mut("FILE.RS").unwrap().until = Some(until);
        for bad in [&missing, &wrong] {
            assert_eq!(d.lease_request(owner, "lock", bad).unwrap_err(), "worktreeRoot");
            assert_eq!(lock(&d.leases.project).files["FILE.RS"].until, Some(until));
        }
        assert_eq!(d.lease_request(owner, "lock", &valid).unwrap()["ok"], true);
        assert!(lock(&d.leases.project).files["FILE.RS"].until.unwrap() > until);
    }

    #[test]
    fn project_scopes_owner_ids_and_redacts_foreign_conflicts() {
        let mut a = Leases::project("lock-tests:scope", "one");
        let mut b = Leases::project("lock-tests:scope", "two");
        let mut isolated = Leases::project("lock-tests:elsewhere", "two");
        let mut solo = Leases::project("", "one");
        let mut another_solo = Leases::project("", "two");
        let path = json!(["src/shared.rs"]);
        assert_eq!(a.reserve(2, &path).unwrap()["ok"], true);
        assert_eq!(isolated.reserve(2, &path).unwrap()["ok"], true);
        assert_eq!(solo.reserve(2, &path).unwrap()["ok"], true);
        assert_eq!(another_solo.reserve(2, &path).unwrap()["ok"], true);
        assert!(b.expire());
        assert!(!b.expire());
        assert!(!b.has_owner(2));
        let conflict = b.acquire(2, &json!(["free.rs", r"SRC\Shared.rs"])).unwrap();
        assert_eq!(conflict["ok"], false);
        assert_eq!(
            conflict["conflicts"],
            json!([{
                "owner":null, "otherRoom":true, "path":"src/shared.rs", "reserved":true, "remainingSeconds":null
            }])
        );
        assert_eq!(b.view(), conflict["conflicts"]);
        assert_eq!(b.reserve(2, &json!(["free.rs"])).unwrap()["ok"], true);
        b.drop_owner(2);
        assert!(a.has_owner(2));
        a.drop_owner(2);
        assert_eq!(a.acquire(2, &path).unwrap()["ok"], true);
        assert_eq!(b.release(2, &path).unwrap()["released"], json!([]));
        assert_eq!(b.acquire(2, &path).unwrap()["ok"], false);
        drop(a);
        assert!(b.expire());
        assert_eq!(b.acquire(2, &path).unwrap()["ok"], true);
    }

    #[test]
    fn archiving_releases_only_this_handle_even_after_immediate_reopen() {
        let key = "lock-tests:archive";
        let mut a = Leases::project(key, "A");
        let mut b = Leases::project(key, "B");
        let shared = json!(["src/index.js"]);
        assert_eq!(a.reserve(3, &shared).unwrap()["ok"], true);
        assert_eq!(b.acquire(3, &json!(["src/other.js"])).unwrap()["ok"], true);
        a.drop_room();
        assert!(a.acquire(3, &shared).is_err());
        assert!(b.has_owner(3));
        let mut restored = Leases::project(key, "A");
        assert_eq!(restored.reserve(3, &shared).unwrap()["ok"], true);
        a.drop_owner(3);
        drop(a);
        assert!(restored.has_owner(3));
        assert_eq!(b.acquire(3, &shared).unwrap()["ok"], false);
        drop(restored);
        assert_eq!(b.acquire(3, &shared).unwrap()["ok"], true);
    }

    #[test]
    fn simultaneous_cross_room_reservations_are_atomic() {
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let spawn = |name: &'static str| {
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let mut leases = Leases::project("lock-tests:race", name);
                barrier.wait();
                let result = leases.reserve(2, &json!(["same.rs", name])).unwrap();
                // Return the live handle so the winner cannot release the
                // shared path while its contender is still attempting it.
                (leases, result["ok"] == true)
            })
        };
        let a = spawn("first.rs");
        let b = spawn("second.rs");
        let (a, a_won) = a.join().unwrap();
        let (b, b_won) = b.join().unwrap();
        assert_ne!(a_won, b_won);
        assert_eq!(a.has_owner(2), a_won);
        assert_eq!(b.has_owner(2), b_won);
        assert_eq!(a.view().as_array().unwrap().len(), 2);
    }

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
        lock(&leases.project).files.get_mut("A.RS").unwrap().until =
            Some(Instant::now() + Duration::from_secs(10));
        leases.acquire(2, &json!(["a.rs"])).unwrap();
        assert!(leases.view()[0]["remainingSeconds"].as_u64().unwrap() > 10);
        lock(&leases.project).files.get_mut("A.RS").unwrap().until = Some(Instant::now());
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
        lock(&leases.project).files.get_mut("OLD.RS").unwrap().until = Some(Instant::now());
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
