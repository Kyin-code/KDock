//! Final model-context boundary for successful and failed calls.
use super::{
    llm, logic_report, take_head_tokens, take_signal_lines, take_tail_tokens, tool_result_budget,
};
use serde_json::{json, Value};
use std::borrow::Cow;

fn clean<'a>(tool: &str, text: &'a str) -> Cow<'a, str> {
    if !matches!(
        tool,
        "port_read" | "link_read" | "terminal_read" | "terminal_start" | "ssh_run" | "flash"
    ) || !text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
    {
        return Cow::Borrowed(text);
    }
    let mut buf = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' if chars.peek() == Some(&'[') => {
                chars.next();
                while chars
                    .peek()
                    .is_some_and(|c| ('\u{20}'..='\u{3f}').contains(c))
                {
                    chars.next();
                }
                if chars.peek().is_some_and(|c| ('@'..='~').contains(c)) {
                    chars.next();
                }
            }
            '\r' | '\n' | '\t' => buf.push(c),
            c if c.is_control() => {}
            _ => buf.push(c),
        }
    }
    Cow::Owned(buf)
}

fn summary(tool: &str, text: &str, limit: usize, saved: Option<&str>) -> Option<String> {
    if tool == "la_read" {
        if let Some(report) = logic_report(text, saved, limit) {
            if llm::estimate_tokens(&report) <= limit {
                return Some(report);
            }
        }
    }
    if !matches!(
        tool,
        "la_read"
            | "la_state"
            | "la_decoders"
            | "runtime_graph_query"
            | "scope_waveform"
            | "wave_inspect"
            | "browser_snapshot"
            | "port_state"
    ) {
        return None;
    }
    let v: Value = serde_json::from_str(text).ok()?;
    let mut result = json!({"truncated":true,"output_read":saved});
    if let Some(array) = v.as_array() {
        result["count"] = json!(array.len());
    }
    if let Some(obj) = v.as_object() {
        for (name, field) in obj {
            if matches!(name.as_str(), "truncated" | "output_read") || name.len() > 96 {
                continue;
            }
            let value = match field {
                Value::Array(a) => json!({"count":a.len()}),
                Value::Object(_) => continue,
                Value::String(s) if s.len() > 384 => continue,
                _ => field.clone(),
            };
            result[name] = value;
            if llm::estimate_tokens(&result.to_string()) > limit {
                result.as_object_mut()?.remove(name);
                break;
            }
        }
    }
    let encoded = result.to_string();
    (llm::estimate_tokens(&encoded) <= limit).then_some(encoded)
}

pub(super) fn render(
    tool: &str,
    text: &str,
    context: usize,
    save: impl FnOnce(&str) -> Option<String>,
) -> String {
    let cfg = tool_result_budget(tool, context);
    let clean = clean(tool, text);
    if llm::estimate_tokens(&clean) <= cfg.tokens {
        return clean.into_owned();
    }
    if tool == "output_read" {
        // Successful pages already include their exact nextOffset and fit the
        // smallest context. Bound a diagnostic without generating another file.
        return take_head_tokens(&clean, cfg.tokens);
    }
    let saved = save(text);
    let name = saved
        .as_deref()
        .and_then(|p| std::path::Path::new(p).file_name()?.to_str());
    if let Some(json) = summary(tool, &clean, cfg.tokens, name) {
        return json;
    }
    // Reserve space for the recovery hint and high-value diagnostics before
    // taking head/tail slices. The hint itself counts against the same budget.
    let marker = match name {
        Some(p) => format!("\n… 已截断，全文用 output_read 分页读取 {p} …\n"),
        None => "\n… 已截断，全文未保存 …\n".into(),
    };
    let remaining = cfg.tokens.saturating_sub(llm::estimate_tokens(&marker));
    let signals = if cfg.error_lines {
        take_signal_lines(&clean, remaining / 4)
    } else {
        String::new()
    };
    let signals = if signals.is_empty() {
        signals
    } else {
        format!("{signals}\n")
    };
    let available = remaining.saturating_sub(llm::estimate_tokens(&signals));
    let front = available * cfg.head_pct / 100;
    let head = take_head_tokens(&clean, front);
    let tail = take_tail_tokens(&clean, available - front);
    take_head_tokens(&format!("{head}{marker}{signals}{tail}"), cfg.tokens)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn all_internal_results_include_markers_inside_the_budget() {
        let text = format!(
            "{}\r\nCRC mismatch\r\n{}",
            "连线😀".repeat(1800),
            "tail".repeat(10000)
        );
        for name in [
            "port_read",
            "link_read",
            "la_read",
            "workspace_read",
            "document_read",
            "web_fetch",
            "browser_read",
            "scope_waveform",
            "tool_batch",
            "other",
        ] {
            let rendered = render(name, &text, 8000, |raw| {
                assert_eq!(raw, text);
                Some("result.txt".into())
            });
            assert!(
                llm::estimate_tokens(&rendered) <= tool_result_budget(name, 8000).tokens,
                "{name}"
            );
            assert!(rendered.contains("result.txt"));
            if matches!(name, "link_read" | "port_read") {
                assert!(rendered.contains("CRC mismatch"));
            }
        }
        assert_eq!(
            render("link_read", "\x1b[31m设备\x1b[0m\0", 8000, |_| panic!()),
            "设备"
        );
        assert_eq!(
            render("workspace_read", "\x1b[31m", 8000, |_| panic!()),
            "\x1b[31m"
        );
    }

    #[test]
    fn reading_an_output_never_spills_another_copy() {
        let page = render("output_read", &"🙂".repeat(5000), 8000, |_| panic!());
        assert!(llm::estimate_tokens(&page) <= tool_result_budget("output_read", 8000).tokens);
    }

    #[test]
    fn oversized_logic_metadata_does_not_bypass_the_budget() {
        let text =
            json!({"解码器":[],"测量":[],"采样率":500000,"附件":"x".repeat(50000)}).to_string();
        let reply = render("la_read", &text, 8000, |_| Some("trace.txt".into()));
        assert!(llm::estimate_tokens(&reply) <= tool_result_budget("la_read", 8000).tokens);
        let valid: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(valid["采样率"], 500000);
        assert_eq!(valid["output_read"], "trace.txt");
        assert!(valid.get("附件").is_none());
    }
}
