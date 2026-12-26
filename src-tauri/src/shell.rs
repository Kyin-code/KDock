//! 跑本机命令 + 把它的输出**正确解成文本**。
//!
//! 为什么单独一个模块：这两件事以前在 `lib.rs`（工具页/编排的 local_run）和
//! `agent/tools.rs`（agent 的 local_run）各写了一份，结果踩了同一批坑：
//!
//!   1. **引号**：`Command::args(["/C", cmd])` 会被 Rust 再包一层引号，
//!      cmd 看到的是 `cmd /C "powershell ... -Command "Get-CimInstance ...""` ——
//!      内层引号被打乱，`$_`、`$env:x` 被外层吃掉、结尾的 `D:\` 被当成转义引号。
//!      所以这里用 `raw_arg` 把命令**原样**交给 cmd（cmd 自己解析）。
//!   2. **编码**：cmd/PowerShell 在中文系统上按 OEM 代码页（GBK/936）输出，
//!      直接 `from_utf8_lossy` 会得到一屏乱码（`10.opengl-2D������ת�ƶ�.gif`）。
//!      这里先按 UTF-8 严格解，再显式识别 GBK/CP936，最后用本机 OEM/ANSI
//!      代码页兜底，因此英文和 CI Windows 也能正确解中文输出。

use std::io::Read;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// 把一段字节解成文本：UTF-8 优先；非 UTF-8 先识别明确的 GBK 中文，
/// 否则按当前机器的 OEM/ANSI 代码页解。
pub fn decode(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.to_string();
    }
    #[cfg(windows)]
    {
        let oem = decode_code_page(bytes, 1 /* CP_OEMCP */);
        let ansi = decode_code_page(bytes, 0 /* CP_ACP */);
        let gbk = decode_code_page(bytes, 936 /* GBK / CP936 */);
        // CI 和英文 Windows 的 OEM 代码页是 437，会把 GBK 字节解成
        // `╓╨╬─`。本机代码页解不出任何非 ASCII 字母、而 CP936 能解出
        // CJK 时才采用 CP936，避免把 CP437 重音字符、日文或韩文误判成中文。
        if let Some(gbk_text) = gbk.as_ref() {
            if should_prefer_gbk(gbk_text, oem.as_deref()) {
                return gbk_text.clone();
            }
        }
        if let Some(s) = oem {
            return s;
        }
        if let Some(s) = ansi {
            return s;
        }
    }
    String::from_utf8_lossy(bytes).to_string()
}

#[cfg(windows)]
fn cjk_count(text: &str) -> usize {
    text.chars()
        .filter(|c| matches!(*c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF))
        .count()
}

#[cfg(windows)]
fn should_prefer_gbk(gbk: &str, oem: Option<&str>) -> bool {
    let gbk_cjk = cjk_count(gbk);
    if gbk_cjk == 0 || gbk.contains('\u{FFFD}') {
        return false;
    }
    let Some(oem_text) = oem else {
        return true;
    };
    // 本机 OEM 已经直接解出 CJK（如中文 Windows CP936/CP950），或解出日韩假名/谚文，就沿用 OEM。
    if cjk_count(oem_text) > 0 {
        return false;
    }
    let oem_cjk_or_kana = oem_text.chars().any(|c| {
        matches!(
            c as u32,
            0x3040..=0x30FF | 0xAC00..=0xD7AF
        )
    });
    if oem_cjk_or_kana {
        return false;
    }
    // 英文 Windows (CP437) 会把很多常见 GBK 中文（如"错误""命令""测试""输出""设备"）
    // 映射成零星希腊字母/重音字母 + 大量制表符/数学符号。如果 GBK 能解出有效汉字，
    // 而 OEM 里的非 ASCII 字符夹杂了制表/框线/数学符号，或者每 2 个非 ASCII 字节就能拼出 1 个汉字，
    // 优先采用 GBK。
    let oem_box_or_sym = oem_text
        .chars()
        .filter(|c| {
            matches!(
                *c as u32,
                0x2500..=0x259F | 0x00A6..=0x00BF | 0x2200..=0x22FF | 0x0370..=0x03FF
            )
        })
        .count();
    let local_letters = non_ascii_alpha_count(oem_text);
    local_letters == 0 || oem_box_or_sym > 0
}

#[cfg(windows)]
fn non_ascii_alpha_count(text: &str) -> usize {
    text.chars()
        .filter(|c| !c.is_ascii() && c.is_alphabetic())
        .count()
}

#[cfg(windows)]
fn decode_code_page(bytes: &[u8], code_page: u32) -> Option<String> {
    use std::os::raw::{c_char, c_int};
    extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            flags: u32,
            mb: *const c_char,
            cb: c_int,
            wc: *mut u16,
            cch: c_int,
        ) -> c_int;
    }
    if bytes.is_empty() {
        return Some(String::new());
    }
    let len = unsafe {
        MultiByteToWideChar(code_page, 0, bytes.as_ptr() as *const c_char, bytes.len() as c_int, std::ptr::null_mut(), 0)
    };
    if len <= 0 {
        return None;
    }
    let mut buf: Vec<u16> = vec![0; len as usize];
    let n = unsafe {
        MultiByteToWideChar(code_page, 0, bytes.as_ptr() as *const c_char, bytes.len() as c_int, buf.as_mut_ptr(), len)
    };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    Some(String::from_utf16_lossy(&buf))
}

/// 起一个跑本机命令的子进程（不弹窗、stdin 关掉、stdout/stderr 都接管道）。
/// 在指定工作目录起一个命令（跨平台参数与编码规则统一在这里）。
#[allow(dead_code)]
pub fn spawn_in(cmd: &str, cwd: Option<&std::path::Path>) -> std::io::Result<std::process::Child> {
    spawn_with_path(cmd, cwd, "")
}

fn spawn_with_path(
    cmd: &str,
    cwd: Option<&std::path::Path>,
    extra_path: &str,
) -> std::io::Result<std::process::Child> {
    #[cfg(windows)]
    let mut c = {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("cmd");
        // Windows `cmd /C` 在命令以 `"` 开头且后面还有引号时（即使末尾不是 `"`，
        // 如 `"C:\Program Files\python.exe" -c "print(1)" -u`）会按 Rule 2 剥掉首尾一对引号导致语法损坏。
        // 统一使用 `/S /C "<cmd>"` 让 cmd 仅剥离最外层包装引号，完整保留内层所有引号。
        c.raw_arg("/S").raw_arg("/C").raw_arg(format!("\"{cmd}\""));
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    };
    #[cfg(not(windows))]
    let mut c = {
        let mut c = std::process::Command::new("sh");
        c.args(["-c", cmd]);
        c
    };
    let prefix = extra_path.trim();
    if !prefix.is_empty() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let cur = std::env::var("PATH").unwrap_or_default();
        let next = if cur.is_empty() {
            prefix.to_string()
        } else {
            format!("{prefix}{sep}{cur}")
        };
        c.env("PATH", next);
    }
    if let Some(dir) = cwd {
        c.current_dir(dir);
    }
    c.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    crate::process_guard::spawn(&mut c)
}

/// 跑命令前先把几个目录塞到 PATH 最前面（通过环境变量传入，避免 shell 注入与特殊字符转义问题）。
pub fn run_with_path(
    cmd: &str,
    timeout_ms: u64,
    should_stop: &dyn Fn() -> bool,
    extra_path: &str,
) -> Result<(i32, String, String), String> {
    run_with_path_opt(cmd, timeout_ms, should_stop, extra_path, None)
}

/// 同 `run_with_path`，但带工作目录（给 workspace_run / workspace_test 用）。
pub fn run_with_path_in(
    cmd: &str,
    timeout_ms: u64,
    should_stop: &dyn Fn() -> bool,
    extra_path: &str,
    cwd: &std::path::Path,
) -> Result<(i32, String, String), String> {
    run_with_path_opt(cmd, timeout_ms, should_stop, extra_path, Some(cwd))
}

/// 跑完（或超时/被叫停）返回 (退出码, stdout, stderr)。文本已按本机代码页解好。
pub fn run(cmd: &str, timeout_ms: u64, should_stop: &dyn Fn() -> bool) -> Result<(i32, String, String), String> {
    run_with_path_opt(cmd, timeout_ms, should_stop, "", None)
}

#[allow(dead_code)]
pub fn run_in(
    cmd: &str,
    timeout_ms: u64,
    should_stop: &dyn Fn() -> bool,
    cwd: Option<&std::path::Path>,
) -> Result<(i32, String, String), String> {
    run_with_path_opt(cmd, timeout_ms, should_stop, "", cwd)
}

// Keep draining both pipes after the cap so that a noisy child cannot block.
const PIPE_HALF: usize = 512 * 1024;

#[derive(Default)]
pub(crate) struct PipeCapture {
    head: Vec<u8>,
    tail: std::collections::VecDeque<u8>,
    truncated: bool,
}

impl PipeCapture {
    fn push(&mut self, bytes: &[u8]) {
        let keep = bytes.len().min(PIPE_HALF - self.head.len());
        self.head.extend_from_slice(&bytes[..keep]);
        let rest = &bytes[keep..];
        let drop = (self.tail.len() + rest.len()).saturating_sub(PIPE_HALF);
        self.truncated |= drop > 0;
        self.tail.drain(..drop.min(self.tail.len()));
        self.tail.extend(&rest[rest.len().saturating_sub(PIPE_HALF)..]);
    }

    fn text(&self) -> String {
        let mut bytes = self.head.clone();
        if self.truncated {
            bytes.extend_from_slice(b"\n... [output truncated] ...\n");
        }
        bytes.extend(&self.tail);
        decode(&bytes)
    }
}

pub(crate) fn drain_pipe(mut reader: impl Read, buf: &Mutex<PipeCapture>) {
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buf.lock().unwrap_or_else(|e| e.into_inner()).push(&chunk[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

pub(crate) fn capture_pipe(reader: impl Read) -> String {
    let buf = Mutex::new(PipeCapture::default());
    drain_pipe(reader, &buf);
    buf.into_inner().unwrap_or_else(|e| e.into_inner()).text()
}

fn partial_tail(out_buf: &Arc<Mutex<PipeCapture>>, err_buf: &Arc<Mutex<PipeCapture>>) -> String {
    let out = out_buf.lock().map(|v| v.text()).unwrap_or_default();
    let err = err_buf.lock().map(|v| v.text()).unwrap_or_default();
    let mut parts = Vec::new();
    if !out.trim().is_empty() {
        let tail: String = out.chars().rev().take(800).collect::<String>().chars().rev().collect();
        parts.push(format!("已捕获 stdout 末尾：\n{}", tail.trim()));
    }
    if !err.trim().is_empty() {
        let tail: String = err.chars().rev().take(800).collect::<String>().chars().rev().collect();
        parts.push(format!("已捕获 stderr 末尾：\n{}", tail.trim()));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("\n{}", parts.join("\n"))
    }
}

fn run_with_path_opt(
    cmd: &str,
    timeout_ms: u64,
    should_stop: &dyn Fn() -> bool,
    extra_path: &str,
    cwd: Option<&std::path::Path>,
) -> Result<(i32, String, String), String> {
    let mut child = spawn_with_path(cmd, cwd, extra_path).map_err(|e| format!("起进程失败: {e}"))?;
    let job = crate::process_guard::CommandJob::assign(&child).ok();
    let out_buf = Arc::new(Mutex::new(PipeCapture::default()));
    let err_buf = Arc::new(Mutex::new(PipeCapture::default()));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let mut readers = 0usize;
    if let Some(stdout) = child.stdout.take() {
        let buf = out_buf.clone();
        let done = done_tx.clone();
        std::thread::spawn(move || {
            drain_pipe(stdout, &buf);
            let _ = done.send(());
        });
        readers += 1;
    }
    if let Some(stderr) = child.stderr.take() {
        let buf = err_buf.clone();
        let done = done_tx.clone();
        std::thread::spawn(move || {
            drain_pipe(stderr, &buf);
            let _ = done.send(());
        });
        readers += 1;
    }
    drop(done_tx);
    let start = Instant::now();
    let timeout = Duration::from_millis(timeout_ms.max(200));
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(s) => break s,
            None => {
                if should_stop() {
                    if let Some(job) = job.as_ref() {
                        job.terminate();
                        let _ = child.wait();
                    } else {
                        crate::process_guard::terminate_tree(&mut child);
                    }
                    let tail = partial_tail(&out_buf, &err_buf);
                    return Err(format!("用户停止了这条本机命令（进程已杀掉）{tail}"));
                }
                if start.elapsed() > timeout {
                    if let Some(job) = job.as_ref() {
                        job.terminate();
                        let _ = child.wait();
                    } else {
                        crate::process_guard::terminate_tree(&mut child);
                    }
                    let tail = partial_tail(&out_buf, &err_buf);
                    return Err(format!("命令超过 {}ms 没结束，已杀掉{tail}", timeout.as_millis()));
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
    };
    // A child launched with `start`/`Start-Process` may keep inherited pipe
    // handles after its launcher exits. Wait briefly for normal pipe drainage,
    // then return the bytes already captured instead of blocking the tool for
    // the lifetime of that detached process.
    let deadline = Instant::now() + Duration::from_millis(1500);
    let mut completed = 0usize;
    while completed < readers {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        match done_rx.recv_timeout(left) {
            Ok(()) => completed += 1,
            Err(_) => break,
        }
    }
    let out = out_buf.lock().map(|v| v.text()).unwrap_or_default();
    let err = err_buf.lock().map(|v| v.text()).unwrap_or_default();
    Ok((status.code().unwrap_or(-1), out, err))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pipe_drains_to_eof_while_retaining_bounded_head_and_tail() {
        let input = std::io::repeat(b'a').take((PIPE_HALF * 5) as u64).chain(&b"end"[..]);
        let text = capture_pipe(input);
        assert!(text.starts_with("aaa") && text.ends_with("end"));
        assert!(text.contains("output truncated"));
        assert!(text.len() <= PIPE_HALF * 2 + 64);
        assert_eq!(capture_pipe(&b"abc"[..]), "abc");
    }

    #[test]
    fn utf8_passes_through_and_gbk_is_decoded() {
        assert_eq!(decode("中文 abc".as_bytes()), "中文 abc");
        #[cfg(windows)]
        {
            // GBK 的"中文" = D6 D0 CE C4。结果不能取决于机器的 OEM 代码页；
            // 英文 CI Runner 的 CP437 会把它解成 `╓╨╬─`。
            let gbk = [0xD6u8, 0xD0, 0xCE, 0xC4];
            assert_eq!(decode(&gbk), "中文");
            let cp437 = decode_code_page(&gbk, 437).unwrap();
            let cp936 = decode_code_page(&gbk, 936).unwrap();
            assert_eq!(cp437, "╓╨╬─");
            assert_eq!(cp936, "中文");
            assert!(should_prefer_gbk(&cp936, Some(&cp437)));
            assert!(should_prefer_gbk("一", Some("╓")));
            assert!(!should_prefer_gbk("中文", Some("你好")));
            assert!(!should_prefer_gbk("中文", Some("café")));
        }
    }

    #[cfg(windows)]
    #[test]
    fn command_keeps_dollar_signs_and_backslashes() {
        // 这条以前会被外层引号搞坏：$_.Name 变成 .Name、D:\ 被当成转义引号
        let (code, out, _) = run(
            "powershell -NoProfile -Command \"$v = 41; Write-Output ('KDOCK_' + ($v + 1))\"",
            // Allow for a cold Windows PowerShell start on CI.
            60_000,
            &|| false,
        )
        .expect("跑得起来");
        assert_eq!(code, 0, "退出码应为 0，输出：{out}");
        assert!(out.contains("KDOCK_42"), "$_ / $var 不该被外层吃掉，实际输出：{out}");
        // 结尾反斜杠：以前会被当成转义引号
        let (_, out2, _) = run("cmd /C dir /b C:\\", 60_000, &|| false).expect("跑得起来");
        assert!(!out2.contains("syntax is incorrect"), "dir C:\\ 不该报语法错：{out2}");
    }

    #[cfg(windows)]
    #[test]
    fn stop_kills_the_whole_process_tree() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
        };

        fn process_alive(pid: u32) -> bool {
            unsafe {
                let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
                if handle.is_null() {
                    return false;
                }
                let rc = WaitForSingleObject(handle, 0);
                CloseHandle(handle);
                rc == WAIT_TIMEOUT
            }
        }

        let dir = std::env::temp_dir().join(format!(
            "kdock-shell-tree-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("child.pid");
        let script = format!(
            "$p = Start-Process -FilePath 'ping.exe' -ArgumentList '-n','60','127.0.0.1' \
             -WindowStyle Hidden -PassThru; \
             Set-Content -LiteralPath '{}' -Value $p.Id; Wait-Process -Id $p.Id",
            pid_file.display().to_string().replace('\'', "''")
        );
        let cmd = format!(
            "powershell -NoProfile -ExecutionPolicy Bypass -Command \"{}\"",
            script
        );

        let stop = Arc::new(AtomicBool::new(false));
        let monitor_stop = stop.clone();
        let monitor_pid = pid_file.clone();
        let monitor = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut pid = None;
            while Instant::now() < deadline {
                if let Ok(text) = std::fs::read_to_string(&monitor_pid) {
                    if let Ok(value) = text.trim().parse::<u32>() {
                        pid = Some(value);
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            // Give PowerShell enough time to actually own the child process.
            std::thread::sleep(Duration::from_millis(250));
            monitor_stop.store(true, Ordering::Release);
            pid
        });

        let started = Instant::now();
        let result = run(&cmd, 60_000, &|| stop.load(Ordering::Acquire));
        let pid = monitor.join().unwrap();
        assert!(started.elapsed() < Duration::from_secs(20), "stop should not wait for ping's timeout");
        assert!(
            result.as_ref().is_err_and(|e| e.contains("用户停止")),
            "command should report the user stop, got: {result:?}"
        );
        let pid = pid.expect("PowerShell did not record its child PID");
        let deadline = Instant::now() + Duration::from_secs(10);
        while process_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!process_alive(pid), "descendant process survived Stop: {pid}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn detached_child_holding_pipe_does_not_block_command_completion() {
        let dir = std::env::temp_dir().join(format!(
            "kdock-shell-pipe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("child.pid");
        let script = format!(
            "$p = Start-Process -FilePath 'ping.exe' -ArgumentList '-n','60','127.0.0.1' \
             -WindowStyle Hidden -PassThru; \
             Set-Content -LiteralPath '{}' -Value $p.Id; Write-Output 'started'",
            pid_file.display().to_string().replace('\'', "''")
        );
        let cmd = format!(
            "powershell -NoProfile -ExecutionPolicy Bypass -Command \"{}\"",
            script
        );
        let started = Instant::now();
        let (code, out, err) = run(&cmd, 15_000, &|| false).expect("launcher should complete");
        assert_eq!(code, 0, "stderr={err}");
        assert!(out.contains("started"));
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "detached child inherited stdout/stderr and blocked completion"
        );
        if let Ok(text) = std::fs::read_to_string(&pid_file) {
            if let Ok(pid) = text.trim().parse::<u32>() {
                let _ = std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn quoted_exe_with_quoted_and_unquoted_args_runs_cleanly() {
        let cmd = r#""C:\Windows\System32\cmd.exe" /C "echo hello_world" && echo tail_ok"#;
        let (code, out, err) = run(cmd, 8_000, &|| false).expect("quoted command should run");
        assert_eq!(code, 0, "stderr={err}");
        assert!(out.contains("hello_world"), "stdout={out}");
        assert!(out.contains("tail_ok"), "stdout={out}");
    }
}
