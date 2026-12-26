//! TCP / UDP 传输层。
//!
//! 纯 std 实现，不依赖任何 UI 或 Tauri，也不重复实现 HEX / 行尾处理——
//! 那些仍然只在 [`crate::hex`] 与 [`crate::lineending`] 里有一份。

use std::fmt;
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use socket2::{Domain, Protocol, Socket, Type};

/// 网络层错误。所有分支都带可读消息，不会 panic。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NetError {
    /// 主机名 / 地址解析失败。
    BadAddress { text: String, msg: String },
    /// 绑定本地端口失败（例如端口被占用）。
    Bind { addr: String, msg: String },
    /// 连接远端失败。
    Connect { addr: String, msg: String },
    /// 其它 IO 错误。**保留 [`ErrorKind`]**，这样"读超时"这类
    /// 非致命情况在往上传递时不会被误判成真错误。
    Io { kind: ErrorKind, msg: String },
}

impl NetError {
    /// 构造一个保留 kind 的 IO 错误。
    pub fn io(kind: ErrorKind, msg: impl Into<String>) -> NetError {
        NetError::Io {
            kind,
            msg: msg.into(),
        }
    }

    /// 包住一个真实的 `std::io::Error`，保留它的 kind。
    pub fn from_io(e: &std::io::Error, ctx: &str) -> NetError {
        NetError::Io {
            kind: e.kind(),
            msg: format!("{ctx}: {e}"),
        }
    }

    pub fn kind(&self) -> Option<ErrorKind> {
        match self {
            NetError::Io { kind, .. } => Some(*kind),
            _ => None,
        }
    }

    /// 读超时（空闲）。
    pub fn is_timeout(&self) -> bool {
        matches!(self.kind(), Some(ErrorKind::TimedOut))
    }

    /// 读线程应当忽略、继续轮询的情况：空闲超时 / 被信号打断 / 非阻塞无数据。
    pub fn is_idle(&self) -> bool {
        matches!(
            self.kind(),
            Some(ErrorKind::TimedOut | ErrorKind::WouldBlock | ErrorKind::Interrupted)
        )
    }
}

impl fmt::Display for NetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NetError::BadAddress { text, msg } => write!(f, "地址 {text} 无法解析: {msg}"),
            NetError::Bind { addr, msg } => write!(f, "绑定 {addr} 失败: {msg}"),
            NetError::Connect { addr, msg } => write!(f, "连接 {addr} 失败: {msg}"),
            NetError::Io { msg, .. } => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for NetError {}

/// 解析 `host:port` 的全部地址。
pub fn resolve_all(host: &str, port: u16) -> Result<Vec<SocketAddr>, NetError> {
    let text = format!("{host}:{port}");
    let addrs: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|e| NetError::BadAddress {
            text: text.clone(),
            msg: e.to_string(),
        })?
        .collect();
    if addrs.is_empty() {
        return Err(NetError::BadAddress {
            text,
            msg: "解析不到任何地址".into(),
        });
    }
    Ok(addrs)
}

/// 解析 `host:port` 中的第一个地址。
pub fn resolve(host: &str, port: u16) -> Result<SocketAddr, NetError> {
    Ok(resolve_all(host, port)?[0])
}

/// TCP 监听端。
#[derive(Debug, Clone)]
pub struct TcpServer {
    listener: Arc<TcpListener>,
    addr: SocketAddr,
}

impl TcpServer {
    /// 绑定并开始监听。端口填 0 表示由系统分配。
    pub fn bind(host: &str, port: u16) -> Result<TcpServer, NetError> {
        let addr = resolve(host, port)?;
        let listener = TcpListener::bind(addr).map_err(|e| NetError::Bind {
            addr: addr.to_string(),
            msg: e.to_string(),
        })?;
        let addr = listener
            .local_addr()
            .map_err(|e| NetError::from_io(&e, "读取本地地址失败"))?;
        Ok(TcpServer {
            listener: Arc::new(listener),
            addr,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn local_port(&self) -> u16 {
        self.addr.port()
    }

    pub fn set_nonblocking(&self, on: bool) -> Result<(), NetError> {
        self.listener
            .set_nonblocking(on)
            .map_err(|e| NetError::from_io(&e, "设置非阻塞失败"))
    }

    /// 阻塞接受一个连接。
    pub fn accept(&self) -> Result<TcpStream, NetError> {
        self.listener
            .accept()
            .map(|(s, _)| s)
            .map_err(|e| NetError::from_io(&e, "accept 失败"))
    }

    /// 非阻塞接受：没连接时返回 `Ok(None)`。
    pub fn try_accept(&self) -> Result<Option<TcpStream>, NetError> {
        match self.listener.accept() {
            Ok((s, _)) => Ok(Some(s)),
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
            Err(e) => Err(NetError::from_io(&e, "accept 失败")),
        }
    }
}

/// 作为客户端连接指定的 `host:port`。
/// 双栈主机名（如 `localhost` -> `[::1], 127.0.0.1`）会按解析结果依次尝试，
/// 避免 Windows 优先返回 `[::1]` 时连不上 IPv4-only 服务端。
pub fn connect_tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, NetError> {
    let addrs = resolve_all(host, port)?;
    let mut last_err = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, timeout) {
            Ok(s) => return Ok(s),
            Err(e) => {
                last_err = Some(NetError::Connect {
                    addr: addr.to_string(),
                    msg: e.to_string(),
                });
            }
        }
    }
    Err(last_err.expect("resolve_all returns non-empty"))
}

/// 从指定本机网卡地址发起 TCP 连接。`local_host` 为空时按系统路由选择。
pub fn connect_tcp_from(
    local_host: &str,
    host: &str,
    port: u16,
    timeout: Duration,
) -> Result<TcpStream, NetError> {
    if local_host.trim().is_empty() {
        return connect_tcp(host, port, timeout);
    }
    let local_ip = local_host
        .trim()
        .parse::<IpAddr>()
        .map_err(|e| NetError::BadAddress {
            text: local_host.to_string(),
            msg: e.to_string(),
        })?;
    // 本机选的是 IPv4 就只连 IPv4，选 IPv6 就只连 IPv6：
    // 双栈主机名（比如 localhost）解析出的第一个地址未必同族，bind 会直接报 family 不支持。
    let addrs = resolve_all(host, port)?;
    connect_resolved(local_ip, host, port, addrs, timeout)
}

fn connect_resolved(
    local_ip: IpAddr, host: &str, port: u16, addrs: Vec<SocketAddr>, timeout: Duration,
) -> Result<TcpStream, NetError> {
    let local = SocketAddr::new(local_ip, 0);
    let mut last = None;
    for remote in addrs.into_iter().filter(|a| a.is_ipv4() == local.is_ipv4()) {
        match connect_bound(local, remote, timeout) {
            Ok(stream) => return Ok(stream),
            Err(e @ NetError::Connect { .. }) => last = Some(e),
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| NetError::BadAddress {
        text: format!("{host}:{port}"),
        msg: format!("没有与本机地址 {local_ip} 同族的地址"),
    }))
}

fn connect_bound(local: SocketAddr, remote: SocketAddr, timeout: Duration) -> Result<TcpStream, NetError> {
    let domain = if local.is_ipv4() {
        Domain::IPV4
    } else {
        Domain::IPV6
    };
    let socket = Socket::new(domain, Type::STREAM, Some(Protocol::TCP))
        .map_err(|e| NetError::from_io(&e, "创建 TCP socket 失败"))?;
    socket.bind(&local.into()).map_err(|e| NetError::Bind {
        addr: local.to_string(),
        msg: e.to_string(),
    })?;
    socket
        .connect_timeout(&remote.into(), timeout)
        .map_err(|e| NetError::Connect {
            addr: remote.to_string(),
            msg: format!("经本机 {local} 连接失败: {e}"),
        })?;
    Ok(socket.into())
}

/// UDP 端点。内部用 `Arc` 共享 socket，因此 `clone()` 得到的是同一个端点，
/// 可以同时给读线程和写端用。
#[derive(Clone)]
pub struct UdpEndpoint {
    socket: Arc<UdpSocket>,
    remote: Arc<Mutex<Option<SocketAddr>>>,
    local: SocketAddr,
}

impl fmt::Debug for UdpEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UdpEndpoint")
            .field("local", &self.local)
            .field("remote", &self.remote())
            .finish()
    }
}

impl UdpEndpoint {
    /// 绑定 `0.0.0.0:local_port`。端口填 0 表示由系统分配。
    pub fn bind(local_port: u16) -> Result<UdpEndpoint, NetError> {
        UdpEndpoint::bind_host("0.0.0.0", local_port)
    }

    pub fn bind_host(host: &str, local_port: u16) -> Result<UdpEndpoint, NetError> {
        let addr = match host.parse::<IpAddr>() {
            Ok(ip) => SocketAddr::new(ip, local_port),
            Err(_) => resolve(host, local_port)?,
        };
        let socket = UdpSocket::bind(addr).map_err(|e| NetError::Bind {
            addr: addr.to_string(),
            msg: e.to_string(),
        })?;
        // 允许向 255.255.255.255 / 网段广播地址发送 UDP 调试包
        let _ = socket.set_broadcast(true);
        // Windows 默认开启 SIO_UDP_CONNRESET：向未监听端口发包收到 ICMP Port Unreachable 后，
        // 下一次 recv_from 会报 WSAECONNRESET (10054) 杀死整个 UDP 监听。显式关闭。
        #[cfg(windows)]
        disable_udp_connreset(&socket);
        let local = socket
            .local_addr()
            .map_err(|e| NetError::from_io(&e, "读取本地地址失败"))?;
        Ok(UdpEndpoint {
            socket: Arc::new(socket),
            remote: Arc::new(Mutex::new(None)),
            local,
        })
    }

    pub fn local_addr(&self) -> SocketAddr {
        self.local
    }

    pub fn local_port(&self) -> u16 {
        self.local.port()
    }

    pub fn remote(&self) -> Option<SocketAddr> {
        *self.remote.lock().expect("remote mutex")
    }

    pub fn set_remote(&self, host: &str, port: u16) -> Result<(), NetError> {
        let want_v4 = self.local.is_ipv4();
        let addr = resolve_all(host, port)?
            .into_iter()
            .find(|a| a.is_ipv4() == want_v4)
            .ok_or_else(|| NetError::BadAddress {
                text: format!("{host}:{port}"),
                msg: format!(
                    "没有与本机 UDP 地址 {} 同族（{}）的目标地址",
                    self.local,
                    if want_v4 { "IPv4" } else { "IPv6" }
                ),
            })?;
        *self.remote.lock().expect("remote mutex") = Some(addr);
        Ok(())
    }

    pub fn set_read_timeout(&self, timeout: Duration) -> Result<(), NetError> {
        self.socket
            .set_read_timeout(Some(timeout))
            .map_err(|e| NetError::from_io(&e, "设置读超时失败"))
    }

    pub fn socket(&self) -> &UdpSocket {
        &self.socket
    }

    pub fn send_to(&self, data: &[u8], addr: SocketAddr) -> Result<usize, NetError> {
        self.socket
            .send_to(data, addr)
            .map_err(|e| NetError::from_io(&e, "UDP 发送失败"))
    }

    /// 发往已配置的远端。
    pub fn send(&self, data: &[u8]) -> Result<usize, NetError> {
        let addr = self
            .remote()
            .ok_or_else(|| NetError::io(ErrorKind::NotConnected, "UDP 还没有设置远端地址"))?;
        self.send_to(data, addr)
    }

    /// 收一个报文。读超时会以 `ErrorKind::TimedOut` 的形式返回，
    /// 调用方据此判断"当前没有数据"，而不是把它当成致命错误。
    pub fn recv(&self, buf: &mut [u8]) -> Result<(usize, SocketAddr), NetError> {
        self.socket
            .recv_from(buf)
            .map_err(|e| NetError::from_io(&e, "UDP 接收失败"))
    }

    /// 收数据；如果此前没配置远端，就把发送方记成远端（UDP 调试常见用法）。
    pub fn recv_learn(&self, buf: &mut [u8]) -> Result<usize, NetError> {
        let (n, from) = self.recv(buf)?;
        let mut remote = self.remote.lock().expect("remote mutex");
        if remote.is_none() {
            *remote = Some(from);
        }
        Ok(n)
    }
}

#[cfg(windows)]
fn disable_udp_connreset(socket: &UdpSocket) {
    use std::os::windows::io::AsRawSocket;
    const SIO_UDP_CONNRESET: u32 = 0x9800_000C;
    extern "system" {
        fn WSAIoctl(
            s: usize,
            dw_io_control_code: u32,
            lpv_in_buffer: *mut std::ffi::c_void,
            cb_in_buffer: u32,
            lpv_out_buffer: *mut std::ffi::c_void,
            cb_out_buffer: u32,
            lpcb_bytes_returned: *mut u32,
            lp_overlapped: *mut std::ffi::c_void,
            lp_completion_routine: *mut std::ffi::c_void,
        ) -> i32;
    }
    let mut flag: u32 = 0; // FALSE
    let mut returned: u32 = 0;
    unsafe {
        WSAIoctl(
            socket.as_raw_socket() as usize,
            SIO_UDP_CONNRESET,
            (&mut flag as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bound_tcp_skips_other_family_and_retries_a_failed_peer() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let loopback = addr.ip();
        let peers = vec!["[::1]:0".parse().unwrap(), "127.0.0.1:0".parse().unwrap(), addr];
        let stream = connect_resolved(loopback, "fixture", addr.port(), peers,
            Duration::from_millis(500)).unwrap();
        assert_eq!(stream.peer_addr().unwrap(), addr);
        assert_eq!(stream.local_addr().unwrap().ip(), loopback);
    }

    #[test]
    fn connect_tcp_localhost_reaches_ipv4_only_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let port = listener.local_addr().expect("local addr").port();
        let accept = std::thread::spawn(move || listener.accept().expect("accept"));
        let client = connect_tcp("localhost", port, Duration::from_secs(2))
            .expect("localhost should fall back to 127.0.0.1");
        let (server, _) = accept.join().expect("accept thread");
        assert!(client.peer_addr().unwrap().is_ipv4());
        drop(server);
    }

    #[test]
    fn udp_localhost_matches_ipv4_family_and_roundtrips_large_datagram() {
        let recv_ep = UdpEndpoint::bind_host("127.0.0.1", 0).expect("bind recv");
        recv_ep
            .set_read_timeout(Duration::from_millis(500))
            .expect("timeout");
        let send_ep = UdpEndpoint::bind(0).expect("bind send");
        send_ep
            .set_remote("localhost", recv_ep.local_port())
            .expect("set_remote localhost");
        assert!(send_ep.remote().unwrap().is_ipv4());
        // 8 KB > 4096 B：验证大包不被截断或报 WSAEMSGSIZE
        let big = vec![0x5Au8; 8192];
        assert_eq!(send_ep.send(&big).expect("send 8KB"), big.len());
        let mut buf = vec![0u8; 65_535];
        let (n, _) = recv_ep.recv(&mut buf).expect("recv 8KB");
        assert_eq!(&buf[..n], &big[..]);
    }

    #[test]
    fn udp_survives_sending_to_closed_port() {
        // 先绑定一个临时端口然后立刻释放，确保该端口无人监听
        let unused_port = UdpSocket::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let ep = UdpEndpoint::bind(0).expect("bind");
        ep.set_read_timeout(Duration::from_millis(60)).expect("timeout");
        ep.set_remote("127.0.0.1", unused_port).expect("remote");
        let _ = ep.send(b"ping");
        let mut buf = [0u8; 1024];
        match ep.recv(&mut buf) {
            Err(e) => assert!(
                e.is_idle(),
                "expected idle timeout after ICMP unreachable, got {e:?}"
            ),
            Ok(_) => {}
        }
    }

    #[test]
    fn tcp_client_can_bind_to_a_selected_local_address() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listener");
        let port = listener.local_addr().expect("local addr").port();
        let accept = std::thread::spawn(move || listener.accept().expect("accept"));
        let client = connect_tcp_from("127.0.0.1", "127.0.0.1", port, Duration::from_secs(2))
            .expect("connect from local address");
        let (server, _) = accept.join().expect("accept thread");
        assert_eq!(client.local_addr().unwrap().ip().to_string(), "127.0.0.1");
        drop(server);
    }

    #[test]
    fn udp_can_bind_to_a_selected_local_address() {
        let ep = UdpEndpoint::bind_host("127.0.0.1", 0).expect("bind udp");
        assert_eq!(ep.local_addr().ip().to_string(), "127.0.0.1");
    }
}
