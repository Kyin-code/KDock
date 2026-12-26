//! Shared supervision for foreground hardware tools. A failed command cannot
//! be made successful by a stale/partial file or any amount of stdout.
use std::fs::File;
use std::io::{Read, Seek};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const MAX_LOG: u64 = 512 * 1024;

pub(crate) struct Output {
    pub stdout: String,
    pub stderr: String,
}

// A normal spawn can let a launcher exit (and orphan its child) before
// AssignProcessToJobObject. Start suspended and resume only our own primary
// thread. Rust 1.95 does not yet expose Child::main_thread_handle.
#[cfg(windows)]
pub(crate) fn resume_primary(child: &Child) -> Result<(), String> {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::{
        Foundation::INVALID_HANDLE_VALUE,
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            Threading::{
                GetProcessIdOfThread, OpenThread, ResumeThread, THREAD_QUERY_LIMITED_INFORMATION,
                THREAD_SUSPEND_RESUME,
            },
        },
    };
    let failure = || format!("无法启动受控命令，{}", std::io::Error::last_os_error());
    // SAFETY: both handles are checked and owned. A suspended new process has
    // not run its entry point. Re-check the thread's owner before resumption.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(failure());
        }
        let snapshot = OwnedHandle::from_raw_handle(snapshot);
        let mut entry: THREADENTRY32 = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<THREADENTRY32>() as u32;
        let mut ok = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while ok != 0 {
            if entry.th32OwnerProcessID == child.id() {
                let thread = OpenThread(
                    THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME,
                    0,
                    entry.th32ThreadID,
                );
                if thread.is_null() {
                    return Err(failure());
                }
                let thread = OwnedHandle::from_raw_handle(thread);
                if GetProcessIdOfThread(thread.as_raw_handle()) != child.id() {
                    return Err("受控命令的线程归属已变化".into());
                }
                if ResumeThread(thread.as_raw_handle()) != 1 {
                    return Err(failure());
                }
                return Ok(());
            }
            ok = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
    }
    Err("未找到受控命令的主线程".into())
}

struct Guard {
    child: Child,
    job: Option<crate::process_guard::CommandJob>,
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(job) = self.job.take() {
            job.terminate();
        }
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            #[cfg(windows)]
            {
                // No job means the primary thread is still suspended. It
                // never executed and cannot have launched descendants.
                let _ = self.child.kill();
                let _ = self.child.wait();
            }
            #[cfg(not(windows))]
            crate::process_guard::terminate_tree(&mut self.child);
        }
    }
}

fn check_limit(size: u64, max: u64, label: &str) -> Result<(), String> {
    if size > max {
        return Err(format!("{label} 超出 {max} 字节上限"));
    }
    Ok(())
}

fn read(mut file: File, limit: u64) -> Result<String, String> {
    file.rewind().map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    check_limit(bytes.len() as u64, limit, "工具输出")?;
    Ok(crate::shell::decode(&bytes))
}

fn validate(label: &str, code: i32, out: Output) -> Result<Output, String> {
    if code == 0 {
        return Ok(out);
    }
    let detail = if out.stderr.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    let first = detail.char_indices().rev().nth(1199).map_or(0, |(i, _)| i);
    Err(format!("{label} 退出码 {code}，{}", &detail[first..]))
}

fn check_running(label: &str, cancelled: bool, expired: bool) -> Result<(), String> {
    if cancelled {
        return Err(format!("{label} 已取消"));
    }
    if expired {
        return Err(format!("{label} 超时"));
    }
    Ok(())
}

pub(crate) fn run(
    cmd: &mut Command,
    label: &str,
    timeout: Duration,
    max_stdout: u64,
    binary: Option<(&Path, u64)>,
    cancelled: impl Fn() -> bool,
) -> Result<Output, String> {
    let (code, output) = run_status(cmd, label, timeout, max_stdout, binary, cancelled).map_err(|e| e.to_string())?;
    validate(label, code, output)
}

pub(crate) fn run_status(
    cmd: &mut Command,
    label: &str,
    timeout: Duration,
    max_stdout: u64,
    binary: Option<(&Path, u64)>,
    cancelled: impl Fn() -> bool,
) -> std::io::Result<(i32, Output)> {
    use std::io::Error;
    let started = Instant::now();
    let check = || check_running(label, cancelled(), started.elapsed() >= timeout).map_err(Error::other);
    check()?;
    // File-backed streams cannot deadlock on a full pipe or on EOF held by
    // a descendant. Private handles are dropped on all early-return paths.
    let stdout = tempfile::tempfile()?;
    let stderr = tempfile::tempfile()?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::from(stdout.try_clone()?))
        .stderr(Stdio::from(stderr.try_clone()?));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    check()?;
    let child = cmd.spawn().map_err(|e| Error::new(e.kind(), format!("启动 {label} 失败，{e}")))?;
    let mut guard = Guard { child, job: None };
    let job = crate::process_guard::CommandJob::assign(&guard.child)
        .map_err(|e| Error::other(format!("{label} 无法纳入进程 Job，已取消执行，{e}")))?;
    guard.job = Some(job);
    check()?;
    #[cfg(windows)]
    resume_primary(&guard.child).map_err(Error::other)?;
    let status = loop {
        check()?;
        check_limit(
            stdout.metadata()?.len(),
            max_stdout,
            label,
        ).map_err(Error::other)?;
        check_limit(
            stderr.metadata()?.len(),
            MAX_LOG,
            label,
        ).map_err(Error::other)?;
        if let Some((p, max)) = binary {
            match std::fs::symlink_metadata(p) {
                Ok(meta) if meta.is_file() => check_limit(meta.len(), max, "采样数据").map_err(Error::other)?,
                Ok(_) => return Err(Error::other("采样结果不是常规文件")),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(Error::other(format!("检查采样文件失败，{e}"))),
            }
        }
        if let Some(status) = guard
            .child
            .try_wait()
            .map_err(|e| Error::other(format!("等待 {label} 失败，{e}")))?
        {
            break status;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    drop(guard);
    let out = Output {
        stdout: read(stdout, max_stdout).map_err(Error::other)?,
        stderr: read(stderr, MAX_LOG).map_err(Error::other)?,
    };
    check()?;
    Ok((status.code().unwrap_or(-1), out))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_exit_wins_over_nonempty_progress_and_partial_results() {
        let output = Output {
            stdout: "100%".into(),
            stderr: "设备忙".into(),
        };
        let e = validate("probe", 2, output).err().unwrap();
        assert!(e.contains("设备忙") && e.contains("2"));
        assert!(check_running("probe", true, false)
            .unwrap_err()
            .contains("取消"));
        assert!(check_running("probe", false, true)
            .unwrap_err()
            .contains("超时"));
        assert!(check_limit(65, 64, "capture").is_err());
    }
    #[test]
    fn cancelled_command_does_not_try_to_start() {
        let e = run(
            &mut Command::new("unreachable-fixture"),
            "test",
            Duration::from_secs(1),
            10,
            None,
            || true,
        )
        .err()
        .unwrap();
        assert!(e.contains("取消"));
    }

    #[cfg(windows)]
    mod process {
        use super::*;
        const FIXTURE: &str = "device_command::tests::process::fixture";
        fn command(mode: &str, pid_path: &Path) -> Command {
            let mut cmd = Command::new(std::env::current_exe().unwrap());
            cmd.args(["--exact", FIXTURE, "--nocapture"])
                .env("KDOCK_DEVICE_TEST_MODE", mode)
                .env("KDOCK_DEVICE_TEST_PID", pid_path);
            cmd
        }
        // The only fixture is this test executable. Even if the parent test
        // fails, every simulated command has its own bounded lifetime.
        #[test]
        fn fixture() {
            let Ok(mode) = std::env::var("KDOCK_DEVICE_TEST_MODE") else {
                return;
            };
            let file = std::path::PathBuf::from(std::env::var_os("KDOCK_DEVICE_TEST_PID").unwrap());
            if mode == "launch" {
                use std::os::windows::process::CommandExt;
                let _child = command("sleep", &file)
                    .creation_flags(0x0800_0000)
                    .spawn()
                    .unwrap();
                let deadline = Instant::now() + Duration::from_secs(5);
                while !file.exists() && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                assert!(file.exists());
                return;
            }
            use std::io::Write;
            std::fs::File::create_new(file)
                .unwrap()
                .write_all(std::process::id().to_string().as_bytes())
                .unwrap();
            std::thread::sleep(Duration::from_secs(15));
        }
        fn stopped(pid: &Path) {
            use windows_sys::Win32::{
                Foundation::{CloseHandle, WAIT_OBJECT_0},
                System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
            };
            let pid = std::fs::read_to_string(pid)
                .unwrap()
                .parse::<u32>()
                .unwrap();
            unsafe {
                let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
                if !process.is_null() {
                    let rc = WaitForSingleObject(process, 2000);
                    CloseHandle(process);
                    assert_eq!(rc, WAIT_OBJECT_0);
                }
            }
        }
        #[test]
        fn cancel_and_timeout_after_start_reap_the_child() {
            let tmp = tempfile::tempdir().unwrap();
            for cancel in [true, false] {
                let path = tmp.path().join(if cancel { "cancel" } else { "timeout" });
                let err = run(
                    &mut command("sleep", &path),
                    "fixture",
                    Duration::from_secs(if cancel { 6 } else { 2 }),
                    4096,
                    None,
                    || cancel && path.exists(),
                )
                .err()
                .unwrap();
                assert!(err.contains(if cancel { "取消" } else { "超时" }), "{err}");
                stopped(&path);
            }
        }
        #[test]
        fn early_parent_exit_reaps_its_still_running_child() {
            let tmp = tempfile::tempdir().unwrap();
            let path = tmp.path().join("descendant");
            run(
                &mut command("launch", &path),
                "fixture",
                Duration::from_secs(8),
                4096,
                None,
                || false,
            )
            .unwrap();
            stopped(&path);
        }
    }
}
