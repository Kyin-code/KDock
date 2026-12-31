//! 只读文本并排对比引擎（参考 CLion / DSH-agent-compare）：
//! - 行级比对基于 `similar`（Patience/Myers），按上下文折叠成 `Context` 与 `Hunk`；
//! - `mod` 行提供词级（token）行内高亮分段；
//! - 支持忽略时间戳（如 `[17:40:42.280]`）、忽略空白、忽略大小写，同时始终保留原始文本展示。

use serde::Serialize;
use similar::{ChangeTag, DiffOp, TextDiff};

const MAX_INPUT_BYTES: usize = 1024 * 1024;
const MAX_ROWS: usize = 12_000;
const MAX_WORD_LINE_BYTES: usize = 4_096;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffSegment {
    pub text: String,
    pub changed: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffRow {
    pub kind: String,
    pub left_no: Option<usize>,
    pub right_no: Option<usize>,
    pub left_text: Option<String>,
    pub right_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left_segments: Option<Vec<DiffSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub right_segments: Option<Vec<DiffSegment>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum DiffBlock {
    #[serde(rename_all = "camelCase")]
    Context {
        old_start: usize,
        new_start: usize,
        count: usize,
        rows: Vec<DiffRow>,
    },
    #[serde(rename_all = "camelCase")]
    Hunk {
        hunk_index: usize,
        header: String,
        old_start: usize,
        old_lines: usize,
        new_start: usize,
        new_lines: usize,
        rows: Vec<DiffRow>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextDiffResult {
    pub blocks: Vec<DiffBlock>,
    pub added: u64,
    pub deleted: u64,
    pub modified: u64,
    pub hunk_count: usize,
    pub left_lines: usize,
    pub right_lines: usize,
    pub identical: bool,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DiffOptions {
    pub ignore_case: bool,
    pub ignore_whitespace: bool,
    pub ignore_timestamps: bool,
    pub context_lines: usize,
    pub preserve_exact_lines: bool,
}

// Limit before allocating line keys. Keep the full line count for the UI, even
// when only a prefix is compared. A cut inside a multibyte scalar rounds down.
fn split_lines(text: &str, exact: bool) -> (Vec<&str>, usize, bool) {
    if text.is_empty() {
        return (Vec::new(), 0, false);
    }
    let total = text.bytes().filter(|&b| b == b'\n').count()
        + usize::from(exact || !text.ends_with('\n'));
    let cut = text.len() > MAX_INPUT_BYTES;
    let mut end = text.len().min(MAX_INPUT_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let prefix = &text[..end];
    let visible = if cut && prefix.ends_with('\n') {
        &prefix[..prefix.len() - 1]
    } else {
        prefix
    };
    let lines = visible.split('\n').take(total.min(MAX_ROWS))
        .map(|s| s.strip_suffix('\r').unwrap_or(s)).collect();
    (lines, total, cut || total > MAX_ROWS)
}

/// 拆分行首时间戳前缀（例如 `[17:40:42.280] `、`[17:40:42.280 RX] `、`[2026-12-09 17:40:42.280] `、`17:40:42.280 `），
/// 避免误伤 `[main]`、`[SFUD]` 等普通日志标签。
fn split_timestamp_prefix(line: &str) -> (&str, &str) {
    let bytes = line.as_bytes();
    if bytes.first() == Some(&b'[') {
        if let Some(close) = line.find(']') {
            let inner = &line[1..close];
            if looks_like_timestamp_tag(inner) {
                let mut rest_idx = close + 1;
                while rest_idx < bytes.len() && (bytes[rest_idx] == b' ' || bytes[rest_idx] == b'\t')
                {
                    rest_idx += 1;
                }
                return (&line[..rest_idx], &line[rest_idx..]);
            }
        }
    }
    // 兼容裸时间前缀 `HH:MM:SS.mmm `
    if bytes.len() >= 8
        && bytes[0].is_ascii_digit()
        && bytes[1].is_ascii_digit()
        && bytes[2] == b':'
        && bytes[3].is_ascii_digit()
        && bytes[4].is_ascii_digit()
        && bytes[5] == b':'
        && bytes[6].is_ascii_digit()
        && bytes[7].is_ascii_digit()
    {
        let mut end = 8;
        if end < bytes.len() && bytes[end] == b'.' {
            end += 1;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
        }
        if end < bytes.len() && (bytes[end] == b' ' || bytes[end] == b'\t') {
            while end < bytes.len() && (bytes[end] == b' ' || bytes[end] == b'\t') {
                end += 1;
            }
            return (&line[..end], &line[end..]);
        }
    }
    ("", line)
}

fn looks_like_timestamp_tag(inner: &str) -> bool {
    let trimmed = inner.trim();
    if looks_like_timestamp(trimmed) {
        return true;
    }
    for suffix in [" RX", " TX", " SYS"] {
        if let Some(head) = trimmed.strip_suffix(suffix) {
            if looks_like_timestamp(head.trim_end()) {
                return true;
            }
        }
    }
    false
}

fn looks_like_timestamp(inner: &str) -> bool {
    if inner.len() < 5 || inner.len() > 32 {
        return false;
    }
    let mut colons = 0usize;
    let mut digits = 0usize;
    for b in inner.bytes() {
        match b {
            b'0'..=b'9' => digits += 1,
            b':' => colons += 1,
            b'-' | b'/' | b'.' | b' ' | b'T' => {}
            _ => return false,
        }
    }
    colons >= 2 && digits >= 4
}

fn normalize_line(line: &str, opts: DiffOptions) -> String {
    let mut s = if opts.ignore_timestamps {
        split_timestamp_prefix(line).1
    } else {
        line
    };
    let collapsed;
    if opts.ignore_whitespace {
        collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
        s = &collapsed;
    }
    if opts.ignore_case {
        s.to_lowercase()
    } else {
        s.to_string()
    }
}

fn push_segment(target: &mut Vec<DiffSegment>, text: &str, changed: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = target.last_mut() {
        if last.changed == changed {
            last.text.push_str(text);
            return;
        }
    }
    target.push(DiffSegment {
        text: text.to_string(),
        changed,
    });
}

/// 将单行切分为连续词 / 空白 / 标点 token，供词级行内高亮使用。
fn tokenize_words(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut kind: Option<u8> = None;
    for (idx, ch) in s.char_indices() {
        let k = if ch.is_whitespace() {
            1
        } else if ch.is_alphanumeric() || ch == '_' {
            2
        } else {
            3
        };
        if let Some(prev) = kind {
            // 标点逐字拆分，词与空白各自连续成块
            if prev != k || k == 3 {
                out.push(&s[start..idx]);
                start = idx;
                kind = Some(k);
            }
        } else {
            start = idx;
            kind = Some(k);
        }
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

fn normalize_token(tok: &str, opts: DiffOptions) -> String {
    let base = if opts.ignore_whitespace && tok.chars().all(char::is_whitespace) {
        " "
    } else {
        tok
    };
    if opts.ignore_case {
        base.to_lowercase()
    } else {
        base.to_string()
    }
}

fn word_segments(old: &str, new: &str, opts: DiffOptions) -> (Vec<DiffSegment>, Vec<DiffSegment>) {
    if old.len() > MAX_WORD_LINE_BYTES || new.len() > MAX_WORD_LINE_BYTES {
        return (
            vec![DiffSegment {
                text: old.to_string(),
                changed: true,
            }],
            vec![DiffSegment {
                text: new.to_string(),
                changed: true,
            }],
        );
    }

    let mut left = Vec::new();
    let mut right = Vec::new();

    let (old_body, new_body) = if opts.ignore_timestamps {
        let (old_ts, old_rest) = split_timestamp_prefix(old);
        let (new_ts, new_rest) = split_timestamp_prefix(new);
        push_segment(&mut left, old_ts, false);
        push_segment(&mut right, new_ts, false);
        (old_rest, new_rest)
    } else {
        (old, new)
    };

    let old_tokens = tokenize_words(old_body);
    let new_tokens = tokenize_words(new_body);
    let old_keys: Vec<String> = old_tokens
        .iter()
        .map(|t| normalize_token(t, opts))
        .collect();
    let new_keys: Vec<String> = new_tokens
        .iter()
        .map(|t| normalize_token(t, opts))
        .collect();

    let old_refs: Vec<&str> = old_keys.iter().map(String::as_str).collect();
    let new_refs: Vec<&str> = new_keys.iter().map(String::as_str).collect();
    let diff = TextDiff::from_slices(&old_refs, &new_refs);
    for op in diff.ops() {
        for change in diff.iter_changes(op) {
            match change.tag() {
                ChangeTag::Equal => {
                    if let Some(i) = change.old_index() {
                        push_segment(&mut left, old_tokens[i], false);
                    }
                    if let Some(j) = change.new_index() {
                        push_segment(&mut right, new_tokens[j], false);
                    }
                }
                ChangeTag::Delete => {
                    if let Some(i) = change.old_index() {
                        let is_ws =
                            opts.ignore_whitespace && old_tokens[i].chars().all(char::is_whitespace);
                        push_segment(&mut left, old_tokens[i], !is_ws);
                    }
                }
                ChangeTag::Insert => {
                    if let Some(j) = change.new_index() {
                        let is_ws =
                            opts.ignore_whitespace && new_tokens[j].chars().all(char::is_whitespace);
                        push_segment(&mut right, new_tokens[j], !is_ws);
                    }
                }
            }
        }
    }

    if left.is_empty() && !old.is_empty() {
        left.push(DiffSegment {
            text: old.to_string(),
            changed: true,
        });
    }
    if right.is_empty() && !new.is_empty() {
        right.push(DiffSegment {
            text: new.to_string(),
            changed: true,
        });
    }
    (left, right)
}

fn equal_row(old_no: usize, new_no: usize, old_text: &str, new_text: &str) -> DiffRow {
    DiffRow {
        kind: "equal".into(),
        left_no: Some(old_no),
        right_no: Some(new_no),
        left_text: Some(old_text.to_string()),
        right_text: Some(new_text.to_string()),
        left_segments: None,
        right_segments: None,
    }
}

fn delete_row(old_no: usize, text: &str) -> DiffRow {
    DiffRow {
        kind: "del".into(),
        left_no: Some(old_no),
        right_no: None,
        left_text: Some(text.to_string()),
        right_text: None,
        left_segments: None,
        right_segments: None,
    }
}

fn insert_row(new_no: usize, text: &str) -> DiffRow {
    DiffRow {
        kind: "add".into(),
        left_no: None,
        right_no: Some(new_no),
        left_text: None,
        right_text: Some(text.to_string()),
        left_segments: None,
        right_segments: None,
    }
}

fn replace_row(
    old_no: usize,
    new_no: usize,
    old_text: &str,
    new_text: &str,
    opts: DiffOptions,
) -> DiffRow {
    let (left_segments, right_segments) = word_segments(old_text, new_text, opts);
    DiffRow {
        kind: "mod".into(),
        left_no: Some(old_no),
        right_no: Some(new_no),
        left_text: Some(old_text.to_string()),
        right_text: Some(new_text.to_string()),
        left_segments: Some(left_segments),
        right_segments: Some(right_segments),
    }
}

fn group_bounds(group: &[DiffOp]) -> (usize, usize, usize, usize) {
    let first = group.first().expect("non-empty diff group");
    let last = group.last().expect("non-empty diff group");
    (
        first.old_range().start + 1,
        first.new_range().start + 1,
        last.old_range().end + 1,
        last.new_range().end + 1,
    )
}

fn context_block(
    left_orig: &[&str],
    right_orig: &[&str],
    old_start: usize,
    new_start: usize,
    count: usize,
) -> DiffBlock {
    let mut rows = Vec::with_capacity(count);
    for offset in 0..count {
        let oi = old_start - 1 + offset;
        let ni = new_start - 1 + offset;
        if oi >= left_orig.len() || ni >= right_orig.len() {
            break;
        }
        rows.push(equal_row(oi + 1, ni + 1, left_orig[oi], right_orig[ni]));
    }
    DiffBlock::Context {
        old_start,
        new_start,
        count: rows.len(),
        rows,
    }
}

pub fn build_diff(left: &str, right: &str, opts: DiffOptions) -> TextDiffResult {
    let (left_orig, left_lines, left_cut) = split_lines(left, opts.preserve_exact_lines);
    let (right_orig, right_lines, right_cut) = split_lines(right, opts.preserve_exact_lines);

    let left_keys: Vec<String> = left_orig.iter().map(|l| normalize_line(l, opts)).collect();
    let right_keys: Vec<String> = right_orig.iter().map(|l| normalize_line(l, opts)).collect();

    let left_refs: Vec<&str> = left_keys.iter().map(String::as_str).collect();
    let right_refs: Vec<&str> = right_keys.iter().map(String::as_str).collect();
    let diff = TextDiff::configure()
        .timeout(std::time::Duration::from_secs(2))
        .diff_slices(&left_refs, &right_refs);
    let groups = diff.grouped_ops(opts.context_lines);

    let mut blocks: Vec<DiffBlock> = Vec::new();
    let mut emitted_old = 1usize;
    let mut emitted_new = 1usize;
    let mut added = 0u64;
    let mut deleted = 0u64;
    let mut modified = 0u64;
    let mut hunk_index = 0usize;
    let mut row_total = 0usize;
    let mut truncated = left_cut || right_cut;

    for group in groups {
        let (old_start, new_start, next_old, next_new) = group_bounds(&group);
        if old_start > emitted_old && new_start > emitted_new {
            let gap = (old_start - emitted_old).min(new_start - emitted_new);
            let count = gap.min(MAX_ROWS - row_total);
            truncated |= count < gap;
            if count > 0 {
                let block = context_block(&left_orig, &right_orig, emitted_old, emitted_new, count);
                if let DiffBlock::Context { rows, .. } = &block {
                    row_total += rows.len();
                }
                blocks.push(block);
            }
        }

        if row_total == MAX_ROWS {
            truncated = true;
            break;
        }
        let mut rows = Vec::new();
        for op in &group {
            let remaining = MAX_ROWS - row_total - rows.len();
            let needed = op.old_range().len().max(op.new_range().len());
            truncated |= needed > remaining;
            if remaining == 0 {
                break;
            }
            match *op {
                DiffOp::Equal {
                    old_index,
                    new_index,
                    len,
                } => {
                    for offset in 0..len.min(remaining) {
                        rows.push(equal_row(
                            old_index + offset + 1,
                            new_index + offset + 1,
                            left_orig[old_index + offset],
                            right_orig[new_index + offset],
                        ));
                    }
                }
                DiffOp::Delete {
                    old_index, old_len, ..
                } => {
                    let old_len = old_len.min(remaining);
                    for offset in 0..old_len {
                        rows.push(delete_row(
                            old_index + offset + 1,
                            left_orig[old_index + offset],
                        ));
                    }
                    deleted += old_len as u64;
                }
                DiffOp::Insert {
                    new_index, new_len, ..
                } => {
                    let new_len = new_len.min(remaining);
                    for offset in 0..new_len {
                        rows.push(insert_row(
                            new_index + offset + 1,
                            right_orig[new_index + offset],
                        ));
                    }
                    added += new_len as u64;
                }
                DiffOp::Replace {
                    old_index,
                    old_len,
                    new_index,
                    new_len,
                } => {
                    let old_len = old_len.min(remaining);
                    let new_len = new_len.min(remaining);
                    let paired = old_len.min(new_len);
                    for offset in 0..paired {
                        rows.push(replace_row(
                            old_index + offset + 1,
                            new_index + offset + 1,
                            left_orig[old_index + offset],
                            right_orig[new_index + offset],
                            opts,
                        ));
                    }
                    for offset in paired..old_len {
                        rows.push(delete_row(
                            old_index + offset + 1,
                            left_orig[old_index + offset],
                        ));
                    }
                    for offset in paired..new_len {
                        rows.push(insert_row(
                            new_index + offset + 1,
                            right_orig[new_index + offset],
                        ));
                    }
                    modified += paired as u64;
                    deleted += (old_len - paired) as u64;
                    added += (new_len - paired) as u64;
                }
            }
        }

        let old_len = rows.iter().filter(|row| row.left_no.is_some()).count();
        let new_len = rows.iter().filter(|row| row.right_no.is_some()).count();
        row_total += rows.len();
        blocks.push(DiffBlock::Hunk {
            hunk_index,
            header: format!("@@ -{},{} +{},{} @@", old_start, old_len, new_start, new_len),
            old_start,
            old_lines: old_len,
            new_start,
            new_lines: new_len,
            rows,
        });
        hunk_index += 1;
        emitted_old = emitted_old.max(next_old);
        emitted_new = emitted_new.max(next_new);

    }

    // Prefix cropping and output cropping are independent. Opposite-end
    // insertion/deletion can put a pair of 12k inputs over the output limit.
    let tail = (left_orig.len() + 1).saturating_sub(emitted_old)
        .min((right_orig.len() + 1).saturating_sub(emitted_new));
    let count = tail.min(MAX_ROWS - row_total);
    truncated |= count < tail;
    if count > 0 {
        blocks.push(context_block(&left_orig, &right_orig, emitted_old, emitted_new, count));
    }
    let identical = !truncated && hunk_index == 0;
    TextDiffResult {
        blocks,
        added,
        deleted,
        modified,
        hunk_count: hunk_index,
        left_lines,
        right_lines,
        identical,
        truncated,
    }
}

#[tauri::command]
pub async fn compare_texts(
    left: String,
    right: String,
    ignore_case: Option<bool>,
    ignore_whitespace: Option<bool>,
    ignore_timestamps: Option<bool>,
    context_lines: Option<usize>,
    preserve_exact_lines: Option<bool>,
) -> Result<TextDiffResult, String> {
    let opts = DiffOptions {
        ignore_case: ignore_case.unwrap_or(false),
        ignore_whitespace: ignore_whitespace.unwrap_or(false),
        ignore_timestamps: ignore_timestamps.unwrap_or(false),
        context_lines: context_lines.unwrap_or(3).min(20),
        preserve_exact_lines: preserve_exact_lines.unwrap_or(false),
    };
    tauri::async_runtime::spawn_blocking(move || build_diff(&left, &right, opts))
        .await
        .map_err(|err| format!("文本对比失败：{err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn output_rows(result: &TextDiffResult) -> Vec<&DiffRow> {
        result.blocks.iter().flat_map(|block| match block {
            DiffBlock::Context { rows, .. } | DiffBlock::Hunk { rows, .. } => rows,
        }).collect()
    }

    #[test]
    fn input_and_output_limits_are_independent() {
        let opts = DiffOptions { context_lines: 3, ..Default::default() };
        let common = (1..MAX_ROWS).map(|n| n.to_string()).collect::<Vec<_>>().join("\n");
        let exact = format!("{common}\nlast");
        for (input, expected, cut) in [
            (&common, MAX_ROWS - 1, false),
            (&exact, MAX_ROWS, false),
            (&format!("{exact}\nextra"), MAX_ROWS, true),
        ] {
            for (l, r) in [(input.as_str(), input.as_str()), (input, ""), ("", input)] {
                let result = build_diff(l, r, opts);
                assert_eq!(output_rows(&result).len(), expected);
                assert_eq!(result.truncated, cut);
                assert_eq!(result.identical, l == r && !cut);
            }
        }
        let beyond = build_diff(&format!("{exact}\na"), &format!("{exact}\nb"), opts);
        assert!(beyond.truncated && !beyond.identical);
        assert_eq!(output_rows(&beyond).len(), MAX_ROWS);
        let shorter = format!("{}\nx", common.rsplit_once('\n').unwrap().0);
        let paired = build_diff(&exact, &shorter, opts);
        assert!(!paired.truncated);
        let rows = output_rows(&paired);
        assert_eq!(rows.len(), MAX_ROWS);
        assert_eq!(rows.last().unwrap().right_no, None);
        let shifted = build_diff(&format!("first\n{common}"), &exact, opts);
        assert!(shifted.truncated && !shifted.identical);
        assert_eq!(output_rows(&shifted).len(), MAX_ROWS);
        assert_eq!((shifted.added, shifted.deleted), (0, 1));
    }

    #[test]
    fn bytes_stop_at_scalar_boundaries_and_eol_policy_is_explicit() {
        let left = "a".repeat(MAX_INPUT_BYTES - 2);
        let long = format!("{left}龙🐉");
        let result = build_diff(&long, &long, DiffOptions::default());
        assert!(result.truncated && !result.identical);
        assert_eq!(output_rows(&result)[0].left_text.as_deref(), Some(left.as_str()));
        assert_eq!(split_lines("a\r\n", true).0, ["a", ""]);
        assert_eq!(split_lines("a\r\n", false).0, ["a"]);
        assert_eq!(split_lines("\n", false).0, [""]);
        assert_eq!(split_lines("", true).1, 0);
        assert!(!split_lines(&"a".repeat(MAX_INPUT_BYTES), false).2);
    }

    #[test]
    fn identical_texts_produce_single_context_block() {
        let res = build_diff("a\nb\nc", "a\nb\nc", DiffOptions { context_lines: 3, ..Default::default() });
        assert!(res.identical);
        assert_eq!(res.hunk_count, 0);
        assert_eq!(res.added, 0);
        assert_eq!(res.deleted, 0);
        assert_eq!(res.modified, 0);
        assert_eq!(res.blocks.len(), 1);
    }

    #[test]
    fn modified_row_has_word_level_segments() {
        let res = build_diff(
            "I/main: baud=115200 ok\n",
            "I/main: baud=921600 ok\n",
            DiffOptions { context_lines: 3, ..Default::default() },
        );
        assert!(!res.identical);
        assert_eq!(res.modified, 1);
        assert_eq!(res.added, 0);
        assert_eq!(res.deleted, 0);
        let DiffBlock::Hunk { rows, .. } = &res.blocks[0] else {
            panic!("expected hunk");
        };
        let row = &rows[0];
        assert_eq!(row.kind, "mod");
        let lsegs = row.left_segments.as_ref().expect("left segments");
        let rsegs = row.right_segments.as_ref().expect("right segments");
        assert!(lsegs.iter().any(|s| s.changed && s.text == "115200"));
        assert!(rsegs.iter().any(|s| s.changed && s.text == "921600"));
        assert!(lsegs.iter().any(|s| !s.changed && s.text.contains("baud=")));
    }

    #[test]
    fn ignore_timestamps_matches_logs_but_preserves_display_text() {
        let left = "[17:40:42.280] [SFUD] Found flash chip\n[17:40:42.375] I/main: tick=1000Hz";
        let right = "[18:01:05.910] [SFUD] Found flash chip\n[18:01:06.002] I/main: tick=2000Hz";
        let res = build_diff(
            left,
            right,
            DiffOptions {
                ignore_timestamps: true,
                context_lines: 3,
                ..Default::default()
            },
        );
        assert_eq!(res.hunk_count, 1);
        assert_eq!(res.modified, 1);
        let DiffBlock::Hunk { rows, .. } = &res.blocks[0] else {
            panic!("expected hunk");
        };
        // 第一行仅时间戳不同 → equal，但原始时间戳文本保持不变
        assert_eq!(rows[0].kind, "equal");
        assert_eq!(rows[0].left_text.as_deref(), Some("[17:40:42.280] [SFUD] Found flash chip"));
        assert_eq!(rows[0].right_text.as_deref(), Some("[18:01:05.910] [SFUD] Found flash chip"));
        // 第二行时间戳部分不应被词级高亮为 changed
        assert_eq!(rows[1].kind, "mod");
        let lsegs = rows[1].left_segments.as_ref().unwrap();
        assert!(!lsegs[0].changed);
        assert!(lsegs[0].text.starts_with("[17:40:42.375]"));
        assert!(lsegs.iter().any(|s| s.changed && s.text == "1000Hz"));
    }

    #[test]
    fn ignore_case_and_whitespace_options_work() {
        let res = build_diff(
            "OK   Ready\nBoot  Done",
            "ok ready\nboot done",
            DiffOptions {
                ignore_case: true,
                ignore_whitespace: true,
                context_lines: 3,
                ..Default::default()
            },
        );
        assert!(res.identical);
        assert_eq!(res.hunk_count, 0);
    }

    #[test]
    fn non_timestamp_brackets_are_not_stripped() {
        assert_eq!(split_timestamp_prefix("[SFUD] init"), ("", "[SFUD] init"));
        assert_eq!(split_timestamp_prefix("[main] ok"), ("", "[main] ok"));
        assert_eq!(
            split_timestamp_prefix("[17:40:42.280] [SFUD] init"),
            ("[17:40:42.280] ", "[SFUD] init")
        );
        assert_eq!(
            split_timestamp_prefix("[17:40:42.280 RX] HELLO_CASE_TEST"),
            ("[17:40:42.280 RX] ", "HELLO_CASE_TEST")
        );
        assert_eq!(
            split_timestamp_prefix("[2026-12-10 04:50:12.345 TX] hostname"),
            ("[2026-12-10 04:50:12.345 TX] ", "hostname")
        );
    }

    #[test]
    fn ignore_timestamps_with_direction_and_case_works_together() {
        let left = "[04:50:01.100 RX] HELLO_CASE_TEST\n[04:50:01.200 RX] Linux 5.15";
        let right = "[04:51:09.999 RX] hello_case_test\n[04:51:10.005 RX] Linux 6.12";
        let res = build_diff(
            left,
            right,
            DiffOptions {
                ignore_timestamps: true,
                ignore_case: true,
                context_lines: 3,
                ..Default::default()
            },
        );
        assert_eq!(res.modified, 1);
        let DiffBlock::Hunk { rows, .. } = &res.blocks[0] else {
            panic!("expected hunk");
        };
        assert_eq!(rows[0].kind, "equal");
        assert_eq!(rows[1].kind, "mod");
    }
}
