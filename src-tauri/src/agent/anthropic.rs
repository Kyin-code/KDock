//! Anthropic Messages API（`/v1/messages`）——给 `kind = "anthropic"` 的供应商用。
//!
//! 为什么要单独一套：请求/响应形状和 OpenAI 完全不同 ——
//!   * 系统提示是**顶层 `system` 字段**，不是一条 message
//!   * 内容都是 **content block**（`text` / `tool_use` / `tool_result` / `thinking`）
//!   * 工具定义是 `{name, description, input_schema}`（不是 `{type:"function",function:{…}}`）
//!   * 鉴权头是 `x-api-key`，还要带 `anthropic-version`
//!   * 流式是 `event: xxx` + `data: {...}`，增量类型在 `delta.type` 里
//!
//! 上层（会话事件）仍然用 OpenAI 那套 messages 组装，这里负责**翻译过去**再翻译回来，
//! 所以 ToolCall / ChatOut / Usage 这些结构两边共用。

use std::collections::HashMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{json, Value};

use super::llm::{ChatOut, ChatSink, StreamClock, ToolCall, Usage};
use super::store::Provider;

/// 把用户的 base_url 拼成 Messages 端点。
/// 认这几种写法：`https://api.deepseek.com/anthropic`（DeepSeek 的 Anthropic 兼容口）、
/// `https://api.anthropic.com`、以及直接给了 `/v1/messages` 的。
pub fn messages_url(endpoint: &str) -> String {
    let base = endpoint.trim().trim_end_matches('/');
    if base.ends_with("/messages") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    }
}

/// OpenAI 风格 tools -> Anthropic 风格 tools
fn to_anthropic_tools(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(json!({
                "name": f.get("name")?.as_str()?,
                "description": f.get("description").and_then(|d| d.as_str()).unwrap_or(""),
                "input_schema": f.get("parameters").cloned()
                    .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
            }))
        })
        .collect()
}

/// OpenAI 风格 messages -> (system, Anthropic messages)
///
/// 两条硬规矩：
///   * `tool_result` 必须放在 **user** 角色里，而且同一轮的多个结果要**合并进同一条** user 消息；
///   * `reasoning_content` 不回传（Anthropic 的 thinking block 需要签名，跨轮带回去会 400）。
pub fn to_anthropic_messages(messages: &[Value]) -> (String, Vec<Value>) {
    let mut system = String::new();
    let mut out: Vec<Value> = Vec::new();
    let push_blocks = |out: &mut Vec<Value>, role: &str, mut blocks: Vec<Value>| {
        if blocks.is_empty() {
            return;
        }
        if let Some(last) = out.last_mut() {
            if last.get("role").and_then(|r| r.as_str()) == Some(role) {
                if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                    arr.append(&mut blocks);
                    return;
                }
            }
        }
        out.push(json!({ "role": role, "content": blocks }));
    };
    for m in messages {
        match m.get("role").and_then(|r| r.as_str()).unwrap_or("") {
            "system" => {
                let t = m
                    .get("content")
                    .and_then(|c| c.as_str())
                    .unwrap_or("")
                    .trim();
                if !t.is_empty() {
                    if !system.is_empty() {
                        system.push_str("\n\n");
                    }
                    system.push_str(t);
                }
            }
            "user" => {
                if let Some(parts) = m["content"].as_array() {
                    let blocks = parts.iter().filter_map(super::materials::anthropic_block).collect();
                    push_blocks(&mut out, "user", blocks);
                    continue;
                }
                let t = m.get("content").and_then(|c| c.as_str()).unwrap_or("");
                if !t.is_empty() {
                    push_blocks(&mut out, "user", vec![json!({ "type": "text", "text": t })]);
                }
            }
            "assistant" => {
                let mut blocks: Vec<Value> = Vec::new();
                if let Some(t) = m.get("content").and_then(|c| c.as_str()) {
                    if !t.trim().is_empty() {
                        blocks.push(json!({ "type": "text", "text": t }));
                    }
                }
                if let Some(calls) = m.get("tool_calls").and_then(|c| c.as_array()) {
                    for c in calls {
                        let f = c.get("function").cloned().unwrap_or_else(|| json!({}));
                        let name = f.get("name").and_then(|n| n.as_str()).unwrap_or("").trim();
                        if name.is_empty() {
                            continue;
                        }
                        let raw = f.get("arguments").and_then(|a| a.as_str()).unwrap_or("{}");
                        let input = serde_json::from_str::<Value>(raw)
                            .ok()
                            .filter(|v| v.is_object())
                            .unwrap_or_else(|| json!({}));
                        blocks.push(json!({
                            "type": "tool_use",
                            "id": c.get("id").and_then(|i| i.as_str()).unwrap_or("call"),
                            "name": name,
                            "input": input,
                        }));
                    }
                }
                if blocks.is_empty() {
                    continue; // 空 assistant（有些轮次只有思考）没有意义，跳过
                }
                push_blocks(&mut out, "assistant", blocks);
            }
            "tool" => {
                let text = m.get("content").and_then(|c| c.as_str()).unwrap_or("");
                let content_text = if text.is_empty() { "(empty)" } else { text };
                let block = json!({
                    "type": "tool_result",
                    "tool_use_id": m.get("tool_call_id").and_then(|i| i.as_str()).unwrap_or(""),
                    "content": [{ "type": "text", "text": content_text }],
                });
                push_blocks(&mut out, "user", vec![block]);
            }
            _ => {}
        }
    }
    // Anthropic Messages API strictly requires the first message to be role "user".
    while out
        .first()
        .and_then(|m| m.get("role"))
        .and_then(|r| r.as_str())
        == Some("assistant")
    {
        out.remove(0);
    }
    (system, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Sink(String, String);
    impl ChatSink for Sink {
        fn reasoning(&mut self, text: &str) { self.0.push_str(text); }
        fn delta(&mut self, text: &str) { self.1.push_str(text); }
    }

    #[test]
    fn plain_fallback_emits_reasoning_and_content_once() {
        let mut sink = Sink::default();
        let body = json!({"content":[{"type":"thinking","thinking":"r"},{"type":"text","text":"ok"}]});
        plain_with_sink(&body.to_string(), &mut sink).unwrap();
        assert_eq!(sink.0, "r");
        assert_eq!(sink.1, "ok");
    }

    fn sse(data: &str) -> Result<ChatOut, String> {
        read_sse(Box::new(std::io::Cursor::new(data.as_bytes().to_vec())),
            &AtomicBool::new(false), &mut Sink::default())
    }

    #[test]
    fn partial_usage_preserves_input_and_requires_a_final_event() {
        let raw = r#"data: {"type":"message_start","message":{"usage":{"input_tokens":5,"cache_creation_input_tokens":3,"cache_read_input_tokens":7}}}
data: {"type":"message_delta","usage":{"input_tokens":0,"output_tokens":4}}
"#;
        assert!(sse(raw).is_err());
        let out = sse(&format!("{raw}data: {{\"type\":\"message_stop\"}}\n")).unwrap();
        assert_eq!(out.usage.prompt_tokens, 15);
        assert_eq!(out.usage.total_tokens, 19);
        assert_eq!(out.usage.cache_hit_tokens, 7);
        assert_eq!(out.usage.cache_miss_tokens, 8);
    }

    #[test]
    fn tool_calls_need_a_closed_block_and_arguments() {
        let start = r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"run","input":{}}}"#;
        let end = r#"data: {"type":"message_stop"}"#;
        let close = r#"data: {"type":"content_block_stop","index":0}"#;
        assert!(sse(&format!("{start}\n{end}\n")).is_err());
        let out = sse(&format!("{start}\n{close}\n{end}\n")).unwrap();
        assert_eq!(out.tool_calls[0].parse_args().unwrap(), json!({}));
    }

    /// Anthropic 不做隐式缓存：system / tools / 倒数第二条消息必须都打了 cache_control，
    /// 否则每轮都是全价重算（这是"缓存命中率"最直接的开关）。
    #[test]
    fn cache_breaks_are_marked() {
        let provider: crate::agent::store::Provider = serde_json::from_value(json!({
            "id": "t", "name": "t", "endpoint": "https://example.invalid", "model": "claude-x",
            "supports_tools": true,
        }))
        .unwrap();
        let messages = vec![
            json!({"role": "system", "content": "你是助手"}),
            json!({"role": "user", "content": "第一句"}),
            json!({"role": "assistant", "content": "第一句的回复"}),
            json!({"role": "user", "content": "第二句"}),
        ];
        // 传进去的是 OpenAI 风格（和真实调用一致），内部会转成 Anthropic 的 input_schema
        let tools = vec![json!({
            "type": "function",
            "function": {"name": "t1", "description": "d", "parameters": {"type": "object", "properties": {}}}
        })];
        let body = request_body(&provider, &messages, &tools, false);

        assert_eq!(
            body["system"][0]["cache_control"]["type"], "ephemeral",
            "system 没打缓存点"
        );
        assert_eq!(
            body["tools"][0]["cache_control"]["type"], "ephemeral",
            "tools 没打缓存点"
        );
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3, "system 应该被抽到顶层了");
        assert_eq!(
            msgs[1]["content"][0]["cache_control"]["type"], "ephemeral",
            "历史尾巴没打缓存点"
        );
    }

    #[test]
    fn usage_counts_cache_creation_and_read_as_input() {
        let u = usage_from(&json!({
            "input_tokens": 120,
            "output_tokens": 30,
            "cache_read_input_tokens": 8000,
            "cache_creation_input_tokens": 500
        }));
        assert_eq!(u.prompt_tokens, 8620, "input_tokens 不包含缓存读写");
        assert_eq!(u.cache_hit_tokens, 8000);
        assert_eq!(u.cache_miss_tokens, 620);
        assert_eq!(u.cache_hit_tokens + u.cache_miss_tokens, u.prompt_tokens);
        assert_eq!(u.completion_tokens, 30);
    }

    #[test]
    fn thinking_effort_maps_to_anthropic_budget() {
        let mut provider: crate::agent::store::Provider = serde_json::from_value(json!({
            "id": "t", "name": "t", "endpoint": "https://example.invalid",
            "model": "claude-x", "reserve_output": 8192, "reasoning_effort": "high"
        }))
        .unwrap();
        let body = request_body(&provider, &[json!({"role": "user", "content": "hi"})], &[], false);
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["max_tokens"], 8_192);
        assert_eq!(body["thinking"]["budget_tokens"], 7168);
        assert_eq!(body["temperature"], 1.0);

        provider.reasoning_effort = "none".into();
        let body = request_body(&provider, &[json!({"role": "user", "content": "hi"})], &[], false);
        assert!(body.get("thinking").is_none());

        provider.reasoning_effort = "high".into();
        provider.max_output_tokens = crate::agent::store::MIN_OUTPUT_TOKENS;
        let body = request_body(&provider, &[json!({"role": "user", "content": "hi"})], &[], false);
        assert_eq!(body["max_tokens"], crate::agent::store::MIN_OUTPUT_TOKENS);
        assert!(
            body.get("thinking").is_none(),
            "thinking budget must remain below max_tokens"
        );
    }
}

pub fn request_body(
    provider: &Provider,
    messages: &[Value],
    tools: &[Value],
    stream: bool,
) -> Value {
    let (system, msgs) = to_anthropic_messages(messages);
    let max_tokens = if provider.max_output_tokens > 0 {
        provider.max_output_tokens
    } else {
        4096
    };
    let mut body = json!({
        "model": provider.model,
        "max_tokens": max_tokens,
        "temperature": provider.temperature,
        "messages": msgs,
        "stream": stream,
    });
    if let Some(budget) = provider.anthropic_thinking_budget() {
        body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
        // Anthropic 的 extended thinking 要求 temperature=1（或不传）。
        body["temperature"] = json!(1.0);
    }
    // ── 前缀缓存（prompt caching）────────────────────────────────────────
    // Anthropic 不做隐式缓存：**不打 cache_control 命中率就是 0**。所以这里显式打点，而且只打在
    // "每次都一样"的地方：system（人设 + 技能索引 + AGENTS.md）、最后一个工具定义、以及最后一条
    // 消息之前的那个位置 —— 这样下一轮请求的这段前缀就能整段命中，只有新长出来的尾巴要重新算。
    // 破掉的常见原因（改这些会让整段前缀失效）：技能/常驻技能清单变化、MCP 工具清单刷新、工作区切换。
    if !system.trim().is_empty() {
        body["system"] = json!([{
            "type": "text",
            "text": system,
            "cache_control": { "type": "ephemeral" }
        }]);
    }
    if provider.supports_tools {
        let mut t = to_anthropic_tools(tools);
        if let Some(last) = t.last_mut() {
            // 工具定义整体是稳定前缀，打在最后一个上就等于把整段 tools 都缓存了
            if let Some(obj) = last.as_object_mut() {
                obj.insert("cache_control".into(), json!({ "type": "ephemeral" }));
            }
        }
        if !t.is_empty() {
            body["tools"] = json!(t);
        }
    }
    // 最后一条消息之前的最后一个内容块：把对话历史也纳入缓存（每轮只新增尾巴）
    if let Some(msgs) = body["messages"].as_array_mut() {
        if let Some(prev) = msgs.len().checked_sub(1).and_then(|n| n.checked_sub(1)) {
            mark_cache_tail(&mut msgs[prev]);
        }
    }
    body
}

/// 给一条消息的最后一个内容块打缓存点（content 是字符串时先包成 block 数组）。
fn mark_cache_tail(msg: &mut Value) {
    let Some(obj) = msg.as_object_mut() else {
        return;
    };
    match obj.get_mut("content") {
        Some(Value::String(s)) => {
            let text = std::mem::take(s);
            obj.insert(
                "content".into(),
                json!([{ "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }]),
            );
        }
        Some(Value::Array(arr)) => {
            if let Some(last) = arr.last_mut().and_then(|v| v.as_object_mut()) {
                last.insert("cache_control".into(), json!({ "type": "ephemeral" }));
            }
        }
        _ => {}
    }
}

fn usage_from(u: &Value) -> Usage {
    let num = |k: &str| u.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    // Anthropic 的 input_tokens **不包含**缓存读/写部分：
    //   total input = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
    // 之前把 input_tokens 当 prompt、再减掉 hit/created，会把命中率算成 100%
    // 或者把输入总量算小一半。
    let fresh = num("input_tokens");
    let completion = num("output_tokens");
    let hit = num("cache_read_input_tokens");
    let created = num("cache_creation_input_tokens");
    let prompt = fresh.saturating_add(hit).saturating_add(created);
    Usage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt.saturating_add(completion),
        cache_hit_tokens: hit,
        // 没命中缓存 = 全新输入 + 为建立缓存付出的写入
        cache_miss_tokens: fresh.saturating_add(created),
    }
}

/// 一次请求（流式/非流式都走这里）；返回值第二个元素是"值不值得重试"
pub fn chat_once(
    provider: &Provider,
    api_key: &str,
    messages: &[Value],
    tools: &[Value],
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, (String, bool)> {
    let url = messages_url(&provider.endpoint);
    let stream = provider.supports_stream;
    let payload = request_body(provider, messages, tools, stream).to_string();
    let req = ureq::post(&url)
        .set("Content-Type", "application/json")
        .set("x-api-key", api_key.trim())
        .set("anthropic-version", "2023-06-01")
        .set(
            "Accept",
            if stream {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .timeout(Duration::from_secs(300));
    use super::llm::{chat_body, ChatBody};
    let response = chat_body(stop, stream, move || req.send_string(&payload).map_err(|e| {
        // Keep documents and base64 image blocks out of diagnostic files.
        let (msg, retry) = match e {
            ureq::Error::Status(code, r) => {
                let body = r.into_string().unwrap_or_default();
                let brief: String = body.chars().take(600).collect();
                (
                    format!("模型返回 HTTP {}：{}", code, brief.trim()),
                    code == 429 || (500..600).contains(&code),
                )
            }
            other => (format!("连 {} 失败: {}", url, other), true),
        };
        (msg, retry)
    }))?;
    match response {
        None => Ok(ChatOut { stopped: true, ..Default::default() }),
        Some(ChatBody::Stream(resp)) => read_sse(resp.into_reader(), stop, sink).map_err(|e| (e, true)),
        Some(ChatBody::Plain(text)) => plain_with_sink(&text, sink).map_err(|e| (e, false)),
    }
}

fn plain_with_sink(text: &str, sink: &mut dyn ChatSink) -> Result<ChatOut, String> {
    let out = parse_plain(text)?;
    if !out.reasoning.is_empty() { sink.reasoning(&out.reasoning); }
    if !out.content.is_empty() { sink.delta(&out.content); }
    Ok(out)
}

fn parse_plain(text: &str) -> Result<ChatOut, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("响应不是 JSON: {e}"))?;
    if let Some(err) = v.get("error") {
        return Err(format!("模型报错: {err}"));
    }
    let mut out = ChatOut::default();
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
    if let Some(arr) = v.get("content").and_then(|c| c.as_array()) {
        for (i, b) in arr.iter().enumerate() {
            match b.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                "text" => out
                    .content
                    .push_str(b.get("text").and_then(|t| t.as_str()).unwrap_or("")),
                "thinking" => out
                    .reasoning
                    .push_str(b.get("thinking").and_then(|t| t.as_str()).unwrap_or("")),
                "tool_use" => {
                    let id = b
                        .get("id")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let name = b
                        .get("name")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let args = b.get("input").filter(|v| v.is_object())
                        .ok_or("模型未返回完整工具参数")?;
                    if !name.is_empty() {
                        out.tool_calls.push(ToolCall {
                            id: if id.is_empty() {
                                format!("call_{i}")
                            } else {
                                id
                            },
                            name,
                            raw_args: args.to_string(),
                        });
                    }
                }
                _ => {}
            }
        }
    }
    if let Some(r) = v.get("stop_reason").and_then(|x| x.as_str()) {
        out.finish = r.to_string();
    }
    if let Some(u) = v.get("usage") {
        out.usage = usage_from(u);
    }
    if out.finish == "max_tokens" { out.tool_calls.clear(); }
    Ok(out)
}

fn read_sse(
    reader: Box<dyn Read + Send + Sync + 'static>,
    stop: &AtomicBool,
    sink: &mut dyn ChatSink,
) -> Result<ChatOut, String> {
    let mut out = ChatOut::default();
    let mut clock = StreamClock::new();
    // block index -> tool_calls 下标
    let mut tool_slot: HashMap<usize, (usize, bool)> = HashMap::new();
    let lines = super::llm::StreamLines::new(reader)?;
    let mut counts = json!({});
    loop {
        let Some(line) = lines.next(stop)? else {
            if stop.load(Ordering::Relaxed) {
                out.stopped = true;
                out.tool_calls.clear();
                break;
            }
            return Err("模型响应流提前结束，未收到 message_stop".into());
        };
        let trimmed = line.trim();
        // 只吃 data: 行；`event:` / 空行 / ping 都跳过
        let Some(payload) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let payload = payload.trim();
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let ev = serde_json::from_str::<Value>(payload)
            .map_err(|e| format!("模型响应流数据不完整：{e}"))?;
        match ev.get("type").and_then(|t| t.as_str()).unwrap_or("") {
            "error" => {
                let msg = ev
                    .get("error")
                    .map(|e| e.to_string())
                    .unwrap_or_else(|| ev.to_string());
                return Err(format!("模型报错: {msg}"));
            }
            "message_start" => {
                if let Some(m) = ev.get("message") {
                    if let Some(u) = m.get("usage") {
                    counts = u.as_object().cloned().map(Value::Object).unwrap_or_else(|| json!({}));
                    out.usage = usage_from(&counts);
                    }
                    if let Some(model) = m.get("model").and_then(|x| x.as_str()) {
                        out.response_model = model.to_string();
                    }
                    if let Some(id) = m.get("id").and_then(|x| x.as_str()) {
                        out.response_id = id.to_string();
                    }
                }
            }
            "content_block_start" => {
                let idx = ev.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                let cb = ev
                    .get("content_block")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match cb.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "tool_use" => {
                        let id = cb
                            .get("id")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let name = cb
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let start_args = &cb["input"];
                        let empty_object = start_args.as_object().is_some_and(|o| o.is_empty());
                        let has_start_args = start_args.is_object() && !empty_object;
                        if tool_slot.insert(idx, (out.tool_calls.len(), empty_object)).is_some() {
                            return Err("重复的工具参数块".into());
                        }
                        out.tool_calls.push(ToolCall {
                            id: if id.is_empty() {
                                format!("call_{idx}")
                            } else {
                                id
                            },
                            name,
                            // input 可能先到一部分（空对象），后面的 input_json_delta 再补
                            raw_args: if has_start_args { start_args.to_string() } else { String::new() },
                        });
                        if has_start_args {
                            clock.mark();
                        }
                    }
                    "text" => {
                        if let Some(t) = cb.get("text").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.content.push_str(t);
                                clock.mark();
                                sink.delta(t);
                            }
                        }
                    }
                    "thinking" => {
                        if let Some(t) = cb.get("thinking").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.reasoning.push_str(t);
                                clock.mark();
                                sink.reasoning(t);
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_delta" => {
                let idx = ev.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                let d = ev.get("delta").cloned().unwrap_or_else(|| json!({}));
                match d.get("type").and_then(|t| t.as_str()).unwrap_or("") {
                    "text_delta" => {
                        if let Some(t) = d.get("text").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.content.push_str(t);
                                clock.mark();
                                sink.delta(t);
                            }
                        }
                    }
                    "thinking_delta" => {
                        if let Some(t) = d.get("thinking").and_then(|x| x.as_str()) {
                            if !t.is_empty() {
                                out.reasoning.push_str(t);
                                clock.mark();
                                sink.reasoning(t);
                            }
                        }
                    }
                    "input_json_delta" => {
                        if let (Some(p), Some(&(slot, _))) = (
                            d.get("partial_json").and_then(|x| x.as_str()),
                            tool_slot.get(&idx),
                        ) {
                            if let Some(tc) = out.tool_calls.get_mut(slot) {
                                tc.raw_args.push_str(p);
                                if !p.is_empty() {
                                    clock.mark();
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            "content_block_stop" => {
                if let Some(idx) = ev["index"].as_u64() {
                    if let Some((slot, empty_object)) = tool_slot.remove(&(idx as usize)) {
                        let tc = &mut out.tool_calls[slot];
                        if tc.raw_args.is_empty() && empty_object {
                            // Anthropic explicitly closed a zero-input block.
                            tc.raw_args = "{}".into();
                        }
                    }
                }
            }
            "message_delta" => {
                if let Some(r) = ev
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(|x| x.as_str())
                {
                    out.finish = r.to_string();
                }
                if let Some(u) = ev.get("usage") {
                    for key in ["input_tokens", "output_tokens", "cache_read_input_tokens",
                                "cache_creation_input_tokens"] {
                        // Anthropic usage snapshots are cumulative, not additive.
                        if let Some(n) = u[key].as_u64() {
                            counts[key] = json!(n.max(counts[key].as_u64().unwrap_or(0)));
                        }
                    }
                    out.usage = usage_from(&counts);
                }
            }
            "message_stop" => break,
            _ => {}
        }
    }
    if out.finish == "max_tokens" || out.stopped {
        out.tool_calls.clear();
    } else if !tool_slot.is_empty() {
        return Err("模型流中工具参数块尚未完成".into());
    } else {
        for call in &out.tool_calls { call.parse_args()?; }
    }
    clock.finish(&mut out);
    Ok(out)
}
