//! MCP client for stdio, legacy HTTP+SSE and Streamable HTTP.
mod http;
#[cfg(test)]
#[path = "mcp/tests.rs"]
mod transport_tests;
use http::HttpTransport;
const MAX_MESSAGE: u64 = 16 * 1024 * 1024;

use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use super::store::agent_dir;

pub const PROTOCOL_VERSION: &str = "2024-11-05";

/// agent 当前会话的工作区。给 `server-filesystem` 这类 MCP 自动带上当"可访问目录"：
/// 配置里往往只写死了某一个目录（实测用户那份是 D:\env），于是 agent 看不到自己的工作区、
/// 只能把文件拷到那个目录里再看 —— 既费事又留下垃圾。
static EXTRA_ROOTS: LazyLock<Mutex<Vec<String>>> = LazyLock::new(|| Mutex::new(Vec::new()));

pub fn set_extra_roots(roots: Vec<String>) {
    let Ok(mut pool) = CLIENTS.lock() else { return };
    let Ok(mut current) = EXTRA_ROOTS.lock() else {
        return;
    };
    if *current == roots {
        return;
    }
    *current = roots;
    drop(current);
    pool.generation = pool.generation.wrapping_add(1);
    let keys: Vec<_> = pool
        .clients
        .iter()
        .filter(|(_, e)| e.roots.is_some())
        .map(|(k, _)| k.clone())
        .collect();
    let old: Vec<_> = keys.iter().filter_map(|k| pool.clients.remove(k)).collect();
    drop(pool);
    drop(old);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(from = "RawMcp")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    /// 可执行文件（npx / uvx / node / 你自己的 mcp server.exe）
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// 远程 Streamable HTTP MCP 地址。有 command 时也可以保留 URL（用于显示/诊断），实际走 stdio。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// 远程 MCP 的额外请求头（例如 Authorization）。查询参数里已有 key 时可以不填。
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default = "yes")]
    pub enabled: bool,
}

/// 解析用的中间结构：**同时吃两种写法**，方便从 opencode / CCSwitch 直接抄配置。
///
/// - KDock 自己的写法：`{"command": "npx", "args": ["-y", "pkg"], "env": {...}}`
/// - opencode 那套：`{"command": ["npx", "-y", "pkg"], "environment": {...}}`
///   （命令和参数连在一个数组里、环境变量键叫 `environment`）
///
/// 同时支持 opencode / VS Code / Claude 的远程写法：`url`（以及 `serverUrl` / `httpUrl`）。
/// 没有 command 时自动走 Streamable HTTP MCP。
#[derive(Deserialize)]
struct RawMcp {
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    command: CmdField,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default, alias = "environment")]
    env: BTreeMap<String, String>,
    #[serde(default, alias = "serverUrl", alias = "httpUrl")]
    url: Option<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default = "yes")]
    enabled: bool,
}

#[derive(Deserialize, Default)]
#[serde(untagged)]
enum CmdField {
    #[default]
    Empty,
    One(String),
    Many(Vec<String>),
}

impl From<RawMcp> for McpServer {
    fn from(r: RawMcp) -> Self {
        let (command, head_args) = match r.command {
            CmdField::Empty => (String::new(), Vec::new()),
            CmdField::One(c) => (c, Vec::new()),
            // 数组形式：第一个是命令，后面都当参数（排在 args 前面，保持原顺序）
            CmdField::Many(mut v) => {
                if v.is_empty() {
                    (String::new(), Vec::new())
                } else {
                    let cmd = v.remove(0);
                    (cmd, v)
                }
            }
        };
        let mut args = head_args;
        args.extend(r.args);
        McpServer {
            id: r.id,
            name: if r.name.trim().is_empty() {
                String::new()
            } else {
                r.name
            },
            command,
            args,
            env: r.env,
            enabled: r.enabled,
            url: r.url,
            headers: r.headers,
        }
    }
}

fn yes() -> bool {
    true
}

/// 给 cmd.exe 用的一层引用：含空格/特殊字符的参数才加引号（内部引号翻倍）。
/// 只用在"要借 cmd 起 .cmd/.bat"的那条路上；直接 CreateProcess 的路径不做任何加工。
fn cmd_quote(s: &str) -> String {
    if s.is_empty() {
        return "\"\"".to_string();
    }
    let special = |c: char| {
        matches!(
            c,
            ' ' | '\t' | '&' | '|' | '<' | '>' | '^' | '"' | '(' | ')'
        )
    };
    if !s.chars().any(special) {
        return s.to_string();
    }
    format!("\"{}\"", s.replace('"', "\"\""))
}

fn mcp_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(agent_dir(app)?.join("mcp.json"))
}

fn load_at(path: &std::path::Path) -> Result<Vec<McpServer>, String> {
    // Reject a single invalid entry as well as a broken container. Silently
    // filtering entries here would erase those servers on the next save.
    let list: Vec<McpServer> = crate::atomic_file::read_json(path)?.unwrap_or_default();
    if list.iter().any(|srv| srv.id.trim().is_empty()) {
        return Err(format!("{} 存在空的服务标识，已保留原文件", path.display()));
    }
    Ok(list)
}

pub fn load(app: &AppHandle) -> Result<Vec<McpServer>, String> {
    load_at(&mcp_path(app)?)
}

fn edit_at(path: &std::path::Path, change: impl FnOnce(&mut Vec<McpServer>)) -> Result<(), String> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| "MCP 配置锁不可用")?;
    let mut list = load_at(path)?;
    change(&mut list);
    crate::atomic_file::write_json(path, &list)
}

pub fn edit(app: &AppHandle, change: impl FnOnce(&mut Vec<McpServer>)) -> Result<(), String> {
    edit_at(&mcp_path(app)?, change)
}

pub fn find(app: &AppHandle, id: &str) -> Result<Option<McpServer>, String> {
    Ok(load(app)?.into_iter().find(|s| s.id == id))
}

type WriteRequest = (Vec<u8>, std::sync::mpsc::SyncSender<Result<(), String>>);

struct ServerProcess {
    child: Child,
    #[cfg(windows)]
    job: Option<std::os::windows::io::OwnedHandle>,
}

impl ServerProcess {
    fn spawn(cmd: &mut Command) -> Result<Self, String> {
        #[cfg(windows)]
        {
            let (child, job) = crate::process_guard::spawn_interactive(cmd)?;
            Ok(Self { child, job: Some(job) })
        }
        #[cfg(not(windows))]
        {
            let child = crate::process_guard::spawn(cmd).map_err(|e| e.to_string())?;
            Ok(Self { child })
        }
    }
}

impl Drop for ServerProcess {
    fn drop(&mut self) {
        // The launcher may already be gone while a descendant still holds our pipes.
        #[cfg(windows)]
        drop(self.job.take());
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            crate::process_guard::terminate_tree(&mut self.child);
        }
    }
}

struct StdioTransport {
    _process: Option<ServerProcess>,
    tx: std::sync::mpsc::SyncSender<WriteRequest>,
    rx: std::sync::mpsc::Receiver<String>,
}

impl StdioTransport {
    fn new(
        process: Option<ServerProcess>,
        mut writer: impl Write + Send + 'static,
        rx: std::sync::mpsc::Receiver<String>,
    ) -> Result<Self, String> {
        let (tx, writes) = std::sync::mpsc::sync_channel::<WriteRequest>(1);
        std::thread::Builder::new()
            .name("mcp-stdin".into())
            .spawn(move || {
                for (buf, reply) in writes {
                    let written = writer
                        .write_all(&buf)
                        .and_then(|_| writer.flush())
                        .map_err(|e| format!("写给 MCP 失败: {e}"));
                    let failed = written.is_err();
                    if reply.send(written).is_err() || failed {
                        break;
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        Ok(Self {
            _process: process,
            tx,
            rx,
        })
    }

    fn send(&self, msg: &Value, until: Instant) -> Result<(), String> {
        let mut buf = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
        buf.push(b'\n');
        let (reply, rx) = std::sync::mpsc::sync_channel(1);
        if crate::agent::stop_requested() || Instant::now() >= until {
            return Err("MCP 写入超时或已停止".into());
        }
        self.tx
            .try_send((buf, reply))
            .map_err(|_| "MCP 输入管道繁忙或已关闭")?;
        receive(&rx, until)?
    }
}

fn receive<T>(rx: &std::sync::mpsc::Receiver<T>, until: Instant) -> Result<T, String> {
    loop {
        if crate::agent::stop_requested() {
            return Err("用户停止了这次 MCP 调用".into());
        }
        let remaining = until
            .checked_duration_since(Instant::now())
            .ok_or("MCP 超时")?;
        match rx.recv_timeout(remaining.min(Duration::from_millis(100))) {
            Ok(item) => return Ok(item),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err("MCP 进程提前退出".into())
            }
        }
    }
}

fn matches_reply(v: &Value, id: u64) -> bool {
    let Some(got) = v.get("id") else { return false };
    (got.as_u64() == Some(id) || got.as_str().is_some_and(|s| s == id.to_string()))
        && v.get("method").is_none()
        && (v.get("result").is_some() ^ v.get("error").is_some())
}

fn rpc_result(reply: Value) -> Result<Value, String> {
    if let Some(e) = reply.get("error") {
        return Err(format!("MCP 报错: {e}"));
    }
    Ok(reply["result"].clone())
}

enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
}

struct Client {
    failed: bool,
    transport: Transport,
    next_id: u64,
    info: Value,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl Client {
    fn spawn_stdio(srv: &McpServer, extra: &[String]) -> Result<Self, String> {
        if srv.command.trim().is_empty() {
            return Err(format!(
                "「{}」没写 command（本地 stdio 类型必须有要启动的命令）",
                srv.id
            ));
        }
        // npx/npm/pnpm/yarn 这类在 Windows 上是 .cmd 脚本，必须借 cmd.exe 起（直接 CreateProcess 会失败）
        #[cfg(windows)]
        let needs_shell = {
            let low = srv.command.trim().to_ascii_lowercase();
            let base = std::path::Path::new(&low)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&low);
            low.ends_with(".cmd")
                || low.ends_with(".bat")
                || matches!(base, "npx" | "npm" | "pnpm" | "yarn" | "corepack")
        };
        #[cfg(not(windows))]
        let needs_shell = false;

        let mut cmd = if needs_shell {
            #[cfg(windows)]
            let c = Command::new("cmd");
            #[cfg(not(windows))]
            let c = Command::new("sh");
            c
        } else {
            Command::new(&srv.command)
        };
        if needs_shell {
            // 命令 + 参数先拼成"一整条命令行"，再交给 shell。
            let mut parts = vec![cmd_quote(&srv.command)];
            parts.extend(srv.args.iter().map(|a| cmd_quote(a)));
            parts.extend(extra.iter().map(|a| cmd_quote(a)));
            let line = parts.join(" ");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.args(["/D", "/V:OFF", "/C"]);
                cmd.raw_arg(format!("\"{line}\""));
            }
            #[cfg(not(windows))]
            {
                cmd.arg("-c");
                cmd.arg(line);
            }
        }
        if !needs_shell {
            cmd.args(&srv.args);
            cmd.args(extra);
        }
        for (k, v) in &srv.env {
            cmd.env(k, v);
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut process = ServerProcess::spawn(&mut cmd)
            .map_err(|e| format!("起 {} 失败: {e}", srv.command))?;
        let stdin = process.child.stdin.take().ok_or("拿不到 stdin")?;
        let stdout = process.child.stdout.take().ok_or("拿不到 stdout")?;
        let stderr = process.child.stderr.take();
        let (tx, rx) = std::sync::mpsc::sync_channel::<String>(16);
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            while Read::by_ref(&mut reader)
                .take(MAX_MESSAGE + 1)
                .read_until(b'\n', &mut buf)
                .unwrap_or(0)
                > 0
            {
                if buf.len() as u64 > MAX_MESSAGE {
                    break;
                }
                let line = crate::shell::decode(&buf)
                    .trim_end_matches(['\r', '\n'])
                    .to_string();
                buf.clear();
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(stderr) = stderr {
            let tail = stderr_tail.clone();
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                while Read::by_ref(&mut reader)
                    .take(4096)
                    .read_until(b'\n', &mut buf)
                    .unwrap_or(0)
                    > 0
                {
                    let line = crate::shell::decode(&buf)
                        .trim_end_matches(['\r', '\n'])
                        .to_string();
                    buf.clear();
                    if let Ok(mut q) = tail.lock() {
                        if q.len() >= 40 {
                            q.pop_front();
                        }
                        q.push_back(line);
                    }
                }
            });
        }
        Ok(Self {
            transport: Transport::Stdio(StdioTransport::new(Some(process), stdin, rx)?),
            failed: false,
            next_id: 1,
            info: Value::Null,
            stderr_tail,
        })
    }

    fn spawn_http(srv: &McpServer) -> Result<Self, String> {
        Ok(Self {
            transport: Transport::Http(HttpTransport::new(srv)?),
            failed: false,
            next_id: 1,
            info: Value::Null,
            stderr_tail: Arc::new(Mutex::new(VecDeque::new())),
        })
    }

    fn stderr_tail_text(&self) -> String {
        let lines = self
            .stderr_tail
            .lock()
            .map(|q| q.iter().cloned().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
        if lines.trim().is_empty() {
            String::new()
        } else {
            format!("\nMCP stderr:\n{lines}")
        }
    }

    // Keep protocol errors in the reply. Only transport failures invalidate a
    // connection, and neither kind of error should cause a tools/call replay.
    fn request(&mut self, method: &str, params: Value, until: Instant) -> Result<Value, String> {
        if self.failed {
            return Err("MCP 连接已失效".into());
        }
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        match &mut self.transport {
            Transport::Http(t) => t.exchange(msg, Some(id), until),
            Transport::Stdio(t) => {
                t.send(&msg, until)?;
                loop {
                    let line = receive(&t.rx, until);
                    let line = match line {
                        Ok(line) => line,
                        Err(e) => return Err(format!("{method} {e}{}", self.stderr_tail_text())),
                    };
                    if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                        if matches_reply(&v, id) {
                            return Ok(v);
                        }
                    }
                }
            }
        }
    }

    #[cfg(test)]
    fn handshake(&mut self) -> Result<Value, String> {
        self.handshake_until(Instant::now() + PROBE_TIMEOUT)
    }

    fn handshake_until(&mut self, until: Instant) -> Result<Value, String> {
        let version = match self.transport {
            Transport::Http(_) => "2025-11-25",
            Transport::Stdio(_) => PROTOCOL_VERSION,
        };
        let info=rpc_result(self.request(
            "initialize",
            json!({"protocolVersion":version,"capabilities":{},"clientInfo":{"name":"KDock","version":env!("CARGO_PKG_VERSION")}}),
            until,
        )?)?;
        if !info.is_object() {
            return Err("MCP initialize 响应无效".into());
        }
        let notify = json!({"jsonrpc":"2.0","method":"notifications/initialized"});
        match &mut self.transport {
            Transport::Http(t) => {
                t.negotiated(&info)?;
                t.exchange(notify, None, until)?;
            }
            Transport::Stdio(t) => t.send(&notify, until)?,
        }
        Ok(info)
    }

    #[cfg(test)]
    fn tools(&mut self) -> Result<Vec<Value>, String> {
        self.tools_until(Instant::now() + PROBE_TIMEOUT)
            .map(|list| list.tools)
    }

    fn tools_until(&mut self, until: Instant) -> Result<ToolList, String> {
        let mut params = json!({});
        let mut tools = ToolList::default();
        let mut cursors = std::collections::HashSet::new();
        loop {
            let page = rpc_result(self.request("tools/list", params, until)?)?;
            let items = page["tools"]
                .as_array()
                .ok_or("MCP tools/list 缺少工具数组")?;
            tools.extend(items);
            if page["nextCursor"].is_null() {
                return Ok(tools);
            }
            let cursor = page["nextCursor"].as_str().ok_or("MCP 分页标记无效")?;
            if cursor.is_empty() {
                return Ok(tools);
            }
            if cursors.len() >= 100 || !cursors.insert(cursor.to_owned()) {
                return Err("MCP 工具分页过多或重复".into());
            }
            params = json!({"cursor":cursor});
        }
    }
}

fn valid_tool(t: &Value) -> bool {
    let schema = &t["inputSchema"];
    t["name"].as_str().is_some_and(|n| !n.trim().is_empty())
        && schema.is_object()
        && schema["type"] == "object"
        && schema.get("properties").is_none_or(Value::is_object)
        && schema.get("required").is_none_or(|r| {
            r.as_array()
                .is_some_and(|names| names.iter().all(Value::is_string))
        })
}

#[derive(Clone, Debug, Default)]
struct ToolList {
    tools: Vec<Value>,
    rejected: usize,
}

impl ToolList {
    fn extend(&mut self, items: &[Value]) {
        for item in items {
            if valid_tool(item) {
                self.tools.push(item.clone());
            } else {
                self.rejected += 1;
            }
        }
    }
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const CALL_TIMEOUT: Duration = Duration::from_secs(120);

// Waiting for another request must not start a fresh timeout or cause a
// second call after the original waiter's deadline has passed.
fn lock_until<T>(mutex: &Mutex<T>, until: Instant) -> Result<std::sync::MutexGuard<'_, T>, String> {
    loop {
        if crate::agent::stop_requested() {
            return Err("用户停止了这次 MCP 调用".into());
        }
        let remaining = until.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("MCP 等待连接锁超时，未发送请求".into());
        }
        match mutex.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(_)) => return Err("MCP 连接锁不可用".into()),
            Err(std::sync::TryLockError::WouldBlock) => {
                std::thread::sleep(remaining.min(Duration::from_millis(10)))
            }
        }
    }
}

type SharedClient = Arc<Mutex<Client>>;

struct Entry {
    client: SharedClient,
    roots: Option<Vec<String>>,
}

#[derive(Default)]
struct Pool {
    clients: std::collections::HashMap<String, Entry>,
    generation: u64,
}

static CLIENTS: LazyLock<Mutex<Pool>> = LazyLock::new(|| Mutex::new(Pool::default()));

fn client_key(srv: &McpServer) -> String {
    // A workspace switch replaces the filesystem process in this slot.
    // Environment variables, headers and arguments still isolate distinct servers.
    serde_json::to_string(&(
        &srv.id,
        &srv.command,
        &srv.args,
        &srv.url,
        &srv.headers,
        &srv.env,
    ))
    .expect("serializing plain MCP config")
}

fn filesystem_roots(srv: &McpServer, workspace: Option<&std::path::Path>) -> Option<Vec<String>> {
    if srv.command.trim().is_empty()
        || !std::iter::once(&srv.command)
            .chain(&srv.args)
            .any(|s| s.to_ascii_lowercase().contains("server-filesystem"))
    {
        return None;
    }
    let dirs = workspace
        .map(|p| vec![p.to_string_lossy().into_owned()])
        .unwrap_or_else(|| EXTRA_ROOTS.lock().map(|g| g.clone()).unwrap_or_default());
    Some(
        dirs.into_iter()
            .filter(|r| {
                !r.trim().is_empty()
                    && !srv
                        .args
                        .iter()
                        .any(|a| a.trim().eq_ignore_ascii_case(r.trim()))
            })
            .collect(),
    )
}

fn client_for(
    srv: &McpServer,
    workspace: Option<&std::path::Path>,
    until: Instant,
) -> Result<SharedClient, String> {
    let key = client_key(srv);
    let (generation, roots, old) = {
        let mut pool = lock_until(&CLIENTS, until)?;
        let roots = filesystem_roots(srv, workspace);
        if let Some(e) = pool.clients.get(&key) {
            if e.roots == roots {
                return Ok(e.client.clone());
            }
        }
        (pool.generation, roots, pool.clients.remove(&key))
    };
    drop(old);
    let mut client = if srv.command.trim().is_empty() {
        Client::spawn_http(srv)?
    } else {
        Client::spawn_stdio(srv, roots.as_deref().unwrap_or_default())?
    };
    client.info = client.handshake_until(until.min(Instant::now() + PROBE_TIMEOUT))?;
    let client = Arc::new(Mutex::new(client));
    let mut pool = lock_until(&CLIENTS, until)?;
    if generation == pool.generation {
        let e = pool.clients.entry(key).or_insert_with(|| Entry {
            client: client.clone(),
            roots: roots.clone(),
        });
        if e.roots == roots {
            return Ok(e.client.clone());
        }
    }
    // An in-flight call can finish in its own workspace without repopulating
    // the pool with stale configuration after a switch or shutdown.
    Ok(client)
}

fn drop_client(srv: &McpServer, client: &SharedClient) {
    let key = client_key(srv);
    if let Ok(mut pool) = CLIENTS.lock() {
        if pool
            .clients
            .get(&key)
            .is_some_and(|e| Arc::ptr_eq(&e.client, client))
        {
            pool.clients.remove(&key);
        }
    }
}

pub fn shutdown_all() {
    if let Ok(mut pool) = CLIENTS.lock() {
        pool.generation = pool.generation.wrapping_add(1);
        let old = std::mem::take(&mut pool.clients);
        drop(pool);
        drop(old);
    }
}

pub fn probe(srv: &McpServer) -> Result<(Value, Vec<Value>), String> {
    let (info, list) = probe_until(srv, Instant::now() + PROBE_TIMEOUT)?;
    if list.tools.is_empty() && list.rejected != 0 {
        return Err("MCP 工具清单缺少有效名称或合法 inputSchema".into());
    }
    Ok((info, list.tools))
}

fn probe_until(srv: &McpServer, until: Instant) -> Result<(Value, ToolList), String> {
    let c = client_for(srv, None, until)?;
    let mut client = lock_until(&c, until)?;
    match client.tools_until(until) {
        Ok(list) => Ok((client.info.clone(), list)),
        Err(e) => {
            client.failed = true;
            drop_client(srv, &c);
            Err(e)
        }
    }
}

pub fn call_tool(srv: &McpServer, tool: &str, args: &Value) -> Result<String, String> {
    call_with_workspace(srv, tool, args, None)
}

fn call_with_workspace(
    srv: &McpServer,
    tool: &str,
    args: &Value,
    workspace: Option<&std::path::Path>,
) -> Result<String, String> {
    call_until(srv, tool, args, workspace, Instant::now() + CALL_TIMEOUT)
}

fn call_until(
    srv: &McpServer,
    tool: &str,
    args: &Value,
    workspace: Option<&std::path::Path>,
    until: Instant,
) -> Result<String, String> {
    let c = client_for(srv, workspace, until)?;
    let mut client = lock_until(&c, until)?;
    let reply = client.request("tools/call", json!({"name":tool,"arguments":args}), until);
    let reply = match reply {
        Ok(v) => v,
        Err(e) => {
            client.failed = true;
            drop_client(srv, &c);
            return Err(format!("{e}。工具执行结果不确定，未自动重发"));
        }
    };
    drop(client);
    let r = rpc_result(reply)?;
    let text = render_content(&r, workspace);
    if r.get("isError").and_then(Value::as_bool).unwrap_or(false) {
        Err(text)
    } else {
        Ok(text)
    }
}

fn render_content(result: &Value, workspace: Option<&std::path::Path>) -> String {
    if let Some(arr) = result.get("content").and_then(|c| c.as_array()) {
        let mut out = Vec::new();
        for item in arr {
            match item.get("type").and_then(|t| t.as_str()) {
                Some("text") => out.push(
                    item.get("text")
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string(),
                ),
                Some("image") if workspace.is_some() => {
                    use base64::Engine;
                    let img = item["data"]
                        .as_str()
                        .filter(|s| s.len() <= 12_000_000)
                        .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok());
                    let path = img.and_then(|bytes| {
                        let name = match image::guess_format(&bytes).ok()? {
                            image::ImageFormat::Png => "mcp.png",
                            image::ImageFormat::Jpeg => "mcp.jpg",
                            _ => return None,
                        };
                        super::materials::attach(workspace?, name, &bytes).ok()
                    });
                    out.push(match path {
                        Some(p)=>format!("MCP 图片已保存，可调用 image_ocr 读取文字，或让用户确认视觉输入 [{p}#p1]"),
                        None=>"MCP image is invalid, unsupported or too large".into(),
                    });
                }
                Some("resource") if item["resource"]["text"].is_string() => out.push(
                    item["resource"]["text"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                ),
                Some(other) => out.push(format!("[{other} 内容]")),
                None => out.push(item.to_string()),
            }
        }
        if !out.is_empty() {
            return out.join("\n");
        }
    }
    result.to_string()
}

/// 反向映射表：净化后的函数名 -> (原始 server_id, 原始 tool_name)，
/// 避免 `fs.read_file` / `github/get_issue` 经净化变成 `fs_read_file` 后找不到真实工具名。
static TOOL_NAME_MAP: LazyLock<Mutex<BTreeMap<String, (String, String)>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));

/// 给模型用的工具名：mcp__<server>__<tool>（跟别处一样用双下划线分段）
pub fn tool_full_name(server_id: &str, tool: &str) -> String {
    let clean = |s: &str| {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>()
    };
    let full = format!("mcp__{}__{}", clean(server_id), clean(tool));
    if let Ok(mut map) = TOOL_NAME_MAP.lock() {
        map.insert(full.clone(), (server_id.to_string(), tool.to_string()));
    }
    full
}

pub fn parse_tool_name(full: &str) -> Option<(String, String)> {
    if let Ok(map) = TOOL_NAME_MAP.lock() {
        if let Some(pair) = map.get(full) {
            return Some(pair.clone());
        }
    }
    let rest = full.strip_prefix("mcp__")?;
    let (sid, tool) = rest.split_once("__")?;
    Some((sid.to_string(), tool.to_string()))
}

/// 把某个 server 的工具转成 OpenAI function schema
pub fn tool_schemas(srv: &McpServer, tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter_map(|t| {
            let name = t.get("name").and_then(|v| v.as_str())?;
            let desc = t.get("description").and_then(|v| v.as_str()).unwrap_or("");
            if !valid_tool(t) {
                return None;
            }
            let schema = &t["inputSchema"];
            Some(json!({"type":"function","function":{
                "name": tool_full_name(&srv.id, name),
                "description": format!("[MCP:{}] {desc}", srv.name),
                "parameters": schema
            }}))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn fixture_command(mode: &str, path: &std::path::Path) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "agent::mcp::tests::fast_exit_fixture", "--nocapture"])
            .env("KDOCK_TEST_STDIO_MODE", mode)
            .env("KDOCK_TEST_STDIO_PID", path);
        command
    }

    #[cfg(windows)]
    #[test]
    fn fast_exit_fixture() {
        use std::os::windows::process::CommandExt;
        let Some(file) = std::env::var_os("KDOCK_TEST_STDIO_PID") else { return };
        let file = PathBuf::from(file);
        match std::env::var("KDOCK_TEST_STDIO_MODE").as_deref() {
            Ok("launcher") => {
                // No delay before spawning, no wait for the server at exit.
                let server = fixture_command("server", &file)
                    .creation_flags(0x0800_0000)
                    .spawn().unwrap();
                std::fs::write(file, server.id().to_string()).unwrap();
            }
            Ok("server") => std::thread::sleep(Duration::from_secs(30)),
            _ => panic!("unexpected test mode"),
        }
    }

    #[cfg(windows)]
    #[test]
    fn dropping_server_reaps_grandchild_after_launcher_exits_immediately() {
        use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
        use windows_sys::Win32::{
            Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT},
            System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("server.pid");
        let mut cmd = fixture_command("launcher", &path);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut process = ServerProcess::spawn(&mut cmd).unwrap();
        let status = unsafe { WaitForSingleObject(process.child.as_raw_handle(), 15_000) };
        assert_eq!(status, WAIT_OBJECT_0, "launcher did not exit");
        assert!(process.child.wait().unwrap().success());
        let pid = std::fs::read_to_string(path).unwrap().parse::<u32>().unwrap();
        // Keep a handle to this exact instance across Drop, even if the PID is reused.
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        assert!(!handle.is_null());
        let server = unsafe { OwnedHandle::from_raw_handle(handle) };
        assert_eq!(unsafe { WaitForSingleObject(server.as_raw_handle(), 0) }, WAIT_TIMEOUT);
        drop(process);
        assert_eq!(unsafe { WaitForSingleObject(server.as_raw_handle(), 5000) }, WAIT_OBJECT_0);
    }

    #[test]
    fn config_mutation_requires_intact_server_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mcp.json");
        edit_at(&path, |items| {
            items.push(serde_json::from_value(json!({"id":"one","command":"example"})).unwrap())
        })
        .unwrap();
        assert_eq!(load_at(&path).unwrap().len(), 1);
        for old in [
            "[",
            "{}",
            r#"[{"id":"ok"},{"command":42}]"#,
            r#"[{"id":"ok","args":"SYNTHETIC_SECRET"}]"#,
        ] {
            std::fs::write(&path, old).unwrap();
            let err = edit_at(&path, |items| items.clear()).unwrap_err();
            assert!(!err.contains("SYNTHETIC_SECRET"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), old);
        }
    }

    #[test]
    fn parses_remote_url_aliases_and_headers() {
        let srv: McpServer = serde_json::from_value(json!({
            "id": "exa",
            "name": "Exa",
            "serverUrl": "https://mcp.exa.ai/mcp",
            "headers": {"Authorization": "Bearer test"},
            "enabled": true
        }))
        .unwrap();
        assert_eq!(srv.url.as_deref(), Some("https://mcp.exa.ai/mcp"));
        assert_eq!(
            srv.headers.get("Authorization").map(String::as_str),
            Some("Bearer test")
        );
        assert!(srv.command.is_empty());
    }

    #[test]
    fn parses_sse_jsonrpc_data_frame() {
        let text =
            "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[]}}\n\n";
        let v = http::stream_reply(text.as_bytes(), 2, Instant::now() + Duration::from_secs(1))
            .unwrap();
        assert_eq!(v["id"], 2);
        assert!(v["result"]["tools"].as_array().unwrap().is_empty());
    }

    #[test]
    fn remote_url_is_not_a_local_command() {
        let srv = McpServer {
            id: "remote".into(),
            name: "Remote".into(),
            command: String::new(),
            args: Vec::new(),
            env: BTreeMap::new(),
            url: Some("https://example.invalid/mcp".into()),
            headers: BTreeMap::new(),
            enabled: true,
        };
        assert!(srv.command.is_empty() && srv.url.is_some());
    }
}
fn collect_schemas(
    servers: &[McpServer],
    mut list: impl FnMut(&McpServer) -> Result<ToolList, String>,
) -> (Vec<Value>, bool) {
    let mut out = Vec::new();
    let mut complete = true;
    for srv in servers.iter().filter(|s| s.enabled) {
        match list(srv) {
            Ok(list) if !list.tools.is_empty() => {
                let current = tool_schemas(srv, &list.tools);
                complete &= list.rejected == 0 && current.len() == list.tools.len();
                out.extend(current);
            }
            _ => complete = false,
        }
    }
    let cacheable = complete && !out.is_empty();
    (out, cacheable)
}

fn list_tools(srv: &McpServer) -> Result<ToolList, String> {
    probe_until(srv, Instant::now() + PROBE_TIMEOUT).map(|(_, list)| list)
}

/// MCP 工具清单缓存：(配置指纹, 写入时间, 工具 schema)
static TOOLS_CACHE: LazyLock<Mutex<Option<(String, Instant, Vec<Value>)>>> =
    LazyLock::new(|| Mutex::new(None));

/// 配置变了（存/删 MCP 服务）就作废
pub fn invalidate_cache() {
    if let Ok(mut g) = TOOLS_CACHE.lock() {
        *g = None;
    }
    shutdown_all();
}

/// 取所有启用 MCP 服务的工具 schema（**带缓存**），返回 (schema, 这次是否真的重新探测了)。
///
/// 为什么要缓存，两层原因：
///   1. 每轮都 spawn 一遍 MCP 服务太贵 —— `npx` 那种握手要好几秒，直接拖慢每一轮；
///   2. 更要紧的是**前缀缓存命中率**：tools 定义在 prompt 的**前缀**里，
///      只要有一处字段/顺序不同，DeepSeek 的自动前缀缓存就从这里开始全部失效。
///      所以按"配置内容指纹 + 60 分钟"复用同一份，顺序也排死（按工具名排序）。
pub fn all_tool_schemas_cached(app: &AppHandle) -> (Vec<Value>, bool) {
    let servers = match load(app) {
        Ok(list) => list,
        Err(e) => {
            eprintln!("MCP 配置暂不可用：{e}");
            return (Vec::new(), false);
        }
    };
    let key = serde_json::to_string(&servers).unwrap_or_default();
    if let Ok(g) = TOOLS_CACHE.lock() {
        if let Some((k, at, v)) = g.as_ref() {
            // 10 分钟 → 60 分钟：工具清单在 prompt 前缀里，刷新一次整段前缀缓存就作废，
            // 而 MCP 服务的工具列表本来就极少变（配置改动会另走失效路径）。宁可晚点发现变化，
            // 也要少让用户的缓存命中率掉下来。
            if *k == key && at.elapsed() < Duration::from_secs(3600) {
                return (v.clone(), false);
            }
        }
    }
    let (mut v, cacheable) = collect_schemas(&servers, list_tools);
    // 顺序排死：两次请求的工具顺序不同 = 前缀缓存全废
    v.sort_by_key(|t| {
        t.get("function")
            .and_then(|f| f.get("name"))
            .and_then(|n| n.as_str())
            .unwrap_or("")
            .to_string()
    });
    if cacheable {
        if let Ok(mut g) = TOOLS_CACHE.lock() {
            *g = Some((key, Instant::now(), v.clone()));
        }
    }
    (v, true)
}

/// 前端"测一测"用：返回一句人话
pub fn describe(app: &AppHandle, id: &str) -> Result<String, String> {
    let srv = find(app, id)?.ok_or("找不到这个 MCP 服务")?;
    let (info, tools) = probe(&srv)?;
    let name = info
        .get("serverInfo")
        .and_then(|s| s.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or(&srv.name);
    let list = tools
        .iter()
        .filter_map(|t| t.get("name").and_then(|n| n.as_str()))
        .take(20)
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!("连上了：{name}，{} 个工具（{list}）", tools.len()))
}

/// 让 agent 调用的入口：`mcp__<server>__<tool>`
pub fn call_by_full_name(
    app: &AppHandle,
    full: &str,
    args: &Value,
    workspace: &std::path::Path,
) -> Result<String, String> {
    let (sid, tool) = parse_tool_name(full).ok_or_else(|| format!("不是 MCP 工具名: {full}"))?;
    let srv = find(app, &sid)?.ok_or_else(|| format!("没有配置 MCP 服务 {sid}"))?;
    if !srv.enabled {
        return Err(format!("MCP 服务 {sid} 已停用"));
    }
    call_with_workspace(&srv, &tool, args, Some(workspace))
}

/// 让前端知道 MCP 配置目录在哪
pub fn dir_hint(app: &AppHandle) -> String {
    mcp_path(app)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

#[test]
fn image_result_is_local_and_not_in_prompt() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let dir = tempfile::tempdir().unwrap();
    let image = include_bytes!("../../icons/icon.png");
    let data = STANDARD.encode(image);
    let result = json!({"content":[{"type":"image","data":data},{"type":"resource","resource":{"text":"caption"}}]});
    let output = render_content(&result, Some(dir.path()));
    assert!(output.contains("caption") && !output.contains(&data));
    let path = output
        .split_once('[')
        .unwrap()
        .1
        .split_once("#p1]")
        .unwrap()
        .0;
    assert_eq!(std::fs::read(dir.path().join(path)).unwrap(), image);
}
