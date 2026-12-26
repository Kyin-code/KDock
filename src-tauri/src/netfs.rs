//! 文件管理页的"网络盘"后端：FTP / FTPS（显式 AUTH TLS + 隐式 990）/ TFTP。
//!
//! 设计要点：
//!   · 协议自己写（FTP 是一行一行的纯文本；TFTP 是 RFC 1350 + blksize/tsize 选项），
//!     不引第三方 FTP crate —— 少一层依赖，也少一份要跟的对端怪癖；
//!   · FTPS 的 TLS 用 rustls（Apache-2.0/MIT/ISC；仓库里 ureq 本来就在用它），
//!     证书默认走系统信任根（webpki-roots），内网自签名设备可以勾"不校验证书"；
//!   · 数据连接（RETR/STOR/LIST）和控制连接共用同一份 ClientConfig（开了会话缓存），
//!     否则 vsftpd 这类 require_ssl_reuse=YES 的服务器会拒掉数据连接；
//!   · 会话按 id 存在全局表里（控制连接是有状态的，不能每次命令重连），
//!     TFTP 是无状态的一问一答，不需要会话；
//!   · 内置 TFTP 服务端（给设备/下位机来取固件用）也在这个模块里，不依赖任何外部程序。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use kdock_core::net::connect_tcp_from;

pub(crate) mod transfer;


const IO_TIMEOUT: Duration = Duration::from_secs(20);

/* ───────────────────────── TLS ───────────────────────── */

/// "不校验证书"模式：内网设备大多是自签名证书，UI 上默认不勾，
/// 勾上就从"拒绝一切"换成"接受一切"（连接建立后仍会把指纹回显给上层看）。
#[derive(Debug)]
struct NoVerify(Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for NoVerify {
    fn verify_server_cert(
        &self,
        _end_entity: &rustls::pki_types::CertificateDer<'_>,
        _intermediates: &[rustls::pki_types::CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: rustls::pki_types::UnixTime,
    ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
        Ok(rustls::client::danger::ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &rustls::pki_types::CertificateDer<'_>,
        dss: &rustls::DigitallySignedStruct,
    ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// 一份 TLS 配置。同一个 FTP 会话的控制连接和数据连接共用它（会话缓存才有意义）。
fn tls_config(insecure: bool) -> Arc<ClientConfig> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .expect("rustls 默认协议版本");
    let mut cfg = if insecure {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(NoVerify(provider)))
            .with_no_client_auth()
    } else {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        builder.with_root_certificates(roots).with_no_client_auth()
    };
    // FTPS 的数据连接要复用控制连接的 TLS 会话（vsftpd 默认就要求这个）
    cfg.resumption = rustls::client::Resumption::store(Arc::new(rustls::client::ClientSessionMemoryCache::new(32)));
    Arc::new(cfg)
}

fn tls_wrap(cfg: &Arc<ClientConfig>, tcp: TcpStream, host: &str) -> Result<StreamOwned<ClientConnection, TcpStream>, String> {
    tcp.set_read_timeout(Some(IO_TIMEOUT)).ok();
    tcp.set_write_timeout(Some(IO_TIMEOUT)).ok();
    let name = ServerName::try_from(host.to_string()).map_err(|e| format!("服务器名不合法（{host}）: {e}"))?;
    let conn = ClientConnection::new(cfg.clone(), name).map_err(|e| format!("TLS 初始化失败: {e}"))?;
    Ok(StreamOwned::new(conn, tcp))
}

/* ───────────────────────── 通道 ───────────────────────── */

/// 控制连接 / 数据连接都收敛成这一个：明文或 TLS，上层不用分支。
enum Chan {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Read for Chan {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Chan::Plain(s) => s.read(buf),
            Chan::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Chan {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            Chan::Plain(s) => s.write(buf),
            Chan::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            Chan::Plain(s) => s.flush(),
            Chan::Tls(s) => s.flush(),
        }
    }
}

impl Chan {
    /// 正常关闭数据通道：TLS 通道先发 close_notify 再关闭 TCP，
    /// 避免严苛的 FTPS 服务端把无 close_notify 的 EOF 判为 426 传输截断。
    fn finish(self) {
        if let Chan::Tls(mut s) = self {
            // 0 字节 STOR 不会触发首包 write()，需先完成 TLS 握手再发加密 close_notify
            if s.conn.is_handshaking() {
                let _ = s.conn.complete_io(&mut s.sock);
            }
            s.conn.send_close_notify();
            let _ = s.conn.complete_io(&mut s.sock);
        }
    }
}

/* ───────────────────────── FTP ───────────────────────── */

#[derive(Debug, Clone)]
pub struct Entry {
    pub name: String,
    pub size: u64,
    pub is_dir: bool,
    pub mtime: String,
}

impl Entry {
    fn json(&self) -> Value {
        json!({ "name": self.name, "size": self.size, "is_dir": self.is_dir, "mtime": self.mtime })
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReplyState {
    Ready,
    AwaitingFinal,
    Broken,
}

// Strict framing: EOF is never a line terminator. A multiline response ends
// only at the original three-digit code followed by a space and a full CRLF.
fn ftp_reply(reader: &mut impl Read) -> Result<(u16, String), String> {
    let mut buf = Vec::new();
    let mut code: Option<[u8; 3]> = None;
    loop {
        let start = buf.len();
        loop {
            let mut byte = [0];
            reader
                .read_exact(&mut byte)
                .map_err(|e| io_err("读取完整 FTP 应答", e))?;
            buf.push(byte[0]);
            if buf.len() - start > 4096 || buf.len() > 16 * 1024 {
                return Err("FTP 应答超长".into());
            }
            if byte[0] == b'\n' {
                break;
            }
        }
        let line = buf[start..]
            .strip_suffix(b"\r\n")
            .ok_or("FTP 应答行未正确终止")?;
        if line.contains(&b'\r') {
            return Err("FTP 应答含无效换行".into());
        }
        if code.is_none() {
            if line.len() < 4
                || !line[..3].iter().all(u8::is_ascii_digit)
                || !matches!(line[3], b' ' | b'-')
            {
                return Err("FTP 应答首行无效".into());
            }
            code = Some([line[0], line[1], line[2]]);
        }
        if let Some(expected) = code {
            if line.starts_with(&expected) && line.get(3) == Some(&b' ') {
                let n = u16::from(expected[0] - b'0') * 100
                    + u16::from(expected[1] - b'0') * 10
                    + u16::from(expected[2] - b'0');
                return Ok((n, String::from_utf8_lossy(&buf).into_owned()));
            }
        }
    }
}

struct Ftp {
    state: ReplyState,
    ctrl: Chan,
    cfg: Arc<ClientConfig>,
    /// 连的是哪台（TLS 的 SNI / 证书校验要用域名，不能用标签里抠出来的）
    host: String,
    /// 数据连接要不要 TLS（PROT P）。FTPS 都是 P。
    data_tls: bool,
    /// 控制连接对端的 IP —— PASV 应答里给的地址经常是内网地址甚至 0.0.0.0，用对端 IP 更稳。
    peer: IpAddr,
    local_addr: Option<String>,
    label: String,
    mlsd: bool,
}

fn io_err(what: &str, e: std::io::Error) -> String {
    format!("{what}失败: {e}")
}

fn check_ftp_line(line: &str) -> Result<(), String> {
    if line.contains(['\r', '\n', '\0']) {
        return Err("FTP 命令不能包含换行或空字节".into());
    }
    Ok(())
}

impl Ftp {
    fn read_reply(&mut self) -> Result<(u16, String), String> {
        let previous = std::mem::replace(&mut self.state, ReplyState::Broken);
        let reply = ftp_reply(&mut self.ctrl)?;
        self.state = match (previous, reply.0) {
            (ReplyState::AwaitingFinal, 226 | 250) => ReplyState::Ready,
            (ReplyState::AwaitingFinal | ReplyState::Broken, _) | (_, 421 | 426) => ReplyState::Broken,
            (_, 125 | 150) => ReplyState::AwaitingFinal,
            (_, 200..=599) => ReplyState::Ready,
            _ => ReplyState::Broken,
        };
        if self.state == ReplyState::Broken {
            return Err(format!("FTP 应答不同步，请重连：{}", reply.1.trim()));
        }
        Ok(reply)
    }

    fn send(&mut self, line: &str) -> Result<(), String> {
        check_ftp_line(line)?;
        let s = format!("{line}\r\n");
        self.ctrl
            .write_all(s.as_bytes())
            .map_err(|e| io_err("写命令", e))?;
        self.ctrl.flush().map_err(|e| io_err("写命令", e))
    }

    fn cmd(&mut self, line: &str) -> Result<(u16, String), String> {
        if self.state != ReplyState::Ready { return Err("FTP 控制连接不可用，请重连".into()); }
        if let Err(e) = self.send(line) {
            self.state = ReplyState::Broken;
            return Err(e);
        }
        self.read_reply()
    }

    /// 跑一条命令并要求应答码在 codes 里，否则报错（把服务器那句话带出来，排障最有用）
    fn must(&mut self, line: &str, codes: &[u16]) -> Result<String, String> {
        let (c, t) = self.cmd(line)?;
        if codes.contains(&c) {
            Ok(t)
        } else {
            Err(format!("{} → {}", line, t.trim()))
        }
    }

    fn open(
        cfg: TlsCfg,
        host: &str,
        port: u16,
        user: &str,
        pass: &str,
        data_tls: bool,
        local_addr: Option<String>,
    ) -> Result<Ftp, String> {
        let addr = (host, port)
            .to_socket_addrs()
            .map_err(|e| format!("解析地址失败（{host}:{port}）: {e}"))?
            .next()
            .ok_or_else(|| format!("解析不到地址：{host}:{port}"))?;
        let tcp = connect_tcp_from(
            local_addr.as_deref().unwrap_or(""),
            host,
            port,
            Duration::from_secs(8),
        )
        .map_err(|e| format!("连不上 {host}:{port} → {e}"))?;
        tcp.set_read_timeout(Some(IO_TIMEOUT)).ok();
        tcp.set_write_timeout(Some(IO_TIMEOUT)).ok();
        tcp.set_nodelay(true).ok();
        let peer = tcp.peer_addr().map(|a| a.ip()).unwrap_or_else(|_| addr.ip());
        let tls = tls_config(cfg.insecure);
        let mut me = Ftp {
            state: ReplyState::Ready,
            ctrl: if cfg.implicit {
                Chan::Tls(Box::new(tls_wrap(&tls, tcp, host)?))
            } else {
                Chan::Plain(tcp)
            },
            cfg: tls,
            host: host.to_string(),
            data_tls,
            peer,
            local_addr,
            label: format!("FTP {host}:{port}"),
            mlsd: false,
        };
        let (c, t) = me.read_reply()?;
        if c != 220 {
            return Err(format!("服务器没准备好：{}", t.trim()));
        }
        if cfg.explicit {
            me.must("AUTH TLS", &[234, 334])?;
            // 把控制连接升级成 TLS：句柄复制一份给 TLS 那半（同一张 socket），
            // 然后把明文那句柄扔掉 —— 两条 handle 指向同一个 socket，读写都作数
            let plain = match &me.ctrl {
                Chan::Plain(s) => s.try_clone().map_err(|e| io_err("复制控制连接句柄", e))?,
                other => {
                    let _ = other;
                    return Err("内部错误：AUTH TLS 后控制连接不是明文".into());
                }
            };
            let cfg2 = me.cfg.clone();
            me.ctrl = Chan::Tls(Box::new(tls_wrap(&cfg2, plain, host)?));
        }
        // 无论显式还是隐式 FTPS，RFC 4217 都要求发送 PBSZ 0 + PROT P 开启数据通道 TLS
        if cfg.explicit || cfg.implicit {
            me.must("PBSZ 0", &[200])?;
            if data_tls {
                me.must("PROT P", &[200])?;
            }
        }
        // 登录
        let (c, _) = me.cmd(&format!("USER {}", user))?;
        if c == 331 {
            me.must(&format!("PASS {}", pass), &[230, 202])?;
        } else if c != 230 {
            return Err("服务器不接受这个用户名".into());
        }
        me.must("TYPE I", &[200])?;
        // 有没有 MLSD（能给出带时间戳的结构化列表）
        if let Ok(t) = me.must("FEAT", &[211]) {
            me.mlsd = t.to_uppercase().contains("MLSD");
        }
        if me.state != ReplyState::Ready { return Err("FTP 控制连接未就绪".into()); }
        Ok(me)
    }

    /// 开数据连接：EPSV 优先（IPv6/防火墙友好），不行再 PASV。
    fn data_socket(&mut self, transfer_id: Option<u32>) -> Result<Chan, String> {
        let sock = match self.must("EPSV", &[229]) {
            Ok(t) => {
                // 229 Entering Extended Passive Mode (|||6446|)
                // 注意：分隔符后面尾巴上还有个 '|)'，只取数字那一段
                let p = t
                    .split("|||")
                    .nth(1)
                    .map(|s| s.trim().chars().take_while(|c| c.is_ascii_digit()).collect::<String>())
                    .and_then(|s| s.parse::<u16>().ok())
                    .ok_or_else(|| format!("看不懂 EPSV 应答：{}", t.trim()))?;
                connect_tcp_from(
                    self.local_addr.as_deref().unwrap_or(""),
                    &self.peer.to_string(),
                    p,
                    Duration::from_secs(8),
                )
                .map_err(|e| format!("数据连接失败（{}:{p}）: {e}", self.peer))?
            }
            Err(_) => {
                let t = self.must("PASV", &[227])?;
                let inside = t
                    .split('(')
                    .nth(1)
                    .and_then(|s| s.split(')').next())
                    .ok_or_else(|| format!("看不懂 PASV 应答：{}", t.trim()))?;
                let nums: Vec<u16> = inside.split(',').filter_map(|x| x.trim().parse().ok()).collect();
                if nums.len() < 6 || nums[4] > 255 || nums[5] > 255 {
                    return Err(format!("看不懂 PASV 应答：{}", t.trim()));
                }
                let port = nums[4] * 256 + nums[5];
                connect_tcp_from(
                    self.local_addr.as_deref().unwrap_or(""),
                    &self.peer.to_string(),
                    port,
                    Duration::from_secs(8),
                )
                .map_err(|e| format!("数据连接失败（{}:{port}）: {e}", self.peer))?
            }
        };
        if let Some(id) = transfer_id { transfer::attach(id, &sock)?; }
        sock.set_read_timeout(Some(IO_TIMEOUT)).ok();
        sock.set_write_timeout(Some(IO_TIMEOUT)).ok();
        if self.data_tls {
            let host = self.host.clone();
            let cfg = self.cfg.clone();
            Ok(Chan::Tls(Box::new(tls_wrap(&cfg, sock, &host)?)))
        } else {
            Ok(Chan::Plain(sock))
        }
    }

    fn list(&mut self, path: &str) -> Result<Vec<Entry>, String> {
        let path = if path.trim().is_empty() { "/" } else { path };
        let data = self.data_socket(None)?;
        let use_mlsd = self.mlsd;
        let cmd = if use_mlsd { format!("MLSD {}", path) } else { format!("LIST {}", path) };
        let (c, t) = self.cmd(&cmd)?;
        if c != 150 && c != 125 {
            // 有些服务器对不存在的目录先给 550，再给一个空列表；直接报错更清楚
            return Err(format!("{cmd} → {}", t.trim()));
        }
        let mut raw = Vec::new();
        let mut d = data;
        d.read_to_end(&mut raw).map_err(|e| io_err("读目录列表", e))?;
        drop(d);
        let (c2, t2) = self.read_reply()?;
        if c2 != 226 && c2 != 250 {
            return Err(format!("列目录没成功：{}", t2.trim()));
        }
        let text = String::from_utf8_lossy(&raw).to_string();
        Ok(if use_mlsd { parse_mlsd(&text) } else { parse_list(&text) })
    }

    fn finish_transfer(
        &mut self,
        id: u32,
        bytes: u64,
        progress: &mut impl FnMut(u64),
    ) -> Result<u64, String> {
        transfer::detach(id);
        transfer::check(id)?;
        let (code, text) = self.read_reply()?;
        if !matches!(code, 226 | 250) {
            return Err(format!("传输没正常结束：{}", text.trim()));
        }
        transfer::check(id)?;
        if bytes % transfer::STEP != 0 {
            progress(bytes);
            transfer::check(id)?;
        }
        Ok(bytes)
    }

    fn retr(
        &mut self,
        id: u32,
        path: &str,
        sink: &mut dyn Write,
        mut on_progress: impl FnMut(u64),
    ) -> Result<u64, String> {
        transfer::check(id)?;
        let mut data = self.data_socket(Some(id))?;
        transfer::check(id)?;
        let (c, t) = self.cmd(&format!("RETR {}", path))?;
        if c != 150 && c != 125 {
            return Err(format!("取文件失败：{}", t.trim()));
        }
        let total = transfer::copy_checked(&mut data, sink, &mut on_progress, || transfer::check(id))?;
        drop(data);
        self.finish_transfer(id, total, &mut on_progress)
    }

    fn stor(
        &mut self,
        id: u32,
        path: &str,
        src: &mut dyn Read,
        mut on_progress: impl FnMut(u64),
    ) -> Result<u64, String> {
        transfer::check(id)?;
        let mut data = self.data_socket(Some(id))?;
        transfer::check(id)?;
        let (c, t) = self.cmd(&format!("STOR {}", path))?;
        if c != 150 && c != 125 {
            return Err(format!("发文件失败：{}", t.trim()));
        }
        let sent = transfer::copy_checked(src, &mut data, &mut on_progress, || transfer::check(id))?;
        transfer::check(id)?;
        data.flush().map_err(|e| io_err("刷新数据连接", e))?;
        transfer::check(id)?;
        data.finish();
        self.finish_transfer(id, sent, &mut on_progress)
    }
}

#[derive(Clone, Copy)]
struct TlsCfg {
    explicit: bool,
    implicit: bool,
    insecure: bool,
}

/// MLSD：`type=file;size=1234;modify=20240101120000; name`
fn parse_mlsd(text: &str) -> Vec<Entry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        let (facts, name) = match line.split_once(' ') {
            Some((f, n)) => (f, n.trim()),
            None => continue,
        };
        if name == "." || name == ".." {
            continue;
        }
        let mut size = 0u64;
        let mut is_dir = false;
        let mut mtime = String::new();
        let mut self_ref = false;
        for kv in facts.split(';') {
            if let Some((k, v)) = kv.split_once('=') {
                match k.to_ascii_lowercase().as_str() {
                    // cdir / pdir 是"当前目录 / 上级目录"自己，列表里不该出现
                    "type" => {
                        is_dir = v.eq_ignore_ascii_case("dir");
                        self_ref = v.eq_ignore_ascii_case("cdir") || v.eq_ignore_ascii_case("pdir");
                    }
                    "size" => size = v.parse().unwrap_or(0),
                    "modify" => mtime = fmt_ftp_time(v),
                    _ => {}
                }
            }
        }
        if self_ref {
            continue;
        }
        out.push(Entry { name: name.to_string(), size, is_dir, mtime });
    }
    sort_entries(&mut out);
    out
}

/// 跳过前 n 个空白分隔的字段，返回剩下那截（名字里有空格也不怕）
fn rest_after_fields(line: &str, n: usize) -> &str {
    let mut it = line.char_indices().peekable();
    let mut seen = 0;
    while let Some((i, c)) = it.next() {
        if c.is_whitespace() {
            // 字段结束：连着的空白一起吃掉
            while let Some(&(_, c2)) = it.peek() {
                if c2.is_whitespace() {
                    it.next();
                } else {
                    break;
                }
            }
            seen += 1;
            if seen >= n {
                return line[i..].trim_start();
            }
        }
    }
    line.trim_start()
}

/// `01-02-24` / `2024-01-02` 这种开头 = DOS/Windows 风格列表
fn is_dos_date(tok: &str) -> bool {
    let groups: Vec<&str> = tok.split('-').collect();
    groups.len() == 3 && groups.iter().all(|g| !g.is_empty() && g.chars().all(|c| c.is_ascii_digit()))
}

/// LIST：要么是 unix 风格（`-rw-r--r-- 1 u g 1234 Jan 01 12:00 name`），
/// 要么是 DOS 风格（`01-01-24  12:00PM  <DIR>  name` / `...  2048  name`）。两种都认。
fn parse_list(text: &str) -> Vec<Entry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim().is_empty() {
            continue;
        }
        let up = line.to_uppercase();
        let parts: Vec<&str> = line.split_whitespace().collect();
        // DOS / Windows 风格
        if parts.len() >= 3 && is_dos_date(parts[0]) {
            let is_dir = up.contains("<DIR>");
            let size = if is_dir { 0 } else { parts[2].replace(',', "").parse().unwrap_or(0) };
            let name = if is_dir {
                line.as_bytes()
                    .windows(5)
                    .position(|w| w.eq_ignore_ascii_case(b"<DIR>"))
                    .map(|i| line[i + 5..].trim().to_string())
                    .unwrap_or_default()
            } else {
                parts[3..].join(" ")
            };
            if !name.is_empty() && name != "." && name != ".." {
                out.push(Entry { name, size, is_dir, mtime: dos_date(line) });
            }
            continue;
        }
        // unix 风格：权限行 + 链接数 + owner + group + size + 月 日 时 名
        if parts.len() >= 9 && (parts[0].starts_with('-') || parts[0].starts_with('d') || parts[0].starts_with('l')) {
            let is_dir = parts[0].starts_with('d');
            let size: u64 = parts[4].parse().unwrap_or(0);
            let name = rest_after_fields(line, 8).to_string();
            if name == "." || name == ".." || name.is_empty() {
                continue;
            }
            let mtime = format!("{} {} {}", parts[5], parts[6], parts[7]);
            out.push(Entry { name, size, is_dir, mtime });
            continue;
        }
        // 兜底：只当名字（有些精简服务器只回文件名）
        let name = line.trim().to_string();
        if !name.is_empty() && name != "." && name != ".." {
            out.push(Entry { name, size: 0, is_dir: false, mtime: String::new() });
        }
    }
    sort_entries(&mut out);
    out
}

fn sort_entries(v: &mut [Entry]) {
    v.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });
}

fn dos_date(line: &str) -> String {
    line.split_whitespace().take(2).collect::<Vec<_>>().join(" ")
}

/// 20240101120000 → 2024-01-01 12:00:00（解析不了就原样返回）
fn fmt_ftp_time(v: &str) -> String {
    let d: String = v.chars().take_while(|c| c.is_ascii_digit()).collect();
    if d.len() >= 14 {
        format!("{}-{}-{} {}:{}:{}", &d[0..4], &d[4..6], &d[6..8], &d[8..10], &d[10..12], &d[12..14])
    } else {
        v.to_string()
    }
}

/* ───────────────────────── TFTP（RFC 1350 + options） ───────────────────────── */

const TFTP_RRQ: u16 = 1;
const TFTP_WRQ: u16 = 2;
const TFTP_DATA: u16 = 3;
const TFTP_ACK: u16 = 4;
const TFTP_ERROR: u16 = 5;
const TFTP_OACK: u16 = 6;

fn tftp_err_text(code: u16, msg: &str) -> String {
    let name = match code {
        1 => "文件不存在",
        2 => "权限不允许",
        3 => "磁盘满了",
        4 => "非法操作",
        5 => "未知 TID（端口不对）",
        6 => "文件已存在",
        7 => "没有这个用户",
        _ => "TFTP 错误",
    };
    format!("{name}（{code}）{msg}")
}

fn tftp_opt_blksize() -> u16 {
    1468 // 以太网 MTU 1500 减去 IP/UDP/TFTP 头，避免分片
}

/// RRQ：取文件。返回字节数。
#[allow(dead_code)]
pub fn tftp_recv(host: &str, port: u16, remote: &str, sink: &mut dyn Write) -> Result<u64, String> {
    tftp_recv_from("", host, port, remote, sink)
}

pub fn tftp_recv_from(
    local_host: &str,
    host: &str,
    port: u16,
    remote: &str,
    sink: &mut dyn Write,
) -> Result<u64, String> {
    let local = if local_host.trim().is_empty() { "0.0.0.0" } else { local_host.trim() };
    let sock = UdpSocket::bind((local, 0)).map_err(|e| format!("建 UDP 失败（{local}）: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_secs(3))).ok();
    let server: SocketAddr = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("解析地址失败: {e}"))?
        .next()
        .ok_or_else(|| "解析不到地址".to_string())?;
    let mut req = Vec::new();
    req.extend_from_slice(&TFTP_RRQ.to_be_bytes());
    req.extend_from_slice(remote.as_bytes());
    req.push(0);
    req.extend_from_slice(b"octet\0");
    let bs = tftp_opt_blksize().to_string();
    req.extend_from_slice(b"blksize\0");
    req.extend_from_slice(bs.as_bytes());
    req.push(0);
    sock.send_to(&req, server).map_err(|e| format!("发 RRQ 失败: {e}"))?;

    let mut peer = server;
    let mut expect: u16 = 1;
    let mut received_any = false;
    let mut blk: usize = 512;
    let mut total: u64 = 0;
    let mut buf = vec![0u8; 2048 + 4];
    let mut retry = 0;
    loop {
        match sock.recv_from(&mut buf) {
            Ok((n, from)) => {
                if from.ip() != server.ip() {
                    continue; // 不是我们等的那个服务器
                }
                if n < 4 {
                    continue;
                }
                let op = u16::from_be_bytes([buf[0], buf[1]]);
                peer = from;
                match op {
                    TFTP_ERROR => {
                        let code = u16::from_be_bytes([buf[2], buf[3]]);
                        let msg = String::from_utf8_lossy(&buf[4..n.saturating_sub(1)]).to_string();
                        return Err(tftp_err_text(code, &msg));
                    }
                    TFTP_OACK => {
                        // 服务器答应了选项：回 ACK 0，然后开始收数据
                        if let Some(b) = parse_bs(&buf[2..n]) {
                            blk = b;
                        }
                        received_any = true;
                        send_ack(&sock, peer, 0)?;
                        retry = 0;
                    }
                    TFTP_DATA => {
                        let b = u16::from_be_bytes([buf[2], buf[3]]);
                        // 重复块（ACK 丢了）：重发 ACK 就行
                        if b == expect.wrapping_sub(1) {
                            send_ack(&sock, peer, b)?;
                            continue;
                        }
                        if b != expect {
                            return Err(format!("块号乱序：等到 {expect}，收到 {b}"));
                        }
                        received_any = true;
                        let payload = &buf[4..n];
                        sink.write_all(payload).map_err(|e| format!("写本地文件失败: {e}"))?;
                        total += payload.len() as u64;
                        send_ack(&sock, peer, b)?;
                        retry = 0;
                        if payload.len() < blk {
                            return Ok(total); // 短块 = 结束
                        }
                        expect = expect.wrapping_add(1);
                    }
                    _ => {}
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                retry += 1;
                if retry > 6 {
                    return Err(format!("收数据超时（{total} B 后没动静了）"));
                }
                // 收到过 OACK 或任意数据块后（含 16 位块号回绕到 0/1），超时都应重发上一个 ACK，不能重发新 RRQ
                if received_any {
                    send_ack(&sock, peer, expect.wrapping_sub(1))?;
                } else {
                    sock.send_to(&req, server).map_err(|e2| format!("重发 RRQ 失败: {e2}"))?;
                }
            }
            Err(e) => return Err(format!("收数据失败: {e}")),
        }
    }
}

fn parse_bs(opts: &[u8]) -> Option<usize> {
    let s = String::from_utf8_lossy(opts);
    let mut it = s.split('\0');
    while let Some(k) = it.next() {
        let v = it.next().unwrap_or("");
        if k.eq_ignore_ascii_case("blksize") {
            return v.trim().parse::<usize>().ok().filter(|b| *b >= 8 && *b <= 65464);
        }
    }
    None
}

fn send_ack(sock: &UdpSocket, peer: SocketAddr, block: u16) -> Result<(), String> {
    let mut p = Vec::with_capacity(4);
    p.extend_from_slice(&TFTP_ACK.to_be_bytes());
    p.extend_from_slice(&block.to_be_bytes());
    sock.send_to(&p, peer).map_err(|e| format!("发 ACK 失败: {e}"))?;
    Ok(())
}

/// WRQ：送文件。
#[allow(dead_code)]
pub fn tftp_send(host: &str, port: u16, remote: &str, data: &[u8]) -> Result<u64, String> {
    tftp_send_from("", host, port, remote, data)
}

pub fn tftp_send_from(
    local_host: &str,
    host: &str,
    port: u16,
    remote: &str,
    data: &[u8],
) -> Result<u64, String> {
    let local = if local_host.trim().is_empty() { "0.0.0.0" } else { local_host.trim() };
    let sock = UdpSocket::bind((local, 0)).map_err(|e| format!("建 UDP 失败（{local}）: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_secs(3))).ok();
    let server: SocketAddr = (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("解析地址失败: {e}"))?
        .next()
        .ok_or_else(|| "解析不到地址".to_string())?;
    let mut req = Vec::new();
    req.extend_from_slice(&TFTP_WRQ.to_be_bytes());
    req.extend_from_slice(remote.as_bytes());
    req.push(0);
    req.extend_from_slice(b"octet\0");
    let bs = tftp_opt_blksize().to_string();
    req.extend_from_slice(b"blksize\0");
    req.extend_from_slice(bs.as_bytes());
    req.push(0);
    sock.send_to(&req, server).map_err(|e| format!("发 WRQ 失败: {e}"))?;

    let mut blk = 512usize;
    let mut buf = vec![0u8; 2048];
    let peer;
    let mut retry = 0;
    // 等第一个 ACK（0）或者 OACK
    loop {
        match sock.recv_from(&mut buf) {
            Ok((n, from)) => {
                if from.ip() != server.ip() {
                    continue;
                }
                if n < 4 {
                    continue;
                }
                let op = u16::from_be_bytes([buf[0], buf[1]]);
                match op {
                    TFTP_ERROR => {
                        let code = u16::from_be_bytes([buf[2], buf[3]]);
                        let msg = String::from_utf8_lossy(&buf[4..n.saturating_sub(1)]).to_string();
                        return Err(tftp_err_text(code, &msg));
                    }
                    TFTP_OACK => {
                        peer = from;
                        if let Some(b) = parse_bs(&buf[2..n]) {
                            blk = b;
                        }
                        // RFC 2347: WRQ OACK is acknowledged directly by DATA block 1, not ACK 0.
                        break;
                    }
                    TFTP_ACK => {
                        let b = u16::from_be_bytes([buf[2], buf[3]]);
                        if b == 0 {
                            peer = from;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                retry += 1;
                if retry > 6 {
                    return Err("服务器没应答（WRQ 超时）".into());
                }
                sock.send_to(&req, server).map_err(|e2| format!("重发 WRQ 失败: {e2}"))?;
            }
            Err(e) => return Err(format!("收 ACK 失败: {e}")),
        }
    }

    // 一块一块发；RFC 1350 规定文件长度正好是 blk 整数倍时必须补发一个 0 字节结束包
    let mut chunks: Vec<&[u8]> = if data.is_empty() {
        vec![&data[..0]]
    } else {
        data.chunks(blk).collect()
    };
    if !data.is_empty() && data.len() % blk == 0 {
        chunks.push(&data[..0]);
    }
    for (i, c) in chunks.iter().enumerate() {
        let block = (i as u16).wrapping_add(1);
        let mut pkt = Vec::with_capacity(4 + c.len());
        pkt.extend_from_slice(&TFTP_DATA.to_be_bytes());
        pkt.extend_from_slice(&block.to_be_bytes());
        pkt.extend_from_slice(c);
        // RFC 1123 §4.2.3.1 (Sorcerer's Apprentice): 仅在发送本块或壁钟超时时发 DATA，
        // 收到重复旧 ACK 只忽略继续等，且绝不重置 3s 重传截止时间。
        let retry_interval = Duration::from_secs(3);
        sock.send_to(&pkt, peer).map_err(|e| format!("发数据失败: {e}"))?;
        let mut deadline = std::time::Instant::now() + retry_interval;
        let mut tries = 0;
        loop {
            let now = std::time::Instant::now();
            let timed_out = if now >= deadline {
                true
            } else {
                let _ = sock.set_read_timeout(Some((deadline - now).min(Duration::from_millis(500))));
                match sock.recv_from(&mut buf) {
                    Ok((n, from)) => {
                        if from == peer && n >= 4 {
                            let op = u16::from_be_bytes([buf[0], buf[1]]);
                            if op == TFTP_ERROR {
                                let code = u16::from_be_bytes([buf[2], buf[3]]);
                                let msg = String::from_utf8_lossy(&buf[4..n.saturating_sub(1)]).to_string();
                                return Err(tftp_err_text(code, &msg));
                            }
                            if op == TFTP_ACK && u16::from_be_bytes([buf[2], buf[3]]) == block {
                                break;
                            }
                        }
                        false
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {
                        std::time::Instant::now() >= deadline
                    }
                    Err(e) => return Err(format!("收 ACK 失败: {e}")),
                }
            };
            if timed_out {
                tries += 1;
                if tries > 6 {
                    return Err(format!("第 {block} 块没等到 ACK"));
                }
                sock.send_to(&pkt, peer).map_err(|e2| format!("重发数据失败: {e2}"))?;
                deadline = std::time::Instant::now() + retry_interval;
            }
        }
    }
    Ok(data.len() as u64)
}

/* ───────────────────────── 会话表 + 命令 ───────────────────────── */

static NETFS_SEQ: AtomicU32 = AtomicU32::new(1);
static NETFS: LazyLock<Mutex<HashMap<u32, Ftp>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn progress(app: &AppHandle, id: u32, key: Option<&str>, path: &str, done: u64) {
    let _ = app.emit("netfs://progress", json!({ "id": id, "transferId": key, "path": path, "bytes": done }));
}

/// 打开一个网络文件会话。proto: ftp / ftps（显式）/ ftps_implicit / tftp
#[tauri::command]
pub fn netfs_open(
    proto: String,
    host: String,
    port: Option<u16>,
    user: Option<String>,
    password: Option<String>,
    insecure: Option<bool>,
    local_addr: Option<String>,
) -> Result<Value, String> {
    let host = host.trim().to_string();
    if host.is_empty() {
        return Err("要填服务器地址".into());
    }
    let p = proto.to_lowercase();
    if p == "tftp" {
        // TFTP 没有连接概念：这里只是把参数记住（顺便探一下地址能不能解析）
        let port = port.unwrap_or(69);
        (host.as_str(), port)
            .to_socket_addrs()
            .map_err(|e| format!("解析地址失败（{host}:{port}）: {e}"))?
            .next()
            .ok_or_else(|| format!("解析不到地址：{host}:{port}"))?;
        let id = NETFS_SEQ.fetch_add(1, Ordering::Relaxed);
        return Ok(json!({ "id": id, "label": format!("TFTP {host}:{port}"), "note": "TFTP 没有目录列表：直接填路径取/送文件" }));
    }
    let (explicit, implicit, default_port) = match p.as_str() {
        "ftp" => (false, false, 21),
        "ftps" => (true, false, 21),
        "ftps_implicit" => (false, true, 990),
        other => return Err(format!("不认识的协议：{other}（可用 ftp / ftps / ftps_implicit / tftp）")),
    };
    let port = port.unwrap_or(default_port);
    let user = user.unwrap_or_default();
    let user = if user.is_empty() { "anonymous".to_string() } else { user };
    let pass = password.unwrap_or_default();
    let insecure = insecure.unwrap_or(false);
    // FTP（不加密）时 data_tls 没意义；FTPS 两个模式都加密数据
    let tls = TlsCfg { explicit, implicit, insecure };
    let data_tls = explicit || implicit;
    let me = Ftp::open(tls, &host, port, &user, &pass, data_tls, local_addr)?;
    let label = me.label.clone();
    let id = NETFS_SEQ.fetch_add(1, Ordering::Relaxed);
    let mlsd = me.mlsd;
    NETFS.lock().expect("netfs mutex").insert(id, me);
    Ok(json!({
        "id": id, "label": label,
        "note": if mlsd { "MLSD（带时间戳的结构化列表）" } else { "LIST（老式列表）" },
    }))
}

#[tauri::command]
pub fn netfs_close(id: u32) {
    let mut g = NETFS.lock().expect("netfs mutex");
    transfer::close(id);
    if let Some(mut s) = g.remove(&id) {
        let _ = s.send("QUIT"); // 好聚好散：有些服务器不 QUIT 会留半截连接
    }
}

#[tauri::command]
pub fn netfs_sessions() -> Vec<Value> {
    NETFS
        .lock()
        .expect("netfs mutex")
        .iter()
        .map(|(id, s)| json!({ "id": id, "label": s.label }))
        .chain(transfer::sessions())
        .collect()
}

fn with_idle_ftp<T>(id: u32, op: impl FnOnce(&mut Ftp) -> Result<T, String>) -> Result<T, String> {
    let mut sessions = NETFS.lock().expect("netfs mutex");
    let ftp = sessions.get_mut(&id).ok_or_else(|| format!("会话 {id} 不存在或正在传输"))?;
    let result = op(ftp);
    if ftp.state != ReplyState::Ready {
        sessions.remove(&id);
    }
    result
}

#[tauri::command]
pub async fn netfs_list(id: u32, path: String) -> Result<Vec<Value>, String> {
    with_idle_ftp(id, |s| Ok(s.list(&path)?.iter().map(|e| e.json()).collect()))
}

#[tauri::command]
pub fn netfs_stat(id: u32, path: String) -> Result<Value, String> {
    with_idle_ftp(id, |s| {
        match s.cmd(&format!("SIZE {}", path))? {
            (213, t) => Ok(json!({ "size": t.split_whitespace().nth(1).and_then(|v| v.parse::<u64>().ok()) })),
            _ => Ok(json!({ "size": null })),
        }
    })
}

struct CrcWriter<W> {
    inner: W,
    crc: crc32fast::Hasher,
}

impl<W: Write> Write for CrcWriter<W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(data)?;
        self.crc.update(&data[..n]);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

fn temporary_for(path: &std::path::Path) -> Result<tempfile::NamedTempFile, String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(std::path::Path::new("."));
    tempfile::Builder::new()
        .prefix(".kdock-")
        .suffix(".part")
        .tempfile_in(parent)
        .map_err(|e| format!("创建同目录临时文件失败: {e}"))
}

fn commit_file(tmp: tempfile::NamedTempFile, path: &std::path::Path) -> Result<(), String> {
    // Persist replaces in the same directory. Never unlink the old file first.
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("同步临时文件失败: {e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("写入 {} 失败: {}", path.display(), e.error))?;
    Ok(())
}

fn commit_download(tmp: tempfile::NamedTempFile, path: &std::path::Path, overwrite: bool) -> Result<(), String> {
    if overwrite { return commit_file(tmp, path); }
    tmp.as_file().sync_all().map_err(|e| io_err("同步下载文件", e))?;
    tmp.persist_noclobber(path).map_err(|e| {
        if e.error.kind() == std::io::ErrorKind::AlreadyExists {
            "目标文件已存在，请确认覆盖".to_owned()
        } else {
            io_err("保存下载文件", e.error)
        }
    })?;
    Ok(())
}

#[test]
fn download_rechecks_destination_atomically() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("existing");
    let mut temp = temporary_for(&path).unwrap();
    temp.write_all(b"new").unwrap();
    std::fs::write(&path, b"other").unwrap();
    assert!(commit_download(temp, &path, false).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"other");
    let mut temp = temporary_for(&path).unwrap();
    temp.write_all(b"new").unwrap();
    commit_download(temp, &path, true).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"new");
}

fn session_get(
    id: u32,
    path: &str,
    save_to: &str,
    overwrite: bool,
    tftp: Option<(&str, u16, &str)>,
    transfer_id: Option<&str>,
    mut on_progress: impl FnMut(u64),
) -> Result<(u64, u32), String> {
    let dest = std::path::Path::new(save_to);
    if !overwrite && (dest.try_exists().map_err(|e| io_err("检查下载路径", e))? || dest.is_symlink()) {
        return Err("目标文件已存在，请确认覆盖".into());
    }
    let mut sink = CrcWriter {
        inner: temporary_for(dest)?,
        crc: crc32fast::Hasher::new(),
    };
    let commit = |mut sink: CrcWriter<tempfile::NamedTempFile>, bytes| {
        sink.flush().map_err(|e| io_err("刷新下载文件", e))?;
        commit_download(sink.inner, dest, overwrite)?;
        Ok((bytes, sink.crc.finalize()))
    };
    if let Some((h, p, local)) = tftp {
        let n = tftp_recv_from(local, h, p, path.trim_start_matches('/'), &mut sink)?;
        on_progress(n);
        return commit(sink, n);
    }
    check_ftp_line(path)?;
    transfer::transfer(id, transfer_id, |ftp| {
        transfer::check(id)?;
        on_progress(0);
        let bytes = ftp.retr(id, path, &mut sink, &mut on_progress)?;
        transfer::begin_commit(id)?;
        commit(sink, bytes)
    })
}

/// 把数据发到服务器（FTP STOR / TFTP WRQ）——命令层和测试都走这里
pub fn session_put(
    id: u32,
    path: &str,
    data: &[u8],
    tftp: Option<(&str, u16, &str)>,
    transfer_id: Option<&str>,
    mut on_progress: impl FnMut(u64),
) -> Result<u64, String> {
    if let Some((h, p, local)) = tftp {
        let n = tftp_send_from(local, h, p, path.trim_start_matches('/'), data)?;
        on_progress(n);
        return Ok(n);
    }
    check_ftp_line(path)?;
    transfer::transfer(id, transfer_id, |ftp| {
        transfer::check(id)?;
        on_progress(0);
        ftp.stor(id, path, &mut &data[..], &mut on_progress)
    })
}

#[tauri::command]
pub async fn netfs_get(
    app: AppHandle,
    id: u32,
    path: String,
    save_to: String,
    tftp_host: Option<String>,
    tftp_port: Option<u16>,
    tftp_local: Option<String>,
    transfer_id: Option<String>,
    overwrite_confirmed: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let local = tftp_local.as_deref().unwrap_or("");
        let tftp = tftp_host
            .as_deref()
            .map(|h| (h, tftp_port.unwrap_or(69), local));
        let key = transfer_id.as_deref();
        let (bytes, crc32) = session_get(id, &path, &save_to, overwrite_confirmed.unwrap_or(false), tftp, key, |done| {
            progress(&app, id, key, &path, done)
        })?;
        Ok(json!({ "bytes": bytes, "path": save_to, "crc32": crc32, "transferId": key }))
    })
    .await
    .map_err(|_| "下载任务中断".to_owned())?
}

/// 把一个文件发到服务器（FTP STOR / TFTP WRQ）
#[tauri::command]
pub async fn netfs_put(
    app: AppHandle,
    id: u32,
    path: String,
    data: Vec<u8>,
    tftp_host: Option<String>,
    tftp_port: Option<u16>,
    tftp_local: Option<String>,
    transfer_id: Option<String>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let local = tftp_local.as_deref().unwrap_or("");
        let tftp = tftp_host
            .as_deref()
            .map(|h| (h, tftp_port.unwrap_or(69), local));
        let key = transfer_id.as_deref();
        let n = session_put(id, &path, &data, tftp, key, |done| {
            progress(&app, id, key, &path, done)
        })?;
        Ok(json!({ "bytes": n, "crc32": crc32fast::hash(&data), "transferId": key }))
    })
    .await
    .map_err(|_| "上传任务中断".to_owned())?
}

/// Stream local files directly to FTP, avoiding a full-file copy through IPC.
#[tauri::command]
pub async fn netfs_put_file(
    app: AppHandle,
    window: tauri::WebviewWindow,
    id: u32,
    path: String,
    local_path: String,
    transfer_id: Option<String>,
) -> Result<Value, String> {
    if window.label() != "main" {
        return Err("仅主窗口可上传本机文件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        check_ftp_line(&path)?;
        let local = std::path::Path::new(&local_path);
        if !local.is_absolute() || !local.is_file() {
            return Err("请选择本机文件".to_string());
        }
        let mut file = std::fs::File::open(local).map_err(|e| e.to_string())?;
        let key = transfer_id.as_deref();
        let bytes = transfer::transfer(id, key, |ftp| {
            transfer::check(id)?;
            progress(&app, id, key, &path, 0);
            ftp.stor(id, &path, &mut file, |done| {
                progress(&app, id, key, &path, done)
            })
        })?;
        Ok(json!({ "bytes": bytes, "transferId": key }))
    })
    .await
    .map_err(|_| "上传任务中断".to_owned())?
}

#[tauri::command]
pub fn netfs_mkdir(id: u32, path: String) -> Result<(), String> {
    check_ftp_line(&path)?;
    with_idle_ftp(id, |s| s.must(&format!("MKD {path}"), &[257, 250]).map(drop))
}

#[tauri::command]
pub fn netfs_delete(id: u32, path: String, is_dir: bool) -> Result<(), String> {
    check_ftp_line(&path)?;
    let verb = if is_dir { "RMD" } else { "DELE" };
    with_idle_ftp(id, |s| s.must(&format!("{verb} {path}"), &[250]).map(drop))
}

#[tauri::command]
pub fn netfs_rename(id: u32, from: String, to: String) -> Result<(), String> {
    check_ftp_line(&from)?;
    check_ftp_line(&to)?;
    with_idle_ftp(id, |s| {
        s.must(&format!("RNFR {from}"), &[350])?;
        s.must(&format!("RNTO {to}"), &[250]).map(drop)
    })
}

/* ───────────────────────── 内置 TFTP 服务端 ───────────────────────── */

struct TftpSrv {
    stop: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
    root: String,
    port: u16,
    allow_write: bool,
}

static TFTP_SRV: LazyLock<Mutex<Option<TftpSrv>>> = LazyLock::new(|| Mutex::new(None));

fn srv_log(app: &AppHandle, text: &str) {
    let _ = app.emit("tftp://log", json!({ "text": text, "ts": kdock_core::session::now_ms() }));
}

/// 把客户端给的路径收拾成"根目录里的一个相对路径"，顺手挡住 `..` 与 Windows 盘符穿越
fn safe_join(root: &str, remote: &str) -> Result<std::path::PathBuf, String> {
    let rel = remote.trim().trim_start_matches(['/', '\\']).replace('\\', "/");
    let mut out = std::path::PathBuf::from(root);
    let mut pushed = false;
    for part in rel.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') || part.contains('\0') {
            return Err("路径非法（不允许 ..、盘符或空字节，只允许根目录下面）".into());
        }
        let mut comps = std::path::Path::new(part).components();
        match (comps.next(), comps.next()) {
            (Some(std::path::Component::Normal(_)), None) => {
                out.push(part);
                pushed = true;
            }
            _ => return Err("路径非法（只允许相对文件名）".into()),
        }
    }
    if !pushed {
        return Err("文件名不能为空".into());
    }
    Ok(out)
}

const TFTP_MAX_TRANSFERS: u32 = 8;
const TFTP_MAX_UPLOAD: u64 = 512 * 1024 * 1024;
static TFTP_TRANSFERS: AtomicU32 = AtomicU32::new(0);

struct TransferPermit<'a>(&'a AtomicU32);

impl<'a> TransferPermit<'a> {
    fn claim(count: &'a AtomicU32) -> Option<Self> {
        count
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < TFTP_MAX_TRANSFERS).then_some(n + 1)
            })
            .ok()?;
        Some(Self(count))
    }
}

impl Drop for TransferPermit<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn upload_size(written: u64, size: u64) -> Result<u64, String> {
    written
        .checked_add(size)
        .filter(|n| *n <= TFTP_MAX_UPLOAD)
        .ok_or_else(|| "单文件超过 TFTP 上传上限 512 MiB".into())
}

fn upload_declared_size(options: &[u8]) -> Result<Option<u64>, String> {
    let mut fields = options.split(|b| *b == 0);
    while let (Some(key), Some(raw)) = (fields.next(), fields.next()) {
        if key.eq_ignore_ascii_case(b"tsize") {
            let size = std::str::from_utf8(raw)
                .ok()
                .and_then(|v| v.parse::<u64>().ok())
                .ok_or("无效的 TFTP 文件大小")?;
            return upload_size(0, size).map(Some);
        }
    }
    Ok(None)
}

#[tauri::command]
pub fn tftp_server_start(
    app: AppHandle,
    root: String,
    port: Option<u16>,
    allow_write: Option<bool>,
) -> Result<Value, String> {
    tftp_server_stop();
    let port = port.unwrap_or(69);
    let root = root.trim().to_string();
    if root.is_empty() {
        return Err("要选一个 TFTP 根目录".into());
    }
    std::fs::create_dir_all(&root).map_err(|e| format!("建根目录失败: {e}"))?;
    let allow_write = allow_write.unwrap_or(false);
    let sock = UdpSocket::bind(("0.0.0.0", port)).map_err(|e| {
        format!("监听 UDP {port} 失败: {e}（69 端口要管理员权限；换个 1024 以上的端口，或者用管理员启动 KDock）")
    })?;
    let stop = Arc::new(AtomicBool::new(false));
    {
        *TFTP_SRV.lock().expect("tftp mutex") = Some(TftpSrv {
            stop: stop.clone(),
            handle: None,
            root: root.clone(),
            port,
            allow_write,
        });
    }
    let app2 = app.clone();
    let root_for_emit = root.clone();
    let root_for_loop = root.clone();
    let stop_for_loop = stop.clone();
    let handle = std::thread::spawn(move || {
        let _ = app2.emit("tftp://state", json!({ "running": true, "port": port, "root": root_for_emit, "allowWrite": allow_write }));
        sock.set_read_timeout(Some(Duration::from_millis(300))).ok();
        let mut buf = vec![0u8; 2048];
        while !stop_for_loop.load(Ordering::Relaxed) {
            match sock.recv_from(&mut buf) {
                Ok((n, from)) => {
                    if n < 4 {
                        continue;
                    }
                    let op = u16::from_be_bytes([buf[0], buf[1]]);
                    if !matches!(op, TFTP_RRQ | TFTP_WRQ) {
                        continue;
                    }
                    let Some(permit) = TransferPermit::claim(&TFTP_TRANSFERS) else {
                        let _ = send_err(&sock, from, 0, "Server busy");
                        continue;
                    };
                    let pkt = buf[..n].to_vec();
                    let st = stop_for_loop.clone();
                    let root2 = root_for_loop.clone();
                    let app3 = app2.clone();
                    let result = std::thread::Builder::new().spawn(move || {
                        let _permit = permit;
                        if let Err(e) = srv_handle(
                            |line| srv_log(&app3, line),
                            &pkt,
                            from,
                            &root2,
                            allow_write,
                            st,
                        ) {
                            srv_log(&app3, &format!("{from} → 失败：{e}"));
                        }
                    });
                    if result.is_err() {
                        let _ = send_err(&sock, from, 0, "Server busy");
                    }
                }
                Err(ref e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(_) => break,
            }
        }
        // 清理属于本实例的状态（含异常退出）；只有已无新实例接管时才广播 running:false
        let should_emit = match TFTP_SRV.lock() {
            Ok(mut g) => {
                if g.as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(&cur.stop, &stop_for_loop))
                {
                    *g = None;
                    true
                } else {
                    g.is_none()
                }
            }
            Err(_) => true,
        };
        if should_emit {
            let _ = app2.emit("tftp://state", json!({ "running": false }));
        }
    });
    if let Ok(mut g) = TFTP_SRV.lock() {
        if let Some(cur) = g.as_mut() {
            if Arc::ptr_eq(&cur.stop, &stop) {
                cur.handle = Some(handle);
            }
        }
    }
    Ok(json!({ "running": true, "port": port, "root": root }))
}

fn srv_handle(
    log: impl Fn(&str),
    pkt: &[u8],
    from: SocketAddr,
    root: &str,
    allow_write: bool,
    stop: Arc<AtomicBool>,
) -> Result<(), String> {
    let op = u16::from_be_bytes([pkt[0], pkt[1]]);
    if op != TFTP_RRQ && op != TFTP_WRQ {
        return Ok(());
    }
    // 文件名（到第一个 0 结束）
    let rest = &pkt[2..];
    let name_end = rest
        .iter()
        .position(|b| *b == 0)
        .ok_or("包不完整（没有文件名）")?;
    let remote = String::from_utf8_lossy(&rest[..name_end]).to_string();
    let mode = &rest[name_end + 1..];
    let mode_end = mode.iter().position(|b| *b == 0).ok_or("缺少传输模式")?;
    let opts = &mode[mode_end + 1..];
    let mut blk: usize = 512;
    let size_only = opts.windows(5).any(|w| w.eq_ignore_ascii_case(b"tsize"));
    let req_blk = parse_bs(opts);
    if let Some(b) = req_blk {
        blk = b;
    }
    let path = safe_join(root, &remote)?;
    // 每个请求用一个自己的端口（标准要求的 TID），客户端会把后续数据发到这个端口
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("建 UDP 失败: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_secs(3))).ok();
    log(&format!(
        "{from} → {} {}",
        if op == TFTP_RRQ { "取" } else { "送" },
        remote
    ));

    if op == TFTP_RRQ {
        let mut file = std::fs::File::open(&path).map_err(|e| {
            let _ = send_err(&sock, from, 1, &format!("{remote}: {e}"));
            format!("读 {} 失败: {e}", path.display())
        })?;
        // 只在客户端显式协商了 blksize 或 tsize 时才回 OACK（避免破坏纯 RFC 1350 客户端）
        let size = file
            .metadata()
            .map_err(|e| io_err("读取文件大小", e))?
            .len();
        let oack = build_oack(req_blk, size_only.then_some(size));
        let mut ack = [0u8; 4];
        if let Some(o) = oack {
            sock.send_to(&o, from)
                .map_err(|e| format!("发 OACK 失败: {e}"))?;
            let (n, peer) = sock
                .recv_from(&mut ack)
                .map_err(|e| format!("等 ACK 失败: {e}"))?;
            if peer != from || n != 4 || ack != [0, 4, 0, 0] {
                return Err("没收到 ACK 0".into());
            }
        }
        // Stream only one block. Exact multiples end with an empty DATA block.
        let mut remaining = size;
        let mut block = 0u16;
        loop {
            block = block.wrapping_add(1);
            let n = remaining.min(blk as u64) as usize;
            let last = n < blk;
            let mut p = vec![0u8; 4 + n];
            p[..2].copy_from_slice(&TFTP_DATA.to_be_bytes());
            p[2..4].copy_from_slice(&block.to_be_bytes());
            file.read_exact(&mut p[4..])
                .map_err(|e| io_err("读文件", e))?;
            remaining -= n as u64;
            let mut tries = 0;
            let max_tries = if last { 1 } else { 5 };
            // RFC 1123 §4.2.3.1: 仅首次发送与壁钟超时时重传 DATA，收到重复旧 ACK 不立即重发也不重置超时
            let retry_interval = Duration::from_secs(3);
            sock.send_to(&p, from)
                .map_err(|e| format!("发数据失败: {e}"))?;
            let mut deadline = std::time::Instant::now() + retry_interval;
            loop {
                if stop.load(Ordering::Relaxed) {
                    return Ok(());
                }
                let now = std::time::Instant::now();
                let timed_out = if now >= deadline {
                    true
                } else {
                    let _ = sock
                        .set_read_timeout(Some((deadline - now).min(Duration::from_millis(500))));
                    match sock.recv_from(&mut ack) {
                        Ok((n, peer)) if peer == from && n >= 4 => {
                            if u16::from_be_bytes([ack[0], ack[1]]) == TFTP_ACK
                                && u16::from_be_bytes([ack[2], ack[3]]) == block
                            {
                                break;
                            }
                            false
                        }
                        Ok(_) => false,
                        Err(ref e)
                            if e.kind() == std::io::ErrorKind::WouldBlock
                                || e.kind() == std::io::ErrorKind::TimedOut =>
                        {
                            std::time::Instant::now() >= deadline
                        }
                        Err(e) => return Err(format!("等 ACK 失败: {e}")),
                    }
                };
                if timed_out {
                    tries += 1;
                    if tries >= max_tries {
                        if last {
                            break; // 最后一块：没等到就没等到
                        }
                        return Err(format!("第 {block} 块没等到 ACK"));
                    }
                    sock.send_to(&p, from)
                        .map_err(|e2| format!("重发数据失败: {e2}"))?;
                    deadline = std::time::Instant::now() + retry_interval;
                }
            }
            if last {
                break;
            }
        }
        log(&format!("{remote} 已送出（{size} B）"));
        return Ok(());
    }

    // WRQ：流式写盘到临时文件，完成后原子替换，避免大固件把内存撑爆
    if !allow_write {
        let _ = send_err(&sock, from, 2, "服务端没开「写入」开关");
        return Err("写请求被拒（没开写入开关）".into());
    }
    let declared = upload_declared_size(opts).map_err(|e| {
        let _ = send_err(&sock, from, 3, &e);
        e
    })?;
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d).map_err(|e| io_err("创建上传目录", e))?;
    }
    let mut tmp = temporary_for(&path)?;
    let mut writer = std::io::BufWriter::with_capacity(64 * 1024, &mut tmp);
    let mut last_ack = if let Some(o) = build_oack(req_blk, declared) {
        sock.send_to(&o, from)
            .map_err(|e| format!("发 OACK 失败: {e}"))?;
        o
    } else {
        send_ack(&sock, from, 0)?;
        let mut p = Vec::with_capacity(4);
        p.extend_from_slice(&TFTP_ACK.to_be_bytes());
        p.extend_from_slice(&0u16.to_be_bytes());
        p
    };
    let mut written: u64 = 0;
    let mut expect: u16 = 1;
    let mut tries: u32 = 0;
    let mut buf = vec![0u8; 65536];
    let recv_res: Result<(), String> = (|| loop {
        if stop.load(Ordering::Relaxed) {
            return Err("服务端已停止".into());
        }
        match sock.recv_from(&mut buf) {
            Ok((n, peer)) if peer == from && n >= 4 => {
                let op2 = u16::from_be_bytes([buf[0], buf[1]]);
                if op2 != TFTP_DATA {
                    continue;
                }
                let b = u16::from_be_bytes([buf[2], buf[3]]);
                if b != expect {
                    // 重复块：重发上一个 ACK
                    let _ = sock.send_to(&last_ack, peer);
                    continue;
                }
                tries = 0;
                let payload = &buf[4..n];
                if payload.len() > blk {
                    return Err("TFTP 数据块超过协商大小".into());
                }
                let total = upload_size(written, payload.len() as u64)?;
                if declared
                    .is_some_and(|size| total > size || (payload.len() < blk && total != size))
                {
                    return Err("TFTP 数据长度与协商大小不一致".into());
                }
                writer
                    .write_all(payload)
                    .map_err(|e| io_err("写上传文件", e))?;
                written = total;
                if payload.len() < blk {
                    // Delay the final ACK until the file is safely installed.
                    return Ok(());
                }
                last_ack.clear();
                last_ack.extend_from_slice(&TFTP_ACK.to_be_bytes());
                last_ack.extend_from_slice(&b.to_be_bytes());
                sock.send_to(&last_ack, peer)
                    .map_err(|e| format!("发 ACK 失败: {e}"))?;
                expect = expect.wrapping_add(1);
            }
            Ok(_) => {}
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                tries += 1;
                if tries > 5 {
                    return Err("接收数据超时，已放弃未完整的文件".into());
                }
                let _ = sock.send_to(&last_ack, from);
            }
            Err(e) => return Err(format!("收数据失败: {e}")),
        }
    })();
    let result = recv_res.and_then(|_| writer.flush().map_err(|e| io_err("刷新上传文件", e)));
    drop(writer);
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    if let Err(e) = result.and_then(|_| commit_file(tmp, &path)) {
        let _ = send_err(&sock, from, 3, &e);
        return Err(e);
    }
    send_ack(&sock, from, expect)?;
    log(&format!(
        "{remote} 已收到（{written} B）→ {}",
        path.display()
    ));
    Ok(())
}

fn build_oack(blk: Option<usize>, tsize: Option<u64>) -> Option<Vec<u8>> {
    if blk.is_none() && tsize.is_none() {
        return None;
    }
    let mut o = Vec::new();
    o.extend_from_slice(&TFTP_OACK.to_be_bytes());
    if let Some(b) = blk {
        o.extend_from_slice(b"blksize\0");
        o.extend_from_slice(b.to_string().as_bytes());
        o.push(0);
    }
    if let Some(t) = tsize {
        o.extend_from_slice(b"tsize\0");
        o.extend_from_slice(t.to_string().as_bytes());
        o.push(0);
    }
    Some(o)
}

fn send_err(sock: &UdpSocket, to: SocketAddr, code: u16, msg: &str) -> Result<(), String> {
    let mut p = Vec::new();
    p.extend_from_slice(&TFTP_ERROR.to_be_bytes());
    p.extend_from_slice(&code.to_be_bytes());
    p.extend_from_slice(msg.as_bytes());
    p.push(0);
    sock.send_to(&p, to).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn tftp_server_stop() {
    let old = TFTP_SRV.lock().expect("tftp mutex").take();
    if let Some(mut s) = old {
        s.stop.store(true, Ordering::Relaxed);
        if let Some(h) = s.handle.take() {
            let _ = h.join();
        }
    }
}

#[tauri::command]
pub fn tftp_server_state() -> Value {
    let g = TFTP_SRV.lock().expect("tftp mutex");
    match g.as_ref() {
        Some(s) => json!({ "running": true, "port": s.port, "root": s.root, "allowWrite": s.allow_write }),
        None => json!({ "running": false }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead;

    #[test]
    fn ftp_paths_reject_line_breaks_before_touching_a_session() {
        for path in ["bad\r", "bad\nname", "abc\r\n"] {
            for result in [
                netfs_mkdir(0, path.into()),
                netfs_delete(0, path.into(), false),
                netfs_delete(0, path.into(), true),
                netfs_rename(0, "source".into(), path.into()),
                netfs_rename(0, path.into(), "target".into()),
            ] {
                assert_eq!(result.unwrap_err(), "FTP 命令不能包含换行或空字节");
            }
        }
        check_ftp_line("/文件夹/name with spaces").unwrap();
    }

    #[test]
    fn streamed_crc_counts_only_bytes_accepted_by_the_writer() {
        let mut data = [0u8; 5];
        let mut writer = CrcWriter {
            inner: &mut data[..],
            crc: crc32fast::Hasher::new(),
        };
        writer.write_all(b"abc").unwrap();
        assert_eq!(writer.write(b"defghi").unwrap(), 2);
        assert!(writer.write_all(b"z").is_err());
        assert_eq!(writer.crc.finalize(), crc32fast::hash(b"abcde"));
    }

    #[test]
    fn tftp_limits_apply_before_admission_and_on_every_block() {
        let active = AtomicU32::new(0);
        let mut permits: Vec<_> = (0..TFTP_MAX_TRANSFERS)
            .map(|_| TransferPermit::claim(&active).unwrap())
            .collect();
        assert!(TransferPermit::claim(&active).is_none());
        permits.pop();
        assert!(TransferPermit::claim(&active).is_some());
        drop(permits);
        assert_eq!(active.load(Ordering::Acquire), 0);
        assert_eq!(
            upload_size(TFTP_MAX_UPLOAD - 1, 1).unwrap(),
            TFTP_MAX_UPLOAD
        );
        assert!(upload_size(TFTP_MAX_UPLOAD, 1).is_err());
        assert!(upload_size(u64::MAX, 10).is_err());
        assert!(upload_declared_size(b"blksize\x00008\0tsize\x009999999999\0").is_err());
        assert_eq!(upload_declared_size(b"tsize\x0012\0").unwrap(), Some(12));
    }

    #[test]
    fn tftp_streams_exact_multiple_with_a_final_empty_block() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("test.bin");
        std::fs::write(&file, [42u8; 1024]).unwrap();
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let addr = sock.local_addr().unwrap();
        std::thread::scope(|scope| {
            let task = scope.spawn(|| {
                srv_handle(
                    |_| {},
                    b"\x00\x01test.bin\0octet\0",
                    addr,
                    tmp.path().to_str().unwrap(),
                    false,
                    Arc::new(AtomicBool::new(false)),
                )
            });
            let mut buf = [0u8; 1024];
            for (i, n) in [(1, 512), (2, 512), (3, 0)] {
                let (len, peer) = sock.recv_from(&mut buf).unwrap();
                assert_eq!(len, n + 4);
                assert_eq!(&buf[..4], &[0, 3, 0, i]);
                assert!(buf[4..len].iter().all(|b| *b == 42));
                sock.send_to(&[0, 4, 0, i], peer).unwrap();
            }
            task.join().unwrap().unwrap();
        });
    }

    #[test]
    fn tftp_ack_follows_atomic_install_and_errors_preserve_the_original() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("fw.bin");
        std::fs::write(&path, b"old").unwrap();
        let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
        sock.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let addr = sock.local_addr().unwrap();
        for (value, expected) in [
            (b"bad!".as_slice(), TFTP_ERROR),
            (b"new".as_slice(), TFTP_ACK),
        ] {
            std::thread::scope(|scope| {
                let task = scope.spawn(|| {
                    srv_handle(
                        |_| {},
                        b"\x00\x02fw.bin\0octet\0tsize\x003\0",
                        addr,
                        tmp.path().to_str().unwrap(),
                        true,
                        Arc::new(AtomicBool::new(false)),
                    )
                });
                let mut buf = [0u8; 256];
                let (_, peer) = sock.recv_from(&mut buf).unwrap();
                assert_eq!(u16::from_be_bytes([buf[0], buf[1]]), TFTP_OACK);
                let mut data = vec![0, 3, 0, 1];
                data.extend_from_slice(value);
                sock.send_to(&data, peer).unwrap();
                sock.recv_from(&mut buf).unwrap();
                assert_eq!(u16::from_be_bytes([buf[0], buf[1]]), expected);
                assert_eq!(
                    std::fs::read(&path).unwrap(),
                    if expected == TFTP_ACK { b"new" } else { b"old" }
                );
                assert_eq!(task.join().unwrap().is_ok(), expected == TFTP_ACK);
                assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
            });
        }
    }

    #[cfg(windows)]
    #[test]
    fn failed_replace_preserves_locked_destination_and_removes_temporary_file() {
        use std::os::windows::fs::OpenOptionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("fw.bin");
        std::fs::write(&path, b"original").unwrap();
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&path)
            .unwrap();
        let mut pending = temporary_for(&path).unwrap();
        pending.write_all(b"replacement").unwrap();
        assert!(commit_file(pending, &path).is_err());
        drop(held);
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    /// 一个"够用"的 FTP 服务器（只实现测试要用的那几条命令）：
    /// 用来跟我们的客户端对拍 —— 控制连接、EPSV 数据连接、MLSD/RETR/STOR 全走真实 socket。
    struct FakeFtp {
        port: u16,
        files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
    }

    fn fake_ftp() -> FakeFtp {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ftp");
        let port = listener.local_addr().expect("addr").port();
        let files: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        files.lock().unwrap().insert("/fw/app.bin".into(), vec![7u8; 4096]);
        let files2 = files.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(s) = stream else { continue };
                let files3 = files2.clone();
                std::thread::spawn(move || {
                    let _ = fake_ftp_conn(s, files3);
                });
            }
        });
        FakeFtp { port, files }
    }

    fn fake_ftp_conn(mut s: TcpStream, files: Arc<Mutex<HashMap<String, Vec<u8>>>>) -> std::io::Result<()> {
        s.set_read_timeout(Some(Duration::from_secs(5)))?;
        s.write_all(b"220 kdock-test ready\r\n")?;
        let mut r = std::io::BufReader::new(s.try_clone()?);
        let mut data_listener: Option<std::net::TcpListener> = None;
        loop {
            let mut line = String::new();
            if r.read_line(&mut line)? == 0 {
                return Ok(());
            }
            let cmd = line.trim_end().to_string();
            let up = cmd.to_uppercase();
            if up.starts_with("USER") {
                s.write_all(b"331 need password\r\n")?;
            } else if up.starts_with("PASS") {
                s.write_all(b"230 logged in\r\n")?;
            } else if up == "FEAT" {
                s.write_all(b"211-Features:\r\n MLST type*;size*;modify*;\r\n MLSD\r\n211 End\r\n")?;
            } else if up.starts_with("TYPE") {
                s.write_all(b"200 binary\r\n")?;
            } else if up == "EPSV" {
                let l = std::net::TcpListener::bind("127.0.0.1:0")?;
                let p = l.local_addr()?.port();
                data_listener = Some(l);
                s.write_all(format!("229 Entering Extended Passive Mode (|||{p}|)\r\n").as_bytes())?;
            } else if up.starts_with("MLSD") {
                s.write_all(b"150 here comes the listing\r\n")?;
                let l = data_listener.take().expect("要先 EPSV");
                let (mut d, _) = l.accept()?;
                let mut body = String::new();
                for (name, data) in files.lock().unwrap().iter() {
                    body.push_str(&format!("type=file;size={};modify=20240102030405; {}\r\n", data.len(), name.rsplit('/').next().unwrap()));
                }
                body.push_str("type=dir;modify=20240102030405; cfg\r\n");
                d.write_all(body.as_bytes())?;
                drop(d);
                s.write_all(b"226 done\r\n")?;
            } else if up.starts_with("RETR") {
                let want = cmd[5..].trim().to_string();
                let key = if want.starts_with('/') { want.clone() } else { format!("/{want}") };
                let data = files.lock().unwrap().get(&key).cloned();
                match data {
                    Some(d) => {
                        s.write_all(b"150 opening\r\n")?;
                        let l = data_listener.take().expect("要先 EPSV");
                        let (mut dc, _) = l.accept()?;
                        dc.write_all(&d)?;
                        drop(dc);
                        match key.as_str() {
                            "/silent-final" => continue,
                            "/partial-final" => return s.write_all(b"226 truncated"),
                            "/multi-final" => return s.write_all(b"226-start\r\n250 other\r\n"),
                            _ => s.write_all(b"226 done\r\n")?,
                        }
                    }
                    None => s.write_all(b"550 no such file\r\n")?,
                }
            } else if up.starts_with("STOR") {
                let want = cmd[5..].trim().to_string();
                let key = if want.starts_with('/') { want.clone() } else { format!("/{want}") };
                s.write_all(b"150 go ahead\r\n")?;
                let l = data_listener.take().expect("要先 EPSV");
                let (mut dc, _) = l.accept()?;
                let mut buf = Vec::new();
                dc.read_to_end(&mut buf)?;
                drop(dc);
                files.lock().unwrap().insert(key, buf);
                s.write_all(b"226 done\r\n")?;
            } else if up.starts_with("SIZE") {
                let want = cmd[5..].trim().to_string();
                let n = files.lock().unwrap().get(&want).map(|v| v.len()).unwrap_or(0);
                s.write_all(format!("213 {n}\r\n").as_bytes())?;
            } else if up.starts_with("MKD") {
                s.write_all(b"257 \"/x\" created\r\n")?;
            } else if up == "QUIT" {
                s.write_all(b"221 bye\r\n")?;
                return Ok(());
            } else {
                s.write_all(b"502 not implemented\r\n")?;
            }
        }
    }

    fn login(srv: &FakeFtp) -> u32 {
        let session = netfs_open(
            "ftp".into(),
            "127.0.0.1".into(),
            Some(srv.port),
            Some("u".into()),
            Some("p".into()),
            None,
            None,
        )
        .unwrap();
        session["id"].as_u64().unwrap() as u32
    }

    fn assert_retired(faulted: u32, other: u32) {
        assert!(!netfs_sessions().iter().any(|s| s["id"] == faulted));
        assert!(netfs_stat(faulted, "/fw/app.bin".into()).is_err());
        assert_eq!(
            netfs_stat(other, "/fw/app.bin".into()).unwrap()["size"],
            4096
        );
        netfs_close(other);
    }

    #[test]
    fn ftp_upload_source_error_retires_only_its_control_session() {
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("source failed"))
            }
        }
        let srv = fake_ftp();
        let (id, other) = (login(&srv), login(&srv));
        let err = transfer::transfer(id, None, |ftp| {
            ftp.stor(id, "/fw/partial", &mut FailedRead, |_| {})
        })
        .unwrap_err();
        assert!(err.contains("source failed"));
        assert_retired(id, other);
    }

    #[test]
    fn ftp_download_write_error_retires_only_its_control_session() {
        let srv = fake_ftp();
        let (id, other) = (login(&srv), login(&srv));
        let mut full: &mut [u8] = &mut [];
        let err = transfer::transfer(id, None, |ftp| {
            ftp.retr(id, "/fw/app.bin", &mut full, |_| {})
        })
        .unwrap_err();
        assert!(err.contains("写入"));
        assert_retired(id, other);
    }

    fn failed_download(key: &str) {
        let srv = fake_ftp();
        srv.files
            .lock()
            .unwrap()
            .insert(key.to_owned(), vec![1, 2, 3]);
        let (id, other) = (login(&srv), login(&srv));
        if key == "/silent-final" {
            with_idle_ftp(id, |ftp| {
                let Chan::Plain(ctrl) = &ftp.ctrl else {
                    panic!("plain test connection")
                };
                ctrl.set_read_timeout(Some(Duration::from_millis(500)))
                    .unwrap();
                Ok(())
            })
            .unwrap();
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.bin");
        std::fs::write(&path, b"old").unwrap();
        let error = session_get(id, key, path.to_str().unwrap(), true, None, None, |_| {}).unwrap_err();
        assert!(error.contains("应答"), "{error}");
        assert_eq!(std::fs::read(path).unwrap(), b"old");
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
        assert_retired(id, other);
    }

    #[test]
    fn ftp_final_reply_timeout_does_not_publish_download() {
        failed_download("/silent-final");
    }

    #[test]
    fn ftp_partial_226_eof_does_not_publish_download() {
        failed_download("/partial-final");
    }

    #[test]
    fn ftp_unterminated_multiline_226_does_not_publish_download() {
        failed_download("/multi-final");
    }

    #[test]
    fn ftp_reply_requires_bounded_complete_matching_terminator() {
        let mut full = &b"226-start\r\n250 elsewhere\r\n226 ok\r\n"[..];
        assert_eq!(ftp_reply(&mut full).unwrap().0, 226);
        for invalid in [
            "226".to_string(),
            "226 OK\r".to_string(),
            "226-\r\n250 OK\r\n".to_string(),
            format!("226 {}\r\n", "x".repeat(4096)),
            format!("226-start\r\n{}226 OK\r\n", "x\r\n".repeat(6000)),
        ] {
            assert!(ftp_reply(&mut invalid.as_bytes()).is_err());
        }
    }

    #[test]
    fn cancelled_ftp_get_preserves_destination_and_retires_only_its_session() {
        let srv = fake_ftp();
        let session = netfs_open("ftp".into(), "127.0.0.1".into(), Some(srv.port),
            Some("u".into()), Some("p".into()), None, None).unwrap();
        let id = session["id"].as_u64().unwrap() as u32;
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("previous.bin");
        std::fs::write(&path, b"previous").unwrap();
        let mut cancelled = false;
        let result = session_get(id, "/fw/app.bin", path.to_str().unwrap(), true, None, Some("get-2"), |done| {
            if done > 0 {
                assert!(!transfer::netfs_cancel(id, Some("get-1".into())));
                assert!(!transfer::netfs_cancel(id, None));
                cancelled = transfer::netfs_cancel(id, Some("get-2".into()));
                assert!(!transfer::netfs_cancel(id, Some("get-2".into())));
            }
        });
        assert!(cancelled);
        assert!(result.unwrap_err().contains("取消"));
        assert_eq!(std::fs::read(&path).unwrap(), b"previous");
        assert_eq!(tmp.path().read_dir().unwrap().count(), 1);
        assert!(!netfs_sessions().iter().any(|item|item["id"] == id));
    }

    #[test]
    fn ftp_upload_cancel_at_first_chunk_is_scoped_and_releases_sockets() {
        let srv = fake_ftp();
        let session = netfs_open("ftp".into(), "127.0.0.1".into(), Some(srv.port),
            Some("u".into()), Some("p".into()), None, None).unwrap();
        let id = session["id"].as_u64().unwrap() as u32;
        let mut chunks = Vec::new();
        let result = session_put(id, "/fw/cancel.bin", &vec![7; 1024 * 1024], None,
            Some("up"), |done| {
                chunks.push(done);
                if done == 512 * 1024 {
                    assert!(!transfer::netfs_cancel(id, Some("other".into())));
                    assert!(transfer::netfs_cancel(id, Some("up".into())));
                }
            });
        assert!(result.unwrap_err().contains("取消"));
        assert_eq!(chunks, [0, 512 * 1024]);
        assert!(!transfer::netfs_cancel(id, Some("up".into())));
    }

    /// 真的跟一个"服务器"跑一遍：登录 → 列目录 → 取文件 → 发文件
    #[test]
    fn ftp_client_round_trips_against_a_real_socket() {
        let srv = fake_ftp();
        let v = netfs_open("ftp".into(), "127.0.0.1".into(), Some(srv.port), Some("u".into()), Some("p".into()), None, None)
            .expect("登录");
        let id = v["id"].as_u64().expect("id") as u32;
        assert!(v["note"].as_str().unwrap().contains("MLSD"), "服务器说支持 MLSD，客户端就该用 MLSD");

        // 列目录
        let list = ftp_list_blocking(id, "/");
        let names: Vec<String> = list.iter().map(|x| x["name"].as_str().unwrap().to_string()).collect();
        assert!(names.contains(&"app.bin".to_string()), "列出来的：{names:?}");
        let app = list.iter().find(|x| x["name"] == "app.bin").unwrap();
        assert_eq!(app["size"].as_u64().unwrap(), 4096);
        assert_eq!(app["mtime"].as_str().unwrap(), "2024-01-02 03:04:05");
        assert!(list.iter().any(|x| x["name"] == "cfg" && x["is_dir"] == json!(true)));

        // 取文件（走 RETR + 临时文件改名）
        let tmp = std::env::temp_dir().join(format!("kdock_ftp_get_{}.bin", std::process::id()));
        let tmp_s = tmp.to_string_lossy().to_string();
        let (n, crc) = session_get(id, "/fw/app.bin", &tmp_s, false, None, None, |_| {}).expect("取文件");
        assert_eq!(crc, crc32fast::hash(&[7u8; 4096]));
        assert_eq!(n, 4096);
        assert_eq!(std::fs::read(&tmp).unwrap(), vec![7u8; 4096]);
        assert!(!std::path::Path::new(&format!("{tmp_s}.part")).exists(), "临时文件要改名掉");

        // 发文件（走 STOR）
        let payload = b"hello ftp".to_vec();
        let sent = session_put(id, "/fw/new.txt", &payload, None, None, |_| {}).expect("发文件");
        assert_eq!(sent, payload.len() as u64);
        assert_eq!(srv.files.lock().unwrap().get("/fw/new.txt").cloned().unwrap(), payload);

        // SIZE（很多嵌入式设备也提供）
        let st = netfs_stat(id, "/fw/app.bin".into()).expect("SIZE");
        assert_eq!(st["size"].as_u64().unwrap(), 4096);

        netfs_close(id);
        std::fs::remove_file(&tmp).ok();
    }

    /// netfs_list 是 async 命令（给 Tauri 用的），测试里用一个小 futures-free 的桥接
    fn ftp_list_blocking(id: u32, path: &str) -> Vec<Value> {
        let mut g = NETFS.lock().expect("netfs mutex");
        let s = g.get_mut(&id).expect("会话在");
        s.list(path).expect("列目录").iter().map(|e| e.json()).collect()
    }

    /// 一个最小的 TFTP 服务器（RRQ 发数据 / WRQ 收数据），用来对拍客户端
    fn fake_tftp(serve: Vec<u8>) -> (u16, Arc<Mutex<Vec<u8>>>) {
        let sock = UdpSocket::bind("127.0.0.1:0").expect("bind tftp");
        let port = sock.local_addr().unwrap().port();
        let got: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let got2 = got.clone();
        std::thread::spawn(move || {
            sock.set_read_timeout(Some(Duration::from_secs(5))).ok();
            let mut buf = vec![0u8; 2048];
            let (n, from) = sock.recv_from(&mut buf).expect("收到请求");
            let op = u16::from_be_bytes([buf[0], buf[1]]);
            // 每个传输用自己的 TID（标准做法）
            let s = UdpSocket::bind("127.0.0.1:0").unwrap();
            s.set_read_timeout(Some(Duration::from_secs(3))).ok();
            if op == TFTP_RRQ {
                // 先 OACK（blksize），再一块块发
                let blk = parse_bs(&buf[2..n]).unwrap_or(512);
                let o = build_oack(Some(blk), None).unwrap();
                s.send_to(&o, from).unwrap();
                let mut ack = [0u8; 4];
                let _ = s.recv_from(&mut ack);
                let chunks: Vec<&[u8]> = if serve.is_empty() { vec![&serve[..0]] } else { serve.chunks(blk).collect() };
                for (i, c) in chunks.iter().enumerate() {
                    let block = (i as u16) + 1;
                    let mut p = Vec::new();
                    p.extend_from_slice(&TFTP_DATA.to_be_bytes());
                    p.extend_from_slice(&block.to_be_bytes());
                    p.extend_from_slice(c);
                    s.send_to(&p, from).unwrap();
                    let _ = s.recv_from(&mut ack);
                }
            } else {
                let blk = parse_bs(&buf[2..n]).unwrap_or(512);
                s.send_to(&build_oack(Some(blk), None).unwrap(), from).unwrap();
                let mut expect = 1u16;
                let mut out: Vec<u8> = Vec::new();
                loop {
                    let (n2, _) = match s.recv_from(&mut buf) {
                        Ok(v) => v,
                        Err(_) => break,
                    };
                    if u16::from_be_bytes([buf[0], buf[1]]) != TFTP_DATA {
                        continue;
                    }
                    let b = u16::from_be_bytes([buf[2], buf[3]]);
                    if b == 0 {
                        continue; // 客户端对我们 OACK 的确认
                    }
                    if b != expect {
                        continue;
                    }
                    let payload = &buf[4..n2];
                    out.extend_from_slice(payload);
                    send_ack(&s, from, b).unwrap();
                    if payload.len() < blk {
                        break;
                    }
                    expect = expect.wrapping_add(1);
                }
                *got2.lock().unwrap() = out;
            }
        });
        (port, got)
    }

    #[test]
    fn tftp_client_receives_and_sends_full_blocks() {
        // 大文件（跨好几块）走 RRQ
        let mut data = Vec::new();
        for i in 0..9000u32 {
            data.push((i % 251) as u8);
        }
        let (port, _) = fake_tftp(data.clone());
        let mut out: Vec<u8> = Vec::new();
        let n = tftp_recv("127.0.0.1", port, "firmware.bin", &mut out).expect("RRQ");
        assert_eq!(n as usize, data.len());
        assert_eq!(out, data, "收到的字节要和服务器发的一模一样");

        // WRQ：送出去的数据服务器要一字不差地收到
        let (port2, got) = fake_tftp(Vec::new());
        let payload = vec![0xA5u8; 5000];
        let sent = tftp_send("127.0.0.1", port2, "up.bin", &payload).expect("WRQ");
        assert_eq!(sent as usize, payload.len());
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(*got.lock().unwrap(), payload);
    }

    #[test]
    fn mlsd_parses_files_and_dirs() {
        let t = "type=file;size=1234;modify=20240102030405; firmware.bin\r\ntype=dir;modify=20240102030405; logs\r\ntype=cdir; /";
        let v = parse_mlsd(t);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].name, "logs");
        assert!(v[0].is_dir);
        assert_eq!(v[1].name, "firmware.bin");
        assert_eq!(v[1].size, 1234);
        assert_eq!(v[1].mtime, "2024-01-02 03:04:05");
    }

    #[test]
    fn list_parses_unix_and_dos() {
        let unix = "-rw-r--r--   1 root  root      2048 Jan 02 03:04 boot.bin\ndrwxr-xr-x   2 root  root         0 Jan 02 03:04 cfg";
        let v = parse_list(unix);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].name, "cfg");
        assert!(v[0].is_dir);
        assert_eq!(v[1].name, "boot.bin");
        assert_eq!(v[1].size, 2048);
        let dos = "01-02-24  03:04PM       <DIR>          cfg\n01-02-24  03:05PM                 2048 boot.bin";
        let v2 = parse_list(dos);
        assert_eq!(v2.len(), 2);
        assert!(v2[0].is_dir);
        assert_eq!(v2[1].size, 2048);
    }

    #[test]
    fn tftp_path_escape_is_refused() {
        assert!(safe_join("C:\\tftp", "fw/app.bin").is_ok());
        assert!(safe_join("C:\\tftp", "/fw/app.bin").is_ok());
        assert!(safe_join("C:\\tftp", "../windows/system32/x.dll").is_err());
        assert!(safe_join("C:\\tftp", "a/../../x").is_err());
        assert!(safe_join("C:\\tftp", "C:/Windows/win.ini").is_err());
        assert!(safe_join("C:\\tftp", "D:evil.bin").is_err());
    }

    #[test]
    fn tftp_send_retransmits_despite_duplicate_old_acks() {
        let sock = UdpSocket::bind("127.0.0.1:0").expect("bind");
        let port = sock.local_addr().unwrap().port();
        let got: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        let got2 = got.clone();
        let srv = std::thread::spawn(move || {
            sock.set_read_timeout(Some(Duration::from_secs(8))).ok();
            let mut buf = vec![0u8; 2048];
            let (n, from) = sock.recv_from(&mut buf).expect("WRQ");
            let blk = parse_bs(&buf[2..n]).unwrap_or(512);
            let tid = UdpSocket::bind("127.0.0.1:0").unwrap();
            tid.set_read_timeout(Some(Duration::from_millis(400))).ok();
            tid.send_to(&build_oack(Some(blk), None).unwrap(), from).unwrap();
            // 故意丢掉首次 DATA 1，并在等待期间每隔 400ms 不断发重复 ACK 0；
            // 若发送端被重复 ACK 重置了 SO_RCVTIMEO，则永远不会重传 DATA 1。
            let mut dropped_first = false;
            for _ in 0..20 {
                match tid.recv_from(&mut buf) {
                    Ok((n2, _)) if n2 >= 4 && u16::from_be_bytes([buf[0], buf[1]]) == TFTP_DATA => {
                        let b = u16::from_be_bytes([buf[2], buf[3]]);
                        if b == 1 && !dropped_first {
                            dropped_first = true;
                            let _ = send_ack(&tid, from, 0);
                            continue;
                        }
                        if b == 1 {
                            *got2.lock().unwrap() = buf[4..n2].to_vec();
                            let _ = send_ack(&tid, from, 1);
                            break;
                        }
                    }
                    _ => {
                        let _ = send_ack(&tid, from, 0);
                    }
                }
            }
        });
        let payload = b"retransmit-ok".to_vec();
        let sent = tftp_send("127.0.0.1", port, "retry.bin", &payload).expect("retransmit succeeds");
        assert_eq!(sent as usize, payload.len());
        srv.join().unwrap();
        assert_eq!(*got.lock().unwrap(), payload);
    }

    #[test]
    fn tftp_oack_roundtrip_blksize() {
        let o = build_oack(Some(1468), Some(4096)).unwrap();
        assert_eq!(u16::from_be_bytes([o[0], o[1]]), TFTP_OACK);
        assert_eq!(parse_bs(&o[2..]), Some(1468));
        assert!(build_oack(None, None).is_none());
    }
}
