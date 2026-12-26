//! Persistent Windows ConPTY. Agent tools never attach to a user's shell.
use super::{sandbox::SandboxMode, store, workspace_of};
use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, LazyLock, Mutex,
    },
};
use tauri::{AppHandle, Webview};

const CAP: usize = 128 * 1024;
static NEXT: AtomicU64 = AtomicU64::new(1);
type Slots<T> = Mutex<HashMap<String, Arc<Mutex<Option<T>>>>>;
static TERMS: LazyLock<Slots<Shell>> = LazyLock::new(Default::default);

fn session_slot<T>(terms: &Slots<T>, id: &str, opening: bool) -> Result<Arc<Mutex<Option<T>>>, String> {
    let mut all = terms.lock().map_err(|_| "terminal lock")?;
    // Only retire empty slots without outstanding operations. Never wait
    // for a session lock inside the registry lock.
    all.retain(|_, slot| Arc::strong_count(slot) > 1 || !slot.try_lock().is_ok_and(|s| s.is_none()));
    if opening && all.len() + usize::from(!all.contains_key(id)) > 12 {
        return Err("Close unused terminals first".into());
    }
    Ok(all.entry(id.to_owned()).or_default().clone())
}

#[derive(Default)]
struct Ring {
    bytes: VecDeque<u8>,
    end: u64,
}
impl Ring {
    fn push(&mut self, bytes: &[u8]) {
        self.end += bytes.len() as u64;
        self.bytes.extend(bytes);
        self.bytes.drain(..self.bytes.len().saturating_sub(CAP));
    }
    fn tail(&self, cursor: u64, limit: usize) -> Vec<u8> {
        let count = (self.end.saturating_sub(cursor) as usize)
            .min(limit)
            .min(self.bytes.len());
        self.bytes
            .range(self.bytes.len() - count..)
            .copied()
            .collect()
    }
}

struct Shell {
    id: u64,
    agent: bool,
    output: Arc<Mutex<Ring>>,
    child: Box<dyn Child + Send + Sync>,
    job: std::os::windows::io::OwnedHandle,
    master: Box<dyn MasterPty + Send>,
    input: std::sync::mpsc::SyncSender<Vec<u8>>,
}
fn size(cols: u64, rows: u64) -> PtySize {
    PtySize {
        cols: cols.clamp(15, 300) as u16,
        rows: rows.clamp(3, 150) as u16,
        pixel_width: 0,
        pixel_height: 0,
    }
}
impl Shell {
    fn start(ws: &Path, agent: bool) -> Result<Self, String> {
        let pair = native_pty_system()
            .openpty(size(80, 25))
            .map_err(|e| e.to_string())?;
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.arg("/D");
        cmd.cwd(ws);
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        let job = match child
            .as_raw_handle()
            .ok_or("Missing shell handle".to_string())
            .and_then(crate::process_guard::interactive_job)
        {
            Ok(job) => job,
            Err(e) => {
                let _ = child.kill();
                return Err(e);
            }
        };
        drop(pair.slave);
        // portable-pty uses INHERIT_CURSOR. Commands must follow the initial DSR reply
        // even if no terminal widget is mounted in the foreground.
        writer.write_all(b"\x1b[1;1R").map_err(|e| e.to_string())?;
        let output = Arc::new(Mutex::new(Ring::default()));
        let log = output.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut ring) = log.lock() {
                    ring.push(&buf[..n])
                }
            }
        });
        let (input, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(128);
        std::thread::spawn(move || {
            while let Ok(b) = rx.recv() {
                if writer.write_all(&b).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            agent,
            child,
            job,
            master: pair.master,
            input,
            output,
        })
    }
    fn write(&self, data: &str) -> Result<(), String> {
        if data.len() > 32768 {
            return Err("Input too large".into());
        }
        self.input
            .try_send(data.as_bytes().to_vec())
            .map_err(|e| e.to_string())
    }
    fn snapshot(&mut self, agent: bool, cursor: u64) -> Result<Value, String> {
        let alive = self.child.try_wait().map_err(|e| e.to_string())?.is_none();
        let g = self.output.lock().map_err(|_| "output lock")?;
        let tail = g.tail(cursor, if agent { 8192 } else { CAP });
        let mut v = json!({"id":self.id,"agent":self.agent,"alive":alive,"cursor":g.end,"truncated":g.end.saturating_sub(cursor)>tail.len() as u64});
        if agent {
            v["text"] = json!(crate::strip_ansi_for_text(&String::from_utf8_lossy(&tail)));
        } else {
            v["data"] = json!(base64::engine::general_purpose::STANDARD.encode(tail));
        }
        Ok(v)
    }
}
impl Drop for Shell {
    fn drop(&mut self) {
        use std::os::windows::io::AsRawHandle;
        // The job belongs to this shell only, including processes spawned by cmd.
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.job.as_raw_handle(), 1);
        }
        let _ = self.child.kill();
    }
}
pub fn shutdown() {
    let detached = TERMS.lock().map(|mut all| std::mem::take(&mut *all));
    drop(detached);
}
pub fn close(id: &str) {
    if let Ok(slot) = session_slot(&TERMS, id, false) {
        let old = slot.lock().ok().and_then(|mut shell| shell.take());
        drop(old);
    }
}

// Serialize workspace lookup, creation and rebinding for this id only.
pub(super) fn rebind(
    id: &str,
    commit: impl FnOnce() -> Result<bool, String>,
) -> Result<bool, String> {
    rebind_in(&TERMS, id, commit)
}

fn rebind_in<T>(
    terms: &Slots<T>,
    id: &str,
    commit: impl FnOnce() -> Result<bool, String>,
) -> Result<bool, String> {
    let slot = session_slot(terms, id, false)?;
    let mut shell = slot.lock().map_err(|_| "terminal session lock")?;
    if !commit()? {
        return Ok(false);
    }
    let old = shell.take();
    drop(shell);
    drop(old);
    Ok(true)
}

fn check_close(current: Option<u64>, requested: Option<&Value>, agent: bool) -> Result<(), String> {
    if let (false, Some(active), Some(id)) = (agent, current, requested) {
        if id.as_u64() != Some(active) {
            return Err("Terminal changed".into());
        }
    }
    Ok(())
}

fn dispatch(app: &AppHandle, id: &str, op: &str, a: &Value, agent: bool) -> Result<Value, String> {
    let slot = session_slot(&TERMS, id, op == "open")?;
    let mut current = slot.lock().map_err(|_| "terminal session lock")?;
    if agent && current.as_ref().is_some_and(|t| !t.agent) {
        return Err("User terminal is private".into());
    }
    if op == "close" {
        check_close(current.as_ref().map(|shell| shell.id), a.get("id"), agent)?;
        let old = current.take();
        drop(current);
        drop(old);
        return Ok(json!({"closed":true}));
    }
    if op == "open" || op == "input" {
        let meta = store::session_meta_of(app, id).ok_or("Session not found")?;
        if SandboxMode::parse(&meta.sandbox_mode) != SandboxMode::Trusted {
            return Err("交互终端仅支持完全访问 / Interactive shell needs full access".into());
        }
    }
    if op == "open" {
        if current.is_some() {
            return Err("Terminal already exists".into());
        }
        let shell = Shell::start(&workspace_of(app, id), agent)?;
        if agent {
            shell.write(&format!("{}\r", a["cmd"].as_str().ok_or("cmd required")?))?
        }
        *current = Some(shell);
    }
    let Some(shell) = current.as_mut() else {
        if !agent && op == "poll" {
            return Ok(Value::Null);
        }
        return Err("No active terminal".into());
    };
    if !agent && op != "open" && op != "poll" && a["id"].as_u64() != Some(shell.id) {
        return Err("Terminal changed".into());
    }
    match op {
        "input" => {
            if agent != shell.agent {
                return Err("Agent terminal is read-only in the UI".into());
            }
            let data = a["data"].as_str().ok_or("data required")?;
            shell.write(data)?;
            return Ok(json!({"sent":true}));
        }
        "resize" => {
            shell
                .master
                .resize(size(
                    a["cols"].as_u64().unwrap_or(80),
                    a["rows"].as_u64().unwrap_or(25),
                ))
                .map_err(|e| e.to_string())?;
            return Ok(Value::Null);
        }
        "open" | "poll" => {}
        _ => return Err("Unknown terminal action".into()),
    }
    let cursor = if agent || a["id"].as_u64() == Some(shell.id) {
        a["cursor"].as_u64().unwrap_or(0)
    } else {
        0
    };
    shell.snapshot(agent, cursor)
}
pub fn tool(app: &AppHandle, id: &str, name: &str, args: &Value) -> Result<String, String> {
    let op = match name {
        "terminal_start" => "open",
        "terminal_input" => "input",
        "terminal_read" => "poll",
        "terminal_close" => "close",
        _ => return Err("Unknown terminal tool".into()),
    };
    dispatch(app, id, op, args, true).map(|v| v.to_string())
}

#[tauri::command]
pub async fn inspector_shell(
    webview: Webview,
    app: AppHandle,
    session_id: String,
    op: String,
    args: Value,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Main window only".into());
    }
    tauri::async_runtime::spawn_blocking(move || dispatch(&app, &session_id, &op, &args, false))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rebind_retires_inflight_old_shell_and_preserves_default_shell() {
        let terms = Mutex::new(HashMap::new());
        let start = std::sync::Barrier::new(2);
        let committed = std::sync::Barrier::new(2);
        let (old, closed) = std::sync::mpsc::channel::<()>();
        let (new, live) = std::sync::mpsc::channel::<()>();
        std::thread::scope(|scope| {
            // An old open has read its path, but has not inserted the shell yet.
            let slot = session_slot(&terms, "s", true).unwrap();
            let mut opening = slot.lock().unwrap();
            let other = session_slot(&terms, "another", true).unwrap();
            assert!(other.try_lock().is_ok());
            scope.spawn(|| {
                start.wait();
                assert!(rebind_in(&terms, "s", || {
                    let serialized = session_slot(&terms, "s", false).unwrap().try_lock().is_err();
                    committed.wait();
                    assert!(serialized);
                    Ok(true)
                })
                .unwrap());
            });
            start.wait();
            *opening = Some(old);
            drop(opening);
            // A default open can only insert once the old instance is detached.
            committed.wait();
            assert!(slot.lock().unwrap().replace(new).is_none());
        });
        use std::sync::mpsc::TryRecvError;
        assert_eq!(closed.try_recv(), Err(TryRecvError::Disconnected));
        assert!(!rebind_in(&terms, "s", || Ok(false)).unwrap());
        assert!(rebind_in(&terms, "s", || Err("failed".into())).is_err());
        assert_eq!(live.try_recv(), Err(TryRecvError::Empty));
    }

    #[test]
    fn closing_an_old_instance_cannot_stop_a_new_shell() {
        assert!(check_close(Some(9), Some(&json!(8)), false).is_err());
        assert!(check_close(Some(9), Some(&json!("9")), false).is_err());
        assert!(check_close(Some(9), Some(&json!(9)), false).is_ok());
        assert!(check_close(None, Some(&json!(8)), false).is_ok());
        assert!(check_close(Some(9), None, false).is_ok());
        assert!(check_close(Some(9), Some(&json!(8)), true).is_ok());
    }

    #[test]
    fn bounded_output_and_cursor() {
        let mut r = Ring::default();
        r.push(&vec![1; CAP + 100]);
        r.push(b"abc");
        assert_eq!(r.bytes.len(), CAP);
        assert_eq!(r.tail((CAP + 100) as u64, 8), b"abc");
        assert_eq!(r.tail(0, 2), b"bc");
    }
    #[test]
    fn interactive_state_survives_two_commands() {
        let tmp = tempfile::tempdir().unwrap();
        let mut shell = Shell::start(tmp.path(), true).unwrap();
        shell.write("set KDOCK_PTY_TEST=hello\r").unwrap();
        shell.write("echo %KDOCK_PTY_TEST%_there\r").unwrap();
        for _ in 0..100 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            if shell.snapshot(true, 0).unwrap()["text"]
                .as_str()
                .unwrap()
                .contains("hello_there")
            {
                return;
            }
        }
        panic!(
            "ConPTY did not retain the environment: {:?}",
            shell.snapshot(true, 0)
        )
    }
}
