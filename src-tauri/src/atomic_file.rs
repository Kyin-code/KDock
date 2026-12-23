//! Durable, same-directory replacement for small configuration and archive files.
use serde::{de::DeserializeOwned, Serialize};
use std::io::{ErrorKind, Write};
use std::path::Path;
use tempfile::NamedTempFile;

// Only a genuinely absent file can be initialized. In particular, an existing
// directory or an unreadable file must never be treated as an empty config.
pub(crate) fn read(path: &Path) -> Result<Option<Vec<u8>>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == ErrorKind::NotFound && !path.is_symlink() => Ok(None),
        Err(e) => Err(format!("读取 {} 失败，已保留原文件：{e}", path.display())),
    }
}

pub(crate) fn read_json<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    read(path)?
        .map(|bytes| {
            // Do not include invalid values from credentials or headers in diagnostics.
            serde_json::from_slice(&bytes).map_err(|e| {
                format!(
                    "{} 格式错误（行 {}，列 {}），已保留原文件，请先修复",
                    path.display(),
                    e.line(),
                    e.column()
                )
            })
        })
        .transpose()
}

pub(crate) fn read_object(path: &Path) -> Result<Option<serde_json::Value>, String> {
    match read_json(path)? {
        Some(v @ serde_json::Value::Object(_)) => Ok(Some(v)),
        None => Ok(None),
        _ => Err(format!("{} 应为 JSON 对象，已保留原文件", path.display())),
    }
}

pub(crate) fn save_object(path: &Path, value: &serde_json::Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("待保存的配置必须为 JSON 对象".into());
    }
    // The UI can still attempt a defaults save after an unsuccessful load.
    read_object(path)?;
    write_json(path, value)
}

pub(crate) fn write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| format!("序列化 {} 失败：{e}", path.display()))?;
    write(path, &bytes)
}

pub(crate) fn stage(path: &Path, bytes: &[u8]) -> Result<NamedTempFile, String> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir).map_err(|e| format!("创建 {} 失败：{e}", dir.display()))?;
    let mut tmp =
        NamedTempFile::new_in(dir).map_err(|e| format!("暂存 {} 失败：{e}", path.display()))?;
    tmp.write_all(bytes)
        .and_then(|_| tmp.flush())
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    Ok(tmp)
}

pub(crate) fn commit(mut tmp: NamedTempFile, path: &Path) -> Result<(), String> {
    // A Windows reader without FILE_SHARE_DELETE may briefly block replacement.
    for attempt in 0..=3 {
        match tmp.persist(path) {
            Ok(_) => return Ok(()),
            Err(e)
                if cfg!(windows)
                    && attempt < 3
                    && matches!(e.error.raw_os_error(), Some(5 | 32 | 33)) =>
            {
                tmp = e.file;
                std::thread::sleep(std::time::Duration::from_millis(12 * (attempt + 1)));
            }
            Err(e) => return Err(format!("替换 {} 失败：{}", path.display(), e.error)),
        }
    }
    unreachable!()
}

pub(crate) fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    commit(stage(path, bytes)?, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn concurrent_staging_uses_distinct_files_and_never_truncates_live_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data");
        write(&path, b"old").unwrap();
        let a = stage(&path, b"first").unwrap();
        let b = stage(&path, b"second").unwrap();
        assert_ne!(a.path(), b.path());
        assert_eq!(a.path().parent(), path.parent());
        assert_eq!(std::fs::read(&path).unwrap(), b"old");
        commit(a, &path).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        drop(b);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        let blocked = dir.path().join("existing-folder");
        std::fs::create_dir(&blocked).unwrap();
        assert!(write(&blocked, b"attempt").is_err());
        assert!(blocked.is_dir());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn prefs_and_commands_preserve_corrupt_files_across_defaults_save() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["commands.json", "ui-prefs.json"] {
            let p = dir.path().join(name);
            assert!(read_object(&p).unwrap().is_none());
            save_object(&p, &json!({"key":"new"})).unwrap();
            assert_eq!(read_object(&p).unwrap().unwrap()["key"], "new");
            for old in [b"".as_slice(), b"{", b"[]", b"null", b"\xff"] {
                std::fs::write(&p, old).unwrap();
                assert!(read_object(&p).is_err());
                assert!(save_object(&p, &json!({})).is_err());
                assert_eq!(std::fs::read(&p).unwrap(), old);
            }
            std::fs::remove_file(&p).unwrap();
            std::fs::create_dir(&p).unwrap();
            assert!(read_object(&p).is_err());
            assert!(save_object(&p, &json!({})).is_err());
        }
    }
}
