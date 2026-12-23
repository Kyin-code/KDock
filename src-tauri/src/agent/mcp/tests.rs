//! Offline fixtures. No configured servers or user credentials.
use super::*;
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{sync_channel, SyncSender};
use std::thread;
const SECOND: Duration = Duration::from_secs(1);

fn fake_server(url: &str) -> McpServer {
    serde_json::from_value(json!({"id":"fixture","url":url})).unwrap()
}

fn loopback() -> (McpServer, TcpListener) {
    let socket = TcpListener::bind("127.0.0.1:0").unwrap();
    let srv = fake_server(&format!("http://{}/mcp", socket.local_addr().unwrap()));
    (srv, socket)
}

fn accept(listener: &TcpListener) -> (TcpStream, String, Value) {
    // A denied loopback connection must fail the fixture, not hang join().
    listener.set_nonblocking(true).unwrap();
    let until = Instant::now() + SECOND * 3;
    let socket = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < until => {
                thread::sleep(Duration::from_millis(2));
            }
            Err(e) => panic!("MCP loopback accept failed or timed out: {e}"),
        }
    };
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(SECOND * 3)).unwrap();
    let mut reader = BufReader::new(&socket);
    let mut headers = String::new();
    let mut len = 0;
    loop {
        let mut line = String::new();
        assert!(reader.read_line(&mut line).unwrap() > 0);
        if line.trim().is_empty() {
            break;
        }
        let line = line.to_ascii_lowercase();
        if let Some(n) = line.strip_prefix("content-length:") {
            len = n.trim().parse::<usize>().unwrap();
        }
        headers.push_str(&line);
    }
    let mut bytes = vec![0; len];
    reader.read_exact(&mut bytes).unwrap();
    let data = if len == 0 {
        Value::Null
    } else {
        serde_json::from_slice(&bytes).unwrap()
    };
    (socket, headers, data)
}

fn reply(mut socket: TcpStream, status: u16, headers: &str, body: &str) {
    write!(
        socket,
        "HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
        body.len()
    )
    .unwrap();
}

#[test]
fn http_wrong_id_or_failed_notification_aborts_handshake() {
    for wrong_id in [true, false] {
        let (srv, listener) = loopback();
        let server = thread::spawn(move || {
            let (socket, _, _) = accept(&listener);
            if wrong_id {
                reply(socket, 200, "", r#"{"id":"91","result":{}}"#);
            } else {
                reply(socket, 200, "", r#"{"id":1,"result":{}}"#);
                let (socket, _, body) = accept(&listener);
                assert_eq!(body["method"], "notifications/initialized");
                reply(socket, 503, "", "");
            }
        });
        let error = Client::spawn_http(&srv).unwrap().handshake().unwrap_err();
        assert!(error.contains(if wrong_id { "ID" } else { "503" }));
        server.join().unwrap();
    }
}

#[test]
fn http_lists_all_pages_and_rejects_repeated_cursors() {
    for repeated in [true, false] {
        let (srv, listener) = loopback();
        let server = thread::spawn(move || {
            let (socket, _, body) = accept(&listener);
            assert_eq!(body["method"], "tools/list");
            reply(
                socket,
                200,
                "",
                r#"{"id":1,"result":{"tools":[{"name":"a","inputSchema":{"type":"object"}}],"nextCursor":"next"}}"#,
            );
            let (socket, _, body) = accept(&listener);
            assert_eq!(body["params"]["cursor"], "next");
            let cursor = if repeated { Some("next") } else { None };
            let page = json!({"id":2,"result":{"tools":[{"name":"b","inputSchema":{"type":"object"}}],"nextCursor":cursor}});
            reply(socket, 200, "", &page.to_string());
        });
        let result = Client::spawn_http(&srv).unwrap().tools();
        if repeated {
            assert!(result.is_err());
        } else {
            assert_eq!(result.unwrap().len(), 2);
        }
        server.join().unwrap();
    }
}

#[test]
fn http_session_and_sse_string_ids_do_not_need_eof() {
    let (srv, listener) = loopback();
    let (tx, rx) = sync_channel(1);
    let server = thread::spawn(move || {
        let (socket, headers, body) = accept(&listener);
        assert!(headers.contains("accept: application/json, text/event-stream"));
        assert_eq!(body["method"], "initialize");
        reply(
            socket,
            200,
            "Content-Type: application/json\r\nMcp-Session-Id: fixture\r\n",
            r#"{"id":"1","result":{"protocolVersion":"2025-06-18"}}"#,
        );
        let (socket, headers, body) = accept(&listener);
        assert!(headers.contains("mcp-session-id: fixture"));
        assert!(headers.contains("mcp-protocol-version: 2025-06-18"));
        assert_eq!(body["method"], "notifications/initialized");
        reply(socket, 202, "", "");
        let (mut socket, _, body) = accept(&listener);
        assert_eq!(body["method"], "tools/list");
        write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nConnection: close\r\n\r\n:ping\r\n\r\ndata: {{\"id\":2,\"method\":\"ping\"}}\n\ndata: {{\"id\":42,\"result\":false}}\n\nevent: message\r\ndata: {{\"id\":\"2\",\r\ndata: \"result\":{{\"tools\":[{{\"name\":\"ok\",\"inputSchema\":{{\"type\":\"object\"}}}}]}}}}\r\n\r\n").unwrap();
        rx.recv_timeout(SECOND * 3).unwrap();
    });
    let mut client = Client::spawn_http(&srv).unwrap();
    client.handshake().unwrap();
    assert_eq!(client.tools().unwrap()[0]["name"], "ok");
    tx.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn legacy_sse_get_receives_replies_for_posted_calls() {
    let (srv, listener) = loopback();
    let server = thread::spawn(move || {
        let (socket, _, _) = accept(&listener);
        reply(socket, 405, "", "");
        let (mut events, headers, _) = accept(&listener);
        assert!(headers.starts_with("get /mcp "));
        write!(events,"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: endpoint\ndata: /messages?sid=fixture\n\n").unwrap();
        for method in ["initialize", "notifications/initialized", "tools/list"] {
            let (socket, headers, body) = accept(&listener);
            assert!(headers.starts_with("post /messages?sid=fixture "));
            assert_eq!(body["method"], method);
            reply(socket, 202, "", "");
            if method == "initialize" {
                assert_eq!(body["params"]["protocolVersion"], PROTOCOL_VERSION);
                write!(
                    events,
                    "event: message\ndata: {{\"id\":1,\"result\":{{}}}}\n\n"
                )
                .unwrap();
            } else if method == "tools/list" {
                write!(
                    events,
                    "data: {{\"id\":\"2\",\"result\":{{\"tools\":[]}}}}\n\n"
                )
                .unwrap();
            }
        }
    });
    let mut client = Client::spawn_http(&srv).unwrap();
    client.handshake().unwrap();
    assert!(client.tools().unwrap().is_empty());
    server.join().unwrap();
}

#[test]
fn http_request_uses_caller_deadline() {
    let (srv, listener) = loopback();
    let server = thread::spawn(move || {
        let (socket, _, _) = accept(&listener);
        thread::sleep(Duration::from_millis(600));
        drop(socket);
    });
    let mut client = Client::spawn_http(&srv).unwrap();
    let start = Instant::now();
    let res = client.request("tools/list", json!({}), start + Duration::from_millis(100));
    assert!(res.is_err());
    assert!(start.elapsed() < Duration::from_millis(500));
    server.join().unwrap();
}

#[test]
fn rpc_errors_and_dropped_replies_never_repeat_call() {
    for business_error in [true, false] {
        let (srv, listener) = loopback();
        let server = thread::spawn(move || {
            let (socket, _, _) = accept(&listener);
            reply(socket, 200, "", r#"{"id":1,"result":{}}"#);
            let (socket, _, _) = accept(&listener);
            reply(socket, 202, "", "");
            let (socket, _, body) = accept(&listener);
            assert_eq!(body["method"], "tools/call");
            if business_error {
                reply(
                    socket,
                    200,
                    "",
                    r#"{"id":2,"error":{"code":-1,"message":"failed once"}}"#,
                );
            } else {
                drop(socket);
            }
            listener.set_nonblocking(true).unwrap();
            thread::sleep(Duration::from_millis(100));
            assert!(
                listener.accept().is_err(),
                "unexpected reconnect after tools/call"
            );
        });
        let err = call_tool(&srv, "fixture", &json!({})).unwrap_err();
        assert!(
            err.contains(if business_error {
                "failed once"
            } else {
                "未自动重发"
            }),
            "{err}"
        );
        if business_error {
            let c = client_for(&srv, None, Instant::now() + SECOND).unwrap();
            drop_client(&srv, &c);
        }
        server.join().unwrap();
    }
}

fn valid_list(name: &str) -> ToolList {
    let mut list = ToolList::default();
    list.extend(&[json!({"name":name,"inputSchema":{"type":"object"}})]);
    list
}

#[test]
fn input_schema_validation_preserves_valid_peers_and_retries_next_round() {
    let (mixed, listener) = loopback();
    let mut good = fake_server("unrelated");
    good.id = "other".into();
    let servers = [mixed, good];
    let server = thread::spawn(move || {
        let (socket, _, _) = accept(&listener);
        reply(socket, 200, "", r#"{"id":1,"result":{}}"#);
        let (socket, _, _) = accept(&listener);
        reply(socket, 202, "", "");
        for id in [2, 3] {
            let (socket, _, request) = accept(&listener);
            assert_eq!(request["method"], "tools/list");
            let mut tools = vec![json!({"name":"valid","inputSchema":{"type":"object"}})];
            if id == 2 {
                for schema in [
                    Value::Null,
                    json!(false),
                    json!("object"),
                    json!([]),
                    json!({}),
                    json!({"type":"array"}),
                    json!({"type":"object","properties":null}),
                    json!({"type":"object","required":[5]}),
                ] {
                    tools.push(json!({"name":"bad","inputSchema":schema}));
                }
                tools.push(json!({"name":"missing"}));
            } else {
                tools.push(json!({"name":"fixed","inputSchema":{"type":"object","properties":{},"required":[]}}));
            }
            reply(
                socket,
                200,
                "",
                &json!({"id":id,"result":{"tools":tools}}).to_string(),
            );
        }
    });
    let round = || {
        collect_schemas(&servers, |srv| {
            if srv.id == "other" {
                Ok(valid_list("unrelated"))
            } else {
                list_tools(srv)
            }
        })
    };
    let (first, cacheable) = round();
    assert!(!cacheable);
    assert_eq!(first.len(), 2);
    assert_eq!(first[0]["function"]["name"], "mcp__fixture__valid");
    assert_eq!(first[1]["function"]["name"], "mcp__other__unrelated");
    assert!(first
        .iter()
        .all(|t| t["function"]["parameters"]["type"] == "object"));
    let (second, cacheable) = round();
    assert!(cacheable);
    assert_eq!(second.len(), 3);
    assert_eq!(second[1]["function"]["name"], "mcp__fixture__fixed");
    let client = client_for(&servers[0], None, Instant::now() + SECOND).unwrap();
    drop_client(&servers[0], &client);
    server.join().unwrap();
}

#[test]
fn waiting_for_busy_client_consumes_probe_and_call_deadlines() {
    let srv = fake_server("busy-in-memory");
    let client = Arc::new(Mutex::new(stdio(Duration::ZERO)));
    let held = client.lock().unwrap();
    CLIENTS.lock().unwrap().clients.insert(
        client_key(&srv),
        Entry {
            client: client.clone(),
            roots: None,
        },
    );
    for call in [false, true] {
        let before = Instant::now();
        let until = before + Duration::from_millis(45);
        let err = if call {
            call_until(&srv, "noop", &json!({}), None, until).unwrap_err()
        } else {
            probe_until(&srv, until).unwrap_err()
        };
        assert!(err.contains("等待连接锁超时"), "{err}");
        assert!(Instant::now() >= until && before.elapsed() < SECOND);
        assert!(!held.failed);
        assert_eq!(held.next_id, 1);
    }
    drop(held);
    assert!(Arc::ptr_eq(
        &client,
        &client_for(&srv, None, Instant::now() + SECOND).unwrap()
    ));
    drop_client(&srv, &client);
}

#[test]
fn cache_requires_complete_nonempty_success() {
    let servers = vec![fake_server("first"), fake_server("second")];
    for missing in [Ok(ToolList::default()), Err("超时".to_string())] {
        let (_, ok) = collect_schemas(&servers, |_| missing.clone());
        assert!(!ok);
        let (v, ok) = collect_schemas(&servers, |s| {
            if s.url.as_deref() == Some("first") {
                Ok(valid_list("t"))
            } else {
                missing.clone()
            }
        });
        assert_eq!(v.len(), 1);
        assert!(!ok);
    }
    assert!(collect_schemas(&servers, |_| Ok(valid_list("t"))).1);
}

#[test]
fn filesystem_scope_changes_do_not_multiply_pool_keys() {
    let mut srv = fake_server("unused");
    srv.command = "server-filesystem".into();
    let key = client_key(&srv);
    let a = filesystem_roots(&srv, Some(std::path::Path::new("first")));
    let b = filesystem_roots(&srv, Some(std::path::Path::new("second")));
    assert_ne!(a, b);
    assert_eq!(client_key(&srv), key);
    srv.command = "unrelated".into();
    assert!(filesystem_roots(&srv, Some(std::path::Path::new("third"))).is_none());
    assert_ne!(client_key(&srv), key);
}

struct Stub(SyncSender<String>, Duration);
impl Write for Stub {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        thread::sleep(self.1);
        let v: Value = serde_json::from_slice(data).unwrap();
        if let Some(id) = v.get("id") {
            let _ = self.0.send(json!({"id":999,"result":false}).to_string());
            let _ = self.0.send(
                json!({"id":id.to_string(),"result":{"protocolVersion":PROTOCOL_VERSION}})
                    .to_string(),
            );
        }
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn stdio(delay: Duration) -> Client {
    let (tx, rx) = sync_channel(8);
    Client {
        transport: Transport::Stdio(StdioTransport::new(None, Stub(tx, delay), rx).unwrap()),
        failed: false,
        next_id: 1,
        info: Value::Null,
        stderr_tail: Default::default(),
    }
}

#[test]
fn stdio_includes_blocked_pipe_write_in_handshake_timeout() {
    let mut c = stdio(Duration::from_millis(500));
    let start = Instant::now();
    let err = c
        .handshake_until(start + Duration::from_millis(50))
        .unwrap_err();
    assert!(err.contains("超时"));
    assert!(start.elapsed() < Duration::from_millis(400));
    assert_eq!(
        stdio(Duration::ZERO).handshake().unwrap()["protocolVersion"],
        PROTOCOL_VERSION
    );
}

// Opt-in subprocess fixture. It runs only this test binary and never starts a
// configured server, package manager or shell.
#[test]
#[ignore = "stdio fixture, driven by offline_process_handshake"]
fn offline_stdio_fixture() {
    if std::env::var("KDOCK_MCP_FIXTURE").as_deref() != Ok("1") {
        return;
    }
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let msg: Value = serde_json::from_str(&line).unwrap();
        if msg.get("id").is_some() {
            println!(
                "\n{}",
                json!({"jsonrpc":"2.0","id":msg["id"],"result":{"protocolVersion":PROTOCOL_VERSION,"tools":[]}})
            );
            std::io::stdout().flush().unwrap();
        }
    }
}

#[test]
#[ignore = "opt-in local process and pipes"]
fn offline_process_handshake() {
    let srv:McpServer=serde_json::from_value(json!({
        "id":"offline","command":std::env::current_exe().unwrap(),
        "args":["--ignored","--exact","agent::mcp::transport_tests::offline_stdio_fixture","--nocapture"],
        "env":{"KDOCK_MCP_FIXTURE":"1"}
    })).unwrap();
    let mut client = Client::spawn_stdio(&srv, &[]).unwrap();
    assert_eq!(
        client.handshake().unwrap()["protocolVersion"],
        PROTOCOL_VERSION
    );
    assert!(client.tools().unwrap().is_empty());
}
