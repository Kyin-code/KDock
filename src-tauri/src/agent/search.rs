//! Search local conversations on a blocking worker. Only return bounded
//! excerpts of visible messages, never tool arguments or private reasoning.
mod matcher;
use super::store::{self, Event};
use matcher::{Options, Query};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::atomic::{AtomicU64, Ordering};

static GENERATION: AtomicU64 = AtomicU64::new(0);
const PAGE: usize = 50;

pub(crate) fn cancel() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

fn messages(
    reader: impl BufRead,
    stopped: impl Fn() -> bool,
) -> impl Iterator<Item = (usize, &'static str, String, i64)> {
    // Number valid events exactly as session_read does, including hidden events.
    reader
        .lines()
        .take_while(move |_| !stopped())
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Event>(&line).ok())
        .enumerate()
        .filter_map(|(index, event)| match event {
            Event::User { text, ts } => Some((index, "user", text, ts)),
            Event::Assistant { text, ts, .. } => Some((index, "assistant", text, ts)),
            _ => None,
        })
}

fn cancelled_result() -> Value {
    // Discard partial hits: an old search must not replace a newer page.
    json!({"rows":[],"more":false,"skipped":0,"cancelled":true})
}

// A raw pattern can contain significant spaces. Old callers supply terms
// only, including multiple literal terms which must all match.
fn compile(
    terms: Option<Vec<String>>,
    raw: Option<String>,
    options: Options,
) -> Result<Query, String> {
    if options.regex || options.fuzzy {
        if let Some(source) = raw {
            return Query::new(&[source], options);
        }
    }
    Query::new(terms.as_deref().unwrap_or_default(), options)
}

#[tauri::command]
pub async fn agent_search_messages(
    app: tauri::AppHandle,
    terms: Option<Vec<String>>,
    offset: usize,
    query: Option<String>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    fuzzy: Option<bool>,
    regex: Option<bool>,
) -> Result<Value, String> {
    let options = Options {
        case_sensitive: case_sensitive.unwrap_or(false),
        whole_word: whole_word.unwrap_or(false),
        fuzzy: fuzzy.unwrap_or(false),
        regex: regex.unwrap_or(false),
    };
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
    tauri::async_runtime::spawn_blocking(move || {
        let stopped = || generation != GENERATION.load(Ordering::Relaxed);
        if stopped() {
            return Ok(cancelled_result());
        }
        let query = compile(terms, query, options)?;
        if stopped() {
            return Ok(cancelled_result());
        }
        let mut rows = Vec::new();
        let mut skip = offset;
        let mut skipped = 0;
        for session in store::sessions_list(&app) {
            if stopped() {
                return Ok(cancelled_result());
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
            for (index, role, text, ts) in messages(BufReader::new(file), stopped) {
                let Some(hit) = query.excerpt(&text, stopped) else {
                    continue;
                };
                if stopped() {
                    return Ok(cancelled_result());
                }
                if skip != 0 {
                    skip -= 1;
                    continue;
                }
                if rows.len() == PAGE {
                    return Ok(
                        json!({"rows":rows,"more":true,"skipped":skipped,"cancelled":false}),
                    );
                }
                rows.push(
                    json!({"id":session.id,"title":session.title,"ws":session.ws,
                    "index":index,"role":role,"snippet":hit.snippet,"ts":ts,
                    "ranges":hit.ranges,"truncated":hit.truncated}),
                );
            }
        }
        if stopped() {
            return Ok(cancelled_result());
        }
        Ok(json!({"rows":rows,"more":false,"skipped":skipped,"cancelled":false}))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn raw_pattern_preserves_spaces_escapes_and_old_terms() {
        let options = Options {
            regex: true,
            ..Default::default()
        };
        let re = compile(
            Some(vec!["stale".into()]),
            Some(r"UART\s+OK  1".into()),
            options,
        )
        .unwrap();
        assert_eq!(
            re.excerpt("😀UART   OK  1", || false).unwrap().ranges,
            [[2, 14]]
        );
        assert!(re.excerpt("UART OK 1", || false).is_none());
        let old = compile(Some(vec![r"UART\s+OK".into()]), None, options).unwrap();
        assert!(old.excerpt("UART   OK", || false).is_some());
        let fuzzy = compile(
            None,
            Some("U K".into()),
            Options {
                fuzzy: true,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(fuzzy.excerpt("UK", || false).is_none());
        assert!(fuzzy.excerpt("UART OK", || false).is_some());
    }

    #[test]
    fn matches_unicode_and_all_terms() {
        let msg = format!("{} 温度 UART-A 报警", "İ".repeat(300));
        let query =
            |other: &str| Query::new(&["uart-a".into(), other.into()], Options::default()).unwrap();
        let s = query("报警").excerpt(&msg, || false).unwrap();
        assert!(s.snippet.starts_with('…') && s.snippet.contains("UART-A"));
        assert_eq!(s.ranges, [[53, 59], [60, 62]]);
        assert!(query("wifi").excerpt(&msg, || false).is_none());
    }

    #[test]
    fn cancellation_skips_invisible_rows_and_discards_partial_results() {
        let data = format!(
            "{}{}\n",
            "not json\n".repeat(50),
            r#"{"type":"user","text":"hidden"}"#
        );
        let seen = std::cell::Cell::new(0);
        let rows: Vec<_> = messages(data.as_bytes(), || {
            seen.set(seen.get() + 1);
            seen.get() > 3
        })
        .collect();
        assert!(rows.is_empty());
        assert_eq!(seen.get(), 4);
        let result = cancelled_result();
        assert_eq!(result["rows"], json!([]));
        assert_eq!(result["more"], false);
        assert_eq!(result["cancelled"], true);
    }

    #[test]
    fn indices_survive_tools_invalid_rows_and_summaries() {
        let data = r#"{"type":"user","text":"first"}
not json
{"type":"tool_call","id":"tool","name":"test","args":{"secret":"private"}}
{"type":"assistant","text":"second","reasoning":"hidden"}
{"type":"summary","text":"summary","upto":3}"#;
        let rows: Vec<_> = messages(data.as_bytes(), || false).collect();
        assert_eq!(
            rows,
            [
                (0, "user", "first".into(), 0),
                (2, "assistant", "second".into(), 0)
            ]
        );
    }
}
