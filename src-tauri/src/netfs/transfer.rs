//! One active FTP transfer per control session. Cancellation must not wait
//! for the session lock held by a blocked read/write.
use super::{Chan, Ftp, NETFS};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::{Shutdown, TcpStream},
    path::Path,
    sync::{LazyLock, Mutex},
    time::UNIX_EPOCH,
};

struct Active {
    key: Option<String>,
    label: String,
    ctrl: TcpStream,
    data: Option<TcpStream>,
    cancelled: bool,
    committing: bool,
    closed: bool,
}

static ACTIVE: LazyLock<Mutex<HashMap<u32, Active>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn stop(id: u32, key: Option<&str>, closing: bool) -> bool {
    let mut active = ACTIVE.lock().expect("active FTP");
    let Some(job) = active.get_mut(&id) else {
        return false;
    };
    if job.cancelled || (!closing && key != job.key.as_deref()) {
        return false;
    }
    if job.committing {
        job.closed |= closing;
        return false;
    }
    job.cancelled = true;
    if let Some(data) = &job.data {
        let _ = data.shutdown(Shutdown::Both);
    }
    // A cancelled transfer can leave a pending 426/226 on the control
    // channel. Retire this session instead of feeding it to the next request.
    let _ = job.ctrl.shutdown(Shutdown::Both);
    true
}

#[tauri::command]
pub(crate) fn netfs_cancel(id: u32, transfer_id: Option<String>) -> bool {
    stop(id, transfer_id.as_deref(), false)
}

pub(super) fn close(id: u32) {
    stop(id, None, true);
}

pub(super) fn sessions() -> Vec<Value> {
    ACTIVE
        .lock()
        .expect("active FTP")
        .iter()
        .filter(|(_, job)| !job.cancelled)
        .map(|(id, job)| json!({"id":id,"label":job.label,"transferId":job.key}))
        .collect()
}

pub(super) fn attach(id: u32, socket: &TcpStream) -> Result<(), String> {
    let mut jobs = ACTIVE.lock().expect("active FTP");
    let job = jobs
        .get_mut(&id)
        .filter(|j| !j.cancelled)
        .ok_or("传输已取消")?;
    job.data = Some(socket.try_clone().map_err(|e| e.to_string())?);
    Ok(())
}

// Dropping the final data-socket handle sends EOF. The server cannot
// acknowledge STOR while our cancellation handle is keeping it open.
pub(super) fn detach(id: u32) {
    if let Some(job) = ACTIVE.lock().expect("active FTP").get_mut(&id) {
        job.data = None;
    }
}

pub(super) const STEP: u64 = 512 * 1024;

pub(super) fn check(id: u32) -> Result<(), String> {
    if ACTIVE
        .lock()
        .expect("active FTP")
        .get(&id)
        .is_some_and(|job| !job.cancelled)
    {
        Ok(())
    } else {
        Err("FTP 传输已取消".into())
    }
}

// Past this point a download can no longer be cancelled: the rename may
// already be visible. A concurrent close still retires the control session.
pub(super) fn begin_commit(id: u32) -> Result<(), String> {
    let mut jobs = ACTIVE.lock().expect("active FTP");
    let job = jobs
        .get_mut(&id)
        .filter(|j| !j.cancelled)
        .ok_or("FTP 传输已取消")?;
    job.committing = true;
    Ok(())
}

pub(super) fn copy_checked(
    src: &mut dyn std::io::Read,
    dest: &mut dyn std::io::Write,
    mut progress: impl FnMut(u64),
    check: impl Fn() -> Result<(), String>,
) -> Result<u64, String> {
    let mut total = 0u64;
    let mut next = STEP;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        check()?;
        let n = match src.read(&mut buf) {
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result.map_err(|e| super::io_err("读取传输数据", e))?,
        };
        check()?;
        if n == 0 {
            return Ok(total);
        }
        let mut offset = 0;
        while offset < n {
            check()?;
            let count = match dest.write(&buf[offset..n]) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                result => result.map_err(|e| super::io_err("写入传输数据", e))?,
            };
            if count == 0 {
                return Err("写入传输数据时连接已关闭".into());
            }
            offset += count;
            total += count as u64;
            if total >= next {
                check()?;
                progress(total);
                check()?;
                next += STEP;
            }
        }
    }
}

pub(super) fn transfer<T>(
    id: u32,
    key: Option<&str>,
    op: impl FnOnce(&mut Ftp) -> Result<T, String>,
) -> Result<T, String> {
    if key.is_some_and(|s| s.trim().is_empty() || s.len() > 128 || s.chars().any(char::is_control))
    {
        return Err("无效的传输标识".into());
    }
    let mut ftp = {
        let mut sessions = NETFS.lock().expect("netfs mutex");
        let mut jobs = ACTIVE.lock().expect("active FTP");
        if jobs.contains_key(&id) {
            return Err("会话正在传输，请排队".into());
        }
        let session = sessions.get(&id).ok_or("FTP 会话不存在")?;
        let ctrl = match &session.ctrl {
            Chan::Plain(s) => s,
            Chan::Tls(s) => &s.sock,
        };
        let active = Active {
            key: key.map(str::to_owned),
            label: session.label.clone(),
            ctrl: ctrl.try_clone().map_err(|e| e.to_string())?,
            data: None,
            cancelled: false,
            committing: false,
            closed: false,
        };
        jobs.insert(id, active);
        sessions.remove(&id).expect("session is locked")
    };
    let result = op(&mut ftp);
    // Cancellation and returning a reusable control channel are mutually exclusive.
    let mut sessions = NETFS.lock().expect("netfs mutex");
    let job = ACTIVE
        .lock()
        .expect("active FTP")
        .remove(&id)
        .ok_or("传输状态已丢失")?;
    if job.cancelled {
        return Err("FTP 传输已取消，请重新连接此会话".into());
    }
    if !job.closed && ftp.state == super::ReplyState::Ready && (!job.committing || result.is_ok()) {
        sessions.insert(id, ftp);
    }
    result
}

fn list_local(path: &Path) -> Result<Vec<Value>, String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err("请选择完整的本机目录".into());
    }
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(path).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let Ok(meta) = entry.metadata() else { continue };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|ts| ts.duration_since(UNIX_EPOCH).ok())
            .map(|t| t.as_secs());
        entries.push(json!({
            "name":entry.file_name().to_string_lossy(),"path":entry.path().to_string_lossy(),
            "size":meta.len(),"is_dir":meta.is_dir(),"is_symlink":meta.is_symlink(),"mtime":mtime
        }));
        if entries.len() > 50_000 {
            return Err("本机目录过大，请选择较小的子目录".into());
        }
    }
    entries.sort_by(|a, b| {
        (a["is_dir"] != true, a["name"].as_str()).cmp(&(b["is_dir"] != true, b["name"].as_str()))
    });
    Ok(entries)
}

#[tauri::command]
pub(crate) async fn netfs_local_list(
    window: tauri::WebviewWindow,
    path: String,
) -> Result<Vec<Value>, String> {
    if window.label() != "main" {
        return Err("仅主窗口可列出本机目录".into());
    }
    tauri::async_runtime::spawn_blocking(move || list_local(Path::new(&path)))
        .await
        .map_err(|_| "本机目录读取任务中断".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cooperative_cancel_stops_even_an_always_writable_sink() {
        use std::cell::Cell;
        struct Sink<'a> {
            cancelled: &'a Cell<bool>,
            late: usize,
            bytes: usize,
        }
        impl std::io::Write for Sink<'_> {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                if self.cancelled.get() {
                    self.late += 1;
                }
                self.bytes += data.len();
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let cancelled = Cell::new(false);
        let mut sink = Sink {
            cancelled: &cancelled,
            late: 0,
            bytes: 0,
        };
        let mut reported = vec![0];
        let mut data = std::io::Read::take(std::io::repeat(7), STEP * 2);
        let result = copy_checked(
            &mut data,
            &mut sink,
            |done| {
                reported.push(done);
                cancelled.set(true);
            },
            || {
                if cancelled.get() {
                    Err("cancel".into())
                } else {
                    Ok(())
                }
            },
        );
        assert_eq!(result.unwrap_err(), "cancel");
        assert_eq!(sink.late, 0);
        assert_eq!(sink.bytes, STEP as usize);
        assert_eq!(reported, [0, STEP]);
    }

    #[test]
    fn local_listing_returns_structured_children_in_directory_order() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir(temp.path().join("z")).unwrap();
        std::fs::write(temp.path().join("测试 1.bin"), [1, 2, 3]).unwrap();
        let rows = list_local(temp.path()).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["is_dir"], true);
        assert_eq!(rows[1]["name"], "测试 1.bin");
        assert_eq!(rows[1]["size"], 3);
        assert!(list_local(Path::new("relative")).is_err());
    }
}
