//! 外部子进程的统一登记与回收。
//!
//! KDock 会启动 adb / tshark / sigrok-cli / ffmpeg / ssh / MCP 等长期进程。
//! 其中 adb 这类客户端会再拉起 server；如果只杀直接子进程，server 会继续存活，
//! 甚至锁住 portable 目录里的 exe/dll。Windows 上用 Job Object 把整棵进程树收进
//! 同一个 kill-on-close job，退出（包括异常退出）时由系统统一回收。
//!
//! 关键点：必须先让 **KDock 自己**成为这个 Job 的成员，再启动任何子进程。
//! 否则 `adb start-server` 可能在父进程 `AssignProcessToJobObject` 之前就 fork 出
//! `adb server`，server 不在 Job 里，退出后仍会残留（实测可复现）。Job 成员的子进程
//! 会自动继承 Job 成员关系，所以先加入自己才没有竞态窗口。

use std::io;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
use std::os::windows::io::{AsHandle, AsRawHandle, OwnedHandle};

#[cfg(windows)]
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
#[cfg(windows)]
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_BREAKAWAY_OK, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
#[cfg(windows)]
use windows_sys::Win32::System::Threading::GetCurrentProcess;

#[cfg(windows)]
static TRACKED_PIDS: Mutex<Vec<(u32, OwnedHandle)>> = Mutex::new(Vec::new());
#[cfg(not(windows))]
static TRACKED_PIDS: Mutex<Vec<u32>> = Mutex::new(Vec::new());

#[cfg(windows)]
fn same_live_process(pid: u32, handle: HANDLE) -> bool {
    use windows_sys::Win32::System::Threading::{GetProcessId, WaitForSingleObject};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    // Keep the process object alive, and never fall back to a bare recycled PID.
    unsafe { GetProcessId(handle) == pid && WaitForSingleObject(handle, 0) == WAIT_TIMEOUT }
}
static JOB_ACTIVE: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
static JOB_HANDLE: Mutex<Option<usize>> = Mutex::new(None);

/// 在创建任何外部进程前调用。把 KDock 自身挂到 kill-on-close Job 上。
/// 子进程会继承这个 Job，因此 adb 自己 fork 出来的 server 也不会逃逸。
/// 重复调用是安全的；失败时返回提示，但程序仍可继续运行。
pub fn init() -> Option<String> {
    #[cfg(windows)]
    {
        let mut guard = match JOB_HANDLE.lock() {
            Ok(g) => g,
            Err(_) => return Some("进程回收器锁不可用".into()),
        };
        if guard.is_some() {
            return None;
        }
        unsafe {
            let job = match create_kill_job() {
                Ok(j) => j,
                Err(e) => return Some(e),
            };
            if AssignProcessToJobObject(job, GetCurrentProcess()) == 0 {
                let err = std::io::Error::last_os_error();
                CloseHandle(job);
                return Some(format!("AssignProcessToJobObject(self) 失败（{err}）"));
            }
            *guard = Some(job as usize);
            JOB_ACTIVE.store(true, Ordering::Release);
            None
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

#[cfg(windows)]
fn create_kill_job() -> Result<HANDLE, String> {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(format!(
                "CreateJobObject 失败（错误 {}）",
                std::io::Error::last_os_error()
            ));
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        // The updater installer is the only child allowed to explicitly break
        // away. It must survive KDock being closed so a silent update can finish
        // and restart the app; all other children still inherit the kill job.
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            CloseHandle(job);
            return Err(format!("SetInformationJobObject 失败（{err}）"));
        }
        Ok(job)
    }
}

/// 启动子进程。Windows 下 KDock 自己已经在 Job 中，子进程会自动继承成员关系；
/// 这里仍登记 PID，作为非 Windows / Job 初始化失败时的兜底。
pub fn spawn(cmd: &mut Command) -> io::Result<Child> {
    let child = cmd.spawn()?;
    // Windows Job 正常时不需要 PID 兜底。长期累积 PID 会在进程号复用后
    // 让 cleanup_all 误杀无关进程；只有 Job 初始化失败时才登记 PID。
    #[cfg(windows)]
    let track_pid = !JOB_ACTIVE.load(Ordering::Acquire);
    #[cfg(not(windows))]
    let track_pid = true;
    if track_pid {
        if let Ok(mut pids) = TRACKED_PIDS.lock() {
            #[cfg(windows)]
            if let Ok(handle) = child.as_handle().try_clone_to_owned() {
                pids.retain(|(pid, h)| same_live_process(*pid, h.as_raw_handle()));
                pids.push((child.id(), handle));
            }
            #[cfg(not(windows))]
            pids.push(child.id());
        }
    }
    Ok(child)
}

#[cfg(windows)]
fn terminate_tracked_tree(pid: u32, handle: HANDLE) {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(0x0800_0000)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if !same_live_process(pid, handle) {
        return;
    }
    if let Ok(mut helper) = cmd.spawn() {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            if matches!(helper.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let _ = helper.kill();
        let _ = helper.wait();
    }
}

/// Stop one spawned command and every process below it.
///
/// `Child::kill()` on Windows only terminates the direct `cmd.exe`/`powershell`
/// launcher. Tools such as J-Link, OpenOCD, adb, npx and `Start-Process` create
/// descendants which otherwise keep running (and keep the agent turn blocked).
/// `taskkill /T /F` walks the live process tree from the exact PID we spawned;
/// the direct kill remains as a fallback when taskkill is unavailable.
pub fn terminate_tree(child: &mut Child) {
    #[cfg(windows)]
    terminate_tracked_tree(child.id(), child.as_raw_handle());
    let _ = child.kill();
    let _ = child.wait();
}

/// Per-command Windows Job used to keep all descendants of one tool call
/// together even when its launcher exits before the children do.
pub struct CommandJob {
    #[cfg(windows)]
    handle: Option<HANDLE>,
}

impl CommandJob {
    pub fn assign(child: &Child) -> io::Result<Self> {
        #[cfg(windows)]
        {
            unsafe {
                let handle = create_command_job()
                    .map_err(|e| io::Error::new(io::ErrorKind::Other, e))?;
                if AssignProcessToJobObject(handle, child.as_raw_handle() as HANDLE) == 0 {
                    let err = io::Error::last_os_error();
                    CloseHandle(handle);
                    return Err(err);
                }
                Ok(Self { handle: Some(handle) })
            }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Ok(Self {})
        }
    }

    pub fn terminate(&self) {
        #[cfg(windows)]
        unsafe {
            if let Some(handle) = self.handle {
                let _ = TerminateJobObject(handle, 1);
            }
        }
    }
}

impl Drop for CommandJob {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            if let Some(handle) = self.handle.take() {
                CloseHandle(handle);
            }
        }
    }
}

/// A stdio launcher can spawn its server and exit immediately. It must not
/// execute user code until its private kill-on-close job owns it.
#[cfg(windows)]
pub(crate) fn spawn_interactive(cmd: &mut Command) -> Result<(Child, OwnedHandle), String> {
    use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    let mut child = spawn(cmd).map_err(|e| e.to_string())?;
    let started = interactive_job(child.as_raw_handle()).and_then(|job| {
        crate::device_command::resume_primary(&child)?;
        Ok(job)
    });
    match started {
        Ok(job) => Ok((child, job)),
        Err(error) => {
            // Assignment failed or the initial thread is still suspended.
            // Do not wait on its pipes or on an external taskkill invocation.
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("启动受控进程失败：{error}"))
        }
    }
}

#[cfg(windows)]
pub(crate) fn interactive_job(process: HANDLE) -> Result<std::os::windows::io::OwnedHandle, String> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    let job = create_command_job()?;
    // create_command_job returns a fresh handle. OwnedHandle also closes it on assignment failure.
    let owned = unsafe { OwnedHandle::from_raw_handle(job) };
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if unsafe {
        SetInformationJobObject(job, JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of_val(&info) as u32)
    } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    if unsafe { AssignProcessToJobObject(job, process) } == 0 {
        return Err(io::Error::last_os_error().to_string());
    }
    Ok(owned)
}

#[cfg(windows)]
fn create_command_job() -> Result<HANDLE, String> {
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return Err(format!(
                "CreateJobObject(command) 失败（{}）",
                std::io::Error::last_os_error()
            ));
        }
        Ok(job)
    }
}

/// 应用退出时集中回收。Windows 下 KDock 自身在 KILL_ON_JOB_CLOSE 的 Job 中：
/// 不能在这里调用 `TerminateJobObject` 或 `CloseHandle`，否则会立即杀死 KDock 自身
/// 导致退出码为 1 并中断后续收尾；进程正常退出时操作系统会自动关闭 Job 句柄并回收所有子进程。
/// 这里只对 Job 未生效时登记过的 PID 做兜底清理，不会按名字误杀用户自己开的同名程序。
pub fn cleanup_all() {
    #[cfg(windows)]
    {
        // Intentionally keep JOB_HANDLE alive until process exit so Windows
        // reaps child processes via JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE without
        // terminating KDock mid-shutdown.
        if JOB_ACTIVE.load(Ordering::Acquire) {
            return;
        }
    }

    let pids = TRACKED_PIDS
        .lock()
        .map(|mut p| std::mem::take(&mut *p))
        .unwrap_or_default();
    #[cfg(windows)]
    for (pid, handle) in pids {
        terminate_tracked_tree(pid, handle.as_raw_handle());
    }
    #[cfg(not(windows))]
    {
        for pid in pids {
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::io::AsRawHandle;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    #[test]
    fn fallback_rejects_wrong_or_exited_process_handles() {
        let handle = unsafe { GetCurrentProcess() };
        assert!(same_live_process(std::process::id(), handle));
        assert!(!same_live_process(0, handle));
    }

    struct TestJob(HANDLE);
    impl Drop for TestJob {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn process_alive(pid: u32) -> bool {
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if h.is_null() {
                return false;
            }
            let rc = WaitForSingleObject(h, 0);
            CloseHandle(h);
            rc == WAIT_TIMEOUT
        }
    }

    #[test]
    fn closing_job_reaps_grandchild_process() {
        let dir = std::env::temp_dir().join(format!("kdock-job-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("grandchild.pid");
        let script = format!(
            "Start-Sleep -Milliseconds 600; \
             $p=Start-Process -FilePath 'ping.exe' -ArgumentList '-n','60','127.0.0.1' \
             -WindowStyle Hidden -PassThru; \
             Set-Content -LiteralPath '{}' -Value $p.Id; $p.WaitForExit()",
            pid_file.display().to_string().replace('\'', "''")
        );
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script]);
        let mut launcher = cmd.spawn().expect("start launcher");
        let job = TestJob(create_kill_job().expect("create test job"));
        let assigned =
            unsafe { AssignProcessToJobObject(job.0, launcher.as_raw_handle() as HANDLE) };
        assert_ne!(assigned, 0, "assign launcher to job: {}", io::Error::last_os_error());

        let start = Instant::now();
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    break pid;
                }
            }
            // Hosted CI can cold-start Windows PowerShell significantly
            // slower than a developer machine. Keep a generous startup budget
            // so this still tests tree reaping rather than shell latency.
            if start.elapsed() > Duration::from_secs(30) {
                let _ = launcher.kill();
                panic!("grandchild PID file was not produced");
            }
            std::thread::sleep(Duration::from_millis(80));
        };
        assert!(process_alive(pid), "grandchild should be running before job close");

        drop(job); // kill-on-close: launcher and its ping.exe child
        let _ = launcher.wait();
        assert!(!same_live_process(launcher.id(), launcher.as_raw_handle()));
        let deadline = Instant::now() + Duration::from_secs(10);
        while process_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!process_alive(pid), "grandchild survived closing the job");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
