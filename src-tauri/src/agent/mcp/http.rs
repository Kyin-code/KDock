//! Streamable HTTP, with legacy HTTP+SSE fallback only during initialization.
//! Never replay a tools/call after losing an acknowledgement.
use super::{matches_reply, McpServer, MAX_MESSAGE};
use serde_json::Value;
use std::io::{BufRead, BufReader, Read};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};
use url::Url;

type Result<T> = std::result::Result<T, String>;

fn remaining(deadline: Instant) -> Result<Duration> {
    if crate::agent::stop_requested() {
        return Err("用户停止了这次 MCP 调用".into());
    }
    deadline
        .checked_duration_since(Instant::now())
        .filter(|t| !t.is_zero())
        .ok_or_else(|| "MCP HTTP 请求超时".into())
}

fn event(input: &mut impl BufRead, active: impl Fn() -> bool) -> Result<(String, String)> {
    let mut kind = String::new();
    let mut data = String::new();
    let mut line = Vec::new();
    loop {
        if !active() {
            return Err("MCP 流超时或已停止".into());
        }
        line.clear();
        let n = Read::by_ref(input)
            .take(MAX_MESSAGE + 1)
            .read_until(b'\n', &mut line)
            .map_err(|e| format!("MCP 事件流读取失败: {e}"))?;
        if n as u64 > MAX_MESSAGE || (data.len() + n) as u64 > MAX_MESSAGE {
            return Err("MCP 事件过大".into());
        }
        let line = std::str::from_utf8(&line)
            .map_err(|_| "MCP 事件不是 UTF-8")?
            .trim_end_matches(['\n', '\r'])
            .trim_start_matches('\u{feff}');
        if line.is_empty() {
            if !data.is_empty() {
                data.pop();
                return Ok((kind, data));
            }
            if n == 0 {
                return Err("MCP 事件流已关闭".into());
            }
            kind.clear();
            continue;
        }
        if let Some(value) = line.strip_prefix("event:") {
            kind = value.trim().to_owned();
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push_str(value.strip_prefix(' ').unwrap_or(value));
            data.push('\n');
        }
    }
}

fn parse_reply(data: &str, id: u64) -> Result<Option<Value>> {
    if data.trim().is_empty() {
        return Ok(None);
    }
    let v = serde_json::from_str(data).map_err(|_| "MCP 响应不是有效 JSON")?;
    Ok(matches_reply(&v, id).then_some(v))
}

pub(super) fn stream_reply(mut reader: impl BufRead, id: u64, until: Instant) -> Result<Value> {
    loop {
        let (kind, data) = event(&mut reader, || remaining(until).is_ok())?;
        if kind.is_empty() || kind == "message" {
            if let Some(v) = parse_reply(&data, id)? {
                return Ok(v);
            }
        }
    }
}

fn body_reply(response: ureq::Response, id: u64, until: Instant) -> Result<Value> {
    if response
        .content_type()
        .eq_ignore_ascii_case("text/event-stream")
    {
        return stream_reply(BufReader::new(response.into_reader()), id, until);
    }
    let mut body = String::new();
    response
        .into_reader()
        .take(MAX_MESSAGE + 1)
        .read_to_string(&mut body)
        .map_err(|e| format!("读 MCP 响应失败: {e}"))?;
    if body.len() as u64 > MAX_MESSAGE {
        return Err("MCP 响应过大".into());
    }
    parse_reply(&body, id)?.ok_or_else(|| "MCP 响应 ID 不匹配".into())
}

struct Legacy {
    post: Url,
    replies: Receiver<Result<String>>,
    _live: std::sync::Arc<()>,
}

fn recv<T>(rx: &Receiver<Result<T>>, until: Instant) -> Result<T> {
    loop {
        match rx.recv_timeout(remaining(until)?.min(Duration::from_millis(100))) {
            Ok(item) => return item,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Err("MCP SSE 会话已关闭".into()),
        }
    }
}

fn http_error(error: ureq::Error) -> String {
    match error {
        ureq::Error::Status(status, _) => format!("MCP HTTP {status}"),
        ureq::Error::Transport(e) => format!("MCP HTTP 传输失败（{:?}）", e.kind()),
    }
}

fn endpoint(base: &Url, raw: &str) -> Result<Url> {
    let url = base.join(raw.trim()).map_err(|_| "MCP SSE endpoint 无效")?;
    if url.origin() != base.origin() || !url.username().is_empty() || url.password().is_some() {
        return Err("拒绝向其他来源转发 MCP 请求".into());
    }
    Ok(url)
}

fn loopback(base: &Url) -> bool {
    match base.host() {
        Some(url::Host::Domain(name)) => {
            name.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        }
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v| v.is_loopback())
        }
        None => false,
    }
}

#[test]
fn only_loopback_bypasses_proxy() {
    let local = |host| loopback(&Url::parse(&format!("http://{host}/mcp")).unwrap());
    for host in [
        "localhost",
        "LOCALHOST.",
        "127.0.0.1:1122",
        "127.0.0.2",
        "[::1]",
        "[::ffff:127.0.0.1]",
    ] {
        assert!(local(host));
    }
    for host in ["localhost.example", "10.0.0.1", "[::2]", "example.com"] {
        assert!(!local(host));
    }
}

pub(super) struct HttpTransport {
    agent: ureq::Agent,
    base: Url,
    headers: std::collections::BTreeMap<String, String>,
    session: Option<String>,
    version: Option<String>,
    legacy: Option<Legacy>,
}

impl HttpTransport {
    pub(super) fn new(server: &McpServer) -> Result<Self> {
        let base = Url::parse(server.url.as_deref().unwrap_or("").trim())
            .map_err(|_| "MCP HTTP 地址无效")?;
        if !matches!(base.scheme(), "http" | "https")
            || !base.username().is_empty()
            || base.password().is_some()
        {
            return Err("MCP 需要有效 HTTP(S) 地址".into());
        }
        let mut builder = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(120));
        if loopback(&base) {
            builder = builder.try_proxy_from_env(false);
        }
        Ok(Self {
            agent: builder.build(),
            base,
            headers: server.headers.clone(),
            session: None,
            version: None,
            legacy: None,
        })
    }

    fn request(&self, method: &str, url: &Url) -> ureq::Request {
        let mut req = self.agent.request(method, url.as_str());
        for (name, value) in &self.headers {
            req = req.set(name, value);
        }
        if let Some(session) = &self.session {
            req = req.set("Mcp-Session-Id", session);
        }
        if let Some(version) = &self.version {
            req = req.set("MCP-Protocol-Version", version);
        }
        if method == "POST" {
            req.set("Content-Type", "application/json")
                .set("Accept", "application/json, text/event-stream")
        } else {
            req.set("Accept", "text/event-stream")
        }
    }

    // V1 keeps the GET open across POSTs. A timeout on the GET itself would
    // expire the whole session. Bound each exchange separately, including setup.
    fn open_legacy(&mut self, until: Instant) -> Result<()> {
        let req = self.request("GET", &self.base);
        let (tx, rx) = sync_channel(8);
        let live = std::sync::Arc::new(());
        let weak = std::sync::Arc::downgrade(&live);
        std::thread::Builder::new()
            .name("mcp-sse".into())
            .spawn(move || {
                let listen = || -> Result<()> {
                    let response = req.call().map_err(http_error)?;
                    if response.status() != 200
                        || !response
                            .content_type()
                            .eq_ignore_ascii_case("text/event-stream")
                    {
                        return Err("MCP SSE 服务未返回事件流".into());
                    }
                    let mut reader = BufReader::new(response.into_reader());
                    let alive = || weak.strong_count() > 0;
                    let (kind, data) = event(&mut reader, alive)?;
                    if kind != "endpoint" || data.trim().is_empty() {
                        return Err("MCP SSE 服务未返回 endpoint".into());
                    }
                    if tx.send(Ok(data)).is_err() {
                        return Ok(());
                    }
                    loop {
                        let (kind, data) = event(&mut reader, alive)?;
                        if (kind.is_empty() || kind == "message") && tx.send(Ok(data)).is_err() {
                            return Ok(());
                        }
                    }
                };
                if let Err(e) = listen() {
                    let _ = tx.send(Err(e));
                }
            })
            .map_err(|e| e.to_string())?;
        let post = endpoint(&self.base, &recv(&rx, until)?)?;
        self.legacy = Some(Legacy {
            post,
            replies: rx,
            _live: live,
        });
        Ok(())
    }

    fn post(&self, msg: &Value, until: Instant) -> Result<ureq::Response> {
        let url = self.legacy.as_ref().map_or(&self.base, |s| &s.post);
        let response = self
            .request("POST", url)
            .timeout(remaining(until)?)
            .send_json(msg)
            .map_err(http_error)?;
        if !(200..300).contains(&response.status()) {
            return Err(format!("MCP HTTP {}", response.status()));
        }
        Ok(response)
    }

    pub(super) fn exchange(
        &mut self,
        mut msg: Value,
        id: Option<u64>,
        until: Instant,
    ) -> Result<Value> {
        let initializing = msg["method"] == "initialize";
        let response = if initializing && self.legacy.is_none() {
            match self
                .request("POST", &self.base)
                .timeout(remaining(until)?)
                .send_json(&msg)
            {
                Err(ureq::Error::Status(400 | 404 | 405, _)) => {
                    self.open_legacy(until)?;
                    msg["params"]["protocolVersion"] = Value::from(super::PROTOCOL_VERSION);
                    self.post(&msg, until)?
                }
                Err(e) => return Err(http_error(e)),
                Ok(r) if (200..300).contains(&r.status()) => r,
                Ok(r) => return Err(format!("MCP HTTP {}", r.status())),
            }
        } else {
            self.post(&msg, until)?
        };
        let Some(id) = id else { return Ok(Value::Null) };
        if let Some(stream) = self.legacy.as_ref() {
            drop(response);
            loop {
                let data = recv(&stream.replies, until)?;
                if let Some(v) = parse_reply(&data, id)? {
                    return Ok(v);
                }
            }
        }
        if initializing {
            self.session = response.header("Mcp-Session-Id").map(String::from);
            if self
                .session
                .as_ref()
                .is_some_and(|s| s.is_empty() || !s.bytes().all(|b| b.is_ascii_graphic()))
            {
                return Err("MCP 会话 ID 无效".into());
            }
        }
        body_reply(response, id, until)
    }

    pub(super) fn negotiated(&mut self, info: &Value) -> Result<()> {
        if self.legacy.is_none() {
            let version = info["protocolVersion"].as_str().unwrap_or("2025-03-26");
            if !matches!(
                version,
                "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
            ) {
                return Err("MCP 未协商到兼容的协议版本".into());
            }
            self.version = Some(version.to_owned());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoints_must_stay_on_the_original_origin() {
        let base = Url::parse("https://example.invalid/mcp").unwrap();
        for bad in [
            "https://other.invalid/",
            "//other.invalid",
            "http://example.invalid/",
            "https://example.invalid:9000/",
            "https://x@example.invalid/",
        ] {
            assert!(endpoint(&base, bad).is_err());
        }
        assert_eq!(
            endpoint(&base, "/messages?id=1").unwrap().path(),
            "/messages"
        );
    }
}
