//! User-operated workspace tools. No automatic execution from browser or model events.
use super::{sandbox, store, workspace_of, AgentState};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
};
use tauri::{AppHandle, Manager, Webview};

static RUNS: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);

fn check_view(view: &Webview) -> Result<(), String> {
    if view.label() != "main" {
        return Err("Only the main workspace can use this tool".into());
    }
    Ok(())
}

#[tauri::command]
pub fn inspector_stop(webview: Webview, session_id: String) -> Result<(), String> {
    check_view(&webview)?;
    if let Some(stop) = RUNS.lock().map_err(|_| "terminal lock")?.get(&session_id) {
        stop.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn inspector_run(
    webview: Webview,
    app: AppHandle,
    session_id: String,
    command: String,
) -> Result<Value, String> {
    check_view(&webview)?;
    if command.trim().is_empty() || command.len() > 32768 {
        return Err("Invalid command length".into());
    }
    let meta = store::session_meta_of(&app, &session_id).ok_or("Session not found")?;
    let mode = sandbox::SandboxMode::parse(&meta.sandbox_mode);
    let ws = workspace_of(&app, &session_id);
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut runs = RUNS.lock().map_err(|_| "terminal lock")?;
        if runs.contains_key(&session_id) {
            return Err("Command already running".into());
        }
        runs.insert(session_id.clone(), cancel.clone());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Arc<AgentState>>();
        let _guard = state
            .workspace_write_gate
            .try_lock()
            .map_err(|_| "Workspace busy")?;
        let (code, stdout, stderr) = sandbox::run(
            mode,
            &command,
            120_000,
            &|| cancel.load(Ordering::Acquire),
            &super::tools::env_path_prefix(),
            Some(&ws),
            meta.sandbox_network,
        )?;
        Ok(json!({"code":code, "stdout":stdout, "stderr":stderr}))
    })
    .await;
    RUNS.lock()
        .map_err(|_| "terminal lock")?
        .remove(&session_id);
    result.map_err(|e| e.to_string())?
}

// Fixed, read-only Git operations. Do not launch configured external diff helpers.
fn git(ws: &Path, args: &[&str]) -> Result<(String, bool), String> {
    const LIMIT: usize = 1024 * 1024;
    let mut cmd = Command::new("git");
    cmd.current_dir(ws)
        .args([
            "--no-pager",
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotePath=false",
        ])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    let read = child
        .stdout
        .take()
        .unwrap()
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut buf);
    let truncated = buf.len() > LIMIT;
    if truncated || read.is_err() {
        let _ = child.kill();
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    read.map_err(|e| e.to_string())?;
    if !truncated && !status.success() {
        return Err("Git diff unavailable".into());
    }
    buf.truncate(LIMIT);
    Ok((String::from_utf8_lossy(&buf).into_owned(), truncated))
}

fn diff(ws: PathBuf, staged: bool) -> Result<Value, String> {
    if git(&ws, &["rev-parse", "--is-inside-work-tree"]).is_err() {
        return Ok(json!({"repo":false}));
    }
    let mut args = vec![
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--relative",
        "--no-renames",
        "--ignore-submodules=all",
    ];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", "."]);
    let (patch, mut truncated) = git(&ws, &args)?;
    let mut untracked = Vec::new();
    if !staged {
        let (files, cut) = git(
            &ws,
            &[
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
                "--",
                ".",
            ],
        )?;
        truncated |= cut;
        untracked.extend(
            files
                .split_terminator('\0')
                .filter(|s| !s.is_empty())
                .take(501)
                .map(str::to_owned),
        );
        truncated |= untracked.len() > 500;
        untracked.truncate(500);
    }
    Ok(json!({"repo":true,"patch":patch,"untracked":untracked,"truncated":truncated}))
}

#[tauri::command]
pub async fn inspector_diff(
    webview: Webview,
    app: AppHandle,
    session_id: String,
    staged: bool,
) -> Result<Value, String> {
    check_view(&webview)?;
    store::session_meta_of(&app, &session_id).ok_or("Session not found")?;
    let ws = workspace_of(&app, &session_id);
    tauri::async_runtime::spawn_blocking(move || diff(ws, staged))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn inspector_file(
    webview: Webview,
    app: AppHandle,
    session_id: String,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    check_view(&webview)?;
    store::session_meta_of(&app, &session_id).ok_or("Session not found")?;
    let ws = workspace_of(&app, &session_id);
    tauri::async_runtime::spawn_blocking(move || {
        let p = store::resolve_in_workspace(&ws, &path)?;
        if !p
            .canonicalize()
            .map_err(|e| e.to_string())?
            .starts_with(ws.canonicalize().map_err(|e| e.to_string())?)
        {
            return Err("Outside workspace".into());
        }
        super::materials::bounded(&p).map(tauri::ipc::Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn inspector_serial(webview: Webview, app: AppHandle, slot_id: u32) -> Result<String, String> {
    check_view(&webview)?;
    let links = app.state::<Arc<crate::MainLinks>>();
    if !links
        .slots
        .lock()
        .map_err(|_| "Slot lock")?
        .contains_key(&slot_id)
    {
        return Err(format!("Link #{slot_id} · 未打开 / Not open"));
    }
    let text = crate::main_log_text_slot(&app, Some(slot_id), 120)?;
    let mut start = text.len().saturating_sub(32768);
    while !text.is_char_boundary(start) {
        start += 1
    }
    Ok(text[start..].into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn separates_index_worktree_and_untracked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        assert_eq!(diff(path.into(), false).unwrap()["repo"], false);
        let run = |args: &[&str]| {
            assert!(Command::new("git")
                .current_dir(path)
                .args(args)
                .status()
                .unwrap()
                .success())
        };
        run(&["init", "-q"]);
        std::fs::write(path.join("a b.txt"), "index\n").unwrap();
        run(&["add", "--", "a b.txt"]);
        std::fs::write(path.join("a b.txt"), "working\n").unwrap();
        std::fs::write(path.join("new.txt"), "new").unwrap();
        let index = diff(path.into(), true).unwrap();
        assert!(index["patch"].as_str().unwrap().contains("+index"));
        assert!(!index["patch"].as_str().unwrap().contains("+working"));
        let work = diff(path.into(), false).unwrap();
        assert!(work["patch"].as_str().unwrap().contains("+working"));
        assert_eq!(work["untracked"], json!(["new.txt"]));
    }
}
