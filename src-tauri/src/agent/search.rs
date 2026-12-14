//! Search local conversations on a blocking worker. Only return bounded
//! excerpts of visible messages, never tool arguments or private reasoning.
use super::store::{self, Event};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicU64, Ordering};

static GENERATION: AtomicU64 = AtomicU64::new(0);
const PAGE: usize = 50;

fn excerpt(text: &str, terms: &[String]) -> Option<String> {
    let folded = text.to_lowercase();
    let mut first = folded.len();
    for term in terms {
        first = first.min(folded.find(term)?);
    }
    // Case folding can change UTF-8 length, so do not slice text with a folded offset.
    let start = text
        .chars()
        .scan(0, |pos, ch| {
            *pos += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
            Some(*pos)
        })
        .take_while(|pos| *pos <= first)
        .count()
        .saturating_sub(52);
    let mut chars = text.chars().skip(start);
    let mut out: String = chars.by_ref().take(240).collect();
    if start > 0 {
        out.insert(0, '…');
    }
    if chars.next().is_some() {
        out.push('…');
    }
    Some(out)
}

fn messages(reader: impl BufRead) -> impl Iterator<Item = (usize, &'static str, String, i64)> {
    // Number valid events exactly as session_read does, including hidden events.
    reader
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Event>(&line).ok())
        .enumerate()
        .filter_map(|(index, event)| match event {
            Event::User { text, ts } => Some((index, "user", text, ts)),
            Event::Assistant { text, ts, .. } => Some((index, "assistant", text, ts)),
            _ => None,
        })
}

#[tauri::command]
pub async fn agent_search_messages(
    app: tauri::AppHandle,
    terms: Vec<String>,
    offset: usize,
) -> Result<Value, String> {
    if terms.is_empty() || terms.len() > 32 || terms.iter().any(|s| s.is_empty() || s.len() > 1024)
    {
        return Err("Invalid search terms".into());
    }
    let terms: Vec<_> = terms.iter().map(|s| s.to_lowercase()).collect();
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    tauri::async_runtime::spawn_blocking(move || {
        let mut rows = Vec::new();
        let mut skip = offset;
        let mut skipped = 0;
        for session in store::sessions_list(&app) {
            if generation != GENERATION.load(Ordering::Relaxed) {
                break;
            }
            let path = store::session_jsonl(&app, &session.id)?;
            let file = match std::fs::File::open(path) {
                Ok(file) => file,
                Err(e) => {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        skipped += 1;
                    }
                    continue;
                }
            };
            for (index, role, text, ts) in messages(BufReader::new(file)) {
                if generation != GENERATION.load(Ordering::Relaxed) {
                    break;
                }
                let Some(snippet) = excerpt(&text, &terms) else {
                    continue;
                };
                if skip != 0 {
                    skip -= 1;
                    continue;
                }
                if rows.len() == PAGE {
                    return Ok(json!({"rows":rows,"more":true,"skipped":skipped}));
                }
                rows.push(
                    json!({"id":session.id,"title":session.title,"ws":session.ws,
                    "index":index,"role":role,"snippet":snippet,"ts":ts}),
                );
            }
        }
        Ok(json!({"rows":rows,"more":false,"skipped":skipped}))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_unicode_and_all_terms() {
        let msg = format!("{} 温度 UART-A 报警", "İ".repeat(300));
        let s = excerpt(&msg, &["uart-a".into(), "报警".into()]).unwrap();
        assert!(s.starts_with('…') && s.contains("UART-A"));
        assert!(excerpt(&msg, &["报警".into(), "wifi".into()]).is_none());
    }

    #[test]
    fn indices_survive_tools_invalid_rows_and_summaries() {
        let data = r#"{"type":"user","text":"first"}
not json
{"type":"tool_call","id":"tool","name":"test","args":{"secret":"private"}}
{"type":"assistant","text":"second","reasoning":"hidden"}
{"type":"summary","text":"summary","upto":3}"#;
        let rows: Vec<_> = messages(data.as_bytes()).collect();
        assert_eq!(
            rows,
            [
                (0, "user", "first".into(), 0),
                (2, "assistant", "second".into(), 0)
            ]
        );
    }
}
