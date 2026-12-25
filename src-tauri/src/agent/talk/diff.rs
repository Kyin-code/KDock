//! Main window only. Clone the room's selection, then release both room
//! locks before resolving any paths or starting Git.
use super::{leases, Data, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

const LIMIT: usize = 1024 * 1024;
const MAX_FILES: usize = 300;
const MAX_ROOTS: usize = 32;

pub(super) struct Scope {
    project: String,
    project_key: String,
    grants: Vec<String>,
}

impl Scope {
    pub(super) fn snapshot(data: &Data) -> Self {
        let project = data
            .store
            .as_ref()
            .map(|s| s.project.clone())
            .unwrap_or_default();
        let grants = data
            .authorization_table()
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| {
                row["authorization"]["worktreeRoot"]
                    .as_str()
                    .map(str::to_owned)
            })
            .collect();
        let project_key = data
            .store
            .as_ref()
            .map(|s| s.key.clone())
            .unwrap_or_default();
        Self {
            project,
            project_key,
            grants,
        }
    }
}

pub(super) async fn query(
    talk: &super::Talk,
    request: Value,
    execute: impl FnOnce(Deadline, Scope, &Value) -> Result<Value> + Send + 'static,
) -> Result<Value> {
    let deadline = Deadline::start();
    let scope = {
        let hub = talk.0.lock().map_err(|_| "room")?;
        let room = hub
            .as_ref()
            .ok_or("missing")?
            .room(super::field(&request, "roomId"))?;
        let data = room.data.lock().map_err(|_| "room")?;
        Scope::snapshot(&data)
    };
    tauri::async_runtime::spawn_blocking(move || execute(deadline, scope, &request))
        .await
        .map_err(|_| "diffGit".to_owned())?
}

#[derive(Debug)]
struct Output {
    bytes: Vec<u8>,
    truncated: bool,
    code: Option<i32>,
}

fn git_command(root: &Path) -> Command {
    let mut command = Command::new("git");
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            command.env_remove(key);
        }
    }
    command
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .args([
            "--no-pager",
            "--no-replace-objects",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=.git/disabled-hooks",
            "-C",
        ])
        .arg(display(root))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

#[derive(Clone, Copy)]
pub(super) struct Deadline(Instant);

impl Deadline {
    pub(super) fn start() -> Self {
        Self(Instant::now() + Duration::from_secs(10))
    }

    fn remaining(self) -> Result<Duration> {
        self.0
            .checked_duration_since(Instant::now())
            .ok_or_else(|| "diffTimeout".into())
    }
}

fn git(deadline: Deadline, root: &Path, args: &[&str], cap: usize) -> Result<Output> {
    deadline.remaining()?;
    let mut child = git_command(root)
        .args(args)
        .spawn()
        .map_err(|_| "diffGit")?;
    collect(&mut child, deadline, cap)
}

fn collect(child: &mut std::process::Child, deadline: Deadline, cap: usize) -> Result<Output> {
    let job = crate::process_guard::CommandJob::assign(child).ok();
    let result = (|| {
        let stdout = child.stdout.take().ok_or("diffGit")?;
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        std::thread::Builder::new()
            .spawn(move || {
                let mut bytes = Vec::new();
                let result = stdout
                    .take(cap as u64 + 1)
                    .read_to_end(&mut bytes)
                    .map(|_| bytes);
                let _ = tx.send(result);
            })
            .map_err(|_| "diffGit")?;
        let mut bytes = match rx.recv_timeout(deadline.remaining()?) {
            Ok(Ok(bytes)) => bytes,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return Err("diffTimeout".to_owned()),
            _ => return Err("diffGit".to_owned()),
        };
        if bytes.len() > cap {
            bytes.truncate(cap);
            return Ok(Output {
                bytes,
                truncated: true,
                code: None,
            });
        }
        loop {
            let remaining = deadline.remaining()?;
            if let Some(exit) = child.try_wait().map_err(|_| "diffGit")? {
                return Ok(Output {
                    bytes,
                    truncated: false,
                    code: exit.code(),
                });
            }
            std::thread::sleep(remaining.min(Duration::from_millis(5)));
        }
    })();
    if !matches!(&result, Ok(output) if !output.truncated) {
        if let Some(job) = job {
            job.terminate();
        }
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

impl Output {
    fn text(&self) -> Result<&str> {
        if self.code != Some(0) || self.truncated {
            return Err("diffGit".into());
        }
        std::str::from_utf8(&self.bytes)
            .map(|s| s.trim_end_matches(['\r', '\n']))
            .map_err(|_| "diffGit".into())
    }
}

fn display(root: &Path) -> String {
    let text = root.to_string_lossy();
    #[cfg(windows)]
    if let Some(path) = text.strip_prefix(r"\\?\") {
        if let Some(unc) = path.strip_prefix(r"UNC\") {
            return format!(r"\\{unc}");
        }
        return path.to_string();
    }
    text.into_owned()
}

fn canonical(raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    if !path.is_absolute() || raw.chars().any(char::is_control) {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    resolved.is_dir().then_some(resolved)
}

fn checkout(deadline: Deadline, root: &Path) -> Result<bool> {
    deadline.remaining()?;
    // A nested, non-repository project must not inherit a parent checkout.
    match root.join(".git").symlink_metadata() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("diffGit".into()),
        Ok(_) => {}
    }
    let top = git(deadline, root, &["rev-parse", "--show-toplevel"], 16 * 1024)?;
    if canonical(top.text()?).as_deref() != Some(root) {
        return Err("diffRoot".into());
    }
    Ok(true)
}

fn discover(deadline: Deadline, project: &Path) -> Result<Vec<PathBuf>> {
    let mut roots = vec![project.to_owned()];
    let list = git(
        deadline,
        project,
        &["worktree", "list", "--porcelain", "-z"],
        256 * 1024,
    )?;
    if list.code != Some(0) && !list.truncated {
        return Err("diffGit".into());
    }
    for part in list.bytes.split_inclusive(|b| *b == 0) {
        deadline.remaining()?;
        if roots.len() >= MAX_ROOTS {
            break;
        }
        let Some(path) = part
            .strip_suffix(&[0])
            .and_then(|p| p.strip_prefix(b"worktree "))
        else {
            continue;
        };
        let Some(path) = std::str::from_utf8(path).ok().and_then(canonical) else {
            continue;
        };
        if !roots.contains(&path) && path.join(".git").exists() {
            roots.push(path);
        }
    }
    Ok(roots)
}

fn file_path(raw: &str) -> Result<String> {
    let path = leases::path_name(raw).map_err(|_| "diffPath")?;
    if path
        .split('/')
        .any(|part| part.eq_ignore_ascii_case(".git"))
    {
        return Err("diffPath".into());
    }
    Ok(path)
}

fn parse_status(output: &Output) -> (Vec<Value>, bool) {
    let mut files = Vec::new();
    let mut truncated = output.truncated;
    let mut records = output.bytes.split_inclusive(|b| *b == 0);
    while let Some(record) = records.next() {
        let Some(record) = record.strip_suffix(&[0]) else {
            truncated = true;
            break;
        };
        if record.len() < 4 || record[2] != b' ' {
            truncated = true;
            continue;
        }
        let xy = &record[..2];
        let rename = xy.iter().any(|c| matches!(c, b'R' | b'C'));
        let old = if rename {
            let Some(raw) = records.next().and_then(|s| s.strip_suffix(&[0])) else {
                truncated = true;
                break;
            };
            let Some(path) = std::str::from_utf8(raw)
                .ok()
                .and_then(|s| file_path(s).ok())
            else {
                truncated = true;
                continue;
            };
            Some(path)
        } else {
            None
        };
        if record.ends_with(b"/") {
            continue;
        }
        if files.len() >= MAX_FILES {
            truncated = true;
            break;
        }
        let Some(path) = std::str::from_utf8(&record[3..])
            .ok()
            .and_then(|s| file_path(s).ok())
        else {
            truncated = true;
            continue;
        };
        let status = if xy == b"??" {
            "untracked"
        } else if xy.contains(&b'U') || xy == b"AA" || xy == b"DD" {
            "conflict"
        } else if xy.contains(&b'R') {
            "renamed"
        } else if xy.contains(&b'C') {
            "copied"
        } else if xy.contains(&b'D') {
            "deleted"
        } else if xy.contains(&b'A') {
            "added"
        } else if xy.contains(&b'T') {
            "typeChanged"
        } else {
            "modified"
        };
        let mut file = json!({
            "path":path,"xy":String::from_utf8_lossy(xy),"status":status,
            "staged": !matches!(xy[0],b' '|b'?'|b'!'), "unstaged":xy[1]!=b' '&&xy[1]!=b'!'
        });
        if let Some(old) = old {
            file["oldPath"] = json!(old);
        }
        files.push(file);
    }
    (files, truncated)
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

enum Side {
    Missing,
    Text(String),
    Large,
    Binary,
}

impl Side {
    fn bytes(bytes: Vec<u8>) -> Self {
        if bytes.len() > LIMIT {
            return Self::Large;
        }
        if bytes.contains(&0) {
            return Self::Binary;
        }
        String::from_utf8(bytes)
            .map(Self::Text)
            .unwrap_or(Self::Binary)
    }
    fn text(&self) -> &str {
        if let Self::Text(text) = self {
            text
        } else {
            ""
        }
    }
}

fn working(root: &Path, relative: &str) -> Result<Side> {
    let mut file = root.to_path_buf();
    for part in relative.split('/') {
        file.push(part);
        match file.symlink_metadata() {
            Ok(meta) if linked(&meta) => return Err("diffPath".into()),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Side::Missing),
            Err(_) => return Err("diffPath".into()),
        }
    }
    let real = file.canonicalize().map_err(|_| "diffPath")?;
    if !real.starts_with(root) || !real.is_file() {
        return Err("diffPath".into());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
    }
    let f = options.open(&real).map_err(|_| "diffRead")?;
    let meta = f.metadata().map_err(|_| "diffRead")?;
    if linked(&meta) || !meta.is_file() || file.canonicalize().ok().as_ref() != Some(&real) {
        return Err("diffPath".into());
    }
    if meta.len() > LIMIT as u64 {
        return Ok(Side::Large);
    }
    let mut bytes = Vec::new();
    f.take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "diffRead")?;
    Ok(Side::bytes(bytes))
}

// Exit 1 by itself does not establish an unborn HEAD. Require a symbolic
// branch and confirm that its ref is absent. A missing object is a read error.
fn head(deadline: Deadline, root: &Path) -> Result<Option<String>> {
    let oid = git(
        deadline,
        root,
        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
        256,
    )?;
    if oid.code == Some(0) {
        let id = oid.text()?;
        if !matches!(id.len(), 40 | 64) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("diffGit".into());
        }
        return Ok(Some(id.to_owned()));
    }
    if oid.code == Some(1) {
        let name = git(deadline, root, &["symbolic-ref", "--quiet", "HEAD"], 4096)?;
        let reference = name.text()?;
        if reference.starts_with("refs/heads/")
            && git(
                deadline,
                root,
                &["show-ref", "--verify", "--quiet", reference],
                4096,
            )?
            .code
                == Some(1)
        {
            return Ok(None);
        }
    }
    Err("diffGit".into())
}

fn head_file(deadline: Deadline, root: &Path, path: &str) -> Result<Side> {
    let Some(id) = head(deadline, root)? else {
        return Ok(Side::Missing);
    };
    // Check the entry in the same immutable tree that will be read. Missing
    // entries are successful empty results, whereas broken trees fail.
    let entry = git(
        deadline,
        root,
        &["ls-tree", "--full-tree", "-z", &id, "--", path],
        16 * 1024,
    )?;
    if entry.text()?.is_empty() {
        return Ok(Side::Missing);
    }
    let spec = format!("{id}:{path}");
    let output = git(
        deadline,
        root,
        &["show", "--no-ext-diff", "--no-textconv", &spec, "--"],
        LIMIT,
    )?;
    if output.truncated {
        return Ok(Side::Large);
    }
    if output.code != Some(0) {
        return Err("diffGit".into());
    }
    Ok(Side::bytes(output.bytes))
}

fn diff_file(deadline: Deadline, root: &Path, req: &Value) -> Result<Value> {
    let path = file_path(req["path"].as_str().ok_or("diffPath")?)?;
    let old = match req.get("oldPath") {
        None | Some(Value::Null) => None,
        Some(value) => Some(file_path(value.as_str().ok_or("diffPath")?)?),
    };
    let right = working(root, &path)?;
    let left = head_file(deadline, root, old.as_deref().unwrap_or(&path))?;
    let binary = matches!(left, Side::Binary) || matches!(right, Side::Binary);
    let too_large = matches!(left, Side::Large) || matches!(right, Side::Large);
    let show = !(binary || too_large);
    let mut result = json!({
        "path":path,"root":display(root),"leftLabel":"HEAD","rightLabel":"Working Tree",
        "leftText":if show {left.text()} else {""}, "rightText":if show {right.text()} else {""},
        "leftMissing":matches!(left,Side::Missing),"rightMissing":matches!(right,Side::Missing),
        "binary":binary,"tooLarge":too_large
    });
    if let Some(old) = old {
        result["oldPath"] = json!(old);
    }
    Ok(result)
}

pub(super) fn run(deadline: Deadline, scope: Scope, req: &Value) -> Result<Value> {
    deadline.remaining()?;
    let list = req["op"] == "diffList";
    let requested = match req.get("root") {
        None | Some(Value::Null) => "",
        Some(v) => v.as_str().ok_or("diffRoot")?,
    };
    let empty = || {
        if list {
            Ok(json!({"git":false,"root":"","branch":"","roots":[],"files":[],"truncated":false}))
        } else {
            Err("diffRoot".to_string())
        }
    };
    let project = if scope.project.is_empty() {
        None
    } else {
        let root = canonical(&scope.project).ok_or("diffRoot")?;
        if super::storage::project_key(&root)? != scope.project_key {
            return Err("diffRoot".into());
        }
        checkout(deadline, &root)?.then_some(root)
    };
    let mut roots = if let Some(base) = &project {
        discover(deadline, base)?
    } else {
        Vec::new()
    };
    let root = if requested.is_empty() {
        let Some(root) = project else { return empty() };
        root
    } else {
        let requested = canonical(requested).ok_or("diffRoot")?;
        if !roots.contains(&requested)
            && !scope.grants.iter().any(|raw| Path::new(raw) == requested)
        {
            return Err("diffRoot".into());
        }
        if !checkout(deadline, &requested)? {
            return empty();
        }
        requested
    };
    if !list {
        return diff_file(deadline, &root, req);
    }
    if !roots.contains(&root) {
        roots.truncate(MAX_ROOTS - 1);
        roots.push(root.clone());
    }
    let status = git(
        deadline,
        &root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "-uall",
            "--ignore-submodules=all",
        ],
        LIMIT,
    )?;
    if status.code != Some(0) && !status.truncated {
        return Err("diffGit".into());
    }
    let (files, truncated) = parse_status(&status);
    let branch = if head(deadline, &root)?.is_some() {
        git(
            deadline,
            &root,
            &["rev-parse", "--abbrev-ref", "HEAD"],
            4096,
        )?
    } else {
        git(deadline, &root, &["symbolic-ref", "--short", "HEAD"], 4096)?
    };
    Ok(json!({
        "git":true, "root":display(&root),
        "branch":branch.text()?,
        "roots":roots.iter().map(|r|display(r)).collect::<Vec<_>>(),"files":files,"truncated":truncated
    }))
}

#[cfg(test)]
#[path = "diff_tests.rs"]
mod tests;
