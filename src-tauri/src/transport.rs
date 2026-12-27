//! 传输抽象：串口 / TCP / UDP / SSH 都收敛成同一个 [`Conn`]。
//!
//! UI 只依赖这一层，命令层里没有任何 `if 是串口 … else if 是 TCP …` 的分支。
//! HEX 编解码与行尾处理不在这一层——它们只有 `kdock-core` 里那一份。
//!
//! SSH 走系统自带的 OpenSSH 客户端（`ssh.exe`，Win10 1809 起是可选组件），
//! 用管道当"终端"：远端 PTY（`-tt`）的输入输出就是我们的收发通道，
//! 于是传输页、命令表、中控编排、Agent 都能拿它当一条普通连接用。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
#[cfg(not(windows))]
use serialport::SerialPort;

use kdock_core::net::{connect_tcp_from, NetError, TcpServer, UdpEndpoint};
use kdock_core::SerialConfig;

/// 读超时。所有实现都用它，好让 reader 线程周期性检查停止开关。
pub const POLL_TIMEOUT: Duration = Duration::from_millis(50);
/// 写超时：TCP 对端挂死时不能让发送命令、断开和升级永久卡住。
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

/// 读线程的"空闲"判定：这些错误表示**当前没有数据**，不该让读线程退出。
/// 串口、TCP、UDP 三种实现共用这一条判定。
pub fn is_idle_read_error(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::Interrupted
            | std::io::ErrorKind::WouldBlock
    )
}

/// 连接参数。`mode` 决定后面读哪几个字段。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum Endpoint {
    Serial {
        port: String,
        config: SerialConfig,
    },
    TcpClient {
        host: String,
        port: u16,
        #[serde(default)]
        local_addr: Option<String>,
    },
    TcpServer {
        #[serde(default)]
        host: Option<String>,
        port: u16,
    },
    Udp {
        local_port: u16,
        #[serde(default)]
        local_addr: Option<String>,
        #[serde(default)]
        remote_host: String,
        #[serde(default)]
        remote_port: u16,
    },
    /// SSH：交给系统 ssh.exe 跑一个远端 shell，收发都走它的管道
    Ssh {
        host: String,
        #[serde(default)]
        port: u16,
        #[serde(default)]
        user: String,
        #[serde(default, alias = "authMode")]
        auth_mode: String,
        #[serde(default, alias = "keyPath")]
        key_path: String,
        /// 密码模式走 plink，留空时使用 OpenSSH。
        #[serde(default)]
        password: String,
        /// 追加的 ssh 参数（例如 -i 私钥、-L 转发）
        #[serde(default)]
        extra: String,
    },
}

impl Endpoint {
    pub fn mode(&self) -> &'static str {
        match self {
            Endpoint::Serial { .. } => "serial",
            Endpoint::TcpClient { .. } => "tcp_client",
            Endpoint::TcpServer { .. } => "tcp_server",
            Endpoint::Udp { .. } => "udp",
            Endpoint::Ssh { .. } => "ssh",
        }
    }

    pub fn label(&self) -> String {
        match self {
            Endpoint::Serial { port, config } => format!("{port} @ {}", config.summary()),
            Endpoint::TcpClient {
                host,
                port,
                local_addr,
            } => match local_addr.as_deref().filter(|s| !s.is_empty()) {
                Some(local) => format!("TCP {host}:{port} @ {local}"),
                None => format!("TCP {host}:{port}"),
            },
            Endpoint::TcpServer { host, port } => {
                let h = host
                    .as_deref()
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .unwrap_or("0.0.0.0");
                format!("TCP 监听 {h}:{port}")
            }
            Endpoint::Udp {
                local_port,
                local_addr,
                remote_host,
                remote_port,
            } => {
                let local = local_addr
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("0.0.0.0");
                if remote_host.is_empty() || *remote_port == 0 {
                    format!("UDP 本地 {local}:{local_port}")
                } else {
                    format!("UDP {local}:{local_port} <-> {remote_host}:{remote_port}")
                }
            }
            Endpoint::Ssh { host, port, user, .. } => {
                let p = if *port == 0 { 22 } else { *port };
                if user.is_empty() {
                    format!("SSH {host}:{p}")
                } else {
                    format!("SSH {user}@{host}:{p}")
                }
            }
        }
    }
}

fn net_to_io(e: NetError) -> std::io::Error {
    // 保留 kind：读超时等"空闲"情况必须能被读线程识别，否则 UDP 读线程
    // 会在第一个空闲 poll 周期就退出。
    match e {
        NetError::Io { kind, msg } => std::io::Error::new(kind, msg),
        other => std::io::Error::new(std::io::ErrorKind::Other, other.to_string()),
    }
}

/// 平台串口句柄：Windows 使用 `FILE_FLAG_OVERLAPPED` 异步重叠句柄实现真正的全双工收发，
/// 彻底消除同步 `ReadFile`（20~50ms 轮询超时）在内核 `FILE_OBJECT` 锁上阻塞并发 `WriteFile` 的额外延时。
#[cfg(windows)]
pub type PlatformSerial = WinSerialPort;
#[cfg(not(windows))]
pub type PlatformSerial = Box<dyn SerialPort>;

#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct WinCommTimeouts {
    read_interval_timeout: u32,
    read_total_timeout_multiplier: u32,
    read_total_timeout_constant: u32,
    write_total_timeout_multiplier: u32,
    write_total_timeout_constant: u32,
}

fn clamp_win_timeout_ms(d: Duration) -> u32 {
    u128::min(d.as_millis(), u32::MAX as u128 - 1) as u32
}

/// 构造 Windows `COMMTIMEOUTS`：读超时跟随分帧轮询周期（4~50ms），写超时固定维持 `WRITE_TIMEOUT`（5s）。
/// 避免共享句柄的 `WriteTotalTimeoutConstant` 跟着读轮询超时一起压到 4~20ms，
/// 导致低波特率或开启 RTS/CTS / XON/XOFF 流控时 `WriteFile` 提前返回 0 字节（`WriteZero`）。
fn build_win_serial_timeouts(read_timeout: Duration, write_timeout: Duration) -> WinCommTimeouts {
    WinCommTimeouts {
        read_interval_timeout: u32::MAX,
        read_total_timeout_multiplier: u32::MAX,
        read_total_timeout_constant: clamp_win_timeout_ms(read_timeout),
        write_total_timeout_multiplier: 0,
        write_total_timeout_constant: clamp_win_timeout_ms(write_timeout),
    }
}

#[cfg(windows)]
fn format_win_serial_path(port: &str) -> Vec<u16> {
    let mut name = Vec::<u16>::with_capacity(4 + port.len() + 1);
    if !port.starts_with('\\') {
        name.extend(r"\\.\".encode_utf16());
    }
    name.extend(port.encode_utf16());
    name.push(0);
    name
}

#[cfg(windows)]
fn set_dcb_bit(dcb: &mut windows_sys::Win32::Devices::Communication::DCB, bit: u32, value: bool) {
    if value {
        dcb._bitfield |= 1 << bit;
    } else {
        dcb._bitfield &= !(1 << bit);
    }
}

#[cfg(windows)]
fn set_dcb_2bit(dcb: &mut windows_sys::Win32::Devices::Communication::DCB, shift: u32, value: u32) {
    dcb._bitfield &= !(0b11 << shift);
    dcb._bitfield |= (value & 0b11) << shift;
}

#[cfg(windows)]
fn configure_win_dcb(
    dcb: &mut windows_sys::Win32::Devices::Communication::DCB,
    params: &kdock_core::PortParams,
) {
    use windows_sys::Win32::Devices::Communication::{
        EVENPARITY, NOPARITY, ODDPARITY, ONESTOPBIT, TWOSTOPBITS,
    };
    dcb.DCBlength = std::mem::size_of::<windows_sys::Win32::Devices::Communication::DCB>() as u32;
    dcb.BaudRate = params.baud;
    dcb.ByteSize = match params.data_bits {
        serialport::DataBits::Five => 5,
        serialport::DataBits::Six => 6,
        serialport::DataBits::Seven => 7,
        serialport::DataBits::Eight => 8,
    };
    dcb.Parity = match params.parity {
        serialport::Parity::None => NOPARITY,
        serialport::Parity::Odd => ODDPARITY,
        serialport::Parity::Even => EVENPARITY,
    };
    dcb.StopBits = match params.stop_bits {
        serialport::StopBits::One => ONESTOPBIT,
        serialport::StopBits::Two => TWOSTOPBITS,
    };
    dcb.XonChar = 17;
    dcb.XoffChar = 19;
    dcb.ErrorChar = 0;
    dcb.EofChar = 26;

    set_dcb_bit(dcb, 0, true); // fBinary
    set_dcb_bit(dcb, 1, params.parity != serialport::Parity::None); // fParity
    set_dcb_bit(dcb, 3, false); // fOutxDsrFlow
    set_dcb_2bit(dcb, 4, if params.dtr { 1 } else { 0 }); // fDtrControl (Enable / Disable)
    set_dcb_bit(dcb, 6, false); // fDsrSensitivity
    set_dcb_bit(dcb, 10, false); // fErrorChar
    set_dcb_bit(dcb, 11, false); // fNull
    set_dcb_bit(dcb, 14, false); // fAbortOnError

    match params.flow_control {
        serialport::FlowControl::None => {
            set_dcb_bit(dcb, 2, false); // fOutxCtsFlow
            set_dcb_2bit(dcb, 12, if params.rts { 1 } else { 0 }); // fRtsControl
            set_dcb_bit(dcb, 8, false); // fOutX
            set_dcb_bit(dcb, 9, false); // fInX
        }
        serialport::FlowControl::Software => {
            set_dcb_bit(dcb, 2, false);
            set_dcb_2bit(dcb, 12, if params.rts { 1 } else { 0 });
            set_dcb_bit(dcb, 8, true);
            set_dcb_bit(dcb, 9, true);
        }
        serialport::FlowControl::Hardware => {
            set_dcb_bit(dcb, 2, true);
            set_dcb_2bit(dcb, 12, 1); // RTS_CONTROL_ENABLE（与 serialport-rs 保持一致）
            set_dcb_bit(dcb, 8, false);
            set_dcb_bit(dcb, 9, false);
        }
    }
}

#[cfg(windows)]
struct WinSerialHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WinSerialHandle {}
#[cfg(windows)]
unsafe impl Sync for WinSerialHandle {}

#[cfg(windows)]
impl Drop for WinSerialHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::IO::CancelIoEx;
        unsafe {
            CancelIoEx(self.0, std::ptr::null());
            CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
struct WinEvent(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for WinEvent {}

#[cfg(windows)]
impl WinEvent {
    fn new() -> std::io::Result<Self> {
        use windows_sys::Win32::System::Threading::CreateEventW;
        let h = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if h.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        Ok(Self(h))
    }

    fn reset(&self) -> std::io::Result<()> {
        use windows_sys::Win32::System::Threading::ResetEvent;
        if unsafe { ResetEvent(self.0) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for WinEvent {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            CloseHandle(self.0);
        }
    }
}

#[cfg(windows)]
pub struct WinSerialPort {
    inner: std::sync::Arc<WinSerialHandle>,
    read_event: Option<WinEvent>,
    write_event: Option<WinEvent>,
}

#[cfg(windows)]
impl WinSerialPort {
    fn from_overlapped_handle(handle: windows_sys::Win32::Foundation::HANDLE) -> Self {
        Self {
            inner: std::sync::Arc::new(WinSerialHandle(handle)),
            read_event: None,
            write_event: None,
        }
    }

    pub fn open(
        port: &str,
        params: &kdock_core::PortParams,
        read_timeout: Duration,
    ) -> std::io::Result<Self> {
        use windows_sys::Win32::Devices::Communication::{
            EscapeCommFunction, GetCommState, SetCommState, CLRDTR, CLRRTS, DCB, SETDTR, SETRTS,
        };
        use windows_sys::Win32::Foundation::{
            GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
        };

        let path = format_win_serial_path(port);
        let handle = unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let mut com = Self::from_overlapped_handle(handle);

        let mut dcb: DCB = unsafe { std::mem::zeroed() };
        dcb.DCBlength = std::mem::size_of::<DCB>() as u32;
        if unsafe { GetCommState(com.inner.0, &mut dcb) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        configure_win_dcb(&mut dcb, params);
        if unsafe { SetCommState(com.inner.0, &dcb) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        com.set_read_timeout(read_timeout)?;
        let _ = unsafe {
            EscapeCommFunction(com.inner.0, if params.dtr { SETDTR } else { CLRDTR })
        };
        if params.flow_control != serialport::FlowControl::Hardware {
            let _ = unsafe {
                EscapeCommFunction(com.inner.0, if params.rts { SETRTS } else { CLRRTS })
            };
        }
        Ok(com)
    }

    pub fn try_clone(&self) -> std::io::Result<Self> {
        Ok(Self {
            inner: self.inner.clone(),
            read_event: None,
            write_event: None,
        })
    }

    pub fn cancel_io(&self) {
        use windows_sys::Win32::System::IO::CancelIoEx;
        unsafe {
            CancelIoEx(self.inner.0, std::ptr::null());
        }
    }

    pub fn set_read_timeout(&mut self, read_timeout: Duration) -> std::io::Result<()> {
        use windows_sys::Win32::Devices::Communication::{SetCommTimeouts, COMMTIMEOUTS};
        let t = build_win_serial_timeouts(read_timeout, WRITE_TIMEOUT);
        let raw = COMMTIMEOUTS {
            ReadIntervalTimeout: t.read_interval_timeout,
            ReadTotalTimeoutMultiplier: t.read_total_timeout_multiplier,
            ReadTotalTimeoutConstant: t.read_total_timeout_constant,
            WriteTotalTimeoutMultiplier: t.write_total_timeout_multiplier,
            WriteTotalTimeoutConstant: t.write_total_timeout_constant,
        };
        if unsafe { SetCommTimeouts(self.inner.0, &raw) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn write_data_terminal_ready(&mut self, level: bool) -> std::io::Result<()> {
        use windows_sys::Win32::Devices::Communication::{EscapeCommFunction, CLRDTR, SETDTR};
        if unsafe { EscapeCommFunction(self.inner.0, if level { SETDTR } else { CLRDTR }) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn write_request_to_send(&mut self, level: bool) -> std::io::Result<()> {
        use windows_sys::Win32::Devices::Communication::{EscapeCommFunction, CLRRTS, SETRTS};
        if unsafe { EscapeCommFunction(self.inner.0, if level { SETRTS } else { CLRRTS }) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn bytes_to_read(&self) -> std::io::Result<u32> {
        use windows_sys::Win32::Devices::Communication::{ClearCommError, COMSTAT};
        let mut errors: u32 = 0;
        let mut stat: COMSTAT = unsafe { std::mem::zeroed() };
        if unsafe { ClearCommError(self.inner.0, &mut errors, &mut stat) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(stat.cbInQue)
    }

    pub fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_IO_PENDING};
        use windows_sys::Win32::Storage::FileSystem::ReadFile;
        use windows_sys::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};

        if buf.is_empty() {
            return Ok(0);
        }
        if self.read_event.is_none() {
            self.read_event = Some(WinEvent::new()?);
        }
        let ev = self.read_event.as_ref().expect("read event");
        ev.reset()?;
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = ev.0;
        let mut len: u32 = 0;
        let ok = unsafe {
            ReadFile(
                self.inner.0,
                buf.as_mut_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut len,
                &mut ov,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                if unsafe { GetOverlappedResult(self.inner.0, &ov, &mut len, 1) } == 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else {
                return Err(std::io::Error::from_raw_os_error(err as i32));
            }
        }
        if len > 0 {
            Ok(len as usize)
        } else {
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Operation timed out",
            ))
        }
    }

    pub fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_IO_PENDING};
        use windows_sys::Win32::Storage::FileSystem::WriteFile;
        use windows_sys::Win32::System::IO::{GetOverlappedResult, OVERLAPPED};

        if buf.is_empty() {
            return Ok(0);
        }
        if self.write_event.is_none() {
            self.write_event = Some(WinEvent::new()?);
        }
        let ev = self.write_event.as_ref().expect("write event");
        ev.reset()?;
        let mut ov: OVERLAPPED = unsafe { std::mem::zeroed() };
        ov.hEvent = ev.0;
        let mut len: u32 = 0;
        let ok = unsafe {
            WriteFile(
                self.inner.0,
                buf.as_ptr(),
                buf.len().min(u32::MAX as usize) as u32,
                &mut len,
                &mut ov,
            )
        };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                if unsafe { GetOverlappedResult(self.inner.0, &ov, &mut len, 1) } == 0 {
                    return Err(std::io::Error::last_os_error());
                }
            } else {
                return Err(std::io::Error::from_raw_os_error(err as i32));
            }
        }
        Ok(len as usize)
    }

    pub fn flush(&mut self) -> std::io::Result<()> {
        use windows_sys::Win32::Storage::FileSystem::FlushFileBuffers;
        if unsafe { FlushFileBuffers(self.inner.0) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(windows)]
fn set_serial_read_timeout(port: &mut PlatformSerial, read_timeout: Duration) -> std::io::Result<()> {
    port.set_read_timeout(read_timeout)
}

#[cfg(not(windows))]
fn set_serial_read_timeout(port: &mut PlatformSerial, read_timeout: Duration) -> std::io::Result<()> {
    port.set_timeout(read_timeout)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e.to_string()))
}

/// 一条已经建立的双向连接。
pub enum Conn {
    Serial(PlatformSerial),
    Tcp(TcpStream),
    Udp(UdpEndpoint),
    Ssh(SshConn),
}

/* ───────────────────────── SSH（系统 ssh.exe + 管道） ───────────────────────── */

/// 找系统的 ssh.exe：PATH 优先，其次 Windows 自带的那个目录。
pub fn find_ssh() -> Option<PathBuf> {
    if let Ok(path) = std::env::var("PATH") {
        for d in path.split(';').filter(|s| !s.trim().is_empty()) {
            let p = std::path::Path::new(d).join("ssh.exe");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    for c in [
        "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
        "C:\\Program Files\\OpenSSH\\ssh.exe",
    ] {
        let p = std::path::Path::new(c);
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    None
}

/// 找 PuTTY 的 plink.exe：**密码登录只能靠它** ——
/// Windows 自带的 ssh.exe 在"要密码"时只从控制台读，管道里预先写好的密码它看不见
/// （实测：`echo pw | ssh ...` 会一直卡在密码提示上）。plink 支持 `-pw`，一次给足。
pub fn find_plink() -> Option<PathBuf> {
    crate::env_setup::find_tool(
        "plink.exe",
        "%ENVDIR%\\plink;%ENVDIR%\\putty;%ProgramFiles%\\PuTTY;%ProgramFiles(x86)%\\PuTTY;%ENVDIR%",
    )
}

/// plink 的"主机指纹"缓存（首次连接探测到之后存这儿；文件由 lib.rs 启动时告知）
static HOSTKEY_FILE: std::sync::Mutex<Option<PathBuf>> = std::sync::Mutex::new(None);

pub fn set_hostkey_cache(p: PathBuf) {
    if let Ok(mut g) = HOSTKEY_FILE.lock() {
        *g = Some(p);
    }
}

fn valid_hostkey(endpoint: &str, fp: &str) -> bool {
    let Some((host, port)) = endpoint.rsplit_once(':') else {
        return false;
    };
    if host.is_empty()
        || host.chars().any(|c| c.is_whitespace() || c.is_control())
        || !matches!(port.parse::<u16>(), Ok(1..))
    {
        return false;
    }
    if fp == HOSTKEY_REGISTRY_SENTINEL {
        return true;
    }
    if let Some(b64) = fp.strip_prefix("SHA256:") {
        let value = b64.strip_suffix('=').unwrap_or(b64);
        return value.len() == 43
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'));
    }
    let hex = fp.strip_prefix("MD5:").unwrap_or(fp);
    hex.split(':').count() == 16
        && hex
            .split(':')
            .all(|v| v.len() == 2 && v.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn read_hostkeys(
    path: &std::path::Path,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let mut keys = std::collections::BTreeMap::new();
    let Some(bytes) = crate::atomic_file::read(path)? else {
        return Ok(keys);
    };
    let invalid = || {
        format!(
            "主机指纹文件 {} 损坏，已保留原件，请检查后再连接",
            path.display()
        )
    };
    let text = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let (endpoint, fp) = line.split_once(' ').ok_or_else(invalid)?;
        if !valid_hostkey(endpoint, fp) || keys.insert(endpoint.into(), fp.into()).is_some() {
            return Err(invalid());
        }
    }
    if keys.is_empty() {
        return Err(invalid());
    }
    Ok(keys)
}

fn hostkey_get(host: &str, port: u16) -> Result<Option<String>, String> {
    let guard = HOSTKEY_FILE.lock().map_err(|_| "主机指纹锁不可用")?;
    let Some(path) = guard.as_ref() else {
        return Ok(None);
    };
    Ok(read_hostkeys(path)?.remove(&format!("{host}:{port}")))
}

fn store_hostkey(path: &std::path::Path, endpoint: String, fp: &str) -> Result<(), String> {
    if !valid_hostkey(&endpoint, fp) {
        return Err("主机地址或指纹格式错误".into());
    }
    let mut keys = read_hostkeys(path)?;
    if let Some(old) = keys.get(&endpoint) {
        if old != HOSTKEY_REGISTRY_SENTINEL && old != fp {
            return Err("主机指纹已变更，请先核对原记录".into());
        }
    }
    keys.insert(endpoint, fp.into());
    let text: String = keys
        .into_iter()
        .map(|(key, value)| format!("{key} {value}\n"))
        .collect();
    crate::atomic_file::write(path, text.as_bytes())
}

fn hostkey_put(host: &str, port: u16, fp: &str) -> Result<(), String> {
    let guard = HOSTKEY_FILE.lock().map_err(|_| "主机指纹锁不可用")?;
    if let Some(path) = guard.as_ref() {
        store_hostkey(path, format!("{host}:{port}"), fp)?;
    }
    Ok(())
}

/// plink 遇到"没缓存过的主机"时，会在 -batch 模式下把指纹打印出来然后放弃 ——
/// 我们把它抠出来（等于 TOFU：首次信任 + 之后钉死），下次连接就用 -hostkey 对上。
fn parse_plink_fingerprint(text: &str) -> Option<String> {
    if let Some(i) = text.find("SHA256:") {
        let rest = &text[i..];
        let fp: String = rest.chars().take_while(|c| !c.is_whitespace()).collect();
        if fp.len() > 12 {
            return Some(fp);
        }
    }
    // 老版本 plink 打的是 MD5 那种 xx:xx:xx:… 的指纹
    for line in text.lines() {
        let t = line.trim();
        if t.len() >= 47 && t.matches(':').count() >= 15 && t.split_whitespace().count() <= 3 {
            return Some(t.split_whitespace().last().unwrap_or(t).to_string());
        }
    }
    None
}

/// 支持引号的参数切分（不把 Windows 路径里的反斜杠当转义符），
/// 确保 `-i "C:\Users\John Doe\.ssh\id_ed25519"` 这类含空格路径完整传入。
fn split_cli_args(input: &str) -> Vec<String> {
    parse_cli_args(input).unwrap_or_default()
}

fn parse_cli_args(input: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut in_token = false;
    for ch in input.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            in_token = true;
            continue;
        }
        if ch.is_whitespace() {
            if in_token {
                out.push(std::mem::take(&mut cur));
                in_token = false;
            }
            continue;
        }
        cur.push(ch);
        in_token = true;
    }
    if quote.is_some() {
        return Err("SSH 附加参数引号未闭合".into());
    }
    if in_token {
        out.push(cur);
    }
    Ok(out)
}

fn identity_file(value: &str, home: Option<&std::path::Path>) -> Result<String, String> {
    let raw = value.trim();
    if raw.is_empty() || raw.chars().any(char::is_control) {
        return Err("请指定有效的 SSH 私钥文件".into());
    }
    let head = raw.split(['/', '\\']).next().unwrap_or("");
    let path = if head == "~" || head == "$HOME" || head.eq_ignore_ascii_case("%USERPROFILE%") {
        let root = home.ok_or("无法确定本机用户目录，请使用私钥绝对路径")?;
        let relative = raw[head.len()..].trim_start_matches(['/', '\\']);
        if std::path::Path::new(relative).has_root() || relative.contains(':') {
            return Err("用户目录前缀后请输入相对路径".into());
        }
        root.join(relative)
    } else {
        if raw.starts_with(['~', '$', '%']) {
            return Err("私钥目录前缀仅支持 ~、$HOME 或 %USERPROFILE%".into());
        }
        PathBuf::from(raw)
    };
    if !path.is_file() {
        return Err("SSH 私钥不存在、无法访问或不是普通文件，请检查密钥选择".into());
    }
    path.into_os_string().into_string().map_err(|_| "SSH 私钥路径编码无效".into())
}

fn ssh_options(
    mode: &str, key: &str, password: &str, extra: &str, home: Option<&std::path::Path>,
) -> Result<Vec<String>, String> {
    let explicit = !key.trim().is_empty();
    match mode {
        "password" if password.is_empty() => return Err("密码认证需要填写密码".into()),
        "key" if !password.is_empty() => return Err("密钥认证时请清空密码".into()),
        "" | "key" | "password" => {}
        _ => return Err("不支持的 SSH 认证方式".into()),
    }
    if extra.contains(['\r', '\n', '\0']) {
        return Err("SSH 附加参数不能包含换行或空字符".into());
    }
    let tokens = parse_cli_args(extra)?;
    let mut iter = tokens.iter();
    let mut result = Vec::new();
    let mut identity = None;
    while let Some(arg) = iter.next() {
        if !arg.starts_with('-') || arg == "-" || arg == "--" {
            return Err("附加参数只填选项，请勿输入完整 SSH 命令或裸路径；私钥用 -i 加带引号的路径".into());
        }
        if matches!(arg.as_str(), "-pw" | "-pwfile") {
            return Err("请使用密码输入框，不要在附加参数中填写密码".into());
        }
        let needs_value = matches!(arg.as_str(),
            "-i" | "-o" | "-L" | "-R" | "-D" | "-p" | "-P" | "-l" | "-J" | "-F" |
            "-B" | "-b" | "-c" | "-E" | "-e" | "-I" | "-m" | "-O" | "-Q" | "-S" |
            "-W" | "-w" | "-hostkey" | "-load" | "-proxycmd" | "-loghost" | "-nc");
        let value = if needs_value {
            Some(iter.next().filter(|s| !s.trim().is_empty() && !s.starts_with('-'))
                .ok_or("SSH 选项缺少参数值，含空格的值请加引号")?)
        } else { None };
        if let Some(attached) = arg.strip_prefix("-i") {
            if explicit || identity.is_some() {
                return Err("请勿同时使用密钥文件和 -i，也不要重复指定 -i".into());
            }
            identity = Some(value.map(String::as_str).unwrap_or(attached));
            continue;
        }
        result.push(arg.clone());
        if let Some(v) = value { result.push(v.clone()); }
    }
    let identity = if explicit { Some(key) } else { identity };
    if let Some(path) = identity {
        if !password.is_empty() || mode == "password" {
            return Err("密码和密钥认证不能同时指定，请清空密码或移除私钥".into());
        }
        result.extend(["-i".into(), identity_file(path, home)?]);
    } else if mode == "key" {
        return Err("密钥认证需要选择私钥文件".into());
    }
    Ok(result)
}

fn plink_args(host: &str, port: u16, user: &str, password: &str, extra: &str, hostkey: Option<&str>, cmd: Option<&str>) -> Vec<String> {
    let mut a: Vec<String> = vec!["-ssh".into(), "-P".into(), port.to_string()];
    if !user.is_empty() {
        a.push("-l".into());
        a.push(user.to_string());
    }
    a.push("-pw".into());
    a.push(password.to_string());
    a.push("-batch".into());
    // 交互式会话（cmd=None）必须显式加 -t，否则 plink 检测到管道 stdin 会默认关闭 PTY
    if cmd.is_none() {
        a.push("-t".into());
    }
    if let Some(k) = hostkey {
        a.push("-hostkey".into());
        a.push(k.to_string());
    }
    for x in split_cli_args(extra) {
        a.push(x);
    }
    a.push(host.to_string());
    if let Some(c) = cmd {
        a.push(c.to_string());
    }
    a
}

fn plink_run(
    exe: &PathBuf,
    args: &[String],
    timeout: Duration,
    should_stop: Option<&dyn Fn() -> bool>,
) -> Option<(i32, String)> {
    use std::process::{Command, Stdio};
    let mut c = Command::new(exe);
    c.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = crate::process_guard::spawn(&mut c).ok()?;
    let out_reader = child.stdout.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = s.read_to_end(&mut buf);
            buf
        })
    });
    let err_reader = child.stderr.take().map(|mut s| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = s.read_to_end(&mut buf);
            buf
        })
    });
    let t0 = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                let stdout = out_reader.and_then(|h| h.join().ok()).unwrap_or_default();
                let stderr = err_reader.and_then(|h| h.join().ok()).unwrap_or_default();
                let mut s = crate::shell::decode(&stdout);
                s.push_str(&crate::shell::decode(&stderr));
                return Some((st.code().unwrap_or(-1), s));
            }
            Ok(None) => {
                if should_stop.map(|f| f()).unwrap_or(false) {
                    crate::process_guard::terminate_tree(&mut child);
                    return Some((-1, "（用户已停止主机指纹探测）".into()));
                }
                if t0.elapsed() > timeout {
                    crate::process_guard::terminate_tree(&mut child);
                    return Some((-1, "（探测主机指纹超时）".into()));
                }
                std::thread::sleep(Duration::from_millis(60));
            }
            Err(_) => {
                crate::process_guard::terminate_tree(&mut child);
                return None;
            }
        }
    }
}

const HOSTKEY_REGISTRY_SENTINEL: &str = "putty-registry";

fn putty_registry_key_matches(name: &str, host: &str, port: u16) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some((_, rest)) = lower.split_once('@') else {
        return false;
    };
    let h = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    rest == format!("{port}:{h}") || rest == format!("{port}:[{h}]")
}

fn extra_has_hostkey(extra: &str) -> bool {
    split_cli_args(extra).iter().any(|a| a.eq_ignore_ascii_case("-hostkey"))
}

fn is_plink_hostkey_not_cached(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("host key is not cached") && !lower.contains("potential security breach")
}

#[cfg(windows)]
fn putty_registry_has_hostkey(host: &str, port: u16) -> bool {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let Ok(key) = hkcu.open_subkey(r"Software\SimonTatham\PuTTY\SshHostKeys") else {
        return false;
    };
    key.enum_values()
        .flatten()
        .any(|(name, _)| putty_registry_key_matches(&name, host, port))
}

#[cfg(not(windows))]
fn putty_registry_has_hostkey(_host: &str, _port: u16) -> bool {
    false
}

/// 首次连接先探一次主机指纹（拿不到就返回 None，让上层照原样跑）；
/// 若 PuTTY 注册表或本机缓存已记住该主机，直接跳过探测，避免每次连接都多跑一次 `echo kdock-probe`。
fn plink_ensure_hostkey(
    exe: &PathBuf,
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    extra: &str,
    key_path: Option<&str>,
    should_stop: &dyn Fn() -> bool,
) -> Result<Option<String>, String> {
    if extra_has_hostkey(extra) {
        return Ok(None);
    }
    if let Some(k) = hostkey_get(host, port)? {
        return Ok((k != HOSTKEY_REGISTRY_SENTINEL).then_some(k));
    }
    if putty_registry_has_hostkey(host, port) {
        return Ok(None);
    }
    let mut args = plink_args(host, port, user, password, extra, None, Some("echo kdock-probe"));
    if let Some(k) = key_path {
        if let Some(host_pos) = args.len().checked_sub(2) {
            args.insert(host_pos, k.to_string());
            args.insert(host_pos, "-i".into());
        }
    }
    let Some((code, text)) = plink_run(exe, &args, Duration::from_secs(12), Some(should_stop))
    else {
        return Ok(None);
    };
    if let Some(fp) = parse_plink_fingerprint(&text) {
        hostkey_put(host, port, &fp)?;
        return Ok(Some(fp));
    }
    // 探测进程直接成功返回 0，说明 PuTTY 已认可主机密钥；写入哨兵标记避免下次重复探测
    if code == 0 {
        hostkey_put(host, port, HOSTKEY_REGISTRY_SENTINEL)?;
    }
    Ok(None)
}

// ssh/plink mix local diagnostics (including credential paths) and remote stderr.
// Keep the requested stdout, but never relay arbitrary diagnostic text or command lines.
fn ssh_command_output(mut stdout: String, stderr: &str) -> String {
    if stderr.trim().is_empty() { return stdout; }
    let lower = stderr.to_ascii_lowercase();
    let summary = if lower.contains("permission denied") || lower.contains("access denied") {
        "访问被拒绝，请检查认证或远端权限"
    } else if lower.contains("host key") || lower.contains("hostkey") {
        "请检查主机密钥"
    } else if lower.contains("timed out") {
        "连接或操作超时"
    } else if lower.contains("connection refused") {
        "连接被拒绝"
    } else {
        "存在诊断信息，原文已隐藏"
    };
    if !stdout.is_empty() && !stdout.ends_with('\n') { stdout.push('\n'); }
    stdout.push_str("[stderr] ");
    stdout.push_str(summary);
    stdout
}

/// 一次性在远程跑一条命令（不进交互 shell）—— 给 agent 的 `ssh_run` 用。
/// 有密码走 plink（`-pw`），没密码走 ssh.exe（BatchMode + accept-new + 可选 -i 私钥）。
pub fn ssh_run_once(
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    key: &str,
    cmd: &str,
    timeout_ms: u64,
    should_stop: &dyn Fn() -> bool,
) -> Result<(i32, String), String> {
    use std::process::{Command, Stdio};
    let host = host.trim();
    if host.is_empty() {
        return Err("要填主机".into());
    }
    let port = if port == 0 { 22 } else { port };
    let key_trimmed = key.trim();
    let key_opt = (!key_trimmed.is_empty()).then_some(key_trimmed);
    let plink_exe = if !password.is_empty() {
        Some(find_plink().ok_or_else(|| {
            "密码登录要用 PuTTY 的 plink（Windows 自带的 ssh.exe 只在控制台里读密码，管道喂不进去）。到「环境配置 → PuTTY plink」一键安装。".to_string()
        })?)
    } else {
        None
    };
    let mut fp = match plink_exe.as_ref() {
        Some(exe) => {
            plink_ensure_hostkey(exe, host, port, user, password, "", key_opt, should_stop).map_err(|_| "读取或保存 SSH 主机密钥失败")?
        }
        None => None,
    };
    for attempt in 0..2 {
        let mut c;
        if let Some(exe) = plink_exe.as_ref() {
            c = Command::new(exe);
            let mut args = plink_args(host, port, user, password, "", fp.as_deref(), Some(cmd));
            if let Some(k) = key_opt {
                if let Some(host_pos) = args.len().checked_sub(2) {
                    args.insert(host_pos, k.to_string());
                    args.insert(host_pos, "-i".into());
                }
            }
            c.args(args);
        } else {
            let exe = find_ssh().ok_or_else(|| {
                "没找到 ssh.exe。到「环境配置 → OpenSSH 客户端」一键安装。".to_string()
            })?;
            c = Command::new(&exe);
            c.args(["-p", &port.to_string()]);
            c.args(["-o", "BatchMode=yes"]);
            c.args(["-o", "StrictHostKeyChecking=accept-new"]);
            c.args(["-o", "ConnectTimeout=10"]);
            if let Some(k) = key_opt {
                c.args(["-i", k]);
            }
            let target = if user.trim().is_empty() { host.to_string() } else { format!("{}@{host}", user.trim()) };
            c.arg(target);
            c.arg(cmd);
        }
        c.env("TERM", "dumb");
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000);
        }
        let mut child = crate::process_guard::spawn(&mut c)
            .map_err(|_| "启动 SSH 进程失败")?;
        let out_reader = child.stdout.take().map(|mut s| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = s.read_to_end(&mut buf);
                buf
            })
        });
        let err_reader = child.stderr.take().map(|mut s| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = s.read_to_end(&mut buf);
                buf
            })
        });
        let t0 = std::time::Instant::now();
        let (code, stdout_s, err_s) = loop {
            match child.try_wait().map_err(|_| "查询 SSH 命令状态失败")? {
                Some(st) => {
                    let stdout = out_reader.and_then(|h| h.join().ok()).unwrap_or_default();
                    let stderr = err_reader.and_then(|h| h.join().ok()).unwrap_or_default();
                    break (
                        st.code().unwrap_or(-1),
                        crate::shell::decode(&stdout),
                        crate::shell::decode(&stderr),
                    );
                }
                None => {
                    if should_stop() {
                        crate::process_guard::terminate_tree(&mut child);
                        return Err("用户停止了这条 SSH 命令（进程树已杀掉）".into());
                    }
                    if t0.elapsed().as_millis() as u64 > timeout_ms {
                        crate::process_guard::terminate_tree(&mut child);
                        return Err(format!("远端命令超时（{timeout_ms} ms）"));
                    }
                    std::thread::sleep(Duration::from_millis(80));
                }
            }
        };
        // 若因跳过探测（注册表只存了旧算法密钥或哨兵失效）导致 plink 报"未缓存指纹"，
        // 从 stderr 抠出新算法指纹落盘并重试一次（真正密钥变更的 SECURITY BREACH 绝不自动放行）。
        if attempt == 0
            && plink_exe.is_some()
            && fp.is_none()
            && code != 0
            && is_plink_hostkey_not_cached(&err_s)
        {
            if let Some(new_fp) = parse_plink_fingerprint(&err_s) {
                hostkey_put(host, port, &new_fp).map_err(|_| "保存 SSH 主机密钥失败")?;
                fp = Some(new_fp);
                continue;
            }
        }
        return Ok((code, ssh_command_output(stdout_s, &err_s)));
    }
    unreachable!()
}

#[derive(Clone, Copy, PartialEq)]
enum SshClient {
    OpenSsh,
    Plink,
}

struct SshHandshake {
    client: SshClient,
    diagnostic: Vec<u8>,
    authenticated: bool,
    terminal: bool,
    failure: Option<&'static str>,
}

impl SshHandshake {
    fn new(client: SshClient) -> Self {
        Self {
            client,
            diagnostic: Vec::new(),
            authenticated: false,
            terminal: false,
            failure: None,
        }
    }

    // stdout is retained by the terminal pump only. Banners, prompts or
    // echoed text cannot certify either authentication or shell acceptance.
    fn observe(&mut self, stderr: bool, bytes: &[u8]) {
        if !stderr {
            return;
        }
        for &byte in bytes {
            if byte != b'\n' {
                if self.diagnostic.len() < 8192 {
                    self.diagnostic.push(byte);
                }
                continue;
            }
            let line = String::from_utf8_lossy(&self.diagnostic)
                .trim()
                .to_ascii_lowercase();
            self.diagnostic.clear();
            let (authenticated, shell) = match self.client {
                SshClient::OpenSsh => (
                    (line.starts_with("authenticated to ") && line.contains(" using "))
                        || line.starts_with("debug1: authentication succeeded ("),
                    line.strip_prefix("debug2: shell request accepted on channel ")
                        .is_some_and(|id| id.parse::<u32>().is_ok()),
                ),
                SshClient::Plink => (
                    line == "access granted",
                    line == "started a shell/command" || line == "started a shell",
                ),
            };
            if authenticated {
                self.authenticated = true;
            } else if self.authenticated && shell {
                self.terminal = true;
            } else if line.contains("permission denied")
                || line.contains("access denied")
                || line.contains("authentication failed")
                || line.contains("no supported authentication methods")
            {
                self.failure = Some("SSH 身份认证失败，请检查用户名及登录凭据");
            } else if line.contains("host key verification failed")
                || line.contains("host key is not cached")
                || line.contains("remote host identification has changed")
                || line.contains("potential security breach")
            {
                self.failure = Some("SSH 主机密钥校验失败，请核对目标设备");
            } else if line.contains("connection refused")
                || line.contains("could not resolve hostname")
                || line.contains("connection timed out")
                || line.contains("network error:")
            {
                self.failure = Some("SSH 连接失败，请检查主机地址、端口及网络");
            } else if line.contains("shell request failed")
                || line.contains("pty allocation request failed")
                || line.contains("server refused to allocate pty")
                || line.contains("server refused to start a shell")
            {
                self.failure = Some("SSH 服务器拒绝交互终端");
            }
        }
    }

    fn result(&self, exited: bool, expired: bool) -> Result<bool, String> {
        if let Some(reason) = self.failure {
            return Err(reason.into());
        }
        if exited {
            return Err("SSH 会话在认证或终端建立期间退出".into());
        }
        if expired {
            return Err("SSH 握手、认证或终端建立超时".into());
        }
        Ok(self.authenticated && self.terminal)
    }
}

fn close_ssh_child(child: &mut std::process::Child) {
    if !matches!(child.try_wait(), Ok(Some(_))) {
        crate::process_guard::terminate_tree(child);
    }
}

struct SshInner {
    child: std::sync::Mutex<std::process::Child>,
    #[cfg(windows)]
    _job: Option<std::os::windows::io::OwnedHandle>,
    stdin: std::sync::Mutex<Option<Box<dyn Write + Send>>>,
    /// Preserve terminal output during the handshake. Keep client diagnostics separate.
    rx: std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<u8>>>,
    /// 有新字节入队或进程退出时立刻唤醒读线程，避免 8ms 空转睡眠带来的交互回显延迟。
    rx_cv: std::sync::Arc<std::sync::Condvar>,
    dead: std::sync::Arc<AtomicBool>,
}

/// SSH 连接：一个 ssh.exe 进程 + 它的 stdin/stdout 管道
#[derive(Clone)]
pub struct SshConn(std::sync::Arc<SshInner>);

impl SshConn {
    /// Confirm authentication on the exact interactive process used for I/O.
    pub fn spawn(
        host: &str,
        port: u16,
        user: &str,
        password: &str,
        extra: &str,
        auth_mode: &str,
        key_path: &str,
    ) -> Result<SshConn, String> {
        use std::process::{Command, Stdio};
        let host = host.trim();
        let user = user.trim();
        if host.is_empty() || [host, user].iter().any(|s| s.starts_with('-') || s.chars().any(char::is_control)) {
            return Err("请检查 SSH 主机名与用户名格式".into());
        }
        let home = std::env::home_dir();
        let options = ssh_options(auth_mode, key_path, password, extra, home.as_deref())?;
        let port = if port == 0 { 22 } else { port };
        let target = if user.is_empty() {
            host.to_string()
        } else {
            format!("{user}@{host}")
        };
        let plink_exe = if !password.is_empty() {
            find_plink()
        } else {
            None
        };
        let client = if plink_exe.is_some() {
            SshClient::Plink
        } else {
            SshClient::OpenSsh
        };
        let mut cmd;
        if let Some(exe) = plink_exe {
            let fp =
                plink_ensure_hostkey(&exe, host, port, user, password, extra, None, &|| false)
                    .map_err(|_| "SSH 主机指纹检查失败，请核对本机指纹缓存")?;
            cmd = Command::new(&exe);
            cmd.arg("-v");
            cmd.args(plink_args(
                host,
                port,
                user,
                password,
                extra,
                fp.as_deref(),
                None,
            ));
        } else {
            if !password.is_empty() {
                // 说清楚为什么不用密码：这不是"我们没实现"，是 Windows OpenSSH 的脾气
                return Err("密码登录需要 PuTTY 的 plink：Windows 自带的 ssh.exe 只在控制台里读密码，管道喂不进去。\
请到「环境配置 → PuTTY plink」点一键安装；用密钥登录的话把密码留空、在「高级 → 附加参数」里填 -i <私钥>。"
                    .to_string());
            }
            let exe = find_ssh().ok_or_else(|| {
                "没找到 ssh.exe。到「环境配置 → OpenSSH 客户端」点一键安装（Windows 可选组件，不用联网）".to_string()
            })?;
            cmd = Command::new(&exe);
            // -tt：即使本地不是终端也分配远端 PTY（远端就会给提示符、不缓冲）
            cmd.args([
                "-tt",
                "-vv",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=12",
            ]);
            cmd.args(["-p", &port.to_string()]);
            cmd.args(["-o", "ServerAliveInterval=30"]);
            cmd.args(["-o", "ServerAliveCountMax=4"]);
            cmd.args(["-o", "StrictHostKeyChecking=accept-new"]);
            cmd.args(options);
            cmd.arg(&target);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW：ssh 自己不许弹黑框
        }
        let mut child =
            crate::process_guard::spawn(&mut cmd).map_err(|e| format!("起 ssh.exe 失败: {e}"))?;
        #[cfg(windows)]
        let job = {
            use std::os::windows::io::AsRawHandle;
            crate::process_guard::interactive_job(child.as_raw_handle()).ok()
        };
        let stdin: Option<Box<dyn Write + Send>> = child
            .stdin
            .take()
            .map(|s| Box::new(s) as Box<dyn Write + Send>);
        let stdout: Option<Box<dyn Read + Send>> = child
            .stdout
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>);
        let stderr: Option<Box<dyn Read + Send>> = child
            .stderr
            .take()
            .map(|s| Box::new(s) as Box<dyn Read + Send>);
        let (stdin, stdout) = match (stdin, stdout) {
            (Some(i), Some(o)) => (i, o),
            _ => {
                crate::process_guard::terminate_tree(&mut child);
                return Err("ssh 的管道没建起来".into());
            }
        };
        let rx: std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<u8>>> =
            std::sync::Arc::new(std::sync::Mutex::new(std::collections::VecDeque::new()));
        let rx_cv = std::sync::Arc::new(std::sync::Condvar::new());
        let dead = std::sync::Arc::new(AtomicBool::new(false));
        let pumps: Vec<Box<dyn Read + Send>> =
            [Some(stdout), stderr].into_iter().flatten().collect();
        let active_pumps = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(pumps.len()));
        let handshake = std::sync::Arc::new(std::sync::Mutex::new(SshHandshake::new(client)));
        let ready = std::sync::Arc::new(AtomicBool::new(false));
        for (index, mut f) in pumps.into_iter().enumerate() {
            let handshake = handshake.clone();
            let ready = ready.clone();
            let q = rx.clone();
            let cv = rx_cv.clone();
            let d = dead.clone();
            let rem = active_pumps.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 4096];
                loop {
                    match f.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if !ready.load(Ordering::Acquire) {
                                if let Ok(mut state) = handshake.lock() {
                                    state.observe(index == 1, &buf[..n]);
                                }
                            }
                            // Verbose output may contain local file paths and account
                            // details. The interactive PTY itself is on stdout.
                            if index == 1 {
                                continue;
                            }
                            if let Ok(mut g) = q.lock() {
                                g.extend(&buf[..n]);
                                while g.len() > 8 * 1024 * 1024 {
                                    g.pop_front(); // 前端不看了也不能把内存吃光
                                }
                                cv.notify_all();
                            }
                        }
                    }
                }
                if rem.fetch_sub(1, Ordering::AcqRel) == 1 {
                    d.store(true, Ordering::Release);
                    cv.notify_all();
                }
            });
        }
        let inner = std::sync::Arc::new(SshInner {
            child: std::sync::Mutex::new(child),
            #[cfg(windows)]
            _job: job,
            stdin: std::sync::Mutex::new(Some(stdin)),
            rx,
            rx_cv,
            dead,
        });
        let start = std::time::Instant::now();
        loop {
            let exited = inner
                .child
                .lock()
                .map_err(|_| "SSH 进程状态不可用")?
                .try_wait()
                .map_err(|e| format!("检查 SSH 进程失败: {e}"))?
                .is_some();
            let authenticated = handshake.lock().map_err(|_| "SSH 握手状态不可用")?.result(
                exited || inner.dead.load(Ordering::Acquire),
                start.elapsed() >= Duration::from_secs(15),
            )?;
            if authenticated {
                ready.store(true, Ordering::Release);
                return Ok(SshConn(inner));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// 结束这个会话（杀 ssh.exe；远端 shell 会跟着退）
    pub fn kill(&self) {
        self.0.dead.store(true, Ordering::Release);
        self.0.rx_cv.notify_all();
        if let Ok(mut c) = self.0.child.lock() {
            close_ssh_child(&mut c);
        }
        if let Ok(mut i) = self.0.stdin.lock() {
            i.take();
        }
    }

    /// 从合并后的接收队列里取数据；队列空时用 Condvar 等待最多 8ms，新字节到达立即唤醒。
    fn read(&self, buf: &mut [u8]) -> std::io::Result<usize> {
        let mut q = self.0.rx.lock().unwrap_or_else(|e| e.into_inner());
        if q.is_empty() && !self.0.dead.load(Ordering::Acquire) {
            let (guard, _) = self
                .0
                .rx_cv
                .wait_timeout(q, Duration::from_millis(8))
                .unwrap_or_else(|e| e.into_inner());
            q = guard;
        }
        if !q.is_empty() {
            let n = buf.len().min(q.len());
            for slot in buf.iter_mut().take(n) {
                *slot = q.pop_front().unwrap_or(0);
            }
            return Ok(n);
        }
        if self.0.dead.load(Ordering::Acquire) {
            return Ok(0);
        }
        Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "ssh 空闲"))
    }

    fn write(&self, data: &[u8]) -> std::io::Result<usize> {
        let mut g = self.0.stdin.lock().expect("ssh stdin mutex");
        let f = g.as_mut().ok_or_else(|| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "ssh 已关闭"))?;
        f.write_all(data)?;
        f.flush()?;
        Ok(data.len())
    }
}

impl Drop for SshInner {
    fn drop(&mut self) {
        self.dead.store(true, Ordering::Relaxed);
        if let Ok(mut c) = self.child.lock() {
            close_ssh_child(&mut c);
        }
    }
}

impl Conn {
    /// 给 reader 线程用的复制品。UDP 是共享同一个 socket。
    pub fn try_clone(&self) -> Result<Conn, String> {
        match self {
            #[cfg(windows)]
            Conn::Serial(p) => p
                .try_clone()
                .map(Conn::Serial)
                .map_err(|e| format!("克隆串口句柄失败: {e}")),
            #[cfg(not(windows))]
            Conn::Serial(p) => p
                .try_clone()
                .map(Conn::Serial)
                .map_err(|e| format!("克隆串口句柄失败: {e}")),
            Conn::Tcp(s) => s
                .try_clone()
                .map(Conn::Tcp)
                .map_err(|e| format!("克隆 TCP 连接失败: {e}")),
            Conn::Udp(u) => Ok(Conn::Udp(u.clone())),
            Conn::Ssh(s) => Ok(Conn::Ssh(s.clone())),   // 共享同一个 ssh 进程（收发队列在 Arc 里）
        }
    }

    pub fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Conn::Serial(p) => p.read(buf),
            Conn::Tcp(s) => s.read(buf),
            Conn::Udp(u) => u.recv_learn(buf).map_err(net_to_io),
            Conn::Ssh(s) => s.read(buf),
        }
    }

    pub fn set_read_timeout(&mut self, timeout: Duration) -> std::io::Result<()> {
        match self {
            Conn::Serial(p) => set_serial_read_timeout(p, timeout),
            Conn::Tcp(s) => s.set_read_timeout(Some(timeout)),
            Conn::Udp(u) => u.set_read_timeout(timeout).map_err(net_to_io),
            Conn::Ssh(_) => Ok(()),
        }
    }

    pub fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        match self {
            Conn::Serial(p) => p.write(data),
            Conn::Tcp(s) => s.write(data),
            Conn::Udp(u) => u.send(data).map_err(net_to_io),
            Conn::Ssh(s) => s.write(data),
        }
    }

    /// 写满整段：`write` 允许只写进去一部分（串口和 TCP 都会），
    /// 剩下的必须接着写，否则这一段数据就**悄悄丢**了。
    /// 串口遇到短时缓冲满/流控暂停返回 0 字节或 TimedOut 时，在 `WRITE_TIMEOUT` 内重试；
    /// 超过总写超时仍无进展再报 `WriteZero`，避免死循环。
    pub fn write_all(&mut self, data: &[u8]) -> std::io::Result<()> {
        self.write_all_until(data, &|| false)
    }

    fn write_all_until(
        &mut self,
        data: &[u8],
        should_stop: &impl Fn() -> bool,
    ) -> std::io::Result<()> {
        let is_serial = matches!(self, Conn::Serial(_));
        let mut off = 0usize;
        let mut stall_since: Option<std::time::Instant> = None;
        while off < data.len() {
            if should_stop() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "连接已断开，发送中止",
                ));
            }
            // 在阻塞写之前记录本轮开始时间：若 Windows WriteFile 本身卡满 WRITE_TIMEOUT 返回
            // Ok(0)/TimedOut，不再额外再等一轮 5s（避免超时翻倍成 10s）。
            let attempt_start = std::time::Instant::now();
            match self.write(&data[off..]) {
                Ok(0) => {
                    if is_serial {
                        let start = *stall_since.get_or_insert(attempt_start);
                        if !should_stop() && start.elapsed() < WRITE_TIMEOUT {
                            std::thread::sleep(Duration::from_millis(2));
                            continue;
                        }
                    }
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::WriteZero,
                        "写出去 0 字节",
                    ));
                }
                Ok(n) => {
                    off += n;
                    stall_since = None;
                }
                Err(e) if is_serial && matches!(e.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted) => {
                    let start = *stall_since.get_or_insert(attempt_start);
                    if !should_stop() && start.elapsed() < WRITE_TIMEOUT {
                        std::thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    return Err(e);
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// 写出去。串口短/中报文（≤ 64 字节，覆盖绝大多数控制指令与协议帧）直接整帧提交给内核串口驱动，
    /// 不做分片 `sleep` 也不调用阻塞式 `FlushFileBuffers`（Windows 下 `sleep(2ms)` 实际停顿 ~15.6ms，
    /// `FlushFileBuffers` 在 USB-UART 驱动上会额外卡住 10~60ms+）；仅对超过 64 字节的大段粘贴/发送
    /// 按 64 字节分片限速，保护无流控 MCU 接收缓冲（常见默认 64B）不溢出。
    pub fn write_paced_until(
        &mut self,
        data: &[u8],
        should_stop: impl Fn() -> bool,
    ) -> std::io::Result<()> {
        const CHUNK: usize = 64;
        const GAP_MS: u64 = 2;
        if !matches!(self, Conn::Serial(_)) {
            self.write_all_until(data, &should_stop)?;
            return self.flush();
        }
        if data.len() <= CHUNK {
            return self.write_all_until(data, &should_stop);
        }
        let mut off = 0;
        while off < data.len() {
            if should_stop() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "连接已断开，发送中止",
                ));
            }
            let n = (data.len() - off).min(CHUNK);
            // 每一段都要写满：短写在这里同样会丢字节
            self.write_all_until(&data[off..off + n], &should_stop)?;
            off += n;
            if off < data.len() {
                if should_stop() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::Interrupted,
                        "连接已断开，发送中止",
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(GAP_MS));
            }
        }
        Ok(())
    }

    /// ASCII 交互模式的短输入快速写路径：与 `write_paced_until` 共用免 `FlushFileBuffers` 路径。
    pub fn write_interactive_until(
        &mut self,
        data: &[u8],
        should_stop: impl Fn() -> bool,
    ) -> std::io::Result<()> {
        self.write_paced_until(data, should_stop)
    }

    pub fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Conn::Serial(p) => p.flush(),
            Conn::Tcp(s) => s.flush(),
            // UDP 每次 send 就是一个报文，没有缓冲
            Conn::Udp(_) => Ok(()),
            // SSH 每条命令自己 write_all + flush
            Conn::Ssh(_) => Ok(()),
        }
    }

    pub fn shutdown(&mut self) {
        match self {
            #[cfg(windows)]
            Conn::Serial(p) => p.cancel_io(),
            Conn::Tcp(s) => {
                let _ = s.shutdown(std::net::Shutdown::Both);
            }
            // SSH：杀进程（否则读线程会一直挂着，断开按钮就成了摆设）
            Conn::Ssh(s) => s.kill(),
            _ => {}
        }
    }

    /// 是不是流式（TCP/串口）传输——流读到 0 字节意味着对端关了。
    pub fn is_stream(&self) -> bool {
        !matches!(self, Conn::Udp(_))
    }

    /// SSH 的换行由远端 PTY 决定，必须继续按终端语义处理。
    pub fn is_ssh(&self) -> bool {
        matches!(self, Conn::Ssh(_))
    }

    pub fn is_serial(&self) -> bool {
        matches!(self, Conn::Serial(_))
    }

    /// 动态切换已打开串口的 DTR / RTS 电平（不重新打开串口，供界面实时控制）。
    pub fn set_serial_signals(&mut self, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
        match self {
            Conn::Serial(p) => {
                if let Some(level) = dtr {
                    p.write_data_terminal_ready(level)
                        .map_err(|e| format!("设置 DTR 失败: {e}"))?;
                }
                if let Some(level) = rts {
                    p.write_request_to_send(level)
                        .map_err(|e| format!("设置 RTS 失败: {e}"))?;
                }
                Ok(())
            }
            _ => Err("当前连接不是串口".into()),
        }
    }

    /// 探测串口底层句柄是否仍然存活（Windows 下会调用 ClearCommError，热拔出时立刻返回错误），
    /// 用于打破 usbser.sys 热拔出后 ReadFile 瞬间返回 TimedOut 的 100% CPU 死循环。
    pub fn check_serial_alive(&self) -> std::io::Result<()> {
        match self {
            Conn::Serial(p) => p.bytes_to_read().map(|_| ()).map_err(std::io::Error::from),
            _ => Ok(()),
        }
    }

    /// UDP 端点（非 UDP 返回 `None`）。UI 可以据此显示真实绑定的端口。
    pub fn udp(&self) -> Option<&UdpEndpoint> {
        match self {
            Conn::Udp(u) => Some(u),
            _ => None,
        }
    }
}

#[cfg(any(not(windows), test))]
fn format_serial_open_error(port: &str, err: &serialport::Error) -> String {
    let msg = err.to_string();
    let busy = matches!(
        err.kind(),
        serialport::ErrorKind::Io(std::io::ErrorKind::PermissionDenied)
    ) || msg.contains("Access is denied")
        || msg.contains("拒绝访问");
    if busy {
        format!("打开 {port} 失败: {msg}（端口可能正被其他串口软件或 IDE 占用，请先关闭后重试）")
    } else {
        format!("打开 {port} 失败: {msg}")
    }
}

#[cfg(windows)]
fn format_serial_open_io_error(port: &str, err: &std::io::Error) -> String {
    let msg = err.to_string();
    let busy = err.kind() == std::io::ErrorKind::PermissionDenied
        || err.raw_os_error() == Some(5)
        || msg.contains("Access is denied")
        || msg.contains("拒绝访问");
    if busy {
        format!("打开 {port} 失败: {msg}（端口可能正被其他串口软件或 IDE 占用，请先关闭后重试）")
    } else {
        format!("打开 {port} 失败: {msg}")
    }
}

/// 打开一个「立刻就有连接」的传输：串口 / TCP Client / UDP。
pub fn open_endpoint(endpoint: &Endpoint) -> Result<Conn, String> {
    match endpoint {
        Endpoint::Serial { port, config } => {
            if port.trim().is_empty() {
                return Err("串口名称不能为空".into());
            }
            let params = config
                .to_port_params()
                .map_err(|e| format!("串口参数非法: {e}"))?;
            #[cfg(windows)]
            let p = WinSerialPort::open(port, &params, POLL_TIMEOUT)
                .map_err(|e| format_serial_open_io_error(port, &e))?;
            #[cfg(not(windows))]
            let mut p = {
                let mut p = serialport::new(port, params.baud)
                    .data_bits(params.data_bits)
                    .stop_bits(params.stop_bits)
                    .parity(params.parity)
                    .flow_control(params.flow_control)
                    .dtr_on_open(params.dtr)
                    .timeout(POLL_TIMEOUT)
                    .open()
                    .map_err(|e| format_serial_open_error(port, &e))?;
                let _ = set_serial_read_timeout(&mut p, POLL_TIMEOUT);
                if params.flow_control != serialport::FlowControl::Hardware {
                    let _ = p.write_request_to_send(params.rts);
                }
                p
            };
            Ok(Conn::Serial(p))
        }
        Endpoint::TcpClient {
            host,
            port,
            local_addr,
        } => {
            let host = host.trim();
            if host.is_empty() {
                return Err("TCP Client 没填目标地址".into());
            }
            if *port == 0 {
                return Err("TCP Client 端口不能为 0".into());
            }
            let local = local_addr.as_deref().unwrap_or("");
            let s = connect_tcp_from(local, host, *port, Duration::from_secs(5))
                .map_err(|e| e.to_string())?;
            s.set_read_timeout(Some(POLL_TIMEOUT))
                .map_err(|e| format!("设置读超时失败: {e}"))?;
            s.set_write_timeout(Some(WRITE_TIMEOUT))
                .map_err(|e| format!("设置写超时失败: {e}"))?;
            let _ = s.set_nodelay(true);
            Ok(Conn::Tcp(s))
        }
        Endpoint::Udp {
            local_port,
            local_addr,
            remote_host,
            remote_port,
        } => {
            let remote = remote_host.trim();
            if (!remote.is_empty()) != (*remote_port != 0) {
                return Err("UDP 远端地址和端口要同时填写，或同时留空".into());
            }
            let local = local_addr
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("0.0.0.0");
            let ep = UdpEndpoint::bind_host(local, *local_port).map_err(|e| e.to_string())?;
            if !remote.is_empty() && *remote_port != 0 {
                ep.set_remote(remote, *remote_port)
                    .map_err(|e| e.to_string())?;
            }
            ep.set_read_timeout(POLL_TIMEOUT)
                .map_err(|e| format!("设置读超时失败: {e}"))?;
            Ok(Conn::Udp(ep))
        }
        Endpoint::TcpServer { .. } => Err("TCP Server 用 bind_server 打开".into()),
        Endpoint::Ssh { host, port, user, password, extra, auth_mode, key_path } => {
            if host.trim().is_empty() {
                return Err("SSH 主机不能为空".into());
            }
            Ok(Conn::Ssh(SshConn::spawn(
                host,
                *port,
                user,
                password,
                extra,
                auth_mode,
                key_path,
            )?))
        }
    }
}

/// TCP Server：绑定并监听。
pub fn bind_server(endpoint: &Endpoint) -> Result<TcpServer, String> {
    match endpoint {
        Endpoint::TcpServer { host, port } => {
            let h = host
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("0.0.0.0");
            TcpServer::bind(&h, *port).map_err(|e| e.to_string())
        }
        _ => Err("不是 TCP Server 参数".into()),
    }
}

/// 同一监听 socket 上**反复**收客户端：返回下一个连进来的 stream（每 25ms 检查一次停止开关）。
/// 瞬时握手错误（如 SYN-RST / ConnectionAborted / Interrupted）自动重试，不杀死监听；
/// 仅在真正不可恢复的错误时返回 `Err`，停止开关置位时返回 `Ok(None)`。
pub fn accept_client(server: &TcpServer, stop: &AtomicBool) -> Result<Option<TcpStream>, String> {
    let _ = server.set_nonblocking(true);
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(None);
        }
        match server.try_accept() {
            Ok(Some(stream)) => {
                // Windows Winsock 会把监听 socket 的非阻塞模式继承给 accept 出来的 TcpStream；
                // 必须显式切回阻塞模式，否则 read() 会以 0ms WouldBlock 跑满单核且 write() 缓冲满即报错。
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(POLL_TIMEOUT));
                let _ = stream.set_write_timeout(Some(WRITE_TIMEOUT));
                let _ = stream.set_nodelay(true);
                return Ok(Some(stream));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
            Err(e)
                if matches!(
                    e.kind(),
                    Some(
                        std::io::ErrorKind::WouldBlock
                            | std::io::ErrorKind::Interrupted
                            | std::io::ErrorKind::ConnectionReset
                            | std::io::ErrorKind::ConnectionAborted
                    )
                ) =>
            {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::ErrorKind;
    use std::sync::Arc;

    /// AC-3 的可观察证据：UDP 的空闲读超时穿到 transport 层之后，
    /// `ErrorKind` 仍然是 `TimedOut`——读线程正是按它判断"空闲"的。
    #[test]
    fn udp_idle_timeout_keeps_its_kind_across_transport_layer() {
        let ep = UdpEndpoint::bind(0).expect("bind");
        ep.set_read_timeout(Duration::from_millis(40)).unwrap();

        let mut buf = [0u8; 16];
        let err = ep.recv(&mut buf).expect_err("空闲时应当读超时");
        assert!(err.is_timeout(), "kdock-core 这一层就该认出超时: {err}");

        let io_err = net_to_io(err);
        assert_eq!(
            io_err.kind(),
            ErrorKind::TimedOut,
            "kind 不能在 transport 层被压成 Other"
        );
        // 与 lib.rs 读线程里的判定完全一致
        assert!(matches!(
            io_err.kind(),
            ErrorKind::TimedOut | ErrorKind::Interrupted | ErrorKind::WouldBlock
        ));
    }

    /// 反过来：真正的错误不能被当成"空闲"悄悄吞掉。
    #[test]
    fn real_errors_are_not_classified_as_idle() {
        let err = serialize_only_error_kind();
        assert!(!matches!(
            err,
            ErrorKind::TimedOut | ErrorKind::Interrupted | ErrorKind::WouldBlock
        ));
    }

    #[test]
    fn incomplete_network_endpoints_are_rejected_before_socket_open() {
        assert!(open_endpoint(&Endpoint::TcpClient {
            host: "127.0.0.1".into(),
            port: 0,
            local_addr: None,
        })
        .is_err());
        assert!(open_endpoint(&Endpoint::Udp {
            local_port: 0,
            local_addr: None,
            remote_host: "127.0.0.1".into(),
            remote_port: 0,
        })
        .is_err());
    }

    fn serialize_only_error_kind() -> ErrorKind {
        let ep = UdpEndpoint::bind(0).unwrap();
        // 没设置远端时发送是错误，但不是"空闲"
        let e = ep.send(b"x").expect_err("没远端时应当失败");
        assert!(!e.is_idle());
        net_to_io(e).kind()
    }

    /// 端到端（应用层）回归：UDP 连接先空闲若干个 poll 周期，
    /// 读线程判定必须一直认为"空闲"，之后仍然能双向收发。
    #[test]
    fn udp_conn_survives_idle_polls_then_round_trips() {
        let mut a = open_endpoint(&Endpoint::Udp {
            local_port: 0,
            local_addr: None,
            remote_host: String::new(),
            remote_port: 0,
        })
        .expect("open a");
        let mut b = open_endpoint(&Endpoint::Udp {
            local_port: 0,
            local_addr: None,
            remote_host: String::new(),
            remote_port: 0,
        })
        .expect("open b");

        let pa = a.udp().unwrap().local_port();
        let pb = b.udp().unwrap().local_port();
        a.udp().unwrap().set_remote("127.0.0.1", pb).unwrap();
        b.udp().unwrap().set_remote("127.0.0.1", pa).unwrap();

        let mut buf = [0u8; 128];
        let mut idle_polls = 0usize;
        let until = std::time::Instant::now() + POLL_TIMEOUT * 3;
        while std::time::Instant::now() < until {
            match a.read(&mut buf) {
                Ok(n) => panic!("空闲期不该有数据（{n} 字节）"),
                Err(e) if is_idle_read_error(&e) => idle_polls += 1,
                Err(e) => panic!("空闲读超时被当成真错误，读线程会退出: {e}"),
            }
        }
        assert!(idle_polls >= 1, "至少经历一次空闲 poll");

        a.write(b"ping from a").unwrap();
        let n = b.read(&mut buf).expect("a -> b 应当收得到");
        assert_eq!(&buf[..n], b"ping from a");

        b.write(b"pong from b").unwrap();
        let n2 = a.read(&mut buf).expect("b -> a 应当收得到");
        assert_eq!(&buf[..n2], b"pong from b");
    }

    #[test]
    fn tcp_server_accepts_the_next_client_after_disconnect() {
        let server = bind_server(&Endpoint::TcpServer {
            host: Some("127.0.0.1".into()),
            port: 0,
        })
        .expect("bind server");
        let port = server.local_port();
        let stop = Arc::new(AtomicBool::new(false));

        let accepting = server.clone();
        let stop_first = stop.clone();
        let first_accept = std::thread::spawn(move || {
            accept_client(&accepting, &stop_first)
                .expect("accept ok")
                .expect("first client")
        });
        let first = kdock_core::net::connect_tcp("127.0.0.1", port, Duration::from_secs(2))
            .expect("connect first");
        let accepted_first = first_accept.join().expect("first accept thread");
        drop(accepted_first);
        drop(first);

        let accepting = server.clone();
        let stop_second = stop.clone();
        let second_accept = std::thread::spawn(move || {
            accept_client(&accepting, &stop_second)
                .expect("accept ok")
                .expect("second client")
        });
        let second = kdock_core::net::connect_tcp("127.0.0.1", port, Duration::from_secs(2))
            .expect("connect second");
        let accepted_second = second_accept.join().expect("second accept thread");
        assert_eq!(
            accepted_second.peer_addr().unwrap().port(),
            second.local_addr().unwrap().port()
        );
    }

    #[test]
    fn ssh_needs_authentication_and_a_live_interactive_channel() {
        use super::{SshClient, SshHandshake};
        let mut open = SshHandshake::new(SshClient::OpenSsh);
        open.observe(true, b"debug2: shell request accepted on channel 0\r\n");
        open.observe(true, b"Authenticated to device ([local]:22) using ");
        assert!(!open.result(false, false).unwrap());
        open.observe(true, b"\"publickey\".\r\n");
        open.observe(true, b"Started a shell/command\r\n");
        assert!(!open.result(false, false).unwrap());
        open.observe(true, b"debug2: shell request accepted on cha");
        open.observe(true, b"nnel 0\r\n");
        assert!(open.result(false, false).unwrap());
        assert!(open.result(true, false).is_err());
        let mut plink = SshHandshake::new(SshClient::Plink);
        plink.observe(
            true,
            b"Access granted\r\nOpened main channel\r\nAllocated pty\r\n",
        );
        plink.observe(true, b"debug2: shell request accepted on channel 0\r\n");
        assert!(!plink.result(false, false).unwrap());
        plink.observe(true, b"Started a shell/command\r\n");
        assert!(plink.result(false, false).unwrap());
    }

    #[test]
    fn ssh_stdout_banners_cannot_replace_shell_confirmation() {
        use super::{SshClient, SshHandshake};
        for (kind, auth, denied) in [
            (
                SshClient::OpenSsh,
                "Authenticated to device ([local]:22) using \"publickey\".",
                "PTY allocation request failed on channel 0",
            ),
            (
                SshClient::Plink,
                "Access granted",
                "Server refused to allocate pty",
            ),
        ] {
            let mut p = SshHandshake::new(kind);
            p.observe(false, b"welcome\r\nStarted a shell/command\r\n");
            p.observe(true, format!("{auth}\r\n").as_bytes());
            p.observe(false, b"debug2: shell request accepted on channel 0\r\n$ ");
            assert!(!p.result(false, false).unwrap());
            assert!(p.result(false, true).unwrap_err().contains("超时"));
            p.observe(true, format!("{denied}\r\n").as_bytes());
            assert!(p.result(false, false).unwrap_err().contains("拒绝交互终端"));
        }
    }

    #[test]
    fn ssh_denial_timeout_and_early_exit_never_open_a_session() {
        for message in [
            "Permission denied (publickey).",
            "Access denied",
            "Host key verification failed.",
            "Connection refused",
            "shell request failed on channel 0",
        ] {
            let mut p = super::SshHandshake::new(super::SshClient::OpenSsh);
            p.observe(true, format!("{message}\n").as_bytes());
            assert!(p.result(false, false).is_err());
        }
        let p = super::SshHandshake::new(super::SshClient::OpenSsh);
        assert!(p.result(false, true).unwrap_err().contains("超时"));
        assert!(p.result(true, false).is_err());
    }

    fn read_until(conn: &SshConn, needle: &str, timeout: Duration) -> String {
        let deadline = std::time::Instant::now() + timeout;
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        while std::time::Instant::now() < deadline {
            if String::from_utf8_lossy(&out).contains(needle) {
                return String::from_utf8_lossy(&out).to_string();
            }
            match conn.read(&mut buf) {
                Ok(0) => panic!("SSH closed while waiting for {needle:?}"),
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(e) if is_idle_read_error(&e) => {
                    std::thread::sleep(Duration::from_millis(12));
                }
                Err(e) => panic!("SSH read failed while waiting for {needle:?}: {e}"),
            }
        }
        panic!(
            "timed out waiting for {needle:?}; output tail: {:?}",
            String::from_utf8_lossy(&out[out.len().saturating_sub(1200)..])
        );
    }

    /// Opt-in end-to-end check against a real SSH host:
    ///
    /// `KDOCK_TEST_SSH_HOST=... KDOCK_TEST_SSH_USER=... KDOCK_TEST_SSH_KEY=...`
    /// `cargo test -p kdock --lib transport::tests::real_ssh_terminal_arrow_sequences -- --ignored`
    ///
    /// This exercises the same `SshConn` stdin/stdout path used by KDock and
    /// verifies remote command-history recall plus left-arrow line editing.
    #[test]
    #[ignore = "requires KDOCK_TEST_SSH_HOST/USER/KEY and a real interactive SSH host"]
    fn real_ssh_terminal_arrow_sequences() {
        let host = std::env::var("KDOCK_TEST_SSH_HOST").expect("KDOCK_TEST_SSH_HOST");
        let user = std::env::var("KDOCK_TEST_SSH_USER").expect("KDOCK_TEST_SSH_USER");
        let key = std::env::var("KDOCK_TEST_SSH_KEY").unwrap_or_default();
        let port = std::env::var("KDOCK_TEST_SSH_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(22);
        let extra = if key.is_empty() {
            String::new()
        } else {
            format!("-i {key}")
        };
        let conn = SshConn::spawn(&host, port, &user, "", &extra, "", "").expect("start SSH");

        conn.write(b"echo KDOCK_UP_BASE\r").expect("send base command");
        read_until(&conn, "KDOCK_UP_BASE", Duration::from_secs(8));

        // Up must be a real terminal sequence so the remote shell recalls its
        // previous command; Enter then runs the recalled command again.
        conn.write(b"\x1b[A\r").expect("send Up + Enter");
        read_until(&conn, "KDOCK_UP_BASE", Duration::from_secs(8));

        conn.write(b"echo KDOCK_EDIT_AB").expect("send edit prefix");
        conn.write(b"\x1b[DX\r").expect("send Left + X + Enter");
        read_until(&conn, "KDOCK_EDIT_AXB", Duration::from_secs(8));

        conn.kill();
    }

    #[test]
    fn serial_open_permission_denied_mentions_port_busy() {
        let err = serialport::Error::new(
            serialport::ErrorKind::Io(std::io::ErrorKind::PermissionDenied),
            "Access is denied.",
        );
        let msg = format_serial_open_error("COM3", &err);
        assert!(msg.contains("COM3"));
        assert!(msg.contains("占用"));
    }

    #[test]
    fn win_serial_timeouts_keep_write_timeout_independent_of_read_poll() {
        let t = build_win_serial_timeouts(Duration::from_millis(4), WRITE_TIMEOUT);
        assert_eq!(t.read_interval_timeout, u32::MAX);
        assert_eq!(t.read_total_timeout_multiplier, u32::MAX);
        assert_eq!(t.read_total_timeout_constant, 4);
        assert_eq!(t.write_total_timeout_multiplier, 0);
        assert_eq!(t.write_total_timeout_constant, 5000);
        // 超大 Duration 也要夹紧到 u32::MAX - 1（Win32 SetCommTimeouts 拒绝 u32::MAX 作为 constant）
        assert_eq!(clamp_win_timeout_ms(Duration::MAX), u32::MAX - 1);
    }

    #[test]
    fn cloned_tcp_conn_writes_and_shuts_down_without_deadlock() {
        let server = TcpServer::bind("127.0.0.1", 0).expect("bind server");
        let port = server.local_addr().port();
        let mut client = open_endpoint(&Endpoint::TcpClient {
            host: "127.0.0.1".into(),
            port,
            local_addr: None,
        })
        .expect("connect");
        let mut peer = loop {
            if let Some(p) = server.try_accept().expect("accept") {
                break p;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        let mut writer = client.try_clone().expect("clone writer");
        let payload = vec![b'K'; 64 * 1024];
        let reader_thread = std::thread::spawn(move || {
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            while got.len() < 64 * 1024 {
                let n = peer.read(&mut buf).expect("peer read");
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&buf[..n]);
            }
            got.len()
        });
        writer.write_paced_until(&payload, || false).expect("write");
        assert_eq!(reader_thread.join().expect("join"), payload.len());
        client.shutdown();
    }

    #[test]
    fn corrupt_hostkeys_are_not_treated_as_an_empty_cache() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let add = || store_hostkey(&path, "host:22".into(), HOSTKEY_REGISTRY_SENTINEL);
        add().unwrap();
        store_hostkey(
            &path,
            "[::1]:2222".into(),
            &format!("SHA256:{}", "a".repeat(43)),
        )
        .unwrap();
        assert_eq!(read_hostkeys(&path).unwrap().len(), 2);
        for old in [
            b"".as_slice(),
            b"host:22",
            b"host:22 unknown\n",
            b"host:22 putty-registry\n\xff",
            b"host:22 SHA256:cut",
        ] {
            std::fs::write(&path, old).unwrap();
            assert!(read_hostkeys(&path).is_err());
            assert!(add().is_err());
            assert_eq!(std::fs::read(&path).unwrap(), old);
        }
    }

    #[test]
    fn ssh_key_prefixes_quoted_legacy_and_optional_fields() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("密钥 test");
        std::fs::write(&path, "fixture").unwrap();
        let options = |key: &str, extra: &str| ssh_options("key", key, "", extra, Some(home.path()));
        for prefix in ["~", "$HOME", "%USERPROFILE%"] {
            let name = format!("{prefix}/密钥 test");
            let args = options(&name, "").unwrap();
            assert_eq!(args, ["-i", path.to_str().unwrap()]);
            assert_eq!(options("", &format!("-i \"{name}\"")).unwrap(), args);
        }
        for (payload, mode) in [(r#"{"mode":"ssh","host":"host"}"#, ""),
            (r#"{"mode":"ssh","host":"host","authMode":"key","keyPath":"file"}"#, "key")] {
            let Endpoint::Ssh { auth_mode, key_path, .. } = serde_json::from_str(payload).unwrap() else { panic!() };
            assert_eq!(auth_mode, mode);
            assert_eq!(key_path, if mode.is_empty() { "" } else { "file" });
        }
    }

    #[test]
    fn ssh_once_preserves_stdout_but_redacts_diagnostics() {
        for sample in ["Permission denied", "host key", "timed out", "connection refused", "other"] {
            let output = ssh_command_output("result".into(), &format!(r"{sample} C:\secret\key -pw token"));
            assert!(output.starts_with("result\n[stderr] "));
            for private in ["secret", "token", "-pw"] {
                assert!(!output.contains(private));
            }
        }
        assert_eq!(ssh_command_output("output".into(), " "), "output");
    }

    #[test]
    fn ssh_validation_never_echoes_inputs() {
        for (mode, key, password, extra) in [
            ("", "", "", "ssh -i secret"), ("", "", "", "secret"), ("", "", "", "-i \"secret"),
            ("", "", "", "-o"), ("", "", "", "-L -i secret"), ("", "", "", "-i"),
            ("key", "secret", "", "-i secret"), ("key", "secret", "secret", ""),
            ("password", "", "", ""), ("", "", "", "-pw secret"), ("key", "", "", ""),
            ("key", "C:/secret/nonexistent", "", ""), ("key", ".", "", ""),
        ] {
            let err = ssh_options(mode, key, password, extra, None).unwrap_err();
            assert!(!err.contains("secret"));
        }
    }

    #[test]
    fn plink_interactive_enables_pty_and_preserves_quoted_key_paths() {
        let extra = r#"-i "C:\Users\John Doe\.ssh\id_ed25519" -o 'ServerAliveInterval=15'"#;
        let args = split_cli_args(extra);
        assert_eq!(
            args,
            vec![
                "-i",
                r"C:\Users\John Doe\.ssh\id_ed25519",
                "-o",
                "ServerAliveInterval=15"
            ]
        );
        let interactive = plink_args("10.0.0.1", 22, "root", "pw", extra, None, None);
        assert!(interactive.iter().any(|a| a == "-t"));
        assert!(interactive
            .iter()
            .any(|a| a == r"C:\Users\John Doe\.ssh\id_ed25519"));
        let oneshot = plink_args("10.0.0.1", 22, "root", "pw", "", None, Some("uname -a"));
        assert!(!oneshot.iter().any(|a| a == "-t"));
    }

    #[test]
    fn accepted_tcp_stream_is_blocking_and_honors_read_timeout() {
        let server = TcpServer::bind("127.0.0.1", 0).expect("bind");
        let port = server.local_addr().port();
        let _client = std::net::TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let stop = AtomicBool::new(false);
        let mut stream = accept_client(&server, &stop)
            .expect("accept ok")
            .expect("accepted stream");
        let mut buf = [0u8; 16];
        let started = std::time::Instant::now();
        let err = stream.read(&mut buf).expect_err("idle read must time out");
        assert!(is_idle_read_error(&err), "unexpected error: {err:?}");
        assert!(
            started.elapsed() >= Duration::from_millis(25),
            "accepted stream stayed non-blocking and returned in {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn putty_hostkey_helpers_handle_ipv6_extra_hostkey_and_uncached_fallback() {
        assert!(putty_registry_key_matches("ssh-ed25519@22:192.168.1.10", "192.168.1.10", 22));
        assert!(putty_registry_key_matches("ssh-ed25519@22:[fe80::1]", "fe80::1", 22));
        assert!(!putty_registry_key_matches("ssh-ed25519@22:192.168.1.100", "192.168.1.10", 22));
        assert!(extra_has_hostkey("-v -hostkey SHA256:abc123"));
        assert!(!extra_has_hostkey("-i C:\\id_ed25519"));
        assert!(is_plink_hostkey_not_cached(
            "The host key is not cached for this server: SHA256:abcdef1234567890"
        ));
        assert!(!is_plink_hostkey_not_cached(
            "WARNING - POTENTIAL SECURITY BREACH! The host key is not cached"
        ));
    }

    #[test]
    fn write_interactive_until_sends_single_keystrokes_immediately() {
        let server = TcpServer::bind("127.0.0.1", 0).expect("bind server");
        let port = server.local_addr().port();
        let mut client = open_endpoint(&Endpoint::TcpClient {
            host: "127.0.0.1".into(),
            port,
            local_addr: None,
        })
        .expect("connect");
        let mut peer = loop {
            if let Some(p) = server.try_accept().expect("accept") {
                break p;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        client
            .write_interactive_until(b"h", || false)
            .expect("interactive write");
        let mut buf = [0u8; 8];
        let n = peer.read(&mut buf).expect("peer read");
        assert_eq!(&buf[..n], b"h");
        client.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn win_serial_path_dcb_and_busy_io_error() {
        let p3: String = String::from_utf16_lossy(&format_win_serial_path("COM3"));
        assert_eq!(p3, "\\\\.\\COM3\0");
        let p10: String = String::from_utf16_lossy(&format_win_serial_path(r"\\.\COM10"));
        assert_eq!(p10, "\\\\.\\COM10\0");

        let cfg = kdock_core::SerialConfig::default();
        let params = cfg.to_port_params().expect("default serial params");
        let mut dcb: windows_sys::Win32::Devices::Communication::DCB =
            unsafe { std::mem::zeroed() };
        configure_win_dcb(&mut dcb, &params);
        assert_eq!(dcb.BaudRate, 115200);
        assert_eq!(dcb.ByteSize, 8);
        assert_eq!((dcb._bitfield >> 4) & 0b11, 1, "default DTR=true");
        assert_eq!((dcb._bitfield >> 12) & 0b11, 0, "default RTS=false");
        assert_eq!(dcb._bitfield & 1, 1, "fBinary=1");

        let err = std::io::Error::from_raw_os_error(5);
        let msg = format_serial_open_io_error("COM9", &err);
        assert!(msg.contains("COM9") && msg.contains("占用"), "msg={msg}");
    }

    #[cfg(windows)]
    #[test]
    fn win_overlapped_serial_write_never_blocks_behind_pending_read() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use windows_sys::Win32::Foundation::{
            CloseHandle, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, ReadFile, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
            PIPE_ACCESS_DUPLEX,
        };
        use windows_sys::Win32::System::Pipes::{
            ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
        };

        let pipe_name = format!(
            r"\\.\pipe\kdock-overlapped-test-{}-{}",
            std::process::id(),
            kdock_core::now_ms()
        );
        let wide: Vec<u16> = pipe_name.encode_utf16().chain(std::iter::once(0)).collect();
        let server = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                PIPE_ACCESS_DUPLEX,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
                1,
                4096,
                4096,
                0,
                std::ptr::null(),
            )
        };
        assert_ne!(server, INVALID_HANDLE_VALUE, "create named pipe");

        let client_handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OVERLAPPED,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(client_handle, INVALID_HANDLE_VALUE, "open overlapped client");
        unsafe {
            let _ = ConnectNamedPipe(server, std::ptr::null_mut());
        }

        let mut reader = WinSerialPort::from_overlapped_handle(client_handle);
        let writer = reader.try_clone().expect("clone overlapped handle");
        let cancel_handle = reader.try_clone().expect("clone cancel handle");
        let read_started = std::sync::Arc::new(AtomicBool::new(false));
        let read_started_bg = read_started.clone();
        let reader_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 64];
            read_started_bg.store(true, Ordering::Release);
            reader.read(&mut buf)
        });
        while !read_started.load(Ordering::Acquire) {
            std::thread::yield_now();
        }
        std::thread::sleep(Duration::from_millis(25));

        // 42-byte command (<= 64B): must complete immediately even while reader is blocked in ReadFile.
        let payload = b"SWITCH_MATRIX_INPUT_PORT_HDMI_CHANNEL_01\r\n";
        let mut conn = Conn::Serial(writer);
        let t0 = std::time::Instant::now();
        conn.write_paced_until(payload, || false)
            .expect("overlapped serial write");
        let write_elapsed = t0.elapsed();
        assert!(
            write_elapsed < Duration::from_millis(25),
            "write unexpectedly stalled for {write_elapsed:?}"
        );

        let mut got = [0u8; 64];
        let mut got_len: u32 = 0;
        let ok = unsafe {
            ReadFile(
                server,
                got.as_mut_ptr(),
                got.len() as u32,
                &mut got_len,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0, "server read");
        assert_eq!(&got[..got_len as usize], payload);

        // Cancelling overlapped I/O unblocks the parked reader immediately.
        let cancel_t0 = std::time::Instant::now();
        cancel_handle.cancel_io();
        let read_res = reader_thread.join().expect("reader thread join");
        assert!(read_res.is_err(), "cancelled read should return error");
        assert!(
            cancel_t0.elapsed() < Duration::from_millis(50),
            "cancel took {:?}",
            cancel_t0.elapsed()
        );

        drop(conn);
        drop(cancel_handle);
        unsafe {
            CloseHandle(server);
        }
    }
}
