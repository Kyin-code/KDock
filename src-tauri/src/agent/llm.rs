//! 跟模型说话的那一层：OpenAI 兼容的 `/chat/completions`（流式 SSE）+ 模型列表。
//!
//! 为什么不用 reqwest/tokio：整个 KDock 后端是"std 线程 + 阻塞 IO"的风格（upgrade.rs 也是），
//! 这里用项目已有的 ureq（同步 HTTP）逐行读 SSE 就够了，不引新的异步运行时。

use std::io::{BufRead, BufReader, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::store::Provider;

/// 模型要调用一个工具
#[derive(Debug, Clone, serde::Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    /// 仅供执行路径解析，报错不展示原始 JSON。
    pub raw_args: String,
}

impl ToolCall {
    pub fn parse_args(&self) -> Result<Value, String> {
        let raw = self.raw_args.trim();
        if raw.is_empty() {
            return Err("模型未提供完整的工具参数".into());
        }
        let args = serde_json::from_str::<Value>(raw)
            .map_err(|e| format!("工具参数 JSON 无效，行 {} 列 {}", e.line(), e.column()))?;
        if !args.is_object() { return Err("工具参数必须是 JSON 对象".into()); }
        Ok(args)
    }

    pub fn args(&self) -> Value {
        self.parse_args().unwrap_or(Value::Null)
    }
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Usage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    /// 命中"前缀缓存"的输入 token（DeepSeek: prompt_cache_hit_tokens；OpenAI: prompt_tokens_details.cached_tokens）
    pub cache_hit_tokens: u64,
    /// 没命中的那部分输入 token
    pub cache_miss_tokens: u64,
}

/// 从响应里的 `usage` 对象取值。各家字段名不完全一样，这里都认一遍。
fn usage_from(u: &Value) -> Usage {
    let num = |v: Option<&Value>| v.and_then(|x| x.as_u64()).unwrap_or(0);
    let prompt = num(u.get("prompt_tokens"));
    let completion = num(u.get("completion_tokens"));
    let mut total = num(u.get("total_tokens"));
    if total == 0 {
        total = prompt.saturating_add(completion);
    }
    // DeepSeek 直接给 hit/miss；OpenAI 系给 prompt_tokens_details.cached_tokens
    let mut hit = num(u.get("prompt_cache_hit_tokens"));
    if hit == 0 {
        hit = num(u
            .get("prompt_tokens_details")
            .and_then(|d| d.get("cached_tokens")));
    }
    let mut miss = num(u.get("prompt_cache_miss_tokens"));
    if miss == 0 && prompt > 0 {
        miss = prompt.saturating_sub(hit);
    }
    Usage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        cache_hit_tokens: hit,
        cache_miss_tokens: miss,
    }
}

#[derive(Debug, Clone, Default)]
pub struct ChatOut {
    pub content: String,
    pub reasoning: String,
    /// 厂商给的结束原因：stop / length / tool_calls …（length 说明是被 max_tokens 截断的）
    pub finish: String,
    pub tool_calls: Vec<ToolCall>,
    pub usage: Usage,
    pub stopped: bool,
    /// 这一轮"出字"花了多久（毫秒）：**首字 → 末字**，工具调用和等待都不算在内。
    /// 0 表示没测到（非流式、或一个 token 都没出）。
    pub gen_ms: u64,
    /// 首字延迟（毫秒）：请求发出 → 第一个增量到达。
    pub first_ms: u64,
    /// 厂商响应里声明的实际模型（为空表示没返回）
    pub response_model: String,
    /// 厂商的请求 ID，便于对账
    pub response_id: String,
    /// 后端配置指纹（OpenAI 兼容接口常见；不是模型权重哈希）
    pub system_fingerprint: String,
}

/// Tracks visible stream output only. Both providers must mark every content,
/// reasoning and tool-argument delta so token count and elapsed time cover the
/// same output.
pub(super) struct StreamClock {
    started: Instant,
    first: Option<Instant>,
    last: Option<Instant>,
}

impl StreamClock {
    pub(super) fn new() -> Self {
        Self {
            started: Instant::now(),
            first: None,
            last: None,
        }
    }

    pub(super) fn mark(&mut self) {
        let now = Instant::now();
        if self.first.is_none() {
            self.first = Some(now);
        }
        self.last = Some(now);
    }

    pub(super) fn finish(&self, out: &mut ChatOut) {
        if let (Some(first), Some(last)) = (self.first, self.last) {
            out.gen_ms = last.duration_since(first).as_millis() as u64;
            out.first_ms = first.duration_since(self.started).as_millis() as u64;
        }
    }
}

/// 流式回调：正文增量 / 思考增量
pub trait ChatSink {
    fn delta(&mut self, _text: &str) {}
    fn reasoning(&mut self, _text: &str) {}
}

/// 空实现（不想接流的时候用）
pub struct NullSink;
impl ChatSink for NullSink {}

/// 保守的 token 估算：ASCII 4 字符 1 token，非 ASCII 按 1 字符 1 token（宁可高估）
pub fn estimate_tokens(text: &str) -> usize {
    let mut ascii = 0usize;
    let mut wide = 0usize;
    for c in text.chars() {
        if c.is_ascii() {
            ascii += 1
        } else {
            wide += 1
        }
    }
    ascii.div_ceil(4) + wide
}

pub fn estimate_messages_tokens(messages: &[Value]) -> usize {
    messages
        .iter()
        .map(|m| match m.get("content").and_then(Value::as_array) {
            Some(parts) => parts.iter().map(|p| if p["type"] == "image_url" { 2048 } else { estimate_tokens(&p.to_string()) }).sum::<usize>() + 4,
            None => estimate_tokens(&m.to_string()) + 4,
        })
        .sum()
}

fn auth_header(key: &str) -> String {
    format!("Bearer {}", key.trim())
}

/// 这个 profile 走 Anthropic Messages 协议吗（`kind` 留空/其它值都当作 OpenAI 兼容）
pub fn is_anthropic(provider: &Provider) -> bool {
    matches!(
        provider.kind.trim().to_ascii_lowercase().as_str(),
        "anthropic" | "claude" | "anthropic_messages"
    )
}

/// 拉模型列表（GET {base}/models）；拿不到就返回空，让用户手填
pub fn list_models(provider: &Provider, api_key: &str) -> Result<Vec<String>, String> {
    let base = provider.endpoint.trim().trim_end_matches('/');
    let mut urls: Vec<String> = Vec::new();
    if is_anthropic(provider) {
        urls.push(if base.ends_with("/v1") {
            format!("{base}/models")
        } else {
            format!("{base}/v1/models")
        });
        // Anthropic 兼容口通常不提供 /models：退回站点根上的 OpenAI 兼容列表（DeepSeek 就是这种）
        if let Some(root) = base.strip_suffix("/anthropic") {
            urls.push(format!("{root}/models"));
        }
    } else {
        urls.push(provider.models_url());
    }
    let mut last = String::new();
    for url in urls {
        let mut req = ureq::get(&url)
            .set("anthropic-version", "2023-06-01")
            .timeout(Duration::from_secs(20));
        if !api_key.trim().is_empty() {
            req = req.set("Authorization", &auth_header(api_key));
            if is_anthropic(provider) {
                req = req.set("x-api-key", api_key.trim());
            }
        }
        let resp = match req.call() {
            Ok(r) => r,
            Err(e) => {
                last = format!("请求 {} 失败: {}", url, e);
                continue;
            }
        };
        let text = resp.into_string().map_err(|e| format!("读响应失败: {e}"))?;
        let v: Value = serde_json::from_str(&text).map_err(|e| format!("响应不是 JSON: {e}"))?;
        let mut out = Vec::new();
        if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
            for item in arr {
                if let Some(id) = item.get("id").and_then(|i| i.as_str()) {
                    out.push(id.to_string());
                }
            }
        } else if let Some(arr) = v.get("models").and_then(|d| d.as_array()) {
            for item in arr {
                if let Some(id) = item
                    .get("name")
                    .or_else(|| item.get("id"))
                    .and_then(|i| i.as_str())
                {
                    out.push(id.to_string());
                }
            }
        }
        out.sort();
        return Ok(out);
    }
    Err(if last.is_empty() {
        "这个地址拿不到模型列表".into()
    } else {
        last
    })
}

/// 查余额。目前只有 DeepSeek 有公开的 `GET /user/balance`；别的厂商返回 supported=false
/// （不是错误，UI 上显示"该厂商没有余额接口"就行）。
pub fn balance(provider: &Provider, api_key: &str) -> Result<Value, String> {
    let base = provider.endpoint.trim().trim_end_matches('/');
    let root = base
        .trim_end_matches("/v1")
        .trim_end_matches("/anthropic")
        .trim_end_matches('/');
    if !root.to_ascii_lowercase().contains("deepseek") {
        return Ok(json!({
            "supported": false,
            "note": "这个厂商没有通用的余额接口（目前只接了 DeepSeek 的 /user/balance）"
        }));
    }
    let url = format!("{root}/user/balance");
    let resp = ureq::get(&url)
        .set("Authorization", &auth_header(api_key))
        .timeout(Duration::from_secs(20))
        .call()
        .map_err(|e| format!("请求 {} 失败: {}", url, e))?;
    let text = resp.into_string().map_err(|e| format!("读响应失败: {e}"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("响应不是 JSON: {e}"))?;
    let infos: Vec<Value> = v
        .get("balance_infos")
        .and_then(|b| b.as_array())
        .map(|arr| {
            arr.iter()
                .map(|b| {
                    json!({
                        "currency": b.get("currency").and_then(|c| c.as_str()).unwrap_or(""),
                        "total": b.get("total_balance").and_then(|c| c.as_str()).unwrap_or(""),
                        "granted": b.get("granted_balance").and_then(|c| c.as_str()).unwrap_or(""),
                        "toppedUp": b.get("topped_up_balance").and_then(|c| c.as_str()).unwrap_or(""),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(json!({
        "supported": true,
        "available": v.get("is_available").and_then(|a| a.as_bool()).unwrap_or(false),
        "infos": infos,
        "url": url,
    }))
}

/// 计数器：包一层，用来知道"这一轮有没有真的吐过字"——吐过就不重试（免得界面出现两份）
struct Counting<'a> {
    inner: &'a mut dyn ChatSink,
    emitted: bool,
}

impl ChatSink for Counting<'_> {
    fn delta(&mut self, text: &str) {
        self.emitted = true;
        self.inner.delta(text);
    }
    fn reasoning(&mut self, text: &str) {
        self.emitted = true;
        self.inner.reasoning(text);
    }
}

/// 一次对话请求。**失败会重试**（429 / 5xx / 连接断 / 超时），但只在"还没吐字"的时候重试，
/// 免得界面上出现两份回答。（参考 opencode 的做法：网络抖动不该让一整轮白跑）
pub fn chat(
    provider: &Provider,
    api_key: &str,
    messages: &[Value],
    tools: &[Value],
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, String> {
    let mut attempt = 0usize;
    // 初值不需要（每一轮失败都会先赋值再 return），别为了"看着安全"先给个空串
    let mut last_err;
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ok(ChatOut { stopped: true, ..Default::default() });
        }
        attempt += 1;
        let mut counted = Counting {
            inner: sink,
            emitted: false,
        };
        match chat_once(provider, api_key, messages, tools, stop, &mut counted) {
            Ok(out) => return Ok(out),
            Err((msg, retryable)) => {
                last_err = msg;
                if stop.load(Ordering::Relaxed) {
                    return Ok(ChatOut { stopped: true, ..Default::default() });
                }
                if !retryable || counted.emitted || attempt >= 3 {
                    return Err(last_err);
                }
                // 1.5s / 4s 退避（按 100ms 切片检查 stop，点停止能立刻中断等待）
                let wait_ms = if attempt == 1 { 1500u64 } else { 4000u64 };
                let waited_end = Instant::now() + Duration::from_millis(wait_ms);
                while Instant::now() < waited_end {
                    if stop.load(Ordering::Relaxed) {
                    return Ok(ChatOut { stopped: true, ..Default::default() });
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
}

fn chat_once(
    provider: &Provider,
    api_key: &str,
    messages: &[Value],
    tools: &[Value],
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, (String, bool)> {
    // 协议分派：Anthropic Messages / OpenAI 兼容
    if is_anthropic(provider) {
        return crate::agent::anthropic::chat_once(provider, api_key, messages, tools, stop, sink);
    }
    chat_once_openai(provider, api_key, messages, tools, stop, sink)
}

pub(super) enum ChatBody {
    Stream(ureq::Response),
    Plain(String),
}

// Waiting for headers, an error body or a non-streamed reply can also block.
// On cancellation the receiver is dropped; ureq still enforces its I/O deadline.
pub(super) fn chat_body(
    stop: &AtomicBool, stream: bool,
    request: impl FnOnce() -> Result<ureq::Response, (String, bool)> + Send + 'static,
) -> Result<Option<ChatBody>, (String, bool)> {
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    if stop.load(Ordering::Relaxed) { return Ok(None); }
    let (tx, rx) = sync_channel(1);
    std::thread::Builder::new().name("llm-request".into()).spawn(move || {
        let result = request().and_then(|resp| {
            if stream {
                Ok(ChatBody::Stream(resp))
            } else {
                resp.into_string().map(ChatBody::Plain)
                    .map_err(|e| (format!("读响应失败: {e}"), true))
            }
        });
        let _ = tx.send(result);
    }).map_err(|e| (e.to_string(), false))?;
    while !stop.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_millis(40)) {
            Ok(result) => return result.map(Some),
            Err(RecvTimeoutError::Timeout) => continue,
            Err(_) => return Err(("模型请求线程异常结束".into(), false)),
        }
    }
    Ok(None)
}

fn chat_once_openai(
    provider: &Provider,
    api_key: &str,
    messages: &[Value],
    tools: &[Value],
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, (String, bool)> {
    let url = provider.chat_url();
    let mut body = openai_body(provider, messages, tools);
    let stream = provider.supports_stream;
    body["stream"] = json!(stream);
    if stream {
        // 有的服务要显式要 usage 才会在最后一帧给
        body["stream_options"] = json!({ "include_usage": true });
    }

    let mut req = ureq::post(&url)
        .set("Content-Type", "application/json")
        .set(
            "Accept",
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .timeout(Duration::from_secs(300));
    if !api_key.trim().is_empty() {
        req = req.set("Authorization", &auth_header(api_key));
    }
    let payload = body.to_string();
    let response = chat_body(stop, stream, move || {
        req.send_string(&payload).map_err(|e| describe_http_error(&url, e, &payload))
    })?;
    match response {
        None => Ok(ChatOut { stopped: true, ..Default::default() }),
        Some(ChatBody::Stream(resp)) => read_sse(resp.into_reader(), stop, sink).map_err(|e| (e, true)),
        Some(ChatBody::Plain(text)) => {
            let out = parse_plain(&text).map_err(|e| (e, false))?;
            if !out.reasoning.is_empty() {
                sink.reasoning(&out.reasoning);
            }
            if !out.content.is_empty() {
                sink.delta(&out.content);
            }
            Ok(out)
        }
    }
}

fn extract_error_summary(body: &str) -> String {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = v
            .get("error")
            .and_then(|e| e.get("message").or(Some(e)))
            .and_then(|m| m.as_str())
            .or_else(|| v.get("message").and_then(|m| m.as_str()))
        {
            let m = msg.trim();
            if !m.is_empty() {
                return m.chars().take(400).collect();
            }
        }
    }
    body.trim().chars().take(400).collect()
}

/// 返回 (人话, 值不值得重试)
fn describe_http_error(url: &str, err: ureq::Error, _payload: &str) -> (String, bool) {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            let brief = extract_error_summary(&body);
            // 429 限流、5xx 网关抖动都值得重试；4xx（形状/鉴权错）重试也没用
            let retryable = code == 429 || (500..600).contains(&code);
            let advice = match code {
                401 | 403 => "（请检查设置中的 API Key 或账号权限）",
                402 => "（账号余额不足或套餐已用完）",
                404 => "（请检查模型名称或接口地址是否正确）",
                413 => "（上下文超出模型上限，可尝试压缩上下文或新开会话）",
                429 => "（请求触发限流或配额不足，稍后重试）",
                _ => "",
            };
            (
                format!("模型返回 HTTP {code}：{brief}{advice}"),
                retryable,
            )
        }
        // 连接断/超时这类一律重试
        other => (format!("连 {} 失败: {}", url, other), true),
    }
}

// ureq's blocking reader may be silent until the HTTP deadline. Keep the
// session thread cancellable, with bounded backpressure on the reader.
pub(super) struct StreamLines(std::sync::mpsc::Receiver<Result<String, String>>);

impl StreamLines {
    pub(super) fn new(reader: Box<dyn Read + Send + Sync>) -> Result<Self, String> {
        const MAX_LINE: u64 = 4 * 1024 * 1024;
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        std::thread::Builder::new().name("llm-stream".into()).spawn(move || {
            let mut buf = BufReader::new(reader);
            loop {
                let mut line = String::new();
                let result = match Read::by_ref(&mut buf).take(MAX_LINE + 1).read_line(&mut line) {
                    Ok(0) => break,
                    Ok(n) if n as u64 > MAX_LINE => Err("模型流单行过长".into()),
                    Ok(_) => Ok(line),
                    Err(e) => Err(format!("读流失败: {e}")),
                };
                let failed = result.is_err();
                if tx.send(result).is_err() || failed { break; }
            }
        }).map_err(|e| e.to_string())?;
        Ok(Self(rx))
    }

    pub(super) fn next(&self, stop: &AtomicBool) -> Result<Option<String>, String> {
        use std::sync::mpsc::RecvTimeoutError;
        while !stop.load(Ordering::Relaxed) {
            match self.0.recv_timeout(Duration::from_millis(40)) {
                Ok(line) => return line.map(Some),
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => return Ok(None),
            }
        }
        Ok(None)
    }
}

fn read_sse(
    reader: Box<dyn Read + Send + Sync + 'static>,
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, String> {
    let mut out = ChatOut::default();
    let mut clock = StreamClock::new();
    // OpenAI 流式里 tool_calls 是**按 index 分片**过来的：id/name 只在第一片，arguments 要拼
    let mut slots: Vec<(String, String, String)> = Vec::new(); // (id, name, args)
    let lines = StreamLines::new(reader)?;
    loop {
        let Some(line) = lines.next(stop)? else {
            if stop.load(Ordering::Relaxed) {
                out.stopped = true;
                slots.clear();
            } else if out.finish.is_empty() {
                return Err("模型响应流提前结束，未收到完成标记".into());
            }
            break;
        };
        let trimmed = line.trim();
        let Some(payload) = trimmed.strip_prefix("data:") else {
            continue; // 注释行/空行/event: 行都跳过
        };
        let payload = payload.trim();
        if payload.is_empty() {
            continue;
        }
        if payload == "[DONE]" {
            break;
        }
        let chunk = serde_json::from_str::<Value>(payload)
            .map_err(|e| format!("模型响应流数据不完整：{e}"))?;
        if out.response_model.is_empty() {
            if let Some(m) = chunk.get("model").and_then(|v| v.as_str()) {
                out.response_model = m.to_string();
            }
        }
        if out.response_id.is_empty() {
            if let Some(id) = chunk.get("id").and_then(|v| v.as_str()) {
                out.response_id = id.to_string();
            }
        }
        if out.system_fingerprint.is_empty() {
            if let Some(fp) = chunk.get("system_fingerprint").and_then(|v| v.as_str()) {
                out.system_fingerprint = fp.to_string();
            }
        }
        if let Some(err) = chunk.get("error") {
            return Err(format!("模型报错: {err}"));
        }
        if let Some(u) = chunk.get("usage").filter(|u| !u.is_null()) {
            out.usage = usage_from(u);
        }
        let Some(choice) = chunk
            .get("choices")
            .and_then(|c| c.as_array())
            .and_then(|a| a.first())
        else {
            continue;
        };
        if let Some(f) = choice.get("finish_reason").and_then(|v| v.as_str()) {
            if !f.is_empty() {
                out.finish = f.to_string();
            }
        }
        let Some(delta) = choice.get("delta") else {
            continue;
        };
        if let Some(text) = delta.get("content").and_then(|v| v.as_str()) {
            if !text.is_empty() {
                out.content.push_str(text);
                clock.mark();
                sink.delta(text);
            }
        }
        if let Some(text) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(|v| v.as_str())
        {
            if !text.is_empty() {
                out.reasoning.push_str(text);
                clock.mark();
                sink.reasoning(text);
            }
        }
        if let Some(calls) = delta.get("tool_calls").and_then(|v| v.as_array()) {
            if !calls.is_empty() {
                clock.mark();
            }
            for call in calls {
                let idx = match call.get("index").and_then(|v| v.as_u64()) {
                    Some(i) if i < 64 => i as usize,
                    Some(_) => continue,
                    None => {
                        if !slots.is_empty() && call.get("id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                            slots.len() - 1
                        } else {
                            slots.len().min(63)
                        }
                    }
                };
                while slots.len() <= idx {
                    slots.push((String::new(), String::new(), String::new()));
                }
                let slot = &mut slots[idx];
                if let Some(id) = call.get("id").and_then(|v| v.as_str()) {
                    if !id.is_empty() {
                        slot.0 = id.to_string();
                    }
                }
                if let Some(f) = call.get("function") {
                    if let Some(name) = f.get("name").and_then(|v| v.as_str()) {
                        if !name.is_empty() {
                            slot.1 = name.to_string();
                        }
                    }
                    if let Some(args) = f.get("arguments").and_then(|v| v.as_str()) {
                        slot.2.push_str(args);
                    }
                }
            }
        }
    }
    if matches!(out.finish.as_str(), "length" | "max_tokens" | "max_output_tokens") {
        slots.clear();
    }
    for (i, (id, name, args)) in slots.into_iter().enumerate() {
        if name.is_empty() {
            continue;
        }
        let call = ToolCall {
            id: if id.is_empty() {
                format!("call_{i}")
            } else {
                id
            },
            name,
            raw_args: args,
        };
        call.parse_args()?;
        out.tool_calls.push(call);
    }
    clock.finish(&mut out);
    Ok(out)
}

fn openai_body(provider: &Provider, messages: &[Value], tools: &[Value]) -> Value {
    let mut body = json!({
        "model": provider.model,
        "messages": messages,
        "temperature": provider.temperature,
    });
    if provider.max_output_tokens > 0 {
        body["max_tokens"] = json!(provider.max_output_tokens);
    }
    if !tools.is_empty() && provider.supports_tools {
        body["tools"] = json!(tools);
        body["tool_choice"] = json!("auto");
    }
    if let Some(effort) = provider.reasoning_effort() {
        // OpenAI-compatible 生态普遍接受这个字段；不支持的服务通常会忽略。
        // 空字符串表示完全不发送，保留各家的默认思考行为。
        body["reasoning_effort"] = json!(effort);
    }
    body
}

fn parse_plain(text: &str) -> Result<ChatOut, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("响应不是 JSON: {e}"))?;
    if let Some(err) = v.get("error") {
        return Err(format!("模型报错: {err}"));
    }
    let first_choice = v
        .get("choices")
        .and_then(|c| c.as_array())
        .and_then(|a| a.first())
        .ok_or_else(|| {
            format!(
                "响应里没有 choices: {}",
                text.chars().take(300).collect::<String>()
            )
        })?;
    let msg = first_choice.get("message").ok_or_else(|| {
        format!(
            "响应里没有 message: {}",
            text.chars().take(300).collect::<String>()
        )
    })?;
    let mut out = ChatOut::default();
    if let Some(f) = first_choice.get("finish_reason").and_then(|x| x.as_str()) {
        out.finish = f.to_string();
    }
    out.response_model = v
        .get("model")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    out.response_id = v
        .get("id")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    out.system_fingerprint = v
        .get("system_fingerprint")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    out.content = msg
        .get("content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string();
    out.reasoning = msg
        .get("reasoning_content")
        .or_else(|| msg.get("reasoning"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
        for (i, call) in calls.iter().enumerate() {
            let id = call
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let f = call.get("function").cloned().unwrap_or(json!({}));
            out.tool_calls.push(ToolCall {
                id: if id.is_empty() {
                    format!("call_{i}")
                } else {
                    id
                },
                name: f
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                raw_args: f
                    .get("arguments")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string(),
            });
        }
    }
    if let Some(u) = v.get("usage") {
        out.usage = usage_from(u);
    }
    if matches!(out.finish.as_str(), "length" | "max_tokens" | "max_output_tokens") {
        out.tool_calls.clear();
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct SlowChunks {
        chunks: Vec<Vec<u8>>,
        index: usize,
        delay: Duration,
    }

    impl Read for SlowChunks {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.index >= self.chunks.len() {
                return Ok(0);
            }
            std::thread::sleep(self.delay);
            let chunk = &self.chunks[self.index];
            self.index += 1;
            let n = chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&chunk[..n]);
            Ok(n)
        }
    }

    fn test_sse(data: &str) -> Result<ChatOut, String> {
        read_sse(Box::new(std::io::Cursor::new(data.as_bytes().to_vec())),
            &AtomicBool::new(false), &mut NullSink)
    }

    #[test]
    fn interrupted_streams_cannot_create_empty_tool_calls() {
        let head = r#"data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"run","arguments":""}}]}}]}"#;
        assert!(test_sse(head).is_err());
        assert!(test_sse(&format!("{head}\ndata: [DONE]\n")).is_err());
        assert!(test_sse("data: {\"choices\":[").is_err());
        let length = r#"data: {"choices":[{"finish_reason":"length"}]}"#;
        let out = test_sse(&format!("{head}\n{length}\ndata: [DONE]\n")).unwrap();
        assert!(out.tool_calls.is_empty());
        for raw in ["", "{", "   "] {
            let call = ToolCall { id: "i".into(), name: "run".into(), raw_args: raw.into() };
            assert!(call.parse_args().is_err());
        }
    }

    #[test]
    fn stop_interrupts_a_blocked_read_without_waiting_for_eof() {
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let cancel = stop.clone();
        let reader = SlowChunks {
            chunks: vec![b"data: [DONE]\n".to_vec()], index: 0,
            delay: Duration::from_secs(2),
        };
        let start = Instant::now();
        let signal = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(60));
            cancel.store(true, Ordering::Relaxed);
        });
        let out = read_sse(Box::new(reader), &stop, &mut NullSink).unwrap();
        signal.join().unwrap();
        assert!(out.stopped && out.tool_calls.is_empty());
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(chat_body(&stop, false, || panic!("request after stop")).unwrap().is_none());
    }

    #[test]
    fn deepseek_usage_keeps_reported_hit_and_miss() {
        let u = usage_from(&json!({
            "prompt_tokens": 1000,
            "completion_tokens": 20,
            "total_tokens": 1020,
            "prompt_cache_hit_tokens": 900,
            "prompt_cache_miss_tokens": 100
        }));
        assert_eq!(u.prompt_tokens, 1000);
        assert_eq!(u.cache_hit_tokens, 900);
        assert_eq!(u.cache_miss_tokens, 100);
        assert_eq!(u.cache_hit_tokens + u.cache_miss_tokens, u.prompt_tokens);
    }

    #[test]
    fn openai_cached_tokens_are_used_as_hit() {
        let u = usage_from(&json!({
            "prompt_tokens": 800,
            "completion_tokens": 10,
            "total_tokens": 810,
            "prompt_tokens_details": { "cached_tokens": 640 }
        }));
        assert_eq!(u.cache_hit_tokens, 640);
        assert_eq!(u.cache_miss_tokens, 160);
        assert_eq!(u.cache_hit_tokens + u.cache_miss_tokens, u.prompt_tokens);
    }

    #[test]
    fn plain_response_keeps_model_metadata() {
        let out = parse_plain(
            &json!({
                "id": "chatcmpl-test",
                "model": "deepseek-flash",
                "system_fingerprint": "fp_backend",
                "choices": [{ "message": { "content": "ok" } }],
                "usage": { "prompt_tokens": 3, "completion_tokens": 1, "total_tokens": 4 }
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(out.response_model, "deepseek-flash");
        assert_eq!(out.response_id, "chatcmpl-test");
        assert_eq!(out.system_fingerprint, "fp_backend");
    }

    #[test]
    fn reasoning_effort_is_omitted_by_default_and_sent_when_selected() {
        let mut provider: Provider = serde_json::from_value(json!({
            "id": "p", "name": "p", "endpoint": "https://api.example.com/v1", "model": "m"
        }))
        .unwrap();
        let msgs = vec![json!({"role": "user", "content": "hi"})];
        let body = openai_body(&provider, &msgs, &[]);
        assert!(body.get("reasoning_effort").is_none());
        assert_eq!(
            body["max_tokens"],
            crate::agent::store::MAX_OUTPUT_TOKENS.min(32_768)
        );

        provider.reasoning_effort = "high".into();
        let body = openai_body(&provider, &msgs, &[]);
        assert_eq!(body["reasoning_effort"], "high");
    }

    #[test]
    fn tool_call_deltas_extend_the_visible_generation_window() {
        let chunks = vec![
            br#"data: {"choices":[{"delta":{"content":"ok"}}]}

"#
            .to_vec(),
            br#"data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"run","arguments":"{\"path\":\"a\"}"}}]}}]}

"#
            .to_vec(),
            b"data: [DONE]\n\n".to_vec(),
        ];
        let mut sink = NullSink;
        let out = read_sse(
            Box::new(SlowChunks {
                chunks,
                index: 0,
                delay: Duration::from_millis(100),
            }),
            &AtomicBool::new(false),
            &mut sink,
        )
        .unwrap();
        assert_eq!(out.content, "ok");
        assert_eq!(out.tool_calls.len(), 1);
        assert!(out.gen_ms >= 80, "tool-call stream time was not counted");
    }
}
