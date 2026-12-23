//! Private output pages use Unicode scalar offsets, including newline and emoji.
//! The returned JSON is already budgeted. Never spill a page into another file.
use super::{skills, tool_output_dir, AppHandle};
use crate::agent::{llm, tool_result_budget};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

pub(super) fn prefix(sid: &str) -> Result<String, String> {
    if sid.is_empty() {
        return Err("缺少输出所属会话".into());
    }
    Ok(format!("tool_{:x}_", Sha256::digest(sid.as_bytes())))
}

fn owned(root: &Path, sid: &str, requested: &str) -> Result<PathBuf, String> {
    let requested = Path::new(requested);
    let name = requested
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("输出文件名无效")?;
    if !name.starts_with(&prefix(sid)?) || !name.ends_with(".txt") {
        return Err("只能读取本会话保存的输出".into());
    }
    let file = skills::child(root, name)?;
    if requested != Path::new(name) && requested != file {
        return Err("输出路径不匹配".into());
    }
    if !file.is_file() {
        return Err("输出文件不存在或已过期".into());
    }
    Ok(file)
}

fn page(mut reader: impl Read, offset: usize, limit: usize) -> Result<String, String> {
    let max = if limit == 0 { 1200 } else { limit.min(40000) };
    let mut chunk = [0u8; 8192];
    let mut seen = 0usize;
    let mut body = Vec::new();
    let mut eof = true;
    'outer: loop {
        let n = reader.read(&mut chunk).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        for &byte in &chunk[..n] {
            if byte & 0xc0 != 0x80 {
                if seen >= offset.saturating_add(max) {
                    eof = false;
                    break 'outer;
                }
                seen += 1;
            }
            if seen > offset {
                body.push(byte);
            }
        }
    }
    let body = String::from_utf8(body).map_err(|_| "输出文件非 UTF-8")?;
    let offset = offset.min(seen);
    let boundaries: Vec<_> = body
        .char_indices()
        .map(|(i, _)| i)
        .chain(std::iter::once(body.len()))
        .collect();
    let size = boundaries.len() - 1;
    let encode = |n: usize| {
        json!({
            "offset":offset,"nextOffset":offset+n,"eof":eof&&n==size,"text":&body[..boundaries[n]]
        })
        .to_string()
    };
    // The smallest context budget also applies to parallel reads.
    let budget = tool_result_budget("output_read", 0).tokens;
    let (mut lo, mut hi) = (0, size);
    while lo < hi {
        let mid = (lo + hi).div_ceil(2);
        if llm::estimate_tokens(&encode(mid)) <= budget {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    if size > 0 && lo == 0 {
        return Err("输出预算不足".into());
    }
    Ok(encode(lo))
}

pub fn tool_output_read(
    app: &AppHandle,
    sid: &str,
    requested: &str,
    offset: usize,
    limit: usize,
) -> Result<String, String> {
    let path = owned(&tool_output_dir(app)?, sid, requested)?;
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    page(file, offset, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    #[test]
    fn pages_are_contiguous_bounded_and_never_respilled() {
        let input = "中🙂a\r\n\t\\\"".repeat(1100);
        let mut next = 0;
        let mut joined = String::new();
        for _ in 0..200 {
            let p = page(input.as_bytes(), next, 40000).unwrap();
            assert!(llm::estimate_tokens(&p) <= tool_result_budget("output_read", 0).tokens);
            let v: Value = serde_json::from_str(&p).unwrap();
            let s = v["text"].as_str().unwrap();
            assert_eq!(v["offset"], next);
            next += s.chars().count();
            assert_eq!(v["nextOffset"], next);
            joined.push_str(s);
            if v["eof"] == true {
                break;
            }
            assert!(!s.is_empty());
        }
        assert_eq!(input, joined);
        let last: Value =
            serde_json::from_str(&page(input.as_bytes(), usize::MAX, 0).unwrap()).unwrap();
        assert_eq!(last["nextOffset"], input.chars().count());
        assert_eq!(last["eof"], true);
    }
    #[test]
    fn output_files_are_owned_by_one_session() {
        let temp = tempfile::tempdir().unwrap();
        let name = format!("{}sample.txt", prefix("A").unwrap());
        let p = temp.path().join(&name);
        std::fs::write(&p, "redacted").unwrap();
        assert_eq!(owned(temp.path(), "A", &name).unwrap(), p);
        assert!(owned(temp.path(), "B", &name).is_err());
        assert!(owned(temp.path(), "B", p.to_str().unwrap()).is_err());
        assert!(owned(temp.path(), "A", &format!("../{name}")).is_err());
        assert!(owned(temp.path(), "A", "tool_old.txt").is_err());
    }
}
